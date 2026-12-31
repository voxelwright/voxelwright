// Zero-rebuild deferred world decals (#601): bounded GPU ring buffer + `DECAL_WGSL` surface
// evaluator reading `vis0` world position and cardinal face normal (`faceIdx`) to project blast
// scorch/soot, laser burns, wall skidmarks, and player-placed graffiti/posters with zero octree
// worker rebuilds, plus frame-rate-independent rain wash-off attenuation.
//
// Two ways to draw them:
//   1. `decalSystem.apply(encoder, params)`, what the marcher does (march/draw.ts, pass `march-decals`): a box a decal,
//      drawn over the shaded picture. A pixel reads its place from `vis0` (and `vis1`) and evaluates only the decals whose
//      boxes cover it, so 256 marks cost what they cover and not 256 tests at every pixel of the screen (#2590).
//   2. Inline in a shader that has a surface point already: include `DECAL_WGSL`, bind `decalSystem.buffer` as
//      `var<storage, read> worldDecals: WorldDecalBuffer`, and call `evalDecalsFromVis0(...)`.
// What stamps them in the game is world-marks.ts.
import { shader, type V3 } from '../probe/gpu.ts'
import type { View } from './march.ts'
import { MARK_RAIN_WGSL, rainWashoffStep, surfaceRainExposure } from './marks.ts'
import { createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'

/** Maximum active decals held in the bounded GPU ring buffer (256 * 80 + 32 = 20,512 bytes). */
export const MAX_WORLD_DECALS = 256
/** GPU storage byte size per `WorldDecal` record (5 x vec4f). */
export const DECAL_STRIDE_BYTES = 80
/** GPU storage header byte size (2 x vec4f). */
export const DECAL_HEADER_BYTES = 32
/** Total GPU storage buffer byte length. */
export const DECALS_BUFFER_BYTES = DECAL_HEADER_BYTES + MAX_WORLD_DECALS * DECAL_STRIDE_BYTES

/** Decal archetypes packed into the low 4 bits of `stampParams.x`. */
export const DECAL_KINDS = {
  scorch: 0,
  laserBurn: 1,
  wallSkid: 2,
  graffiti: 3,
  poster: 4,
  tireSkid: 5,
  concreteSpall: 6,
  metalSlag: 7,
  woodSplinter: 8,
} as const

export type DecalKind = keyof typeof DECAL_KINDS

/**
 * Pure monotonic cooling curve for incandescent metal slag impact decals (#1566).
 * Strictly non-increasing in `ageSec >= 0` and frame-rate independent.
 */
export function coolingSlagIntensity(initialEmissive: number, coolRate: number, ageSec: number): number {
  if (!(initialEmissive > 0) || !Number.isFinite(initialEmissive)) return 0
  const rate = Number.isFinite(coolRate) ? Math.max(0.05, coolRate) : 0.45
  const age = Number.isFinite(ageSec) ? Math.max(0, ageSec) : 0
  const v = initialEmissive * Math.exp(-rate * age)
  return v < 1e-3 ? 0 : v
}

/**
 * Maps a linear slag heat level (`>= 0`) to a physical blackbody HDR RGB triplet
 * (cherry red -> molten orange -> white-yellow core), matching `decalSlagBlackbody` in WGSL.
 */
export function slagBlackbodyRgb(heat: number): V3 {
  if (!(heat > 0) || !Number.isFinite(heat)) return [0, 0, 0]
  const t = Math.min(1, heat / 3.0)
  const r = (1.8 + 4.4 * t) * heat
  const g = (0.14 + 2.35 * t * t) * heat
  const b = (0.015 + 1.05 * t * t * t) * heat
  return [r, g, b]
}

/** Bitmask over cardinal `faceIdx` 1..6 (`bit = 1 << (faceIdx - 1)`). */
export const DECAL_FACE_MASK_ALL = 0x3f

export interface WorldDecalInput {
  kind: DecalKind
  /** World-space center in finest cells (1 cell = 0.1 m), kept in f64 on CPU for SF precision. */
  position: V3
  /** Outward surface normal (unit vector; projected against `vis0` `faceIdx`). */
  normal: V3
  /** Optional tangent direction along the decal's U axis (auto-orthonormalized against `normal`). */
  tangent?: V3
  /** Half-width along U in cells (default `12`). */
  halfWidth: number
  /** Half-height along V in cells (default `halfWidth`). */
  halfHeight?: number
  /** Projection half-depth along surface normal in cells (default `4.5`). */
  depth?: number
  /** Linear HDR tint/albedo colour (defaults depend on `kind`). */
  color?: V3
  /** Base opacity in `[0, 1]` (default `0.9`). */
  opacity?: number
  /** Initial HDR emissive glow intensity (e.g. hot laser scar or fresh blast ember; cools exponentially). */
  emissive?: number
  /** Cooling decay rate (1/s) for `emissive` (default `0.45`). */
  coolRate?: number
  /** Procedural variant seed for soot noise, graffiti strokes, or poster motif. */
  seed?: number
  /** Lifetime in seconds (`Infinity` for persistent graffiti/posters until ring eviction or rain wash-off). */
  ttl?: number
  /** Rain wash-off resistance in `[0, 0.98]` (`0` = washes fast like ash, `0.9` = durable spray paint). */
  washResist?: number
  /** Rain wash-off rate (1/s at rain = 1.0 on an upward face). */
  washRate?: number
  /** Allowed cardinal faces bitmask (`1 << (faceIdx - 1)`); defaults to matching faces with `dot(n, face) > 0.35`. */
  faceMask?: number
}

export interface WorldDecalState {
  readonly id: number
  readonly kind: DecalKind
  readonly position: readonly [number, number, number]
  readonly normal: readonly [number, number, number]
  readonly tangent: readonly [number, number, number]
  readonly halfWidth: number
  readonly halfHeight: number
  readonly depth: number
  readonly color: readonly [number, number, number]
  readonly opacity: number
  readonly emissive: number
  readonly washProgress: number
  readonly age: number
  readonly ttl: number
  readonly faceMask: number
}

export interface DecalApplyParams {
  target: GPUTextureView
  format: GPUTextureFormat
  vis0: GPUTextureView
  /** Optional `vis1` (`rgba32float`, `.x = hit.t`) for continuous sub-cell ray reconstruction. */
  vis1?: GPUTextureView | null
  view: View
  aspect: number
  /** Active viewport dimensions `[width, height]` (falls back to `vis0` texture size when omitted). */
  viewportSize?: readonly [number, number]
  /** Sub-pixel TAA jitter in pixels (matches `march-shade.ts` `shadeExtra.jitter.xy`). */
  jitterPx?: readonly [number, number]
  /** Live rain intensity `[0, 1]` for wet darkening and wash-off attenuation. */
  rainWetness?: number
  /** World simulation clock in seconds. */
  worldTime?: number
  /** Global strength multiplier `[0, 1]` (default `1.0`). */
  strength?: number
  timestampWrites?: GPURenderPassTimestampWrites
}

export interface DecalStats {
  active: number
  capacity: number
  totalAdded: number
  evicted: number
  washedOff: number
  vramBytes: number
}

export interface DecalSystem {
  readonly buffer: GPUBuffer
  readonly ring: DecalRingBuffer
  readonly count: number
  add(input: WorldDecalInput): number
  addBlastScorch(pos: V3, normal: V3, radius: number, intensity?: number, emberGlow?: number): number
  addLaserBurn(start: V3, end: V3, normal: V3, width?: number, heatGlow?: number): number
  addWallSkid(start: V3, end: V3, normal: V3, width?: number, strength?: number): number
  addGraffiti(pos: V3, normal: V3, size: number, color: V3, seed?: number, upHint?: V3): number
  addPoster(pos: V3, normal: V3, width: number, height: number, color: V3, seed?: number, upHint?: V3): number
  addConcreteSpall(pos: V3, normal: V3, radius?: number, freshEdge?: number, color?: V3): number
  addMetalSlag(pos: V3, normal: V3, radius?: number, slagGlow?: number, coolRate?: number): number
  addWoodSplinter(pos: V3, normal: V3, radius?: number, grainHint?: V3): number
  /** Advances decal lifetimes, ember cooling, and frame-rate-independent rain wash-off. */
  step(dt: number, rainIntensity?: number): void
  /** Packs active decals relative to `referencePos` in f64 and uploads to the GPU ring buffer. */
  sync(referencePos: V3, rainWetness?: number, worldTime?: number): number
  /** Standalone deferred fullscreen pass projecting decals over `vis0` (+ optional `vis1`). */
  apply(encoder: GPUCommandEncoder, params: DecalApplyParams): void
  clear(): void
  stats(): DecalStats
  destroy(): void
}

/**
 * Reusable WGSL deferred world decal surface evaluator (#601).
 * Expects `@group(...) @binding(...) var<storage, read> worldDecals: WorldDecalBuffer;` in scope.
 * Single-exit helpers avoid Apple Metal AGX compile cliffs and avoid dynamically-indexed local arrays.
 */
export const DECAL_WGSL = /* wgsl */ `
${MARK_RAIN_WGSL}

struct WorldDecal {
  // xyz: reference-relative center (cells, f64-subtracted on CPU); w: bounding radius (cells)
  posRadius: vec4f,
  // xyz: unit surface projection normal; w: half-depth along normal (cells)
  normalDepth: vec4f,
  // xyz: unit tangent U axis; w: half-width along U (cells)
  tangentSize: vec4f,
  // rgb: linear HDR tint/colour; a: effective opacity (age & wash-off attenuated)
  colorAlpha: vec4f,
  // x: packed (kind | (faceMask << 4u)); y: half-height along V (cells); z: seed; w: emissive glow
  stampParams: vec4f,
}

struct WorldDecalBuffer {
  // x: active count (f32); y: live rainWetness (0..1); z: worldTime (s); w: washResistGlobal (0..1)
  header: vec4f,
  // xyz: reference cell offset (reserved); w: enabled (> 0)
  info: vec4f,
  items: array<WorldDecal, ${MAX_WORLD_DECALS}>,
}

struct DecalEval {
  albedo: vec3f,
  alpha: f32,
  rough: f32,
  roughWeight: f32,
  emissive: vec3f,
}

fn decalUnpackFace(faceIdx: u32) -> vec3f {
  var n = vec3f(0.0);
  switch faceIdx {
    case 1u: { n = vec3f(1.0, 0.0, 0.0); }
    case 2u: { n = vec3f(-1.0, 0.0, 0.0); }
    case 3u: { n = vec3f(0.0, 1.0, 0.0); }
    case 4u: { n = vec3f(0.0, -1.0, 0.0); }
    case 5u: { n = vec3f(0.0, 0.0, 1.0); }
    case 6u: { n = vec3f(0.0, 0.0, -1.0); }
    default: { n = vec3f(0.0); }
  }
  return n;
}

fn decalVis0Valid(v0: vec4u) -> bool {
  return ((v0.w >> 23u) & 1u) != 0u;
}

fn decalVis0FaceIdx(v0: vec4u) -> u32 {
  return (v0.w >> 20u) & 7u;
}

fn decalVis0WorldCell(v0: vec4u) -> vec3i {
  let lvl = (v0.w >> 16u) & 15u;
  return bitcast<vec3i>(v0.xyz) << vec3u(lvl);
}

fn decalHash2(p: vec2i, seed: u32) -> f32 {
  var h = (u32(p.x) * 374761393u) ^ (u32(p.y) * 668265263u) ^ (seed * 2246822519u);
  h = (h ^ (h >> 13u)) * 1274126177u;
  return f32((h ^ (h >> 16u)) >> 8u) * (1.0 / 16777216.0);
}

fn decalNoise2(p: vec2f, seed: u32) -> f32 {
  let i = vec2i(floor(p));
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = decalHash2(i, seed);
  let b = decalHash2(i + vec2i(1, 0), seed);
  let c = decalHash2(i + vec2i(0, 1), seed);
  let d = decalHash2(i + vec2i(1, 1), seed);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn decalFbm2(p: vec2f, seed: u32) -> f32 {
  let n0 = decalNoise2(p, seed);
  let n1 = decalNoise2(p * 2.13 + vec2f(7.4, 3.1), seed ^ 0x9e3779b9u);
  let n2 = decalNoise2(p * 4.31 + vec2f(1.9, 11.7), seed ^ 0x85ebca6bu);
  return n0 * 0.56 + n1 * 0.29 + n2 * 0.15;
}

// Physical blackbody ramp for incandescent molten metal slag cooling monotonically over time (#1566).
fn decalSlagBlackbody(heat: f32) -> vec3f {
  let h = max(heat, 0.0);
  let t = clamp(h / 2.6, 0.0, 1.0);
  return vec3f(1.45 + 3.2 * t, 0.12 + 1.85 * t * t, 0.012 + 0.78 * t * t * t) * h;
}

// Distance to nearest world-locked 10 cm voxel cell boundary in the struck face's tangent plane (#1566).
// Adds eyeFrac (worldDecals.info.xyz) back to camera-relative relPos so edges never slide on camera movement.
fn decalVoxelEdgeMask(relPos: vec3f, faceIdx: u32, aaBase: f32) -> f32 {
  let wp = relPos + worldDecals.info.xyz;
  var st = wp.xy;
  if (faceIdx == 1u || faceIdx == 2u) {
    st = wp.zy;
  } else if (faceIdx == 3u || faceIdx == 4u) {
    st = wp.xz;
  }
  let edgeDist = min(0.5 - abs(fract(st.x) - 0.5), 0.5 - abs(fract(st.y) - 0.5));
  let band = clamp(0.14 + aaBase * 0.85, 0.14, 0.34);
  return 1.0 - smoothstep(0.03, band, edgeDist);
}

// Evaluates all projected world decals at reference-relative position \`relPos\` (cells) and \`faceIdx\` (1..6).
fn evalDecals(relPos: vec3f, faceIdx: u32, surfNormal: vec3f, pixelFootprint: f32) -> DecalEval {
  return evalDecalRange(relPos, faceIdx, surfNormal, pixelFootprint, 0u, ${MAX_WORLD_DECALS}u);
}

// The same for decals \`first\` up to \`end\`: the pass draws a box a decal and evaluates that one alone in it.
fn evalDecalRange(relPos: vec3f, faceIdx: u32, surfNormal: vec3f, pixelFootprint: f32, first: u32, end: u32) -> DecalEval {
  var accCol = vec3f(0.0);
  var accAlpha = 0.0;
  var accRough = 0.0;
  var accRoughW = 0.0;
  var accEmit = vec3f(0.0);

  let count = min(min(u32(max(worldDecals.header.x, 0.0)), ${MAX_WORLD_DECALS}u), end);
  if (count > first && faceIdx >= 1u && faceIdx <= 6u && worldDecals.info.w > 0.5) {
    let rainWet = clamp(worldDecals.header.y, 0.0, 1.0);
    let faceBit = 1u << (faceIdx - 1u);
    let aaBase = clamp(pixelFootprint * 0.08, 0.015, 0.25);

    for (var i = first; i < count; i++) {
      let d = worldDecals.items[i];
      let baseOpacity = d.colorAlpha.a;
      if (baseOpacity <= 0.002) {
        continue;
      }
      let rel = relPos - d.posRadius.xyz;
      let rMax = d.posRadius.w;
      if (dot(rel, rel) > rMax * rMax) {
        continue;
      }

      let packedMeta = u32(max(d.stampParams.x, 0.0));
      let kind = packedMeta & 15u;
      let faceMask = (packedMeta >> 4u) & 63u;
      if ((faceMask & faceBit) == 0u) {
        continue;
      }

      let projN = d.normalDepth.xyz;
      let ndot = dot(surfNormal, projN);
      if (ndot < 0.28) {
        continue;
      }

      let distN = abs(dot(rel, projN));
      let maxDepth = max(d.normalDepth.w, 0.5);
      if (distN > maxDepth) {
        continue;
      }

      let tanU = d.tangentSize.xyz;
      let bitanV = cross(projN, tanU);
      let invW = 1.0 / max(d.tangentSize.w, 0.25);
      let invH = 1.0 / max(d.stampParams.y, 0.25);
      let uCoord = dot(rel, tanU) * invW;
      let vCoord = dot(rel, bitanV) * invH;
      if (abs(uCoord) > 1.05 || abs(vCoord) > 1.05) {
        continue;
      }

      let depthFade = 1.0 - smoothstep(maxDepth * 0.55, maxDepth, distN);
      let angleFade = smoothstep(0.28, 0.65, ndot);
      let seedU = u32(max(d.stampParams.z, 0.0)) + i * 17u;
      let glow = max(d.stampParams.w, 0.0);

      var dCol = d.colorAlpha.rgb;
      var dAlpha = 0.0;
      var dRough = 0.88;
      var dEmit = vec3f(0.0);
      var washResist = 0.25;

      if (kind == 0u) {
        // Blast scorch / soot: radial charred rays + dense charcoal core + cooling rim embers.
        let r = length(vec2f(uCoord, vCoord));
        let ang = atan2(vCoord, uCoord);
        let rays = decalFbm2(vec2f(ang * 3.2, r * 4.0 + 1.5), seedU);
        let grain = decalFbm2(vec2f(uCoord, vCoord) * 3.8 + 4.0, seedU ^ 0x51a7u);
        let rPert = r + (rays - 0.5) * 0.34 + (grain - 0.5) * 0.16;
        let core = 1.0 - smoothstep(0.18, 0.62, rPert);
        let halo = 1.0 - smoothstep(0.32, 0.98, rPert);
        dAlpha = clamp(core * 0.95 + halo * 0.58 * (0.55 + 0.45 * grain), 0.0, 1.0);
        dCol = mix(d.colorAlpha.rgb * 1.4, vec3f(0.018, 0.017, 0.016), core);
        dCol = markWetDarken(dCol, rainWet, 0.55);
        dRough = mix(0.95, 0.62, rainWet * 0.6);
        washResist = 0.18;
        if (glow > 0.005) {
          let cracks = smoothstep(0.56, 0.86, grain) * smoothstep(0.55, 0.08, r);
          dEmit = vec3f(3.6, 0.85, 0.12) * (cracks * glow * (1.0 - rainWet * 0.65));
          // Fresh-fracture voxel edge contrast on newly blasted masonry/concrete rims (#1566).
          let voxEdge = decalVoxelEdgeMask(relPos, faceIdx, aaBase);
          let rimBand = smoothstep(0.35, 0.62, rPert) * (1.0 - smoothstep(0.68, 0.96, rPert));
          let chip = voxEdge * rimBand * clamp(glow * 0.55, 0.0, 0.65);
          dCol = mix(dCol, vec3f(0.46, 0.43, 0.39), chip);
        }
      } else if (kind == 1u) {
        // Laser burn: carbonized trench along U with incandescent slag core.
        let endCap = 1.0 - smoothstep(0.82, 1.0, abs(uCoord));
        let jitter = (decalNoise2(vec2f(uCoord * 7.5, 2.3), seedU) - 0.5) * 0.16;
        let distV = abs(vCoord + jitter);
        let slagCore = (1.0 - smoothstep(0.08, 0.28 + aaBase, distV)) * endCap;
        let charEdge = (1.0 - smoothstep(0.24, 0.92, distV)) * endCap;
        dAlpha = clamp(charEdge * 0.92, 0.0, 1.0);
        dCol = mix(d.colorAlpha.rgb, vec3f(0.012, 0.010, 0.012), slagCore);
        dRough = mix(0.90, 0.22, slagCore);
        washResist = 0.82;
        if (glow > 0.005) {
          let pulse = 0.88 + 0.12 * sin(worldDecals.header.z * 6.0 + uCoord * 5.0);
          dEmit = mix(vec3f(3.8, 0.95, 0.15), vec3f(6.5, 3.8, 1.4), slagCore) * (slagCore * glow * pulse);
        }
      } else if (kind == 2u) {
        // Wall / curb / road skidmark: dual rubber tread ribs with longitudinal feathering.
        let alongFade = 1.0 - smoothstep(0.75, 1.0, abs(uCoord));
        let edgeFade = 1.0 - smoothstep(0.58, 1.0, abs(vCoord));
        let rib = 0.80 + 0.20 * cos(vCoord * 12.56637);
        let scuff = 0.72 + 0.28 * decalNoise2(vec2f(uCoord * 9.0, vCoord * 3.0), seedU);
        dAlpha = clamp(alongFade * edgeFade * rib * scuff, 0.0, 0.92);
        dCol = markWetDarken(d.colorAlpha.rgb, rainWet, 0.40);
        dRough = mix(0.78, 0.35, rainWet * 0.7);
        washResist = 0.30;
      } else if (kind == 3u) {
        // Player-placed spray-paint graffiti: stylized tag strokes + stencil emblem + overspray mist.
        let uvBox = vec2f(uCoord, vCoord);
        let boxMask = (1.0 - smoothstep(0.90, 1.0, abs(uCoord))) * (1.0 - smoothstep(0.90, 1.0, abs(vCoord)));
        let waveA = sin(uCoord * 4.7 + f32(seedU & 7u) * 0.9) * 0.32;
        let waveB = cos(uCoord * 3.1 - f32((seedU >> 3u) & 7u) * 1.1) * 0.36;
        let dStrokeA = abs(vCoord - waveA);
        let dStrokeB = abs(vCoord - waveB);
        let dRing = abs(length(uvBox * vec2f(0.85, 1.15)) - 0.52);
        let sMin = min(min(dStrokeA, dStrokeB), dRing);
        let overspray = decalFbm2(uvBox * 10.0 + 3.0, seedU);
        let fill = 1.0 - smoothstep(0.10, 0.19 + aaBase, sMin + (overspray - 0.5) * 0.09);
        let outline = (1.0 - smoothstep(0.18, 0.27 + aaBase, sMin)) * (1.0 - fill);
        let mist = (1.0 - smoothstep(0.22, 0.42, sMin)) * smoothstep(0.52, 0.85, overspray) * 0.38;
        dAlpha = clamp((fill + outline * 0.85 + mist) * boxMask, 0.0, 1.0);
        let altCol = vec3f(d.colorAlpha.b * 0.85 + 0.12, d.colorAlpha.r * 0.35, d.colorAlpha.g * 0.9 + 0.08);
        dCol = mix(altCol * 0.18, d.colorAlpha.rgb, clamp(fill + mist * 0.6, 0.0, 1.0));
        dRough = mix(0.68, 0.28, rainWet * 0.65);
        washResist = 0.86;
      } else if (kind == 4u) {
        // Player-placed wheatpaste poster: torn paper edges, graphic header, geometric motif.
        let tear = (decalNoise2(vec2f(uCoord * 6.0, vCoord * 6.0), seedU) - 0.5) * 0.08;
        let ax = abs(uCoord) + tear;
        let ay = abs(vCoord) + tear;
        let sheet = (1.0 - smoothstep(0.92 - aaBase, 0.98 + aaBase, max(ax, ay)));
        let inner = (1.0 - smoothstep(0.82, 0.86, max(abs(uCoord), abs(vCoord))));
        let headerBand = select(0.0, 1.0, vCoord > 0.36 && vCoord < 0.78 && abs(uCoord) < 0.78);
        let motifDist = length(vec2f(uCoord, vCoord + 0.15));
        let emblem = 1.0 - smoothstep(0.32, 0.36 + aaBase, motifDist);
        let wrinkle = 0.92 + 0.08 * decalNoise2(vec2f(uCoord * 8.0, vCoord * 12.0), seedU ^ 0x3c6ef372u);
        var paperCol = vec3f(0.82, 0.79, 0.73) * wrinkle;
        paperCol = mix(paperCol, d.colorAlpha.rgb * wrinkle, inner * 0.88);
        paperCol = mix(paperCol, vec3f(0.06, 0.06, 0.07), headerBand * 0.82);
        paperCol = mix(paperCol, vec3f(0.92, 0.88, 0.78), emblem * 0.85);
        dCol = markWetDarken(paperCol, rainWet, 0.48);
        // Rain dampens and slightly peels poster corners.
        let cornerPeel = 1.0 - rainWet * smoothstep(1.05, 1.38, length(vec2f(uCoord, vCoord))) * 0.55;
        dAlpha = clamp(sheet * cornerPeel, 0.0, 1.0);
        dRough = mix(0.82, 0.32, rainWet * 0.75);
        washResist = 0.65;
      } else if (kind == 5u) {
        // Tyre rubber laid on the road: a ribbon along U (the way the car went), feathered across V. A sliding tyre
        // (slip in the seed's third byte) lays a wider patch scored by striations turned by the slip angle. Rubber is
        // not porous, so rain does not darken it; it only slicks it.
        let slip = f32((u32(max(d.stampParams.z, 0.0)) >> 16u) & 255u) * (1.0 / 255.0);
        let alongFade = 1.0 - smoothstep(0.82, 1.0, abs(uCoord));
        let edgeFade = 1.0 - smoothstep(mix(0.55, 0.30, slip), 1.0, abs(vCoord));
        let striation = 0.68 + 0.32 * decalNoise2(vec2f(vCoord * 9.0 + uCoord * slip * 6.0, uCoord * 0.6), seedU);
        let blot = 0.82 + 0.18 * decalNoise2(vec2f(uCoord * 3.0, vCoord * 2.0), seedU ^ 0x2c1b3c6du);
        dAlpha = clamp(alongFade * edgeFade * striation * blot, 0.0, 0.9);
        dRough = mix(0.62, 0.22, rainWet);
        washResist = 0.70;
      } else if (kind == 6u) {
        // Material-aware concrete / brick spall impact decal + world-locked fresh-fracture voxel edge contrast (#1566).
        let r = length(vec2f(uCoord, vCoord));
        let ang = atan2(vCoord, uCoord);
        let dir2 = vec2f(cos(ang), sin(ang));
        let nChip = decalFbm2(vec2f(uCoord, vCoord) * 5.2 + 2.3, seedU);
        // Periodic unit-circle lookup avoids any atan2 +-pi seam kink along radial cracks.
        let nCrack = decalNoise2(dir2 * 2.4 + vec2f(r * 2.1, f32(seedU & 15u) * 0.37), seedU ^ 0x3b71u);
        let rChip = r + (nChip - 0.5) * 0.28;
        let bore = 1.0 - smoothstep(0.14, 0.30 + aaBase, rChip);
        let spallRim = (1.0 - smoothstep(0.24, 0.68, rChip)) * (1.0 - bore * 0.85);
        // 5..7 jagged radial fracture cracks extending outward from the spalled crater.
        let spokeCount = 5.0 + f32(seedU % 3u);
        let spokePhase = abs(fract((ang + (nCrack - 0.5) * 0.52) / 6.2831853 * spokeCount + 0.5) - 0.5) * 2.0;
        let crackWidth = mix(0.15, 0.038, clamp(r, 0.0, 1.0)) + aaBase * 0.35;
        let cracks = (1.0 - smoothstep(crackWidth * 0.35, crackWidth, spokePhase))
          * smoothstep(0.16, 0.28, r) * (1.0 - smoothstep(0.58, 0.98, r + (nChip - 0.5) * 0.24));
        let voxEdge = decalVoxelEdgeMask(relPos, faceIdx, aaBase);
        let freshRim = spallRim * (0.48 + 0.52 * voxEdge);
        let chalkCol = mix(vec3f(0.46, 0.43, 0.39), d.colorAlpha.rgb * 4.5 + vec3f(0.28, 0.24, 0.21), 0.38);
        let boreCol = vec3f(0.018, 0.017, 0.018);
        dCol = mix(chalkCol, boreCol, clamp(bore * 0.96 + cracks * 0.88, 0.0, 1.0));
        // Fresh chipped voxel edges catch subtle dusty mineral contrast locked to the 10 cm world grid.
        dCol += vec3f(0.14, 0.135, 0.12) * (voxEdge * spallRim * (0.50 + 0.50 * clamp(glow, 0.0, 1.0)));
        dCol = markWetDarken(dCol, rainWet, 0.52);
        dAlpha = clamp(bore * 0.96 + freshRim * 0.78 + cracks * 0.84, 0.0, 0.96);
        dRough = mix(0.96, 0.65, rainWet * 0.55);
        washResist = 0.62;
      } else if (kind == 7u) {
        // Material-aware metal bullet impact: crisp dark punched core + bright bare-metal torn ring + cooling slag (#1566, #2266).
        let r = length(vec2f(uCoord, vCoord));
        let ang = atan2(vCoord, uCoord);
        let dir2 = vec2f(cos(ang), sin(ang));
        let nSlag = decalFbm2(vec2f(uCoord, vCoord) * 6.5 + 1.7, seedU);
        // Periodic unit-circle noise eliminates any rectangular atan2 +-pi seam stubs.
        let splash = decalNoise2(dir2 * 3.8 + vec2f(r * 3.2, 1.9), seedU ^ 0x6f29u);
        let rPert = r + (nSlag - 0.5) * 0.16 + (splash - 0.5) * 0.12;
        let bore = 1.0 - smoothstep(0.14, 0.25 + aaBase, rPert);
        let bareMetalRing = smoothstep(0.18, 0.28, rPert) * (1.0 - smoothstep(0.38, 0.56 + aaBase, rPert));
        let heatHalo = smoothstep(0.42, 0.58, rPert) * (1.0 - smoothstep(0.56, 0.92, rPert)) * (0.45 + 0.55 * nSlag);
        let slagDrops = smoothstep(0.74, 0.92, splash) * smoothstep(0.30, 0.52, r) * (1.0 - smoothstep(0.62, 0.94, r));
        let slagMask = clamp(bareMetalRing * (0.65 + 0.45 * nSlag) + slagDrops * 0.68 + bore * 0.25, 0.0, 1.0);
        // Crisp dark punched cavity ringed by bright bare-metal sheared steel collar and subtle scorched paint rim.
        let darkCore = vec3f(0.010, 0.011, 0.014);
        let bareSteel = vec3f(0.58, 0.62, 0.66) * (0.84 + 0.28 * nSlag);
        let scorchRim = vec3f(0.055, 0.062, 0.080);
        var metalCol = mix(scorchRim, bareSteel, clamp(bareMetalRing * 1.15, 0.0, 1.0));
        metalCol = mix(metalCol, darkCore, bore);
        dCol = markWetDarken(metalCol, rainWet, 0.18);
        dAlpha = clamp(bore * 0.98 + bareMetalRing * 0.92 + heatHalo * 0.44 + slagDrops * 0.58, 0.0, 0.98);
        dRough = mix(0.42, 0.20, clamp(bareMetalRing + rainWet * 0.35, 0.0, 1.0));
        washResist = 0.84;
        if (glow > 0.002) {
          let localHeat = glow * slagMask * (1.0 - rainWet * 0.45);
          dEmit = decalSlagBlackbody(localHeat);
        }
      } else {
        // kind == 8u: Material-aware splintered wood impact (grain-aligned jagged splinters + exposed heartwood, #1566).
        let grainUv = vec2f(uCoord * 1.0, vCoord * 2.4);
        let r = length(grainUv);
        let grain = decalFbm2(vec2f(uCoord * 2.4, vCoord * 14.0), seedU);
        let fibers = decalNoise2(vec2f(uCoord * 4.5, vCoord * 22.0 + 3.1), seedU ^ 0x4a1du);
        let bore = 1.0 - smoothstep(0.16, 0.34 + aaBase, r + (grain - 0.5) * 0.24);
        // Elongated jagged splinters ripping along U (wood grain axis).
        let along = 1.0 - smoothstep(0.25, 0.98, abs(uCoord) + (fibers - 0.5) * 0.32);
        let across = 1.0 - smoothstep(0.14, 0.56, abs(vCoord) + (grain - 0.5) * 0.26);
        let splinterMask = clamp(along * across * smoothstep(0.32, 0.78, fibers), 0.0, 1.0);
        let heartwood = vec3f(0.56, 0.38, 0.20) * (0.80 + 0.35 * grain);
        let darkTear = vec3f(0.032, 0.020, 0.012);
        dCol = mix(heartwood, darkTear, clamp(bore * 0.95 + (1.0 - fibers) * 0.25, 0.0, 1.0));
        dCol = markWetDarken(dCol, rainWet, 0.50);
        dAlpha = clamp(bore * 0.94 + splinterMask * 0.84, 0.0, 0.95);
        dRough = mix(0.92, 0.62, rainWet * 0.5);
        washResist = 0.58;
      }

      let attenAlpha = markRainAtten(dAlpha * baseOpacity * depthFade * angleFade, rainWet, washResist, faceIdx);
      if (attenAlpha > 0.002 || any(dEmit > vec3f(0.001))) {
        let keep = 1.0 - accAlpha;
        accCol += dCol * (attenAlpha * keep);
        accAlpha += attenAlpha * keep;
        accRough += dRough * (attenAlpha * keep);
        accRoughW += attenAlpha * keep;
        accEmit += dEmit * (depthFade * angleFade);
      }
    }
  }

  let safeAlpha = clamp(accAlpha, 0.0, 0.98);
  let outCol = select(vec3f(0.0), accCol / max(accAlpha, 1e-4), accAlpha > 1e-4);
  let outRough = select(0.85, accRough / max(accRoughW, 1e-4), accRoughW > 1e-4);
  return DecalEval(outCol, safeAlpha, outRough, clamp(accRoughW, 0.0, 1.0), accEmit);
}

// Convenience entry point decoding \`vis0\` hit validity and \`faceIdx\` directly.
fn evalDecalsFromVis0(v0: vec4u, relPos: vec3f, pixelFootprint: f32) -> DecalEval {
  var res = DecalEval(vec3f(0.0), 0.0, 0.85, 0.0, vec3f(0.0));
  if (decalVis0Valid(v0)) {
    let faceIdx = decalVis0FaceIdx(v0);
    let n = decalUnpackFace(faceIdx);
    if (dot(n, n) > 0.5) {
      res = evalDecals(relPos, faceIdx, n, pixelFootprint);
    }
  }
  return res;
}
`

const DECAL_PASS_WGSL = /* wgsl */ `
struct DecalPassUniforms {
  // xyz: view.forward, w: tanHalf
  fwdTan: vec4f,
  // xyz: view.right, w: aspect
  rightAspect: vec4f,
  // xyz: view.up, w: strength (0..1)
  upStrength: vec4f,
  // xy: active viewport (px), zw: jitter (px)
  resJitter: vec4f,
  // xyz: eye fractional offset inside floor(eye) cell, w: hasVis1 (0/1)
  eyeFracVis1: vec4f,
  // xyz: floor(eye) as i32 bits (bitcast), w: pixelSpread
  eyeCellSpread: vec4u,
}

@group(0) @binding(0) var<uniform> dp: DecalPassUniforms;
@group(0) @binding(1) var<storage, read> worldDecals: WorldDecalBuffer;
@group(0) @binding(2) var vis0Tex: texture_2d<u32>;
@group(0) @binding(3) var vis1Tex: texture_2d<f32>;

${DECAL_WGSL}

struct DecalVs {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) item: u32,
}

// The box a decal projects through, as a 14-corner strip. Its far sides are drawn (\`cullMode: 'front'\`), so it is
// there from inside too, and each pixel of it once. Nothing is behind a depth test: the pixel's own place decides.
// The first decal in the buffer is drawn last, on top of the others: the order evalDecals puts them in.
@vertex fn vs(@builtin(vertex_index) corner: u32, @builtin(instance_index) nth: u32) -> DecalVs {
  let item = u32(max(worldDecals.header.x, 1.0)) - 1u - min(nth, u32(max(worldDecals.header.x, 1.0)) - 1u);
  let d = worldDecals.items[item];
  let b = 1u << corner;
  let c = select(vec3f(-1.0), vec3f(1.0), vec3<bool>((0x287au & b) != 0u, (0x02afu & b) != 0u, (0x31e3u & b) != 0u));
  // (evalDecalRange reads to 1.05 of a half size across, and at least a quarter and half a cell.)
  let half = vec3f(max(d.tangentSize.w, 0.25) * 1.06, max(d.stampParams.y, 0.25) * 1.06, max(d.normalDepth.w, 0.5) * 1.01);
  let p = d.posRadius.xyz + d.tangentSize.xyz * (c.x * half.x)
    + cross(d.normalDepth.xyz, d.tangentSize.xyz) * (c.y * half.y) + d.normalDepth.xyz * (c.z * half.z);
  let w = dot(p, dp.fwdTan.xyz);
  let jit = select(vec2f(0.0), 2.0 * dp.resJitter.zw / max(dp.resJitter.xy, vec2f(1.0)), dp.resJitter.x > 1.5);
  var out: DecalVs;
  out.pos = vec4f(
    dot(p, dp.rightAspect.xyz) / (dp.fwdTan.w * dp.rightAspect.w) - jit.x * w,
    dot(p, dp.upStrength.xyz) / dp.fwdTan.w + jit.y * w,
    0.5 * w, w);
  out.item = item;
  return out;
}

@fragment fn fs(in: DecalVs) -> @location(0) vec4f {
  let at = in.pos;
  var out = vec4f(0.0);
  if (worldDecals.header.x >= 0.5 && dp.upStrength.w > 0.001) {
    let px = vec2i(at.xy);
    let v0 = textureLoad(vis0Tex, px, 0);
    if (decalVis0Valid(v0)) {
      let faceIdx = decalVis0FaceIdx(v0);
      let n = decalUnpackFace(faceIdx);
      let visDims = vec2f(textureDimensions(vis0Tex, 0));
      let res = select(visDims, dp.resJitter.xy, dp.resJitter.x > 1.5 && dp.resJitter.y > 1.5);
      let jitUV = (at.xy + dp.resJitter.zw) / max(res, vec2f(1.0));
      let ndc = jitUV * 2.0 - 1.0;
      let rd = normalize(
        dp.fwdTan.xyz
        + dp.rightAspect.xyz * (ndc.x * dp.fwdTan.w * dp.rightAspect.w)
        - dp.upStrength.xyz * (ndc.y * dp.fwdTan.w)
      );
      var relPos = vec3f(0.0);
      var distT = 10.0;
      let hasVis1 = dp.eyeFracVis1.w > 0.5;
      var validPos = false;
      if (hasVis1) {
        let v1 = textureLoad(vis1Tex, px, 0);
        if (v1.x >= 0.0) {
          distT = v1.x;
          relPos = rd * distT;
          validPos = true;
        }
      }
      if (!validPos) {
        let eyeCell = bitcast<vec3i>(dp.eyeCellSpread.xyz);
        let cellWorld = decalVis0WorldCell(v0);
        let lvl = (v0.w >> 16u) & 15u;
        let cellSpan = f32(1u << lvl);
        // Exact integer subtraction keeps SF coordinates jitter-free without f32 loss.
        let cellRel = vec3f(cellWorld - eyeCell) - dp.eyeFracVis1.xyz;
        relPos = cellRel + vec3f(cellSpan * 0.5) + n * (cellSpan * 0.5);
        distT = max(length(relPos), 1.0);
      }
      let spread = bitcast<f32>(dp.eyeCellSpread.w);
      let footprint = max(distT * spread, 0.05);
      let ev = evalDecalRange(relPos, faceIdx, n, footprint, in.item, in.item + 1u);
      let effA = clamp(ev.alpha * dp.upStrength.w, 0.0, 0.96);
      // Premultiplied linear HDR output: dst = src.rgb + dst * (1 - src.a).
      out = vec4f(ev.albedo * effA + ev.emissive * dp.upStrength.w, effA);
    }
  }
  return out;
}
`

interface DecalSlot {
  active: boolean
  id: number
  kind: DecalKind
  kindNum: number
  x: number; y: number; z: number
  nx: number; ny: number; nz: number
  tx: number; ty: number; tz: number
  halfWidth: number
  halfHeight: number
  depth: number
  r: number; g: number; b: number
  opacity: number
  emissive: number
  coolRate: number
  seed: number
  age: number
  ttl: number
  washProgress: number
  washRate: number
  washExposure: number
  faceMask: number
}

function normalize3(v: readonly [number, number, number], fallback: readonly [number, number, number]): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2])
  return l > 1e-5 ? [v[0] / l, v[1] / l, v[2] / l] : [fallback[0], fallback[1], fallback[2]]
}

