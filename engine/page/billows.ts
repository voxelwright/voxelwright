// Solid toroidal-roll explosion billows & close-range 3D flame tongues (#226).
//
// Ported from Small Magic (MIT) `src/billows.js` and `src/flames.js` into Voxelwright's raw
// WebGPU pipeline (1 cell = 0.1 m, Y-up, standard [0, 1] depth matching `to.depth`).
//
// Explosion billows are depth-tested solid subdivided icospheres arranged in three parts:
//   - cap   (46 instances): rising, flattening mushroom head
//   - stem  (14 instances): ascending column beneath the cap
//   - skirt (24 instances): expanding ground shock ring, first to dissipate
// Every billow's pose, overturning rotation, crust cooling, and eat-away dissolution is a pure
// function of `age = clock - born`, so Time Rewind (`setClock`) runs explosions backward cleanly.
//
// Close-range burning cells (< 240 cells = 24 m) spawn depth-tested instanced 3D tapered flame
// tubes (10x8 rings) with rising swellings, snaking bends, neck pinch-off, and view-angle
// temperature shading (white-gold core to orange-red rim).
import { DEPTH, FAR, NEAR, shader, type Target } from '../probe/gpu.ts'
import { VELOCITY_FORMAT, type OverlayTemporal, type View } from './march.ts'
import { REACTIVE_FORMAT } from './taa.ts'
import { createRenderPipelineAsync, warmupBuffer, warmupGroup, warmupPass, warmupTexture, type HiddenWarmupFrameContext } from './pipeline-registry.ts'

/** The picture smoke is drawn into when it is drawn smaller than the scene's (#1878): it needs an alpha, which the scene's format may not have. */
export const SMALL_SMOKE_FORMAT: GPUTextureFormat = 'rgba16float'
/**
 * What the small picture keeps of its smoke beside the colour. How near it is (`q`, 64 over the cells to it) and the
 * square of that, so that how deep it goes is known too, blended as the colour is: by these, spread (puffs.ts) leaves
 * out what stands behind a thing too thin for the small picture's depth. And its reactive weight for TAA, the most of
 * any, as at full size.
 */
export const SMALL_SMOKE_NOTES: readonly GPUColorTargetState[] = [
  { format: 'rg16float', blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } },
  { format: REACTIVE_FORMAT, blend: { color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' }, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'max' } } },
]
export const NOTED = /* wgsl */ `
struct SmallOut { @location(0) colour: vec4f, @location(1) nearness: vec4f, @location(2) reactive: vec4f }
fn noted(z: f32, thick: f32, colour: vec4f, reactive: f32) -> SmallOut {
  let q = 64.0 / max(z, 1.0);
  let deep = q * min(thick / max(z, 1.0), 0.5);
  return SmallOut(colour, vec4f(vec3f(q, q * q + deep * deep, 0.0) * colour.a, colour.a), vec4f(reactive, 0.0, 0.0, 1.0));
}
`

const CAP = 46
const STEM = 14
const SKIRT = 24
const PER_BLAST = CAP + STEM + SKIRT // 84 billows per blast
const MAX_BLASTS = 8
const MAX_BILLOW_INSTANCES = MAX_BLASTS * PER_BLAST // 672
const MAX_BLAST_AGE = 11.5

const FLAME_RINGS = 10
const FLAME_SIDES = 8
const MAX_FLAME_SITES = 512
const MAX_TONGUES = 2048
const FLAME_MAX_DIST = 240 // 24 m in 10 cm cells
const FLAME_TTL = 0.18 // seconds a reported flame site remains active without refresh

/** Deterministic Mulberry32 PRNG for reproducible billow shapes per blast seed. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Subdivided unit icosphere (detail 3 => 642 vertices, 1280 triangles, indexed uint16). */
function buildIcosphere(detail = 3): { positions: Float32Array<ArrayBuffer>; indices: Uint16Array<ArrayBuffer> } {
  const phi = (1 + Math.sqrt(5)) * 0.5
  const rawVerts: number[] = [
    -1, phi, 0, 1, phi, 0, -1, -phi, 0, 1, -phi, 0,
    0, -1, phi, 0, 1, phi, 0, -1, -phi, 0, 1, -phi,
    phi, 0, -1, phi, 0, 1, -phi, 0, -1, -phi, 0, 1,
  ]
  const verts: number[] = []
  for (let i = 0; i < rawVerts.length; i += 3) {
    const x = rawVerts[i], y = rawVerts[i + 1], z = rawVerts[i + 2]
    const inv = 1 / Math.hypot(x, y, z)
    verts.push(x * inv, y * inv, z * inv)
  }
  let tris: number[] = [
    0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11,
    1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8,
    3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9,
    4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1,
  ]
  const midpointCache = new Map<number, number>()
  const midpoint = (a: number, b: number): number => {
    const lo = a < b ? a : b
    const hi = a < b ? b : a
    const key = lo * 65536 + hi
    const hit = midpointCache.get(key)
    if (hit !== undefined) return hit
    const ax = verts[a * 3], ay = verts[a * 3 + 1], az = verts[a * 3 + 2]
    const bx = verts[b * 3], by = verts[b * 3 + 1], bz = verts[b * 3 + 2]
    const mx = ax + bx, my = ay + by, mz = az + bz
    const inv = 1 / Math.hypot(mx, my, mz)
    const idx = verts.length / 3
    verts.push(mx * inv, my * inv, mz * inv)
    midpointCache.set(key, idx)
    return idx
  }
  for (let d = 0; d < detail; d++) {
    const next: number[] = []
    for (let i = 0; i < tris.length; i += 3) {
      const a = tris[i], b = tris[i + 1], c = tris[i + 2]
      const ab = midpoint(a, b)
      const bc = midpoint(b, c)
      const ca = midpoint(c, a)
      next.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca)
    }
    tris = next
  }
  const posBuf = new ArrayBuffer(verts.length * 4)
  const positions = new Float32Array(posBuf)
  positions.set(verts)
  const idxBuf = new ArrayBuffer(tris.length * 2)
  const indices = new Uint16Array(idxBuf)
  indices.set(tris)
  return { positions, indices }
}

/** Tapered 3D flame tube geometry: `FLAME_RINGS` x `FLAME_SIDES` (10x8 rings). */
function buildFlameTube(): { positions: Float32Array<ArrayBuffer>; indices: Uint16Array<ArrayBuffer> } {
  const vertCount = (FLAME_RINGS + 1) * FLAME_SIDES
  const posBuf = new ArrayBuffer(vertCount * 3 * 4)
  const positions = new Float32Array(posBuf)
  let o = 0
  for (let i = 0; i <= FLAME_RINGS; i++) {
    const v = i / FLAME_RINGS
    for (let s = 0; s < FLAME_SIDES; s++) {
      const a = (s / FLAME_SIDES) * Math.PI * 2
      positions[o++] = Math.cos(a)
      positions[o++] = v
      positions[o++] = Math.sin(a)
    }
  }
  const idxCount = FLAME_RINGS * FLAME_SIDES * 6
  const idxBuf = new ArrayBuffer(idxCount * 2)
  const indices = new Uint16Array(idxBuf)
  let k = 0
  for (let i = 0; i < FLAME_RINGS; i++) {
    for (let s = 0; s < FLAME_SIDES; s++) {
      const a = i * FLAME_SIDES + s
      const b = i * FLAME_SIDES + ((s + 1) % FLAME_SIDES)
      indices[k++] = a
      indices[k++] = b
      indices[k++] = b + FLAME_SIDES
      indices[k++] = a
      indices[k++] = b + FLAME_SIDES
      indices[k++] = a + FLAME_SIDES
    }
  }
  return { positions, indices }
}

const COMMON_NOISE_FIRE_WGSL = /* wgsl */ `
fn bHash2(p: vec2f) -> f32 {
  return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453);
}
fn bNoise2(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let e = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(bHash2(i), bHash2(i + vec2f(1.0, 0.0)), e.x),
    mix(bHash2(i + vec2f(0.0, 1.0)), bHash2(i + vec2f(1.0, 1.0)), e.x),
    e.y
  );
}
fn bHash3(p: vec3f) -> f32 {
  return fract(sin(dot(p, vec3f(127.1, 311.7, 74.7))) * 43758.5453);
}
fn bNoise3(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let e = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(
      mix(bHash3(i), bHash3(i + vec3f(1.0, 0.0, 0.0)), e.x),
      mix(bHash3(i + vec3f(0.0, 1.0, 0.0)), bHash3(i + vec3f(1.0, 1.0, 0.0)), e.x),
      e.y
    ),
    mix(
      mix(bHash3(i + vec3f(0.0, 0.0, 1.0)), bHash3(i + vec3f(1.0, 0.0, 1.0)), e.x),
      mix(bHash3(i + vec3f(0.0, 1.0, 1.0)), bHash3(i + vec3f(1.0, 1.0, 1.0)), e.x),
      e.y
    ),
    e.z
  );
}
// Linear HDR fire colour ramp: deep red at cooling crust edges, orange-gold, incandescent white-gold core.
// Peaks near ~3.5 in linear HDR (above glow.ts's 2.35 day bloom threshold for hot crevices & tongues) while
// mid-orange fire stays saturated below bloom so rolling billows keep sculpted folds instead of washing white.
fn fireCol(hot: f32) -> vec3f {
  var c = mix(vec3f(0.55, 0.025, 0.002), vec3f(1.2, 0.22, 0.015), smoothstep(0.0, 0.32, hot));
  c = mix(c, vec3f(1.5, 0.62, 0.08), smoothstep(0.28, 0.62, hot));
  c = mix(c, vec3f(1.8, 1.45, 0.78), smoothstep(0.62, 0.98, hot));
  return c * (0.95 + 1.45 * hot * hot);
}
`

