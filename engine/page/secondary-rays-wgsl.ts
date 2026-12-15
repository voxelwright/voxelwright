// Phase 6 (#1768): Wavefront Direction- & Tile-Sorted Secondary Rays (Compute WGSL).
//
// Sorts and compacts diffuse GI, GGX specular reflection, and short-range AO secondary rays into
// 256 coherent (64 octahedral direction x 4 coarse spatial quadrant) bins using a 100% WebGPU
// baseline 32-bit atomic counting sort + single-workgroup 256-bin Blelloch exclusive scan, then
// traces via `dispatchWorkgroupsIndirect` against the 4^3 brick occupancy grid with optional
// 6-axis NAADF empty-space jumping.
//
// Strictly deterministic WGSL (zero runtime-interpolated numbers) and <= 6 storage buffers per stage.
import { NAADF_COMMON_WGSL } from './secondary-accel-wgsl.ts'

export const RAY_SORT_BINS = 256
export const RAY_RECORD_WORDS = 8
export const RAY_RECORD_BYTES = RAY_RECORD_WORDS * 4 // 32 bytes

export const RAY_KIND_DIFFUSE = 0
export const RAY_KIND_SPECULAR = 1
export const RAY_KIND_AO = 2

/** Shared WGSL helpers for octahedral 8x8 direction binning, 32-byte SecondaryRay packing, and 4^3 brick + NAADF tracing. */
export const SECONDARY_RAY_COMMON_WGSL = /* wgsl */ `
const RAY_PI: f32 = 3.14159265359;
const RAY_SORT_BINS: u32 = 256u;
const RAY_WG_X: u32 = 32768u;
const RAY_KIND_DIFFUSE: u32 = 0u;
const RAY_KIND_SPECULAR: u32 = 1u;
const RAY_KIND_AO: u32 = 2u;

// Compact 32-byte secondary ray record (anchor-relative f32 origin, Rendering Rule 3).
struct SecondaryRay {
  // xyz: origin in anchor-relative cells, w: max distance in cells
  originTMax: vec4f,
  // xyz: unit ray direction, w: bitcast u32 packedMeta:
  //   bits [0..11]  px.x (0..4095)
  //   bits [12..23] px.y (0..4095)
  //   bits [24..25] rayKind (0=diffuse, 1=specular, 2=AO)
  //   bits [26..31] octBin (0..63)
  dirMeta: vec4f,
}

struct SecondaryRayParams {
  // xy: active renderSize, zw: 1 / renderSize
  renderInfo: vec4f,
  // xyz: anchor-relative camera eye (cells), w: nearDist (cells)
  camEyeNear: vec4f,
  // xyz: camera forward, w: farDist (cells)
  camFwdFar: vec4f,
  // xyz: camera right, w: tanHalf
  camRightTan: vec4f,
  // xyz: camera up, w: aspect
  camUpAspect: vec4f,
  // xyz: NAADF cascade-0 brick origin (in anchor-relative cells), w: brickCells (4.0)
  gridOriginCells: vec4f,
  // x: rayKind (0=diffuse, 1=specular, 2=AO), y: frameIdx, z: maxSteps, w: flags (bit0=useNaadf, bit1=normalUnorm)
  configU: vec4u,
  // x: maxDistDiffuse, y: maxDistSpecular, z: maxDistAo, w: normalBiasCells
  distParams: vec4f,
  // xyz: sunDir, w: capacityRays
  sunCap: vec4f,
  // xy: sub-pixel half-res G-Buffer jitter matching gbuffer.ts (jx * 0.5 - 0.25, jy * 0.5 - 0.25), zw: pad
  jitterInfo: vec4f,
}

struct RayDispatchArgsRW {
  wgX: atomic<u32>,
  wgY: atomic<u32>,
  wgZ: u32,
  activeCount: atomic<u32>,
}

const RAY_SCAN_WG_X: u32 = 32768u;

struct RayDispatchArgsRO {
  wgX: u32,
  wgY: u32,
  wgZ: u32,
  activeCount: u32,
}

fn rayIgn(p: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2f(0.06711056, 0.00583715))));
}

fn raySafeInvDir(d: vec3f) -> vec3f {
  let eps = 1e-6;
  return vec3f(
    select(1.0 / d.x, select(-1e6, 1e6, d.x >= 0.0), abs(d.x) < eps),
    select(1.0 / d.y, select(-1e6, 1e6, d.y >= 0.0), abs(d.y) < eps),
    select(1.0 / d.z, select(-1e6, 1e6, d.z >= 0.0), abs(d.z) < eps),
  );
}

fn rayMakeBasis(n: vec3f) -> mat3x3<f32> {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bt = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3<f32>(t, bt, n);
}

// Equal-area octahedral mapping (Cigolle et al. 2014) -> 8x8 = 64 directional bins in [0, 63].
fn rayOctBin64(dir: vec3f) -> u32 {
  let l1 = abs(dir.x) + abs(dir.y) + abs(dir.z);
  var p = dir.xy / max(l1, 1e-6);
  if (dir.z < 0.0) {
    let s = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (vec2f(1.0) - abs(p.yx)) * s;
  }
  let uv = clamp(p * 0.5 + vec2f(0.5), vec2f(0.0), vec2f(0.9999));
  let q = vec2u(floor(uv * 8.0));
  return min(q.y, 7u) * 8u + min(q.x, 7u);
}

// Combines 64 octahedral direction bins with 4 coarse screen quadrants (2x2 tiles of 32x32 px) -> 256 bins.
fn raySortBin(dir: vec3f, px: vec2u, renderSize: vec2u) -> u32 {
  let oct = rayOctBin64(dir);
  let qx = select(0u, 1u, px.x * 2u >= max(renderSize.x, 1u));
  let qy = select(0u, 1u, px.y * 2u >= max(renderSize.y, 1u));
  return (oct << 2u) | (qy << 1u) | qx;
}

fn rayPackMeta(px: vec2u, rayKind: u32, octBin: u32) -> u32 {
  return (px.x & 0xfffu)
    | ((px.y & 0xfffu) << 12u)
    | ((rayKind & 3u) << 24u)
    | ((octBin & 63u) << 26u);
}

fn rayUnpackPx(rayMeta: u32) -> vec2i {
  return vec2i(i32(rayMeta & 0xfffu), i32((rayMeta >> 12u) & 0xfffu));
}

fn rayUnpackKind(rayMeta: u32) -> u32 {
  return (rayMeta >> 24u) & 3u;
}

fn rayLinearDepth(rawDepth: f32, zNear: f32, zFar: f32) -> f32 {
  if (rawDepth <= 1e-7) { return zFar; }
  return min(zNear / rawDepth, zFar);
}

fn rayDecodeNormal(raw: vec3f, isUnorm: bool) -> vec3f {
  let n = select(raw, raw * 2.0 - vec3f(1.0), isUnorm);
  let l2 = dot(n, n);
  if (l2 < 1e-4) { return vec3f(0.0); }
  return n * inverseSqrt(l2);
}

// Generates a secondary ray for pixel px given G-Buffer depth, normal, and roughness.
struct GeneratedRay {
  valid: bool,
  ray: SecondaryRay,
  bin: u32,
}

fn generateSecondaryRay(
  px: vec2u,
  rawDepth: f32,
  rawNormal: vec3f,
  roughness: f32,
  p: SecondaryRayParams,
) -> GeneratedRay {
  let n = rayDecodeNormal(rawNormal, (p.configU.w & 2u) != 0u);
  if (rawDepth <= 1e-7 || dot(n, n) < 0.25) {
    return GeneratedRay(false, SecondaryRay(vec4f(0.0), vec4f(0.0)), 0u);
  }
  // Exact UV reconstruction matching gbuffer.ts:59-64 for both even & odd full-res dimensions when fullRes is provided in jitterInfo.zw.
  var uv: vec2f;
  if (p.jitterInfo.z > 0.0 && p.jitterInfo.w > 0.0) {
    let fpx = min(vec2f(px) * 2.0, vec2f(p.jitterInfo.z - 1.0, p.jitterInfo.w - 1.0));
    uv = (fpx + vec2f(0.5) + p.jitterInfo.xy) / p.jitterInfo.zw;
  } else {
    uv = (vec2f(px) + vec2f(0.5) + p.jitterInfo.xy) * p.renderInfo.zw;
  }
  let sx = (uv.x * 2.0 - 1.0) * p.camRightTan.w * p.camUpAspect.w;
  let sy = (1.0 - uv.y * 2.0) * p.camRightTan.w;
  let viewStep = p.camFwdFar.xyz + p.camRightTan.xyz * sx + p.camUpAspect.xyz * sy;
  let linZ = rayLinearDepth(rawDepth, p.camEyeNear.w, p.camFwdFar.w);
  let worldPos = p.camEyeNear.xyz + viewStep * linZ;
  let V = normalize(p.camEyeNear.xyz - worldPos);

  let frameIdx = p.configU.y;
  let pxF = vec2f(px);
  let blue1 = rayIgn(pxF + vec2f(f32(frameIdx & 63u) * 5.588238, f32((frameIdx >> 6u) & 63u) * 3.719283));
  let blue2 = rayIgn(pxF.yx + vec2f(17.13, 31.47));
  let u1 = fract(blue1 + fract(f32(frameIdx) * 0.7548776662));
  let u2 = fract(blue2 + fract(f32(frameIdx) * 0.5698402910));

  let rayKind = p.configU.x;
  let basis = rayMakeBasis(n);
  var rd = n;
  var tMax = p.distParams.x;

  if (rayKind == RAY_KIND_SPECULAR) {
    // GGX importance-sampled specular reflection lobe.
    let r = clamp(roughness, 0.045, 0.95);
    let a = r * r;
    let a2 = a * a;
    let phi = 2.0 * RAY_PI * u1;
    let cosTheta = sqrt(max(0.0, (1.0 - u2) / max(1.0 + (a2 - 1.0) * u2, 1e-5)));
    let sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
    let hLocal = vec3f(sinTheta * cos(phi), sinTheta * sin(phi), cosTheta);
    let H = normalize(basis * hLocal);
    rd = reflect(-V, H);
    if (dot(rd, n) <= 0.02) {
      rd = reflect(-V, n);
    }
    if (dot(rd, n) <= 0.02) {
      rd = n;
    }
    rd = normalize(rd);
    tMax = p.distParams.y;
  } else {
    // Cosine-weighted hemisphere ray (used for both diffuse GI and short-range AO).
    let phi = 2.0 * RAY_PI * u1;
    let rad = sqrt(clamp(u2, 0.0, 0.9995));
    let localDir = vec3f(rad * cos(phi), rad * sin(phi), sqrt(max(0.0, 1.0 - u2)));
    rd = normalize(basis * localDir);
    tMax = select(p.distParams.x, p.distParams.z, rayKind == RAY_KIND_AO);
  }

  let origin = worldPos + n * p.distParams.w;
  let oct = rayOctBin64(rd);
  let bin = raySortBin(rd, px, vec2u(p.renderInfo.xy));
  let rayMeta = rayPackMeta(px, rayKind, oct);
  return GeneratedRay(true, SecondaryRay(vec4f(origin, tMax), vec4f(rd, bitcast<f32>(rayMeta))), bin);
}

fn hasBrickVoxel(occ: vec2u, lx: u32, ly: u32, lz: u32) -> bool {
  let bit = lx + 4u * lz + 16u * ly;
  return ((select(occ.x, occ.y, bit >= 32u) >> (bit & 31u)) & 1u) != 0u;
}

struct BrickRayHit {
  hit: bool,
  tCells: f32,
  normal: vec3f,
  steps: u32,
  voxel: vec3i,
}

fn axisNormal(axis: u32, rd: vec3f) -> vec3f {
  if (axis == 0u) { return vec3f(select(1.0, -1.0, rd.x >= 0.0), 0.0, 0.0); }
  if (axis == 1u) { return vec3f(0.0, select(1.0, -1.0, rd.y >= 0.0), 0.0); }
  return vec3f(0.0, 0.0, select(1.0, -1.0, rd.z >= 0.0));
}
`