function buildTangent(n: readonly [number, number, number], hint?: readonly [number, number, number]): [number, number, number] {
  let hx = hint ? hint[0] : (Math.abs(n[1]) > 0.9 ? 1 : 0)
  let hy = hint ? hint[1] : (Math.abs(n[1]) > 0.9 ? 0 : 1)
  let hz = hint ? hint[2] : 0
  // Project hint orthogonal to normal.
  const d = hx * n[0] + hy * n[1] + hz * n[2]
  hx -= n[0] * d
  hy -= n[1] * d
  hz -= n[2] * d
  const l = Math.hypot(hx, hy, hz)
  if (l > 1e-4) return [hx / l, hy / l, hz / l]
  // Fallback orthogonal axis.
  const ax = Math.abs(n[0]) < 0.8 ? 1 : 0
  const ay = Math.abs(n[0]) < 0.8 ? 0 : 1
  const cx = n[1] * 0 - n[2] * ay
  const cy = n[2] * ax - n[0] * 0
  const cz = n[0] * ay - n[1] * ax
  return normalize3([cx, cy, cz], [1, 0, 0])
}

function faceMaskForNormal(n: readonly [number, number, number]): number {
  let mask = 0
  if (n[0] > 0.35) mask |= 1 << 0
  if (n[0] < -0.35) mask |= 1 << 1
  if (n[1] > 0.35) mask |= 1 << 2
  if (n[1] < -0.35) mask |= 1 << 3
  if (n[2] > 0.35) mask |= 1 << 4
  if (n[2] < -0.35) mask |= 1 << 5
  return mask || DECAL_FACE_MASK_ALL
}