const BILLOW_CODE = /* wgsl */ `
struct ViewU {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, clock: f32,
  forward: vec3f, day: f32,
  sun: vec3f, pad0: f32,
  ndcJitter: vec2f, prevClock: f32, hasPrev: f32,
  prevEye: vec3f, prevTanHalf: f32,
  prevRight: vec3f, prevAspect: f32,
  prevUp: vec3f, pad1: f32,
  prevForward: vec3f, pad2: f32,
}
@group(0) @binding(0) var<uniform> u: ViewU;

const NEAR_Z = ${NEAR.toFixed(1)};
const FAR_Z = ${FAR.toFixed(1)};

${COMMON_NOISE_FIRE_WGSL}

fn lumps(q: vec3f, seed: f32) -> f32 {
  return bNoise3(q * 2.1 + vec3f(seed * 31.0)) * 0.62 + bNoise3(q * 4.6 + vec3f(seed * 17.0 + 4.0)) * 0.38;
}

struct BillowOut {
  @builtin(position) clipPos: vec4f,
  @location(0) worldPos: vec3f,
  @location(1) norm: vec3f,
  @location(2) qRot: vec3f,
  @location(3) @interpolate(flat) bInfo: vec4f,     // heat, seed, kind, mineAge
  @location(4) @interpolate(flat) centerAge: vec4f, // blastCenter.xyz, age
  @location(5) @interpolate(flat) ballH: f32,       // climb height H (cells)
}

@vertex fn vs(
  @location(0) localPos: vec3f,
  @location(1) iA: vec4f,      // dir.xyz, kind (0 cap, 1 stem, 2 skirt)
  @location(2) iB: vec4f,      // radFrac, delay, seed, heightFrac
  @location(3) iCenter: vec4f, // anchor-relative blast center xyz, radius R (cells)
  @location(4) iBall: vec4f,   // H (cells), age (sec), unused, unused
) -> BillowOut {
  let R = iCenter.w;
  let H = iBall.x;
  let age = iBall.y;
  let kind = iA.w;
  let seed = iB.z;
  let forth = smoothstep(iB.y, iB.y + 0.4, age);

  var centre = iCenter.xyz;
  if (kind < 0.5) {
    centre = iCenter.xyz + vec3f(0.0, H, 0.0) + vec3f(iA.x, iA.y * 0.6, iA.z) * (R * 0.66 * forth);
  } else if (kind < 1.5) {
    centre = iCenter.xyz + vec3f(iA.x * R * 0.16, H * 0.55 * iB.w * forth, iA.z * R * 0.16);
  } else {
    // Ground skirt expands outward and lifts gently as it rolls.
    let horiz = R * (0.5 + 0.62 * iB.w) * forth + age * 16.0;
    centre = iCenter.xyz + vec3f(iA.x, 0.0, iA.z) * horiz + vec3f(0.0, 7.0 + R * 0.06 + iB.w * 10.0 + age * 5.0, 0.0);
  }

  let rad = R * iB.x * (0.3 + 0.7 * forth);
  let n = normalize(localPos);
  var way = normalize(vec3f(iA.x, 0.0, iA.z) + vec3f(1e-3, 0.0, 0.0));
  if (kind > 0.5 && kind < 1.5) {
    way = vec3f(cos(seed * 40.0), 0.0, sin(seed * 40.0));
  }
  let axis = vec3f(-way.z, 0.0, way.x);
  let ang = -age * (0.75 + 0.5 * fract(seed * 5.1));
  let ca = cos(ang);
  let sa = sin(ang);
  let q = n * ca + cross(axis, n) * sa + axis * dot(axis, n) * (1.0 - ca);
  let w = centre + select(n, vec3f(n.x, n.y * 1.1, n.z), kind > 0.5 && kind < 1.5) * (rad * (0.72 + 0.56 * lumps(q, seed)));

  let mineAge = max(age - iB.y, 0.0);
  let coolMult = select(select(1.0, 1.95, kind > 0.5), 1.7, kind > 1.5);
  let heat = exp(-mineAge * (0.42 + 0.4 * fract(seed * 3.3)) * coolMult);

  let rel = w - u.eye;
  let depthZ = dot(rel, u.forward);
  let clip = vec4f(
    dot(rel, u.right) / (u.tanHalf * u.aspect),
    dot(rel, u.up) / u.tanHalf,
    NEAR_Z,
    depthZ
  );
  var out: BillowOut;
  out.clipPos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  out.worldPos = w;
  out.norm = n;
  out.qRot = q;
  out.bInfo = vec4f(heat, seed, kind, mineAge);
  out.centerAge = vec4f(iCenter.xyz, age);
  out.ballH = H;
  return out;
}

struct BillowShade {
  colour: vec4f,
  reactive: f32,
}

fn evalFs(in: BillowOut) -> BillowShade {
  let age = in.centerAge.w;
  let heat = in.bInfo.x;
  let seed = in.bInfo.y;
  let kind = in.bInfo.z;
  let mine = in.bInfo.w;
  let N = normalize(in.norm);

  let eyeVec = u.eye - in.worldPos;
  let eyeDist = length(eyeVec);
  let eyeDistM = eyeDist * 0.1;
  let toEye = eyeVec / max(eyeDist, 1e-4);
  let ndv = dot(N, toEye);
  // Draw only the front-facing hemisphere per icosphere so soft alpha blending never double-darkens backfaces.
  if (ndv <= 0.01) { discard; }

  // Position from the blast's centre in metres (10 cells = 1 m) for physical noise & tear-open frequencies. Keyed to the
  // blast, not to worldPos (relative to the eye's 64-cell anchor), so the pattern holds as the eye crosses an anchor line.
  let wm = (in.worldPos - in.centerAge.xyz) * 0.1;

  // Swellings and finer folds on the overturning billow surface.
  let lump = lumps(in.qRot, seed) + (bNoise3(in.qRot * 9.5 + vec3f(seed * 7.0)) - 0.5) * 0.16;

  // Upward-drifting turbulence that eats the smoke away as it dissipates.
  let drift = bNoise3(wm * 0.45 + vec3f(0.0, -age * 0.8, 0.0) + vec3f(seed * 9.0)) * 0.6
            + bNoise3(wm * 1.25 + vec3f(0.0, -age * 1.3, 0.0)) * 0.4;

  let startAge = select(select(4.2, 3.2, kind > 0.5), 1.3, kind > 1.5);
  let endAge = select(select(9.4, 7.4, kind > 0.5), 3.6, kind > 1.5);
  let gone = smoothstep(startAge, endAge, age + (seed - 0.5) * 1.6);
  let dissolveVal = drift * 0.75 + lump * 0.25;
  let dissolveAlpha = smoothstep(gone * 1.08 - 0.18, gone * 1.08 + 0.16, dissolveVal);

  // World-space cracked crust and camera-proximity tear-open so walking inside never clips hollow.
  let w1 = bNoise3(wm * 0.8 + vec3f(0.0, -age * 0.35, 0.0) + vec3f(seed * 5.0));
  let w2 = bNoise3(wm * 2.1 + vec3f(0.0, -age * 0.5, 0.0) + vec3f(seed * 3.0));
  let w3 = bNoise3(wm * 5.0 + vec3f(seed * 11.0));
  let tearThreshold = 0.1 + 0.98 * smoothstep(1.5, 10.0, eyeDistM);
  let tearAlpha = 1.0 - smoothstep(tearThreshold - 0.16, tearThreshold + 0.12, w2 * 0.65 + w3 * 0.35);

  // Side facing the blast heart stays hotter.
  let heartPos = vec3f(in.centerAge.x, in.centerAge.y + in.ballH * 0.7, in.centerAge.z);
  let toHeart = heartPos - in.worldPos;
  let heartLen = max(length(toHeart), 1e-4);
  let inner = max(dot(N, toHeart / heartLen), 0.0);

  // Outward swellings cool first into a dark soot crust while crevices, cracks and the inner heart stay incandescent.
  // Primary flash peaks in the first ~0.25 s; by ~0.7 s the rolling outer lobes read as sculpted charcoal over glowing folds.
  let flash = 0.55 * exp(-mine * 4.2);
  var temp = heat * 0.72 + flash + 0.48 * inner * heat
           - (lump - 0.38) * 1.85 * (1.0 - 0.45 * heat) * step(0.0, lump - 0.38);
  temp += (0.42 - lump) * 1.0 * heat * step(0.0, 0.42 - lump);

  let seen = 1.0 - smoothstep(22.0, 55.0, eyeDistM);
  let crackLong = 1.0 - smoothstep(0.012, 0.05, abs(w1 - 0.5));
  let crackShort = 0.75 * (1.0 - smoothstep(0.02, 0.07, abs(w2 - 0.5)));
  let crack = max(crackLong, crackShort) * seen;
  temp += crack * heat * 0.95 + ((w2 - 0.5) * 0.45 + (w3 - 0.5) * 0.25 * seen) * heat;

  let aa = fwidth(temp) * 1.2 + 0.006;
  let toneAa = aa * 1.8 + 0.03;
  let tone = 0.17 + 0.33 * smoothstep(0.52 - toneAa, 0.52 + toneAa, temp) + 0.36 * smoothstep(0.86 - toneAa, 0.86 + toneAa, temp);

  let edgeNoise = (lump - 0.5) * 0.40 + (w2 - 0.5) * 0.22;
  let edgeSoft = smoothstep(0.10, 0.68, ndv + edgeNoise);
  let smokeAlpha = dissolveAlpha * tearAlpha * edgeSoft * mix(0.66, 0.30, gone);
  let fireAlpha = smoothstep(0.24, 0.60, temp) * smoothstep(0.06, 0.38, ndv + edgeNoise * 0.5) * tearAlpha;
  let alpha = clamp(max(smokeAlpha, fireAlpha), 0.0, 0.90);
  if (alpha < 0.015) { discard; }

  // Smooth volumetric wrap sunlight, cool sky fill, and backlit Fresnel rim scattering on billowing smoke.
  let wrapSun = clamp((dot(N, u.sun) + 0.55) / 1.55, 0.0, 1.0);
  let skyFill = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);
  let lit = clamp(wrapSun * 0.54 + skyFill * 0.30 + (0.5 * lump + 0.5 * drift - 0.35) * 0.42 + (w2 - 0.5) * 0.22 + (w3 - 0.5) * 0.12 * seen, 0.0, 1.0);
  let dayScale = mix(0.12, 1.0, u.day);
  let darkSmoke = mix(vec3f(0.075, 0.078, 0.09), vec3f(0.22, 0.23, 0.26), gone);
  let lightSmoke = mix(vec3f(0.30, 0.29, 0.29), vec3f(0.54, 0.53, 0.52), gone);
  var smoke = mix(darkSmoke, lightSmoke, smoothstep(0.08, 0.92, lit)) * dayScale;
  let rim = pow(1.0 - max(ndv, 0.0), 2.4) * (0.35 + 0.65 * wrapSun) * 0.16 * u.day;
  smoke += vec3f(0.68, 0.67, 0.70) * rim;
  smoke = mix(smoke, vec3f(0.72, 0.18, 0.04), smoothstep(0.04, 0.14, heat) * smoothstep(0.34, 0.68, inner));
  let hazeT = smoothstep(55.0, 280.0, eyeDistM) * 0.42 * u.day;
  smoke = mix(smoke, vec3f(0.58, 0.65, 0.74), hazeT);

  let col = mix(smoke, fireCol(tone), smoothstep(0.18, 0.50, temp));
  let reactive = clamp(alpha * 1.15 + smoothstep(0.18, 0.55, temp) * 0.30, 0.0, 0.96);
  return BillowShade(vec4f(col, alpha), reactive);
}
${NOTED}
@fragment fn fs_small(in: BillowOut) -> SmallOut {
  let s = evalFs(in);
  return noted(dot(in.worldPos - u.eye, u.forward), 0.0, s.colour, s.reactive);
}
struct BillowVelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }
struct BillowVelReactOut { @location(0) colour: vec4f, @location(1) velocity: vec2f, @location(2) reactive: vec4f }
@fragment fn fs(in: BillowOut) -> @location(0) vec4f { return evalFs(in).colour; }
@fragment fn fs_vel(in: BillowOut) -> BillowVelOut { return BillowVelOut(evalFs(in).colour, vec2f(0.0)); }
@fragment fn fs_vel_react(in: BillowOut) -> BillowVelReactOut {
  let s = evalFs(in);
  return BillowVelReactOut(s.colour, vec2f(0.0), vec4f(s.reactive, 0.0, 0.0, 1.0));
}
`

