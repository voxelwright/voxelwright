// Zero-copy WebGPU compute penalty-Jacobi rigid-body rubble solver & instanced box renderer (#226).
//
// Inspired by Small Magic's vendored `three-avbd` (Augmented Vertex Block Descent, Giles et al.
// SIGGRAPH 2025) adapted for Voxelwright's 10 cm cell coordinates (1 m = 10 cells, Y-up, gravity
// -98.0 cells/s^2 matching the core's `G` in `bodies.rs`, standard [0, 1] depth matching `to.depth`).
// Unlike full AVBD, this solver runs uncoloured ping-pong Jacobi iterations without per-contact
// stiffness ramping: ground contact keeps one decayed scalar dual (`inertPos.w`, decay 0.82), while
// wall and box-box contacts use fixed penalty stiffness (`betaGround = 1.65`, `betaBox = 1.15`).
//
// All 4,096 dynamic rubble boxes live permanently on the GPU in `bodies: array<AvbdBody>` with
// ZERO CPU readback. They are held in 16 slabs of 256, one burst a slab; each slab has its own floor, a 64 x 64
// tile of the ground's height round where it was thrown (one sample every 4 cells, 25.6 m across), so a box lands
// on the ground under itself, on a hill or in a crater, and not at the camera's (#332). A slab is freed by age: its
// boxes sleep, sink into the ground after SINK_AT seconds and are gone at LIFE.
//   (a) predictPass     — gravity + inertial pose prediction + ground dual decay, ageing and sinking
//   (b) broadphase      — spatial-hash grid clear (`broadphaseClear`) + AABB cell insertion (`broadphaseInsert`, 8192 buckets x 16)
//   (c) buildNeighbors  — per-body candidate gather (up to 128) + in-place sort & heap-sort truncation at >32
//                         (Small Magic's O(n log n) siftDown safeguard so dense piles never hang)
//   (d) avbdSolvePass   — 4 ping-pong penalty-Jacobi iterations with sleep waking, 8-corner ground/wall OBB
//                         contact, full 15-axis OBB-OBB SAT narrowphase, and Coulomb friction
//   (e) finalizePass    — hard wall/ground clamp, velocity derivation, floor/wall bounce, air/slide/angular damping,
//                         and rest-sleep stabilization
//
// The render pipeline reads directly from `bodies` storage buffer with zero-copy instancing,
// depth-tested against `to.depth`, lit via Voxelwright's `LIGHT`/`SUNLIT` plus hot ember tint.
import { rubbleFloorOf, type Floor, type FloorImage } from './paged-effects.ts'
import { DEPTH, FAR, NEAR, shader, type Target } from '../probe/gpu.ts'
import { LIGHTS_BYTES, LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import { GLOBALS, GLOBALS_BYTES, LIGHT, SUNLIT, type Marcher, type View } from './march.ts'
import { warmupBuffer, warmupGroup, warmupPass, warmupTexture, type WarmDraw, createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'

export const MAX_RUBBLE_BODIES = 4096
/** Phone rubble body cap (4 slabs × 256 = 1,024 bodies), saving ~4.7 MB GPU buffers while reusing shared pipelines (#2641). */
export const PHONE_MAX_RUBBLE_BODIES = 1024
/** Boxes a burst may throw: one slab of the 16. */
export const RUBBLE_SLAB = 256
const SLABS = MAX_RUBBLE_BODIES / RUBBLE_SLAB
/** Samples a side of a slab's floor tile, and the cells between them. */
const TILE_N = 64
const TILE_STEP = 4
/** Seconds a box lies before it sinks into the ground, and before it is gone (asleep or not). */
const SINK_AT = 38
const LIFE = 50
/** How far to each side of their middle somebody on foot reaches, and how tall they stand, cells. */
export const PERSON_WIDE = 2.5
export const PERSON_TALL = 17
/** Stride in f32s per AvbdBody struct (10 x vec4f = 40 floats = 160 bytes). */
export const AVBD_BODY_FLOATS = 40
export const AVBD_BODY_BYTES = AVBD_BODY_FLOATS * 4

export { sampleStruckKind } from './edit-reactions.ts'

/** Linear RGB rubble burst colour for a struck cell `kind` via `hue`, falling back to `fallback` for air. */
export function rubbleBurstColor(
  kind: number,
  hue: ((kind: number) => ArrayLike<number>) | undefined,
  fallback: readonly [number, number, number] = [0.42, 0.38, 0.34],
): [number, number, number] {
  if (!kind || !hue) return [fallback[0], fallback[1], fallback[2]]
  const c = hue(kind)
  return [c[0], c[1], c[2]]
}
const HASH_BUCKETS = 8192
const HASH_BUCKET_CAP = 16
const MAX_CANDIDATES = 128
const MAX_NEIGHBORS = 32
const AVBD_ITERATIONS = 4 // even count so ping-pong ends back in bodiesA

const AVBD_STRUCT_WGSL = /* wgsl */ `
struct AvbdBody {
  pos: vec4f,       // xyz = world pos (cells), w = invMass (0 = inactive)
  quat: vec4f,      // xyzw = unit orientation quaternion
  vel: vec4f,       // xyz = linear velocity (cells/s), w = age (seconds)
  spin: vec4f,      // xyz = angular velocity (rad/s), w = sleepTimer (seconds)
  halfExt: vec4f,   // xyz = box half-extents (cells), w = emberHeat (0..1)
  colorMat: vec4f,  // rgb = linear albedo, w = friction coefficient
  prevPos: vec4f,   // xyz = start-of-step position, w = 1 when something held it up in the last round
  prevQuat: vec4f,  // xyzw = start-of-step orientation
  inertPos: vec4f,  // xyz = inertial predicted position, w = groundLambda
  inertQuat: vec4f, // xyzw = inertial predicted orientation
}
`

const COMPUTE_WGSL = /* wgsl */ `
${AVBD_STRUCT_WGSL}

struct StepParams {
  dt: f32,
  invDt: f32,
  gravity: f32,
  pad: f32,
  cellSize: f32,
  bodyCount: u32,
  betaGround: f32,
  betaBox: f32,
  // Whoever stands among it: xyz = their feet (cells), w = 1 when there is somebody.
  person: vec4f,
  // Per slab: xy = its floor tile's corner (x, z cells), z = samples a cell.
  tiles: array<vec4f, ${SLABS}>,
}

struct IterParams {
  iterIndex: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

@group(0) @binding(0) var<uniform> sp: StepParams;
@group(0) @binding(1) var<storage, read> bodiesIn: array<AvbdBody>;
@group(0) @binding(2) var<storage, read_write> bodiesOut: array<AvbdBody>;
@group(0) @binding(3) var<storage, read_write> bucketCounts: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> bucketItems: array<u32>;
@group(0) @binding(5) var<storage, read_write> candIds: array<u32>;
@group(0) @binding(6) var<storage, read_write> candKeys: array<f32>;
@group(0) @binding(7) var<storage, read_write> neighbors: array<u32>;
@group(0) @binding(8) var<storage, read_write> neighborCounts: array<u32>;
@group(0) @binding(9) var floors: texture_2d_array<f32>;
@group(1) @binding(0) var<uniform> ip: IterParams;

const MAX_BODIES = ${MAX_RUBBLE_BODIES}u;
const HASH_SIZE = ${HASH_BUCKETS}u;
const HASH_MASK = ${HASH_BUCKETS - 1}u;
const BUCKET_CAP = ${HASH_BUCKET_CAP}u;
const CAND_CAP = ${MAX_CANDIDATES}u;
const MAX_NEIGH = ${MAX_NEIGHBORS}u;
const SLAB_SHIFT = ${Math.log2(RUBBLE_SLAB)}u;
const TILE_LAST = ${TILE_N - 1};
const TILE_STEP = ${TILE_STEP.toFixed(1)};
// A corner further under its floor than this has gone into a wall or a kerb's face, not onto the ground: vertical
// floor pushes stop here and horizontal wallPush takes over so boxes rest at a wall's foot instead of inside it.
const STEP_UP = 6.0;
const SLEEP_AT = 0.35;
const SINK_AT = ${SINK_AT.toFixed(1)};
const LIFE = ${LIFE.toFixed(1)};
const SINK = 1.0;
// The box the core gives somebody on foot, as a capsule (cells), and the furthest one step moves a box off them.
const PERSON_WIDE = ${PERSON_WIDE.toFixed(1)};
const PERSON_TALL = ${PERSON_TALL.toFixed(1)};
const PERSON_PUSH = 3.0;
const PERSON_SHOVE = 40.0;

fn texelFloor(layer: i32, p: vec2i) -> f32 {
  let c = clamp(p, vec2i(0), vec2i(TILE_LAST));
  return textureLoad(floors, c, layer, 0).x;
}

// The ground's height under (x, z) for a box of slab id >> SLAB_SHIFT. Bilinear on smooth hills and craters,
// nearest-texel across walls or cliffs (> STEP_UP) so tall walls never create ghost ramps on the street (#332).
fn floorAt(id: u32, xz: vec2f) -> f32 {
  let slab = id >> SLAB_SHIFT;
  let t = sp.tiles[slab];
  let g = clamp((xz - t.xy) * t.z, vec2f(0.0), vec2f(f32(TILE_LAST)));
  let i0 = vec2i(floor(g));
  let i1 = min(i0 + vec2i(1), vec2i(TILE_LAST));
  let f = g - vec2f(i0);
  let layer = i32(slab);
  let a = textureLoad(floors, i0, layer, 0).x;
  let b = textureLoad(floors, vec2i(i1.x, i0.y), layer, 0).x;
  let c = textureLoad(floors, vec2i(i0.x, i1.y), layer, 0).x;
  let d = textureLoad(floors, i1, layer, 0).x;
  let lo = min(min(a, b), min(c, d));
  let hi = max(max(a, b), max(c, d));
  if (hi - lo > STEP_UP) {
    return texelFloor(layer, vec2i(round(g)));
  }
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

// When a corner lies inside a wall column (floor > c.y + stepUp), returns (nx, nz, pen) pushing it horizontally
// out through the nearest open face within 6 texels; otherwise returns vec3f(0.0) (#332).
fn wallPush(id: u32, c: vec3f, stepUp: f32) -> vec3f {
  let slab = id >> SLAB_SHIFT;
  let t = sp.tiles[slab];
  let layer = i32(slab);
  let g = (c.xz - t.xy) * t.z;
  if (g.x < -0.5 || g.y < -0.5 || g.x > f32(TILE_LAST) + 0.5 || g.y > f32(TILE_LAST) + 0.5) {
    return vec3f(0.0);
  }
  let p = clamp(vec2i(round(g)), vec2i(0), vec2i(TILE_LAST));
  if (texelFloor(layer, p) - c.y < stepUp) {
    return vec3f(0.0);
  }
  var bestPen = 1e9;
  var bestN = vec2f(0.0);
  for (var k = 1; k <= 6; k++) {
    let q = vec2i(p.x - k, p.y);
    if (q.x < 0) { break; }
    if (texelFloor(layer, q) - c.y < stepUp) {
      let pen = c.x - (t.x + (f32(q.x) + 0.5) * TILE_STEP);
      if (pen > 0.0 && pen < bestPen) { bestPen = pen; bestN = vec2f(-1.0, 0.0); }
      break;
    }
  }
  for (var k = 1; k <= 6; k++) {
    let q = vec2i(p.x + k, p.y);
    if (q.x > TILE_LAST) { break; }
    if (texelFloor(layer, q) - c.y < stepUp) {
      let pen = (t.x + (f32(q.x) - 0.5) * TILE_STEP) - c.x;
      if (pen > 0.0 && pen < bestPen) { bestPen = pen; bestN = vec2f(1.0, 0.0); }
      break;
    }
  }
  for (var k = 1; k <= 6; k++) {
    let q = vec2i(p.x, p.y - k);
    if (q.y < 0) { break; }
    if (texelFloor(layer, q) - c.y < stepUp) {
      let pen = c.z - (t.y + (f32(q.y) + 0.5) * TILE_STEP);
      if (pen > 0.0 && pen < bestPen) { bestPen = pen; bestN = vec2f(0.0, -1.0); }
      break;
    }
  }
  for (var k = 1; k <= 6; k++) {
    let q = vec2i(p.x, p.y + k);
    if (q.y > TILE_LAST) { break; }
    if (texelFloor(layer, q) - c.y < stepUp) {
      let pen = (t.y + (f32(q.y) - 0.5) * TILE_STEP) - c.z;
      if (pen > 0.0 && pen < bestPen) { bestPen = pen; bestN = vec2f(0.0, 1.0); }
      break;
    }
  }
  if (bestPen < 1e8) {
    return vec3f(bestN.x, bestN.y, bestPen);
  }
  return vec3f(0.0);
}

// How far the lowest corner is above the ground under it (negative: into it), leaving out corners in a wall.
fn floorGap(id: u32, pos: vec3f, R: mat3x3f, h: vec3f, stepUp: f32) -> f32 {
  var gap = 1e9;
  for (var ci = 0u; ci < 8u; ci++) {
    let local = vec3f(select(-h.x, h.x, (ci & 1u) != 0u), select(-h.y, h.y, (ci & 2u) != 0u), select(-h.z, h.z, (ci & 4u) != 0u));
    let c = pos + R * local;
    let g = c.y - floorAt(id, c.xz);
    if (g > -stepUp) { gap = min(gap, g); }
  }
  return gap;
}

fn quatNormalize(q: vec4f) -> vec4f {
  let l2 = dot(q, q);
  if (l2 < 1e-10 || !(l2 == l2)) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  return q * inverseSqrt(l2);
}

fn quatMul(a: vec4f, b: vec4f) -> vec4f {
  return vec4f(
    a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z
  );
}

fn quatConj(q: vec4f) -> vec4f {
  return vec4f(-q.x, -q.y, -q.z, q.w);
}

fn quatMat(q: vec4f) -> mat3x3f {
  let x = q.x;
  let y = q.y;
  let z = q.z;
  let w = q.w;
  let xx = x * x;
  let yy = y * y;
  let zz = z * z;
  let xy = x * y;
  let xz = x * z;
  let yz = y * z;
  let wx = w * x;
  let wy = w * y;
  let wz = w * z;
  return mat3x3f(
    vec3f(1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)),
    vec3f(2.0 * (xy - wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx)),
    vec3f(2.0 * (xz + wy), 2.0 * (yz - wx), 1.0 - 2.0 * (xx + yy))
  );
}

fn integrateQuat(q: vec4f, omega: vec3f, dt: f32) -> vec4f {
  let dq = quatMul(vec4f(omega * (0.5 * dt), 0.0), q);
  return quatNormalize(q + dq);
}

// Small-angle rotation vector taking qFrom to qTo: qTo ~ exp(0.5 * dtheta) * qFrom.
fn deltaTheta(qFrom: vec4f, qTo: vec4f) -> vec3f {
  var dq = quatMul(qTo, quatConj(qFrom));
  if (dq.w < 0.0) { dq = -dq; }
  return dq.xyz * 2.0;
}

fn clampVec3(v: vec3f, maxLen: f32) -> vec3f {
  let l2 = dot(v, v);
  if (!(l2 == l2)) { return vec3f(0.0); }
  if (l2 > maxLen * maxLen) { return v * (maxLen * inverseSqrt(l2)); }
  return v;
}

fn isFiniteVec3(v: vec3f) -> bool {
  return (v.x == v.x) && (v.y == v.y) && (v.z == v.z) && abs(v.x) < 1e7 && abs(v.y) < 1e7 && abs(v.z) < 1e7;
}

fn hashCell(cx: i32, cy: i32, cz: i32) -> u32 {
  var h = (u32(cx) * 73856093u) ^ (u32(cy) * 19349663u) ^ (u32(cz) * 83492791u);
  h ^= h >> 16u;
  h *= 0x45d9f3bu;
  h ^= h >> 16u;
  return h & HASH_MASK;
}

fn aabbHalfExt(R: mat3x3f, h: vec3f) -> vec3f {
  return vec3f(
    abs(R[0].x) * h.x + abs(R[1].x) * h.y + abs(R[2].x) * h.z,
    abs(R[0].y) * h.x + abs(R[1].y) * h.y + abs(R[2].y) * h.z,
    abs(R[0].z) * h.x + abs(R[1].z) * h.y + abs(R[2].z) * h.z
  );
}

// Solve symmetric positive-definite 3x3 system A * x = b via Cramer / cofactor with SPD guard.
fn solveSpd3(a00: f32, a01: f32, a02: f32, a11: f32, a12: f32, a22: f32, b: vec3f) -> vec3f {
  let c00 = a11 * a22 - a12 * a12;
  let c01 = -(a01 * a22 - a12 * a02);
  let c02 = a01 * a12 - a11 * a02;
  let c11 = a00 * a22 - a02 * a02;
  let c12 = -(a00 * a12 - a01 * a02);
  let c22 = a00 * a11 - a01 * a01;
  let det = a00 * c00 + a01 * c01 + a02 * c02;
  if (abs(det) < 1e-12 || !(det == det)) {
    return vec3f(b.x / max(a00, 1e-4), b.y / max(a11, 1e-4), b.z / max(a22, 1e-4));
  }
  let invDet = 1.0 / det;
  return vec3f(
    (c00 * b.x + c01 * b.y + c02 * b.z) * invDet,
    (c01 * b.x + c11 * b.y + c12 * b.z) * invDet,
    (c02 * b.x + c12 * b.y + c22 * b.z) * invDet
  );
}

// ── Pass A: Gravity + Inertial Prediction ──────────────────────────────────
@compute @workgroup_size(64)
fn predictPass(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= sp.bodyCount || id >= MAX_BODIES) { return; }
  var body = bodiesOut[id];
  if (body.pos.w <= 0.0) { return; }

  let dt = sp.dt;
  let q0 = quatNormalize(body.quat);
  var vel = clampVec3(body.vel.xyz, 1200.0);
  var spin = clampVec3(body.spin.xyz, 36.0);
  let age = body.vel.w + dt;

  // Gone at LIFE, or once it has fallen far below its slab's lowest ground sample (sp.tiles[slab].w).
  if (age > LIFE || body.pos.y < sp.tiles[id >> SLAB_SHIFT].w) {
    body.pos.w = 0.0;
    bodiesOut[id] = body;
    return;
  }

  body.prevPos = vec4f(body.pos.xyz, body.prevPos.w);
  body.prevQuat = q0;

  // One that lies where somebody walks is woken, to be pushed out of their way.
  if (body.spin.w > SLEEP_AT && age < SINK_AT && dot(personPush(id, body.pos.xyz, quatMat(q0), body.halfExt.xyz), vec3f(1.0)) != 0.0) { body.spin.w = 0.0; }
  let sleeping = body.spin.w > SLEEP_AT;
  var inertP = body.pos.xyz;
  var inertQ = q0;

  if (!sleeping) {
    vel.y += sp.gravity * dt;
    inertP = body.pos.xyz + vel * dt;
    inertQ = integrateQuat(q0, spin, dt);
    body.pos = vec4f(inertP, body.pos.w);
    body.quat = inertQ;
  } else if (age > SINK_AT) {
    // Asleep, it is held where it lies (avbdSolvePass wakes it); old, it sinks into the ground.
    inertP.y -= SINK * dt;
    body.pos = vec4f(inertP, body.pos.w);
  }

  body.inertPos = vec4f(inertP, body.inertPos.w * 0.82);
  body.inertQuat = inertQ;
  body.vel = vec4f(vel, age);
  body.spin = vec4f(spin, body.spin.w);
  body.halfExt.w = max(0.0, body.halfExt.w - dt * 0.24);
  bodiesOut[id] = body;
}

// ── Pass B1: Clear Spatial Hash Buckets ────────────────────────────────────
@compute @workgroup_size(64)
fn broadphaseClear(@builtin(global_invocation_id) gid: vec3u) {
  let h = gid.x;
  if (h >= HASH_SIZE) { return; }
  atomicStore(&bucketCounts[h], 0u);
}

// ── Pass B2: Insert Active Bodies into Spatial Hash Grid ───────────────────
@compute @workgroup_size(64)
fn broadphaseInsert(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= sp.bodyCount || id >= MAX_BODIES) { return; }
  let body = bodiesIn[id];
  if (body.pos.w <= 0.0) { return; }

  let R = quatMat(body.quat);
  let ah = aabbHalfExt(R, body.halfExt.xyz) + vec3f(0.4);
  let invCell = 1.0 / sp.cellSize;
  let lo = vec3i(floor((body.pos.xyz - ah) * invCell));
  let hi = min(vec3i(floor((body.pos.xyz + ah) * invCell)), lo + vec3i(2, 2, 2));

  for (var cz = lo.z; cz <= hi.z; cz++) {
    for (var cy = lo.y; cy <= hi.y; cy++) {
      for (var cx = lo.x; cx <= hi.x; cx++) {
        let h = hashCell(cx, cy, cz);
        let slot = atomicAdd(&bucketCounts[h], 1u);
        if (slot < BUCKET_CAP) {
          bucketItems[h * BUCKET_CAP + slot] = id;
        }
      }
    }
  }
}

// ── Pass C: Per-Body Neighbor List with O(n log n) Heap-Sort Truncation (>32)
fn candLess(base: u32, a: u32, b: u32) -> bool {
  let ka = candKeys[base + a];
  let kb = candKeys[base + b];
  if (ka != kb) { return ka < kb; }
  return candIds[base + a] < candIds[base + b];
}

fn candSiftDown(base: u32, start: u32, count: u32) {
  var root = start;
  loop {
    var child = 2u * root + 1u;
    if (child >= count) { break; }
    if (child + 1u < count && candLess(base, child, child + 1u)) {
      child = child + 1u;
    }
    if (!candLess(base, root, child)) { break; }
    let tmpId = candIds[base + root];
    let tmpKey = candKeys[base + root];
    candIds[base + root] = candIds[base + child];
    candKeys[base + root] = candKeys[base + child];
    candIds[base + child] = tmpId;
    candKeys[base + child] = tmpKey;
    root = child;
  }
}

@compute @workgroup_size(64)
fn buildNeighbors(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= sp.bodyCount || id >= MAX_BODIES) { return; }
  let body = bodiesIn[id];
  if (body.pos.w <= 0.0) {
    neighborCounts[id] = 0u;
    return;
  }

  let R = quatMat(body.quat);
  let ah = aabbHalfExt(R, body.halfExt.xyz) + vec3f(0.4);
  let pMin = body.pos.xyz - ah;
  let pMax = body.pos.xyz + ah;
  let invCell = 1.0 / sp.cellSize;
  let lo = vec3i(floor(pMin * invCell));
  let hi = min(vec3i(floor(pMax * invCell)), lo + vec3i(2, 2, 2));

  let base = id * CAND_CAP;
  var n = 0u;

  for (var cz = lo.z; cz <= hi.z; cz++) {
    for (var cy = lo.y; cy <= hi.y; cy++) {
      for (var cx = lo.x; cx <= hi.x; cx++) {
        let h = hashCell(cx, cy, cz);
        let bCount = min(atomicLoad(&bucketCounts[h]), BUCKET_CAP);
        for (var k = 0u; k < bCount; k++) {
          let other = bucketItems[h * BUCKET_CAP + k];
          if (other == id || other >= sp.bodyCount) { continue; }
          let ob = bodiesIn[other];
          if (ob.pos.w <= 0.0) { continue; }
          // Fast sphere + AABB overlap filter.
          let d = ob.pos.xyz - body.pos.xyz;
          let d2 = dot(d, d);
          let rSum = length(body.halfExt.xyz) + length(ob.halfExt.xyz) + 0.5;
          if (d2 > rSum * rSum) { continue; }
          // Deduplicate against already collected candidates.
          var dup = false;
          for (var j = 0u; j < n; j++) {
            if (candIds[base + j] == other) { dup = true; break; }
          }
          if (dup) { continue; }
          if (n < CAND_CAP) {
            candIds[base + n] = other;
            candKeys[base + n] = d2;
            n++;
          }
        }
      }
    }
  }

  // Deterministic sort: insertion sort up to 32; O(n log n) heap sort + truncation past 32
  // (Small Magic's safeguard so dense rubble heaps never hit O(n^2) GPU timeouts).
  if (n > MAX_NEIGH) {
    var start = n / 2u;
    loop {
      if (start == 0u) { break; }
      start = start - 1u;
      candSiftDown(base, start, n);
    }
    var end = n;
    loop {
      if (end <= 1u) { break; }
      end = end - 1u;
      let topId = candIds[base];
      let topKey = candKeys[base];
      candIds[base] = candIds[base + end];
      candKeys[base] = candKeys[base + end];
      candIds[base + end] = topId;
      candKeys[base + end] = topKey;
      candSiftDown(base, 0u, end);
    }
  } else if (n > 1u) {
    for (var i = 1u; i < n; i++) {
      let curId = candIds[base + i];
      let curKey = candKeys[base + i];
      var j = i;
      loop {
        if (j == 0u) { break; }
        let prevKey = candKeys[base + j - 1u];
        let prevId = candIds[base + j - 1u];
        if (prevKey < curKey || (prevKey == curKey && prevId <= curId)) { break; }
        candIds[base + j] = prevId;
        candKeys[base + j] = prevKey;
        j--;
      }
      candIds[base + j] = curId;
      candKeys[base + j] = curKey;
    }
  }

  let kept = min(n, MAX_NEIGH);
  let outBase = id * MAX_NEIGH;
  for (var i = 0u; i < kept; i++) {
    neighbors[outBase + i] = candIds[base + i];
  }
  neighborCounts[id] = kept;
}

// ── OBB-OBB SAT Narrowphase (15 Separating Axes) ───────────────────────────
struct ObbContact {
  hit: bool,
  pen: f32,
  normal: vec3f, // points from B to A (pushing A out of B)
  point: vec3f,  // world-space contact point
}

// The deepest point of a box along dir. Along an axis (nearly) square to dir a whole face or edge is as deep, so
// its middle is taken, not its +h corner: a box lying flat on another touches it under its middle (#332).
fn supportAxis(hk: f32, d: f32) -> f32 {
  return select(select(-hk, hk, d >= 0.0), 0.0, abs(d) < 0.1);
}

fn supportBox(pos: vec3f, R: mat3x3f, h: vec3f, dir: vec3f) -> vec3f {
  let sx = supportAxis(h.x, dot(R[0], dir));
  let sy = supportAxis(h.y, dot(R[1], dir));
  let sz = supportAxis(h.z, dot(R[2], dir));
  return pos + R[0] * sx + R[1] * sy + R[2] * sz;
}

fn clampIntoBox(p: vec3f, pos: vec3f, R: mat3x3f, h: vec3f) -> vec3f {
  let l = clamp(transpose(R) * (p - pos), -h, h);
  return pos + R * l;
}

fn obbOverlap(pA: vec3f, RA: mat3x3f, hA: vec3f, pB: vec3f, RB: mat3x3f, hB: vec3f) -> ObbContact {
  var res: ObbContact;
  res.hit = false;
  res.pen = 0.0;
  res.normal = vec3f(0.0, 1.0, 0.0);
  res.point = (pA + pB) * 0.5;

  let toA = pA - pB;
  var minPen = 1e9;
  var bestAxis = vec3f(0.0, 1.0, 0.0);

  // Test 6 face axes (3 from A, 3 from B).
  for (var i = 0; i < 6; i++) {
    var axis = RA[0];
    if (i == 1) { axis = RA[1]; }
    else if (i == 2) { axis = RA[2]; }
    else if (i == 3) { axis = RB[0]; }
    else if (i == 4) { axis = RB[1]; }
    else if (i == 5) { axis = RB[2]; }

    let projA = abs(dot(RA[0], axis)) * hA.x + abs(dot(RA[1], axis)) * hA.y + abs(dot(RA[2], axis)) * hA.z;
    let projB = abs(dot(RB[0], axis)) * hB.x + abs(dot(RB[1], axis)) * hB.y + abs(dot(RB[2], axis)) * hB.z;
    let dist = abs(dot(toA, axis));
    let pen = projA + projB - dist;
    if (pen <= 0.0) { return res; }
    if (pen < minPen) {
      minPen = pen;
      bestAxis = select(-axis, axis, dot(toA, axis) >= 0.0);
    }
  }

  // Test 9 edge-edge cross axes with slight preference for face axes (stability on stacks).
  for (var i = 0; i < 3; i++) {
    let axA = RA[i];
    for (var j = 0; j < 3; j++) {
      let axB = RB[j];
      let raw = cross(axA, axB);
      let l2 = dot(raw, raw);
      if (l2 < 1e-4) { continue; }
      let axis = raw * inverseSqrt(l2);
      let projA = abs(dot(RA[0], axis)) * hA.x + abs(dot(RA[1], axis)) * hA.y + abs(dot(RA[2], axis)) * hA.z;
      let projB = abs(dot(RB[0], axis)) * hB.x + abs(dot(RB[1], axis)) * hB.y + abs(dot(RB[2], axis)) * hB.z;
      let dist = abs(dot(toA, axis));
      let pen = projA + projB - dist;
      if (pen <= 0.0) { return res; }
      if (pen * 1.04 < minPen) {
        minPen = pen;
        bestAxis = select(-axis, axis, dot(toA, axis) >= 0.0);
      }
    }
  }

  // Deepest support point pair midpoint along the minimum penetration axis.
  let supA = supportBox(pA, RA, hA, -bestAxis);
  let supB = supportBox(pB, RB, hB, bestAxis);
  res.hit = true;
  res.pen = minPen;
  res.normal = bestAxis;
  // (between the two, and inside both: where faces overlap, under the overlap)
  res.point = clampIntoBox(clampIntoBox((supA + supB) * 0.5, pA, RA, hA), pB, RB, hB);
  return res;
}

// ── Pass D: AVBD Primal-Dual Contact + Coulomb Friction Iteration ──────────
@compute @workgroup_size(64)
fn avbdSolvePass(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= sp.bodyCount || id >= MAX_BODIES) { return; }
  var body = bodiesIn[id];
  if (body.pos.w <= 0.0) {
    bodiesOut[id] = body;
    return;
  }
  if (body.spin.w > SLEEP_AT) {
    // Asleep: held, and not solved. In the first round it wakes if a moving neighbour reaches it, or if nothing holds
    // it up any longer (no ground under it and no box under it).
    if (ip.iterIndex == 0u) {
      let Rs = quatMat(body.quat);
      var held = floorGap(id, body.pos.xyz, Rs, body.halfExt.xyz, STEP_UP) <= 0.45;
      var wake = false;
      let sCount = min(neighborCounts[id], MAX_NEIGH);
      for (var ni = 0u; ni < sCount; ni++) {
        let oid = neighbors[id * MAX_NEIGH + ni];
        if (oid >= sp.bodyCount) { continue; }
        let ob = bodiesIn[oid];
        if (ob.pos.w <= 0.0) { continue; }
        if (ob.spin.w <= SLEEP_AT && dot(ob.vel.xyz, ob.vel.xyz) > 4.0) { wake = true; break; }
        if (!held) {
          let c = obbOverlap(body.pos.xyz, Rs, body.halfExt.xyz, ob.pos.xyz, quatMat(ob.quat), ob.halfExt.xyz + vec3f(0.15));
          if (c.hit && c.normal.y > 0.5) { held = true; }
        }
      }
      if (wake || !held) { body.spin.w = 0.0; }
    }
    bodiesOut[id] = body;
    return;
  }

  let dt = sp.dt;
  let invDt2 = sp.invDt * sp.invDt;
  let invMass = body.pos.w;
  let mass = 1.0 / invMass;
  let h = body.halfExt.xyz;
  let mu = max(body.colorMat.w, 0.1);

  let R = quatMat(body.quat);
  let Rprev = quatMat(body.prevQuat);

  // Box principal inertia tensor in world frame: I_k = m * (a^2 + b^2) / 3.
  let ix = mass * (h.y * h.y + h.z * h.z) / 3.0;
  let iy = mass * (h.x * h.x + h.z * h.z) / 3.0;
  let iz = mass * (h.x * h.x + h.y * h.y) / 3.0;
  let Iw0 = R[0] * (R[0].x * ix) + R[1] * (R[1].x * iy) + R[2] * (R[2].x * iz);
  let Iw1 = R[0] * (R[0].y * ix) + R[1] * (R[1].y * iy) + R[2] * (R[2].y * iz);
  let Iw2 = R[0] * (R[0].z * ix) + R[1] * (R[1].z * iy) + R[2] * (R[2].z * iz);

  // Inertial regularization (M / h^2) * (x_tilde - x).
  let mScale = mass * invDt2;
  var hL00 = mScale; var hL01 = 0.0; var hL02 = 0.0;
  var hL11 = mScale; var hL12 = 0.0; var hL22 = mScale;
  var gLin = (body.inertPos.xyz - body.pos.xyz) * mScale;

  var hA00 = Iw0.x * invDt2; var hA01 = Iw0.y * invDt2; var hA02 = Iw0.z * invDt2;
  var hA11 = Iw1.y * invDt2; var hA12 = Iw1.z * invDt2; var hA22 = Iw2.z * invDt2;
  let dThetaInert = deltaTheta(body.quat, body.inertQuat);
  var gAng = vec3f(
    hA00 * dThetaInert.x + hA01 * dThetaInert.y + hA02 * dThetaInert.z,
    hA01 * dThetaInert.x + hA11 * dThetaInert.y + hA12 * dThetaInert.z,
    hA02 * dThetaInert.x + hA12 * dThetaInert.y + hA22 * dThetaInert.z
  );

  // 1. Ground and wall contact at each of the 8 OBB corners + Coulomb friction.
  let kGround = sp.betaGround * mScale;
  // (a box falling fast goes deeper in one step than a kerb is high: what it fell this step is not a wall)
  let stepUp = STEP_UP + max(0.0, -body.vel.y) * dt;
  var groundDual = body.inertPos.w;
  var maxGroundPen = 0.0;
  var groundHits = 0.0;
  for (var ci = 0u; ci < 8u; ci++) {
    let sx = select(-h.x, h.x, (ci & 1u) != 0u);
    let sy = select(-h.y, h.y, (ci & 2u) != 0u);
    let sz = select(-h.z, h.z, (ci & 4u) != 0u);
    let localC = vec3f(sx, sy, sz);
    let r = R * localC;
    let worldP = body.pos.xyz + r;
    let wp = wallPush(id, worldP, stepUp);
    if (wp.z > 0.0) {
      let wn = vec3f(wp.x, 0.0, wp.y);
      let wPen = min(wp.z, 4.0);
      let fnMag = kGround * wPen;
      gLin += wn * fnMag;
      hL00 += kGround * wn.x * wn.x;
      hL22 += kGround * wn.z * wn.z;
      let rxn = cross(r, wn);
      gAng += rxn * fnMag;
      hA00 += kGround * rxn.x * rxn.x;
      hA01 += kGround * rxn.x * rxn.y;
      hA02 += kGround * rxn.x * rxn.z;
      hA11 += kGround * rxn.y * rxn.y;
      hA12 += kGround * rxn.y * rxn.z;
      hA22 += kGround * rxn.z * rxn.z;
      let prevCorner = body.prevPos.xyz + Rprev * localC;
      let disp = worldP - prevCorner;
      let tang = disp - wn * dot(disp, wn);
      let tangLen = length(tang);
      if (tangLen > 1e-5) {
        let kT = kGround * 0.45;
        let ftMag = min(kT * tangLen, mu * fnMag);
        let ft = -tang * (ftMag / tangLen);
        gLin += ft;
        gAng += cross(r, ft);
        let kEff = min(kT, (mu * fnMag) / max(tangLen, 1e-3));
        hL00 += kEff * (1.0 - wn.x * wn.x);
        hL11 += kEff;
        hL22 += kEff * (1.0 - wn.z * wn.z);
      }
      continue;
    }
    let pen = floorAt(id, worldP.xz) - worldP.y;
    if (pen > 0.0 && pen < stepUp) {
      groundHits += 1.0;
      maxGroundPen = max(maxGroundPen, pen);
      let fnMag = min(groundDual * 0.25 + kGround * pen, kGround * 4.0);
      // Normal force along +Y.
      gLin.y += fnMag;
      hL11 += kGround;
      // Torque r x (0, fnMag, 0) = (-r.z * fnMag, 0, r.x * fnMag); j_ang = (-r.z, 0, r.x).
      gAng += vec3f(-r.z * fnMag, 0.0, r.x * fnMag);
      hA00 += kGround * r.z * r.z;
      hA02 -= kGround * r.z * r.x;
      hA22 += kGround * r.x * r.x;

      // Coulomb friction opposing horizontal corner slip since start of step.
      let prevCorner = body.prevPos.xyz + Rprev * localC;
      let slipXZ = worldP.xz - prevCorner.xz;
      let slipLen = length(slipXZ);
      if (slipLen > 1e-5) {
        let kT = kGround * 0.65;
        let ftMag = min(kT * slipLen, mu * fnMag);
        let ft = -slipXZ * (ftMag / slipLen);
        gLin.x += ft.x;
        gLin.z += ft.y;
        let f3 = vec3f(ft.x, 0.0, ft.y);
        gAng += cross(r, f3);
        let kEff = min(kT, (mu * fnMag) / max(slipLen, 1e-3));
        hL00 += kEff;
        hL22 += kEff;
        hA00 += kEff * r.y * r.y;
        hA11 += kEff * (r.x * r.x + r.z * r.z);
        hA22 += kEff * r.y * r.y;
      }
    }
  }
  if (groundHits > 0.0) {
    groundDual = clamp(groundDual + kGround * maxGroundPen * 0.35, 0.0, kGround * 3.0);
  } else {
    groundDual = 0.0;
  }

  // 2. Box-box OBB contacts from the heap-truncated neighbor list (<= 32 neighbors).
  let nCount = min(neighborCounts[id], MAX_NEIGH);
  let nBase = id * MAX_NEIGH;
  var woke = false;
  var supported = groundHits > 0.0;
  for (var ni = 0u; ni < nCount; ni++) {
    let oid = neighbors[nBase + ni];
    if (oid >= sp.bodyCount) { continue; }
    let ob = bodiesIn[oid];
    if (ob.pos.w <= 0.0) { continue; }
    let Ro = quatMat(ob.quat);
    let c = obbOverlap(body.pos.xyz, R, h, ob.pos.xyz, Ro, ob.halfExt.xyz);
    if (!c.hit) { continue; }

    // (a sleeping neighbour is held still: it does not give)
    let mEff = 1.0 / (invMass + select(ob.pos.w, 0.0, ob.spin.w > SLEEP_AT));
    let kBox = sp.betaBox * mEff * invDt2;
    let pen = min(c.pen, min(h.x, min(h.y, h.z)) * 1.6);
    let fnMag = kBox * pen;
    let n = c.normal;
    let r = c.point - body.pos.xyz;
    if (n.y > 0.5) { supported = true; }

    // Wake sleeping body when hit by a moving neighbor.
    if (ob.spin.w < 0.2 && dot(ob.vel.xyz, ob.vel.xyz) > 4.0) { woke = true; }

    gLin += n * fnMag;
    hL00 += kBox * n.x * n.x;
    hL01 += kBox * n.x * n.y;
    hL02 += kBox * n.x * n.z;
    hL11 += kBox * n.y * n.y;
    hL12 += kBox * n.y * n.z;
    hL22 += kBox * n.z * n.z;

    let rxn = cross(r, n);
    gAng += rxn * fnMag;
    hA00 += kBox * rxn.x * rxn.x;
    hA01 += kBox * rxn.x * rxn.y;
    hA02 += kBox * rxn.x * rxn.z;
    hA11 += kBox * rxn.y * rxn.y;
    hA12 += kBox * rxn.y * rxn.z;
    hA22 += kBox * rxn.z * rxn.z;

    // Relative tangential Coulomb friction between box pair.
    let dA = body.pos.xyz - body.prevPos.xyz;
    let dB = ob.pos.xyz - ob.prevPos.xyz;
    let relDisp = dA - dB;
    let tang = relDisp - n * dot(relDisp, n);
    let tangLen = length(tang);
    if (tangLen > 1e-5) {
      let muPair = min(mu, max(ob.colorMat.w, 0.1));
      let kT = kBox * 0.45;
      let ftMag = min(kT * tangLen, muPair * fnMag);
      let ft = -tang * (ftMag / tangLen);
      gLin += ft;
      gAng += cross(r, ft);
      let kEff = min(kT, (muPair * fnMag) / max(tangLen, 1e-3));
      hL00 += kEff * (1.0 - n.x * n.x);
      hL11 += kEff * (1.0 - n.y * n.y);
      hL22 += kEff * (1.0 - n.z * n.z);
    }
  }

  // Primal block step with relaxation for rock-solid Jacobi AVBD convergence.
  let relax = select(0.72, 0.62, ip.iterIndex > 0u);
  let maxStep = max(min(h.x, min(h.y, h.z)) * 0.85, 0.75);
  let dx = clampVec3(solveSpd3(hL00, hL01, hL02, hL11, hL12, hL22, gLin) * relax, maxStep);
  let dth = clampVec3(solveSpd3(hA00, hA01, hA02, hA11, hA12, hA22, gAng) * (relax * 0.85), 0.32);

  let nextPos = body.pos.xyz + dx;
  let nextQuat = integrateQuat(body.quat, dth, 1.0);
  if (isFiniteVec3(nextPos)) {
    body.pos = vec4f(nextPos, invMass);
    body.quat = nextQuat;
  }
  body.inertPos.w = groundDual;
  body.prevPos.w = select(0.0, 1.0, supported);
  if (woke) { body.spin.w = 0.0; }
  bodiesOut[id] = body;
}

// How far a box has to move to be off the person who stands there: out of an upright capsule, and always some way to
// the side, so that what lands on a head slides off it and does not lie there.
fn personPush(id: u32, pos: vec3f, R: mat3x3f, h: vec3f) -> vec3f {
  if (sp.person.w < 0.5) { return vec3f(0.0); }
  let foot = sp.person.xyz + vec3f(0.0, PERSON_WIDE, 0.0);
  let tall = PERSON_TALL - 2.0 * PERSON_WIDE;
  if (length(pos - foot - vec3f(0.0, clamp(pos.y - foot.y, 0.0, tall), 0.0)) > PERSON_WIDE + length(h)) { return vec3f(0.0); }
  var on = foot + vec3f(0.0, clamp(pos.y - foot.y, 0.0, tall), 0.0);
  let near = clampIntoBox(on, pos, R, h);
  on.y = foot.y + clamp(near.y - foot.y, 0.0, tall);
  let off = clampIntoBox(on, pos, R, h) - on;
  let far = length(off);
  if (far >= PERSON_WIDE) { return vec3f(0.0); }
  // Out along the ground from the middle of the body; one that came down on that very spot, by its number.
  var side = pos.xz - on.xz;
  let long = length(side);
  let turn = f32(id) * 2.399963;
  side = select(vec2f(cos(turn), sin(turn)), side / max(long, 1e-4), long > 0.3);
  var way = vec3f(side.x, 0.0, side.y);
  var deep = PERSON_WIDE - far;
  if (far > 1e-3) { way = normalize(vec3f(off.x / far + way.x * 0.7, max(off.y / far, 0.0), off.z / far + way.z * 0.7)); }
  else { deep = PERSON_WIDE + dot(abs(transpose(R) * way), h) - long; }
  return way * min(deep, PERSON_PUSH);
}

// ── Pass E: Finalize Velocities, Ground Clamp & Sleep Stabilization ────────
@compute @workgroup_size(64)
fn finalizePass(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= sp.bodyCount || id >= MAX_BODIES) { return; }
  var body = bodiesOut[id];
  if (body.pos.w <= 0.0 || body.spin.w > SLEEP_AT) { return; }

  let dt = sp.dt;
  let R = quatMat(body.quat);
  let stepUp = STEP_UP + max(0.0, -body.vel.y) * dt;

  // Hard horizontal wall guarantee so boxes thrown against a building bounce off and rest at its foot (#332).
  var pushX = 0.0;
  var pushZ = 0.0;
  var wallHit = false;
  var wallN = vec2f(0.0);
  let hf = body.halfExt.xyz;
  // Off the person first: a wall and the ground have the last word.
  let aside = personPush(id, body.pos.xyz, R, hf);
  body.pos += vec4f(aside, 0.0);
  for (var ci = 0u; ci < 8u; ci++) {
    let local = vec3f(select(-hf.x, hf.x, (ci & 1u) != 0u), select(-hf.y, hf.y, (ci & 2u) != 0u), select(-hf.z, hf.z, (ci & 4u) != 0u));
    let c = body.pos.xyz + R * local;
    let wp = wallPush(id, c, stepUp);
    if (wp.z > 0.0) {
      wallHit = true;
      let dx = wp.x * (wp.z + 0.02);
      let dz = wp.y * (wp.z + 0.02);
      if (abs(dx) > abs(pushX)) { pushX = dx; }
      if (abs(dz) > abs(pushZ)) { pushZ = dz; }
      wallN += wp.xy;
    }
  }
  if (wallHit) {
    body.pos.x += pushX;
    body.pos.z += pushZ;
  }

  // Hard ground floor guarantee so no corner can tunnel below the ground under it.
  var gap = floorGap(id, body.pos.xyz, R, hf, stepUp);
  if (gap < 0.0) {
    body.pos.y -= gap;
    gap = 0.0;
  }

  let vPred = body.vel.xyz;
  var vel = (body.pos.xyz - body.prevPos.xyz) * sp.invDt;
  // What was pushed out of a deep overlap must not be launched: no faster than the step predicted, and a little.
  // A stop is not held back: a box falling at 150 cells/s that lands is stopped by what it lands on (#332).
  let most = length(vPred) + 32.0;
  let speed = length(vel);
  if (speed > most) {
    vel *= most / speed;
  }
  // Pushed off a person it slides away at no more than a shove, or at the speed it came with.
  let flat = length(vel.xz);
  let shove = max(length(vPred.xz), PERSON_SHOVE);
  if (dot(aside, aside) > 0.0 && flat > shove) { vel = vec3f(vel.x * shove / flat, vel.y, vel.z * shove / flat); }
  var spin = deltaTheta(body.prevQuat, body.quat) * sp.invDt;

  if (wallHit) {
    let nLen = length(wallN);
    if (nLen > 1e-4) {
      let wn = wallN / nLen;
      let vnPred = dot(vPred.xz, wn);
      let vn = dot(vel.xz, wn);
      let minOut = select(0.0, -vnPred * 0.18, vnPred < -10.0);
      if (vn < minOut) {
        vel.x += wn.x * (minOut - vn);
        vel.z += wn.y * (minOut - vn);
      }
    }
  }

  let nearGround = gap <= 0.45;
  let onBox = body.prevPos.w > 0.5;
  let supported = nearGround || onBox;
  // Landed on a box: it stops going down, as on the ground. Its velocity is where the solve left it, and a fall
  // the penalty only half undid would carry it on through the pile in the next step (#332).
  if (onBox && !nearGround) { vel.y = max(vel.y, -2.0); }
  if (nearGround) {
    // Low-restitution concrete/stone floor rebound (e ~ 0.18) + contact rolling/sliding friction.
    // (the bounce is a target from the speed it came down at, before the solve: a landing from above 10 cells/s
    // rebounds; a box at rest, falling only by one step's gravity, does not)
    let maxBounceY = max(0.0, -vPred.y * 0.18);
    if (vPred.y < -10.0) { vel.y = max(vel.y, maxBounceY); }
    vel.y = clamp(vel.y, -2.0, maxBounceY);
    let slideDamp = exp(-5.0 * dt);
    vel.x *= slideDamp;
    vel.z *= slideDamp;
    spin *= exp(-6.0 * dt);
  }

  // Mild aerodynamic + angular damping.
  let linDamp = exp(-0.45 * dt);
  let angDamp = exp(-1.6 * dt);
  vel = clampVec3(vel * linDamp, 1200.0);
  spin = clampVec3(spin * angDamp, 36.0);

  let speed2 = dot(vel, vel);
  let spin2 = dot(spin, spin);
  // Held up by the ground or by a box under it, and slow: it falls asleep, in a pile as on the ground.
  if (supported && speed2 < 9.0 && spin2 < 0.85) {
    body.spin.w += dt;
    if (body.spin.w > 0.25) {
      vel *= 0.25;
      spin *= 0.25;
    }
    if (body.spin.w > SLEEP_AT) {
      vel = vec3f(0.0);
      spin = vec3f(0.0);
    }
  } else {
    body.spin.w = max(0.0, body.spin.w - dt * 3.0);
  }

  if (!isFiniteVec3(body.pos.xyz)) {
    body.pos = vec4f(0.0, 0.0, 0.0, 0.0);
    vel = vec3f(0.0);
    spin = vec3f(0.0);
  }

  body.vel = vec4f(vel, body.vel.w);
  body.spin = vec4f(spin, body.spin.w);
  bodiesOut[id] = body;
}
`

const RENDER_WGSL = /* wgsl */ `
${AVBD_STRUCT_WGSL}

struct DrawU {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, day: f32,
  forward: vec3f, hasWorld: f32,
  sun: vec3f, anchorX: f32,
  anchorY: f32, anchorZ: f32, pad0: f32, pad1: f32,
}
@group(0) @binding(0) var<uniform> u: DrawU;
@group(0) @binding(1) var<storage, read> bodies: array<AvbdBody>;
${LOCAL_LIGHTS_STRUCT}
@group(0) @binding(2) var<uniform> localLights: LocalLights;
${GLOBALS}
@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var sunMap: texture_2d_array<f32>;
${SUNLIT}
${LIGHT}
${localLightsEval()}

const NEAR_Z = ${NEAR.toFixed(1)};
const FAR_Z = ${FAR.toFixed(1)};

fn quatMat(q: vec4f) -> mat3x3f {
  let x = q.x;
  let y = q.y;
  let z = q.z;
  let w = q.w;
  let xx = x * x;
  let yy = y * y;
  let zz = z * z;
  let xy = x * y;
  let xz = x * z;
  let yz = y * z;
  let wx = w * x;
  let wy = w * y;
  let wz = w * z;
  return mat3x3f(
    vec3f(1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)),
    vec3f(2.0 * (xy - wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx)),
    vec3f(2.0 * (xz + wy), 2.0 * (yz - wx), 1.0 - 2.0 * (xx + yy))
  );
}

struct RubbleOut {
  @builtin(position) clipPos: vec4f,
  @location(0) worldRel: vec3f,
  @location(1) norm: vec3f,
  @location(2) localUvw: vec3f,
  @location(3) @interpolate(flat) albedo: vec3f,
  @location(4) @interpolate(flat) ember: f32,
  @location(5) @interpolate(flat) bodySeed: f32,
}

fn rubbleHash(c: vec3i) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u);
  h ^= h >> 16u;
  h *= 0x45d9f3bu;
  h ^= h >> 16u;
  return f32(h & 0xFFFFu) / 65535.0;
}

@vertex fn vs(
  @location(0) localPos: vec3f,
  @location(1) localNorm: vec3f,
  @builtin(instance_index) inst: u32,
) -> RubbleOut {
  let body = bodies[inst];
  var out: RubbleOut;
  if (body.pos.w <= 0.0) {
    out.clipPos = vec4f(0.0, 0.0, -2.0, 1.0);
    out.worldRel = vec3f(0.0);
    out.norm = vec3f(0.0, 1.0, 0.0);
    out.localUvw = vec3f(0.0);
    out.albedo = vec3f(0.0);
    out.ember = 0.0;
    out.bodySeed = 0.0;
    return out;
  }

  let R = quatMat(body.quat);
  // Each corner is knocked in by its own share, so what flies is a broken piece and not a box. What collides stays the box.
  let corner = vec3i(localPos) + vec3i(i32(inst % 1024u) * 7);
  let knocked = vec3f(rubbleHash(corner), rubbleHash(corner + vec3i(101, 0, 0)), rubbleHash(corner + vec3i(0, 211, 0)));
  let chipped = localPos * (vec3f(1.0) - 0.46 * knocked);
  let worldPos = body.pos.xyz + R * (chipped * body.halfExt.xyz);
  let anchor = vec3f(u.anchorX, u.anchorY, u.anchorZ);
  let worldRel = worldPos - anchor;
  let seen = worldRel - u.eye;
  let depthZ = dot(seen, u.forward);

  out.clipPos = vec4f(
    dot(seen, u.right) / (u.tanHalf * u.aspect),
    dot(seen, u.up) / u.tanHalf,
    NEAR_Z,
    depthZ
  );
  out.worldRel = seen;
  out.norm = normalize(R * localNorm);
  out.localUvw = localPos;
  out.albedo = body.colorMat.rgb;
  out.ember = body.halfExt.w;
  out.bodySeed = f32(inst % 1024u) * 0.37;
  return out;
}

fn shadeRubble(in: RubbleOut) -> vec4f {
  let rd = normalize(in.worldRel);
  // Quantize into 4x4x4 sub-voxels, brick mortar courses, and fine surface grain so rubble reads as voxel masonry chunks.
  let sub = vec3i(clamp(floor((in.localUvw * 0.5 + 0.5) * 4.0), vec3f(0.0), vec3f(3.0)));
  let seedOff = vec3i(i32(in.bodySeed * 31.0), i32(in.bodySeed * 17.0), i32(in.bodySeed * 53.0));
  let subTone = (rubbleHash(sub + seedOff) - 0.5) * 0.28;
  let courseY = fract((in.localUvw.y * 0.5 + 0.5) * 3.0);
  let row = floor((in.localUvw.y * 0.5 + 0.5) * 3.0);
  let courseX = fract((in.localUvw.x * 0.5 + 0.5 + in.localUvw.z * 0.5) * 2.0 + row * 0.5);
  let mortarMask = min(
    smoothstep(0.0, 0.08, courseY) * smoothstep(0.0, 0.08, 1.0 - courseY),
    smoothstep(0.0, 0.07, courseX) * smoothstep(0.0, 0.07, 1.0 - courseX)
  );
  let mortar = mix(0.74, 1.0, mortarMask);
  let grainCell = vec3i(floor((in.localUvw * 0.5 + 0.5) * 12.0));
  let grain = 0.94 + 0.12 * rubbleHash(grainCell + seedOff);
  let facet = vec3f(
    rubbleHash(sub + vec3i(11, 0, 0) + seedOff) - 0.5,
    rubbleHash(sub + vec3i(0, 17, 0) + seedOff) - 0.5,
    rubbleHash(sub + vec3i(0, 0, 23) + seedOff) - 0.5
  ) * 0.22;
  // (the face as it is drawn, turned to the eye: its corners are knocked in, so the box's own normal is not it)
  let drawn = cross(dpdx(in.worldRel), dpdy(in.worldRel));
  let face = select(normalize(in.norm), normalize(drawn) * select(1.0, -1.0, dot(drawn, rd) > 0.0), dot(drawn, drawn) > 1e-12);
  let n = normalize(face + facet * (0.45 + 0.55 * (1.0 - mortarMask)));

  let e = vec3f(1.0) - abs(in.localUvw);
  let edgeDist = max(min(e.x, e.y), min(max(e.x, e.y), e.z));
  let bevel = 0.78 + 0.22 * smoothstep(0.0, 0.14, edgeDist);
  let albedo = clamp(in.albedo * bevel * (1.0 + subTone) * mortar * grain, vec3f(0.16), vec3f(1.2));

  var col = vec3f(0.0);
  if (u.hasWorld > 0.5 && g.levels > 0u) {
    var direct = max(dot(n, u.sun), 0.0);
    if (direct > 0.0) {
      let sunny = sunlit(in.worldRel + u.eye, n, 0u);
      if (sunny >= 0.0) { direct *= sunny; }
    }
    col = shade(albedo, n, rd, u.sun, direct, 1.0, 0.88, 0.0);
  } else {
    let direct = max(dot(n, u.sun), 0.0);
    let above = 0.5 + 0.5 * n.y;
    let sunCol = vec3f(1.35, 1.24, 1.08) * mix(0.05, 1.0, u.day);
    let skyCol = mix(vec3f(0.10, 0.10, 0.11), vec3f(0.24, 0.30, 0.42), above) * mix(0.08, 1.0, u.day);
    col = albedo * (sunCol * direct * 1.45 + skyCol);
  }
  // The street's lamps light a chunk as they light a shard (debris-shards-wgsl.ts), by the same share: without them it was a
  // dark block on a lit pavement (#2590).
  col += evalLocalLights(in.worldRel + u.eye, n, rd, albedo, 0.88, 0.0, 0.0) * 0.4;

  // Heat holds in patches of the chunk, which shrink as it cools. (A line of light along every edge drew each chunk as a
  // box of bright wire, #2590.)
  if (in.ember > 0.005) {
    let p = (in.localUvw * 0.5 + 0.5) * 3.3 + vec3f(seedOff);
    let c = vec3i(floor(p));
    let f = smoothstep(vec3f(0.0), vec3f(1.0), fract(p));
    let low = mix(mix(rubbleHash(c), rubbleHash(c + vec3i(1, 0, 0)), f.x), mix(rubbleHash(c + vec3i(0, 1, 0)), rubbleHash(c + vec3i(1, 1, 0)), f.x), f.y);
    let high = mix(mix(rubbleHash(c + vec3i(0, 0, 1)), rubbleHash(c + vec3i(1, 0, 1)), f.x), mix(rubbleHash(c + vec3i(0, 1, 1)), rubbleHash(c + vec3i(1, 1, 1)), f.x), f.y);
    let hot = smoothstep(1.02 - in.ember * 0.5, 1.3 - in.ember * 0.5, mix(low, high, f.z) + (grain - 0.94) * 1.6);
    col += mix(vec3f(0.9, 0.12, 0.01), vec3f(3.0, 0.95, 0.12), hot) * (hot * min(1.0, in.ember * 2.0));
  }
  return vec4f(max(col, vec3f(0.0)), 1.0);
}

@fragment fn fs(in: RubbleOut) -> @location(0) vec4f {
  return shadeRubble(in);
}

struct RubbleVelOut {
  @location(0) colour: vec4f,
  @location(1) vel: vec2f,
}

// Writes (2.0, 2.0) "no history" velocity sentinel for dynamic rubble boxes (#1181).
@fragment fn fsVel(in: RubbleOut) -> RubbleVelOut {
  return RubbleVelOut(shadeRubble(in), vec2f(2.0, 2.0));
}
`

/** Unit cube [-1, 1]^3 with 36 vertices (position vec3f + outward normal vec3f, CCW outward). */
function buildUnitCube(): Float32Array<ArrayBuffer> {
  const faces: { n: [number, number, number]; v: [number, number, number][] }[] = [
    { n: [1, 0, 0], v: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]] },
    { n: [-1, 0, 0], v: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]] },
    { n: [0, 1, 0], v: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]] },
    { n: [0, -1, 0], v: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]] },
    { n: [0, 0, 1], v: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
    { n: [0, 0, -1], v: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]] },
  ]
  const out = new Float32Array(new ArrayBuffer(36 * 6 * 4))
  let o = 0
  const push = (p: [number, number, number], n: [number, number, number]) => {
    out[o++] = p[0]; out[o++] = p[1]; out[o++] = p[2]
    out[o++] = n[0]; out[o++] = n[1]; out[o++] = n[2]
  }
  for (const f of faces) {
    push(f.v[0], f.n); push(f.v[1], f.n); push(f.v[2], f.n)
    push(f.v[0], f.n); push(f.v[2], f.n); push(f.v[3], f.n)
  }
  return out
}

