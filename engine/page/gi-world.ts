// Live 64-tree GPU Voxelizer for Voxelwright's 3-cascade toroidal clipmap GI (#165, #601).
//
// Samples the active 64-tree (`Globals`, `pool`, `top`, `looks`, `sunMap`) directly on the GPU
// into three persistent 64x32x64 3D texture pairs (`albedoOpacity: rgba8unorm`, `emissiveSun: rgba16float`)
// aligned 1:1 with `gi.ts`'s 3 cascades (`[8, 32, 128]` cells),
// while injecting dynamic city-scale emissive radiance (storefront neon, skyscraper YouTube/video
// quadrant area lights, vehicle headlight beams, explosions/blasts, and active world flames).
// Zero per-frame allocations; supports incremental Z-slice amortization in steady state and full-volume
// refresh on camera anchor shifts or world edits/blasts.
import { shader } from '../probe/gpu.ts'
import { GI_CASCADE_COUNT, GI_DEFAULT_CASCADE_SIZE, GI_DEFAULT_VOXEL_CELLS, type Vec3, type VoxelGridSource } from './gi.ts'
import { glassClassWgsl, treeCommonWgsl } from './march-trace.ts'
import { UPPER_WINDOW_CI_MIN } from './upper-window.ts'
import { SHOP_WINDOWS } from './storefront-layout.ts'
import type { World } from './world.ts'
import { giStride } from './light-budget.ts'
import { GI_ALBEDO_LIFT_WGSL } from './gi/sample.ts'
import {
  projectSkylineQuadrantLights,
  type SkylineAreaLight,
  type SkylineQuadrantRadiance,
  type SkylineScreenPlacement,
} from './youtube-skyline.ts'
import { createComputePipelineAsync } from './pipeline-registry.ts'

const MAX_FLAMES = 32
/** Maximum dynamic city-scale emissive GI emitters (neon, skyline video quadrants, headlights, blasts). */
export const MAX_GI_EMITTERS = 128
/** Dynamic GI emitter categories. */
export const GI_EMITTER_NEON = 0
export const GI_EMITTER_VIDEO = 1
export const GI_EMITTER_HEADLIGHT = 2
export const GI_EMITTER_BLAST = 3
export type GiEmitterKind =
  | typeof GI_EMITTER_NEON
  | typeof GI_EMITTER_VIDEO
  | typeof GI_EMITTER_HEADLIGHT
  | typeof GI_EMITTER_BLAST

const GI_EMITTER_FLOATS = 16 // 4 x vec4f = 64 bytes
const GI_EMITTER_BYTES = GI_EMITTER_FLOATS * 4
// 6 header vec4s + 32 flame vec4s = 38 * 16 = 608 bytes.
const VOX_PARAMS_BYTES = (6 + MAX_FLAMES) * 16

export interface GiEmissiveInput {
  /** World position in Voxelwright cells (anchor subtracted in f64 during `voxelize()`). */
  readonly pos: Vec3
  /** Linear HDR radiance RGB. */
  readonly color: Vec3
  /** Influence radius in world cells. */
  readonly radius: number
  readonly kind: GiEmitterKind
  /** Optional unit forward/outward direction for video facade washes, headlights, or directional neon. */
  readonly dir?: Vec3
  /** Outer cone cosine (`<= -1.5` for omnidirectional emitters). */
  readonly cosOuter?: number
  /** Inner cone cosine. */
  readonly cosInner?: number
  /** Solid-surface bounce multiplier (default `1.0`). */
  readonly bounceBoost?: number
  /** Volumetric air-voxel deposit opacity `[0..1]` near emitter core (default varies by kind). */
  readonly airDeposit?: number
}

export interface WorldVoxelizerDeps {
  readonly GLOBALS: string
  readonly sunlitText: (marks: boolean) => string
  readonly LIT_LETTERS: number
  readonly EDITS: number
}

export interface WorldVoxelizerInput {
  /** Camera position in world cells (used with the exact same `snapAnchor` rule as `gi.ts`). */
  readonly cameraPosCells: Vec3
  /** Current frame march anchor in world cells (multiple of SIDE). */
  readonly anchor: readonly [number, number, number]
  /** Night / lamp darkness factor in `[0, 1]`. */
  readonly dark: number
  /** Daylight factor in `[0, 1]`. */
  readonly day: number
  /** Optional flat `[x, y, z, ...]` active fire positions in world cells. */
  readonly flames?: Float32Array
  /** Optional declarative list of dynamic neon/video/headlight/blast GI emitters for this frame. */
  readonly emitters?: readonly GiEmissiveInput[]
  /** Optional live skyscraper YouTube/video quadrant radiance feed projected into GI cascades. */
  readonly skylineRadiance?: {
    readonly radiance: SkylineQuadrantRadiance
    readonly placement: SkylineScreenPlacement
    readonly gain?: number
  }
  /** Incremental Z-slice amortization stride (`1` = full refresh, `2`/`4` = steady-state amortized). */
  readonly amortizeStride?: number
  /** Force full refresh of all slices (e.g. after a blast, edit, or hour jump). */
  readonly forceFull?: boolean
  /** Optional GPU timestamp write on Cascade 0's beginning (paired with GI inject end). */
  readonly beginTimestamp?: GPUComputePassTimestampWrites
}

export interface WorldVoxelizer {
  /** Dispatches 3 compute passes (`64x32x64` each) and returns the 3 aligned `VoxelGridSource` records. */
  voxelize(encoder: GPUCommandEncoder, input: WorldVoxelizerInput): readonly [VoxelGridSource, VoxelGridSource, VoxelGridSource]
  /** Clears staged zero-GC dynamic GI emitters for the current frame. */
  clearEmitters(): void
  /** Stages a storefront neon or glowing sign emitter (world cells, linear HDR RGB). Returns slot index or -1. */
  addNeon(
    px: number, py: number, pz: number,
    r: number, g: number, b: number,
    radius: number,
    nx?: number, ny?: number, nz?: number,
    bounceBoost?: number,
  ): number
  /** Stages a directional vehicle headlight / searchlight cone emitter for bounced GI illumination. */
  addHeadlight(
    px: number, py: number, pz: number,
    dx: number, dy: number, dz: number,
    r: number, g: number, b: number,
    radius: number,
    cosOuter?: number,
    cosInner?: number,
  ): number
  /** Stages a high-energy explosion / blast flash emitter into GI cascades (forces fresh Cascade 0). */
  addBlast(
    px: number, py: number, pz: number,
    r: number, g: number, b: number,
    radius: number,
    intensity?: number,
  ): number
  /** Projects 2x2 skyscraper video quadrant radiance into 4 directional facade GI emitters (zero-GC). */
  addSkylineQuadrants(
    radiance: SkylineQuadrantRadiance,
    placement: SkylineScreenPlacement,
    gain?: number,
  ): number
  /** Number of dynamic GI emitters staged for the current frame. */
  readonly emitterCount: number
  /** Diagnostic counters for toroidal 3D slab shifts vs full re-voxelizations (#1617). */
  readonly stats: { readonly slabShifts: number; readonly fullVoxelizes: number }
  /** Rebinds `@group(0)` after `world.trade()` swaps `poolBuffer` / `topBuffer`. */
  rebind(): void
  /** Forces full re-voxelization on the next frame (e.g. on reset/realm swap). */
  reset(): void
  /** Destroys owned GPU textures and buffers. */
  destroy(): void
}

/** Pure 3D toroidal slab-shift plan for a GI voxelizer cascade (#1617). */
export interface GiSlabShiftPlan {
  readonly mode: 'full' | 'steady' | 'slab'
  readonly srcOrigin: readonly [number, number, number]
  readonly dstOrigin: readonly [number, number, number]
  readonly copySize: readonly [number, number, number]
  readonly newSlabVoxels: number
  readonly totalVoxels: number
}

/**
 * Computes the hardware 3D overlap copy and newly entered voxel slab count when a GI cascade's snapped
 * origin moves from `prevOrigin` to `curOrigin` (#1617). Smooth translation shifts the overlap interior
 * via `copyTextureToTexture` and voxelizes only the newly entered boundary slab(s), eliminating full-volume
 * re-voxelization spikes on every 3.2 m Cascade 0 shift.
 */