const TONGUE_CODE = /* wgsl */ `
struct ViewU {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, clock: f32,
  forward: vec3f, day: f32,
  sun: vec3f, pad0: f32,
  ndcJitter: vec2f, prevClock: f32, hasPrev: f32,
  prevEye: vec3f, prevTanHalf: f32,
  prevRight: vec3f, prevAspect: f32,
  prevUp: vec3f, pad1: f32,
  prevForward: vec3f, pad2: f32,
}
@group(0) @binding(0) var<uniform> u: ViewU;

const NEAR_Z = ${NEAR.toFixed(1)};
const FAR_Z = ${FAR.toFixed(1)};

${COMMON_NOISE_FIRE_WGSL}

struct TongueOut {
  @builtin(position) clipPos: vec4f,
  @location(0) worldPos: vec3f,
  @location(1) norm: vec3f,
  @location(2) tInfo: vec3f, // seed, detachedFlag, v
  @location(3) @interpolate(flat) base: vec3f, // anchor-relative base, what the fs noise is keyed to
  @location(4) curClip: vec4f,
  @location(5) prevClip: vec4f,
}

struct TonguePose {
  worldPos: vec3f,
  detached: f32,
}

fn evalTonguePose(localPos: vec3f, iP: vec4f, iS: vec4f, tClock: f32, eyeXZ: vec2f) -> TonguePose {
  let seed = iS.x;
  let v = localPos.y;
  let heat = clamp(iP.w, 0.0, 1.0);
  let rise = pow(heat, 0.6) * smoothstep(0.0, 0.1, heat);

  // Stand-up cycle driven strictly by tClock (reversible under Time Rewind).
  let period = 0.75 + 0.85 * fract(seed * 7.13);
  let tt = tClock / period + seed * 13.7;
  let ph = fract(tt);
  let cycleId = floor(tt);
  let r1 = bHash2(vec2f(cycleId, seed * 91.0));
  let r2 = bHash2(vec2f(seed * 17.0, cycleId + 3.0));

  let H = iS.y * rise * (0.45 + 0.75 * r1);
  let grow = smoothstep(0.0, 0.25, ph) * (1.0 - smoothstep(0.82, 1.0, ph));

  // Neck pinch-off detaches upper flame lick which rises and dwindles.
  let neck = 0.5 + 0.2 * r2;
  let parted = smoothstep(0.5, 0.72, ph);
  let above = smoothstep(neck - 0.04, neck + 0.04, v);

  // Tapered girth: full low down, climbing swellings, pinched at neck, tapered to tip.
  var girth = (0.62 + 0.38 * smoothstep(0.0, 0.2, v)) * pow(max(1.0 - v, 0.0), 0.9);
  girth *= 1.0 + 0.32 * v * sin(v * 8.0 - tClock * (6.0 + 3.0 * r1) + seed * 9.0);
  let neckDelta = (v - neck) / 0.11;
  girth *= 1.0 - parted * exp(-neckDelta * neckDelta);
  girth *= mix(1.0, 1.0 - smoothstep(0.68, 1.0, ph), above);

  let horizDist = distance(eyeXZ, iP.xz);
  let distFade = 1.0 - smoothstep(180.0, ${FLAME_MAX_DIST.toFixed(1)}, horizDist);
  let R = iS.z * (0.8 + 0.035 * H) * girth * sqrt(max(grow, 0.0)) * distFade * step(0.02, rise);

  let yOff = (v * grow + above * parted * (ph - 0.5) * 0.8) * H;
  let upCurve = pow(v, 1.4) * H;
  // Snaking middle line with bends climbing upward.
  let bx = bNoise2(vec2f(seed * 40.0, v * 2.2 - tClock * 2.4)) - 0.5;
  let bz = bNoise2(vec2f(seed * 23.0 + 9.0, v * 2.2 - tClock * 2.4)) - 0.5;
  var w = iP.xyz + vec3f(bx * 0.9 * upCurve, yOff, bz * 0.9 * upCurve);
  // Subtle light ambient breeze along +X matching puffs.ts wind.
  w.x += 0.22 * upCurve * iS.w;
  w.x += localPos.x * R;
  w.z += localPos.z * R;
  return TonguePose(w, above * parted);
}

@vertex fn vs(
  @location(0) localPos: vec3f, // (cosA, v in 0..1, sinA)
  @location(1) iP: vec4f,       // anchor-relative base xyz (cells), heat (0..1)
  @location(2) iS: vec4f,       // seed, height (cells), radius (cells), windBias
) -> TongueOut {
  let seed = iS.x;
  let v = localPos.y;
  let cur = evalTonguePose(localPos, iP, iS, u.clock, u.eye.xz);
  let w = cur.worldPos;

  let rel = w - u.eye;
  let depthZ = dot(rel, u.forward);
  let clip = vec4f(
    dot(rel, u.right) / (u.tanHalf * u.aspect),
    dot(rel, u.up) / u.tanHalf,
    NEAR_Z,
    depthZ
  );

  var prevClip = vec4f(0.0, 0.0, 0.0, -1.0);
  if (u.hasPrev > 0.5) {
    let prev = evalTonguePose(localPos, iP, iS, u.prevClock, u.prevEye.xz);
    let pRel = prev.worldPos - u.prevEye;
    let pZ = dot(pRel, u.prevForward);
    prevClip = vec4f(
      dot(pRel, u.prevRight) / (u.prevTanHalf * u.prevAspect),
      dot(pRel, u.prevUp) / u.prevTanHalf,
      NEAR_Z,
      pZ
    );
  }

  var out: TongueOut;
  out.clipPos = vec4f(clip.x - u.ndcJitter.x * clip.w, clip.y - u.ndcJitter.y * clip.w, clip.z, clip.w);
  out.worldPos = w;
  out.norm = normalize(vec3f(localPos.x, 0.4 + 0.5 * v, localPos.z));
  out.tInfo = vec3f(seed, cur.detached, v);
  out.base = iP.xyz;
  out.curClip = clip;
  out.prevClip = prevClip;
  return out;
}

struct TongueShade {
  colour: vec4f,
  reactive: f32,
}

fn evalFs(in: TongueOut) -> TongueShade {
  let v = in.tInfo.z;
  // Metres from the tongue's base, offset by its seed so neighbours differ; not worldPos (relative to the eye's anchor),
  // which jumped to a new pattern each time the eye crossed a 64-cell line.
  let s = in.tInfo.x;
  let wm = (in.worldPos - in.base) * 0.1 + vec3f(s * 1.7, s * 0.37, s * 2.3);

  // Upward-climbing turbulence eats the upper tip ragged.
  let eat = bNoise3(vec3f(wm.x * 6.0 + 3.0, wm.y * 4.5 - u.clock * 6.0, wm.z * 6.0));
  if (eat * smoothstep(0.5, 1.0, v) > 0.58) { discard; }

  // Fade out when walking right through a flame tongue.
  let eyeDistM = distance(u.eye, in.worldPos) * 0.1;
  let prox = smoothstep(0.4, 1.5, eyeDistM);
  if (prox < 0.05) { discard; }

  let flow = bNoise3(vec3f(wm.x * 4.0, wm.y * 3.2 - u.clock * 4.2, wm.z * 4.0));
  let toEye = normalize(u.eye - in.worldPos);
  let facing = abs(dot(normalize(in.norm), toEye));

  // View-angle temperature shading: white-gold core when looked into, orange-red at rim and detached tips.
  let hot = clamp(pow(facing, 1.25) * 1.35 * (1.0 - 0.8 * pow(v, 0.85)) + (flow - 0.5) * 0.45 - 0.3 * in.tInfo.y, 0.0, 1.0);
  let aa = fwidth(hot) * 1.2 + 0.008;
  let tone = 0.17 + 0.33 * smoothstep(0.32 - aa, 0.32 + aa, hot) + 0.36 * smoothstep(0.62 - aa, 0.62 + aa, hot);
  let reactive = clamp(0.55 + 0.37 * hot, 0.55, 0.92);
  return TongueShade(vec4f(fireCol(tone) * prox, 1.0), reactive);
}

fn tongueVelocity(in: TongueOut) -> vec2f {
  if (u.hasPrev > 0.5 && in.prevClip.w > 1e-4 && in.curClip.w > 1e-4) {
    let curNdc = in.curClip.xy / in.curClip.w;
    let prevNdc = in.prevClip.xy / in.prevClip.w;
    let curUV = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
    let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
    return prevUV - curUV;
  }
  return vec2f(2.0, 2.0);
}

struct TongueVelOut { @location(0) colour: vec4f, @location(1) velocity: vec2f }
struct TongueVelReactOut { @location(0) colour: vec4f, @location(1) velocity: vec2f, @location(2) reactive: vec4f }
@fragment fn fs(in: TongueOut) -> @location(0) vec4f { return evalFs(in).colour; }
@fragment fn fs_vel(in: TongueOut) -> TongueVelOut { return TongueVelOut(evalFs(in).colour, tongueVelocity(in)); }
@fragment fn fs_vel_react(in: TongueOut) -> TongueVelReactOut {
  let s = evalFs(in);
  return TongueVelReactOut(s.colour, tongueVelocity(in), vec4f(s.reactive, 0.0, 0.0, 1.0));
}
`