export interface RubbleBurstOptions {
  /** Confirmed floor from the paged world worker. */
  floor?: Float32Array
  /** True when the paged worker will deliver the 64×64 floor tile asynchronously via `applyFloor` (#2855). */
  deferFloor?: boolean
  /** Initial ember glow intensity in `[0, 1]` (default 0.35). */
  emberHeat?: number
  /** Outward launch speed multiplier (default 1). */
  speedScale?: number
  /** Box half-extent range `[min, max]` in cells (default `[1.6, 3.4]`). */
  halfExtentRange?: readonly [number, number]
  /** Friction coefficient (default 0.72). */
  friction?: number
  /** Optional deterministic seed. */
  seed?: number
}

export interface AvbdRubbleStats {
  capacity: number
  active: number
  steps: number
  groundY: number
  iterations: number
}

/** The top of what is under (x, z), looked for down from y (cells): what rubble thrown there lands on. */
export type RubbleGround = (x: number, y: number, z: number) => number
/** Fills `out` (`n * n`, row-major `j * n + i`) with surface heights at `(x0 + i * step, z0 + j * step)` around
 *  `fromY` (cells) in one call, avoiding 4,096 per-sample crossings on the page thread (#332). */
export type RubbleTileFill = (x0: number, z0: number, step: number, n: number, fromY: number, out: Float32Array) => void
export type RubbleFloorSource = RubbleGround | { readonly fillTile: RubbleTileFill }