const FALLBACK_DECAL_COLOR: V3 = [0.06, 0.05, 0.05]

const DECAL_KIND_ALIASES: Readonly<Record<string, DecalKind>> = {
  scorch: 'scorch',
  blastscorch: 'scorch',
  blast_scorch: 'scorch',
  'blast-scorch': 'scorch',
  soot: 'scorch',
  laserburn: 'laserBurn',
  laser_burn: 'laserBurn',
  'laser-burn': 'laserBurn',
  burn: 'laserBurn',
  tireskid: 'tireSkid',
  tire_skid: 'tireSkid',
  'tire-skid': 'tireSkid',
  tyreskid: 'tireSkid',
  tyre_skid: 'tireSkid',
  'tyre-skid': 'tireSkid',
  rubber: 'tireSkid',
  wallskid: 'wallSkid',
  wall_skid: 'wallSkid',
  'wall-skid': 'wallSkid',
  skid: 'wallSkid',
  skidmark: 'wallSkid',
  graffiti: 'graffiti',
  poster: 'poster',
  concretespall: 'concreteSpall',
  concrete_spall: 'concreteSpall',
  'concrete-spall': 'concreteSpall',
  spall: 'concreteSpall',
  metalslag: 'metalSlag',
  metal_slag: 'metalSlag',
  'metal-slag': 'metalSlag',
  slag: 'metalSlag',
  woodsplinter: 'woodSplinter',
  wood_splinter: 'woodSplinter',
  'wood-splinter': 'woodSplinter',
  splinter: 'woodSplinter',
}