export function planGiSlabShift(
  prevOrigin: readonly [number, number, number],
  curOrigin: readonly [number, number, number],
  dims: readonly [number, number, number],
  prevValid: boolean,
  forceFull: boolean,
): GiSlabShiftPlan {
  const [dimX, dimY, dimZ] = dims
  const totalVoxels = dimX * dimY * dimZ
  if (!prevValid || forceFull) {
    return { mode: 'full', srcOrigin: [0, 0, 0], dstOrigin: [0, 0, 0], copySize: [0, 0, 0], newSlabVoxels: totalVoxels, totalVoxels }
  }
  const dx = curOrigin[0] - prevOrigin[0]
  const dy = curOrigin[1] - prevOrigin[1]
  const dz = curOrigin[2] - prevOrigin[2]
  if (dx === 0 && dy === 0 && dz === 0) {
    return { mode: 'steady', srcOrigin: [0, 0, 0], dstOrigin: [0, 0, 0], copySize: [dimX, dimY, dimZ], newSlabVoxels: 0, totalVoxels }
  }
  const ax = Math.abs(dx), ay = Math.abs(dy), az = Math.abs(dz)
  if (ax >= dimX || ay >= dimY || az >= dimZ) {
    return { mode: 'full', srcOrigin: [0, 0, 0], dstOrigin: [0, 0, 0], copySize: [0, 0, 0], newSlabVoxels: totalVoxels, totalVoxels }
  }
  const cx = dimX - ax, cy = dimY - ay, cz = dimZ - az
  return {
    mode: 'slab',
    srcOrigin: [dx > 0 ? dx : 0, dy > 0 ? dy : 0, dz > 0 ? dz : 0],
    dstOrigin: [dx < 0 ? -dx : 0, dy < 0 ? -dy : 0, dz < 0 ? -dz : 0],
    copySize: [cx, cy, cz],
    newSlabVoxels: totalVoxels - cx * cy * cz,
    totalVoxels,
  }
}

/** Result of voxelizing one Cascade 0 `4x4x4` L=1 leaf (`0.8 m` voxel) on CPU, mirroring `cs_voxelize_world`. */
export interface Cascade0LeafSample {
  readonly opacity: number
  readonly emissive: readonly [number, number, number]
  readonly solidN: number
  readonly glassN: number
}

function voxHash3iCpu(x: number, y: number, z: number, seed: number): number {
  let h = (Math.imul(x >>> 0, 73856093) ^ Math.imul(y >>> 0, 19349663) ^ Math.imul(z >>> 0, 83492791) ^ Math.imul(seed >>> 0, 2654435761)) >>> 0
  h = Math.imul((h ^ (h >>> 15)) >>> 0, 0x2c1b3c6d) >>> 0
  h = Math.imul((h ^ (h >>> 12)) >>> 0, 0x297a2d39) >>> 0
  return (((h ^ (h >>> 15)) >>> 8) >>> 0) / 16777216
}

function voxWindowGlowCpu(ci: number, fx: number, fy: number, fz: number): readonly [number, readonly [number, number, number]] {
  const wci = ci >= UPPER_WINDOW_CI_MIN && ci < 248 ? ci + 6 : ci
  if (wci >= 248) {
    if (wci === 248) return [0.0, [0.0, 0.0, 0.0]]
    if (wci === 249) return [0.45, [1.0, 0.64, 0.30]]
    if (wci === 250) return [0.68, [1.0, 0.68, 0.36]]
    if (wci === 251) return [0.90, [1.0, 0.74, 0.42]]
    if (wci === 252) return [0.78, [1.0, 0.82, 0.56]]
    if (wci === 253) return [0.72, [0.64, 0.80, 1.0]]
    if (wci === 254) return [0.84, [1.0, 0.76, 0.46]]
    return [1.00, [1.0, 0.84, 0.58]]
  }
  const w = voxHash3iCpu(fx >> 4, Math.trunc(fy / 30), fz >> 4, 23)
  const t = Math.max(0, Math.min(1, (w - 0.7) / 0.02))
  const lit = t * t * (3 - 2 * t) * (0.35 + 0.65 * (w * 17 - Math.floor(w * 17)))
  const win = Math.max(lit, ci === 146 ? 0.8 : 0.0)
  const frac = win * 91 - Math.floor(win * 91)
  return [win, frac >= 0.93 ? [0.62, 0.78, 1.0] : [1.0, 0.66, 0.34]]
}

/**
 * Pure CPU mirror of `cs_voxelize_world`'s Cascade 0 `4x4x4` L=1 leaf sampling rule (#2648).
 * `leaf` holds 64 packed voxel kinds indexed by `ix + 4 * iz + 16 * iy`. Solid occupancy uses the
 * `2x2x2` odd sub-grid (`solidN >= 3`), while lit window emission scans all four 20 cm depth slices
 * along X and Z (`4x2x4 = 32` samples) and adds area-weighted radiance regardless of `solidN`.
 */
export function voxelizeCascade0Leaf(
  leaf: ArrayLike<number>,
  opts: {
    readonly dark: number
    readonly voxel?: readonly [number, number, number]
    readonly stock?: boolean
  },
): Cascade0LeafSample {
  const dark = opts.dark
  const [wx, wy, wz] = opts.voxel ?? [0, 0, 0]
  const stock = opts.stock ?? SHOP_WINDOWS
  let solidN = 0
  let emR = 0, emG = 0, emB = 0
  let glassN = 0
  let gR = 0, gG = 0, gB = 0

  for (let sy = 0; sy < 2; sy++) {
    const iy = sy * 2 + 1
    for (let iz = 0; iz < 4; iz++) {
      for (let ix = 0; ix < 4; ix++) {
        const isOdd = (ix & 1) !== 0 && (iz & 1) !== 0
        if (dark <= 0.08 && !isOdd) continue
        const sk = leaf[ix + 4 * iz + 16 * iy] >>> 0
        const st = sk & 15
        if (st === 0) continue
        const sci = (sk >>> 8) & 255
        if (st === 11) {
          const isGlassStock = stock && (sk & 128) !== 0 && sci >= 16 && sci < 248
          if (dark > 0.08 && !isGlassStock) {
            const [power, tint] = voxWindowGlowCpu(sci, wx * 8 + ix * 2, wy * 8 + iy * 2, wz * 8 + iz * 2)
            if (power > 0.05) {
              const scale = power * dark * 1.35
              glassN += 1
              gR += tint[0] * scale
              gG += tint[1] * scale
              gB += tint[2] * scale
            }
          }
        } else if (isOdd) {
          solidN += 1
          if (st === 15 && sci === 46 && dark > 0.02) {
            const gain = 4.2 * dark
            emR += 1.0 * gain
            emG += 0.85 * gain
            emB += 0.60 * gain
          }
        }
      }
    }
  }

  const gDenom = Math.max(glassN, 8)
  const glassR = glassN > 0 ? gR / gDenom : 0
  const glassG = glassN > 0 ? gG / gDenom : 0
  const glassB = glassN > 0 ? gB / gDenom : 0
  if (solidN >= 3) {
    return {
      opacity: 1.0,
      emissive: [emR / solidN + glassR, emG / solidN + glassG, emB / solidN + glassB],
      solidN,
      glassN,
    }
  }
  if (glassN > 0) {
    return {
      opacity: 0.9,
      emissive: [glassR, glassG, glassB],
      solidN,
      glassN,
    }
  }
  return { opacity: 0.0, emissive: [0, 0, 0], solidN, glassN }
}

/** Matches `gi.ts`'s `snapAnchor()` identically so source voxel `(0,0,0)` aligns 1:1 with `gi.ts` `curOrigin`. */
function snapAnchor(camCoord: number, voxelCells: number, dim: number): number {
  const half = dim * 0.5
  const raw = camCoord / voxelCells - half
  return Math.floor(raw / 4) * 4
}