export interface AvbdRubble {
  /** Spawns a burst of up to `RUBBLE_SLAB` dynamic rubble boxes around `center` (cells), returning number spawned.
   *  `groundY` is the floor everywhere round it when the rubble was made without a `ground`. */
  spawnBurst(
    center: readonly [number, number, number],
    radius: number,
    count: number,
    groundY: number,
    color?: readonly [number, number, number],
    options?: RubbleBurstOptions,
  ): number
  /** Marks any live slab whose floor tile overlaps `box` (`[x0, y0, z0, x1, y1, z1]` cells) to re-sample before the
   *  next step, so craters, cuts and later blasts open under existing or just-thrown rubble (#332). */
  refresh(box: readonly [number, number, number, number, number, number]): void
  floors(): Floor[]
  applyFloor(tile: FloorImage): void
  /** Steps GPU compute AVBD solver (`dt` seconds of the world's time) with ZERO CPU readback. Time stopped (`dt` 0)
   *  stops it; slowed, it steps once 1/240 s is owed. */
  step(encoder: GPUCommandEncoder, dt: number): void
  /** Where somebody on foot stands (their feet, cells), or nobody: from the next step on boxes are pushed off them. The
   *  rubble is in no other solver, so their own body in the core never meets it (#2590). */
  stand(feet: readonly number[] | null): void
  /** Records zero-copy instanced rubble boxes into an active `(to.color, to.depth)` render pass. */
  draw(pass: GPURenderPassEncoder, view: View, sunBindGroup?: GPUBindGroup, aspect?: number, writeVelocity?: boolean): void
  /** Convenience helper: opens a load/store render pass on `(to.color, to.depth)` (plus optional `velocity`) and draws rubble. */
  drawTo(encoder: GPUCommandEncoder, to: Target, view: View, sunBindGroup?: GPUBindGroup, velocity?: GPUTextureView | null): void
  /** Updates fallback viewport aspect ratio when `draw()` is called without explicit `aspect`. */
  setViewport(width: number, height: number): void
  /** Updates fallback sun direction and daylight factor. */
  light(sun: readonly number[], day?: number): void
  /** Clears all rubble slots on the GPU. */
  clear(): void
  readonly count: number
  readonly stats: AvbdRubbleStats
  /** Primary GPU-resident `bodies: array<AvbdBody>` storage buffer (zero-copy render source). */
  readonly bodiesBuffer: GPUBuffer
  /** Per-body truncated neighbor count buffer (`array<u32, 4096>`, each <= 32). */
  readonly neighborCountsBuffer: GPUBuffer
  readonly sunBindGroupLayout: GPUBindGroupLayout
  dispose(): void
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface AvbdPipelines {
  readonly compLayout0: GPUBindGroupLayout
  readonly compLayout1: GPUBindGroupLayout
  readonly rendLayout0: GPUBindGroupLayout
  readonly sunLayout: GPUBindGroupLayout
  readonly predictPipe: GPUComputePipeline
  readonly clearPipe: GPUComputePipeline
  readonly insertPipe: GPUComputePipeline
  readonly neighPipe: GPUComputePipeline
  readonly solvePipe: GPUComputePipeline
  readonly finalizePipe: GPUComputePipeline
  readonly renderPipe: GPURenderPipeline
  readonly renderVelPipe: GPURenderPipeline
}

/**
 * The rubble's layouts and eight pipelines, once a device and scene format (#1878). `createAvbdRubble` ran after the
 * loader and made them then, as `lazy` compiles, so a first destruction compiled eight pipelines. The warmup now makes
 * them behind the loader (`warmAvbdRubblePipelines`, no body or grid buffers) and the pass reuses them.
 */
const avbdPipelineMemo = new WeakMap<GPUDevice, Map<string, Promise<AvbdPipelines>>>()

function avbdPipelinesFor(device: GPUDevice, format: GPUTextureFormat): Promise<AvbdPipelines> {
  let byFormat = avbdPipelineMemo.get(device)
  if (!byFormat) { byFormat = new Map(); avbdPipelineMemo.set(device, byFormat) }
  let made = byFormat.get(format)
  if (!made) {
    const building = buildAvbdPipelines(device, format)
    made = building
    byFormat.set(format, building)
    // A failed build is forgotten so the next caller can try again.
    building.catch(() => { if (byFormat.get(format) === building) byFormat.delete(format) })
  }
  return made
}

/** Compiles the rubble's pipelines and nothing else, so a phone pays for no body, grid or floor memory (#1878). */
export async function warmAvbdRubblePipelines(device: GPUDevice, format: GPUTextureFormat): Promise<void> {
  await avbdPipelinesFor(device, format)
}

/** No solver instance or slabs. bodyCount = 0, but broadphaseClear still writes 64 buckets. */
export async function prepareAvbdWarmDraw(device: GPUDevice, format: GPUTextureFormat): Promise<WarmDraw> {
  const p = await avbdPipelinesFor(device, format)
  return ctx => {
    const storage = (size: number) => ({ buffer: warmupBuffer(ctx, size, GPUBufferUsage.STORAGE) })
    const zero = { buffer: warmupBuffer(ctx, Math.max(GLOBALS_BYTES, 32 + SLABS * 16, LIGHTS_BYTES), GPUBufferUsage.UNIFORM) }
    const body = storage(AVBD_BODY_BYTES)
    const map = warmupTexture(ctx, { size: [1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
      .createView({ dimension: '2d-array' })
    const compute = ctx.encoder.beginComputePass({ label: 'warmup-avbd' })
    compute.setBindGroup(0, warmupGroup(ctx, p.compLayout0, zero, body, storage(AVBD_BODY_BYTES),
      storage(64 * 4), storage(4), storage(4), storage(4), storage(4), storage(4), map))
    compute.setBindGroup(1, warmupGroup(ctx, p.compLayout1, zero))
    for (const pipe of [p.predictPipe, p.clearPipe, p.insertPipe, p.neighPipe, p.solvePipe, p.finalizePipe]) {
      compute.setPipeline(pipe)
      compute.dispatchWorkgroups(1)
    }
    compute.end()
    const cube = warmupBuffer(ctx, 3 * 24, GPUBufferUsage.VERTEX)
    const draw = warmupGroup(ctx, p.rendLayout0, zero, body, zero)
    const sun = warmupGroup(ctx, p.sunLayout, zero, map)
    for (const pipe of [p.renderPipe, p.renderVelPipe]) {
      const pass = warmupPass(ctx, pipe, pipe === p.renderPipe ? [ctx.colorView] : [ctx.colorView, ctx.velocityView])
      pass.setBindGroup(0, draw)
      pass.setBindGroup(1, sun)
      pass.setVertexBuffer(0, cube)
      pass.draw(3)
      pass.end()
    }
  }
}

async function buildAvbdPipelines(device: GPUDevice, format: GPUTextureFormat): Promise<AvbdPipelines> {
  const [compMod, rendMod] = await Promise.all([
    shader(device, 'avbd-rubble-compute', COMPUTE_WGSL),
    shader(device, 'avbd-rubble-render', RENDER_WGSL),
  ])

  const C = GPUShaderStage.COMPUTE
  const compLayout0 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: C, buffer: { type: 'storage' } },
      { binding: 3, visibility: C, buffer: { type: 'storage' } },
      { binding: 4, visibility: C, buffer: { type: 'storage' } },
      { binding: 5, visibility: C, buffer: { type: 'storage' } },
      { binding: 6, visibility: C, buffer: { type: 'storage' } },
      { binding: 7, visibility: C, buffer: { type: 'storage' } },
      { binding: 8, visibility: C, buffer: { type: 'storage' } },
      { binding: 9, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
    ],
  })
  const compLayout1 = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: C, buffer: {} }],
  })
  const compPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [compLayout0, compLayout1] })

  const rendLayout0 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  const sunLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
    ],
  })
  const rendPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [rendLayout0, sunLayout] })

  const renderVertexState: GPUVertexState = {
    module: rendMod,
    entryPoint: 'vs',
    buffers: [{
      arrayStride: 24,
      stepMode: 'vertex',
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x3' },
        { shaderLocation: 1, offset: 12, format: 'float32x3' },
      ],
    }],
  }
  const [predictPipe, clearPipe, insertPipe, neighPipe, solvePipe, finalizePipe, renderPipe, renderVelPipe] = await Promise.all([
    createComputePipelineAsync(device, { label: 'avbd-predict', layout: compPipeLayout, compute: { module: compMod, entryPoint: 'predictPass' } }, { warmPhase: 'first5m' }),
    createComputePipelineAsync(device, { label: 'avbd-bp-clear', layout: compPipeLayout, compute: { module: compMod, entryPoint: 'broadphaseClear' } }, { warmPhase: 'first5m' }),
    createComputePipelineAsync(device, { label: 'avbd-bp-insert', layout: compPipeLayout, compute: { module: compMod, entryPoint: 'broadphaseInsert' } }, { warmPhase: 'first5m' }),
    createComputePipelineAsync(device, { label: 'avbd-neighbors', layout: compPipeLayout, compute: { module: compMod, entryPoint: 'buildNeighbors' } }, { warmPhase: 'first5m' }),
    createComputePipelineAsync(device, { label: 'avbd-solve', layout: compPipeLayout, compute: { module: compMod, entryPoint: 'avbdSolvePass' } }, { warmPhase: 'first5m' }),
    createComputePipelineAsync(device, { label: 'avbd-finalize', layout: compPipeLayout, compute: { module: compMod, entryPoint: 'finalizePass' } }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'avbd-rubble-draw',
      layout: rendPipeLayout,
      vertex: renderVertexState,
      fragment: { module: rendMod, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list', cullMode: 'back' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'avbd-rubble-draw-vel',
      layout: rendPipeLayout,
      vertex: renderVertexState,
      fragment: { module: rendMod, entryPoint: 'fsVel', targets: [{ format }, { format: 'rg16float' }] },
      primitive: { topology: 'triangle-list', cullMode: 'back' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    }, { warmPhase: 'first5m' }),
  ])
  return { compLayout0, compLayout1, rendLayout0, sunLayout, predictPipe, clearPipe, insertPipe, neighPipe, solvePipe, finalizePipe, renderPipe, renderVelPipe }
}