function isFiniteVec3(v: unknown): v is readonly [number, number, number] {
  if (!Array.isArray(v) && !ArrayBuffer.isView(v)) return false
  const arr = v as ArrayLike<unknown>
  return (
    arr.length >= 3 &&
    typeof arr[0] === 'number' && Number.isFinite(arr[0]) &&
    typeof arr[1] === 'number' && Number.isFinite(arr[1]) &&
    typeof arr[2] === 'number' && Number.isFinite(arr[2])
  )
}

function resolveDecalKind(raw: unknown): { kind: DecalKind; recognized: boolean } {
  if (typeof raw === 'string') {
    if (Object.prototype.hasOwnProperty.call(DECAL_KINDS, raw)) {
      return { kind: raw as DecalKind, recognized: true }
    }
    const aliased = DECAL_KIND_ALIASES[raw.trim().toLowerCase()]
    if (aliased) return { kind: aliased, recognized: true }
  }
  return { kind: 'scorch', recognized: false }
}

function defaultWashRate(kind: DecalKind): number {
  switch (kind) {
    case 'scorch': return 0.045
    case 'wallSkid': return 0.032
    case 'tireSkid': return 0.006
    case 'poster': return 0.014
    case 'graffiti': return 0.005
    case 'laserBurn': return 0.004
    case 'concreteSpall': return 0.012
    case 'metalSlag': return 0.005
    case 'woodSplinter': return 0.010
    default: return 0.045
  }
}