function buildVoxelizerWgsl(world: World, deps: WorldVoxelizerDeps): string {
  return /* wgsl */ `
${deps.GLOBALS}
${GI_ALBEDO_LIFT_WGSL}struct Material { colour: vec3f, wander: f32, rough: f32, mirror: f32, glow: f32, metallic: f32 }
struct Looks { palette: array<vec4f, 256>, material: array<Material, 16>, far: vec4f, cover: array<vec4u, 32>, wedge: vec4f, bear: vec4f, keep0: vec4f, keep1: vec4f, letters: array<vec4f, ${2 + 2 * deps.LIT_LETTERS}>, edits: array<vec4f, ${2 * deps.EDITS}> }

struct GiEmitter {
  // xyz: anchor-relative world position (cells), w: influence radius (cells)
  posRadius: vec4f,
  // rgb: linear HDR radiance, w: cosOuter (< -1.5 for omnidirectional)
  colorOuter: vec4f,
  // xyz: unit forward/facade normal direction, w: cosInner
  dirInner: vec4f,
  // x: emitterKind (0=neon, 1=video, 2=headlight, 3=blast), y: bounceBoost, z: airDeposit, w: falloffPow
  params: vec4f,
}

struct VoxParams {
  // xyz: snapped world-voxel origin for this cascade, w: casVoxel (cells, power of 2: 8, 32, 128)
  originVox: vec4i,
  // xyz: cascade dim (64, 32, 64), w: preferred tree level
  dimsLevel: vec4u,
  // xyz: march anchor in world cells (i32), w: flameCount (0..32)
  anchorFlames: vec4i,
  // x: dark (0..1), y: day (0..1), z: amortizeStride, w: frameIndex
  misc: vec4f,
  // xyz: previous snapped originVox, w: flags (bit0=prevValid, bit1=forceFull)
  prevOriginFlags: vec4i,
  // x: dynamic emitterCount (0..128), y: emitterFlags (bit0=video, bit1=blast), z: last detailed tree level, w: pad
  emitterInfo: vec4u,
  // xyz: anchor-relative flame position (cells), w: influence radius (cells)
  flames: array<vec4f, ${MAX_FLAMES}>,
}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;
@group(0) @binding(3) var<uniform> looks: Looks;
@group(0) @binding(4) var sunMap: texture_2d_array<f32>;

@group(1) @binding(0) var<uniform> vp: VoxParams;
@group(1) @binding(1) var outAlbedoOpacity: texture_storage_3d<rgba8unorm, write>;
@group(1) @binding(2) var outEmissiveSun: texture_storage_3d<rgba16float, write>;
@group(1) @binding(3) var<storage, read> giEmitters: array<GiEmitter>;

${treeCommonWgsl(world)}
${glassClassWgsl(SHOP_WINDOWS)}
${deps.sunlitText(false)}

fn voxHash3i(c: vec3i, seed: u32) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u) ^ (seed * 2654435761u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}

struct VoxWindowGlow { power: f32, tint: vec3f }
fn voxLitWindow(fine: vec3i) -> f32 {
  let w = voxHash3i(vec3i(fine.x >> 4u, fine.y / 30, fine.z >> 4u), 23u);
  return smoothstep(0.7, 0.72, w) * (0.35 + 0.65 * fract(w * 17.0));
}
fn voxWindowGlow(ci: u32, fine: vec3i) -> VoxWindowGlow {
  let wci = select(ci, ci + 6u, ci >= ${UPPER_WINDOW_CI_MIN}u && ci < 248u);
  if (wci >= 248u) {
    if (wci == 248u) { return VoxWindowGlow(0.0, vec3f(0.0)); }
    if (wci == 249u) { return VoxWindowGlow(0.45, vec3f(1.0, 0.64, 0.30)); }
    if (wci == 250u) { return VoxWindowGlow(0.68, vec3f(1.0, 0.68, 0.36)); }
    if (wci == 251u) { return VoxWindowGlow(0.90, vec3f(1.0, 0.74, 0.42)); }
    if (wci == 252u) { return VoxWindowGlow(0.78, vec3f(1.0, 0.82, 0.56)); }
    if (wci == 253u) { return VoxWindowGlow(0.72, vec3f(0.64, 0.80, 1.0)); }
    if (wci == 254u) { return VoxWindowGlow(0.84, vec3f(1.0, 0.76, 0.46)); }
    return VoxWindowGlow(1.00, vec3f(1.0, 0.84, 0.58));
  }
  let win = max(voxLitWindow(fine), select(0.0, 0.8, ci == 146u));
  let warm = mix(vec3f(1.0, 0.66, 0.34), vec3f(0.62, 0.78, 1.0), step(0.93, fract(win * 91.0)));
  return VoxWindowGlow(win, warm);
}

fn isAirKind(k: u32) -> bool {
  let st = k & 15u;
  return st == 0u || st == 11u;
}

fn sampleWorldKind(wVox: vec3i, casVoxel: i32, startL: u32) -> vec2u {
  let maxL = vp.emitterInfo.z;
  let fineCenter = wVox * casVoxel + vec3i(casVoxel >> 1);
  var L = min(startL, maxL);
  for (var tries = 0u; tries < 6u; tries++) {
    let lv = g.level[L];
    let cWorld = fineCenter >> vec3u(L);
    let cLoc = cWorld - lv.cells;
    if (all(cLoc >= vec3i(0)) && all(cLoc < vec3i(lv.boxSize))) {
      return vec2u(kindAt(cLoc, L), L);
    }
    if (L >= maxL) { break; }
    L += 1u;
  }
  return vec2u(0u, L);
}

// Ground that fills only the lower half of a Cascade 0 voxel is no block of 80 cm (#2580): the surface of a lot that comes
// up over a voxel's floor would stand as a wall beside the ground a few centimetres lower, and shade it in squares. Solid
// under it, nothing solid in its upper half: the light goes to the solid voxel under it. (A floor between two rooms has air
// under it, and stays: it keeps the rooms sealed.) lo, hi: how many of the odd corners are solid, lower and upper half.
fn groundSkin(cBase1: vec3i, lo: u32, hi: u32) -> bool {
  if (hi != 0u || lo < 3u || cBase1.y < 1) { return false; }
  var under = 0u;
  for (var sz = 0; sz < 2; sz++) {
    for (var sx = 0; sx < 2; sx++) {
      if (!isAirKind(kindAt(cBase1 + vec3i(sx * 2 + 1, -1, sz * 2 + 1), 1u))) { under += 1u; }
    }
  }
  return under >= 3u;
}

// Matches Cascade 0's 2x2x2 L=1 opacity rule (solidN >= 3 -> solid, but for groundSkin) so sun tests only run on
// exposed air-facing voxel boundaries and never poke across thin walls into dark sealed interiors.
fn isCascade0Air(wVox: vec3i) -> bool {
  if (isAirKind(sampleWorldKind(wVox, 8, 3u).x)) {
    return true;
  }
  if (vp.emitterInfo.z >= 1u) {
    let lv1 = g.level[1u];
    let cBase1 = (wVox * 4) - lv1.cells;
    if (all(cBase1 >= vec3i(0)) && all(cBase1 + vec3i(3) < vec3i(lv1.boxSize))) {
      var solid = vec2u(0u);
      for (var sy = 0; sy < 2; sy++) {
        for (var sz = 0; sz < 2; sz++) {
          for (var sx = 0; sx < 2; sx++) {
            let sk = kindAt(cBase1 + vec3i(sx * 2 + 1, sy * 2 + 1, sz * 2 + 1), 1u);
            if (!isAirKind(sk)) { solid[sy] += 1u; }
          }
        }
      }
      return solid.x + solid.y < 3u || groundSkin(cBase1, solid.x, solid.y);
    }
  }
  return false;
}

// Single-exit lookup of the 4x4x4 L=1 leaf covering Cascade 0 voxel w (cBase = w*4 - lv1.cells,
// aligned to 4 because lv1.cells is sector-aligned to 64). Walking the 64-tree once per Cascade 0
// voxel keeps full 4-slice facade depth scanning within budget (#2648).
struct Leaf1 {
  // 0u = empty air, 1u = uniform kind, 2u = mixed 4x4x4 leaf
  mode: u32,
  uniformKind: u32,
  leaf: u32,
  lo: u32,
  hi: u32,
}
fn resolveLeaf1(cBase: vec3i) -> Leaf1 {
  var res = Leaf1(0u, 0u, 0u, 0u, 0u);
  let entry = sectorOf(cBase, 1u);
  if (entry != 0u) {
    if ((entry & UNIFORM) != 0u) {
      let k = entry & 0xffffu;
      res.mode = select(0u, 1u, k != 0u);
      res.uniformKind = k;
    } else {
      let rootLo = pool[entry];
      let rootHi = pool[entry + 1u];
      let cm = vec3u(cBase >> vec3u(4u)) & vec3u(3u);
      let rbit = cm.x + 4u * cm.z + 16u * cm.y;
      if (has(rootLo, rootHi, rbit)) {
        let mid = entry + (pool[entry + 2u] & 0xfffffu) + 4u * before(rootLo, rootHi, rbit);
        let mInfo = pool[mid + 3u];
        if ((mInfo & UNIFORM) != 0u) {
          let k = mInfo & 0xffffu;
          res.mode = select(0u, 1u, k != 0u);
          res.uniformKind = k;
        } else {
          let cl = vec3u(cBase >> vec3u(2u)) & vec3u(3u);
          let midLo = pool[mid];
          let midHi = pool[mid + 1u];
          let mbit = cl.x + 4u * cl.z + 16u * cl.y;
          if (has(midLo, midHi, mbit)) {
            let leaf = leafNode(entry + (pool[mid + 2u] & 0xfffffu), before(midLo, midHi, mbit));
            let lInfo = pool[leaf + 3u];
            if ((lInfo & UNIFORM) != 0u) {
              let k = lInfo & 0xffffu;
              res.mode = select(0u, 1u, k != 0u);
              res.uniformKind = k;
            } else {
              let lo = pool[leaf];
              let hi = pool[leaf + 1u];
              if ((lo | hi) != 0u) {
                res.mode = 2u;
                res.leaf = leaf;
                res.lo = lo;
                res.hi = hi;
              }
            }
          }
        }
      }
    }
  }
  return res;
}

// Amortization picks complete Z slices. Keep each workgroup on one slice.
@compute @workgroup_size(8, 8, 1)
fn cs_voxelize_world(@builtin(global_invocation_id) gid: vec3u) {
  let dimU = vp.dimsLevel.xyz;
  if (any(gid >= dimU)) { return; }

  let curOrigin = vp.originVox.xyz;
  let prevOrigin = vp.prevOriginFlags.xyz;
  let flags = u32(vp.prevOriginFlags.w);
  let prevValid = (flags & 1u) != 0u;
  let forceFull = (flags & 2u) != 0u;
  let stride = max(u32(vp.misc.z), 1u);
  let frameIdx = u32(vp.misc.w);

  // On smooth translation, the surviving overlap interior was preserved in-place by the 3D slab copy:
  // voxelize only the newly entered boundary slab(s) plus the steady-state amortized Z-slices (#1617).
  let dimI = vec3i(dimU);
  let w = curOrigin + vec3i(gid);
  let isNewSlab = !prevValid || any(w < prevOrigin) || any(w >= prevOrigin + dimI);
  let originShifted = prevValid && !all(curOrigin == prevOrigin);
  if (!forceFull && !isNewSlab) {
    if (stride > 1u) {
      let sliceIdx = u32(bitcast<u32>(w.z) + frameIdx) % stride;
      if (sliceIdx != 0u) { return; }
    } else if (originShifted) {
      return;
    }
  }

  let casVoxel = vp.originVox.w;
  let casVoxelF = f32(casVoxel);
  let targetL = vp.dimsLevel.w;
  let anchorI = vp.anchorFlames.xyz;
  let flameCount = u32(max(vp.anchorFlames.w, 0));
  let dark = vp.misc.x;
  let day = vp.misc.y;

  let kind_used = sampleWorldKind(w, casVoxel, targetL);
  var kind = kind_used.x;
  var usedL = kind_used.y;

  // Anchor-relative voxel min corner & center in cells (integer subtraction first preserves full float32 precision at SF coords).
  let pMin = vec3f(w * casVoxel - anchorI);
  let pRel = pMin + vec3f(casVoxelF * 0.5);

  var albedo = vec3f(0.0);
  var opacity = 0.0;
  var emissive = vec3f(0.0);
  var sunHint = -1.0;

  // For Cascade 0 (80 cm = 8 fine cells), resolve the 4x4x4 L=1 (20 cm) leaf once.
  // Solid occupancy keeps the 2x2x2 odd-corner rule (solidN >= 3) so thin 10 cm trim / bay-window lips
  // do not dilate into full 80 cm solid blocks while real walls stay 100% opaque. At dusk/night
  // (dark > 0.08), scan all four 20 cm depth slices along X and Z (4x2x4 = 32 cells) via the leaf's
  // bitmask and inject area-weighted lit-glass radiance regardless of opaque solid sample count (#2648).
  var handledSub = false;
  var hasLoX = false;
  var hasHiX = false;
  var hasLoY = false;
  var hasHiY = false;
  var hasLoZ = false;
  var hasHiZ = false;
  var upperN = 0u;
  if (casVoxel == 8 && vp.emitterInfo.z >= 1u) {
    let lv1 = g.level[1u];
    let cBase1 = (w * 4) - lv1.cells;
    if (all(cBase1 >= vec3i(0)) && all(cBase1 + vec3i(3) < vec3i(lv1.boxSize)) && all((cBase1 & vec3i(3)) == vec3i(0))) {
      handledSub = true;
      var solidN = 0u;
      var albSum = vec3f(0.0);
      var emSum = vec3f(0.0);
      var glassN = 0u;
      var glassEmSum = vec3f(0.0);
      let leaf1 = resolveLeaf1(cBase1);
      if (leaf1.mode == 1u) {
        let sk = leaf1.uniformKind;
        let st = sk & 15u;
        let sci = (sk >> 8u) & 255u;
        if (st == 11u) {
          if (dark > 0.08 && windowGlass(sk)) {
            let vwg = voxWindowGlow(sci, (w * 8) + vec3i(4));
            if (vwg.power > 0.05) {
              glassN = 32u;
              glassEmSum = vwg.tint * (vwg.power * dark * 1.35 * 32.0);
            }
          }
        } else if (st != 0u) {
          hasLoX = true; hasHiX = true;
          hasLoY = true; hasHiY = true;
          hasLoZ = true; hasHiZ = true;
          solidN = 8u;
          let sm = looks.material[st];
          let sAlb = select(sm.colour, looks.palette[sci].rgb, sci != 0u);
          if (st == 15u) {
            albSum = sAlb * 8.0;
            if (sci != 46u) {
              let neonGain = max(dark * 3.1, 0.22);
              let sat = max(sAlb + (sAlb - vec3f(dot(sAlb, vec3f(0.333)))) * 3.2, vec3f(0.0));
              emSum = sat * (neonGain * 8.0);
            } else if (dark > 0.02) {
              emSum = vec3f(1.0, 0.85, 0.60) * (4.2 * dark * 8.0);
            }
          } else if (st == 5u) {
            albSum = vec3f(0.06, 0.16, 0.24) * 8.0;
          } else {
            albSum = sAlb * 8.0;
          }
        }
      } else if (leaf1.mode == 2u) {
        for (var sy = 0; sy < 2; sy++) {
          let iy = sy * 2 + 1;
          var sliceMask = (select(leaf1.lo, leaf1.hi, sy == 1) >> 16u) & 0xffffu;
          if (dark <= 0.08) {
            sliceMask &= 0xa0a0u;
          }
          for (var m = sliceMask; m != 0u; m &= m - 1u) {
            let sub = countTrailingZeros(m);
            let ix = i32(sub & 3u);
            let iz = i32(sub >> 2u);
            let isOdd = ((ix & 1) != 0) && ((iz & 1) != 0);
            let bit = sub + 16u + select(0u, 32u, sy == 1);
            let sk = pagedKind(leaf1.leaf, bit);
            let st = sk & 15u;
            if (st == 0u) { continue; }
            let sci = (sk >> 8u) & 255u;
            if (st == 11u) {
              if (dark > 0.08 && windowGlass(sk)) {
                let sfine = (w * 8) + vec3i(ix * 2, iy * 2, iz * 2);
                let vwg = voxWindowGlow(sci, sfine);
                if (vwg.power > 0.05) {
                  glassN += 1u;
                  glassEmSum += vwg.tint * (vwg.power * dark * 1.35);
                }
              }
            } else if (isOdd) {
              let sm = looks.material[st];
              let sAlb = select(sm.colour, looks.palette[sci].rgb, sci != 0u);
              if (ix == 1) { hasLoX = true; } else { hasHiX = true; }
              if (sy == 0) { hasLoY = true; } else { hasHiY = true; }
              if (iz == 1) { hasLoZ = true; } else { hasHiZ = true; }
              upperN += u32(sy);
              if (st == 15u) {
                solidN += 1u;
                albSum += sAlb;
                if (sci != 46u) {
                  let neonGain = max(dark * 3.1, 0.22);
                  let sat = max(sAlb + (sAlb - vec3f(dot(sAlb, vec3f(0.333)))) * 3.2, vec3f(0.0));
                  emSum += sat * neonGain;
                } else if (dark > 0.02) {
                  emSum += vec3f(1.0, 0.85, 0.60) * (4.2 * dark);
                }
              } else if (st == 5u) {
                solidN += 1u;
                albSum += vec3f(0.06, 0.16, 0.24);
              } else {
                solidN += 1u;
                albSum += sAlb;
              }
            }
          }
        }
      }
      let glassEm = select(vec3f(0.0), glassEmSum / max(f32(glassN), 8.0), glassN > 0u);
      if (leaf1.mode == 2u && groundSkin(cBase1, solidN - upperN, upperN)) { solidN = 0u; }
      if (solidN >= 3u) {
        opacity = 1.0;
        albedo = albSum / f32(solidN);
        emissive = emSum / f32(solidN) + glassEm;
        usedL = 1u;
      } else if (glassN > 0u) {
        opacity = 0.9;
        emissive = glassEm;
        usedL = 1u;
      }
    }
  }

  let stuff = kind & 15u;
  if (!handledSub && stuff != 0u) {
    let ci = (kind >> 8u) & 255u;
    let m = looks.material[stuff];
    albedo = select(m.colour, looks.palette[ci].rgb, ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u));
    if (stuff == 11u) {
      // Glass: transparent in daytime so sunlit windows pass daylight indoors; warm emissive on lit panes at night.
      if (dark > 0.08 && windowGlass(kind)) {
        let fine = w * casVoxel;
        let vwg = voxWindowGlow(ci, fine);
        if (vwg.power > 0.05) {
          opacity = 0.9;
          emissive = vwg.tint * (vwg.power * dark * 1.35);
        }
      }
    } else if (stuff == 15u) {
      opacity = 1.0;
      if (ci != 46u) {
        let neonGain = max(dark * 3.1, 0.22);
        let sat = max(albedo + (albedo - vec3f(dot(albedo, vec3f(0.333)))) * 3.2, vec3f(0.0));
        emissive = sat * neonGain;
      } else if (dark > 0.02) {
        emissive = vec3f(1.0, 0.85, 0.60) * (4.2 * dark);
      }
    } else if (stuff == 5u) {
      opacity = 1.0;
      albedo = vec3f(0.06, 0.16, 0.24);
    } else {
      opacity = 1.0;
    }
  }

  // Inject active world flames / fires as warm flickering HDR emissive bounce sources.
  if (flameCount > 0u) {
    for (var fi = 0u; fi < flameCount; fi++) {
      let fl = vp.flames[fi];
      let diff = pRel - fl.xyz;
      let reach = fl.w + casVoxelF * 0.75;
      let d2 = dot(diff, diff);
      if (d2 < reach * reach) {
        let fall = 1.0 - sqrt(d2) / reach;
        let fireRad = vec3f(7.5, 2.6, 0.55) * (fall * fall);
        emissive += fireRad;
        if (opacity < 0.5 && d2 < casVoxelF * casVoxelF * 0.9) {
          opacity = 0.85;
          albedo = vec3f(0.0);
        }
      }
    }
  }

  // Inject dynamic city-scale emissives: storefront neon, skyline YouTube/video quadrant area lights,
  // vehicle headlight bounce cones, and explosion/blast HDR flashes across all 3 GI cascades (#601).
  let emitterCount = min(vp.emitterInfo.x, ${MAX_GI_EMITTERS}u);
  if (emitterCount > 0u) {
    let solidBounceAlb = max(albedo, vec3f(0.10));
    for (var ei = 0u; ei < emitterCount; ei++) {
      let em = giEmitters[ei];
      let diff = pRel - em.posRadius.xyz;
      let radius = max(em.posRadius.w, 1.0);
      let reach = radius + casVoxelF * 0.75;
      let d2 = dot(diff, diff);
      if (d2 >= reach * reach) { continue; }

      let dist = sqrt(d2);
      let uDist = clamp(1.0 - dist / reach, 0.0, 1.0);
      let falloffPow = max(em.params.w, 1.0);
      let distAtt = select(uDist * uDist, pow(uDist, falloffPow), abs(falloffPow - 2.0) > 0.05);

      var dirAtt = 1.0;
      let cosOuter = em.colorOuter.w;
      if (cosOuter > -1.5 && d2 > 1e-3) {
        let toVox = diff / dist;
        let cosA = dot(toVox, em.dirInner.xyz);
        if (cosA <= cosOuter) { continue; }
        let span = max(em.dirInner.w - cosOuter, 1e-3);
        let uCone = clamp((cosA - cosOuter) / span, 0.0, 1.0);
        let cone = uCone * uCone * (3.0 - 2.0 * uCone);
        // Dual-lobe automotive cone for headlights (kind == 2); smooth cosine wash for video/neon.
        let isHeadlight = abs(em.params.x - 2.0) < 0.5;
        dirAtt = select(cone, cone * (0.40 + 0.60 * cone * cone), isHeadlight);
      }

      let emRad = em.colorOuter.rgb * (distAtt * dirAtt);
      if (opacity >= 0.5) {
        emissive += solidBounceAlb * emRad * em.params.y;
      } else if (em.params.z > 0.01) {
        let coreR = max(casVoxelF * 1.15, radius * 0.24);
        if (dist < coreR) {
          let coreFall = clamp(1.0 - dist / coreR, 0.0, 1.0);
          emissive += emRad * (em.params.z * (0.35 + 0.65 * coreFall));
          opacity = max(opacity, clamp(em.params.z * coreFall, 0.0, 0.85));
          albedo = vec3f(0.0);
        }
      }
    }
  }

  if (opacity > 0.5 && day > 0.01 && g.sunMaps != 0u) {
    // Evaluate sun visibility on exposed sunward voxel faces (pushed just outside the surface along the
    // face normal) instead of from the voxel center pRel, eliminating self-shadowing on Cascade 0/1/2
    // floors, rubble, sidewalks, and grazing vertical walls while keeping sealed interiors at 0.0.
    // For Cascade 0, the 2x2x2 L=1 sub-grid skips the bottom L=1 slice (+0..+1 cells) of an air
    // neighbor, so a flat ground/floor ending at +8..+9 cells inside w + dir leaves w + dir air
    // while pMin + 8.16 falls underground; check that boundary slice and step past it when solid.
    let sunL = select(min(usedL, select(5u, 3u, casVoxel <= 32)), 1u, casVoxel == 8);
    let halfOff = casVoxelF * 0.52;
    var visSum = 0.0;
    var visW = 0.0;
    var anyExposed = false;

    let ay = abs(g.sun.y);
    var expY = false;
    var syDir = 1;
    if (ay > 0.02) {
      syDir = select(-1, 1, g.sun.y > 0.0);
      let wNy = w + vec3i(0, syDir, 0);
      expY = select(isAirKind(sampleWorldKind(wNy, casVoxel, targetL).x), isCascade0Air(wNy), handledSub);
      if (expY) {
        anyExposed = true;
        let nY = vec3f(0.0, f32(syDir), 0.0);
        var fPy = pRel + nY * halfOff;
        if (handledSub && (hasLoY || hasHiY)) {
          let loY = select(4.0, 0.0, hasLoY);
          var hiY = select(6.0, 8.0, hasHiY);
          if (syDir > 0 && hasHiY) {
            let lv1 = g.level[1u];
            let cBase1 = (w * 4) - lv1.cells;
            // (Up through a ground skin in the voxel above, which may reach 60 cm into it; its colour is the one light meets.)
            var skin = 0u;
            for (var up = 4; up < 7; up++) {
              if (cBase1.y + up < 0 || cBase1.y + up >= i32(lv1.boxSize.y)) { break; }
              var lipN = 0u;
              var found = 0u;
              for (var sz = 0; sz < 2; sz++) {
                for (var sx = 0; sx < 2; sx++) {
                  let sk = kindAt(cBase1 + vec3i(sx * 2 + 1, up, sz * 2 + 1), 1u);
                  if (!isAirKind(sk)) { lipN += 1u; found = sk; }
                }
              }
              if (lipN < 2u) { break; }
              hiY = f32(up * 2 + 2);
              skin = found;
            }
            let skinStuff = skin & 15u;
            if (skinStuff != 0u && skinStuff != 5u && skinStuff != 15u) {
              let ci = (skin >> 8u) & 255u;
              albedo = select(looks.material[skinStuff].colour, looks.palette[ci].rgb, ci != 0u);
            }
          }
          fPy.y = select(pMin.y + loY - 0.16, pMin.y + hiY + 0.16, syDir > 0);
        }
        let vy = sunlit(fPy, nY, sunL);
        if (vy >= 0.0) {
          visSum += clamp(vy, 0.0, 1.0) * ay;
          visW += ay;
        }
      }
    }

    let ax = abs(g.sun.x);
    if (ax > 0.02) {
      let sxDir = select(-1, 1, g.sun.x > 0.0);
      let wNx = w + vec3i(sxDir, 0, 0);
      let expX = select(isAirKind(sampleWorldKind(wNx, casVoxel, targetL).x), isCascade0Air(wNx), handledSub);
      if (expX) {
        anyExposed = true;
        let nX = vec3f(f32(sxDir), 0.0, 0.0);
        var fPx = pRel + nX * halfOff;
        if (handledSub && (hasLoX || hasHiX)) {
          let loX = select(4.0, 0.0, hasLoX);
          var hiX = select(6.0, 8.0, hasHiX);
          if (sxDir > 0 && hasHiX) {
            let lv1 = g.level[1u];
            let cBase1 = (w * 4) - lv1.cells;
            if (cBase1.x + 4 >= 0 && cBase1.x + 4 < i32(lv1.boxSize.x)) {
              var lipN = 0u;
              for (var sz = 0; sz < 2; sz++) {
                for (var sy = 0; sy < 2; sy++) {
                  if (!isAirKind(kindAt(cBase1 + vec3i(4, sy * 2 + 1, sz * 2 + 1), 1u))) { lipN += 1u; }
                }
              }
              if (lipN >= 2u) { hiX = 10.0; }
            }
          }
          fPx.x = select(pMin.x + loX - 0.16, pMin.x + hiX + 0.16, sxDir > 0);
          if (expY && syDir > 0) {
            fPx.y = pMin.y + select(5.0, 7.5, hasHiY);
          }
        }
        let vx = sunlit(fPx, nX, sunL);
        if (vx >= 0.0) {
          visSum += clamp(vx, 0.0, 1.0) * ax;
          visW += ax;
        }
      }
    }

    let az = abs(g.sun.z);
    if (az > 0.02) {
      let szDir = select(-1, 1, g.sun.z > 0.0);
      let wNz = w + vec3i(0, 0, szDir);
      let expZ = select(isAirKind(sampleWorldKind(wNz, casVoxel, targetL).x), isCascade0Air(wNz), handledSub);
      if (expZ) {
        anyExposed = true;
        let nZ = vec3f(0.0, 0.0, f32(szDir));
        var fPz = pRel + nZ * halfOff;
        if (handledSub && (hasLoZ || hasHiZ)) {
          let loZ = select(4.0, 0.0, hasLoZ);
          var hiZ = select(6.0, 8.0, hasHiZ);
          if (szDir > 0 && hasHiZ) {
            let lv1 = g.level[1u];
            let cBase1 = (w * 4) - lv1.cells;
            if (cBase1.z + 4 >= 0 && cBase1.z + 4 < i32(lv1.boxSize.z)) {
              var lipN = 0u;
              for (var sy = 0; sy < 2; sy++) {
                for (var sx = 0; sx < 2; sx++) {
                  if (!isAirKind(kindAt(cBase1 + vec3i(sx * 2 + 1, sy * 2 + 1, 4), 1u))) { lipN += 1u; }
                }
              }
              if (lipN >= 2u) { hiZ = 10.0; }
            }
          }
          fPz.z = select(pMin.z + loZ - 0.16, pMin.z + hiZ + 0.16, szDir > 0);
          if (expY && syDir > 0) {
            fPz.y = pMin.y + select(5.0, 7.5, hasHiY);
          }
        }
        let vz = sunlit(fPz, nZ, sunL);
        if (vz >= 0.0) {
          visSum += clamp(vz, 0.0, 1.0) * az;
          visW += az;
        }
      }
    }

    if (visW > 0.0) {
      sunHint = clamp(visSum / visW, 0.0, 1.0);
    } else if (!anyExposed) {
      sunHint = 0.0;
    }
  }

  // Lift heavily gamma-linearized Voxelwright albedos gently for multi-bounce radiosity transport
  // (preserving hue & keeping sealed interiors at 0.0) so 2nd/3rd indoor sun bounce survives AgX's shadow toe.
  var outAlb = clamp(albedo, vec3f(0.0), vec3f(1.0));
  if (opacity > 0.5 && max(outAlb.r, max(outAlb.g, outAlb.b)) > 1e-4) {
    outAlb = giLiftAlbedo(outAlb);
  }

  let coord = vec3i(gid);
  textureStore(outAlbedoOpacity, coord, vec4f(outAlb, opacity));
  textureStore(outEmissiveSun, coord, vec4f(min(max(emissive, vec3f(0.0)), vec3f(65000.0)), sunHint));
}
`
}