interface BlastEvent {
  x: number
  y: number
  z: number
  radius: number
  born: number
  /** Pre-generated deterministic per-billow (iA, iB) data for this blast's 84 billows. */
  iA: Float32Array<ArrayBuffer>
  iB: Float32Array<ArrayBuffer>
}

export interface FlameSite {
  x: number
  y: number
  z: number
  heat: number
  height: number
  seed: number
  seenAt: number
}

const frac = (v: number) => v - Math.floor(v)

const finitePoint3 = (at: readonly [number, number, number]): boolean =>
  Number.isFinite(at[0]) && Number.isFinite(at[1]) && Number.isFinite(at[2])

const worldSiteKey = (x: number, y: number, z: number): number => {
  const qx = Math.floor(x * 0.25) & 0x3ffff
  const qy = Math.floor(y * 0.25) & 0xfff
  const qz = Math.floor(z * 0.25) & 0x3ffff
  return qx * 0x40000000 + qy * 0x40000 + qz
}

/**
 * Pure flame-site lifecycle manager shared by `createBillows` and headless regression checks (#1296).
 *
 * Burning cells are bucketed by world position (`addFlame`) and refreshed in place with updated coordinates.
 */
export class FlameSiteRegistry {
  readonly world = new Map<number, FlameSite>()

  get size(): number { return this.world.size }

  addWorld(at: readonly [number, number, number], clock: number, heat = 0.85, height = 14): void {
    if (!finitePoint3(at)) return
    const safeHeat = Number.isFinite(heat) ? heat : 0.85
    const safeHeight = Number.isFinite(height) ? height : 14
    if (safeHeat <= 0 || safeHeight <= 0) return
    const key = worldSiteKey(at[0], at[1], at[2])
    const existing = this.world.get(key)
    if (existing) {
      const sameTick = existing.seenAt === clock
      existing.x = at[0]
      existing.y = at[1]
      existing.z = at[2]
      existing.seenAt = clock
      existing.heat = sameTick ? Math.max(existing.heat, safeHeat) : safeHeat
      existing.height = sameTick ? Math.max(existing.height, safeHeight) : safeHeight
      return
    }
    if (this.size >= MAX_FLAME_SITES) {
      const firstKey = this.world.keys().next().value
      if (firstKey !== undefined) this.world.delete(firstKey)
    }
    const sd = frac(Math.sin(at[0] * 12.9898 + at[1] * 78.233 + at[2] * 37.719) * 43758.5453) * 100
    this.world.set(key, { x: at[0], y: at[1], z: at[2], heat: safeHeat, height: safeHeight, seed: sd, seenAt: clock })
  }

  prune(clock: number): void {
    for (const [k, s] of this.world) {
      const age = clock - s.seenAt
      if (age > FLAME_TTL || age < -FLAME_TTL * 4) this.world.delete(k)
    }
  }

  pruneAfter(t: number): void {
    for (const [k, s] of this.world) {
      if (s.seenAt > t) this.world.delete(k)
    }
  }

  hasClose(eye: readonly [number, number, number], maxDist = FLAME_MAX_DIST): boolean {
    if (this.size === 0) return false
    const maxD2 = maxDist * maxDist
    for (const s of this.world.values()) {
      const dx = s.x - eye[0], dz = s.z - eye[2]
      if (dx * dx + dz * dz <= maxD2) return true
    }
    return false
  }

  collectClose(eye: readonly [number, number, number], out: FlameSite[], maxDist = FLAME_MAX_DIST): void {
    out.length = 0
    for (const s of this.world.values()) {
      if (Math.hypot(s.x - eye[0], s.z - eye[2]) <= maxDist) out.push(s)
    }
  }

  clear(): void {
    this.world.clear()
  }
}

export interface BillowsStats {
  activeBlasts: number
  billowInstances: number
  flameSites: number
  tongueInstances: number
  clock: number
}