/**
 * Compute shader module for wavefront secondary-ray compaction, 256-bin direction+tile counting sort,
 * and indirect brick/NAADF ray tracing (plus unsorted baseline entry point for honest A/B timing).
 */
export const SECONDARY_RAYS_WGSL = /* wgsl */ `
${NAADF_COMMON_WGSL}
${SECONDARY_RAY_COMMON_WGSL}

@group(0) @binding(0) var<uniform> params: SecondaryRayParams;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var normalTex: texture_2d<f32>;
@group(0) @binding(3) var materialTex: texture_2d<f32>;
@group(0) @binding(4) var<storage, read_write> unsortedRays: array<SecondaryRay>;
@group(0) @binding(5) var<storage, read_write> rayBins: array<u32>;
@group(0) @binding(6) var<storage, read_write> binCounts: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> dispatchArgs: RayDispatchArgsRW;
@group(0) @binding(8) var genOutTex: texture_storage_2d<rgba16float, write>;

// Pass 1: Compact active pixels into unsortedRays[0..activeCount) and build 256-bin histogram.
@compute @workgroup_size(8, 8, 1)
fn cs_ray_gen_and_hist(@builtin(global_invocation_id) gid: vec3u) {
  let renderSize = vec2u(params.renderInfo.xy);
  if (gid.x >= renderSize.x || gid.y >= renderSize.y) { return; }
  let px = vec2i(gid.xy);
  let rawDepth = textureLoad(depthTex, px, 0);
  let rawN = textureLoad(normalTex, px, 0).xyz;
  let matLim = max(vec2i(textureDimensions(materialTex, 0)) - vec2i(1), vec2i(0));
  let rough = textureLoad(materialTex, min(px, matLim), 0).r;

  let gen = generateSecondaryRay(gid.xy, rawDepth, rawN, rough, params);
  if (!gen.valid) {
    textureStore(genOutTex, px, vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }

  let cap = u32(max(params.sunCap.w, 1.0));
  let slot = atomicAdd(&dispatchArgs.activeCount, 1u);
  if (slot >= cap) {
    // Clear overflow pixel cleanly so standalone sorted output never retains stale previous-frame values (#1768).
    textureStore(genOutTex, px, vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  unsortedRays[slot] = gen.ray;
  rayBins[slot] = gen.bin;
  atomicAdd(&binCounts[gen.bin], 1u);
}
`