function defaultTtl(kind: DecalKind): number {
  switch (kind) {
    case 'scorch': return 180
    case 'laserBurn': return 140
    case 'wallSkid': return 90
    case 'tireSkid': return TIRE_SKID_TTL
    case 'concreteSpall': return 120
    case 'metalSlag': return 120
    case 'woodSplinter': return 110
    case 'graffiti': return Infinity
    case 'poster': return Infinity
    default: return 180
  }
}

function defaultColor(kind: DecalKind): V3 {
  switch (kind) {
    case 'scorch': return [0.035, 0.032, 0.030]
    case 'laserBurn': return [0.025, 0.020, 0.022]
    case 'wallSkid': return [0.032, 0.032, 0.036]
    case 'tireSkid': return [0.016, 0.016, 0.018]
    case 'concreteSpall': return [0.052, 0.049, 0.045]
    case 'metalSlag': return [0.024, 0.028, 0.036]
    case 'woodSplinter': return [0.048, 0.032, 0.018]
    case 'graffiti': return [0.95, 0.18, 0.42]
    case 'poster': return [0.85, 0.22, 0.16]
    default: return FALLBACK_DECAL_COLOR
  }
}

/**
 * Converts a road or wall skidmark segment `[start, end]` into a zero-rebuild `WorldDecalInput`.
 */