/** Where the see-through billows go when smoke is drawn smaller than the picture (#1878): a colour with an alpha, its own depth, and the corner of both in use. */
export interface SmallPicture {
  color: GPUTextureView
  /** In the order of SMALL_SMOKE_NOTES. */
  notes: readonly GPUTextureView[]
  depth: GPUTextureView
  width: number
  height: number
}

export interface Billows {
  /** Spawn a stateless toroidal-roll explosion billow cluster at `at` (world cells) with `radius` (cells). */
  spawnBlast(at: readonly [number, number, number], radius: number): void
  /** Register a close-range burning cell (world cells) to emit 3D tapered flame tongues when within 24 m. */
  addFlame(at: readonly [number, number, number], heat?: number, height?: number): void
  /** Advance simulation clock by `dt` seconds. */
  step(dt: number): void
  /** Set absolute clock (seconds) for Time Rewind; blasts evaluate purely from `age = clock - born`. */
  setClock(t: number): void
  /** Drop blasts and flame sites born after `t` seconds (called when Time Rewind lets go so future blasts never replay). */
  pruneAfter(t: number): void
  readonly clock: number
  /** Returns true when at least one billow blast or close-range flame tongue is active for `eye`. */
  hasWork(eye: readonly [number, number, number]): boolean
  /** Render close-range 3D flame tongues (opaque, first) and depth-tested see-through billows into `(to.color, to.depth)`, or the billows into the picture `small` makes ready once the tongues are down (#1878). Returns true if reactive mask was written. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, sun?: readonly number[], day?: number, velocityView?: GPUTextureView | null, temporal?: OverlayTemporal, reactiveView?: GPUTextureView | null, reactiveClear?: boolean, small?: (() => SmallPicture) | null): boolean
  /** Places this frame's billows as `view` sees them and says how many times over they cover the picture (#1878). The `draw()` of the same frame uses them. */
  cover(view: View, aspect: number): number
  /** Clear all active blasts and flame sites. */
  clear(): void
  readonly stats: BillowsStats
  dispose(): void
  warm?(): Promise<void>
  warmDraw(ctx: HiddenWarmupFrameContext, kind: 'billows' | 'flameTongues'): boolean
}

/** How much of the picture a ball `r` across its half covers, 0 to 1: the box round it as the eye sees it, cut to the view. `x`, `y`, `z` are from the eye. */
export function viewShare(view: View, aspect: number, x: number, y: number, z: number, r: number): number {
  const { right, up, forward, tanHalf } = view, wide = tanHalf * aspect
  const d = x * forward[0] + y * forward[1] + z * forward[2]
  if (d <= NEAR) return 0
  const size = r / d, cx = (x * right[0] + y * right[1] + z * right[2]) / d, cy = (x * up[0] + y * up[1] + z * up[2]) / d
  const w = Math.min(wide, cx + size) - Math.max(-wide, cx - size), h = Math.min(tanHalf, cy + size) - Math.max(-tanHalf, cy - size)
  return w > 0 && h > 0 ? w * h / (4 * wide * tanHalf) : 0
}

/** As `viewShare`, for a round thing the eye may be close to or inside: the angles it is seen between each way, so what stands behind counts only as far as it reaches into the view. */
function ballShare(view: View, aspect: number, x: number, y: number, z: number, r: number): number {
  const { right, up, forward, tanHalf } = view
  const d = x * forward[0] + y * forward[1] + z * forward[2]
  return spanShare(x * right[0] + y * right[1] + z * right[2], d, r, tanHalf * aspect) * spanShare(x * up[0] + y * up[1] + z * up[2], d, r, tanHalf)
}
function spanShare(across: number, ahead: number, r: number, half: number): number {
  const far = Math.hypot(across, ahead)
  if (far <= r) return 1
  const mid = Math.atan2(across, ahead), wide = Math.asin(r / far), edge = Math.atan(half)
  const from = Math.max(-edge, mid - wide), to = Math.min(edge, mid + wide)
  return to > from ? (Math.tan(to) - Math.tan(from)) / (2 * half) : 0
}

function makeBlastAttrs(seed: number): { iA: Float32Array<ArrayBuffer>; iB: Float32Array<ArrayBuffer> } {
  const R = mulberry32(seed)
  const iA = new Float32Array(new ArrayBuffer(PER_BLAST * 4 * 4))
  const iB = new Float32Array(new ArrayBuffer(PER_BLAST * 4 * 4))
  for (let i = 0; i < PER_BLAST; i++) {
    const kind = i < CAP ? 0 : i < CAP + STEM ? 1 : 2
    const a = R() * Math.PI * 2
    if (kind === 0) {
      const y = -0.3 + 1.3 * R()
      const h = Math.sqrt(Math.max(0, 1 - Math.min(1, y) ** 2))
      iA.set([Math.cos(a) * h, y, Math.sin(a) * h, 0], i * 4)
      iB.set([0.26 + 0.17 * R(), 0.34 * R(), R(), R()], i * 4)
    } else if (kind === 1) {
      iA.set([R() * 2 - 1, 0, R() * 2 - 1, 1], i * 4)
      iB.set([0.18 + 0.11 * R(), 0.05 + 0.25 * R(), R(), 0.06 + 0.78 * ((i - CAP) / STEM)], i * 4)
    } else {
      iA.set([Math.cos(a), 0, Math.sin(a), 2], i * 4)
      iB.set([0.11 + 0.1 * R(), 0.24 * R(), R(), R()], i * 4)
    }
  }
  return { iA, iB }
}