/** Single-workgroup 256-bin Blelloch exclusive prefix sum + indirect dispatch setup. */
export const SECONDARY_RAY_SCAN_WGSL = /* wgsl */ `
struct RayDispatchArgsRW {
  wgX: atomic<u32>,
  wgY: atomic<u32>,
  wgZ: u32,
  activeCount: atomic<u32>,
}

const RAY_SCAN_WG_X: u32 = 32768u;

@group(0) @binding(0) var<storage, read_write> scanCounts: array<u32>;
@group(0) @binding(1) var<storage, read_write> scanOffsets: array<u32>;
@group(0) @binding(2) var<storage, read_write> scanCursors: array<u32>;
@group(0) @binding(3) var<storage, read_write> scanArgs: RayDispatchArgsRW;

var<workgroup> wgScan: array<u32, 256>;

@compute @workgroup_size(256, 1, 1)
fn cs_ray_prefix_sum(@builtin(local_invocation_id) lid: vec3u) {
  let tid = lid.x;
  let c = scanCounts[tid];
  wgScan[tid] = c;
  workgroupBarrier();

  // Up-sweep (reduction)
  var offset = 1u;
  for (var d = 128u; d > 0u; d = d >> 1u) {
    if (tid < d) {
      let ai = offset * (2u * tid + 1u) - 1u;
      let bi = offset * (2u * tid + 2u) - 1u;
      wgScan[bi] += wgScan[ai];
    }
    offset = offset << 1u;
    workgroupBarrier();
  }

  if (tid == 0u) {
    let total = wgScan[255u];
    wgScan[255u] = 0u;
    let totalWg = (total + 63u) / 64u;
    let wgX = min(totalWg, RAY_SCAN_WG_X);
    let wgY = select(1u, (totalWg + RAY_SCAN_WG_X - 1u) / RAY_SCAN_WG_X, totalWg > 0u);
    atomicStore(&scanArgs.wgX, wgX);
    atomicStore(&scanArgs.wgY, wgY);
    scanArgs.wgZ = 1u;
    atomicStore(&scanArgs.activeCount, total);
  }
  workgroupBarrier();

  // Down-sweep
  for (var d = 1u; d < 256u; d = d << 1u) {
    offset = offset >> 1u;
    if (tid < d) {
      let ai = offset * (2u * tid + 1u) - 1u;
      let bi = offset * (2u * tid + 2u) - 1u;
      let t = wgScan[ai];
      wgScan[ai] = wgScan[bi];
      wgScan[bi] += t;
    }
    workgroupBarrier();
  }

  scanOffsets[tid] = wgScan[tid];
  scanCursors[tid] = 0u;
}
`