export function roadSkidToDecal(
  start: V3,
  end: V3,
  normal: V3 = [0, 1, 0],
  width = 3.2,
  strength = 0.78,
): WorldDecalInput {
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  const dz = end[2] - start[2]
  const len = Math.max(2, Math.hypot(dx, dy, dz))
  return {
    kind: 'wallSkid',
    position: [(start[0] + end[0]) * 0.5, (start[1] + end[1]) * 0.5, (start[2] + end[2]) * 0.5],
    normal,
    tangent: [dx / len, dy / len, dz / len],
    halfWidth: len * 0.5,
    halfHeight: Math.max(1.0, width * 0.5),
    depth: 4.0,
    opacity: Math.max(0.05, Math.min(0.95, strength)),
  }
}

/** How long laid tyre rubber lasts dry (s): long enough to stay through many laps of a circuit. */
export const TIRE_SKID_TTL = 900

export interface TireSkidStamp {
  /** Where the contact patch was at the last stamp and is now (cells, on the road surface). */
  from: V3
  to: V3
  /** Tread width in cells (default `2.4`, a 24 cm tyre). */
  width?: number
  /** How much rubber is laid in `[0, 1]` (default `0.7`). */
  strength?: number
  /** How far the tyre slides sideways in `[0, 1]`: 0 rolls a ribbon, 1 scrubs a patch 2.6 times as wide (default `0`). */
  slip?: number
  /** Road normal (default up). */
  normal?: V3
  /** Random bits for the striations (default from the stamp's place). */
  seed?: number
}

/**
 * A tyre's mark between two contact points as a decal: a ribbon along the way it went, widened into a patch by slip.
 * The slip rides in the seed's third byte (`seed >> 16`), so the shader can score the patch without a new field.
 */
export function tireSkidToDecal(stamp: TireSkidStamp): WorldDecalInput {
  const { from, to } = stamp
  const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2]
  const len = Math.hypot(dx, dy, dz)
  const width = Math.max(0.5, stamp.width ?? 2.4)
  const slip = Math.max(0, Math.min(1, stamp.slip ?? 0))
  const strength = Math.max(0, Math.min(1, stamp.strength ?? 0.7))
  const rand = (stamp.seed ?? Math.floor(Math.abs(from[0] * 7.13 + from[2] * 3.71))) & 0xffff
  return {
    kind: 'tireSkid',
    position: [(from[0] + to[0]) * 0.5, (from[1] + to[1]) * 0.5, (from[2] + to[2]) * 0.5],
    normal: stamp.normal ?? [0, 1, 0],
    tangent: len > 1e-3 ? [dx / len, dy / len, dz / len] : undefined,
    // Overlap the next stamp by a tread width so a ribbon has no gaps at its joins.
    halfWidth: Math.max(1, len * 0.5 + width * 0.5),
    halfHeight: width * 0.5 * (1 + 1.6 * slip),
    depth: 3.0,
    opacity: strength,
    seed: (Math.round(slip * 255) << 16) | rand,
  }
}

/**
 * Bounded CPU ring buffer of deferred world decals with f64 world positions, rain wash-off,
 * ember cooling, and zero-GC GPU staging packer. Usable headless in Node or backed by WebGPU.
 */
export class DecalRingBuffer {
  readonly capacity: number
  private slots: DecalSlot[]
  private cursor = 0
  private nextId = 1
  private _count = 0
  private _totalAdded = 0
  private _evicted = 0
  private _washedOff = 0

  readonly stagingBuffer: ArrayBuffer
  readonly stagingF32: Float32Array<ArrayBuffer>

  constructor(capacity = MAX_WORLD_DECALS) {
    this.capacity = Math.max(1, Math.min(MAX_WORLD_DECALS, Math.floor(capacity)))
    this.slots = Array.from({ length: this.capacity }, () => ({
      active: false, id: 0, kind: 'scorch' as DecalKind, kindNum: 0,
      x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, tx: 1, ty: 0, tz: 0,
      halfWidth: 10, halfHeight: 10, depth: 4,
      r: 0.03, g: 0.03, b: 0.03, opacity: 0.9, emissive: 0, coolRate: 0.45,
      seed: 1, age: 0, ttl: 120, washProgress: 0, washRate: 0.04, washExposure: 1,
      faceMask: DECAL_FACE_MASK_ALL,
    }))
    this.stagingBuffer = new ArrayBuffer(DECAL_HEADER_BYTES + this.capacity * DECAL_STRIDE_BYTES)
    this.stagingF32 = new Float32Array(this.stagingBuffer)
  }

  get count(): number { return this._count }
  get totalAdded(): number { return this._totalAdded }
  get evicted(): number { return this._evicted }
  get washedOff(): number { return this._washedOff }

  add(input: WorldDecalInput): number {
    if (!input || typeof input !== 'object') {
      throw new RangeError('DecalRingBuffer.add requires a decal input object')
    }
    if (!isFiniteVec3((input as { position?: unknown }).position)) {
      throw new RangeError('DecalRingBuffer.add requires position as [x, y, z] of finite numbers')
    }
    const pos = input.position
    const { kind, recognized } = resolveDecalKind((input as { kind?: unknown }).kind)
    const n = isFiniteVec3((input as { normal?: unknown }).normal)
      ? normalize3(input.normal, [0, 1, 0])
      : ([0, 1, 0] as [number, number, number])
    const t = buildTangent(n, isFiniteVec3((input as { tangent?: unknown }).tangent) ? input.tangent : undefined)
    const col = isFiniteVec3((input as { color?: unknown }).color)
      ? input.color!
      : (recognized ? (defaultColor(kind) ?? FALLBACK_DECAL_COLOR) : FALLBACK_DECAL_COLOR)
    const { exposure } = surfaceRainExposure(n)
    const halfWidth = Number.isFinite(input.halfWidth) ? Math.max(0.5, input.halfWidth) : 12
    const halfHeight = Number.isFinite(input.halfHeight) ? Math.max(0.5, input.halfHeight!) : halfWidth
    const depth = Number.isFinite(input.depth) ? Math.max(0.5, input.depth!) : 4.5
    const opacity = Number.isFinite(input.opacity) ? Math.max(0, Math.min(1, input.opacity!)) : 0.92
    const emissive = Number.isFinite(input.emissive) ? Math.max(0, input.emissive!) : 0
    const coolRate = Number.isFinite(input.coolRate) ? Math.max(0.05, input.coolRate!) : 0.45
    const ttl = typeof input.ttl === 'number' && !Number.isNaN(input.ttl) && input.ttl >= 0 ? input.ttl : defaultTtl(kind)
    const washRate = Number.isFinite(input.washRate) ? Math.max(0, input.washRate!) : defaultWashRate(kind)

    let idx = -1
    for (let i = 0; i < this.capacity; i++) {
      const k = (this.cursor + i) % this.capacity
      if (!this.slots[k].active) {
        idx = k
        this.cursor = (k + 1) % this.capacity
        this._count++
        break
      }
    }
    if (idx < 0) {
      idx = this.cursor
      this.cursor = (this.cursor + 1) % this.capacity
      this._evicted++
    }
    const s = this.slots[idx]
    const id = this.nextId++

    s.active = true
    s.id = id
    s.kind = kind
    s.kindNum = DECAL_KINDS[kind]
    s.x = pos[0]
    s.y = pos[1]
    s.z = pos[2]
    s.nx = n[0]; s.ny = n[1]; s.nz = n[2]
    s.tx = t[0]; s.ty = t[1]; s.tz = t[2]
    s.halfWidth = halfWidth
    s.halfHeight = halfHeight
    s.depth = depth
    s.r = col[0]; s.g = col[1]; s.b = col[2]
    s.opacity = opacity
    s.emissive = emissive
    s.coolRate = coolRate
    s.seed = Number.isFinite(input.seed) ? input.seed! : ((id * 2654435761) >>> 0) % 65535
    s.age = 0
    s.ttl = ttl
    s.washProgress = 0
    s.washRate = washRate
    s.washExposure = exposure
    s.faceMask = (Number.isFinite(input.faceMask) ? input.faceMask! : faceMaskForNormal(n)) & DECAL_FACE_MASK_ALL
    this._totalAdded++
    return id
  }

  addBlastScorch(pos: V3, normal: V3, radius: number, intensity = 0.95, emberGlow = 1.4): number {
    const r = Math.max(4, radius)
    return this.add({
      kind: 'scorch',
      position: pos,
      normal,
      halfWidth: r,
      halfHeight: r,
      depth: Math.max(4, r * 0.45),
      opacity: Math.max(0.1, Math.min(1, intensity)),
      emissive: Math.max(0, emberGlow),
      coolRate: 0.35,
      faceMask: DECAL_FACE_MASK_ALL,
    })
  }

  addLaserBurn(start: V3, end: V3, normal: V3, width = 2.6, heatGlow = 2.2): number {
    const dx = end[0] - start[0], dy = end[1] - start[1], dz = end[2] - start[2]
    const len = Math.max(2, Math.hypot(dx, dy, dz))
    return this.add({
      kind: 'laserBurn',
      position: [(start[0] + end[0]) * 0.5, (start[1] + end[1]) * 0.5, (start[2] + end[2]) * 0.5],
      normal,
      tangent: [dx / len, dy / len, dz / len],
      halfWidth: len * 0.5 + 1.5,
      halfHeight: Math.max(1.2, width * 0.5),
      depth: 4.5,
      opacity: 0.96,
      emissive: Math.max(0, heatGlow),
      coolRate: 0.55,
    })
  }

  addWallSkid(start: V3, end: V3, normal: V3, width = 3.2, strength = 0.82): number {
    return this.add(roadSkidToDecal(start, end, normal, width, strength))
  }