export async function createAvbdRubble(
  device: GPUDevice,
  format: GPUTextureFormat,
  march?: Marcher,
  ground?: RubbleFloorSource,
  options?: { readonly maxBodies?: number },
): Promise<AvbdRubble> {
  const { compLayout0, compLayout1, rendLayout0, sunLayout, predictPipe, clearPipe, insertPipe, neighPipe, solvePipe, finalizePipe, renderPipe, renderVelPipe } = await avbdPipelinesFor(device, format)

  const activeSlabs = Math.max(1, Math.min(SLABS, Math.floor((options?.maxBodies ?? MAX_RUBBLE_BODIES) / RUBBLE_SLAB)))
  const maxBodies = activeSlabs * RUBBLE_SLAB
  const bodyBytes = maxBodies * AVBD_BODY_BYTES
  const bodiesA = device.createBuffer({
    label: 'avbd-bodies-A',
    size: bodyBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const bodiesB = device.createBuffer({
    label: 'avbd-bodies-B',
    size: bodyBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const bucketCounts = device.createBuffer({ label: 'avbd-bp-counts', size: HASH_BUCKETS * 4, usage: GPUBufferUsage.STORAGE })
  const bucketItems = device.createBuffer({ label: 'avbd-bp-items', size: HASH_BUCKETS * HASH_BUCKET_CAP * 4, usage: GPUBufferUsage.STORAGE })
  const candIds = device.createBuffer({ label: 'avbd-cand-ids', size: maxBodies * MAX_CANDIDATES * 4, usage: GPUBufferUsage.STORAGE })
  const candKeys = device.createBuffer({ label: 'avbd-cand-keys', size: maxBodies * MAX_CANDIDATES * 4, usage: GPUBufferUsage.STORAGE })
  const neighbors = device.createBuffer({ label: 'avbd-neighbors', size: maxBodies * MAX_NEIGHBORS * 4, usage: GPUBufferUsage.STORAGE })
  const neighborCounts = device.createBuffer({
    label: 'avbd-neighbor-counts',
    size: maxBodies * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  })

  const STEP_BYTES = 48 + SLABS * 16
  const stepUniformBuf = device.createBuffer({ label: 'avbd-step-u', size: STEP_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const stepBufAb = new ArrayBuffer(STEP_BYTES)
  const stepF32 = new Float32Array(stepBufAb)
  const stepU32 = new Uint32Array(stepBufAb)

  // Separate pre-baked uniform buffers for each AVBD iteration to avoid writeBuffer clobbering.
  const iterBinds: GPUBindGroup[] = []
  const iterBufs: GPUBuffer[] = []
  for (let i = 0; i < AVBD_ITERATIONS; i++) {
    const buf = device.createBuffer({ label: `avbd-iter-${i}`, size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(buf, 0, new Uint32Array([i, 0, 0, 0]))
    iterBufs.push(buf)
    iterBinds.push(device.createBindGroup({ layout: compLayout1, entries: [{ binding: 0, resource: { buffer: buf } }] }))
  }

  // Each slab's floor: a layer of heights (cells), its corner and spacing told in the step's uniforms.
  const floors = device.createTexture({
    label: 'avbd-floors',
    size: [TILE_N, TILE_N, activeSlabs],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  const floorsView = floors.createView({ dimension: '2d-array' })
  const tileHeights = new Float32Array(new ArrayBuffer(TILE_N * TILE_N * 4))

  // Ping-pong bind groups: A->B reads bodiesA / writes bodiesB; B->A reads bodiesB / writes bodiesA.
  const makeCompBind = (src: GPUBuffer, dst: GPUBuffer) =>
    device.createBindGroup({
      layout: compLayout0,
      entries: [
        { binding: 0, resource: { buffer: stepUniformBuf } },
        { binding: 1, resource: { buffer: src } },
        { binding: 2, resource: { buffer: dst } },
        { binding: 3, resource: { buffer: bucketCounts } },
        { binding: 4, resource: { buffer: bucketItems } },
        { binding: 5, resource: { buffer: candIds } },
        { binding: 6, resource: { buffer: candKeys } },
        { binding: 7, resource: { buffer: neighbors } },
        { binding: 8, resource: { buffer: neighborCounts } },
        { binding: 9, resource: floorsView },
      ],
    })
  const compAtoB = makeCompBind(bodiesA, bodiesB)
  const compBtoA = makeCompBind(bodiesB, bodiesA)

  const cubeData = buildUnitCube()
  const cubeVB = device.createBuffer({ label: 'avbd-cube-vb', size: cubeData.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(cubeVB, 0, cubeData)

  const drawUniformBuf = device.createBuffer({ label: 'avbd-draw-u', size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const drawF32 = new Float32Array(new ArrayBuffer(96))
  // (no lamps without a march: a zeroed buffer counts none)
  const noLights = march ? null : device.createBuffer({ label: 'avbd-no-lights', size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const drawBind = device.createBindGroup({
    layout: rendLayout0,
    entries: [
      { binding: 0, resource: { buffer: drawUniformBuf } },
      { binding: 1, resource: { buffer: bodiesA } },
      { binding: 2, resource: { buffer: march?.localLights.buffer ?? noLights! } },
    ],
  })

  // Fallback sun bind group for standalone usage without a bound Marcher.
  const dummyGlobals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const dummySun = device.createTexture({ size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const fallbackSunBind = device.createBindGroup({
    layout: sunLayout,
    entries: [
      { binding: 0, resource: { buffer: dummyGlobals } },
      { binding: 1, resource: dummySun.createView({ dimension: '2d-array' }) },
    ],
  })

  let cachedSun: { march: Marcher; group: GPUBindGroup } | null = null
  const resolveSun = (override?: GPUBindGroup): { group: GPUBindGroup; hasWorld: number } => {
    if (override) return { group: override, hasWorld: 1 }
    const active = march ?? (globalThis as { engine?: { march?: Marcher } }).engine?.march
    if (!active) return { group: fallbackSunBind, hasWorld: 0 }
    if (cachedSun?.march !== active) {
      cachedSun = {
        march: active,
        group: device.createBindGroup({
          layout: sunLayout,
          entries: [
            { binding: 0, resource: { buffer: active.globals } },
            { binding: 1, resource: active.sun.all },
          ],
        }),
      }
    }
    return { group: cachedSun.group, hasWorld: 1 }
  }

  // Zero-initialize bodiesA/B on creation.
  const zeroBuf = new Float32Array(new ArrayBuffer(bodyBytes))
  device.queue.writeBuffer(bodiesA, 0, zeroBuf)
  device.queue.writeBuffer(bodiesB, 0, zeroBuf)

  let highWater = 0
  let defaultGroundY = 0
  // When each slab was thrown, by the rubble's own clock (seconds stepped), and -Infinity while it is free. Its boxes
  // are gone by LIFE (predictPass), so the slab is free again then, and nothing past the last slab in use is stepped.
  const slabBorn = new Float64Array(activeSlabs).fill(-Infinity)
  const slabX0 = new Float32Array(activeSlabs)
  const slabZ0 = new Float32Array(activeSlabs)
  const slabFrom = new Float32Array(activeSlabs)
  const slabGround = new Float32Array(activeSlabs)
  let slabDirty = 0
  let clock = 0
  let owed = 0
  // (half a second past LIFE: the step that ages its boxes past it is still dispatched)
  const live = (k: number) => clock - slabBorn[k] <= LIFE + 0.5
  const settleHighWater = () => {
    let top = 0
    for (let k = 0; k < activeSlabs; k++) if (live(k)) top = k + 1
    highWater = top * RUBBLE_SLAB
  }
  const fillTile = ground && typeof ground === 'object' ? ground.fillTile : null
  const sampleGround = typeof ground === 'function' ? ground : null
  const fillSlabTile = (slab: number, prepared?: Float32Array, deferFloor = false) => {
    const x0 = slabX0[slab], z0 = slabZ0[slab], from = slabFrom[slab], groundY = slabGround[slab]
    if (prepared) {
      tileHeights.set(prepared)
    } else if (deferFloor) {
      tileHeights.fill(groundY)
    } else if (fillTile) {
      fillTile(x0, z0, TILE_STEP, TILE_N, from, tileHeights)
    } else if (sampleGround) {
      for (let j = 0; j < TILE_N; j++) for (let i = 0; i < TILE_N; i++) {
        const h = sampleGround(x0 + i * TILE_STEP, from, z0 + j * TILE_STEP)
        tileHeights[j * TILE_N + i] = Number.isFinite(h) ? h : groundY
      }
    } else {
      tileHeights.fill(groundY)
    }
    let minFloor = groundY
    for (let idx = 0; idx < TILE_N * TILE_N; idx++) {
      const h = tileHeights[idx]
      if (!Number.isFinite(h)) tileHeights[idx] = groundY
      else if (h < minFloor) minFloor = h
    }
    device.queue.writeTexture({ texture: floors, origin: [0, 0, slab] }, tileHeights, { bytesPerRow: TILE_N * 4, rowsPerImage: TILE_N }, [TILE_N, TILE_N, 1])
    stepF32.set([x0, z0, 1 / TILE_STEP, minFloor - 200], 12 + slab * 4)
  }
  let stepCount = 0
  let burstSeq = 1
  let defaultAspect = 16 / 9
  let sunDir: [number, number, number] = [0.52, 0.62, 0.59]
  let dayLevel = 1

  const uploadScratch = new Float32Array(new ArrayBuffer(RUBBLE_SLAB * AVBD_BODY_BYTES))

  const draw = (pass: GPURenderPassEncoder, view: View, sunBindGroup?: GPUBindGroup, aspect?: number, writeVelocity = false) => {
    if (highWater === 0) return
    const anchorX = Math.floor(view.eye[0] / 64) * 64
    const anchorY = Math.floor(view.eye[1] / 64) * 64
    const anchorZ = Math.floor(view.eye[2] / 64) * 64
    const { group: sunGroup, hasWorld } = resolveSun(sunBindGroup)
    const useAspect = aspect ?? defaultAspect

    drawF32[0] = view.eye[0] - anchorX; drawF32[1] = view.eye[1] - anchorY; drawF32[2] = view.eye[2] - anchorZ; drawF32[3] = view.tanHalf
    drawF32[4] = view.right[0]; drawF32[5] = view.right[1]; drawF32[6] = view.right[2]; drawF32[7] = useAspect
    drawF32[8] = view.up[0]; drawF32[9] = view.up[1]; drawF32[10] = view.up[2]; drawF32[11] = dayLevel
    drawF32[12] = view.forward[0]; drawF32[13] = view.forward[1]; drawF32[14] = view.forward[2]; drawF32[15] = hasWorld
    drawF32[16] = sunDir[0]; drawF32[17] = sunDir[1]; drawF32[18] = sunDir[2]; drawF32[19] = anchorX
    drawF32[20] = anchorY; drawF32[21] = anchorZ; drawF32[22] = 0; drawF32[23] = 0
    device.queue.writeBuffer(drawUniformBuf, 0, drawF32)

    pass.setPipeline(writeVelocity ? renderVelPipe : renderPipe)
    pass.setBindGroup(0, drawBind)
    pass.setBindGroup(1, sunGroup)
    pass.setVertexBuffer(0, cubeVB)
    pass.draw(36, highWater)
  }

  return {
    bodiesBuffer: bodiesA,
    neighborCountsBuffer: neighborCounts,
    sunBindGroupLayout: sunLayout,
    get count() { return highWater },
    get stats(): AvbdRubbleStats {
      return {
        capacity: maxBodies,
        active: highWater,
        steps: stepCount,
        groundY: defaultGroundY,
        iterations: AVBD_ITERATIONS,
      }
    },
    setViewport(width, height) {
      if (width > 0 && height > 0) defaultAspect = width / height
    },
    light(sun, day = 1) {
      const len = Math.hypot(sun[0], sun[1], sun[2]) || 1
      sunDir = [sun[0] / len, sun[1] / len, sun[2] / len]
      dayLevel = day
    },
    clear() {
      highWater = 0
      slabBorn.fill(-Infinity)
      slabDirty = 0
      owed = 0
      device.queue.writeBuffer(bodiesA, 0, zeroBuf)
      device.queue.writeBuffer(bodiesB, 0, zeroBuf)
    },
    floors() {
      const out: Floor[] = []
      for (let k = 0; k < activeSlabs; k++) if (live(k)) out.push({ x: slabX0[k], z: slabZ0[k], from: slabFrom[k] })
      return out
    },
    applyFloor({ x, z, from, heights }) {
      for (let k = 0; k < activeSlabs; k++) {
        if (!live(k) || x !== slabX0[k] || z !== slabZ0[k] || from !== slabFrom[k]) continue
        slabDirty &= ~(1 << k)
        fillSlabTile(k, heights)
      }
    },
    refresh(box) {
      if (highWater === 0 || (!fillTile && !sampleGround)) return
      const span = TILE_N * TILE_STEP
      for (let k = 0; k < activeSlabs; k++) {
        if (!live(k)) continue
        const x0 = slabX0[k], z0 = slabZ0[k]
        if (box[3] > x0 && box[0] < x0 + span && box[5] > z0 && box[2] < z0 + span) {
          slabDirty |= 1 << k
        }
      }
    },
    spawnBurst(center, radius, count, groundY, color, options) {
      const n = Math.max(0, Math.min(RUBBLE_SLAB, Math.floor(count)))
      if (n === 0) return 0
      defaultGroundY = groundY
      // The first free slab, or the oldest.
      let slab = -1, oldest = 0
      for (let k = 0; k < activeSlabs; k++) {
        if (!live(k)) { slab = k; break }
        if (slabBorn[k] < slabBorn[oldest]) oldest = k
      }
      if (slab < 0) slab = oldest
      slabBorn[slab] = clock
      // Its floor: 25.6 m tile around the blast (grid-snapped when deferred so consecutive
      // street blasts share cached worker floor tiles in `rubble_floor_cached`, #2855).
      const { x: x0, z: z0, from } = rubbleFloorOf(center, Boolean(options?.deferFloor))
      slabX0[slab] = x0
      slabZ0[slab] = z0
      slabFrom[slab] = from
      slabGround[slab] = groundY
      slabDirty &= ~(1 << slab)
      fillSlabTile(slab, options?.floor, Boolean(options?.deferFloor))
      const floorAt = (x: number, z: number) => {
        const i = Math.max(0, Math.min(TILE_N - 1, Math.round((x - x0) / TILE_STEP)))
        const j = Math.max(0, Math.min(TILE_N - 1, Math.round((z - z0) / TILE_STEP)))
        return tileHeights[j * TILE_N + i]
      }
      const seed = options?.seed ?? ((Math.imul(burstSeq++, 2654435761) ^ Math.imul(Math.round(center[0] * 10), 73856093)) >>> 0)
      const R = mulberry32(seed || 1)
      const baseCol: readonly [number, number, number] = color ?? [0.42, 0.39, 0.36]
      const ember = options?.emberHeat ?? 0.35
      const speedScale = options?.speedScale ?? 1
      const minH = options?.halfExtentRange?.[0] ?? 1.0
      const maxH = options?.halfExtentRange?.[1] ?? 2.2
      const friction = options?.friction ?? 0.72
      const spanR = Math.max(2, radius)

      {
        if (n < RUBBLE_SLAB) uploadScratch.fill(0, n * AVBD_BODY_FLOATS, RUBBLE_SLAB * AVBD_BODY_FLOATS)
        for (let i = 0; i < n; i++) {
          const o = i * AVBD_BODY_FLOATS
          const shape = R()
          const baseH = minH + R() * (maxH - minH)
          const hx = shape < 0.35 ? baseH * 1.25 : shape < 0.7 ? baseH * 0.65 : baseH
          const hy = shape < 0.35 ? Math.max(0.55, baseH * 0.48) : shape < 0.7 ? baseH * 0.55 : baseH * (0.65 + 0.4 * R())
          const hz = shape < 0.35 ? baseH * 0.95 : shape < 0.7 ? baseH * 1.22 : baseH * (0.7 + 0.45 * R())
          const maxExt = Math.hypot(hx, hy, hz)

          // Distribute uniformly inside sphere/hemisphere above groundY.
          let dx = 0, dy = 0, dz = 0
          do {
            dx = R() * 2 - 1
            dy = R() * 2 - 1
            dz = R() * 2 - 1
          } while (dx * dx + dy * dy + dz * dz > 1)
          let px = center[0] + dx * spanR
          let pz = center[2] + dz * spanR
          // Pull spawns that land inside an intact building wall back toward the open blast center (#332).
          let under = floorAt(px, pz)
          if (under > center[1] + 6) {
            for (let shrink = 0.6; shrink >= 0; shrink -= 0.3) {
              const tx = center[0] + dx * spanR * shrink
              const tz = center[2] + dz * spanR * shrink
              const tu = floorAt(tx, tz)
              if (tu <= center[1] + 6) { px = tx; pz = tz; under = tu; break }
            }
          }
          const py = Math.max((under <= center[1] + 6 ? under : groundY) + maxExt + 0.5, center[1] + Math.abs(dy) * spanR)

          // Random unit quaternion.
          let qx = R() * 2 - 1, qy = R() * 2 - 1, qz = R() * 2 - 1, qw = R() * 2 - 1
          const ql = Math.hypot(qx, qy, qz, qw) || 1
          qx /= ql; qy /= ql; qz /= ql; qw /= ql

          // Outward + upward burst velocity (in cells/s).
          const radialLen = Math.hypot(dx, dz) || 1
          const outSpeed = (18 + R() * 44) * speedScale
          const vx = (dx / radialLen) * outSpeed
          const vy = (24 + R() * 48) * speedScale
          const vz = (dz / radialLen) * outSpeed

          const sx = (R() - 0.5) * 14 * speedScale
          const sy = (R() - 0.5) * 14 * speedScale
          const sz = (R() - 0.5) * 14 * speedScale

          const vol = Math.max(1, 8 * hx * hy * hz)
          const invMass = 1 / (vol * 0.08)
          const shade = 0.78 + 0.38 * R()

          // pos + invMass
          uploadScratch[o] = px; uploadScratch[o + 1] = py; uploadScratch[o + 2] = pz; uploadScratch[o + 3] = invMass
          // quat
          uploadScratch[o + 4] = qx; uploadScratch[o + 5] = qy; uploadScratch[o + 6] = qz; uploadScratch[o + 7] = qw
          // vel + age
          uploadScratch[o + 8] = vx; uploadScratch[o + 9] = vy; uploadScratch[o + 10] = vz; uploadScratch[o + 11] = 0
          // spin + sleepTimer
          uploadScratch[o + 12] = sx; uploadScratch[o + 13] = sy; uploadScratch[o + 14] = sz; uploadScratch[o + 15] = 0
          // halfExt + emberHeat
          uploadScratch[o + 16] = hx; uploadScratch[o + 17] = hy; uploadScratch[o + 18] = hz; uploadScratch[o + 19] = ember * (0.5 + 0.5 * R())
          // colorMat + friction
          uploadScratch[o + 20] = baseCol[0] * shade
          uploadScratch[o + 21] = baseCol[1] * shade
          uploadScratch[o + 22] = baseCol[2] * shade
          uploadScratch[o + 23] = friction
          // prevPos
          uploadScratch[o + 24] = px; uploadScratch[o + 25] = py; uploadScratch[o + 26] = pz; uploadScratch[o + 27] = 0
          // prevQuat
          uploadScratch[o + 28] = qx; uploadScratch[o + 29] = qy; uploadScratch[o + 30] = qz; uploadScratch[o + 31] = qw
          // inertPos + groundLambda
          uploadScratch[o + 32] = px; uploadScratch[o + 33] = py; uploadScratch[o + 34] = pz; uploadScratch[o + 35] = 0
          // inertQuat
          uploadScratch[o + 36] = qx; uploadScratch[o + 37] = qy; uploadScratch[o + 38] = qz; uploadScratch[o + 39] = qw
        }
        // (the whole slab: what is past the burst is cleared of an older one's boxes)
        device.queue.writeBuffer(bodiesA, slab * RUBBLE_SLAB * AVBD_BODY_BYTES, uploadScratch, 0, RUBBLE_SLAB * AVBD_BODY_FLOATS)
      }
      settleHighWater()
      return n
    },
    stand(feet) {
      if (feet) stepF32.set([feet[0], feet[1], feet[2], 1], 8)
      else stepF32[11] = 0
    },
    step(encoder, dt) {
      if (highWater === 0) return
      if (slabDirty !== 0) {
        for (let k = 0; k < activeSlabs; k++) if ((slabDirty & (1 << k)) !== 0 && live(k)) fillSlabTile(k)
        slabDirty = 0
      }
      // Time stopped stops it; slowed, it is stepped once 1/240 s is owed, by what is owed (#332).
      if (dt > 0) owed += dt
      if (owed < 1 / 240) return
      const clampedDt = Math.min(1 / 30, owed)
      owed = 0
      clock += clampedDt

      stepF32[0] = clampedDt
      stepF32[1] = 1 / clampedDt
      stepF32[2] = -98.0 // the core's G (bodies.rs), cells/s^2
      stepF32[3] = 0
      stepF32[4] = 12.0 // spatial hash cell size (1.2 m)
      stepU32[5] = highWater
      stepF32[6] = 1.65 // betaGround
      stepF32[7] = 1.15 // betaBox
      device.queue.writeBuffer(stepUniformBuf, 0, stepBufAb)

      const bodyGroups = Math.ceil(highWater / 64)
      const hashGroups = Math.ceil(HASH_BUCKETS / 64)

      const pass = encoder.beginComputePass({ label: 'avbd-rubble-step' })
      // (a) Predict in-place on bodiesA (compBtoA writes bodiesA).
      pass.setPipeline(predictPipe)
      pass.setBindGroup(0, compBtoA)
      pass.setBindGroup(1, iterBinds[0])
      pass.dispatchWorkgroups(bodyGroups)

      // (b) Spatial-hash broadphase clear + insert (compAtoB reads bodiesA).
      pass.setPipeline(clearPipe)
      pass.setBindGroup(0, compAtoB)
      pass.dispatchWorkgroups(hashGroups)

      pass.setPipeline(insertPipe)
      pass.dispatchWorkgroups(bodyGroups)

      // (c) Per-body neighbor adjacency list with O(n log n) heap-sort truncation (>32).
      pass.setPipeline(neighPipe)
      pass.dispatchWorkgroups(bodyGroups)

      // (d) 4 AVBD primal-dual iterations ping-ponging A -> B -> A -> B -> A.
      pass.setPipeline(solvePipe)
      for (let it = 0; it < AVBD_ITERATIONS; it++) {
        pass.setBindGroup(0, (it & 1) === 0 ? compAtoB : compBtoA)
        pass.setBindGroup(1, iterBinds[it])
        pass.dispatchWorkgroups(bodyGroups)
      }

      // (e) Finalize velocities, floor clamp & rest-sleep stabilization in bodiesA.
      pass.setPipeline(finalizePipe)
      pass.setBindGroup(0, compBtoA)
      pass.setBindGroup(1, iterBinds[0])
      pass.dispatchWorkgroups(bodyGroups)
      pass.end()

      stepCount++
      settleHighWater()
    },
    draw,
    drawTo(encoder, to, view, sunBindGroup, velocity = null) {
      if (highWater === 0) return
      const hasVel = Boolean(velocity)
      const pass = encoder.beginRenderPass({
        label: 'avbd-rubble-draw',
        colorAttachments: hasVel
          ? [{ view: to.color, loadOp: 'load', storeOp: 'store' }, { view: velocity!, loadOp: 'load', storeOp: 'store' }]
          : [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      draw(pass, view, sunBindGroup, to.size[0] / to.size[1], hasVel)
      pass.end()
    },
    dispose() {
      bodiesA.destroy(); bodiesB.destroy()
      bucketCounts.destroy(); bucketItems.destroy()
      candIds.destroy(); candKeys.destroy()
      neighbors.destroy(); neighborCounts.destroy()
      stepUniformBuf.destroy()
      for (const b of iterBufs) b.destroy()
      cubeVB.destroy()
      floors.destroy()
      drawUniformBuf.destroy()
      noLights?.destroy()
      dummyGlobals.destroy(); dummySun.destroy()
    },
  }
}