/** Pass 3: Scatter compacted rays into direction+tile-sorted order. */
export const SECONDARY_RAY_SCATTER_WGSL = /* wgsl */ `
${NAADF_COMMON_WGSL}
${SECONDARY_RAY_COMMON_WGSL}

@group(0) @binding(0) var<uniform> scatParams: SecondaryRayParams;
@group(0) @binding(1) var<storage, read> scatUnsorted: array<SecondaryRay>;
@group(0) @binding(2) var<storage, read> scatBins: array<u32>;
@group(0) @binding(3) var<storage, read> scatOffsets: array<u32>;
@group(0) @binding(4) var<storage, read_write> scatCursors: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> scatSorted: array<SecondaryRay>;
@group(0) @binding(6) var<storage, read> scatArgs: RayDispatchArgsRO;

@compute @workgroup_size(64, 1, 1)
fn cs_ray_scatter(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.y * (RAY_WG_X * 64u) + gid.x;
  if (idx >= scatArgs.activeCount) { return; }
  let bin = min(scatBins[idx], 255u);
  let dst = scatOffsets[bin] + atomicAdd(&scatCursors[bin], 1u);
  scatSorted[dst] = scatUnsorted[idx];
}
`

/**
 * Trace module comparing wavefront-sorted indirect tracing vs unsorted 2D tracing against the
 * 4^3 paged brick occupancy grid + optional 6-axis NAADF empty-space acceleration.
 * Outputs `rgba16float`: rgb = hit normal / shaded sky-sun radiance, a = hitDist (or -1.0 on sky miss),
 * plus optional step-count telemetry buffer for deterministic benchmark verification.
 */