  /**
   * Lays tyre rubber between two contact points. Rubber laid again over a mark that is already there (the same line
   * on the next lap) darkens and renews that mark instead of taking a slot, so a racing line wears in lap after lap
   * without pushing the rest of the ring out. Returns the id of the mark laid or renewed.
   */
  addTireSkid(stamp: TireSkidStamp): number {
    const input = tireSkidToDecal(stamp)
    const strength = input.opacity ?? 0.7
    const t = input.tangent
    if (t) {
      const [px, py, pz] = input.position
      for (let i = 0; i < this.capacity; i++) {
        const s = this.slots[i]
        if (!s.active || s.kind !== 'tireSkid') continue
        const rx = px - s.x, ry = py - s.y, rz = pz - s.z
        const along = rx * s.tx + ry * s.ty + rz * s.tz
        if (Math.abs(along) > s.halfWidth * 0.5) continue
        const cx = rx - along * s.tx, cy = ry - along * s.ty, cz = rz - along * s.tz
        if (Math.hypot(cx, cy, cz) > s.halfHeight * 0.6) continue
        if (Math.abs(t[0] * s.tx + t[1] * s.ty + t[2] * s.tz) < 0.85) continue
        s.opacity = Math.min(0.95, 1 - (1 - s.opacity) * (1 - strength * 0.45))
        s.washProgress *= 1 - strength
        s.halfHeight = Math.max(s.halfHeight, input.halfHeight ?? s.halfHeight)
        s.age = 0
        return s.id
      }
    }
    return this.add(input)
  }

  addGraffiti(pos: V3, normal: V3, size: number, color: V3, seed?: number, upHint?: V3): number {
    const n = normalize3(normal, [0, 0, 1])
    // Tangent along horizontal right so graffiti reads upright when `upHint` is +Y.
    const up = upHint ?? [0, 1, 0]
    const rx = up[1] * n[2] - up[2] * n[1]
    const ry = up[2] * n[0] - up[0] * n[2]
    const rz = up[0] * n[1] - up[1] * n[0]
    const halfW = Math.max(4, size * 0.65)
    const halfH = Math.max(3, size * 0.42)
    return this.add({
      kind: 'graffiti',
      position: pos,
      normal: n,
      tangent: Math.hypot(rx, ry, rz) > 1e-3 ? [rx, ry, rz] : undefined,
      halfWidth: halfW,
      halfHeight: halfH,
      depth: 4.0,
      color,
      opacity: 0.95,
      seed,
    })
  }

  addPoster(pos: V3, normal: V3, width: number, height: number, color: V3, seed?: number, upHint?: V3): number {
    const n = normalize3(normal, [0, 0, 1])
    const up = upHint ?? [0, 1, 0]
    const rx = up[1] * n[2] - up[2] * n[1]
    const ry = up[2] * n[0] - up[0] * n[2]
    const rz = up[0] * n[1] - up[1] * n[0]
    return this.add({
      kind: 'poster',
      position: pos,
      normal: n,
      tangent: Math.hypot(rx, ry, rz) > 1e-3 ? [rx, ry, rz] : undefined,
      halfWidth: Math.max(2, width * 0.5),
      halfHeight: Math.max(2.5, height * 0.5),
      depth: 3.5,
      color,
      opacity: 0.96,
      seed,
    })
  }

  addConcreteSpall(pos: V3, normal: V3, radius = 1.8, freshEdge = 0.55, color?: V3): number {
    const r = Math.max(0.8, radius)
    return this.add({
      kind: 'concreteSpall',
      position: pos,
      normal,
      halfWidth: r,
      halfHeight: r,
      depth: Math.max(2.0, r * 0.9),
      color,
      opacity: 0.92,
      emissive: Math.max(0, freshEdge),
      coolRate: 0.45,
      washResist: 0.62,
      ttl: 120,
    })
  }

  addMetalSlag(pos: V3, normal: V3, radius = 1.6, slagGlow = 2.6, coolRate = 0.65): number {
    const r = Math.max(0.7, radius)
    return this.add({
      kind: 'metalSlag',
      position: pos,
      normal,
      halfWidth: r,
      halfHeight: r,
      depth: Math.max(1.8, r * 0.85),
      opacity: 0.94,
      emissive: Math.max(0, slagGlow),
      coolRate: Math.max(0.05, coolRate),
      washResist: 0.84,
      ttl: 120,
    })
  }

  addWoodSplinter(pos: V3, normal: V3, radius = 2.1, grainHint?: V3): number {
    const r = Math.max(0.8, radius)
    return this.add({
      kind: 'woodSplinter',
      position: pos,
      normal,
      tangent: grainHint,
      halfWidth: r * 1.45,
      halfHeight: r * 0.72,
      depth: Math.max(1.8, r * 0.85),
      opacity: 0.92,
      emissive: 0.12,
      coolRate: 1.5,
      washResist: 0.58,
      ttl: 110,
    })
  }

  /** Advances ages, exponential ember cooling, and frame-rate-independent rain wash-off. */
  step(dt: number, rainIntensity = 0): void {
    if (!(dt > 0) || this._count === 0) return
    const h = Math.min(dt, 0.1)
    const rain = Math.max(0, Math.min(2, rainIntensity))
    let alive = 0
    for (let i = 0; i < this.capacity; i++) {
      const s = this.slots[i]
      if (!s.active) continue
      s.age += h
      if (s.emissive > 0) {
        s.emissive *= Math.exp(-s.coolRate * h)
        if (s.emissive < 1e-3) s.emissive = 0
      }
      if (rain > 0 && s.washRate > 0) {
        s.washProgress = rainWashoffStep(s.washProgress, rain, h, s.washRate, s.washExposure)
        if (s.washProgress >= 0.985) {
          s.active = false
          this._washedOff++
          continue
        }
      }
      if (Number.isFinite(s.ttl) && s.age >= s.ttl) {
        s.active = false
        continue
      }
      alive++
    }
    this._count = alive
  }

  /**
   * Packs active decals into `stagingF32` relative to `referencePos` (f64 subtraction for SF precision).
   * Returns `{ count, byteLength }` to pass directly to `device.queue.writeBuffer`.
   */
  pack(referencePos: V3, rainWetness = 0, worldTime = 0): { count: number; byteLength: number } {
    const out = this.stagingF32
    const rx = referencePos[0], ry = referencePos[1], rz = referencePos[2]
    let packed = 0
    for (let i = 0; i < this.capacity; i++) {
      const s = this.slots[i]
      if (!s.active) continue
      let ageFade = 1
      if (Number.isFinite(s.ttl) && s.ttl > 0) {
        const rem = Math.max(0, 1 - s.age / s.ttl)
        ageFade = rem < 0.15 ? rem / 0.15 : 1
      }
      const effOpacity = s.opacity * ageFade * (1 - s.washProgress)
      if (effOpacity <= 0.002 && s.emissive <= 0.002) continue

      const o = 8 + packed * 20
      const boundR = Math.hypot(s.halfWidth, s.halfHeight, s.depth) + 1.0
      out[o + 0] = s.x - rx
      out[o + 1] = s.y - ry
      out[o + 2] = s.z - rz
      out[o + 3] = boundR
      out[o + 4] = s.nx
      out[o + 5] = s.ny
      out[o + 6] = s.nz
      out[o + 7] = s.depth
      out[o + 8] = s.tx
      out[o + 9] = s.ty
      out[o + 10] = s.tz
      out[o + 11] = s.halfWidth
      out[o + 12] = s.r
      out[o + 13] = s.g
      out[o + 14] = s.b
      out[o + 15] = effOpacity
      out[o + 16] = (s.kindNum & 15) | ((s.faceMask & 63) << 4)
      out[o + 17] = s.halfHeight
      out[o + 18] = s.seed
      out[o + 19] = s.emissive
      packed++
    }
    out[0] = packed
    out[1] = Math.max(0, Math.min(1, rainWetness))
    out[2] = worldTime
    out[3] = 0
    // Pack fractional world eye offset so decalVoxelEdgeMask locks 10 cm voxel boundaries to world space (#1566).
    out[4] = rx - Math.floor(rx)
    out[5] = ry - Math.floor(ry)
    out[6] = rz - Math.floor(rz)
    out[7] = packed > 0 ? 1 : 0
    return { count: packed, byteLength: DECAL_HEADER_BYTES + packed * DECAL_STRIDE_BYTES }
  }

  /** Returns snapshots of all currently active decals (for debugging, tests, or sync). */
  list(): WorldDecalState[] {
    const out: WorldDecalState[] = []
    for (let i = 0; i < this.capacity; i++) {
      const s = this.slots[i]
      if (!s.active) continue
      out.push({
        id: s.id,
        kind: s.kind,
        position: [s.x, s.y, s.z],
        normal: [s.nx, s.ny, s.nz],
        tangent: [s.tx, s.ty, s.tz],
        halfWidth: s.halfWidth,
        halfHeight: s.halfHeight,
        depth: s.depth,
        color: [s.r, s.g, s.b],
        opacity: s.opacity,
        emissive: s.emissive,
        washProgress: s.washProgress,
        age: s.age,
        ttl: s.ttl,
        faceMask: s.faceMask,
      })
    }
    return out
  }

  clear(): void {
    for (let i = 0; i < this.capacity; i++) this.slots[i].active = false
    this.cursor = 0
    this._count = 0
    this.stagingF32.fill(0, 0, 8)
  }
}