export async function createWorldVoxelizer(
  device: GPUDevice,
  world: World,
  deps: WorldVoxelizerDeps,
  resources: {
    readonly globals: GPUBuffer
    readonly looks: GPUBuffer
    readonly sunMap: GPUTextureView
  },
  cascadeSize: readonly [number, number, number] = GI_DEFAULT_CASCADE_SIZE,
  cascadeVoxelCells: readonly [number, number, number] = GI_DEFAULT_VOXEL_CELLS,
): Promise<WorldVoxelizer> {
  const [dimX, dimY, dimZ] = cascadeSize
  const mod = await shader(device, 'gi-world-voxelize', buildVoxelizerWgsl(world, deps))

  const C = GPUShaderStage.COMPUTE
  const layout0 = device.createBindGroupLayout({
    label: 'gi-vox-world-bgl',
    entries: [
      { binding: 0, visibility: C, buffer: { type: 'uniform' } },
      { binding: 1, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: C, buffer: { type: 'uniform' } },
      { binding: 4, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
    ],
  })
  const layout1 = device.createBindGroupLayout({
    label: 'gi-vox-out-bgl',
    entries: [
      { binding: 0, visibility: C, buffer: { type: 'uniform' } },
      { binding: 1, visibility: C, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '3d' } },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
      { binding: 3, visibility: C, buffer: { type: 'read-only-storage' } },
    ],
  })
  const pipeline = await createComputePipelineAsync(device, {
    label: 'gi-world-voxelize',
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout0, layout1] }),
    compute: { module: mod, entryPoint: 'cs_voxelize_world' },
  }, { warmPhase: 'first5m', minTier: 'high' })

  const emittersBuffer = device.createBuffer({
    label: 'gi-vox-emitters',
    size: MAX_GI_EMITTERS * GI_EMITTER_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })

  const makeBind0 = () => device.createBindGroup({
    label: 'gi-vox-world-bg',
    layout: layout0,
    entries: [
      { binding: 0, resource: { buffer: resources.globals } },
      { binding: 1, resource: { buffer: world.poolBuffer } },
      { binding: 2, resource: { buffer: world.topBuffer } },
      { binding: 3, resource: { buffer: resources.looks } },
      { binding: 4, resource: resources.sunMap },
    ],
  })
  let bind0 = makeBind0()

  const texUsage = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST
  const copyUsage = GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST
  const scratchAlbedo = device.createTexture({
    label: 'gi-vox-albedo-scratch',
    dimension: '3d',
    size: [dimX, dimY, dimZ],
    format: 'rgba8unorm',
    usage: copyUsage,
  })
  const scratchEmissive = device.createTexture({
    label: 'gi-vox-emissive-scratch',
    dimension: '3d',
    size: [dimX, dimY, dimZ],
    format: 'rgba16float',
    usage: copyUsage,
  })
  const albedoTex: GPUTexture[] = []
  const albedoView: GPUTextureView[] = []
  const emissiveTex: GPUTexture[] = []
  const emissiveView: GPUTextureView[] = []
  const voxUbos: GPUBuffer[] = []
  const bind1s: GPUBindGroup[] = []
  const originsMut: [[number, number, number], [number, number, number], [number, number, number]] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]

  for (let c = 0; c < GI_CASCADE_COUNT; c++) {
    const aTex = device.createTexture({
      label: `gi-vox-albedo-c${c}`,
      dimension: '3d',
      size: [dimX, dimY, dimZ],
      format: 'rgba8unorm',
      usage: texUsage,
    })
    const eTex = device.createTexture({
      label: `gi-vox-emissive-c${c}`,
      dimension: '3d',
      size: [dimX, dimY, dimZ],
      format: 'rgba16float',
      usage: texUsage,
    })
    const aView = aTex.createView({ dimension: '3d' })
    const eView = eTex.createView({ dimension: '3d' })
    const ubo = device.createBuffer({
      label: `gi-vox-ubo-c${c}`,
      size: VOX_PARAMS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    albedoTex.push(aTex)
    albedoView.push(aView)
    emissiveTex.push(eTex)
    emissiveView.push(eView)
    voxUbos.push(ubo)
    bind1s.push(device.createBindGroup({
      label: `gi-vox-out-bg-c${c}`,
      layout: layout1,
      entries: [
        { binding: 0, resource: { buffer: ubo } },
        { binding: 1, resource: aView },
        { binding: 2, resource: eView },
        { binding: 3, resource: { buffer: emittersBuffer } },
      ],
    }))
  }

  const sources: readonly [VoxelGridSource, VoxelGridSource, VoxelGridSource] = [
    { albedoOpacity: albedoView[0], emissiveSun: emissiveView[0], size: [dimX, dimY, dimZ], originCells: originsMut[0], voxelCells: cascadeVoxelCells[0] },
    { albedoOpacity: albedoView[1], emissiveSun: emissiveView[1], size: [dimX, dimY, dimZ], originCells: originsMut[1], voxelCells: cascadeVoxelCells[1] },
    { albedoOpacity: albedoView[2], emissiveSun: emissiveView[2], size: [dimX, dimY, dimZ], originCells: originsMut[2], voxelCells: cascadeVoxelCells[2] },
  ]

  const targetLevels: [number, number, number] = [
    Math.max(0, Math.round(Math.log2(cascadeVoxelCells[0]))),
    Math.max(0, Math.round(Math.log2(cascadeVoxelCells[1]))),
    Math.max(0, Math.round(Math.log2(cascadeVoxelCells[2]))),
  ]

  const paramsRaw = new ArrayBuffer(VOX_PARAMS_BYTES)
  const paramsI32 = new Int32Array(paramsRaw)
  const paramsU32 = new Uint32Array(paramsRaw)
  const paramsF32 = new Float32Array(paramsRaw)

  // Zero-GC staged dynamic emitters (world positions stored in f64 for exact anchor subtraction at SF coords).
  const stagedPosF64 = new Float64Array(MAX_GI_EMITTERS * 3)
  const emittersRaw = new ArrayBuffer(MAX_GI_EMITTERS * GI_EMITTER_BYTES)
  const emittersF32 = new Float32Array(emittersRaw)
  const skylineScratch: SkylineAreaLight[] = []
  let stagedEmitters = 0
  let stagedHasVideo = false
  let stagedHasBlast = false
  let prevEmitterCount = 0

  const stageEmitter = (
    px: number, py: number, pz: number,
    r: number, g: number, b: number,
    radius: number,
    kind: GiEmitterKind,
    dx: number, dy: number, dz: number,
    cosOuter: number,
    cosInner: number,
    bounceBoost: number,
    airDeposit: number,
    falloffPow: number,
  ): number => {
    if (stagedEmitters >= MAX_GI_EMITTERS || !(radius > 0)) return -1
    const idx = stagedEmitters++
    const p3 = idx * 3
    stagedPosF64[p3] = px
    stagedPosF64[p3 + 1] = py
    stagedPosF64[p3 + 2] = pz

    const invD = 1 / (Math.hypot(dx, dy, dz) || 1)
    const o = idx * GI_EMITTER_FLOATS
    // xyz positions are patched against `input.anchor` in f64 inside `voxelize()`.
    emittersF32[o + 3] = radius
    emittersF32[o + 4] = Math.max(0, r)
    emittersF32[o + 5] = Math.max(0, g)
    emittersF32[o + 6] = Math.max(0, b)
    emittersF32[o + 7] = cosOuter
    emittersF32[o + 8] = dx * invD
    emittersF32[o + 9] = dy * invD
    emittersF32[o + 10] = dz * invD
    emittersF32[o + 11] = cosInner
    emittersF32[o + 12] = kind
    emittersF32[o + 13] = bounceBoost
    emittersF32[o + 14] = airDeposit
    emittersF32[o + 15] = falloffPow

    if (kind === GI_EMITTER_VIDEO) stagedHasVideo = true
    if (kind === GI_EMITTER_BLAST) stagedHasBlast = true
    return idx
  }

  const addSkylineQuadrants = (
    radiance: SkylineQuadrantRadiance,
    placement: SkylineScreenPlacement,
    gain = 1.0,
  ): number => {
    const n = projectSkylineQuadrantLights(radiance, placement, gain, skylineScratch)
    let added = 0
    for (let i = 0; i < n; i++) {
      const q = skylineScratch[i]
      const slot = stageEmitter(
        q.px, q.py, q.pz,
        q.r * 2.2, q.g * 2.2, q.b * 2.2,
        q.radius,
        GI_EMITTER_VIDEO,
        q.dx, q.dy, q.dz,
        q.cosOuter,
        q.cosInner,
        1.15,
        0.55,
        1.6,
      )
      if (slot >= 0) added++
    }
    return added
  }

  const prevOrigins: [[number, number, number], [number, number, number], [number, number, number]] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]
  let prevMaxLevel = -1
  let prevValid = false
  let frameCount = 0
  let destroyed = false
  let slabShifts = 0
  let fullVoxelizes = 0
  const copySrcOrigin: [number, number, number] = [0, 0, 0]
  const copyDstOrigin: [number, number, number] = [0, 0, 0]
  const copyExtents: [number, number, number] = [0, 0, 0]

  const gx = (dimX + 7) >> 3
  const gy = (dimY + 7) >> 3

  return {
    get emitterCount() { return stagedEmitters },
    get stats() { return { slabShifts, fullVoxelizes } },

    clearEmitters() {
      stagedEmitters = 0
      stagedHasVideo = false
      stagedHasBlast = false
    },

    addNeon(px, py, pz, r, g, b, radius, nx = 0, ny = 0, nz = 0, bounceBoost = 1.0) {
      const hasDir = Math.hypot(nx, ny, nz) > 1e-4
      return stageEmitter(
        px, py, pz,
        r, g, b,
        radius,
        GI_EMITTER_NEON,
        hasDir ? nx : 0, hasDir ? ny : 1, hasDir ? nz : 0,
        hasDir ? -0.2 : -2.0,
        hasDir ? 0.55 : -1.0,
        bounceBoost,
        0.65,
        2.0,
      )
    },

    addHeadlight(px, py, pz, dx, dy, dz, r, g, b, radius, cosOuter = 0.62, cosInner = 0.92) {
      return stageEmitter(
        px, py, pz,
        r, g, b,
        radius,
        GI_EMITTER_HEADLIGHT,
        dx, dy, dz,
        Math.max(-1.0, Math.min(0.999, cosOuter)),
        Math.max(cosOuter + 1e-3, Math.min(1.0, cosInner)),
        1.05,
        0.0,
        1.8,
      )
    },

    addBlast(px, py, pz, r, g, b, radius, intensity = 1.0) {
      const scale = Math.max(0, intensity)
      return stageEmitter(
        px, py, pz,
        r * scale, g * scale, b * scale,
        radius,
        GI_EMITTER_BLAST,
        0, 1, 0,
        -2.0,
        -1.0,
        1.35,
        0.85,
        1.75,
      )
    },

    addSkylineQuadrants,

    voxelize(encoder, input) {
      if (destroyed) throw new Error('WorldVoxelizer was destroyed')
      const [cx, cy, cz] = input.cameraPosCells
      const [ax, ay, az] = input.anchor

      // Append any declarative input emitters + live skyline video radiance for this frame.
      const savedBase = stagedEmitters
      const savedVideo = stagedHasVideo
      const savedBlast = stagedHasBlast
      if (input.emitters && input.emitters.length > 0) {
        for (let i = 0; i < input.emitters.length; i++) {
          const em = input.emitters[i]
          const hasDir = em.dir !== undefined
          const defaultAir = em.kind === GI_EMITTER_BLAST ? 0.85 : em.kind === GI_EMITTER_HEADLIGHT ? 0.0 : 0.60
          stageEmitter(
            em.pos[0], em.pos[1], em.pos[2],
            em.color[0], em.color[1], em.color[2],
            em.radius,
            em.kind,
            hasDir ? em.dir[0] : 0, hasDir ? em.dir[1] : 1, hasDir ? em.dir[2] : 0,
            em.cosOuter ?? (hasDir ? -0.15 : -2.0),
            em.cosInner ?? (hasDir ? 0.6 : -1.0),
            em.bounceBoost ?? 1.0,
            em.airDeposit ?? defaultAir,
            em.kind === GI_EMITTER_VIDEO ? 1.6 : 2.0,
          )
        }
      }
      if (input.skylineRadiance) {
        addSkylineQuadrants(
          input.skylineRadiance.radiance,
          input.skylineRadiance.placement,
          input.skylineRadiance.gain ?? 1.0,
        )
      }

      const activeEmitters = stagedEmitters
      const emitterFlags = (stagedHasVideo ? 1 : 0) | (stagedHasBlast ? 2 : 0)
      if (activeEmitters > 0) {
        for (let i = 0; i < activeEmitters; i++) {
          const p3 = i * 3
          const o = i * GI_EMITTER_FLOATS
          emittersF32[o + 0] = stagedPosF64[p3] - ax
          emittersF32[o + 1] = stagedPosF64[p3 + 1] - ay
          emittersF32[o + 2] = stagedPosF64[p3 + 2] - az
        }
        device.queue.writeBuffer(emittersBuffer, 0, emittersRaw, 0, activeEmitters * GI_EMITTER_BYTES)
      }

      // Restore base count if declarative inputs were transiently appended.
      stagedEmitters = savedBase
      stagedHasVideo = savedVideo
      stagedHasBlast = savedBlast

      const emitterToggled = (activeEmitters === 0) !== (prevEmitterCount === 0)
      prevEmitterCount = activeEmitters
      // Keep the light grid coarse but sample detailed geometry. At L5 and
      // above the core substitutes a lot mass for the landmark (landmarks::REALM_MOST
      // is 16 cells). The far model can skip entire columns from farFrom onward.
      // Bound even the out-of-box fallback or loading order can bury a lit wall again.
      const maxLevel = Math.max(0, Math.min(4, world.farFrom - 1, world.levels.length - 1))
      const forceFull = maxLevel !== prevMaxLevel || !prevValid || !!input.forceFull || stagedHasBlast || (emitterFlags & 2) !== 0 || emitterToggled

      // Pack up to MAX_FLAMES active world flames once (anchor-relative cells).
      // Flames start at u32/f32 word offset 24 (6 header vec4s).
      let flameCount = 0
      const fl = input.flames
      if (fl && fl.length >= 3) {
        const total = Math.min(MAX_FLAMES, Math.floor(fl.length / 3))
        for (let i = 0; i < total; i++) {
          const base = 24 + i * 4
          paramsF32[base] = fl[i * 3] - ax
          paramsF32[base + 1] = fl[i * 3 + 1] - ay
          paramsF32[base + 2] = fl[i * 3 + 2] - az
          paramsF32[base + 3] = 14.0
        }
        flameCount = total
      }

      for (let c = 0; c < GI_CASCADE_COUNT; c++) {
        const vox = cascadeVoxelCells[c]
        const ox = snapAnchor(cx, vox, dimX)
        const oy = snapAnchor(cy, vox, dimY)
        const oz = snapAnchor(cz, vox, dimZ)
        originsMut[c][0] = ox * vox
        originsMut[c][1] = oy * vox
        originsMut[c][2] = oz * vox

        const po = prevOrigins[c]
        const dx = ox - po[0], dy = oy - po[1], dz = oz - po[2]
        const absDx = Math.abs(dx), absDy = Math.abs(dy), absDz = Math.abs(dz)
        const canSlabShift = prevValid && !forceFull && (dx !== 0 || dy !== 0 || dz !== 0) && absDx < dimX && absDy < dimY && absDz < dimZ
        if (canSlabShift) {
          copySrcOrigin[0] = dx > 0 ? dx : 0
          copySrcOrigin[1] = dy > 0 ? dy : 0
          copySrcOrigin[2] = dz > 0 ? dz : 0
          copyDstOrigin[0] = dx < 0 ? -dx : 0
          copyDstOrigin[1] = dy < 0 ? -dy : 0
          copyDstOrigin[2] = dz < 0 ? -dz : 0
          copyExtents[0] = dimX - absDx
          copyExtents[1] = dimY - absDy
          copyExtents[2] = dimZ - absDz
          encoder.copyTextureToTexture({ texture: albedoTex[c], origin: copySrcOrigin }, { texture: scratchAlbedo }, copyExtents)
          encoder.copyTextureToTexture({ texture: scratchAlbedo }, { texture: albedoTex[c], origin: copyDstOrigin }, copyExtents)
          encoder.copyTextureToTexture({ texture: emissiveTex[c], origin: copySrcOrigin }, { texture: scratchEmissive }, copyExtents)
          encoder.copyTextureToTexture({ texture: scratchEmissive }, { texture: emissiveTex[c], origin: copyDstOrigin }, copyExtents)
          slabShifts++
        } else if (!prevValid || forceFull || absDx >= dimX || absDy >= dimY || absDz >= dimZ) {
          fullVoxelizes++
        }

        paramsI32[0] = ox
        paramsI32[1] = oy
        paramsI32[2] = oz
        paramsI32[3] = vox

        paramsU32[4] = dimX
        paramsU32[5] = dimY
        paramsU32[6] = dimZ
        paramsU32[7] = targetLevels[c]

        paramsI32[8] = ax | 0
        paramsI32[9] = ay | 0
        paramsI32[10] = az | 0
        paramsI32[11] = flameCount

        paramsF32[12] = input.dark
        paramsF32[13] = input.day
        // The same stride gi.ts re-traces this cascade over (light-budget.ts), so the slices match.
        paramsF32[14] = giStride(input.amortizeStride, c)
        paramsF32[15] = frameCount

        paramsI32[16] = prevOrigins[c][0]
        paramsI32[17] = prevOrigins[c][1]
        paramsI32[18] = prevOrigins[c][2]
        paramsI32[19] = (prevValid ? 1 : 0) | (forceFull ? 2 : 0)

        paramsU32[20] = activeEmitters
        paramsU32[21] = emitterFlags
        paramsU32[22] = maxLevel
        paramsU32[23] = 0

        device.queue.writeBuffer(voxUbos[c], 0, paramsRaw)

        const ts = c === 0 && input.beginTimestamp ? input.beginTimestamp : undefined
        const pass = encoder.beginComputePass(ts ? { label: `gi-vox-c${c}`, timestampWrites: ts } : { label: `gi-vox-c${c}` })
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, bind0)
        pass.setBindGroup(1, bind1s[c])
        pass.dispatchWorkgroups(gx, gy, dimZ)
        pass.end()

        prevOrigins[c][0] = ox
        prevOrigins[c][1] = oy
        prevOrigins[c][2] = oz
      }

      prevMaxLevel = maxLevel
      prevValid = true
      frameCount++
      return sources
    },
    rebind() {
      if (destroyed) return
      bind0 = makeBind0()
      prevValid = false
    },
    reset() {
      prevValid = false
      stagedEmitters = 0
      stagedHasVideo = false
      stagedHasBlast = false
      prevEmitterCount = 0
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      emittersBuffer.destroy()
      scratchAlbedo.destroy()
      scratchEmissive.destroy()
      for (let c = 0; c < GI_CASCADE_COUNT; c++) {
        albedoTex[c].destroy()
        emissiveTex[c].destroy()
        voxUbos[c].destroy()
      }
    },
  }
}