export const SECONDARY_RAY_TRACE_WGSL = /* wgsl */ `
${NAADF_COMMON_WGSL}
${SECONDARY_RAY_COMMON_WGSL}

@group(0) @binding(0) var<uniform> tp: SecondaryRayParams;
@group(0) @binding(1) var<storage, read> sortedRaysIn: array<SecondaryRay>;
@group(0) @binding(2) var<storage, read> traceArgs: RayDispatchArgsRO;
@group(0) @binding(3) var<storage, read> brickOcc: array<vec2u>;
@group(0) @binding(4) var<storage, read> naadfIn: array<u32>;
@group(0) @binding(5) var rayOutTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var<storage, read_write> traceStats: array<atomic<u32>>;

// Unsorted baseline bindings on @group(1) so both pipelines share the exact same traceBrickRay().
@group(1) @binding(0) var depthIn: texture_depth_2d;
@group(1) @binding(1) var normalIn: texture_2d<f32>;
@group(1) @binding(2) var materialIn: texture_2d<f32>;

fn traceSingleBrick4x4x4(
  roLocal: vec3f,
  rd: vec3f,
  invRd: vec3f,
  b: vec3i,
  tEnterBrick: f32,
  maxTBrick: f32,
  occ: vec2u,
  initAxis: u32,
) -> BrickRayHit {
  let bMin = vec3f(b);
  let pIn = clamp((roLocal + rd * tEnterBrick - bMin) * 4.0, vec3f(0.0), vec3f(3.9995));
  var cell = vec3i(floor(pIn));
  let stepDir = select(vec3i(-1), vec3i(1), rd >= vec3f(0.0));
  let ahead = select(vec3f(0.0), vec3f(1.0), rd >= vec3f(0.0));
  let axisOn = abs(rd) >= vec3f(1e-6);
  // Distance in brick units from roLocal to the next sub-voxel face inside this 4^3 brick.
  var tSide = select(
    vec3f(1e20),
    (bMin + (vec3f(cell) + ahead) * 0.25 - roLocal) * invRd,
    axisOn,
  );
  let tDelta = select(vec3f(1e20), abs(invRd) * 0.25, axisOn);
  var tCur = tEnterBrick;
  var curAxis = initAxis;

  for (var s = 0u; s < 12u; s++) {
    if (tCur > maxTBrick) { break; }
    if (hasBrickVoxel(occ, u32(cell.x), u32(cell.y), u32(cell.z))) {
      return BrickRayHit(true, tCur, axisNormal(curAxis, rd), s + 1u, b * 4 + cell);
    }
    if (tSide.x <= tSide.y && tSide.x <= tSide.z) {
      tCur = tSide.x;
      tSide.x += tDelta.x;
      cell.x += stepDir.x;
      curAxis = 0u;
    } else if (tSide.y <= tSide.z) {
      tCur = tSide.y;
      tSide.y += tDelta.y;
      cell.y += stepDir.y;
      curAxis = 1u;
    } else {
      tCur = tSide.z;
      tSide.z += tDelta.z;
      cell.z += stepDir.z;
      curAxis = 2u;
    }
    if (any(cell < vec3i(0)) || any(cell >= vec3i(4))) { break; }
  }
  return BrickRayHit(false, tCur, vec3f(0.0), 0u, vec3i(0));
}

fn traceBrickGrid(
  originCells: vec3f,
  rd: vec3f,
  maxDistCells: f32,
  maxSteps: u32,
  useNaadf: bool,
) -> BrickRayHit {
  let brickCells = max(tp.gridOriginCells.w, 1.0);
  let invBrick = 1.0 / brickCells;
  let roLocal = (originCells - tp.gridOriginCells.xyz) * invBrick;
  let invRd = raySafeInvDir(rd);
  let maxTBrick = maxDistCells * invBrick;

  // Clip ray to cascade brick grid bounds [0, 64) x [0, 32) x [0, 64).
  let gridMax = vec3f(NAADF_DIM);
  let axisOn = abs(rd) >= vec3f(1e-6);
  let t0v = select(vec3f(-1e20), (vec3f(0.0) - roLocal) * invRd, axisOn);
  let t1v = select(vec3f(1e20), (gridMax - roLocal) * invRd, axisOn);
  let tNearV = min(t0v, t1v);
  let tFarV = max(t0v, t1v);
  let tEnter = max(0.0, max(tNearV.x, max(tNearV.y, tNearV.z)));
  let tLeave = min(maxTBrick, min(tFarV.x, min(tFarV.y, tFarV.z)));
  if (tEnter >= tLeave) {
    return BrickRayHit(false, -1.0, vec3f(0.0), 0u, vec3i(0));
  }

  // Also reject rays whose inactive axis starts outside the grid.
  if (
    (!axisOn.x && (roLocal.x < 0.0 || roLocal.x >= gridMax.x))
    || (!axisOn.y && (roLocal.y < 0.0 || roLocal.y >= gridMax.y))
    || (!axisOn.z && (roLocal.z < 0.0 || roLocal.z >= gridMax.z))
  ) {
    return BrickRayHit(false, -1.0, vec3f(0.0), 0u, vec3i(0));
  }

  var t = tEnter;
  var p = roLocal + rd * (t + select(0.0, 1e-4, tEnter > 0.0));
  var b = clamp(vec3i(floor(p)), vec3i(0), NAADF_DIM_I - vec3i(1));
  var enterAxis = 0u;
  if (tNearV.y >= tNearV.x && tNearV.y >= tNearV.z) { enterAxis = 1u; }
  else if (tNearV.z >= tNearV.x) { enterAxis = 2u; }

  let unitBox = NaadfBox(0u, 0u, 0u, 0u, 0u, 0u, false, true);
  var steps = 0u;
  let stepLimit = clamp(maxSteps, 8u, 192u);

  for (var iter = 0u; iter < 192u; iter++) {
    if (iter >= stepLimit || t >= tLeave) { break; }
    if (any(b < vec3i(0)) || any(b >= NAADF_DIM_I)) { break; }
    steps += 1u;

    let idx = naadfIndex(vec3u(b), 0u);
    var jumpBox = unitBox;
    var isOcc = false;

    if (useNaadf) {
      let word = naadfIn[idx];
      let nb = naadfUnpack(word);
      if (nb.valid) {
        isOcc = nb.occupied;
        jumpBox = nb;
      } else {
        let occ = brickOcc[idx];
        isOcc = (occ.x | occ.y) != 0u;
      }
    } else {
      let occ = brickOcc[idx];
      isOcc = (occ.x | occ.y) != 0u;
    }

    if (isOcc) {
      let occ = brickOcc[idx];
      let sub = traceSingleBrick4x4x4(roLocal, rd, invRd, b, t, tLeave, occ, enterAxis);
      if (sub.hit) {
        return BrickRayHit(true, sub.tCells * brickCells, sub.normal, steps, sub.voxel);
      }
      // Passed through occupied brick without hitting a voxel -> exit single brick.
      let stepOut = naadfExitEmptyBox(roLocal, rd, invRd, b, unitBox, t);
      t = stepOut.tExit;
      enterAxis = stepOut.exitAxis;
      b = stepOut.nextBrick;
    } else {
      let stepOut = naadfExitEmptyBox(roLocal, rd, invRd, b, jumpBox, t);
      t = stepOut.tExit;
      enterAxis = stepOut.exitAxis;
      b = stepOut.nextBrick;
    }
  }
  return BrickRayHit(false, -1.0, vec3f(0.0), steps, vec3i(0));
}

fn shadeSecondaryHit(hit: BrickRayHit, rd: vec3f, rayKind: u32, maxDist: f32) -> vec4f {
  if (rayKind == RAY_KIND_AO) {
    let ao = select(1.0, clamp(hit.tCells / max(maxDist, 1.0), 0.0, 1.0), hit.hit);
    return vec4f(vec3f(ao), select(-1.0, hit.tCells, hit.hit));
  }
  if (!hit.hit) {
    let up = clamp(rd.y * 0.5 + 0.5, 0.0, 1.0);
    let sky = mix(vec3f(0.18, 0.22, 0.28), vec3f(0.32, 0.54, 0.92), up);
    return vec4f(sky, -1.0);
  }
  let ndotl = max(dot(hit.normal, normalize(tp.sunCap.xyz)), 0.0);
  let lit = vec3f(0.55, 0.52, 0.48) * (0.12 + 0.88 * ndotl);
  return vec4f(lit, hit.tCells);
}

// Sorted indirect wavefront trace: 64 coherent rays per workgroup (2D indirect grid safe past 4M rays).
@compute @workgroup_size(64, 1, 1)
fn cs_ray_trace_sorted(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.y * (RAY_WG_X * 64u) + gid.x;
  if (idx >= traceArgs.activeCount) { return; }
  let r = sortedRaysIn[idx];
  let rayMeta = bitcast<u32>(r.dirMeta.w);
  let px = rayUnpackPx(rayMeta);
  let rayKind = rayUnpackKind(rayMeta);
  let useNaadf = (tp.configU.w & 1u) != 0u;

  let hit = traceBrickGrid(r.originTMax.xyz, r.dirMeta.xyz, r.originTMax.w, tp.configU.z, useNaadf);
  let col = shadeSecondaryHit(hit, r.dirMeta.xyz, rayKind, r.originTMax.w);
  textureStore(rayOutTex, px, col);

  atomicAdd(&traceStats[0], hit.steps);
  atomicAdd(&traceStats[1], 1u);
  if (hit.hit) { atomicAdd(&traceStats[2], 1u); }
}

// Unsorted 2D baseline trace: traces the exact same rays without wavefront sorting for A/B timing.
@compute @workgroup_size(8, 8, 1)
fn cs_ray_trace_unsorted(@builtin(global_invocation_id) gid: vec3u) {
  let renderSize = vec2u(tp.renderInfo.xy);
  if (gid.x >= renderSize.x || gid.y >= renderSize.y) { return; }
  let px = vec2i(gid.xy);
  let rawDepth = textureLoad(depthIn, px, 0);
  let rawN = textureLoad(normalIn, px, 0).xyz;
  let matLim = max(vec2i(textureDimensions(materialIn, 0)) - vec2i(1), vec2i(0));
  let rough = textureLoad(materialIn, min(px, matLim), 0).r;

  let gen = generateSecondaryRay(gid.xy, rawDepth, rawN, rough, tp);
  if (!gen.valid) {
    textureStore(rayOutTex, px, vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let useNaadf = (tp.configU.w & 1u) != 0u;
  let hit = traceBrickGrid(gen.ray.originTMax.xyz, gen.ray.dirMeta.xyz, gen.ray.originTMax.w, tp.configU.z, useNaadf);
  let col = shadeSecondaryHit(hit, gen.ray.dirMeta.xyz, tp.configU.x, gen.ray.originTMax.w);
  textureStore(rayOutTex, px, col);

  atomicAdd(&traceStats[0], hit.steps);
  atomicAdd(&traceStats[1], 1u);
  if (hit.hit) { atomicAdd(&traceStats[2], 1u); }
}
`