/** Creates a GPU-backed zero-rebuild deferred world decal system. */
export async function createDecalSystem(
  device: GPUDevice,
  capacity = MAX_WORLD_DECALS,
): Promise<DecalSystem> {
  const ring = new DecalRingBuffer(capacity)
  const decalBuffer = device.createBuffer({
    label: 'world-decals',
    size: DECALS_BUFFER_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  // Initialize header to zero decals so shaders reading `buffer` before first `sync()` see 0 items.
  device.queue.writeBuffer(decalBuffer, 0, ring.stagingBuffer, 0, DECAL_HEADER_BYTES)

  const passUniforms = device.createBuffer({
    label: 'world-decals-pass-u',
    size: 96,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const passBuf = new ArrayBuffer(96)
  const passF32 = new Float32Array(passBuf)
  const passI32 = new Int32Array(passBuf)

  const dummyVis1Tex = device.createTexture({
    label: 'world-decals-vis1-dummy',
    size: [1, 1],
    format: 'rgba32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture(
    { texture: dummyVis1Tex },
    new Float32Array([-1, -1, 0, 0]),
    { bytesPerRow: 16 },
    [1, 1],
  )
  const dummyVis1View = dummyVis1Tex.createView()

  const passModule = await shader(device, 'world-decals-pass', DECAL_PASS_WGSL)
  const passLayout = device.createBindGroupLayout({
    label: 'world-decals-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint', viewDimension: '2d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
    ],
  })
  const passPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [passLayout] })
  const pipelines = new Map<GPUTextureFormat, GPURenderPipeline>()
  const decalDesc = (format: GPUTextureFormat): GPURenderPipelineDescriptor => ({
    label: `world-decals-${format}`,
    layout: passPipelineLayout,
    vertex: { module: passModule, entryPoint: 'vs' },
    primitive: { topology: 'triangle-strip', cullMode: 'front' },
    fragment: {
      module: passModule,
      entryPoint: 'fs',
      targets: [{
        format,
        blend: {
          // Premultiplied linear HDR blend: dst = src.rgb + dst * (1 - src.a).
          color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
        },
      }],
    },
  })
  const compiling = new Set<GPUTextureFormat>()
  const warmFormat = (format: GPUTextureFormat): Promise<void> => {
    if (compiling.has(format)) return Promise.resolve()
    compiling.add(format)
    return createRenderPipelineAsync(device, decalDesc(format), { warmPhase: 'first5m' }).then((p) => { pipelines.set(format, p) }, (e: unknown) => {
      console.warn(`decals: no pipeline for ${format}:`, e)
    })
  }
  // The scene's formats are compiled before the system is handed over, so no mark is ever stamped into a frame that
  // would have to compile them.
  if (typeof device.createRenderPipelineAsync === 'function') {
    await Promise.all([
      device.features?.has('rg11b10ufloat-renderable') ? warmFormat('rg11b10ufloat') : null,
      warmFormat('rgba16float'),
    ])
  }
  /** The pipeline for `format`, or null while it is still being compiled: the marks wait for it, the frame does not. */
  const getPipeline = (format: GPUTextureFormat): GPURenderPipeline | null => {
    const pipe = pipelines.get(format)
    if (pipe) return pipe
    if (typeof device.createRenderPipelineAsync !== 'function') {
      const made = createRenderPipeline(device, decalDesc(format), { warmPhase: 'first5m', allowSync: true })
      pipelines.set(format, made)
      return made
    }
    void warmFormat(format)
    return null
  }

  let cachedVis0: GPUTextureView | null = null
  let cachedVis1: GPUTextureView | null = null
  let cachedBind: GPUBindGroup | null = null
  let destroyed = false

  const self: DecalSystem = {
    buffer: decalBuffer,
    ring,
    get count() { return ring.count },

    add(input) { return ring.add(input) },
    addBlastScorch(pos, normal, radius, intensity, emberGlow) {
      return ring.addBlastScorch(pos, normal, radius, intensity, emberGlow)
    },
    addLaserBurn(start, end, normal, width, heatGlow) {
      return ring.addLaserBurn(start, end, normal, width, heatGlow)
    },
    addWallSkid(start, end, normal, width, strength) {
      return ring.addWallSkid(start, end, normal, width, strength)
    },
    addGraffiti(pos, normal, size, color, seed, upHint) {
      return ring.addGraffiti(pos, normal, size, color, seed, upHint)
    },
    addPoster(pos, normal, width, height, color, seed, upHint) {
      return ring.addPoster(pos, normal, width, height, color, seed, upHint)
    },
    addConcreteSpall(pos, normal, radius, freshEdge, color) {
      return ring.addConcreteSpall(pos, normal, radius, freshEdge, color)
    },
    addMetalSlag(pos, normal, radius, slagGlow, coolRate) {
      return ring.addMetalSlag(pos, normal, radius, slagGlow, coolRate)
    },
    addWoodSplinter(pos, normal, radius, grainHint) {
      return ring.addWoodSplinter(pos, normal, radius, grainHint)
    },

    step(dt, rainIntensity = 0) {
      ring.step(dt, rainIntensity)
    },

    sync(referencePos, rainWetness = 0, worldTime = 0) {
      if (destroyed) throw new Error('decals: cannot sync after destroy()')
      const { count, byteLength } = ring.pack(referencePos, rainWetness, worldTime)
      device.queue.writeBuffer(decalBuffer, 0, ring.stagingBuffer, 0, byteLength)
      return count
    },

    apply(encoder, params) {
      if (destroyed) throw new Error('decals: cannot apply after destroy()')
      const pipe = getPipeline(params.format)
      if (!pipe) return
      const count = self.sync(params.view.eye, params.rainWetness ?? 0, params.worldTime ?? 0)
      if (count === 0) return

      const { view } = params
      const aspect = Math.max(params.aspect, 1e-3)
      const vw = params.viewportSize ? Math.max(1, params.viewportSize[0]) : 0
      const vh = params.viewportSize ? Math.max(1, params.viewportSize[1]) : 0
      const jx = params.jitterPx ? params.jitterPx[0] : 0
      const jy = params.jitterPx ? params.jitterPx[1] : 0
      const exCell = Math.floor(view.eye[0])
      const eyCell = Math.floor(view.eye[1])
      const ezCell = Math.floor(view.eye[2])
      const pixelSpread = (2 * view.tanHalf) / Math.max(vh > 0 ? vh : 720, 1)

      passF32[0] = view.forward[0]; passF32[1] = view.forward[1]; passF32[2] = view.forward[2]; passF32[3] = view.tanHalf
      passF32[4] = view.right[0]; passF32[5] = view.right[1]; passF32[6] = view.right[2]; passF32[7] = aspect
      passF32[8] = view.up[0]; passF32[9] = view.up[1]; passF32[10] = view.up[2]; passF32[11] = Math.max(0, Math.min(1, params.strength ?? 1))
      passF32[12] = vw; passF32[13] = vh; passF32[14] = jx; passF32[15] = jy
      passF32[16] = view.eye[0] - exCell
      passF32[17] = view.eye[1] - eyCell
      passF32[18] = view.eye[2] - ezCell
      passF32[19] = params.vis1 ? 1 : 0
      passI32[20] = exCell
      passI32[21] = eyCell
      passI32[22] = ezCell
      passF32[23] = pixelSpread
      device.queue.writeBuffer(passUniforms, 0, passBuf)

      const vis1View = params.vis1 ?? dummyVis1View
      if (cachedVis0 !== params.vis0 || cachedVis1 !== vis1View || !cachedBind) {
        cachedVis0 = params.vis0
        cachedVis1 = vis1View
        cachedBind = device.createBindGroup({
          label: 'world-decals-bg',
          layout: passLayout,
          entries: [
            { binding: 0, resource: { buffer: passUniforms } },
            { binding: 1, resource: { buffer: decalBuffer } },
            { binding: 2, resource: params.vis0 },
            { binding: 3, resource: vis1View },
          ],
        })
      }

      const pass = encoder.beginRenderPass({
        label: 'world-decals-apply',
        colorAttachments: [{ view: params.target, loadOp: 'load', storeOp: 'store' }],
        ...(params.timestampWrites ? { timestampWrites: params.timestampWrites } : {}),
      })
      if (params.viewportSize) {
        pass.setViewport?.(0, 0, vw, vh, 0, 1)
        pass.setScissorRect?.(0, 0, vw, vh)
      }
      pass.setPipeline(pipe)
      pass.setBindGroup(0, cachedBind)
      pass.draw(14, count)
      pass.end()
    },

    clear() {
      ring.clear()
      if (!destroyed) {
        device.queue.writeBuffer(decalBuffer, 0, ring.stagingBuffer, 0, DECAL_HEADER_BYTES)
      }
    },

    stats() {
      return {
        active: ring.count,
        capacity: ring.capacity,
        totalAdded: ring.totalAdded,
        evicted: ring.evicted,
        washedOff: ring.washedOff,
        vramBytes: DECALS_BUFFER_BYTES + 96,
      }
    },

    destroy() {
      if (destroyed) return
      destroyed = true
      decalBuffer.destroy()
      passUniforms.destroy()
      dummyVis1Tex.destroy()
      pipelines.clear()
      cachedBind = null
      cachedVis0 = null
      cachedVis1 = null
    },
  }

  return self
}