export async function createBillows(device: GPUDevice, format: GPUTextureFormat, options?: { defer?: boolean }): Promise<Billows> {
  const viewLayout = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} }],
  })
  const pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [viewLayout] })

  // Instance buffer stride for billows: 4 x vec4f = 64 bytes per instance (iA, iB, iCenter, iBall).
  const BILLOW_INST_FLOATS = 16
  // Instance buffer stride for tongues: 2 x vec4f = 32 bytes per instance (iP, iS).
  const TONGUE_INST_FLOATS = 8

  const billowBuffers: GPUVertexBufferLayout[] = [
    {
      arrayStride: 12,
      stepMode: 'vertex',
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
    },
    {
      arrayStride: BILLOW_INST_FLOATS * 4,
      stepMode: 'instance',
      attributes: [
        { shaderLocation: 1, offset: 0, format: 'float32x4' },
        { shaderLocation: 2, offset: 16, format: 'float32x4' },
        { shaderLocation: 3, offset: 32, format: 'float32x4' },
        { shaderLocation: 4, offset: 48, format: 'float32x4' },
      ],
    },
  ]
  const billowTarget: GPUColorTargetState = {
    format,
    blend: {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    },
  }
  const tongueBuffers: GPUVertexBufferLayout[] = [
    {
      arrayStride: 12,
      stepMode: 'vertex',
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
    },
    {
      arrayStride: TONGUE_INST_FLOATS * 4,
      stepMode: 'instance',
      attributes: [
        { shaderLocation: 1, offset: 0, format: 'float32x4' },
        { shaderLocation: 2, offset: 16, format: 'float32x4' },
      ],
    },
  ]
  const reactiveTarget: GPUColorTargetState = {
    format: REACTIVE_FORMAT,
    blend: {
      color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
    },
  }
  let billowPipe: GPURenderPipeline | null = null
  let billowPipeVel: GPURenderPipeline | null = null
  let billowPipeVelReact: GPURenderPipeline | null = null
  let billowPipeSmall: GPURenderPipeline | null = null
  let tonguePipe: GPURenderPipeline | null = null
  let tonguePipeVel: GPURenderPipeline | null = null
  let tonguePipeVelReact: GPURenderPipeline | null = null
  let warming: Promise<void> | null = null
  const warm = (): Promise<void> => {
    if (billowPipe && billowPipeSmall && billowPipeVel && billowPipeVelReact && tonguePipe && tonguePipeVel && tonguePipeVelReact) return Promise.resolve()
    return (warming ??= Promise.all([
      shader(device, 'billows', BILLOW_CODE).then((billowMod) => {
        const billowVertex: GPUVertexState = { module: billowMod, entryPoint: 'vs', buffers: billowBuffers }
        return Promise.all([
          createRenderPipelineAsync(device, {
            label: 'billows-solid',
            layout: pipeLayout,
            vertex: billowVertex,
            fragment: { module: billowMod, entryPoint: 'fs', targets: [billowTarget] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
          createRenderPipelineAsync(device, {
            label: 'billows-solid-vel',
            layout: pipeLayout,
            vertex: billowVertex,
            fragment: { module: billowMod, entryPoint: 'fs_vel', targets: [billowTarget, { format: VELOCITY_FORMAT, writeMask: 0 }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
          createRenderPipelineAsync(device, {
            label: 'billows-solid-vel-react',
            layout: pipeLayout,
            vertex: billowVertex,
            fragment: { module: billowMod, entryPoint: 'fs_vel_react', targets: [billowTarget, { format: VELOCITY_FORMAT, writeMask: 0 }, reactiveTarget] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
          createRenderPipelineAsync(device, {
            label: 'billows-small',
            layout: pipeLayout,
            vertex: billowVertex,
            fragment: { module: billowMod, entryPoint: 'fs_small', targets: [{ ...billowTarget, format: SMALL_SMOKE_FORMAT }, ...SMALL_SMOKE_NOTES] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
        ])
      }),
      shader(device, 'flame-tongues', TONGUE_CODE).then((tongueMod) => {
        const tongueVertex: GPUVertexState = { module: tongueMod, entryPoint: 'vs', buffers: tongueBuffers }
        return Promise.all([
          createRenderPipelineAsync(device, {
            label: 'flame-tongues-solid',
            layout: pipeLayout,
            vertex: tongueVertex,
            fragment: { module: tongueMod, entryPoint: 'fs', targets: [{ format }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
          createRenderPipelineAsync(device, {
            label: 'flame-tongues-solid-vel',
            layout: pipeLayout,
            vertex: tongueVertex,
            fragment: { module: tongueMod, entryPoint: 'fs_vel', targets: [{ format }, { format: VELOCITY_FORMAT }] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
          createRenderPipelineAsync(device, {
            label: 'flame-tongues-solid-vel-react',
            layout: pipeLayout,
            vertex: tongueVertex,
            fragment: { module: tongueMod, entryPoint: 'fs_vel_react', targets: [{ format }, { format: VELOCITY_FORMAT }, reactiveTarget] },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
          }, { warmPhase: 'first5m' }),
        ])
      }),
    ]).then(
      ([[bp, bpv, bpvr, bps], [tp, tpv, tpvr]]) => {
        billowPipe = bp; billowPipeVel = bpv; billowPipeVelReact = bpvr; billowPipeSmall = bps
        tonguePipe = tp; tonguePipeVel = tpv; tonguePipeVelReact = tpvr
      },
      (e) => { warming = null; console.error('billows pipeline failed', e) },
    ))
  }
  if (!options?.defer) await warm()

  const ico = buildIcosphere(3)
  const icoVB = device.createBuffer({ label: 'billow-ico-vb', size: ico.positions.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const icoIB = device.createBuffer({ label: 'billow-ico-ib', size: ico.indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(icoVB, 0, ico.positions)
  device.queue.writeBuffer(icoIB, 0, ico.indices)

  // (A quarter of the triangles for the small picture: no edge of them is longer there than the full ball's is in the whole one.)
  const icoSmall = buildIcosphere(2)
  const icoSmallVB = device.createBuffer({ label: 'billow-ico-small-vb', size: icoSmall.positions.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const icoSmallIB = device.createBuffer({ label: 'billow-ico-small-ib', size: icoSmall.indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(icoSmallVB, 0, icoSmall.positions)
  device.queue.writeBuffer(icoSmallIB, 0, icoSmall.indices)

  const tube = buildFlameTube()
  const tubeVB = device.createBuffer({ label: 'tongue-tube-vb', size: tube.positions.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const tubeIB = device.createBuffer({ label: 'tongue-tube-ib', size: tube.indices.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(tubeVB, 0, tube.positions)
  device.queue.writeBuffer(tubeIB, 0, tube.indices)

  const viewBuf = device.createBuffer({ label: 'billows-view-u', size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const viewBind = device.createBindGroup({ layout: viewLayout, entries: [{ binding: 0, resource: { buffer: viewBuf } }] })

  const billowInstBuf = device.createBuffer({
    label: 'billows-instances',
    size: MAX_BILLOW_INSTANCES * BILLOW_INST_FLOATS * 4,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })
  const tongueInstBuf = device.createBuffer({
    label: 'tongues-instances',
    size: MAX_TONGUES * TONGUE_INST_FLOATS * 4,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  })

  const viewF32 = new Float32Array(new ArrayBuffer(160))
  const billowCpu = new Float32Array(new ArrayBuffer(MAX_BILLOW_INSTANCES * BILLOW_INST_FLOATS * 4))
  const billowScratch = new Float32Array(new ArrayBuffer(MAX_BILLOW_INSTANCES * BILLOW_INST_FLOATS * 4))
  const sortDistSq = new Float32Array(MAX_BILLOW_INSTANCES)
  const sortOrder = new Int32Array(MAX_BILLOW_INSTANCES)
  const billowSortLo = new Int32Array(64)
  const billowSortHi = new Int32Array(64)
  const sortBillowsDesc = (idx: Int32Array, keys: Float32Array, count: number): void => {
    if (count <= 1) return
    if (count <= 24) {
      for (let i = 1; i < count; i++) {
        const v = idx[i], kv = keys[v]
        let j = i - 1
        while (j >= 0 && keys[idx[j]] < kv) { idx[j + 1] = idx[j]; j-- }
        idx[j + 1] = v
      }
      return
    }
    let sp = 1
    billowSortLo[0] = 0; billowSortHi[0] = count - 1
    while (sp > 0) {
      sp--
      let lo = billowSortLo[sp], hi = billowSortHi[sp]
      while (hi - lo > 16) {
        const mid = (lo + hi) >>> 1
        let a = idx[lo], b = idx[mid], c = idx[hi]
        let ka = keys[a], kb = keys[b], kc = keys[c]
        if (ka < kb) { const t = a; a = b; b = t; const tk = ka; ka = kb; kb = tk }
        if (kb < kc) {
          const t = b; b = c; c = t; const tk = kb; kb = kc; kc = tk
          if (ka < kb) { const t2 = a; a = b; b = t2; const tk2 = ka; ka = kb; kb = tk2 }
        }
        idx[lo] = a; idx[mid] = b; idx[hi] = c
        const pivot = kb
        let i = lo, j = hi
        for (;;) {
          while (keys[idx[++i]] > pivot) {}
          while (keys[idx[--j]] < pivot) {}
          if (i >= j) break
          const t = idx[i]; idx[i] = idx[j]; idx[j] = t
        }
        if (j - lo < hi - j) {
          if (j + 1 < hi) { billowSortLo[sp] = j + 1; billowSortHi[sp] = hi; sp++ }
          hi = j
        } else {
          if (lo < j) { billowSortLo[sp] = lo; billowSortHi[sp] = j; sp++ }
          lo = j + 1
        }
      }
      for (let i = lo + 1; i <= hi; i++) {
        const v = idx[i], kv = keys[v]
        let j = i - 1
        while (j >= lo && keys[idx[j]] < kv) { idx[j + 1] = idx[j]; j-- }
        idx[j + 1] = v
      }
    }
  }
  const tongueCpu = new Float32Array(new ArrayBuffer(MAX_TONGUES * TONGUE_INST_FLOATS * 4))

  const blasts: BlastEvent[] = []
  const flameSites = new FlameSiteRegistry()
  const closeSites: FlameSite[] = []
  let blastSeq = 1
  let clock = 0
  let prevClock = 0
  let lastBillowInstances = 0
  let lastTongueInstances = 0
  let lastActiveBlasts = 0
  /** `cover()` placed this frame's billows and `draw()` has not used them yet. */
  let placed = false

  const pruneFlames = () => {
    flameSites.prune(clock)
  }

  const activeBlastCount = (): number => {
    let n = 0
    for (let i = 0; i < blasts.length; i++) {
      const age = clock - blasts[i].born
      if (age >= 0 && age <= MAX_BLAST_AGE) n++
    }
    return n
  }

  /** Packs every billow of the frame, furthest first, into `billowCpu`; returns how many times over they cover the picture. */
  const place = (view: View, aspect: number): number => {
    const anchorX = Math.floor(view.eye[0] / 64) * 64
    const anchorY = Math.floor(view.eye[1] / 64) * 64
    const anchorZ = Math.floor(view.eye[2] / 64) * 64

    let layers = 0
    // 1. Pack stateless explosion billow instances from active blasts at current `clock`.
    let bCount = 0
    let liveBlasts = 0
    let minBlastAge = Infinity
    for (let bi = 0; bi < blasts.length; bi++) {
      const ev = blasts[bi]
      const age = clock - ev.born
      if (age < 0 || age > MAX_BLAST_AGE) continue
      liveBlasts++
      if (age < minBlastAge) minBlastAge = age
      // Expanding fireball width R and buoyant climb height H (in cells), capped to keep columns grounded in wide scenes.
      const R = Math.min(46, ev.radius * (0.45 + 1.05 * (1 - Math.exp(-age * 2.2)) + 0.10 * age))
      const H = Math.min(48, ev.radius * (0.25 + 1.05 * (1 - Math.exp(-age * 0.72)) + 0.14 * age))
      const cx = ev.x - anchorX
      const cy = ev.y - anchorY
      const cz = ev.z - anchorZ
      for (let i = 0; i < PER_BLAST && bCount < MAX_BILLOW_INSTANCES; i++) {
        const o = bCount * BILLOW_INST_FLOATS
        const i4 = i * 4
        const iax = ev.iA[i4], iay = ev.iA[i4 + 1], iaz = ev.iA[i4 + 2], kind = ev.iA[i4 + 3]
        const delay = ev.iB[i4 + 1], hFrac = ev.iB[i4 + 3]
        // Wholly dissolved (evalFs `gone` = 1): nothing of it would show, and every pixel of it would be worked out.
        if (age + (ev.iB[i4 + 2] - 0.5) * 1.6 >= (kind < 0.5 ? 9.4 : kind < 1.5 ? 7.4 : 3.6)) continue
        const forth = Math.max(0, Math.min(1, (age - delay) / 0.4))
        const sForth = forth * forth * (3 - 2 * forth)
        let wx = ev.x, wy = ev.y, wz = ev.z
        if (kind < 0.5) {
          wx += iax * R * 0.66 * sForth; wy += H + iay * 0.6 * R * 0.66 * sForth; wz += iaz * R * 0.66 * sForth
        } else if (kind < 1.5) {
          wx += iax * R * 0.16; wy += H * 0.55 * hFrac * sForth; wz += iaz * R * 0.16
        } else {
          const horiz = R * (0.5 + 0.62 * hFrac) * sForth + age * 16.0
          wx += iax * horiz; wy += 7.0 + R * 0.06 + hFrac * 10.0 + age * 5.0; wz += iaz * horiz
        }
        const dx = wx - view.eye[0], dy = wy - view.eye[1], dz = wz - view.eye[2]
        sortDistSq[bCount] = dx * dx + dy * dy + dz * dz
        layers += ballShare(view, aspect, dx, dy, dz, R * ev.iB[i4] * (0.3 + 0.7 * sForth))
        sortOrder[bCount] = bCount
        billowScratch[o] = iax
        billowScratch[o + 1] = iay
        billowScratch[o + 2] = iaz
        billowScratch[o + 3] = kind
        billowScratch[o + 4] = ev.iB[i4]
        billowScratch[o + 5] = delay
        billowScratch[o + 6] = ev.iB[i4 + 2]
        billowScratch[o + 7] = hFrac
        billowScratch[o + 8] = cx
        billowScratch[o + 9] = cy
        billowScratch[o + 10] = cz
        billowScratch[o + 11] = R
        billowScratch[o + 12] = H
        billowScratch[o + 13] = age
        billowScratch[o + 14] = 0
        billowScratch[o + 15] = 0
        bCount++
      }
    }
    // 1b. Pack continuous looping buoyant smoke billows above deduplicated horizontal fire columns.
    flameSites.collectClose(view.eye, closeSites)
    if (minBlastAge >= 2.2 && closeSites.length > 0 && bCount < MAX_BILLOW_INSTANCES) {
      // Keep only the lowest flame site per 1.4 m (14-cell) horizontal XZ column so burning walls never stack a vertical fire tower.
      const colMap = new Map<string, typeof closeSites[number]>()
      for (const s of closeSites) {
        const ck = `${Math.floor(s.x / 14)},${Math.floor(s.z / 14)}`
        const cur = colMap.get(ck)
        if (!cur || s.y < cur.y) colMap.set(ck, s)
      }
      const cols = [...colMap.values()]
      const stride = Math.max(1, Math.floor(cols.length / 12))
      for (let si = 0; si < cols.length && bCount < MAX_BILLOW_INSTANCES; si += stride) {
        const s = cols[si]
        const baseY = s.y + 4.0
        const cx = s.x - anchorX
        const cy = baseY - anchorY
        const cz = s.z - anchorZ
        for (let bi = 0; bi < 4 && bCount < MAX_BILLOW_INSTANCES; bi++) {
          const h1 = frac(Math.sin(s.seed * 19.3 + bi * 127.1) * 43758.5453)
          const h2 = frac(Math.sin(s.seed * 47.7 + bi * 269.5) * 43758.5453)
          const h3 = frac(Math.sin(s.seed * 83.1 + bi * 419.2) * 43758.5453)
          const h4 = frac(Math.sin(s.seed * 11.9 + bi * 91.7) * 43758.5453)
          const cycle = 4.0 + 1.4 * h1
          const phase = ((clock / cycle + h2) % 1 + 1) % 1
          const age = 2.8 + phase * 4.2
          const R = (9.5 + 2.8 * s.heat) * (0.75 + 0.35 * phase)
          const H = 4.5 + 11.5 * phase
          const kind = 0.0
          const ang = h3 * Math.PI * 2
          const iax = Math.cos(ang) * 0.85
          const iay = (h4 - 0.2) * 0.7
          const iaz = Math.sin(ang) * 0.85
          const radFrac = 0.26 + 0.12 * h3
          const hFrac = h4
          const forth = 1.0
          const wx = s.x + iax * R * 0.66 * forth
          const wy = baseY + H + iay * 0.6 * R * 0.66 * forth
          const wz = s.z + iaz * R * 0.66 * forth
          const dx = wx - view.eye[0], dy = wy - view.eye[1], dz = wz - view.eye[2]
          sortDistSq[bCount] = dx * dx + dy * dy + dz * dz
          layers += ballShare(view, aspect, dx, dy, dz, R * radFrac)
          sortOrder[bCount] = bCount
          const o = bCount * BILLOW_INST_FLOATS
          billowScratch[o] = iax
          billowScratch[o + 1] = iay
          billowScratch[o + 2] = iaz
          billowScratch[o + 3] = kind
          billowScratch[o + 4] = radFrac
          billowScratch[o + 5] = 0
          billowScratch[o + 6] = h1
          billowScratch[o + 7] = hFrac
          billowScratch[o + 8] = cx
          billowScratch[o + 9] = cy
          billowScratch[o + 10] = cz
          billowScratch[o + 11] = R
          billowScratch[o + 12] = H
          billowScratch[o + 13] = age
          billowScratch[o + 14] = 0
          billowScratch[o + 15] = 0
          bCount++
        }
      }
    }
    if (bCount > 1) {
      sortBillowsDesc(sortOrder, sortDistSq, bCount)
    }
    for (let k = 0; k < bCount; k++) {
      const src = sortOrder[k] * BILLOW_INST_FLOATS
      billowCpu.set(billowScratch.subarray(src, src + BILLOW_INST_FLOATS), k * BILLOW_INST_FLOATS)
    }
    lastActiveBlasts = liveBlasts
    lastBillowInstances = bCount
    return layers
  }

  return {
    get clock() { return clock },
    get stats(): BillowsStats {
      const active = activeBlastCount()
      return {
        activeBlasts: active,
        billowInstances: active > 0 || flameSites.size > 0 ? lastBillowInstances : 0,
        flameSites: flameSites.size,
        tongueInstances: flameSites.size > 0 ? lastTongueInstances : 0,
        clock,
      }
    },
    spawnBlast(at, radius) {
      const r = Math.max(4, radius)
      const seed = (Math.imul(blastSeq++, 2654435761) ^ Math.imul(Math.round(at[0] * 10), 73856093) ^ Math.imul(Math.round(at[2] * 10), 83492791)) >>> 0
      const attrs = makeBlastAttrs(seed || 1)
      const ev: BlastEvent = { x: at[0], y: at[1], z: at[2], radius: r, born: clock, iA: attrs.iA, iB: attrs.iB }
      if (blasts.length >= MAX_BLASTS) blasts.shift()
      blasts.push(ev)
    },
    addFlame(at, heat = 0.85, height = 14) {
      flameSites.addWorld(at, clock, heat, height)
    },
    step(dt) {
      if (Number.isFinite(dt) && dt > 0) clock += dt
      pruneFlames()
    },
    setClock(t) {
      if (!Number.isFinite(t)) return
      // Keep prevClock from the last rendered frame during normal play/rewind steps so flame tongues
      // compute true analytic animation motion vectors; only snap prevClock on discontinuous seeks.
      if (Math.abs(t - clock) > 0.25) prevClock = t
      clock = t
      pruneFlames()
    },
    pruneAfter(t) {
      if (!Number.isFinite(t)) return
      for (let i = blasts.length - 1; i >= 0; i--) {
        if (blasts[i].born > t) blasts.splice(i, 1)
      }
      flameSites.pruneAfter(t)
      lastActiveBlasts = activeBlastCount()
      if (lastActiveBlasts === 0) lastBillowInstances = 0
      if (flameSites.size === 0) lastTongueInstances = 0
    },
    hasWork(eye) {
      if (activeBlastCount() > 0) return true
      return flameSites.hasClose(eye)
    },
    clear() {
      blasts.length = 0
      flameSites.clear()
      lastBillowInstances = 0
      lastTongueInstances = 0
      lastActiveBlasts = 0
      placed = false
      prevClock = clock
    },
    cover(view, aspect) {
      placed = true
      return place(view, aspect)
    },
    warm,
    warmDraw(ctx, kind) {
      // A degenerate triangle from zeroed scratch. Leave the clock, live sites, placement and stats untouched.
      const pipes = kind === 'billows'
        ? [billowPipe, billowPipeVel, billowPipeVelReact, billowPipeSmall]
        : [tonguePipe, tonguePipeVel, tonguePipeVelReact]
      const scratch = warmupBuffer(ctx, 160, GPUBufferUsage.UNIFORM | GPUBufferUsage.VERTEX)
      const group = warmupGroup(ctx, viewLayout, { buffer: scratch })
      for (const [i, pipe] of pipes.entries()) {
        if (!pipe) return false
        const color = pipe === billowPipeSmall
          ? warmupTexture(ctx, { size: [ctx.width, ctx.height], format: SMALL_SMOKE_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT }).createView()
          : ctx.colorView
        const pass = warmupPass(ctx, pipe, [color, ctx.velocityView, ctx.reactiveView].slice(0, i + 1))
        pass.setBindGroup(0, group)
        pass.setVertexBuffer(0, scratch)
        pass.setVertexBuffer(1, scratch)
        pass.draw(3)
        pass.end()
      }
      return true
    },
    draw(encoder, to, view, sun = [0.52, 0.62, 0.59], day = 1, velocityView = null, temporal, reactiveView = null, reactiveClear = false, small = null) {
      if (!billowPipe || !billowPipeSmall || !billowPipeVel || !billowPipeVelReact || !tonguePipe || !tonguePipeVel || !tonguePipeVelReact) { placed = false; void warm(); return false }
      const anchorX = Math.floor(view.eye[0] / 64) * 64
      const anchorY = Math.floor(view.eye[1] / 64) * 64
      const anchorZ = Math.floor(view.eye[2] / 64) * 64

      if (!placed) place(view, to.size[0] / to.size[1])
      placed = false
      const bCount = lastBillowInstances

      // 2. Pack close-range 3D ember/flame tongue instances (< 240 cells = 24 m from eye), deduplicated per 18-cell column.
      let tCount = 0
      const seenCols = new Map<number, number>()
      for (const s of closeSites) {
        if (tCount >= MAX_TONGUES) break
        const colKey = (Math.floor(s.x / 18) * 73856093) ^ (Math.floor(s.z / 18) * 19349663)
        const colUsed = seenCols.get(colKey) ?? 0
        if (colUsed >= 2) continue
        const d = Math.hypot(s.x - view.eye[0], s.z - view.eye[2])
        const kCount = Math.min(2 - colUsed, Math.max(1, Math.ceil(2 * (d < 90 ? 1 : 1 - (d - 90) / (FLAME_MAX_DIST - 90)))))
        const sd = s.seed
        const spread = 3.6 // 0.36 m scatter around burning cell
        for (let j = 0; j < kCount && tCount < MAX_TONGUES; j++) {
          const h1 = frac(Math.sin(sd * 127.1 + j * 311.7) * 43758.5453)
          const h2 = frac(Math.sin(sd * 269.5 + j * 183.3) * 43758.5453)
          const h3 = frac(Math.sin(sd * 419.2 + j * 71.9) * 43758.5453)
          const o = tCount * TONGUE_INST_FLOATS
          tongueCpu[o] = s.x - anchorX + (h1 - 0.5) * 2 * spread
          tongueCpu[o + 1] = s.y - anchorY + 0.5
          tongueCpu[o + 2] = s.z - anchorZ + (h2 - 0.5) * 2 * spread
          tongueCpu[o + 3] = Math.min(0.85, s.heat)
          tongueCpu[o + 4] = h1 * 7.3 + h2 + j
          tongueCpu[o + 5] = Math.min(4.2, s.height * (0.48 + 0.25 * h3))
          tongueCpu[o + 6] = 0.95 + 1.15 * h3 * h3 // radius in cells (9.5..21 cm)
          tongueCpu[o + 7] = 0.6 + 0.8 * h2
          tCount++
          seenCols.set(colKey, (seenCols.get(colKey) ?? 0) + 1)
        }
      }
      lastTongueInstances = tCount

      if (bCount === 0 && tCount === 0) { prevClock = clock; return false }

      const writeVel = Boolean(velocityView && temporal?.writeVelocity)
      const writeReact = Boolean(writeVel && reactiveView)
      const pv = temporal?.prevView ?? null
      const hasPrev = Boolean(pv)
      const sLen = Math.hypot(sun[0], sun[1], sun[2]) || 1
      viewF32.set([
        view.eye[0] - anchorX, view.eye[1] - anchorY, view.eye[2] - anchorZ, view.tanHalf,
        view.right[0], view.right[1], view.right[2], to.size[0] / to.size[1],
        view.up[0], view.up[1], view.up[2], clock,
        view.forward[0], view.forward[1], view.forward[2], day,
        sun[0] / sLen, sun[1] / sLen, sun[2] / sLen, 0,
        temporal?.ndcJitter[0] ?? 0, temporal?.ndcJitter[1] ?? 0, prevClock, hasPrev ? 1 : 0,
        pv ? pv.eye[0] - anchorX : 0, pv ? pv.eye[1] - anchorY : 0, pv ? pv.eye[2] - anchorZ : 0, pv ? pv.tanHalf : view.tanHalf,
        pv ? pv.right[0] : 1, pv ? pv.right[1] : 0, pv ? pv.right[2] : 0, temporal?.prevAspect ?? (to.size[0] / to.size[1]),
        pv ? pv.up[0] : 0, pv ? pv.up[1] : 1, pv ? pv.up[2] : 0, 0,
        pv ? pv.forward[0] : 0, pv ? pv.forward[1] : 0, pv ? pv.forward[2] : -1, 0,
      ], 0)
      prevClock = clock
      device.queue.writeBuffer(viewBuf, 0, viewF32)
      if (bCount > 0) device.queue.writeBuffer(billowInstBuf, 0, billowCpu, 0, bCount * BILLOW_INST_FLOATS)
      if (tCount > 0) device.queue.writeBuffer(tongueInstBuf, 0, tongueCpu, 0, tCount * TONGUE_INST_FLOATS)

      const colorAttachments: GPURenderPassColorAttachment[] = writeReact
        ? [
            { view: to.color, loadOp: 'load', storeOp: 'store' },
            { view: velocityView!, loadOp: 'load', storeOp: 'store' },
            { view: reactiveView!, loadOp: reactiveClear ? 'clear' : 'load', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
          ]
        : writeVel
          ? [{ view: to.color, loadOp: 'load', storeOp: 'store' }, { view: velocityView!, loadOp: 'load', storeOp: 'store' }]
          : [{ view: to.color, loadOp: 'load', storeOp: 'store' }]

      const drawBillows = (pass: GPURenderPassEncoder, pipe: GPURenderPipeline) => {
        pass.setPipeline(pipe)
        pass.setBindGroup(0, viewBind)
        pass.setVertexBuffer(0, small ? icoSmallVB : icoVB)
        pass.setVertexBuffer(1, billowInstBuf)
        pass.setIndexBuffer(small ? icoSmallIB : icoIB, 'uint16')
        pass.drawIndexed((small ? icoSmall : ico).indices.length, bCount)
      }
      const drawSmall = () => {
        const into = small!()
        const pass = encoder.beginRenderPass({
          label: 'billows-small',
          colorAttachments: [into.color, ...into.notes].map((view) => ({ view, loadOp: 'load', storeOp: 'store' })),
          depthStencilAttachment: { view: into.depth, depthReadOnly: true },
        })
        pass.setViewport(0, 0, into.width, into.height, 0, 1)
        drawBillows(pass, billowPipeSmall!)
        pass.end()
      }
      if (small && tCount === 0) { drawSmall(); return false }

      const pass = encoder.beginRenderPass({
        label: 'billows-and-tongues',
        colorAttachments,
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' },
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      pass.setBindGroup(0, viewBind)

      // Opaque, depth-writing tongues first; then the see-through billows, which write no depth, blend over them.
      if (tCount > 0) {
        pass.setPipeline(writeReact ? tonguePipeVelReact : writeVel ? tonguePipeVel : tonguePipe)
        pass.setVertexBuffer(0, tubeVB)
        pass.setVertexBuffer(1, tongueInstBuf)
        pass.setIndexBuffer(tubeIB, 'uint16')
        pass.drawIndexed(tube.indices.length, tCount)
      }
      if (bCount > 0 && !small) drawBillows(pass, writeReact ? billowPipeVelReact : writeVel ? billowPipeVel : billowPipe)
      pass.end()
      if (small && bCount > 0) drawSmall()
      return writeReact
    },
    dispose() {
      icoVB.destroy()
      icoIB.destroy()
      icoSmallVB.destroy()
      icoSmallIB.destroy()
      tubeVB.destroy()
      tubeIB.destroy()
      viewBuf.destroy()
      billowInstBuf.destroy()
      tongueInstBuf.destroy()
    },
  }
}
