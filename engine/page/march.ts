// The drawer (#140, #165): split into a 1/4-res conservative cone beam pre-pass (march-trace.ts),
// a compute primary-geometry + glass visibility pass (vis0/vis1, march-trace.ts), and a deferred
// GGX Metallic/Roughness PBR shading pass (march-shade.ts) that writes linear HDR color, frag_depth,
// rg16float analytic motion vectors (prevUV - curUV), rgba16float world normals, and rgba16float panes.
import { DEPTH, FAR, NEAR, shader, viewProjection, withShader, type Target } from '../probe/gpu.ts'
import { BUDGET, DEVICE } from './bay.ts'
import { mark, paceRan, ENV_PROBE_WARMUP, PACE_GPU_ENV_PROBE, PACE_GPU_FROXEL, PACE_GPU_GI, PACE_GPU_RESTIR, PACE_GPU_SHADE, PACE_GPU_VIS_TRACE, SHADER_COMPILE } from './pace-probe.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE, SunMaps } from './sun.ts'
import { createComputeSunUpdater, MAX_SUN_TILES, prepareSunTiles, type ComputeSunUpdater, type SunComputeStats } from './sun-compute.ts'
import type { GtaoPass, GtaoStats, GtaoTimestampWrites } from './gtao.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import { WIRE_SHADOW_UNIFORM_BYTES } from './march-shade-wgsl.ts'
import type { CatenaryWires } from './catenary-wires.ts'
import type { SkyLut } from './sky-lut.ts'
import type { VoxelGIPass, VoxelGISky } from './gi.ts'
import type { GiEmissiveInput, WorldVoxelizer } from './gi-world.ts'
import type { RestirDIPass } from './restir.ts'
import { SIDE, type World } from './world.ts'
import { createRoadRunoff, ROAD_WATER_BYTES } from './road-runoff.ts'
import type { Car } from './street-api.ts'
import { ROAD_BASIS, ROAD_BUFFER_WORDS, ROAD_WORDS } from './road-surface.ts'
import { SIDEWALK_WORDS } from './sidewalks.ts'
import { WALL_AT, WALL_WORDS } from './wall-surface.ts'
import { UPPER_WINDOW_CI_MIN, UPPER_WINDOW_SEED_WGSL } from './upper-window.ts'
import { grid as marksGrid, type RoadProfiles } from './marks.ts'
import { createLocalLights, type LocalLights } from './lights.ts'
import { createEnvProbe, ENV_PROBE_LIFT_CELLS, ENV_PROBE_PARAMS_BYTES, isEnvProbeSize, type EnvProbe, type EnvProbeSize, type EnvProbeStats } from './env-probe.ts'
import { createTubeLights, type TubeLights } from './tube-lights.ts'
import { createWorkbenchKnobs, type WorkbenchKnobsGpu } from './workbench-knobs.ts'
import { SHOP_WINDOWS } from './storefront-layout.ts'
import { SKY_COLUMN, treeCommonWgsl, beamCode, glassClassWgsl, halfGbufCode, reflCode, restirOcclusionWgsl, sunCode, sunTraceWgsl, visCode, visPodiumCode, type ReflCodeDeps, type TraceCodeDeps } from './march-trace.ts'
import { shadeCode, type ShadeCodeDeps } from './march-shade.ts'
import { loadSavedLookTheme, prefersReducedMotion, saveLookTheme, type DofSettings, type GlowLookInput, type LookThemeId } from './looks.ts'
import type { GlowPass, GlowSource, PortalMask, PostFx } from './glow.ts'
import type { FrameInterpInput, TaaInput, TaaPass } from './taa.ts'
import type { PhotoConfig, PhotoModePass, PhotoStats } from './photo.ts'
import type { VisHit } from './wand.ts'
import { SDF_SCULPT_WGSL, type SdfSculpt } from './sdf-sculpt.ts'
import { createDecalSystem, DECAL_HEADER_BYTES, DECAL_WGSL, DECALS_BUFFER_BYTES, DecalRingBuffer, MAX_WORLD_DECALS, type DecalSystem, type WorldDecalInput } from './decals.ts'
import type { Rewind } from './rewind.ts'
import type { FroxelFogPass, FroxelFogUpdateParams, FroxelOrographicParams, FroxelSunMapParams, FroxelWakeInput } from './froxel-fog.ts'
import type { VolumetricClouds } from './volumetric-clouds.ts'
import type { GroundTrails } from './ground-trails.ts'
import type { BrickSurfacePass } from './brick-surface.ts'
import { WIND_SAMPLE_UNIFORM_BYTES, type WindFieldPass } from './wind-field.ts'
import { createVoxelBvh, type VoxelBvh, type VoxelBvhOptions } from './voxel-bvh.ts'
import type { SkylineQuadrantRadiance, SkylineScreenPlacement } from './youtube-skyline.ts'
import type { FlowingPoolBounds, WaterCausticsFeed, WaterCausticsInput } from './water.ts'
import type { PortalJunction } from './portal.ts'
import type { CameraDescriptor } from './screens.ts'
import type { BufferFrame } from './buffer-qa.ts'
import { lightBudget } from './light-budget.ts'
import { createRenderGraph, RG_TRANSIENT_RGBA16F_USAGE, type RenderGraphStats, type RgTextureHandle } from './render-graph.ts'
import { palette } from './palette.ts'
import { DEFAULT_SKY_CONTROLS, DEFAULT_SKY_EXPOSURE, NIGHT_GLOW, NIGHT_GLOW_PALE, NIGHT_RAIN_GLOW, STYLE_C, getSkyControls, nightWeight, styleCWallWgsl } from './style.ts'
import { releaseBuffer } from './wasm.ts'
import { createComputePipeline, createComputePipelineAsync, createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'

/**
 * A number an address asks for (#81: the measuring knobs, `?workers=`, `?pool=`, `?farfaces=` and the like), kept
 * between `least` and `most`, and whole where `whole`. Where the address says nothing, or nothing that is a finite
 * number, the fallback: a crafted link cannot ask for a billion workers, a pool past the device, or a shader with NaN in it.
 */
export function bounded(said: string | null | undefined, fallback: number, least: number, most: number, whole = false): number {
  const n = said === null || said === undefined || said.trim() === '' ? NaN : Number(said)
  if (!Number.isFinite(n)) return fallback
  const kept = Math.min(most, Math.max(least, n))
  return whole ? Math.round(kept) : kept
}
/** `?fine=` (#259): 0, 1 or 2 more boxes of finer cells. */
export const FINE_ASKED = bounded(new URLSearchParams(globalThis.location?.search ?? '').get('fine'), 0, 0, 2, true)
export const MAX_LEVELS = 10 + Math.max(0, FINE_ASKED - 1)
/** Diagnostic override: `?beam=0` disables the 1/4-res conservative beam pre-pass. */
const BEAM_ON = new URLSearchParams(globalThis.location?.search ?? '').get('beam') !== '0'
/** Diagnostic override: `?sun_compute=0` falls back to legacy per-tile `fs_sun` render passes. */
const SUN_COMPUTE_ON = new URLSearchParams(globalThis.location?.search ?? '').get('sun_compute') !== '0'
/** Diagnostic override: `?gtao=0` disables GTAO (falls back to `openness()` unless `FAST_SHADE`); `?gtao=1` forces it on `igpu`. */
const gtaoQuery = new URLSearchParams(globalThis.location?.search ?? '').get('gtao')
/** Diagnostic override: `?gi=0` disables voxel-native 3D clipmap GI + SVGF allocation and warmup; `?gi=1` forces it on phones/igpu. */
const giQuery = new URLSearchParams(globalThis.location?.search ?? '').get('gi')
/** Diagnostic override: `?fast_shade=1` compiles out soft PCF, micro-bevel, SSS, openness, and autotiling (#811). */
const fastShadeQuery = new URLSearchParams(globalThis.location?.search ?? '').get('fast_shade')
/** Diagnostic override: `?autotile=0|1` overrides autotiling independently of `FAST_SHADE`. */
const autotileQuery = new URLSearchParams(globalThis.location?.search ?? '').get('autotile')
/** Diagnostic override: `?split_refl=0` falls back to inline reflections in `march-shade.ts`. */
const SPLIT_REFL_ASKED = new URLSearchParams(globalThis.location?.search ?? '').get('split_refl') !== '0'

/** The world's palette lives in palette.ts (#711); the marcher's callers still find it here. */
export { palette }

/** How bright a lit window's pane is, for the march's windows and the far model's (see PANE_LIGHT in the shader). */
export const PANE_LIGHT = 1.25
/** How many lettering boards' letters have a light of their own (letterlight.ts, Looks.letters). */
export const LIT_LETTERS = 32
/** How many neon blade signs may wash nearby walls and roofs by night (`Globals.neon`, #429). */
export const NEON_LIGHTS = 2
/** Float32 index of `Globals.lightSun`, after the view and both level arrays. */
export const GLOBALS_LIGHT_SUN_F32 = 36 + MAX_LEVELS * 32
/** Float32 index of `Globals.skyGain` (`vec4f`: visibleSkyGain, reflectedSkyGain, skyShGain, hazeGain, #1042). */
export const GLOBALS_SKY_GAIN_F32 = GLOBALS_LIGHT_SUN_F32 + 184 + NEON_LIGHTS * 20
/** Byte size of the shared `Globals` uniform buffer across every pass that binds `march.globals`. */
export const GLOBALS_BYTES = (GLOBALS_SKY_GAIN_F32 + 4) * 4
/** Float32 index of `ShadeExtra.skyExposures` (`vec4f`: visible, reflected, diffuse SH, aerial perspective, #1042). */
export const SHADE_EXTRA_SKY_EXPOSURES_F32 = 104
/** Float32 index of `ShadeExtra.skyReflect` (`vec4f`: x = reflected-sky whitening 0..1, y = Style C Bay water 0..1, z = Style C foliage clean 0..1, w unused; Style C, #1051, #1159). */
export const SHADE_EXTRA_SKY_REFLECT_F32 = SHADE_EXTRA_SKY_EXPOSURES_F32 + 4
/** Float32 index of `ShadeExtra.trailOrigin` (`vec4f`: xy = anchor-relative patch origin cells, zw = wrap UV offset, #1559). */
export const SHADE_EXTRA_TRAIL_ORIGIN_F32 = SHADE_EXTRA_SKY_REFLECT_F32 + 4
/** Float32 index of `ShadeExtra.trailParams` (`vec4f`: x = active, y = 1/dim, z = epoch trailTime, w = snowSparkle, #1559). */
export const SHADE_EXTRA_TRAIL_PARAMS_F32 = SHADE_EXTRA_TRAIL_ORIGIN_F32 + 4
/** Float32 index of `ShadeExtra.volClouds` (3 x `vec4f`: uvScaleInvAlloc, flags, extra, #1560). */
export const SHADE_EXTRA_VOL_CLOUDS_F32 = SHADE_EXTRA_TRAIL_PARAMS_F32 + 4
/** Float32 index of `ShadeExtra.windInfo` (`vec4f`: dirX, dirZ, speedMs, gustAmp, #1561). */
export const SHADE_EXTRA_WIND_INFO_F32 = SHADE_EXTRA_VOL_CLOUDS_F32 + 12
/** Float32 index of `ShadeExtra.windState` (`vec4f`: time, prevTime, burstEnergy, foliageWarpScale, #1561). */
export const SHADE_EXTRA_WIND_STATE_F32 = SHADE_EXTRA_WIND_INFO_F32 + 4
/** Float32 index of `ShadeExtra.cloudShadow0` (`vec4f`: phaseX, phaseZ, strength, coverage, #1568). */
export const SHADE_EXTRA_CLOUD_SHADOW0_F32 = SHADE_EXTRA_WIND_STATE_F32 + 4
/** Float32 index of `ShadeExtra.cloudShadow1` (`vec4f`: invPatchCells, sunProjX, sunProjZ, cloudAltCells, #1568). */
export const SHADE_EXTRA_CLOUD_SHADOW1_F32 = SHADE_EXTRA_CLOUD_SHADOW0_F32 + 4
/** Byte size of `ShadeExtra` uniform buffer shared by `march-shade.ts` and `march-trace.ts`. */
export const SHADE_EXTRA_BYTES = (SHADE_EXTRA_CLOUD_SHADOW1_F32 + 4) * 4
/** Where `Looks.edits` begins in the looks buffer, bytes: after the palette, materials, far, cover, wedge, bear, keep and letters. */
const EDITS_AT = 256 * 16 + 16 * 32 + 16 + 512 + 64 + (2 + 2 * LIT_LETTERS) * 16
/**
 * The landmarks' own lights by night (#450, heroes.rs `night`): the crown of lamps on Salesforce Tower, the Pyramid's
 * lit spire and its beacon. Whatever is drawn inside a landmark's lit part, cells or the far model's faces, gives
 * off its light: one rule for both, so a landmark is lit one way from across the city and from under it, and no
 * tile is baked again for it. Needs `g`. `p` is a point measured as the eye is (cells), `wide` how many metres a
 * pixel covers there. The answer is light to add, before the weather's share of the dark is taken.
 */
export const LANDMARK_LIGHT = /* wgsl */ `
// Radius of the illuminated envelope at a fraction of its height. The corners
// of its square plan and projecting skin also receive light.
fn beaconRadius(h: Beacon, t: f32) -> f32 {
  return mix(h.at.w, h.span.z, t) * 1.45 + 3.0;
}
fn landmarkLight(p: vec3f, wide: f32) -> vec3f {
  var out = vec3f(0.0);
  for (var i = 0u; i < 8u; i++) {
    let h = g.beacon[i];
    if (h.colour.a <= 0.0) { break; }
    let q = (p - h.at.xyz) * 0.1;
    if (q.y < h.span.x - 0.5 || q.y > h.span.y + 1.0) { continue; }
    let t = clamp((q.y - h.span.x) / max(h.span.y - h.span.x, 1.0), 0.0, 1.0);
    if (length(q.xz) > beaconRadius(h, t)) { continue; }
    var light = h.colour.a;
    if (h.span.w > 0.0) {
      // A screen of lamps behind a grid: dark rings across it while they are wider than a pixel, and a slow tide of
      // brighter and dimmer going up it, as what the screen shows moves.
      let ring = smoothstep(0.0, 0.5, abs(fract(q.y / h.span.w) - 0.5) * 2.0);
      light *= mix(0.5 + 0.5 * ring, 0.75, smoothstep(0.25, 0.6, wide / h.span.w));
      light *= 0.8 + 0.2 * sin(q.y * 0.21 - g.time * 0.45) + 0.12 * sin(q.y * 0.07 + g.time * 0.17);
    } else {
      // Lit from within, brighter towards its point.
      light *= 0.3 + 0.7 * t;
    }
    out += h.colour.rgb * light;
  }
  return out;
}
// The lamp at a landmark's very top: far brighter than a wall, a point from across the city.
fn landmarkLamp(p: vec3f) -> vec3f {
  for (var i = 0u; i < 8u; i++) {
    let h = g.beacon[i];
    if (h.colour.a <= 0.0) { break; }
    let q = (p - h.at.xyz) * 0.1;
    if (h.more.x > 0.0 && q.y > h.span.y - h.more.x && q.y <= h.span.y + 1.0 && length(q.xz) < h.span.z * 1.45 + 3.0) { return h.colour.rgb * 7.5; }
  }
  return vec3f(0.0);
}
`

/**
 * Neon blade signs' light wash on nearby walls and roofs by night (#429, boards.ts `neon`).
 * Kept in `Globals.neon` (2 slots) rather than `LocalLights` / `lights-cluster.ts` because `LocalLights` caps reach
 * at 105–400 m (555 California sits ~1.1 km from Ina Coolbrith Park), `far.ts` does not bind `LocalLights`, and a tall
 * neon blade is a vertical line emitter with a per-letter chase rather than a point/spot light.
 * One rule shared by the far model (`far.ts`, lazy additive `vsNeon`/`fsNeon` overlay with `depthCompare: 'equal'` over
 * only overlapping sections) and the march's cells (`march.ts`, lazy additive `march-neon` overlay over `vis0`/`vis1`
 * only when marched cells overlap an emitter's reach), so a sign washes its tower the same way from the park and up
 * close while leaving `shadeFar`, `march-shade`, out-of-range views, and daytime/dark frames at zero shader overhead.
 * Needs `g`. `p` is anchor-relative cells, `n` unit surface normal, `rd` unit view ray (eye to surface), `albedo`
 * linear surface colour, `rough` roughness (0..1). Returns linear HDR radiance to add (caller gates on night and scales
 * by `dark`).
 */
export const NEON_LIGHT = /* wgsl */ `
fn neonBit(mask: u32, idx: i32, n: i32) -> f32 {
  let k = clamp(idx, 0, n - 1);
  return f32((mask >> u32(k)) & 1u);
}
fn neonOne(h: Neon, p: vec3f, n: vec3f, rd: vec3f, albedo: vec3f, rough: f32) -> vec3f {
  // Fast horizontal cylinder reject (4 ALU ops, zero divisions): skips >98% of skyline pixels immediately.
  let dx = h.base.x - p.x;
  let dz = h.base.z - p.z;
  let xz2 = dx * dx + dz * dz;
  if (xz2 * h.cyan.w >= 1.0) { return vec3f(0.0); }
  var out = vec3f(0.0);
  let qy = clamp(p.y, h.base.y, h.base.y + h.base.w);
  let dy = qy - p.y;
  let d2 = xz2 + dy * dy;
  let norm2 = d2 * h.cyan.w;
  if (norm2 < 1.0) {
    let invD = inverseSqrt(max(d2, 16.0));
    let L = vec3f(dx, dy, dz) * invD;
    let ndl = dot(n, L);
    if (ndl > -0.05) {
      let win = 1.0 - norm2 * norm2;
      let att = (win * win) / (1.0 + d2 * h.red.w);
      var redShare = 0.0;
      let count = i32(h.chase.y);
      if (count > 0 && h.chase.x != 0u) {
        let u = (qy - h.base.y) / h.base.w;
        let pos = (1.0 - u) * f32(count) - 0.5;
        let i0 = i32(floor(pos));
        let f = pos - f32(i0);
        let b0 = neonBit(h.chase.x, i0 - 1, count);
        let b1 = neonBit(h.chase.x, i0, count);
        let b2 = neonBit(h.chase.x, i0 + 1, count);
        let b3 = neonBit(h.chase.x, i0 + 2, count);
        let local = mix(b0 * 0.25 + b1 * 0.50 + b2 * 0.25, b1 * 0.25 + b2 * 0.50 + b3 * 0.25, f);
        let whole = f32(countOneBits(h.chase.x)) / f32(count);
        redShare = mix(local, whole, 0.28);
      }
      let rad = (h.cyan.rgb * (1.0 - 0.84 * redShare) + h.red.rgb * redShare) * att;
      let diff = clamp((ndl + 0.05) / 1.05, 0.0, 1.0);
      let surf = max(albedo, vec3f(0.05));
      out = surf * rad * diff;
      if (ndl > 0.0) {
        let hv = normalize(L - rd);
        let ndh = max(dot(n, hv), 0.0);
        let smoothness = max(1.0 - rough, 0.0);
        let k = mix(1.5, 12.0, smoothness);
        let r = ndh / (k - (k - 1.0) * ndh);
        let r2 = r * r;
        let f1 = 1.0 - clamp(dot(-rd, n), 0.0, 1.0);
        let f2 = f1 * f1;
        let fres = 0.05 + 0.45 * f2 * f2;
        let spec = (r2 * r2) * (0.40 * smoothness * smoothness) * (0.35 + fres) * clamp(ndl * 2.5, 0.0, 1.0);
        out += rad * spec;
      }
    }
  }
  if (h.top.w > 0.0) {
    let toT = h.top.xyz - p;
    let td2 = dot(toT, toT);
    let tnorm2 = td2 * h.cyan.w * 2.25;
    if (tnorm2 < 1.0) {
      let tInvD = inverseSqrt(max(td2, 16.0));
      let tL = toT * tInvD;
      let tNdl = dot(n, tL);
      if (tNdl > -0.05) {
        let twin = 1.0 - tnorm2 * tnorm2;
        let tatt = (twin * twin) / (1.0 + td2 * h.red.w * 2.0);
        let tDiff = clamp((tNdl + 0.05) / 1.05, 0.0, 1.0);
        let tRad = vec3f(1.0, 0.58, 0.16) * (h.top.w * tatt);
        out += max(albedo, vec3f(0.05)) * tRad * tDiff;
      }
    }
  }
  return out;
}
fn neonLight(p: vec3f, n: vec3f, rd: vec3f, albedo: vec3f, rough: f32) -> vec3f {
  var sum = vec3f(0.0);
  for (var i = 0u; i < ${NEON_LIGHTS}u; i++) {
    let h = g.neon[i];
    if (h.base.w <= 0.0) { break; }
    sum += neonOne(h, p, n, rd, albedo, rough);
  }
  let peak = max(sum.r, max(sum.g, sum.b));
  if (peak <= 0.50) { return sum; }
  return sum / (1.0 + (peak - 0.50) * 1.15);
}
`

/**
 * A tree's crown by night (#450). A crown in a city is lit from under and from the side by the sky's glow and the
 * street's lamps, clump by clump: clumps of 30 cells counted from the world's corner (`g.fog.w`, `-g.sea`,
 * `g.fogTint.a`), so they stay put across 64-cell anchor hops (#407). Shared by march and far.ts (both bind `g`).
 */
export const LEAF_NIGHT = /* wgsl */ `
fn leafNight(albedo: vec3f, n: vec3f, at: vec3f) -> vec3f {
  let corner = vec3i(vec3f(g.fog.w, -g.sea, g.fogTint.a));
  let hi = vec3i(floor(vec3f(corner) / 21000.0));
  let lo = vec3f(corner - hi * 21000);
  let c = hi * 700 + vec3i(floor((lo + at) / 30.0));
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  let clump = f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
  let glow = vec3f(0.62, 0.5, 0.46) * (0.35 + 0.3 * max(n.y, 0.0));
  let lamps = vec3f(1.0, 0.72, 0.4) * (0.2 + 0.5 * max(-n.y, 0.0) + 0.3 * (1.0 - abs(n.y))) * (0.25 + 1.1 * clump * clump);
  return albedo * (glow + lamps) * 0.95;
}
`

/**
 * A wall's windows by night from where its panes are too small to be cells (#450): one rule for the far model's faces
 * (far.ts) and for the march's own coarse cells.
 */
export const NIGHT_WALL = /* wgsl */ `
fn within(at: f32, lo: f32, hi: f32, wide: f32) -> f32 {
  return clamp((at - lo) / wide + 0.5, 0.0, 1.0) * clamp((hi - at) / wide + 0.5, 0.0, 1.0);
}
fn wallHash(p: vec2f, k: u32) -> f32 {
  var h = (u32(i32(p.x)) * 73856093u) ^ (u32(i32(p.y)) * 83492791u) ^ (k * 2654435761u);
  h = (h ^ (h >> 13u)) * 0x5bd1e995u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
const WALL_RUN = 6.0;
fn nightWall(fx: f32, fy: f32, ax: f32, ay: f32, pw: f32, y0: f32, ph: f32, seed: u32, least: f32) -> vec4f {
  let storey = floor(fy);
  let whole = wallHash(vec2f(0.0, 0.0), seed);
  let busy = max(0.16 + 0.34 * whole, least);
  let hf = wallHash(vec2f(7.0, storey), seed);
  let floorShare = min(busy * (0.2 + 2.4 * hf * hf), 0.96);
  let run = floor(fx / WALL_RUN + hf * WALL_RUN);
  let on = step(1.0 - floorShare, wallHash(vec2f(run, storey), seed + 31u));
  let hp = wallHash(vec2f(floor(fx), storey), seed + 77u);
  let own = step(0.14, hp) * (0.55 + 0.45 * fract(hp * 13.0));
  let bx = smoothstep(0.3, 0.8, ax);
  let by = smoothstep(0.3, 0.8, ay);
  let brun = max(smoothstep(0.3, 0.8, ax / WALL_RUN), by);
  let share = mix(mix(on, floorShare, brun), busy, by);
  let along = mix(within(fract(fx), 0.5 - pw * 0.5, 0.5 + pw * 0.5, ax) * own, pw * 0.67, bx);
  let up = mix(within(fract(fy), y0, y0 + ph, ay), ph, by);
  let cold = step(0.92, wallHash(vec2f(3.0, storey), seed + 5u)) * (1.0 - by);
  let tint = mix(mix(vec3f(1.0, 0.64, 0.32), vec3f(1.0, 0.82, 0.56), fract(whole * 7.0)), vec3f(0.78, 0.9, 1.0), cold);
  return vec4f(tint, along * up * share);
}
`

/**
 * Each material's own colour and how its cells differ from one another (wander), then roughness, mirror, glow,
 * and metallic (#165: steel/chrome/vehicles use GGX metallic Fresnel). Sixteen of each (32 bytes per material).
 */
export function materials(): Float32Array<ArrayBuffer> {
  const M: [string, number, number, number, number, number][] = [
    ['#000000', 0, 1, 0, 0, 0],
    ['#6b5440', 0.9, 0.95, 0, 0, 0], // earth
    ['#7d7a76', 0.8, 0.9, 0, 0, 0], // rock
    ['#5f8a3c', 0.7, 0.95, 0, 0, 0], // grass
    ['#d9c79a', 0.6, 0.95, 0, 0, 0], // sand
    ['#2f6f86', 0.15, 0.06, 0.9, 0, 0], // water
    ['#4c4e54', 0.35, 0.92, 0, 0, 0], // asphalt
    ['#a9a69f', 0.5, 0.85, 0, 0, 0], // concrete
    ['#a4553d', 0.9, 0.9, 0, 0, 0], // brick
    ['#cfc6b4', 0.3, 0.9, 0, 0, 0], // plaster
    ['#b98a5a', 0.7, 0.75, 0, 0, 0], // wood
    ['#9fc3d6', 0.1, 0.05, 0.75, 0, 0], // glass
    ['#8f959c', 0.25, 0.38, 0, 0, 0.24], // steel: painted/structural steel keeps diffuse fill; bare/polished chrome boosts in march-shade.ts
    ['#4f8a3a', 1.2, 0.95, 0, 0, 0], // leaves
    ['#4a4744', 0.6, 0.95, 0, 0, 0], // roofing
    ['#ffe2a8', 0.05, 0.45, 0, 1, 0.15], // lamp
  ]
  const out = new Float32Array(16 * 8)
  M.forEach(([hex, wander, rough, mirror, glow, metallic], i) => {
    for (let c = 0; c < 3; c++) out[i * 8 + c] = (parseInt(hex.slice(1 + c * 2, 3 + c * 2), 16) / 255) ** 2.2
    out.set([wander, rough, mirror, glow, metallic], i * 8 + 3)
  })
  return out
}

/** The view, the boxes and the sun's maps as the shaders are told them. */
export const GLOBALS = /* wgsl */ `
struct Level {
  boxMin: vec3f, scale: f32,
  boxSize: vec3f, roof: f32,
  wrap: vec3u, pad1: u32,
  cells: vec3i, pad2: i32,
  roofs: vec4f,
}
struct Globals {
  eye: vec3f, tanHalf: f32,
  right: vec3f, aspect: f32,
  up: vec3f, time: f32,
  forward: vec3f, levels: u32,
  sun: vec3f, flags: u32,
  res: vec2f, most: u32, sea: f32,
  pixel: f32, detail: f32, day: f32, low: f32,
  sunU: vec3f, sunFar: f32,
  sunV: vec3f, sunMaps: u32,
  level: array<Level, ${MAX_LEVELS}>,
  sunLevel: array<SunLevel, ${MAX_LEVELS}>,
  lightSun: vec4f, lightFill: vec4f, skyZenith: vec4f, skyHorizon: vec4f, skyHorizonSun: vec4f, cloudTint: vec4f, cloudTintSun: vec4f,
  weather: vec4f,
  starts: vec4f,
  air: vec4f,
  fog: vec4f,
  fogTint: vec4f,
  beacon: array<Beacon, 8>,
  moon: vec4f,
  portal: vec4f,
  neon: array<Neon, ${NEON_LIGHTS}>,
  // x: visibleSkyGain, y: reflectedSkyGain, z: skyShGain, w: hazeGain (#1042).
  skyGain: vec4f,
}
struct Beacon { at: vec4f, span: vec4f, colour: vec4f, more: vec4f }
struct Neon { base: vec4f, cyan: vec4f, red: vec4f, top: vec4f, chase: vec4u }
struct SunLevel { base: vec2f, pad: vec2f, drawn0: vec4u, drawn1: vec4u }
`

/**
 * The window screen (#450, eggs.ts): a small picture the city's lit windows show, as if every pane were a pixel of
 * one screen the size of the view.
 */
export const SCREEN = /* wgsl */ `
fn screenAt(uv: vec2f) -> vec4f {
  if (g.air.z <= 0.0 || any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0))) { return vec4f(0.0); }
  return textureLoad(screen, vec2i(uv * vec2f(textureDimensions(screen))), 0) * g.air.z;
}
`
/** The window screen's size, texels. */
export const SCREEN_SIZE = [256, 144] as const

const THIN = (1 / 280).toFixed(6)
/** A quick number for a place on a plane, and a smooth noise of them: the clouds', the fog's (FOG) and the far model's fog. */
export const NOISE = /* wgsl */ `
fn hash2i(c: vec2i) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 83492791u);
  h = (h ^ (h >> 13u)) * 0x5bd1e995u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
fn noise2(p: vec2f) -> f32 {
  let i0 = vec2i(floor(p)) & vec2i(2047);
  let i1 = (i0 + vec2i(1)) & vec2i(2047);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash2i(i0), hash2i(vec2i(i1.x, i0.y)), u.x), mix(hash2i(vec2i(i0.x, i1.y)), hash2i(i1), u.x), u.y);
}
`
export const FOG = /* wgsl */ `
fn fogged(rd: vec3f, dist: f32) -> vec2f {
  var t0 = 0.0;
  var t1 = dist;
  let ax = vec2f(g.fog.w, g.fogTint.a);
  if (abs(rd.x) > 1e-5) {
    var meet = (g.fog.z - g.eye.x) / rd.x;
    let z = (g.eye.z + rd.z * meet + ax.y) * 0.00035;
    meet = (g.fog.z + (noise2(vec2f(z, g.time * 0.01)) - 0.5) * 2400.0 - g.eye.x) / rd.x;
    if (rd.x > 0.0) { t1 = min(t1, meet); } else { t0 = max(t0, meet); }
  } else if (g.eye.x > g.fog.z) { return vec2f(0.0); }
  if (t1 <= t0) { return vec2f(0.0); }
  var top = g.sea + g.fog.y;
  var lump = 0.5;
  if (abs(rd.y) > 1e-4) {
    let at = (g.eye.xz + rd.xz * clamp((top - g.eye.y) / rd.y, 0.0, 2e5) + ax) * 0.0006 + vec2f(g.time * 0.006, g.time * 0.002);
    lump = noise2(at) * 0.7 + noise2(at * 3.1) * 0.3;
    top += (lump - 0.5) * 700.0;
  }
  let ya = g.eye.y + rd.y * t0;
  let yb = g.eye.y + rd.y * t1;
  let span = t1 - t0;
  var under = 0.0;
  if (abs(yb - ya) < 0.01) { under = select(0.0, span, ya < top); }
  else {
    let c = clamp((top - ya) / (yb - ya), 0.0, 1.0);
    under = span * select(1.0 - c, c, yb > ya);
    if (ya < top && yb < top) { under = span; }
    if (ya >= top && yb >= top) { under = 0.0; }
  }
  let y1 = max(ya, top) - top;
  let y2 = max(yb, top) - top;
  let e1 = exp(-y1 * ${THIN});
  var over = (span - under) * e1;
  if (abs(y2 - y1) > 0.5) { over = (span - under) * (e1 - exp(-y2 * ${THIN})) / ((y2 - y1) * ${THIN}); }
  return vec2f(1.0 - exp(-min(g.fog.x * (under + over), 30.0)), lump);
}
fn inFog(col: vec3f, rd: vec3f, dist: f32) -> vec3f {
  let fog = fogged(rd, dist);
  let over = smoothstep(0.0, 600.0, g.eye.y - g.sea - g.fog.y);
  return mix(col, g.fogTint.rgb * (1.0 + over * (0.08 + 0.36 * (fog.y - 0.35))), fog.x);
}
`

export const sunlitText = (marks: boolean) => /* wgsl */ `
fn sunlit(p: vec3f, n: vec3f, level: u32) -> f32 {
  let pU = dot(p, g.sunU);
  let pV = dot(p, g.sunV);
  let pS = dot(p, g.sun) + g.sunFar;
  let nU = dot(n, g.sunU);
  let nV = dot(n, g.sunV);
  let nS = dot(n, g.sun);
  let eU = dot(g.eye, g.sunU);
  let eV = dot(g.eye, g.sunV);
  for (var L = level; L < g.levels; L++) {
    let scale = g.level[L].scale;
    let uv = vec2f(pU * scale + 0.6 * nU, pV * scale + 0.6 * nV);
    let eye = vec2f(eU * scale, eV * scale);
    if (any(abs(uv - eye) > vec2f(${SUN_AROUND * SUN_TILE - 2}.0))) { continue; }
    let sl = g.sunLevel[L];
    let wrap = vec2i(${SUN_SIDE - 1});
    let at = (vec2i(floor(uv + sl.base)) + ${SUN_SIDE}) & wrap;
    let tile = u32(at.x >> ${Math.log2(SUN_TILE)}u) + ${SUN_SIDE / SUN_TILE}u * u32(at.y >> ${Math.log2(SUN_TILE)}u);
    let word = select(sl.drawn0, sl.drawn1, (tile >> 5u) >= 4u)[(tile >> 5u) & 3u];
    if (((word >> (tile & 31u)) & 1u) == 0u) { continue; }
    let d = pS + (0.6 * nS + 0.35) / scale;
    let between = uv + sl.base - 0.5;
    let low = vec2i(floor(between)) + ${SUN_SIDE};
    let f = fract(between);
${marks ? `    let r00 = textureLoad(sunMap, low & wrap, L, 0).r;
    let r10 = textureLoad(sunMap, (low + vec2i(1, 0)) & wrap, L, 0).r;
    let r01 = textureLoad(sunMap, (low + vec2i(0, 1)) & wrap, L, 0).r;
    let r11 = textureLoad(sunMap, (low + vec2i(1, 1)) & wrap, L, 0).r;
    if (((((bitcast<u32>(r00) & u32(d < r00)) | (bitcast<u32>(r10) & u32(d < r10)) | (bitcast<u32>(r01) & u32(d < r01)) | (bitcast<u32>(r11) & u32(d < r11)))) & 1u) != 0u) { return -2.0; }
    let s00 = step(r00, d);
    let s10 = step(r10, d);
    let s01 = step(r01, d);
    let s11 = step(r11, d);
` : `    let s00 = step(textureLoad(sunMap, low & wrap, L, 0).r, d);
    let s10 = step(textureLoad(sunMap, (low + vec2i(1, 0)) & wrap, L, 0).r, d);
    let s01 = step(textureLoad(sunMap, (low + vec2i(0, 1)) & wrap, L, 0).r, d);
    let s11 = step(textureLoad(sunMap, (low + vec2i(1, 1)) & wrap, L, 0).r, d);
`}    return mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
  }
  return -1.0;
}
`
export const SUNLIT = sunlitText(false)

/** Glass (#163), for the world and for bodies: transmission tint and grazing reflection strength. */
export const GLASS = /* wgsl */ `
${glassClassWgsl(STYLE_C && SHOP_WINDOWS)}${UPPER_WINDOW_SEED_WGSL}fn glassTint(kind: u32, thick: f32) -> vec3f {
  let ci = (kind >> 8u) & 255u;
  var base = looks.material[11].colour;
  if (ci != 0u && ci < ${UPPER_WINDOW_CI_MIN}u) { base = looks.palette[ci].rgb; }
  let hue = base / max(max(base.r, base.g), max(base.b, 0.001));
  return pow(mix(vec3f(1.0), hue, 0.25), vec3f(thick));
}
fn glassMirror(rd: vec3f, n: vec3f) -> f32 {
  let facing = 1.0 - clamp(dot(-rd, n), 0.0, 1.0);
  let f2 = facing * facing;
  return looks.material[11].mirror * (0.08 + 0.92 * f2 * f2 * facing);
}
// The short return faces of a stepped display pane are part of one sheet.
// Keep them transmissive in both the visibility and shading passes.
fn sashMirror(kind: u32, rd: vec3f, n: vec3f) -> f32 {
  let mirror = glassMirror(rd, n);
  return select(mirror, min(mirror, 0.12), displayPane(kind));
}
`

/** Where the far model takes over from the cells at a point p (far.ts), the same for both. */
export const HANDOVER = /* wgsl */ `
fn bayer4x4(px: vec2f) -> f32 {
  let p = vec2u(floor(px)) & vec2u(3u);
  let idx = (p.y << 2u) | p.x;
  const M = array<f32, 16>(
     0.0,  8.0,  2.0, 10.0,
    12.0,  4.0, 14.0,  6.0,
     3.0, 11.0,  1.0,  9.0,
    15.0,  7.0, 13.0,  5.0,
  );
  return (M[idx] + 0.5) * (1.0 / 16.0);
}
fn handoverIgn(px: vec2f) -> f32 {
  return bayer4x4(px);
}
fn ditherReach(reach: f32, px: vec2f) -> f32 {
  // Zero-cost 4x4 Bayer screen-door cross-fade over a ~20 m (200 cells total: +/-100 cells) band (#1613).
  let band = select(0.0, min(100.0, reach * 0.05), reach >= 500.0);
  return reach + (bayer4x4(px) - 0.5) * 2.0 * band;
}
fn inWedge(p: vec3f, wedge: vec4f, bear: vec4f) -> bool {
  let d = p.xz - wedge.xy;
  let b = atan2(d.x, -d.y);
  let bearing = select(b, b + 6.2831853, b < 0.0);
  return wedge.z > 0.0 && bearing > bear.x && bearing < bear.y && dot(d, d) < wedge.z * wedge.z;
}
fn kept(p: vec3f, k0: vec4f, k1: vec4f) -> bool {
  return k1.w > 0.0 && all(p >= k0.xyz) && all(p <= k1.xyz);
}
fn reachAt(p: vec3f, reach: f32, wedge: vec4f, bear: vec4f, k0: vec4f, k1: vec4f) -> f32 {
  return select(reach, min(reach, wedge.w), inWedge(p, wedge, bear) && !kept(p, k0, k1));
}
`

/** Boxes the world was changed in that stay the cells' at any distance (far.ts `edited`): at most this many. */
export const EDITS = 8
export const EDITED = (boxes: string) => /* wgsl */ `
fn edited(p: vec3f) -> bool {
  var hit = false;
  for (var i = 0u; i < ${EDITS}u; i++) {
    let lo = ${boxes}[2u * i];
    let hi = ${boxes}[2u * i + 1u];
    hit = hit || (hi.w > 0.0 && all(p >= lo.xyz) && all(p < hi.xyz));
  }
  return hit;
}
`

/** The sky's own colour along a look, and what the air between does to a thing seen far off. */
export const AIR = /* wgsl */ `
fn skyBaseRaw(rd: vec3f) -> vec3f {
  let up = clamp(rd.y, 0.0, 1.0);
  var horizon = g.skyHorizon.rgb;
  if (g.low > 0.0) {
    let sunward = max(dot(normalize(rd.xz + vec2f(0.0001, 0.0)), vec2f(g.skyHorizonSun.a, g.cloudTint.a)), 0.0);
    horizon = mix(horizon, g.skyHorizonSun.rgb, sunward * sunward);
  }
  var col = mix(horizon, g.skyZenith.rgb, pow(up, g.skyZenith.a));
  let toward = max(dot(rd, g.sun), 0.0);
  let t3 = toward * toward * toward;
  col += g.lightSun.rgb * vec3f(1.0, 0.8, 0.56) * (t3 * t3 * 0.22 + t3 * g.skyHorizon.a);
  return mix(col, horizon * 0.94, clamp(-rd.y * 6.0, 0.0, 1.0));
}
fn skyBase(rd: vec3f) -> vec3f { return skyBaseRaw(rd) * g.skyGain.x; }
fn haze(rd: vec3f, dist: f32) -> f32 {
  let low = (g.eye.y - g.sea) / 12000.0;
  let rise = rd.y * dist / 12000.0;
  var thick = exp(-max(low, 0.0));
  if (abs(rise) > 0.01) { thick *= (1.0 - exp(-rise)) / rise; }
  return 1.0 - exp(-dist * 0.00003 * g.air.x * thick);
}
fn hazeColour(rd: vec3f) -> vec3f { return skyBaseRaw(vec3f(rd.x, max(rd.y, 0.02) * 0.3, rd.z)) * (1.6 * g.skyGain.w); }
fn air(col: vec3f, rd: vec3f, dist: f32) -> vec3f { return mix(col, hazeColour(rd), haze(rd, dist)); }
`

/**
 * Energy-Conserving GGX Metallic/Roughness PBR lighting model (#165), shared by the world, bodies, people, and far model.
 * Keeps the exact 8-argument `shade(...)` signature (metallic = 0) and exposes `shadePbr(..., metallic)` for metallic materials.
 */
// Style C night lift (#1117): ambient added after the GI mix, at full night only (the same weight as colours(): 1 at day 0,
// 0 from day 0.35). Where GI is on, the ambient is max(GI, floor), so the sky fill alone left the road between the lamps near
// black. It falls off as the paint gets lighter (1 / (1 + NIGHT_LIFT_FALLOFF x albedo luminance squared)): dark paint (the
// road, a dark car) keeps most of it and pale walls almost none, so an even lift cannot turn white walls to daylight. A surface that never sets nightAlbedo (the street's mesh car) takes the whole lift.
// It is indigo, not grey (green holds the luminance the street floors read, blue carries the tint): an even grey lift made a
// clear night read as overcast dusk, with pale walls brighter than the lamp pools.
// Round 3: the lift also follows how open the face is to the sky and the street (`giOpenness`, 1 where GI is off), down to
// NIGHT_LIFT_SHELTERED of it under an awning, in a bay or a sealed room. An even lift lit the red corner building as
// brightly under its awning as on its upper floors, so its bays read flat.
// Round 4 (Ally, Wave 6A): the lift is cobalt (less red: on pale paint the red in it read lavender) and follows the face:
// NIGHT_LIFT_UP on faces that look up (the road between the lamps keeps its floor while the fill is dimmed), NIGHT_LIFT_WALL
// on walls, so the facades' light comes from the street glow (style.ts NIGHT_GLOW, `nightGlowW` set by the march for its
// own cells; 0, none, for every other surface) rather than one even wash.
// Without the GI (gi=0, the Medium preset) the open sky's fill reached every wall unoccluded: walls 79 and lavender 0.36 on
// the Ally. At full night the no-GI ambient keeps NIGHT_NO_GI_SKY of the sky fill, about what the GI gathers on a street; the
// cut is in the ambient the GI fades back to, so there is no step where the GI's range ends.
// Round 5 (Ally, Wave 6B-1): in rain the glow is stronger on the lower storeys and reaches every storey with a floor and the
// lit rooms' spill (`nightGlowW.y`, style.ts NIGHT_RAIN_*), all by the rain amount, so the clear night keeps round 4's values,
// and only on red-dominant paint (`nightRed`: brick, red paint; none on concrete, stone or steel), because the amber on a grey
// wall under the cobalt lift sums to the near-white the rain night's neutral and lavender checks fail.
// Without ?style=c the shader text is unchanged.
export const NIGHT_LIFT = [0.42, 0.66, 1.25] as const
export const NIGHT_LIFT_FALLOFF = 40
const NIGHT_LIFT_SHELTERED = 0.3
const NIGHT_LIFT_UP = 1.4
const NIGHT_LIFT_WALL = 0.9
const NIGHT_NO_GI_SKY = 0.8
const lightWgsl = (useF16: boolean) => /* wgsl */ `
${STYLE_C ? `var<private> nightAlbedo: f32 = 0.0;
var<private> nightGlowW: vec2f = vec2f(0.0);
var<private> nightRed: f32 = 0.0;
// Limit the warm diffuse bounce on already saturated paint. The street glow
// was tuned on dark brick, which can take much more amber than bright lacquer.
var<private> nightPaint: f32 = 0.0;
fn nightT2() -> f32 { let t = clamp(1.0 - g.day / 0.35, 0.0, 1.0); return t * t; }
fn nightLift(open: f32, ny: f32) -> vec3f { return vec3f(${NIGHT_LIFT.map((v) => v.toFixed(3)).join(', ')}) * (nightT2() * mix(${NIGHT_LIFT_WALL.toFixed(2)}, ${NIGHT_LIFT_UP.toFixed(2)}, clamp(ny, 0.0, 1.0)) * mix(${NIGHT_LIFT_SHELTERED.toFixed(2)}, 1.0, open) / (1.0 + ${NIGHT_LIFT_FALLOFF.toFixed(1)} * nightAlbedo * nightAlbedo)); }
fn nightGlow(ny: f32) -> vec3f { let rain = clamp(g.weather.x, 0.0, 1.0); return vec3f(${NIGHT_GLOW.map((v) => v.toFixed(3)).join(', ')}) * (nightT2() * (nightGlowW.x * (1.0 + ${NIGHT_RAIN_GLOW.toFixed(2)} * rain * nightRed) + nightGlowW.y * rain * nightRed) * (1.0 - nightPaint * smoothstep(0.0,0.8,rain)) * (1.0 - clamp(ny, 0.0, 1.0)) * (1.0 - smoothstep(${NIGHT_GLOW_PALE.map((v) => v.toFixed(2)).join(', ')}, nightAlbedo)) / (1.0 + ${NIGHT_LIFT_FALLOFF.toFixed(1)} * nightAlbedo * nightAlbedo)); }
fn nightNoGiSky() -> f32 { return 1.0 - ${(1 - NIGHT_NO_GI_SKY).toFixed(2)} * nightT2(); }
` : ''}const ROOM_LIGHT = 1.6;
// The light of the night sky and the town's glow on a face (#255), the one rule for both precisions. The bodies, the
// people and the far model are shaded in f32 and the world in f16 where the GPU has it: when the f32 copy was 13 times
// the f16 one, with a lift of the paint's own colour for anything of low luminance, a red car shone flat red by night
// beside the street it stood on.
fn nightFill(ndv: f32) -> vec3f { return vec3f(0.062, 0.074, 0.100) * g.weather.z * (0.55 + 0.45 * ndv); }
var<private> roomLit: f32 = 1.0;
var<private> skyLit: f32 = 1.0;
var<private> giOverride: vec4f = vec4f(0.0);
// Directional L2 sky SH irradiance (linear, scaled to skylight luminance) set by march-shade when skyLut is active (#810).
var<private> skyShIrr: vec4f = vec4f(0.0);
// Where the voxel GI is on (giOverride.a > 0) it is the ambient: a room it finds sealed is dark but readable. Its floor
// is the brighter of nightFill and GI_FLOOR (linear irradiance), not a third of the outdoors' ambient with the room light
// in it, which lit every closed room like a shaded street (#407). Taking max (not sum) keeps night sealed rooms from
// inflating above nightFill. ROOM_LIGHT (the guess at light through windows the march cannot see) stays out of it: the GI
// sees the windows.
const GI_FLOOR = 0.042;
// How open to the sky GI finds a point: what it gathers over what the open sky would give there. Twice the ratio, so that
// a face GI sees half as bright as the sky model still mirrors the whole sky; a sealed room (giOverride.rgb == 0) mirrors
// none of it at day or night. 1 where GI is off.
fn giOpenness(outdoor: vec3f, ndv: f32) -> f32 {
  if (giOverride.a <= 0.001) { return 1.0; }
  let lum = vec3f(0.2126, 0.7152, 0.0722);
  let open = clamp(2.0 * dot(giOverride.rgb, lum) / max(dot(outdoor, lum), 1e-3), 0.0, 1.0);
  return mix(1.0, open, giOverride.a);
}
// The light a face takes from all about it, besides the sun (f32): the sky over it, the bounce off the street, the room
// light a shaded face gets, the night's fill and the GI where it is on. \`outdoor\` is the open-air part GI's openness is
// measured against. One rule for every f32 surface (the pieces, the people, the far model, the street's mesh car #948);
// the f16 world below keeps its own precision copy of the same lines.
struct AmbientLight { outdoor: vec3f, irrad: vec3f }
fn ambientLight(n: vec3f, ndv: f32, sun: vec3f, direct: f32) -> AmbientLight {
  let above = 0.5 + 0.5 * n.y;
  let roomMask = 1.0 - smoothstep(0.0, 0.15, direct);
  let bounceW = (0.6 - 0.4 * n.y) * (0.5 + 0.5 * max(-dot(n, sun), 0.0)) * g.lightSun.a;
  let skylightBase = mix(vec3f(0.12, 0.118, 0.115) * g.lightFill.a, g.lightFill.rgb, above);
  let skylight = select(skylightBase, mix(skylightBase, skyShIrr.rgb, skyShIrr.a), skyShIrr.a > 0.001);
  let goldenBounce = mix(vec3f(0.24, 0.20, 0.15), g.lightSun.rgb * vec3f(0.34, 0.26, 0.17), g.low * g.day);
  let bounce = goldenBounce * bounceW;
  let room = g.lightSun.rgb * g.lightSun.a * g.weather.w * roomLit * ROOM_LIGHT * roomMask;
  let outAmb = (skylight + bounce) * skyLit;
  let nf = nightFill(ndv);
  let baseAmb = outAmb${STYLE_C ? ' * nightNoGiSky()' : ''} + room + nf;
  let ambIrrad = select(baseAmb, mix(baseAmb, max(giOverride.rgb, max(nf, vec3f(GI_FLOOR))), giOverride.a), giOverride.a > 0.001);
  return AmbientLight(outAmb, ambIrrad${STYLE_C ? ' + nightLift(giOpenness(outAmb, ndv), n.y) + nightGlow(n.y)' : ''});
}
fn shadePbrAo(albedo: vec3f, n: vec3f, rd: vec3f, sun: vec3f, direct: f32, directOpen: f32, ambientAo: vec3f, specAo: f32, rough: f32, glow: f32, metallic: f32) -> vec3f {${STYLE_C ? '\n  nightAlbedo = dot(max(albedo, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722)); nightRed = smoothstep(0.35, 0.6, (albedo.r - max(albedo.g, albedo.b)) / max(albedo.r, 1e-4)); nightPaint = 0.88 * nightRed * smoothstep(0.18, 0.43, albedo.r); ' : ''}
  let r = clamp(rough, 0.045, 1.0);
  let v = -rd;
  let ndv = max(dot(n, v), 0.001);
  // Rough dielectrics (earth, sand, grass, brick) scatter ambient via skylight/bounce rather than mirror IBL;
  // metallics and smooth dielectrics retain full GGX specular & hemisphere environment reflection.
  let specEnergy = mix(1.0 - 0.78 * r * r, 1.0, metallic);
  ${useF16 ? `let alb = vec3<f16>(min(max(albedo, vec3f(0.0)), vec3f(60000.0)));
  let met = f16(clamp(metallic, 0.0, 1.0));
  let f0 = mix(vec3<f16>(0.04h), alb, met);
  let sunCol = vec3<f16>(min(max(g.lightSun.rgb, vec3f(0.0)), vec3f(60000.0)));
  var directLit = vec3<f16>(0.0h);
  if (direct > 0.0) {
    let a = r * r;
    let a2 = a * a;
    let hRaw = sun + v;
    let hLen2 = dot(hRaw, hRaw);
    let hv = select(vec3f(0.0), hRaw * inverseSqrt(max(hLen2, 1e-10)), hLen2 > 1e-10);
    let ndh = max(dot(n, hv), 0.0);
    let vdh = max(dot(v, hv), 0.0);
    let ndl = max(dot(n, sun), 0.001);
    // Trowbridge-Reitz GGX NDF + Height-Correlated Smith-GGX Visibility (f32 for denominator precision).
    let dDen = ndh * ndh * (a2 - 1.0) + 1.0;
    let D = a2 / max(3.14159265 * dDen * dDen, 1e-5);
    let gv = ndl * sqrt(ndv * ndv * (1.0 - a2) + a2);
    let gl = ndv * sqrt(ndl * ndl * (1.0 - a2) + a2);
    let Vis = 0.5 / max(gv + gl, 1e-4);
    let dv = min(D * Vis, 16.0);
    let omVdh = 1.0 - vdh;
    let omVdh2 = omVdh * omVdh;
    let omVdh5 = omVdh2 * omVdh2 * omVdh;
    let F = f0 + (vec3<f16>(1.0h) - f0) * f16(omVdh5);
    let kD = (vec3<f16>(1.0h) - F * f16(specEnergy)) * (1.0h - met);
    let openH = f16(directOpen);
    directLit = sunCol * f16(direct * 3.6) * (kD * alb * (0.75h + 0.25h * openH) + F * f16(dv * 3.14159265 * specEnergy) * (0.65h + 0.35h * openH));
  }
  let fillCol = vec3<f16>(min(max(g.lightFill.rgb, vec3f(0.0)), vec3f(60000.0)));
  let above = 0.5 + 0.5 * n.y;
  let roomMask = 1.0 - smoothstep(0.0, 0.15, direct);
  let bounceW = (0.6 - 0.4 * n.y) * (0.5 + 0.5 * max(-dot(n, sun), 0.0)) * g.lightSun.a;
  let skylightBase = mix(vec3<f16>(0.12h, 0.118h, 0.115h) * f16(g.lightFill.a), fillCol, f16(above));
  let skylight = select(skylightBase, mix(skylightBase, vec3<f16>(min(max(skyShIrr.rgb, vec3f(0.0)), vec3f(60000.0))), f16(skyShIrr.a)), skyShIrr.a > 0.001);
  let goldenBounce = mix(vec3<f16>(0.24h, 0.20h, 0.15h), sunCol * vec3<f16>(0.34h, 0.26h, 0.17h), f16(g.low * g.day));
  let bounce = goldenBounce * f16(bounceW);
  let room = sunCol * f16(g.lightSun.a * g.weather.w * roomLit * ROOM_LIGHT * roomMask);
  let outAmb = (skylight + bounce) * f16(skyLit);
  let nf = nightFill(ndv);
  let baseAmb = outAmb${STYLE_C ? ' * f16(nightNoGiSky())' : ''} + room + vec3<f16>(nf);
  let giRgbH = vec3<f16>(min(max(giOverride.rgb, vec3f(0.0)), vec3f(60000.0)));
  let giFloor = vec3<f16>(max(nf, vec3f(GI_FLOOR)));
  let giOpen = giOpenness(vec3f(outAmb), ndv);
  let ambIrrad = select(baseAmb, mix(baseAmb, max(giRgbH, giFloor), f16(giOverride.a)), giOverride.a > 0.001)${STYLE_C ? ' + vec3<f16>(nightLift(giOpen, n.y) + nightGlow(n.y))' : ''};
  let omNdv = 1.0 - ndv;
  let omNdv2 = omNdv * omNdv;
  let omNdv5 = omNdv2 * omNdv2 * omNdv;
  let omR = 1.0 - r;
  let envWeight = mix(omR * omR * omR, 0.35 + 0.65 * omR, metallic) * skyLit;
  let refl = reflect(rd, n);
  let envSky = mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(max(refl.y, 0.0), max(g.skyZenith.a, 0.25))) * g.skyGain.y;
  let envUp = smoothstep(-0.65, 0.65, refl.y);
  let fEnv = f0 + (max(vec3<f16>(f16(1.0 - r)), f0) - f0) * f16(omNdv5);
  let kDEnv = (vec3<f16>(1.0h) - fEnv * f16(mix(1.0 - r, 1.0, metallic))) * (1.0h - met);
  let envGround = fillCol * 0.55h + vec3<f16>(0.14h, 0.145h, 0.155h) * f16(g.lightFill.a * 0.35 + g.lightSun.a * 0.95);
  let envSkyH = vec3<f16>(min(max(envSky, vec3f(0.0)), vec3f(60000.0)));
  let envSpec = mix(envGround, mix(fillCol, envSkyH, f16(1.0 - r * 0.75)), f16(envUp)) * fEnv * f16(envWeight * giOpen);
  let ambientLit = alb * kDEnv * ambIrrad * vec3<f16>(min(max(ambientAo, vec3f(0.0)), vec3f(60000.0))) + envSpec * f16(specAo);
  return vec3f(directLit + ambientLit + alb * f16(glow * 3.2));` : `let f0 = mix(vec3f(0.04), albedo, metallic);
  var directLit = vec3f(0.0);
  if (direct > 0.0) {
    let a = r * r;
    let a2 = a * a;
    let hRaw = sun + v;
    let hLen2 = dot(hRaw, hRaw);
    let hv = select(vec3f(0.0), hRaw * inverseSqrt(max(hLen2, 1e-10)), hLen2 > 1e-10);
    let ndh = max(dot(n, hv), 0.0);
    let vdh = max(dot(v, hv), 0.0);
    let ndl = max(dot(n, sun), 0.001);
    let dDen = ndh * ndh * (a2 - 1.0) + 1.0;
    let D = a2 / max(3.14159265 * dDen * dDen, 1e-5);
    let gv = ndl * sqrt(ndv * ndv * (1.0 - a2) + a2);
    let gl = ndv * sqrt(ndl * ndl * (1.0 - a2) + a2);
    let Vis = 0.5 / max(gv + gl, 1e-4);
    let dv = min(D * Vis, 16.0);
    let omVdh = 1.0 - vdh;
    let omVdh2 = omVdh * omVdh;
    let omVdh5 = omVdh2 * omVdh2 * omVdh;
    let F = f0 + (vec3f(1.0) - f0) * omVdh5;
    let kD = (vec3f(1.0) - F * specEnergy) * (1.0 - metallic);
    let SUN_LIGHT = g.lightSun.rgb;
    directLit = SUN_LIGHT * direct * 3.6 * (kD * albedo * (0.75 + 0.25 * directOpen) + F * (dv * 3.14159265 * specEnergy) * (0.65 + 0.35 * directOpen));
  }
  let amb = ambientLight(n, ndv, sun, direct);
  let ambIrrad = amb.irrad;
  let giOpen = giOpenness(amb.outdoor, ndv);
  let omNdv = 1.0 - ndv;
  let omNdv2 = omNdv * omNdv;
  let omNdv5 = omNdv2 * omNdv2 * omNdv;
  let omR = 1.0 - r;
  let envWeight = mix(omR * omR * omR, 0.35 + 0.65 * omR, metallic) * skyLit;
  let refl = reflect(rd, n);
  let envSky = mix(g.skyHorizon.rgb, g.skyZenith.rgb, pow(max(refl.y, 0.0), max(g.skyZenith.a, 0.25))) * g.skyGain.y;
  let envUp = smoothstep(-0.65, 0.65, refl.y);
  let fEnv = f0 + (max(vec3f(1.0 - r), f0) - f0) * omNdv5;
  let kDEnv = (vec3f(1.0) - fEnv * mix(1.0 - r, 1.0, metallic)) * (1.0 - metallic);
  let envGround = g.lightFill.rgb * 0.55 + vec3f(0.14, 0.145, 0.155) * (g.lightFill.a * 0.35 + g.lightSun.a * 0.95);
  let envSpec = mix(envGround, mix(g.lightFill.rgb, envSky, 1.0 - r * 0.75), envUp) * fEnv * envWeight * giOpen;
  let ambientLit = albedo * kDEnv * ambIrrad * ambientAo + envSpec * specAo;
  return directLit + ambientLit + albedo * glow * 3.2;`}
}
fn shadePbr(albedo: vec3f, n: vec3f, rd: vec3f, sun: vec3f, direct: f32, open: f32, rough: f32, glow: f32, metallic: f32) -> vec3f {
  return shadePbrAo(albedo, n, rd, sun, direct, open, vec3f(open), open, rough, glow, metallic);
}
fn shade(albedo: vec3f, n: vec3f, rd: vec3f, sun: vec3f, direct: f32, open: f32, rough: f32, glow: f32) -> vec3f {
  return shadePbr(albedo, n, rd, sun, direct, open, rough, glow, 0.0);
}
`
export const LIGHT = lightWgsl(false)

/** What a face of a cell looks like: bricks, stucco, wood planks, concrete slabs, shingles, grass, and wear. */
export const PAINT = /* wgsl */ `
fn hash3i(c: vec3i, seed: u32) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u) ^ (seed * 2654435761u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
fn soft(p: vec2f, seed: u32) -> f32 {
  let i0 = vec2i(floor(p)) & vec2i(2047);
  let i1 = (i0 + vec2i(1)) & vec2i(2047);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash3i(vec3i(i0.x, i0.y, 0), seed), hash3i(vec3i(i1.x, i0.y, 0), seed), u.x), mix(hash3i(vec3i(i0.x, i1.y, 0), seed), hash3i(vec3i(i1.x, i1.y, 0), seed), u.x), u.y);
}
fn paint(kind: u32, cell: vec3i, n: vec3f, fine: f32, q: vec3f, sharp: f32) -> vec3f {
  let stuff = kind & 15u;
  let m = looks.material[stuff];
  let ci = (kind >> 8u) & 255u;
  var base = m.colour;
  if (ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u)) { base = looks.palette[ci].rgb${STYLE_C ? ` * ${styleCWallWgsl('stuff', 'ci')}` : ''}; }
  var own = 0.5;
  if (fine > 0.0) { own = hash3i(cell, 1u); }
  let blot = hash3i(cell >> vec3u(2u), 2u);
  var v = 1.0 + ((own - 0.5) * 0.4 * fine + (blot - 0.5) * 0.16) * m.wander;
  let wall = abs(n.y) < 0.5;
  var along = cell.x;
  var across = cell.z;
  if (abs(n.x) > 0.5) { along = cell.z; across = cell.x; }
  var up = cell.y;
  if (!wall) { up = cell.z; across = cell.y; }
  if (wall && min(abs(n.x), abs(n.z)) > 0.02) { across = 0; }
  var fa = q.x;
  var fu = q.y;
  if (abs(n.x) > 0.5) { fa = q.z; }
  if (!wall) { fu = q.z; }
  let lines = clamp((sharp - 2.0) / 4.0, 0.0, 1.0) * fine;
  let grain = clamp((sharp - 4.0) / 6.0, 0.0, 1.0) * fine;
  var speck = 0.0;
  if (grain > 0.0) {
    let sub = vec2u(clamp(vec2f(fa, fu) * 4.0, vec2f(0.0), vec2f(3.0)));
    speck = hash3i(cell, 40u + sub.x + 4u * sub.y) - 0.5;
  }
  var over = vec4f(0.0);
  if ((kind & 16u) != 0u) { return base * max(0.88 + (own - 0.5) * 0.34 * fine + (blot - 0.5) * 0.2 + speck * 0.24 * grain, 0.2); }
  let on = vec2f(f32(along), f32(up)) + vec2f(fa, fu) * fine;
  var worn = 0.0;
  if (stuff == 8u || stuff == 9u || stuff == 7u || stuff == 14u || stuff == 6u || stuff == 1u || stuff == 3u) {
    worn = (soft(on / 16.0 + vec2f(f32(across >> 3u) * 7.3, 0.0), 3u) - 0.5) * 1.5;
  }
  if (stuff == 8u) {
    let brick = vec3i((along + (up & 1)) >> 1u, up, across);
    let shade = hash3i(brick, 4u);
    v = 1.0 + ((shade - 0.5) * 0.44 - select(0.0, 0.22, shade > 0.9)) * fine + (own - 0.5) * 0.08 * fine + worn * 0.12 + speck * 0.1 * grain;
    if (wall) {
      let starts = ((along + (up & 1)) & 1) == 0;
      over = vec4f(0.56, 0.54, 0.5, max(step(fu, 0.17), select(0.0, step(fa, 0.11), starts)) * lines * 0.85);
    }
  } else if (stuff == 9u) {
    if (wall) {
      let lower = (up & 1) == 0;
      let course = select(0.0, 1.0, !lower && fu > 0.78);
      let fine_band = clamp((sharp - 2.0) / 2.0, 0.0, 1.0);
      v -= mix(mix(0.025, select(0.0, 0.06, lower), fine_band) * fine, course * 0.16 + ((f32(up & 1) + fu) * 0.5 - 0.5) * 0.035, lines);
    }
    v += worn * 0.11 + speck * 0.055 * grain;
  } else if (stuff == 10u) {
    var plank = vec3i(along >> 1u, across, 0);
    var run = up;
    if (!wall) { plank = vec3i(cell.z >> 1u, cell.y, 1); run = cell.x; }
    v = 1.0 + ((hash3i(plank, 5u) - 0.5) * 0.3 + (hash3i(vec3i(plank.x, plank.y, run >> 2u), 6u) - 0.5) * 0.12) * fine + (own - 0.5) * 0.06 * fine;
    var pa = fa;
    var first = (along & 1) == 0;
    if (!wall) { pa = q.z; first = (cell.z & 1) == 0; }
    if (first && pa < 0.1) { v -= 0.4 * lines; }
    v += (hash3i(vec3i(plank.x * 8 + i32(pa * 4.0) + select(4, 0, first), plank.y, run >> 3u), 12u) - 0.5) * 0.12 * grain;
  } else if (stuff == 7u) {
    if (((along & 15) == 0 || (up & 15) == 0)) {
      let joint = max(select(0.0, step(fa, 0.16), (along & 15) == 0), select(0.0, step(fu, 0.16), (up & 15) == 0));
      v -= mix(0.14 * fine, joint * 0.32, lines);
    }
    v += worn * 0.14 + speck * 0.08 * grain;
  } else if (stuff == 14u) {
    let row = select(cell.z, cell.y, wall);
    let shingle = vec3i((along + (row & 1)) >> 1u, cell.y, cell.z);
    let shade = hash3i(shingle, 7u);
    let course_lip = step(0.82, fu);
    let tab_seam = select(0.0, step(fa, 0.12), ((along + (row & 1)) & 1) == 0);
    v = 1.0 + (shade - 0.5) * 0.34 * fine + worn * 0.12 + speck * 0.1 * grain;
    v -= max(course_lip * 0.24, tab_seam * 0.18) * lines;
  } else if (stuff == 6u || stuff == 1u || stuff == 3u) {
    if (stuff == 6u) {
      v += worn * 0.18 + speck * 0.09 * grain + select(0.0, 0.12, speck > 0.46) * grain;
    } else if (stuff == 1u) {
      v += worn * 0.14 + speck * 0.16 * grain;
    } else {
      let tuft = soft(on / 5.0, 31u) - 0.5;
      base = mix(base, vec3f(0.42, 0.4, 0.12), clamp(worn * 0.55 + tuft * 0.25 + 0.14, 0.0, 0.4));
      v += tuft * 0.22 + speck * 0.24 * grain;
      if (speck > 0.3) { base = mix(base, vec3f(0.5, 0.52, 0.16), grain * 0.5); }
    }
  }
  if (stuff == 13u) { v += speck * 0.24 * grain; }
  if (stuff == 2u || stuff == 4u) { v += speck * 0.1 * grain; }
  return mix(base * max(v, 0.2), over.rgb, over.a);
}
`

/** `?autotile=0` (#226): faces drawn as their cell alone, without the trims their neighbours give them (for A/B at one camera). */
export const AUTOTILE_ON = new URLSearchParams(globalThis.location?.search ?? '').get('autotile') !== '0'
/** `?terraceSun=0` (#704): a hill's cell terraces shade the tread below each step again (march-shade.ts `terraceUpSun`), for A/B at one camera. */
export const TERRACE_SUN_ON = new URLSearchParams(globalThis.location?.search ?? '').get('terraceSun') !== '0'

/**
 * Architectural auto-tiling (#226): a face of a fine cell takes trim from the cells round it, as building blocks do,
 * at no geometry cost. Only the march's shading has `kindAt`, so this lives beside PAINT and not in it (pieces.ts
 * shares PAINT). A wall's pixel asks of the cell over it, the one under it (unless it stands on the ground), the one
 * at its foot in front, and the one beside it on its nearer side (and, where that is open, the one behind that).
 * On a wall of brick, plaster, concrete or wood:
 *   - coping or sill: open air, glass or another material over it gives a cap of stone, its top lit, a shadow line
 *     along its foot;
 *   - lintel: open air or glass under it gives a course of stone with a drip line along its foot;
 *   - plinth: ground in front of its foot gives a darker course of stone with a lit chamfer and a joint on top;
 *   - arris: an outside corner (open beside and behind that) or a window's glass beside gives a chamfered edge, so a
 *     post one cell wide is fluted on both sides;
 *   - seam: earth, grass or sand at its foot or beside it stains it with moss or dirt, feathered by noise. A paved
 *     top face (asphalt, concrete, brick, plaster) takes the same seam from terrain beside it.
 * Stone replaces a whole cell's pattern (wood keeps its own). Bands inside a cell are smoothed by a pixel's width,
 * hairlines show only where a cell is six pixels or more, and the whole fades out by two and a half pixels a cell,
 * past which no lookup is made.
 */
// (Its neighbour cells are asked through the shading's `kindNear`, march-shade.ts: one walk down the tree a block, #704.)
export const AUTOTILE = /* wgsl */ `
fn tileOpen(k: u32) -> bool { return k == 0u || (k & 15u) == 11u; }
fn tileSolid(k: u32) -> bool { return k != 0u && (k & 15u) != 5u && (k & 15u) != 11u; }
fn tileTerrain(k: u32) -> bool { let s = k & 15u; return k != 0u && (s == 1u || s == 3u || s == 4u); }
fn tileBand(x: f32, lo: f32, hi: f32, w: f32) -> f32 { return smoothstep(lo - w, lo + w, x) * (1.0 - smoothstep(hi - w, hi + w, x)); }
// What terrain leaves on a wall's foot: a stain of its hue (moss from grass, dirt from earth and sand), as a factor on the wall's own colour.
fn tileStain(k: u32) -> vec3f {
  let s = k & 15u;
  let ci = (k >> 8u) & 255u;
  var own = looks.material[s].colour;
  if (ci != 0u) { own = looks.palette[ci].rgb; }
  if (s == 3u) { own = mix(own, looks.material[1u].colour, 0.35); }
  let hue = own / max(dot(own, vec3f(0.3, 0.55, 0.15)), 0.02);
  return mix(vec3f(1.0), hue, 0.45) * 0.84;
}
// A dressing of stone (coping, sill, lintel, plinth): a pale stone of about the wall material's own lightness, its
// blocks a little different from each other, laid over the wall's pattern so no brick joint shows through it.
fn tileStone(kind: u32, block: f32) -> vec3f {
  let ci = (kind >> 8u) & 255u;
  var own = looks.material[kind & 15u].colour;
  if (ci != 0u) { own = looks.palette[ci].rgb; }
  let lum = dot(own, vec3f(0.3, 0.55, 0.15));
  return vec3f(mix(lum, 0.3, 0.55)) * vec3f(0.97, 0.94, 0.88) * (0.93 + 0.14 * hash3i(vec3i(i32(floor(block)), 0, 0), 70u));
}
fn autotile(albedo: vec3f, kind: u32, cell: vec3i, level: u32, n: vec3f, q: vec3f, sharp: f32) -> vec3f {
  let fade = clamp((sharp - 2.5) / 4.0, 0.0, 1.0);
  if (fade <= 0.0 || (kind & 80u) != 0u) { return albedo; }
  let stuff = kind & 15u;
  let structural = stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u;
  let paved = stuff == 6u || stuff == 7u || stuff == 8u || stuff == 9u;
  if (!structural && !paved) { return albedo; }
  let c = cell - g.level[level].cells;
  // Past the edge of the level's box every cell reads as air: a cell next to it would take false trim, so it takes none.
  if (any(c < vec3i(1)) || any(c >= vec3i(g.level[level].boxSize) - vec3i(1))) { return albedo; }
  let px = 1.0 / max(sharp, 1.0);
  let w = max(px * 0.7, 0.015);
  let crisp = clamp((sharp - 6.0) / 6.0, 0.0, 1.0) * fade;
  let masonry = stuff == 7u || stuff == 8u;
  let up = vec3i(0, 1, 0);
  var v = 1.0;
  var stone = 0.0;
  var block = 0.0;
  var stain = vec3f(1.0);
  var creep = 0.0;
  if (abs(n.y) < 0.5) {
    let out = vec3i(round(n));
    var t = vec3i(1, 0, 0);
    var fa = q.x;
    if (abs(n.x) > 0.5) { t = vec3i(0, 0, 1); fa = q.z; }
    let fu = q.y;
    let along = f32(dot(cell, t)) + fa;
    block = floor(along / 6.0) + f32(cell.y) * 31.0;
    let low = kindNear(c - up + out, level);
    let grounded = tileSolid(low);
    if (structural) {
      let above = kindNear(c + up, level);
      if (tileOpen(above) || ((above & 15u) != stuff && !tileTerrain(above))) {
        // Coping or sill: a stone cap, its top arris lit, a shadow line under its lip.
        stone = select(0.0, 0.8, masonry);
        v *= 1.06 + 0.07 * smoothstep(0.8 - w, 0.8 + w, fu);
        v *= 1.0 - 0.28 * crisp * (1.0 - smoothstep(0.08 - w, 0.08 + w, fu));
      } else if (!grounded && tileOpen(kindNear(c - up, level))) {
        // Lintel or soffit edge: a stone course with a drip line along its foot.
        stone = select(0.0, 0.7, masonry);
        v *= 1.0 - 0.3 * crisp * (1.0 - smoothstep(0.1 - w, 0.1 + w, fu));
      }
      if (grounded && !(stuff == 7u && (low & 15u) == 6u)) {
        // Plinth: a darker stone course on the ground, a lit chamfer and a joint along its top.
        stone = select(0.0, 0.85, masonry);
        v *= 0.84;
        v *= 1.0 + 0.16 * fade * tileBand(fu, 0.8, 0.92, w);
        v *= 1.0 - 0.25 * crisp * smoothstep(0.94 - w, 0.94 + w, fu);
      }
    }
    var side = t;
    var fs = 1.0 - fa;
    if (fa < 0.5) { side = -t; fs = fa; }
    let beside = kindNear(c + side, level);
    if (structural && tileOpen(beside)) {
      var corner = beside != 0u;
      if (!corner) { corner = !tileSolid(kindNear(c + side - out, level)); }
      if (corner) {
        // Arris: a lit chamfer on an outside corner or a window's jamb, a groove just inside it.
        v *= 1.0 + 0.1 * (1.0 - smoothstep(0.15 - w, 0.15 + w, fs));
        v *= 1.0 - 0.22 * crisp * tileBand(fs, 0.15, 0.23, w);
      }
    }
    let rough = (soft(vec2f(along / 2.5, f32(dot(cell, vec3i(n))) * 0.37), 61u) - 0.5) + (soft(vec2f(along * 1.7, fu * 1.7), 62u) - 0.5) * 0.35;
    let mottle = 0.55 + 0.45 * soft(vec2f(along * 4.0, fu * 4.0), 65u);
    if (tileTerrain(low)) {
      let reach = 0.35 + 0.7 * rough;
      creep = (1.0 - smoothstep(reach - max(w, 0.12), reach + max(w, 0.12), fu)) * mottle;
      stain = tileStain(low);
    }
    if (tileTerrain(beside)) {
      let reach = 0.25 + 0.6 * rough;
      let edge = (1.0 - smoothstep(reach - max(w, 0.12), reach + max(w, 0.12), fs)) * mottle;
      if (edge > creep) { creep = edge; stain = tileStain(beside); }
    }
  } else if (n.y > 0.5 && paved) {
    // A paved top beside terrain: the terrain's stain creeps over its edge.
    var sx = vec3i(1, 0, 0);
    var dx = 1.0 - q.x;
    if (q.x < 0.5) { sx = vec3i(-1, 0, 0); dx = q.x; }
    var sz = vec3i(0, 0, 1);
    var dz = 1.0 - q.z;
    if (q.z < 0.5) { sz = vec3i(0, 0, -1); dz = q.z; }
    let kx = kindNear(c + sx, level);
    let kz = kindNear(c + sz, level);
    let at = vec2f(f32(cell.x), f32(cell.z)) + q.xz;
    let rough = (soft(at / 2.5, 63u) - 0.5) + (soft(at * 1.7, 64u) - 0.5) * 0.35;
    let mottle = 0.55 + 0.45 * soft(at * 4.0, 66u);
    let reach = 0.3 + 0.6 * rough;
    let fw = max(w, 0.12);
    if (tileTerrain(kx)) { creep = (1.0 - smoothstep(reach - fw, reach + fw, dx)) * mottle; stain = tileStain(kx); }
    if (tileTerrain(kz)) {
      let edge = (1.0 - smoothstep(reach - fw, reach + fw, dz)) * mottle;
      if (edge > creep) { creep = edge; stain = tileStain(kz); }
    }
  }
  var col = albedo;
  if (stone > 0.0) { col = mix(albedo, tileStone(kind, block), stone * fade); }
  col *= mix(1.0, v, fade);
  return col * mix(vec3f(1.0), stain, creep * 0.85 * fade);
}
`

const TRIES = bounded(new URLSearchParams(globalThis.location?.search ?? '').get('tries'), 16, 1, 64, true)
const THROUGH_NUM = bounded(new URLSearchParams(globalThis.location?.search ?? '').get('through'), 2, 0.1, 64)
const THROUGH = THROUGH_NUM.toFixed(2)
const PANES = bounded(new URLSearchParams(globalThis.location?.search ?? '').get('panes'), 2, 1, 8, true)
const INLOOP = new URLSearchParams(globalThis.location?.search ?? '').get('walk') === 'loop'

export interface View {
  /** Where the eye is, in 10 cm world cells (#397). */
  eye: readonly [number, number, number]
  /** Where the eye is in fine cells (`eye * FINE`), exposed for inspection alongside `eye` under `?fine=1/2` (#397). */
  eyeFine?: readonly [number, number, number]
  forward: readonly [number, number, number]
  right: readonly [number, number, number]
  up: readonly [number, number, number]
  tanHalf: number
}

/** FLAT leaves corners as bright as the open: for seeing what the darkening costs. */
/** PLAIN: no skip over empty air but from node to node. Slower and never wrong: what the skips are checked against. */
/** UNDER: the eye is under the sea. The marcher sets it itself, from `under`. */
export const SHADOWS = 1, MIRRORS = 2, HEAT = 4, COUNT = 8, PICK = 16, FLAT = 32, PLAIN = 64, UNDER = 128
/** A tool's aim (`pick`): the far model takes it over only past its reach, not its wedge's (HANDOVER), so that an edit there finds the cells it changes. */
export const CELLS = 256
const FOG_THICK = 1 / 2400, FOG_TOP = 1400
export const PANES_FORMAT: GPUTextureFormat = 'rgba16float'
export const VELOCITY_FORMAT: GPUTextureFormat = 'rg16float'
export const VIS_NORMAL_FORMAT: GPUTextureFormat = 'rgba16float'
/** Tiles of the sun's maps drawn each frame. */
export const SUN_TILES_A_FRAME = 8
/** Default linear exposure multiplier applied to Sky-View & Aerial Perspective LUT radiance (#407, owned by style.ts). */
export { DEFAULT_SKY_EXPOSURE }

export interface MarcherDrawExtra {
  /** Halton(2, 3) sub-pixel jitter in render-res pixels ([-0.5, 0.5]). Defaults to [0, 0]. */
  readonly jitter?: readonly [number, number]
  /** Invalidate previous camera pose so motion vectors output exact (0, 0) on cuts/teleports. */
  readonly resetHistory?: boolean
  /** Monotonic frame counter seeding GTAO's spatio-temporal Hilbert + R2 noise (0 for deterministic checks). */
  readonly gtaoFrame?: number
  /** Optional GPU timestamp writes spanning the compute GTAO passes. */
  readonly gtaoTiming?: GtaoTimestampWrites
  /** Physically based Sky-View / Aerial Perspective LUT blend weight in [0, 1] (0 = legacy analytic sky). */
  readonly skyLutBlend?: number
  /** Unclamped physical sun unit direction for Sky-View LUT sampling. */
  readonly skySunDir?: readonly [number, number, number]
  /** Linear exposure multiplier applied to Sky-View & Aerial Perspective radiance (base exposure). */
  readonly skyExposure?: number
  /** Decoupled visible-sky gain (default `1.0`), wired into `skyBasePhys()` and analytic `skyBase()` (#1042). */
  readonly visibleSkyGain?: number
  /** Decoupled reflected-sky gain (default `1.0`), wired into `reflSkyBasePhys()` and PBR `envSky` (#1042). */
  readonly reflectedSkyGain?: number
  /** Reflected-sky whitening, 0..1 (default `0`): pulls the reflected sky's channels toward its brightest so cars keep today's pale reflection under a cobalt sky (Style C, #1051). */
  readonly reflectedSkyWhiten?: number
  /** Style C Bay water shading weight, 0..1 (default `0`, #1159). */
  readonly bayWaterStyle?: number
  /** Style C clean saturated lawn variation weight, 0..1 (default `0`, #1159). */
  readonly foliageClean?: number
  /** Decoupled diffuse sky SH irradiance exposure (`evalSkyIrradianceSH`). Defaults to `skyExposure` (#1042). */
  readonly skyShExposure?: number
  /** Decoupled aerial-perspective / haze exposure (`sampleAerialPerspective` & analytic `hazeColour`). Defaults to `skyExposure` (#1042). */
  readonly aerialExposure?: number
  /** Weather overcast desaturation amount in [0, 1] for Sky-View LUT. */
  readonly skyOvercast?: number
  /** Physical aerial perspective blend strength in [0, 1]. */
  readonly aerialStrength?: number
  /** Camera altitude above sea level in km. */
  readonly camAltKm?: number
  /** Smooth daylight factor in [0, 1] (0 at night, 1 in full day). */
  readonly dayFade?: number
  /** Suppresses legacy 2D cloud plane on open sky pixels when volumetric 3D clouds composite after `farModel.draw`. */
  readonly volCloudsActive?: boolean
  /** Enables dynamic-object directional sun shadow sampling (`@group(3)`) in `march-shade.ts`. */
  readonly dynShadowActive?: boolean
  /** Enables 512-light 3D frustum-clustered local-light shading (`@group(2)`) in `march-shade.ts`. */
  readonly clusterActive?: boolean
  /** Skips local-light evaluation in `march-shade.ts` when `localLights` is anchored to a different camera frame (e.g. sky-elevated interior room lighting). */
  readonly skipLocalLights?: boolean
  /** Suppresses legacy `inFog()` in `march-shade.ts` when 3D froxel volumetric fog composites after overlays, and zeroes the
   * bank's thickness (`g.fog.x`) so that the far model, which reads it, is not fogged a second time (#407). */
  readonly froxelFogActive?: boolean
  /** Enables live Voxel-Native 3D Clipmap GI + SVGF (`gi.ts` + `gi-world.ts`). */
  readonly giActive?: boolean
  /** Hard temporal reset for GI clipmap + SVGF history on teleports/cuts/hour jumps. */
  readonly giReset?: boolean
  /** Resets only SVGF screen-space temporal history (preserving the 3D multi-bounce clipmap cache) on blasts/edits. */
  readonly giSvgfReset?: boolean
  /** Forces full clipmap voxelization + injection (no slice amortization) e.g. right after a blast/edit. */
  readonly giForceFull?: boolean
  /** Steady-state Z-slice amortization stride for clipmap updates (`1..8`, default `4`). */
  readonly giAmortizeStride?: number
  /** Active world flames `[x, y, z, ...]` (cells) injected into GI clipmap emissive cache. */
  readonly giFlames?: Float32Array
  /** Indirect diffuse GI gain calibrated against PR #213 daylight contrast (default `0.88`). */
  readonly giGain?: number
  /** Optional GPU timestamp writes for GI cascade, trace, and SVGF (strictly matched begin/end pairs per phase). */
  readonly giTiming?: {
    readonly cascadeBegin?: GPUComputePassTimestampWrites
    readonly cascadeEnd?: GPUComputePassTimestampWrites
    readonly trace?: GPUComputePassTimestampWrites
    readonly svgfBegin?: GPUComputePassTimestampWrites
    readonly svgfEnd?: GPUComputePassTimestampWrites
  }
  /** Enables live ReSTIR-DI shadowed local-light resampling (`restir.ts`) when local lights > 0. */
  readonly restirActive?: boolean
  /** Hard temporal reset for ReSTIR-DI reservoirs on teleports/cuts/hour jumps. */
  readonly restirReset?: boolean
  /** Monotonic frame counter seeding ReSTIR-DI RNG & Vogel disk jitter. */
  readonly restirFrame?: number
  /** Seconds since the last drawn frame (not slowed): ReSTIR's temporal cap and denoise blend follow it (#662). A 60 Hz frame when left out. */
  readonly restirDt?: number
  /** Monotonic frame counter seeding 2x2 Bayer temporal rough GGX reflection accumulation. */
  readonly reflFrame?: number
  /** Optional dynamic neon/video/headlight/blast GI emitters forwarded into `WorldVoxelizer`. */
  readonly giEmitters?: readonly GiEmissiveInput[]
  /** Optional skyscraper YouTube/video quadrant radiance forwarded into `WorldVoxelizer`. */
  readonly giSkylineRadiance?: SkylineRadianceFeed | null
  /** Optional elevated flowing-water pool bounds projecting local caustics when water caustics are active. */
  readonly waterCausticsPool?: FlowingPoolBounds | null
  /** Frame delta time in seconds used to step active deferred decal lifetimes/wash-off. */
  readonly dt?: number
  /** Pure Studio Podium fast-path (#584): replaces 3D octree beam+vis+GTAO+GI+ReSTIR with analytic floor visibility. */
  readonly podiumActive?: boolean
}

export interface SkylineRadianceFeed {
  readonly radiance: SkylineQuadrantRadiance
  readonly placement: SkylineScreenPlacement
  readonly gain?: number
}

export interface PortalRenderTarget {
  readonly id: string
  readonly target: Target
  readonly view?: View
  readonly junction?: PortalJunction
  readonly camera?: CameraDescriptor
  readonly clip?: readonly [number, number, number, number]
  readonly flags?: number
  readonly theme?: LookThemeId
}

export interface GlowPresentOptions {
  readonly rain?: number
  readonly time?: number
  readonly grade?: readonly [number, number]
  readonly night?: number
  readonly tint?: readonly [number, number, number]
  readonly drive?: number
  readonly drift?: number
  readonly fx?: PostFx | null
  readonly depth?: GPUTextureView | null
  readonly portal?: PortalMask | null
  readonly look?: Partial<GlowLookInput> | null
}

export interface PhotoCaptureOptions {
  readonly view?: View
  readonly size?: readonly [number, number]
  readonly flags?: number
  readonly time?: number
  readonly config?: Partial<PhotoConfig>
  readonly extra?: MarcherDrawExtra
  readonly target?: Target
  readonly presentTo?: GPUTextureView | null
}

export interface PhotoCaptureResult {
  readonly source: GlowSource
  readonly texture: GPUTexture
  readonly look: GlowLookInput
  readonly stats: PhotoStats
  readonly photo: PhotoModePass
}

export interface AuxViewOptions {
  readonly clip?: readonly [number, number, number, number]
  readonly only?: readonly [number, number, number, number]
  readonly extra?: MarcherDrawExtra
}

export interface BufferCaptureOptions {
  readonly color?: GPUTextureView
  readonly width?: number
  readonly height?: number
  readonly includeVis0?: boolean
}

export type WaterCausticsOptions = Partial<Omit<WaterCausticsInput, 'anchor' | 'time' | 'sunDir' | 'sunColor'>>

export interface MarcherExternalPasses {
  readonly dynShadows?: DynamicShadows | null
  readonly catenaryWires?: CatenaryWires | null
  readonly skyLut?: SkyLut | null
  readonly volClouds?: VolumetricClouds | null
  readonly gi?: VoxelGIPass | null
  readonly restir?: RestirDIPass | null
  readonly glow?: GlowPass | null
  readonly taa?: TaaPass | null
  readonly froxelFog?: FroxelFogPass | null
  readonly rewind?: Rewind | null
  readonly voxelBvh?: VoxelBvh | null
  readonly decalSystem?: DecalSystem | null
  readonly sdfSculpt?: SdfSculpt | null
  readonly groundTrails?: GroundTrails | null
  readonly brickSurface?: BrickSurfacePass | null
  readonly windField?: WindFieldPass | null
}

export interface OverlayTemporal {
  readonly ndcJitter: readonly [number, number]
  readonly prevView: View | null
  readonly prevAspect: number
  readonly writeVelocity: boolean
}

export interface Marcher {
  /** The last draw used the requested glass pipeline, including any reflections. */
  readonly glassReady: boolean
  /** How many `march-shade` pipelines have been drawn with for the first time: WebKit compiles a pipeline's Metal at
   * its first draw, on the GPU process's one serial queue (#431), seconds on a phone, and the crash box keeps each (#707). */
  readonly coldShadeDraws: number
  /** Resolves once any in-flight asynchronous march, GTAO, or reflection pipeline compilations finish. */
  whenWarm(): Promise<void>
  /** Warms the active clustered-light shade variant(s) once `localLights.clustered` is attached so first car/lamp lights never trigger a late compile (#1611). */
  warmClusterShade?(): Promise<void>
  /** Draws the world into `to`, and how far off each pixel's thing is into its depth. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, flags: number, time: number, timing?: GPURenderPassTimestampWrites, /** Only these pixels of `to` are drawn: x, y, width, height. */ only?: readonly [number, number, number, number], /** Looks begin at this plane and not at the eye: its normal (pointing the way the looks go) and how far along it the plane is, in 10 cm world cells. */ starts?: readonly [number, number, number, number], extra?: MarcherDrawExtra): void
  /** Attaches external Wave 1-3 passes (`dynShadows`, `skyLut`) to `@group(3)` of Pass 2 deferred shading (zero per-frame allocs). */
  setExternalPasses(ext: MarcherExternalPasses): void
  /** Whether compute GTAO ran on the most recent `draw()`. */
  readonly gtaoRan: boolean
  /** Whether live Voxel-Native GI + SVGF ran on the most recent `draw()`. */
  readonly giRan: boolean
  /** Whether live ReSTIR-DI shadowed local-light resampling ran on the most recent `draw()`. */
  readonly restirRan: boolean
  /** Shared compute `@group(1)` bind group layout (`g`, `pool`, `top`) for ReSTIR-DI voxel shadow traversal. */
  readonly worldBindGroupLayout: GPUBindGroupLayout
  /** 64-tree voxel occlusion WGSL (`traceShadowRay`) wired into `createRestirDI({ occlusionWgsl })`. */
  readonly restirOcclusionWgsl: string
  /** Latest compute GTAO pass statistics (null when `?gtao=0` or unavailable). */
  readonly gtaoStats: GtaoStats | null
  /** Latest single-dispatch compute sun-tile updater statistics (null when `?sun_compute=0` or unavailable). */
  readonly sunComputeStats: SunComputeStats | null
  /** The world's buffers on the GPU are others than they were (world.ts `trade`): they are bound again. */
  rebind(): void
  /** The road's paint and rails (#450, marks.ts `grid`), drawn by a Bay world's march from now on. */
  marks(bytes: ArrayBuffer, onFinish?: (profiles: RoadProfiles) => void): number
  roadWeather(parked: ReadonlyMap<number, Car> | undefined, detailed: boolean): void
  roadField(knots: Float32Array<ArrayBuffer>, walk?: Float32Array<ArrayBuffer>): void
  /** The wall planes round the eye (wall-surface.ts, #1440). */
  wallField(planes: Float32Array<ArrayBuffer>): void
  /** Where the far model (far.ts) takes over from the cells. */
  farCover(corner: readonly [number, number], size: number, reach: number, held: Uint32Array<ArrayBuffer>, wedge?: readonly number[] | null, keep?: readonly number[] | null, edits?: readonly (readonly number[])[]): void
  /** Rebuilds the marcher's shaders while the page runs (#264, workshop). `change` is given the shading's text;
   *  `changeTrace`, if any, the visibility trace's and the sun lines' (#704: the ledger swaps a cut's switch in either). */
  reshade(change: (wgsl: string) => string, changeTrace?: (wgsl: string) => string): Promise<{ compiled: number; ms: number }>
  /** Debug only (#704): the same texts compiled and thrown away, with no pipeline made of them: whether a change to
   *  the shaders is WGSL at all, in the seconds that takes on any adapter. Rejects with the compiler's words. */
  checkShaders(change: (wgsl: string) => string, changeTrace?: (wgsl: string) => string): Promise<void>
  /** Draws a few tiles of the sun's maps as they stand for this view. */
  tend(encoder: GPUCommandEncoder, view: View, ready: boolean | number, most?: number, timing?: { querySet: GPUQuerySet; begin: number; end: number }): number
  /** The sun's maps: an edit must spoil the tiles it touches. */
  readonly sun: SunMaps
  /** The colours and materials as the GPU holds them, for whatever else is drawn into the picture. */
  readonly looks: GPUBuffer
  /** What the shaders are told of the view, the boxes and the sun's maps (GLOBALS), for whatever else is lit by them. */
  readonly globals: GPUBuffer
  /** Anchor-relative previous-frame `prevViewProj` and shade-extra uniforms shared with `far.ts` velocity output (#1181). */
  readonly shadeExtra: GPUBuffer
  /** Dynamic local lights shared across march, pieces, people and wheels. */
  readonly localLights: LocalLights
  /** Analytical linear LED tube lights and darkroom studio backdrop shared across march, pieces, and wheels (#630). */
  readonly tubeLights: TubeLights
  /** Live hot-swappable Asset Workbench uniform override block (#584). */
  readonly knobs: WorkbenchKnobsGpu
  /** Workbench-only lazy Pass-2 shader probe capturing exact world/podium/sky shading terms for 1..64 pixels. */
  probeShade(encoder: GPUCommandEncoder, to: Target, queryBuf: GPUBuffer, worldTexView: GPUTextureView, scissor: readonly [number, number, number, number]): void
  /** Glass pane transmittance & distance target for downstream passes. */
  panes(size: readonly [number, number]): GPUTextureView
  /** The dynamic sun shadow map's uniform, depth array and compare sampler (fallbacks while none is attached), for overlay receivers. */
  dynShadowSource(): { readonly uniform: GPUBuffer; readonly view: GPUTextureView; readonly sampler: GPUSampler }
  /** Analytic screen-space motion vectors (rg16float: prevUV - curUV, active sub-rect to.size inside allocSize). */
  readonly velocityView: GPUTextureView
  /** The last frame's motion vectors if they are the size of a target allocated at `size` (to.allocSize), else null: for
   * a pass that draws into the same picture and tells TAA where it has no history (water.ts, #407). */
  velocityFor(size: readonly [number, number]): GPUTextureView | null
  /** World-space surface normals (rgba16float: xyz normal, w roughness; 0 on sky; repurposed as surfaceAux after GTAO). */
  readonly visNormalView: GPUTextureView
  /** Per-pixel demodulation albedo (rgb) + reactive mask (a) emitted by Pass 2 deferred shading (shares visNormalView after GTAO). */
  readonly surfaceAuxView: GPUTextureView
  /** Sparse half-res primary raymarch + analytic plane re-intersection (zero extra VRAM when false on phones). */
  sparseVis: boolean
  /** Compacted material-split reflection indirect worklist + 2x2 Bayer temporal rough GGX pass (zero extra VRAM when false on phones). */
  splitRefl: boolean
  /** Lightweight `march-shade` fast-path (128 raymarch steps, single-tap sun, sky-only glass, no cluster gobos or asphalt noise; toggleable live). */
  fastShade: boolean
  /** Procedural tile bevel/autotile detail (toggleable live). */
  autotile: boolean
  /** Screen-space half-res GTAO pass (lazily allocates on enable). */
  gtao: boolean
  /** Temporal GTAO mode (`2` vs `3` steps). */
  taaMeta: boolean
  /** Live Track C shader/pass override toggles driven by `QualitySpec` (#1600). */
  brickSurface: boolean
  groundTrails: boolean
  foliageShade: boolean
  foliageWarp: boolean
  upperWindow: boolean
  layeredAsphalt: boolean
  /** Whether the compacted material-split reflection pass ran on the most recent `draw()`. */
  readonly reflRan: boolean
  /** Persistent resource & dispatch statistics for the compacted reflection pass. */
  readonly reflStats: { readonly active: boolean; readonly size: readonly [number, number]; readonly reallocs: number; readonly dispatches: number }
  /** Reads back the most recent compacted reflection worklist dispatch stats (`wgX`, `wgY`, active tile `count`, `totalTiles`). Allocates readback staging lazily on first call. */
  readReflWorklistStats(): Promise<{ wgX: number; wgY: number; count: number; totalTiles: number } | null>
  /** Reads back the most recent sparse-vis edge worklist dispatch stats (`wgX`, `wgY`, active pixel `count`). Allocates readback staging lazily on first call. */
  readEdgeWorklistStats(): Promise<{ wgX: number; wgY: number; count: number } | null>
  /** Primary geometry visibility buffer 0 (rgba32uint: cell xyz, packed kind/level/face/flags w). */
  readonly vis0View: GPUTextureView
  /** Primary geometry visibility buffer 1 (rgba32float: hitT, pane1T, pane1Meta or opaque road slope, depth). */
  readonly vis1View: GPUTextureView
  /** Whether the maps are used for shadows (they are, unless a check wants every shadow traced). */
  maps: boolean
  /** What is straight ahead: how far (10 cm world cells), of what, what colour. `plain` asks without the skips over empty air. */
  pick(view: View, plain?: boolean): Promise<{ t: number; material: number; colour: number } | null>
  /**
   * What the last drawn frame saw at viewport `(u, v)` (0..1 from the top left), in `pick`'s shape. It copies one texel
   * of the frame's own visibility textures (`pickVis0`), so it compiles and draws nothing: `pick` draws a readback
   * variant of `march-shade` that no frame uses, and WebKit compiles a pipeline's Metal on its first draw, on the GPU
   * process's one serial queue, which held an iPhone's page for 6.6 s when a feedback report asked (#707). Null before
   * the first frame and on sky.
   */
  pickDrawn(u: number, v: number): Promise<{ t: number; material: number; colour: number } | null>
  /** How many pixels wide a thing must be to be drawn as itself: 1 is every cell that can be seen, 2 is half as fine. */
  detail: number
  /** How hard it rains, 0 to 1. */
  rain: number
  /** How overcast the sky is, 0 to 1. */
  cloud: number
  /** How far the sea's fog has come in (#450), 0 to 1. */
  fog: number
  /** Where the fog's front stands (finest cells east). */
  front: number
  /** Whether the eye is under the sea. */
  under: boolean
  /** How far the eye is in a room, 0 to 1. */
  roofed: number
  /** Debug only (#704, scripts/frame-ledger.mjs): parts of the march left out by name, for costing them by ablation.
   *  `shade`: Pass 2 draws nothing (its targets are still cleared); `refl`: no split reflection passes. The rest
   *  freeze a pass: it is not run and what it last wrote stays bound, so every later pass does the work it did (a
   *  still view only): `beam`, `visCoarse`, `visFlat`, `visEdges`, `vis` (all three, or the one full-size trace),
   *  `gtao` (its depth and normal pre-pass too). Null: all drawn. */
  ablate: ReadonlySet<string> | null
  /** Debug only (#704): the key of the shading pipeline the last picture was drawn with, and whether it was the one
   *  asked for (not another variant standing in while that one compiles). A timing waits for `wanted`. */
  readonly shadeDrawn: { key: string; wanted: boolean; localLights: boolean; mirrors: boolean }
  /** Debug only (#704, main.ts `stepsBy`): a step-count picture (`COUNT`) is traced as a frame is, with the beam's head
   *  start, the sparse visibility's flat fill (a pixel it fills counts 1) and the look through glass, where without
   *  this it is one plain ray a pixel. */
  countAsDrawn: boolean
  /** How far windows, lamps and signs are lit, 0 to 1. */
  readonly lights: number
  /** The lettering boards' own light (letterlight.ts). */
  letters(data: Float32Array | null): void
  /** Where the light comes from, how much of the day it is (1 day, 0 night) and how low the sun (1 at the horizon). */
  /** `direct` (0 to 1, default 1) scales the sun's own light alone: it is 0 once the sky's sun has set, while `day` still says how much of the day the sky has (#407). */
  readonly overlaySun: readonly [number, number, number, number]
  readonly overlayAmbient: readonly [number, number, number, number]
  readonly overlayHorizon: readonly [number, number, number]
  readonly overlayFogTint: readonly [number, number, number]
  light(sun: readonly [number, number, number], day: number, low: number, direct?: number): void
  readonly day: number
  /** Base atmosphere and sunlight shared by detail drawn over the voxel walls. */
  readonly direct: number
  readonly aerialView: GPUTextureView
  readonly skySh: GPUBuffer
  /** March cells per 10 cm world cell, including in the shared atmosphere. */
  readonly fineScale: number
  /** The air (#450): haze and cloud against the town's own (1), and a sky of its own by day. */
  air: Air
  /** The landmarks as the night knows them (heroes.rs `night`). Eight at most. */
  beacons: readonly Beacon[]
  /** Neon blade signs' light emitters (`Globals.neon`, #429). Up to `NEON_LIGHTS`. */
  neonLights: readonly NeonLight[]
  /** Multiplies the light neon blade signs throw on walls and roofs (0 to 3, 1 as made; the Race Tuner's Street neon). */
  neonGain: number
  /** The window screen (#450, eggs.ts). */
  readonly screen: { readonly texture: GPUTexture; readonly view: GPUTextureView; up: number; moon: number; sky: boolean; portal: boolean; rect: [number, number, number, number] }
  /** The moon (#524). */
  moon: Moon
  /** Latest Render Graph transient VRAM aliasing & pass-merge telemetry (#1495). */
  renderGraphStats(): RenderGraphStats
  /** Releases all GPU buffers, textures, render graph pools, and sub-passes owned by the marcher (#1495). */
  destroy(): void
  /** Active stylised look theme (`'natural'` default, loaded from saved preference). */
  readonly lookTheme: LookThemeId
  /** Active McGuire velocity-tile motion blur strength in `[0, 1]`. */
  readonly motionBlur: number
  /** Active halo-free Depth of Field + bokeh settings, or null when off. */
  readonly dof: DofSettings | null
  /** Whether optical-flow-free frame interpolation is enabled. */
  readonly frameInterp: boolean
  /** Whether reduced-motion preference is active (zeroes motion blur and speed lines). */
  readonly reducedMotion: boolean
  /** Whether the most recent frame was a camera cut / history reset. */
  readonly cameraCut: boolean
  /** Switches active stylised look theme. */
  setLookTheme(theme: LookThemeId, persist?: boolean): LookThemeId
  /** Sets McGuire motion-blur strength `[0, 1]` and optional max blur radius `[4, 48]` px. */
  setMotionBlur(strength: number, maxPx?: number): void
  /** Sets halo-free Depth of Field + anamorphic bokeh settings (or `null` to disable). */
  setDof(dof: DofSettings | null): void
  /** Toggles optical-flow-free frame interpolation on `taa.interpolateFrame`. */
  setFrameInterp(enabled: boolean): void
  /** Overrides `prefers-reduced-motion` guard for testing or accessibility settings. */
  setReducedMotion(reduced: boolean): void
  /** Builds a `GlowLookInput` populated with `surfaceAuxView`, `vis0View`, `vis1View`, `velocityView`, `depthView`, theme, motion blur, DoF, `reducedMotion`, and `cameraCut`. */
  buildGlowLook(extra?: Partial<GlowLookInput>): GlowLookInput
  /** Resolves TSR/TAA via attached `taa` pass, forwarding `vis0View`, `vis1View`, `surfaceAuxView`, `velocityView`, and `cameraCut`. */
  resolveTaa(encoder: GPUCommandEncoder, input: Omit<TaaInput, 'velocity' | 'vis0' | 'vis1' | 'surfaceAux'> & { velocity?: GPUTextureView; vis0?: GPUTextureView | null; vis1?: GPUTextureView | null; surfaceAux?: GPUTextureView | null }, timing?: GPUComputePassTimestampWrites): GPUTextureView | null
  /** Interpolates a mid-frame via attached `taa.interpolateFrame` when `frameInterp` is enabled. */
  interpolateFrame(encoder: GPUCommandEncoder, input: Omit<FrameInterpInput, 'velocity' | 'depth'> & { velocity?: GPUTextureView; depth?: GPUTextureView }, timing?: GPUComputePassTimestampWrites): GPUTextureView | null
  /** Presents linear HDR `from` through attached `glow` pass with full look/motion-blur/DoF buffers. */
  presentGlow(encoder: GPUCommandEncoder, from: GlowSource, to: GPUTextureView, opts?: GlowPresentOptions): boolean
  /** Lazily initializes Cinema Photo Mode (`createPhotoMode`), accumulates supersampled Halton-64 frames, and optionally presents via attached `glow`. Zero VRAM until first call. */
  capturePhoto(options?: PhotoCaptureOptions): Promise<PhotoCaptureResult>
  /** Reads exact voxel `VisHit` directly from `vis0`/`vis1` at normalized UV `(u, v)` in `[0, 1]`. */
  pickVis0(u: number, v: number): Promise<VisHit | null>
  /** Sets the GPU hover-plane highlight target (`hoverUniform(hit)` in `march-shade.ts`); `null` disables. */
  setHoverHighlight(hit: VisHit | null): void
  /** Underlying `vis0` texture (`COPY_SRC` enabled) for direct picking or inspection. */
  readonly vis0Texture: GPUTexture | null
  /** Underlying `vis1` texture (`COPY_SRC` enabled) for direct picking or inspection. */
  readonly vis1Texture: GPUTexture | null
  /** Optional active `SdfSculpt` live clay preview list. */
  readonly sdfSculpt: SdfSculpt | null
  /** Attaches or clears an `SdfSculpt` live clay preview rendered lazily over the scene when `count > 0`. */
  setSdfSculpt(sculpt: SdfSculpt | null): void
  /** Active deferred world decal system (lazy-allocated on demand; null until created or attached). */
  readonly decalSystem: DecalSystem | null
  /** Lazily initializes and returns the deferred world decal system (0 VRAM on phones until used). */
  ensureDecalSystem(capacity?: number): Promise<DecalSystem>
  /** Attaches or detaches an external `DecalSystem` applied over `vis0`/`vis1`. */
  setDecalSystem(system: DecalSystem | null): void
  /** Convenience helper: ensures `decalSystem` exists and stamps a world decal. */
  stampDecal(input: WorldDecalInput): Promise<number>
  /** Attached `Rewind` controller whose active time bubbles draw over the scene when `bubbles.count > 0`. */
  readonly timeBubbles: Rewind | null
  /** Attaches or detaches the `Rewind` time-bubble overlay hook. */
  setTimeBubbles(rewind: Rewind | null): void
  /** Attached `FroxelFogPass` for volumetric fog wake/orographic forwarding. */
  readonly froxelFog: FroxelFogPass | null
  /** Current orographic SF fog configuration forwarded into `FroxelFogPass.update`. */
  readonly orographicFog: FroxelOrographicParams | null
  /** Forwards a vehicle/explosion/eddy fog wake into the attached `FroxelFogPass` (returns slot index or `-1`). */
  pushFogWake(wake: FroxelWakeInput): number
  /** Sets or clears orographic coastal fog modulation parameters. */
  setOrographicFog(params: FroxelOrographicParams | null): void
  /** Updates attached `FroxelFogPass` merging stored `orographicFog` parameters. */
  updateFroxelFog(encoder: GPUCommandEncoder, params: Omit<FroxelFogUpdateParams, 'orographic'> & { orographic?: FroxelOrographicParams }): boolean
  /** Active 2-level GPU Voxel BVH for dynamic bodies (lazy; 0 VRAM until initialized or attached). */
  readonly voxelBvh: VoxelBvh | null
  /** Persistent bind group of the active `VoxelBvh`, or null when inactive. */
  readonly voxelBvhBindGroup: GPUBindGroup | null
  /** Lazily allocates a `VoxelBvh` on this device (0 VRAM on phones when disabled). */
  initVoxelBvh(options?: VoxelBvhOptions): VoxelBvh
  /** Attaches or clears an external `VoxelBvh`. */
  setVoxelBvh(bvh: VoxelBvh | null): void
  /** Live 3D clipmap `WorldVoxelizer` (exposes `addNeon`, `addHeadlight`, `addBlast`, `addSkylineQuadrants`, `clearEmitters`). */
  readonly voxelizer: WorldVoxelizer | null
  /** Sets the active skyscraper YouTube/video quadrant radiance feed for GI and live video gobo updates. */
  setSkylineRadiance(feed: SkylineRadianceFeed | null): void
  /** Projects the active (or passed) skyline radiance feed into `localLights.clustered` video area lights & gobo atlas. */
  syncSkylineLights(feed?: SkylineRadianceFeed | null): number
  /** Whether animated shallow-water & Bay wave caustics shading is enabled (off by default on phones). */
  readonly waterCausticsEnabled: boolean
  /** Enables, configures, or disables `WATER_CAUSTICS_WGSL` shading (lazy uniform alloc + WGSL `override` gating). */
  setWaterCaustics(opts: WaterCausticsOptions | boolean | null): void
  /** Active auxiliary camera / portal render target descriptors. */
  readonly portalTargets: readonly PortalRenderTarget[]
  /** Registers or clears auxiliary camera / portal render targets. */
  setPortalTargets(targets: readonly PortalRenderTarget[] | null): void
  /** Renders an auxiliary camera, mirror, or portal view without disturbing main-camera temporal history or buffer-QA state. Submit in its own command submission so shared uniforms do not alias. */
  renderAuxView(encoder: GPUCommandEncoder, to: Target, view: View, flags?: number, time?: number, options?: AuxViewOptions): void
  /** Reads back linear scene color, `surfaceAux`, `velocityView`, and packed `vis0` via `buffer-qa.ts` (`captureBufferFrame`). */
  captureBuffers(options?: BufferCaptureOptions): Promise<BufferFrame>
  /** Updates the tiered (64/128/256) HDR environment reflection cubemap around `worldPos` (lifted +12 fine cells = +1.2 m). Returns null in darkroom studio or when unavailable. */
  updateEnvProbe(
    encoder: GPUCommandEncoder,
    worldPos: readonly [number, number, number],
    opts?: { cameraCut?: boolean; fog?: number; shadows?: boolean; podiumDarkroom?: boolean; timing?: GPUComputePassTimestampWrites },
  ): { readonly texture: GPUTextureView; readonly sampler: GPUSampler; readonly maxMip: number; readonly stats: EnvProbeStats } | null
  /** Current HDR environment reflection cubemap stats, or null if unavailable. */
  readonly envProbeStats: EnvProbeStats | null
  /** Forces a synchronous 6-face warmup on the next env probe update. */
  invalidateEnvProbe(): void
  /**
   * Rebuilds the environment probe at a new face size (64/128/256). The new probe is swapped in at the start
   * of the next `updateEnvProbe` and warms all 6 faces; the old one is destroyed once queued GPU work drains.
   * Resolves to the size in use afterwards (unchanged when no probe is available).
   */
  setEnvProbeSize(size: EnvProbeSize): Promise<EnvProbeSize | null>
  /** Starts asynchronous background compilation of deferred non-Frame-1 pipelines (idempotent). */
  warmSecondary(): void
  /**
   * Returns individual async warmup steps for deferred non-Frame-1 pipelines so callers can pace them
   * one slice per rAF + delay on WebKit/phones instead of queuing 12+ Metal compiles at once (#903).
   */
  warmSecondarySteps(): readonly (() => Promise<void>)[]
}

export interface MarcherOptions {
  /** Env-probe cubemap face size; defaults to 64 (the phone tier). */
  readonly envProbeSize?: EnvProbeSize
  /** Faces traced per frame in steady state (1..6, default 1). */
  readonly envProbeFacesPerFrame?: number
  /** Lightweight `march-shade` fast-path for integrated GPUs (#811); defaults to `BUDGET.fastShade`. */
  readonly fastShade?: boolean
  readonly autotile?: boolean
  readonly gtao?: boolean
  readonly gi?: boolean
  readonly sparseVis?: boolean
  readonly splitRefl?: boolean
  readonly taaMeta?: boolean
  /**
   * When true, `marcher()` awaits only the critical Frame-1 pipeline set (`march-vis` plain,
   * `march-shade` plain, and `sun`), leaving beam, sparse-vis, mirrors, GTAO, half-res G-buffer,
   * velocity patch, split reflections/env probe, and voxelizer for `warmSecondary()`.
   */
  readonly deferNonCritical?: boolean
  /** True when booting directly into Studio Podium mode (compiles `march-vis-podium` eagerly). */
  readonly podium?: boolean
  /** Keep GTAO awaited at boot even when `deferNonCritical` is true. */
  readonly eagerGtao?: boolean
  /** Keep `WorldVoxelizer` + `march-half-gbuf` awaited at boot even when `deferNonCritical` is true. */
  readonly eagerGi?: boolean
  /** Keep `march-half-gbuf` awaited at boot for explicit `?restir=1` even when `deferNonCritical` is true. */
  readonly eagerRestir?: boolean
  /** Keep night split-reflection & env-probe pipelines awaited when starting at dusk/night. */
  readonly eagerNight?: boolean
  /** True on phone / constrained mobile form-factors: compiles out Track C shader blocks & foliage warp (#1594). */
  readonly phone?: boolean
  /** Optional explicit overrides for Track C WGSL compile-time constants (#1594, #1600). */
  readonly brickSurface?: boolean
  readonly groundTrails?: boolean
  readonly foliageShade?: boolean
  readonly foliageWarp?: boolean
  readonly upperWindow?: boolean
  readonly layeredAsphalt?: boolean
  readonly detailedRain?: boolean
}

export interface Moon {
  readonly sun: readonly [number, number, number]
  readonly disc: -1 | 0 | 1
  readonly light: number
  /** Visibility of the moon disc and water glint (0..1, default 1); fades in once day reaches 0 (#407). */
  readonly fade?: number
}
export const WHOLE_MOON: Moon = { sun: [0, -1, 0], disc: 0, light: 1 }
/**
 * How much of a whole moon's light falls straight on the world (#948). The rest of the night is the sky's fill and the
 * city's own lamps. At 0.26 (before #948) the moon outshone a street lamp or a car's beam on open asphalt, so every
 * building's moon shadow drew a hard, stair-stepped brown edge across lit streets, and beams barely showed where the
 * moon fell. Real moonlight is about a hundredth of a street lamp's; this keeps a faint cool moon that lamps outshine.
 * The fog's moon in-scatter (main/frame-overlays.ts) takes the same share, so air and ground stay one medium.
 */
export const MOON_DIRECT = 0.08
/** The share of the moon's direct light kept against the 0.26 it was before #948, for passes that scale their own. */
export const MOON_DIRECT_SHARE = MOON_DIRECT / 0.26
export interface Beacon { at: readonly [number, number, number]; night: readonly number[]; /** How far from its middle it reaches, m. */ reach: number }
/** A neon blade sign's light emitter (world cells, converted to anchor-relative on upload, #429). */
export interface NeonLight {
  readonly from: readonly [number, number, number]
  readonly span: number
  readonly range: number
  readonly dHalf: number
  readonly cyan: readonly [number, number, number]
  readonly red: readonly [number, number, number]
  readonly mask: number
  readonly letters: number
  readonly top: readonly [number, number, number]
  readonly topPower: number
}
export interface Air { haze: number; clouds: number; sky?: { zenith: readonly [number, number, number]; horizon: readonly [number, number, number] } }

interface TargetAux {
  panes: GPUTexture
  panesView: GPUTextureView
  velocity: GPUTexture
  velocityView: GPUTextureView
  visNormal: GPUTexture
  visNormalView: GPUTextureView
}

/** Shared by the march and the storefront pass before the sky tables are ready. */
export function createSkyShFallback(device: GPUDevice) {
  return device.createBuffer({ label: 'march-skysh-fallback', size: 9 * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.UNIFORM })
}

/** `behind` allows a look to begin at a window plane. A released city's first view can draw while Metal compiles its mirrors. */
/**
 * Bounded LRU cache for per-size MRT auxiliary targets (`panes` / `velocity` / `visNormal`).
 * Hits promote the entry to most-recently-used, and active/pinned entries are never evicted.
 */
export function createAuxCache<T>(
  max: number,
  create: (w: number, h: number) => T,
  destroy: (item: T) => void,
) {
  const kept = new Map<string, T>()
  const pins = new Map<T, number>()
  let active: T | null = null
  const isProtected = (item: T) => item === active || (pins.get(item) ?? 0) > 0
  return {
    get(size: readonly [number, number]): T {
      const w = Math.max(1, size[0]), h = Math.max(1, size[1])
      const key = `${w}x${h}`
      let item = kept.get(key)
      if (item !== undefined) {
        // Re-insert so Map iteration order tracks true LRU recency.
        kept.delete(key)
        kept.set(key, item)
        return item
      }
      while (kept.size >= max) {
        let victimKey: string | null = null
        let victim: T | undefined
        for (const [k, v] of kept) {
          if (!isProtected(v)) { victimKey = k; victim = v; break }
        }
        if (victimKey === null) break
        kept.delete(victimKey)
        destroy(victim!)
      }
      item = create(w, h)
      kept.set(key, item)
      return item
    },
    setActive(item: T | null): void { active = item },
    pin(item: T): void { pins.set(item, (pins.get(item) ?? 0) + 1) },
    unpin(item: T): void {
      const n = (pins.get(item) ?? 0) - 1
      if (n > 0) pins.set(item, n)
      else pins.delete(item)
    },
    get size(): number { return kept.size },
    has(size: readonly [number, number]): boolean {
      return kept.has(`${Math.max(1, size[0])}x${Math.max(1, size[1])}`)
    },
    destroyAll(immediate?: (item: T) => void): void {
      const fn = immediate ?? destroy
      for (const v of kept.values()) fn(v)
      kept.clear()
      pins.clear()
      active = null
    },
  }
}

export async function marcher(device: GPUDevice, format: GPUTextureFormat, world: World, behind = false, deferMirrors = false, maxSize?: readonly [number, number], options?: MarcherOptions): Promise<Marcher> {
  const envProbeFacesPerFrame = options?.envProbeFacesPerFrame
  const envProbeOpts = (size: EnvProbeSize | undefined) => ({ size, facesPerFrame: envProbeFacesPerFrame })
  const grid = world.options.grid
  const hasCompute = typeof device.createComputePipelineAsync === 'function'
  const canF16 = device.features?.has?.('shader-f16') ?? false
  // Dynamic import after march.ts module init completes avoids the water.ts -> march.ts top-level TDZ cycle.
  const { WATER_CAUSTICS_WGSL, waterCausticsBinding, createWaterCausticsUniforms, WATER_CAUSTICS_BYTES } = await import('./water.ts')

  const isPhone = options?.phone ?? (DEVICE === 'phone')
  let detailedRain = (options?.detailedRain ?? !isPhone) && !isPhone
  let gtaoWanted: boolean = options?.gtao ?? (gtaoQuery === '1' || (gtaoQuery !== '0' && BUDGET.gtao))
  const giOn = options?.gi ?? (giQuery === '1' || (giQuery !== '0' && BUDGET.gi))
  let fastShadeOn: boolean = options?.fastShade ?? (fastShadeQuery === '1' || (fastShadeQuery !== '0' && BUDGET.fastShade))
  let autotileOn: boolean = options?.autotile ?? (autotileQuery === '1' || (autotileQuery !== '0' && AUTOTILE_ON && !fastShadeOn))
  let taaMetaOn: boolean = options?.taaMeta ?? BUDGET.taaMeta
  const sparseVisInit: boolean = options?.sparseVis ?? BUDGET.sparseVis
  let splitReflOn: boolean = (options?.splitRefl ?? (SPLIT_REFL_ASKED && sparseVisInit && BUDGET.splitRefl)) && hasCompute && !behind
  let brickSurfaceEnabled = (options?.brickSurface ?? !isPhone) && hasCompute
  let groundTrailsEnabled = (options?.groundTrails ?? !isPhone) && hasCompute
  let foliageShadeEnabled = options?.foliageShade ?? !isPhone
  let foliageWarpEnabled = (options?.foliageWarp ?? !isPhone) && hasCompute
  let upperWindowEnabled = options?.upperWindow ?? true
  let layeredAsphaltEnabled = options?.layeredAsphalt ?? !isPhone

  const traceDeps: TraceCodeDeps = { GLOBALS, HANDOVER, EDITED, GLASS, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES, INLOOP }
  const shadeDepsFor = (useF16: boolean): ShadeCodeDeps => ({
    GLOBALS, SCREEN, LIGHT: lightWgsl(useF16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE,
    NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG, sunlitText,
    PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, INLOOP,
    SUN_AROUND, SUN_SIDE, SUN_TILE,
    WATER_CAUSTICS_WGSL,
    WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
  })
  const reflDeps: ReflCodeDeps = {
    GLOBALS, LIGHT: lightWgsl(canF16), GLASS, AIR, NOISE, LANDMARK_LIGHT, sunlitText,
    PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, INLOOP,
  }

  const deferNonCritical = Boolean(options?.deferNonCritical)
  const podiumBoot = Boolean(options?.podium)
  const eagerGtao = Boolean(options?.eagerGtao)
  const eagerGi = Boolean(options?.eagerGi)
  const eagerRestir = Boolean(options?.eagerRestir)
  const eagerNight = Boolean(options?.eagerNight)
  let requestedEnvProbeSize: EnvProbeSize | undefined = options?.envProbeSize

  const buildModules = async (
    change?: (wgsl: string) => string,
    changeTrace?: (wgsl: string) => string,
    include?: {
      readonly all?: boolean
      readonly sunRender?: boolean
      readonly beam?: boolean
      readonly visPodium?: boolean
      readonly halfGbuf?: boolean
      readonly refl?: boolean
    },
  ) => {
    const all = include?.all ?? true
    const shadeSrc = shadeCode(world, shadeDepsFor(canF16), canF16, false, canGroundTrails)
    const traced = (wgsl: string) => (changeTrace ? changeTrace(wgsl) : wgsl)
    const [shadeMod, sunMod, beamMod, visMod, visPodiumMod, halfGbufMod, reflMod] = await Promise.all([
      shader(device, 'march-shade', change ? change(shadeSrc) : shadeSrc),
      all || include?.sunRender ? shader(device, 'march-sun', traced(sunCode(world, traceDeps))) : Promise.resolve(null),
      hasCompute && (all || include?.beam) ? shader(device, 'march-beam', beamCode(world, traceDeps, behind)) : Promise.resolve(null),
      hasCompute ? shader(device, 'march-vis', traced(visCode(world, traceDeps, behind))) : Promise.resolve(null),
      hasCompute && (all || include?.visPodium) ? shader(device, 'march-vis-podium', visPodiumCode(traceDeps)) : Promise.resolve(null),
      hasCompute && !behind && (all || include?.halfGbuf) ? shader(device, 'march-half-gbuf', halfGbufCode(traceDeps)) : Promise.resolve(null),
      hasCompute && !behind && splitReflOn && (all || include?.refl) ? shader(device, 'march-refl', reflCode(world, reflDeps, canF16)) : Promise.resolve(null),
    ])
    return { shadeMod, sunMod, beamMod, visMod, visPodiumMod, halfGbufMod, reflMod }
  }

  const sunMaps = new SunMaps(device, world.levels.length, [0.52, 0.62, 0.59])
  let maps = true
  const globals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const looks = device.createBuffer({ size: EDITS_AT + EDITS * 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(looks, 0, palette())
  device.queue.writeBuffer(looks, 256 * 16, materials())

  const F = GPUShaderStage.FRAGMENT
  const C = GPUShaderStage.COMPUTE

  // Explicit layouts so dead-code elimination from override constants never invalidates shared bind groups.
  const beamLayout0 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: C, buffer: { type: 'read-only-storage' } },
    ],
  })
  const beamLayout1 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, storageTexture: { access: 'write-only', format: 'r32float' } },
    ],
  })
  const beamLayout = device.createPipelineLayout({ bindGroupLayouts: [beamLayout0, beamLayout1] })

  const visLayout0 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: C, buffer: {} },
      { binding: 4, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: C, buffer: { type: 'uniform', minBindingSize: WIND_SAMPLE_UNIFORM_BYTES } },
      { binding: 6, visibility: C, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 7, visibility: C, sampler: { type: 'filtering' } },
    ],
  })
  const visLayout1 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float' } },
    ],
  })
  const visLayout = device.createPipelineLayout({ bindGroupLayouts: [visLayout0, visLayout1] })

  const visFlatLayout1 = device.createBindGroupLayout({
    label: 'march-vis-flat-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      { binding: 4, visibility: C, texture: { sampleType: 'uint' } },
      { binding: 5, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 6, visibility: C, buffer: { type: 'storage' } },
      { binding: 7, visibility: C, buffer: { type: 'storage' } },
    ],
  })
  const visFlatLayout = device.createPipelineLayout({ bindGroupLayouts: [visLayout0, visFlatLayout1] })

  const visEdgeLayout1 = device.createBindGroupLayout({
    label: 'march-vis-edge-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32uint' } },
      { binding: 3, visibility: C, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      { binding: 8, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 9, visibility: C, buffer: { type: 'read-only-storage' } },
    ],
  })
  const visEdgeLayout = device.createPipelineLayout({ bindGroupLayouts: [visLayout0, visEdgeLayout1] })

  const halfGbufLayout0 = device.createBindGroupLayout({
    label: 'march-half-gbuf-bgl0',
    entries: [
      { binding: 0, visibility: F, buffer: {} },
      { binding: 1, visibility: F, buffer: {} },
    ],
  })
  const halfGbufLayout1 = device.createBindGroupLayout({
    label: 'march-half-gbuf-bgl1',
    entries: [
      { binding: 0, visibility: F, buffer: {} },
      { binding: 1, visibility: F, texture: { sampleType: 'uint' } },
      { binding: 2, visibility: F, texture: { sampleType: 'unfilterable-float' } },
    ],
  })
  const halfGbufLayout = device.createPipelineLayout({ bindGroupLayouts: [halfGbufLayout0, halfGbufLayout1] })

  const shadeLayout0 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: F, buffer: {} },
      { binding: 1, visibility: F, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: F, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: F, buffer: {} },
      { binding: 4, visibility: F, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 5, visibility: F, texture: {} },
      { binding: 6, visibility: F, buffer: { type: 'read-only-storage' } },
      { binding: 7, visibility: F, buffer: {} },
      { binding: 8, visibility: F, buffer: {} },
      { binding: 9, visibility: F, buffer: {} },
      { binding: 10, visibility: F, buffer: {} },
    ],
  })
  const shadeLayout1 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: F, texture: { sampleType: 'uint' } },
      { binding: 1, visibility: F, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: F, buffer: {} },
      { binding: 3, visibility: F, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: F, texture: { sampleType: 'unfilterable-float' } },
      { binding: 5, visibility: F, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 6, visibility: F, texture: { sampleType: 'unfilterable-float' } },
      { binding: 7, visibility: F, texture: { sampleType: 'unfilterable-float' } },
    ],
  })
  // Pass 1.6 compacted material-split reflection compute layouts (#601).
  const reflWorldLayout0 = device.createBindGroupLayout({
    label: 'march-refl-world-bgl0',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: C, buffer: {} },
      { binding: 4, visibility: C, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 10, visibility: C, buffer: {} },
    ],
  })
  const reflClassifyLayout1 = device.createBindGroupLayout({
    label: 'march-refl-classify-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: {} },
      { binding: 2, visibility: C, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: C, buffer: { type: 'storage' } },
      { binding: 5, visibility: C, buffer: { type: 'storage' } },
      { binding: 6, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  const reflTraceLayout1 = device.createBindGroupLayout({
    label: 'march-refl-trace-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: {} },
      { binding: 2, visibility: C, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 6, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      { binding: 7, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 8, visibility: C, buffer: { type: 'read-only-storage' } },
      { binding: 16, visibility: C, buffer: {} },
    ],
  })
  const reflDenoiseLayout1 = device.createBindGroupLayout({
    label: 'march-refl-denoise-bgl1',
    entries: [
      { binding: 0, visibility: C, buffer: {} },
      { binding: 1, visibility: C, buffer: {} },
      { binding: 2, visibility: C, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 9, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 10, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 11, visibility: C, texture: { sampleType: 'unfilterable-float' } },
      { binding: 12, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      { binding: 13, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  const reflSkyLayout2 = device.createBindGroupLayout({
    label: 'march-refl-sky-bgl2',
    entries: [
      { binding: 0, visibility: C, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 1, visibility: C, sampler: { type: 'filtering' } },
      { binding: 2, visibility: C, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 3, visibility: C, sampler: { type: 'filtering' } },
      { binding: 4, visibility: C, buffer: { type: 'read-only-storage' } },
    ],
  })
  const reflClassifyLayout = device.createPipelineLayout({ bindGroupLayouts: [reflWorldLayout0, reflClassifyLayout1] })
  const reflTraceLayout = device.createPipelineLayout({ bindGroupLayouts: [reflWorldLayout0, reflTraceLayout1, reflSkyLayout2] })
  const reflDenoiseLayout = device.createPipelineLayout({ bindGroupLayouts: [reflWorldLayout0, reflDenoiseLayout1] })
  const envProbeLayout1 = device.createBindGroupLayout({
    label: 'march-env-probe-bgl1',
    entries: [
      { binding: 1, visibility: C, buffer: {} },
      { binding: 14, visibility: C, buffer: { type: 'uniform', minBindingSize: ENV_PROBE_PARAMS_BYTES } },
      { binding: 15, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' } },
    ],
  })
  const envProbeLayout = device.createPipelineLayout({ bindGroupLayouts: [reflWorldLayout0, envProbeLayout1, reflSkyLayout2] })
  // @group(2): 512-light 3D frustum-clustered light buffers (0..3) + textured gobo projection atlas (4..6, lights-cluster.ts).
  const shadeLayout2 = device.createBindGroupLayout({
    label: 'march-shade-cluster-bgl',
    entries: [
      { binding: 0, visibility: F | C, buffer: { type: 'uniform' } },
      { binding: 1, visibility: F | C, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: F | C, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: F | C, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: F | C, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: F | C, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 6, visibility: F | C, sampler: { type: 'filtering' } },
    ],
  })
  // @group(3): Dynamic-object directional shadows (0..2) + physically based Sky LUTs (3..7; skySh as uniform) + water caustics uniforms (8) + analytic catenary wire shadows (9..11) + volumetric clouds texture/sampler (12..13; params inlined in ShadeExtra) + brickmap-v2 smooth/bent normals, crevice AO & weathering cache (14, #1560) + rolling toroidal ground trails (15..16, #1559).
  // Totals across groups 0..3: 16 sampled textures, 8 read-only storage buffers, 11 uniform buffers (12 with probe=true) — all within WebGPU core minimums.
  const canGroundTrails = true
  const shadeLayout3 = device.createBindGroupLayout({
    label: 'march-shade-atmo-shadow-bgl',
    entries: [
      { binding: 0, visibility: F, buffer: { type: 'uniform' } },
      { binding: 1, visibility: F, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
      { binding: 2, visibility: F, sampler: { type: 'comparison' } },
      { binding: 3, visibility: F, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 4, visibility: F, sampler: { type: 'filtering' } },
      { binding: 5, visibility: F, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 6, visibility: F, sampler: { type: 'filtering' } },
      { binding: 7, visibility: F, buffer: { type: 'uniform' } },
      { binding: 8, visibility: F, buffer: { type: 'uniform' } },
      { binding: 9, visibility: F, buffer: { type: 'uniform' } },
      { binding: 10, visibility: F, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 11, visibility: F, sampler: { type: 'filtering' } },
      { binding: 12, visibility: F, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 13, visibility: F, sampler: { type: 'filtering' } },
      { binding: 14, visibility: F, buffer: { type: 'read-only-storage' } },
      { binding: 15, visibility: F, texture: { sampleType: 'float', viewDimension: '2d' } },
      { binding: 16, visibility: F, sampler: { type: 'filtering' } },
    ],
  })
  const shadeLayout = device.createPipelineLayout({ bindGroupLayouts: [shadeLayout0, shadeLayout1, shadeLayout2, shadeLayout3] })

  const sunLayout0 = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: F, buffer: {} },
      { binding: 1, visibility: F, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: F, buffer: { type: 'read-only-storage' } },
    ],
  })
  const sunLayout1 = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: F, buffer: {} }] })
  const sunLayout = device.createPipelineLayout({ bindGroupLayouts: [sunLayout0, sunLayout1] })

  // ── Compute pipeline caches (Pass 0 beam & Pass 1 vis) ──
  const visKeyOf = (mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp = false) =>
    `${(mirrors ? 1 : 0) | (far ? 2 : 0) | (isUnder ? 4 : 0) | (foliageWarp ? 8 : 0)}`
  const visExtraConstants: Record<string, number> = {
    ...(TRIES !== 16 && world.options.bricks && !INLOOP ? { FINE_TRIES: TRIES } : {}),
    ...(THROUGH_NUM !== 2 ? { GLASS_THROUGH: THROUGH_NUM } : {}),
    ...(PANES !== 2 ? { GLASS_PANES: PANES } : {}),
  }
  const shadeExtraConstants: Record<string, number> = {
    ...(TRIES !== 16 && world.options.bricks && !INLOOP ? { FINE_TRIES: TRIES } : {}),
    ...(THROUGH_NUM !== 2 ? { GLASS_THROUGH: THROUGH_NUM } : {}),
  }
  const visDesc = (mod: GPUShaderModule, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp = false): GPUComputePipelineDescriptor => ({
    label: `march-vis${mirrors ? '' : ' plain'}${far ? ' far' : ''}${isUnder ? ' under' : ''}${foliageWarp ? ' warp' : ''}`,
    layout: visLayout,
    compute: {
      module: mod,
      entryPoint: 'cs_vis',
      constants: { MIRRORS: mirrors ? 1 : 0, FAR_MODEL: far ? 1 : 0, UNDERWATER: isUnder ? 1 : 0, USE_FOLIAGE_WARP: foliageWarp ? 1 : 0, ...visExtraConstants },
    },
  })
  const visCoarseDesc = (mod: GPUShaderModule, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp = false): GPUComputePipelineDescriptor => ({
    label: `march-vis-coarse${mirrors ? '' : ' plain'}${far ? ' far' : ''}${isUnder ? ' under' : ''}${foliageWarp ? ' warp' : ''}`,
    layout: visLayout,
    compute: {
      module: mod,
      entryPoint: 'cs_vis_coarse',
      constants: { MIRRORS: mirrors ? 1 : 0, FAR_MODEL: far ? 1 : 0, UNDERWATER: isUnder ? 1 : 0, USE_FOLIAGE_WARP: foliageWarp ? 1 : 0, ...visExtraConstants },
    },
  })
  const visFlatDesc = (mod: GPUShaderModule, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp = false): GPUComputePipelineDescriptor => ({
    label: `march-vis-flat${mirrors ? '' : ' plain'}${far ? ' far' : ''}${isUnder ? ' under' : ''}${foliageWarp ? ' warp' : ''}`,
    layout: visFlatLayout,
    compute: {
      module: mod,
      entryPoint: 'cs_vis_flat',
      constants: { MIRRORS: mirrors ? 1 : 0, FAR_MODEL: far ? 1 : 0, UNDERWATER: isUnder ? 1 : 0, USE_FOLIAGE_WARP: foliageWarp ? 1 : 0, ...visExtraConstants },
    },
  })
  const visEdgeDesc = (mod: GPUShaderModule, mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp = false): GPUComputePipelineDescriptor => ({
    label: `march-vis-edges${mirrors ? '' : ' plain'}${far ? ' far' : ''}${isUnder ? ' under' : ''}${foliageWarp ? ' warp' : ''}`,
    layout: visEdgeLayout,
    compute: {
      module: mod,
      entryPoint: 'cs_vis_edges',
      constants: { MIRRORS: mirrors ? 1 : 0, FAR_MODEL: far ? 1 : 0, UNDERWATER: isUnder ? 1 : 0, USE_FOLIAGE_WARP: foliageWarp ? 1 : 0, ...visExtraConstants },
    },
  })
  const makeBeamPipeline = (mod: GPUShaderModule | null) =>
    mod && hasCompute ? createComputePipelineAsync(device, { label: 'march-beam', layout: beamLayout, compute: { module: mod, entryPoint: 'cs_beam' } }, { warmPhase: 'boot' }) : Promise.resolve(null)
  const makeVisPodiumPipeline = (mod: GPUShaderModule | null) =>
    mod && hasCompute ? createComputePipelineAsync(device, { label: 'march-vis-podium', layout: visLayout, compute: { module: mod, entryPoint: 'cs_vis_podium' } }, { warmPhase: 'boot' }) : Promise.resolve(null)
  const makeVisPipeline = (mod: GPUShaderModule | null, mirrors: boolean, far = false, isUnder = false, foliageWarp = false) =>
    mod && hasCompute ? createComputePipelineAsync(device, visDesc(mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null)
  const makeVisCoarsePipeline = (mod: GPUShaderModule | null, mirrors: boolean, far = false, isUnder = false, foliageWarp = false) =>
    mod && hasCompute ? createComputePipelineAsync(device, visCoarseDesc(mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null)
  const makeVisFlatPipeline = (mod: GPUShaderModule | null, mirrors: boolean, far = false, isUnder = false, foliageWarp = false) =>
    mod && hasCompute ? createComputePipelineAsync(device, visFlatDesc(mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null)
  const makeVisEdgePipeline = (mod: GPUShaderModule | null, mirrors: boolean, far = false, isUnder = false, foliageWarp = false) =>
    mod && hasCompute ? createComputePipelineAsync(device, visEdgeDesc(mod, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot' }) : Promise.resolve(null)
  const makeHalfGbufPipeline = (mod: GPUShaderModule | null) =>
    mod && hasCompute
      ? createRenderPipelineAsync(device, {
          label: 'march-half-gbuf',
          layout: halfGbufLayout,
          vertex: { module: mod, entryPoint: 'vs' },
          fragment: {
            module: mod,
            entryPoint: 'fs_half_gbuf',
            targets: [
              { format: VIS_NORMAL_FORMAT },
              { format: VELOCITY_FORMAT },
              { format: 'rgba8unorm' },
              { format: 'rgba8unorm' },
            ],
          },
          depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
        }, { warmPhase: 'boot' })
      : Promise.resolve(null)
  const makeReflClassifyPipeline = (mod: GPUShaderModule | null) =>
    mod && hasCompute
      ? createComputePipelineAsync(device, { label: 'march-refl-classify', layout: reflClassifyLayout, compute: { module: mod, entryPoint: 'cs_refl_classify' } }, { warmPhase: 'boot' })
      : Promise.resolve(null)
  const reflExtraConstants: Record<string, number> = {
    ...(TRIES !== 16 && world.options.bricks && !INLOOP ? { FINE_TRIES: TRIES } : {}),
  }
  const makeReflTracePipeline = (mod: GPUShaderModule | null, night: boolean) =>
    mod && hasCompute
      ? createComputePipelineAsync(device, { label: `march-refl-trace${night ? ' night' : ''}`, layout: reflTraceLayout, compute: { module: mod, entryPoint: 'cs_refl_trace', constants: { NIGHT: night ? 1 : 0, ...reflExtraConstants } } }, { warmPhase: 'boot' })
      : Promise.resolve(null)
  const makeReflDenoisePipeline = (mod: GPUShaderModule | null) =>
    mod && hasCompute
      ? createComputePipelineAsync(device, { label: 'march-refl-denoise', layout: reflDenoiseLayout, compute: { module: mod, entryPoint: 'cs_refl_denoise' } }, { warmPhase: 'boot' })
      : Promise.resolve(null)
  const makeEnvProbePipeline = (mod: GPUShaderModule | null, night: boolean) =>
    mod && hasCompute
      ? createComputePipelineAsync(device, { label: `march-env-probe${night ? ' night' : ''}`, layout: envProbeLayout, compute: { module: mod, entryPoint: 'cs_env_probe', constants: { NIGHT: night ? 1 : 0, ...reflExtraConstants } } }, { warmPhase: 'boot' })
      : Promise.resolve(null)
  const makeSunUpdater = () =>
    hasCompute && SUN_COMPUTE_ON
      ? createComputeSunUpdater(device, {
          worldLayout: beamLayout0,
          traceWgsl: sunTraceWgsl(world, traceDeps),
          fineSun: !!world.options.fineSun,
          label: 'march-sun-compute',
        })
      : Promise.resolve<ComputeSunUpdater | null>(null)
  const makeVoxelizer = () =>
    hasCompute && !behind && giOn
      ? import('./gi-world.ts').then(({ createWorldVoxelizer }) => createWorldVoxelizer(
          device,
          world,
          { GLOBALS, sunlitText, LIT_LETTERS, EDITS },
          { globals, looks, sunMap: sunMaps.all },
        ))
      : Promise.resolve<WorldVoxelizer | null>(null)

  let gtaoMax: [number, number] = [
    Math.max(16, Math.round(maxSize?.[0] ?? 1920)),
    Math.max(16, Math.round(maxSize?.[1] ?? 1080)),
  ]

  // ── Deferred Shade pipeline cache (Pass 2: no FAR_MODEL permutation needed!) ──
  const defaultSplitRefl = (mirrors: boolean) => mirrors && splitReflOn && hasCompute && !behind
  const trackCShadeMask = (isUnder: boolean, readback: boolean) =>
    (brickSurfaceEnabled && !isUnder && !readback && !fastShadeOn ? 1 : 0)
    | (canGroundTrails && groundTrailsEnabled && !isUnder && !readback && !fastShadeOn ? 2 : 0)
    | (foliageShadeEnabled && !isUnder && !readback && !fastShadeOn ? 4 : 0)
    | (layeredAsphaltEnabled && !isUnder && !readback && !fastShadeOn ? 8 : 0)
    | (upperWindowEnabled && !isUnder && !readback && !fastShadeOn ? 16 : 0)
  const shadeKeyOf = (mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ = false, targetFormat: GPUTextureFormat = format, readback = false, useGtao = false, useCluster = false, useGi = false, useRestir = false, useSplitRefl = false, useClusterGobo = false, useCaustics = false, useStudioPodium = podiumBoot) =>
    `${targetFormat}:${readback ? 'rb:' : ''}${(mirrors ? 1 : 0) | (foggy ? 2 : 0) | (night ? 4 : 0) | (isUnder ? 8 : 0) | (occ ? 16 : 0) | (useGtao ? 32 : 0) | (useCluster ? 64 : 0) | (useGi ? 128 : 0) | (useRestir ? 256 : 0) | (mirrors && useSplitRefl && !isUnder && !readback ? 512 : 0) | (useCluster && useClusterGobo && night && !isUnder && !readback && !fastShadeOn ? 1024 : 0) | (useCaustics && !isUnder && !readback ? 2048 : 0) | (fastShadeOn ? 4096 : 0) | (autotileOn ? 8192 : 0) | (useStudioPodium && !isUnder && !readback ? 32768 : 0)}:tc${trackCShadeMask(isUnder, readback)}`
  const shadeLabel = (mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ: boolean, targetFormat: GPUTextureFormat, readback: boolean, useGtao: boolean, useCluster: boolean, useGi: boolean, useRestir: boolean, useSplitRefl: boolean, useClusterGobo = false, useCaustics = false, useStudioPodium = podiumBoot) => {
    const sr = mirrors && useSplitRefl && !isUnder && !readback
    const cg = useCluster && useClusterGobo && night && !isUnder && !readback && !fastShadeOn
    const wc = useCaustics && !isUnder && !readback
    const sp = useStudioPodium && !isUnder && !readback
    if (!foggy && !night && !isUnder && !occ && !readback && !useCluster && !useGi && !useRestir && !sr && !cg && !wc && !sp && targetFormat === format) return `${mirrors ? 'march' : 'march without mirrors'}${useGtao ? ' gtao' : ''}`
    return `march${mirrors ? '' : ' without mirrors'}${foggy ? ' in fog' : ''}${night ? ' night' : ''}${isUnder ? ' under' : ''}${occ ? ' occ' : ''}${useGtao ? ' gtao' : ''}${useCluster ? ' cluster' : ''}${cg ? ' gobo' : ''}${useGi ? ' gi' : ''}${useRestir ? ' restir' : ''}${sr ? ' split-refl' : ''}${wc ? ' caustics' : ''}${sp ? ' studio' : ''}${readback ? ' readback' : ''} (${targetFormat})`
  }
  const shadeTargets = (mirrors: boolean, targetFormat: GPUTextureFormat, readback: boolean): GPUColorTargetState[] => {
    if (readback) return [{ format: targetFormat }]
    if (!hasCompute) return mirrors ? [{ format: targetFormat }, { format: PANES_FORMAT }] : [{ format: targetFormat }]
    return mirrors
      ? [{ format: targetFormat }, { format: VELOCITY_FORMAT }, { format: VIS_NORMAL_FORMAT }, { format: PANES_FORMAT }]
      : [{ format: targetFormat }, { format: VELOCITY_FORMAT }, { format: VIS_NORMAL_FORMAT }]
  }
  const shadeDesc = (mod: GPUShaderModule, mirrors: boolean, foggy = false, night = false, isUnder = false, occ = false, targetFormat: GPUTextureFormat = format, readback = false, useGtao = false, useCluster = false, useGi = false, useRestir = false, useSplitRefl = false, useClusterGobo = false, useCaustics = false, useStudioPodium = podiumBoot): GPURenderPipelineDescriptor => ({
    label: shadeLabel(mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium),
    layout: shadeLayout,
    vertex: { module: mod, entryPoint: 'vs' },
    fragment: {
      module: mod,
      entryPoint: 'fs',
      constants: {
        MIRRORS: mirrors && !isUnder ? 1 : 0,
        SPLIT_REFL: mirrors && useSplitRefl && !isUnder && !readback ? 1 : 0,
        FOGGY: foggy ? 1 : 0,
        NIGHT: night ? 1 : 0,
        UNDERWATER: isUnder ? 1 : 0,
        LOCAL_OCCLUDE: occ ? 1 : 0,
        USE_GTAO: useGtao && !isUnder && !readback ? 1 : 0,
        USE_CLUSTER_LIGHTS: useCluster && night && !isUnder && !readback ? 1 : 0,
        USE_CLUSTER_GOBO: useCluster && useClusterGobo && night && !isUnder && !readback && !fastShadeOn ? 1 : 0,
        USE_GI: useGi && !isUnder && !readback ? 1 : 0,
        USE_RESTIR: useRestir && night && !isUnder && !readback ? 1 : 0,
        USE_WATER_CAUSTICS: useCaustics && !isUnder && !readback ? 1 : 0,
        USE_VOL_CLOUDS: !isUnder && !readback && !fastShadeOn ? 1 : 0,
        USE_BRICK_SURFACE: brickSurfaceEnabled && !isUnder && !readback && !fastShadeOn ? 1 : 0,
        USE_GROUND_TRAILS: canGroundTrails && groundTrailsEnabled && !isUnder && !readback && !fastShadeOn ? 1 : 0,
        USE_FOLIAGE_SHADE: foliageShadeEnabled && !isUnder && !readback && !fastShadeOn ? 1 : 0,
        USE_LAYERED_ASPHALT: layeredAsphaltEnabled && !isUnder && !readback && !fastShadeOn ? 1 : 0,
        USE_UPPER_WINDOW: upperWindowEnabled && !isUnder && !readback && !fastShadeOn ? 1 : 0,
        USE_STUDIO_PODIUM: useStudioPodium && !isUnder && !readback ? 1 : 0,
        AUTOTILE: autotileOn ? 1 : 0,
        TERRACE_SUN: TERRACE_SUN_ON ? 1 : 0,
        FAST_SHADE: fastShadeOn ? 1 : 0,
        ...shadeExtraConstants,
      },
      targets: shadeTargets(mirrors, targetFormat, readback),
    },
    depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
  })
  const shadingAs = (mod: GPUShaderModule, mirrors: boolean, foggy = false, night = false, isUnder = false, occ = false, targetFormat: GPUTextureFormat = format, readback = false, useGtao = false, useCluster = false, useGi = false, useRestir = false, useSplitRefl = false, useClusterGobo = false, useCaustics = false, useStudioPodium = podiumBoot) =>
    createRenderPipelineAsync(device, shadeDesc(mod, mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium), { warmPhase: 'boot' })
  const shading = (mod: GPUShaderModule, defer = false, useGtao = gtaoWanted, useSplitRefl = defaultSplitRefl(true)) => Promise.all([defer ? null : shadingAs(mod, true, false, false, false, false, format, false, useGtao, false, false, false, useSplitRefl), shadingAs(mod, false, false, false, false, false, format, false, useGtao, false, false, false, false)])
  const sunning = (mod: GPUShaderModule) => createRenderPipelineAsync(device, {
    label: 'sun map',
    layout: sunLayout,
    vertex: { module: mod, entryPoint: 'vs' },
    fragment: { module: mod, entryPoint: 'fs_sun', targets: [{ format: 'r32float' }] },
  }, { warmPhase: 'boot' })

  const bootMirrors = !deferMirrors && !deferNonCritical
  // Keep `USE_GTAO = 1` in `march-shade` whenever GTAO is wanted (even while `createGtao()` is deferred),
  // because `USE_GTAO = 1` dead-code-eliminates the legacy `openness()` raymarch loop (preventing a ~10 s
  // cold SPIR-V/LLVM compile cliff on `FAST_SHADE = 0`) and samples `gtaoFallbackView` (1.0) until GTAO finishes.
  const initUseGtao = hasCompute && gtaoWanted && !behind
  const bootGtaoPass = initUseGtao && (!deferNonCritical || eagerGtao)
  const bootGi = hasCompute && giOn && !behind && (!deferNonCritical || eagerGi)
  const bootSparseVis = sparseVisInit && !deferNonCritical
  const bootSplitRefl = hasCompute && !behind && splitReflOn && !deferNonCritical
  const bootBeam = hasCompute && BEAM_ON && !podiumBoot && !deferNonCritical
  const bootHalfGbuf = hasCompute && !behind && (!deferNonCritical || eagerGi || eagerRestir)
  const bootPodium = hasCompute && podiumBoot
  const bootSunCompute = hasCompute && SUN_COMPUTE_ON && !podiumBoot
  const bootSunRender = !bootSunCompute && !podiumBoot
  const initUseSplitRefl = defaultSplitRefl(true)

  // Start each pipeline concurrently with `getCompilationInfo()` (`withShader`) inside one Promise.all so
  // critical passes never stall on a serial IPC round-trip before Dawn/Metal begins compiling.
  const [
    shadeInit,
    initSun,
    initBeam,
    initVisPodium,
    visInit,
    initHalfGbuf,
    reflInit,
    initEnvProbe,
    initSunUpdater,
    initGtao,
    initVoxelizer,
  ] = await Promise.all([
    withShader(device, 'march-shade', shadeCode(world, shadeDepsFor(canF16), canF16, false, canGroundTrails), async (mod) => {
      const [mirrorsPipe, plainPipe] = await shading(mod, !bootMirrors, initUseGtao, initUseSplitRefl)
      return { mod, mirrorsPipe, plainPipe }
    }),
    bootSunRender ? withShader(device, 'march-sun', sunCode(world, traceDeps), (mod) => sunning(mod)) : Promise.resolve<GPURenderPipeline | null>(null),
    bootBeam ? withShader(device, 'march-beam', beamCode(world, traceDeps, behind), (mod) => makeBeamPipeline(mod)) : Promise.resolve<GPUComputePipeline | null>(null),
    bootPodium ? withShader(device, 'march-vis-podium', visPodiumCode(traceDeps), (mod) => makeVisPodiumPipeline(mod)) : Promise.resolve<GPUComputePipeline | null>(null),
    hasCompute
      ? withShader(device, 'march-vis', visCode(world, traceDeps, behind), async (mod) => {
          const [plain, mirrors, coarsePlain, flatPlain, edgePlain, coarseMirrors, flatMirrors, edgeMirrors] = await Promise.all([
            makeVisPipeline(mod, false, false, false),
            bootMirrors ? makeVisPipeline(mod, true, false, false) : Promise.resolve(null),
            bootSparseVis ? makeVisCoarsePipeline(mod, false, false, false) : Promise.resolve(null),
            bootSparseVis ? makeVisFlatPipeline(mod, false, false, false) : Promise.resolve(null),
            bootSparseVis ? makeVisEdgePipeline(mod, false, false, false) : Promise.resolve(null),
            bootSparseVis && bootMirrors ? makeVisCoarsePipeline(mod, true, false, false) : Promise.resolve(null),
            bootSparseVis && bootMirrors ? makeVisFlatPipeline(mod, true, false, false) : Promise.resolve(null),
            bootSparseVis && bootMirrors ? makeVisEdgePipeline(mod, true, false, false) : Promise.resolve(null),
          ])
          return { mod, plain, mirrors, coarsePlain, flatPlain, edgePlain, coarseMirrors, flatMirrors, edgeMirrors }
        })
      : Promise.resolve({ mod: null, plain: null, mirrors: null, coarsePlain: null, flatPlain: null, edgePlain: null, coarseMirrors: null, flatMirrors: null, edgeMirrors: null }),
    bootHalfGbuf ? withShader(device, 'march-half-gbuf', halfGbufCode(traceDeps), (mod) => makeHalfGbufPipeline(mod)) : Promise.resolve<GPURenderPipeline | null>(null),
    bootSplitRefl
      ? withShader(device, 'march-refl', reflCode(world, reflDeps, canF16), async (mod) => {
          const [cls, trDay, trNight, den, envDay, envNight] = await Promise.all([
            makeReflClassifyPipeline(mod),
            makeReflTracePipeline(mod, false),
            eagerNight ? makeReflTracePipeline(mod, true) : Promise.resolve(null),
            makeReflDenoisePipeline(mod),
            makeEnvProbePipeline(mod, false),
            eagerNight ? makeEnvProbePipeline(mod, true) : Promise.resolve(null),
          ])
          return { mod, cls, trDay, trNight, den, envDay, envNight }
        })
      : Promise.resolve({ mod: null, cls: null, trDay: null, trNight: null, den: null, envDay: null, envNight: null }),
    bootSplitRefl ? createEnvProbe(device, envProbeOpts(requestedEnvProbeSize)) : Promise.resolve<EnvProbe | null>(null),
    bootSunCompute ? makeSunUpdater() : Promise.resolve<ComputeSunUpdater | null>(null),
    bootGtaoPass ? import('./gtao.ts').then(({ createGtao }) => createGtao(device, gtaoMax, { halfRes: true, temporal: taaMetaOn, visInput: true, skipPrivateRaw: true })) : Promise.resolve<GtaoPass | null>(null),
    bootGi ? makeVoxelizer() : Promise.resolve<WorldVoxelizer | null>(null),
  ])
  const initMirrors = shadeInit.mirrorsPipe
  const initPlain = shadeInit.plainPipe
  const initVisPlain = visInit.plain
  const initVisMirrors = visInit.mirrors
  const initVisCoarsePlain = visInit.coarsePlain
  const initVisFlatPlain = visInit.flatPlain
  const initVisEdgePlain = visInit.edgePlain
  const initVisCoarseMirrors = visInit.coarseMirrors
  const initVisFlatMirrors = visInit.flatMirrors
  const initVisEdgeMirrors = visInit.edgeMirrors

  let reshadeGen = 0
  let secondaryWarmStarted = !deferNonCritical
  let shadeModNow = shadeInit.mod
  let visModNow = visInit.mod
  let reflModNow: GPUShaderModule | null = reflInit.mod
  let beamPipeline: GPUComputePipeline | null = initBeam
  let visPodiumPipeline: GPUComputePipeline | null = initVisPodium
  let sunPipeline: GPURenderPipeline | null = initSun
  let halfGbufPipeline: GPURenderPipeline | null = initHalfGbuf
  let reflClassifyPipe: GPUComputePipeline | null = reflInit.cls
  let reflTraceDayPipe: GPUComputePipeline | null = reflInit.trDay
  let reflTraceNightPipe: GPUComputePipeline | null = reflInit.trNight
  let reflDenoisePipe: GPUComputePipeline | null = reflInit.den
  let envProbeDayPipe: GPUComputePipeline | null = reflInit.envDay
  let envProbeNightPipe: GPUComputePipeline | null = reflInit.envNight
  let envProbe: EnvProbe | null = initEnvProbe
  // A resized probe waits here until the next `updateEnvProbe`, so it never swaps mid-encode.
  let pendingEnvProbe: EnvProbe | null = null
  let envProbeResize = 0
  let envProbeBind1: GPUBindGroup | null = null
  const adoptPendingEnvProbe = () => {
    if (!pendingEnvProbe) return
    const old = envProbe
    envProbe = pendingEnvProbe
    pendingEnvProbe = null
    envProbeBind1 = null
    // Frames already submitted may still sample the old cubemap; destroy it once that work drains.
    if (old) void device.queue.onSubmittedWorkDone().then(() => old.destroy(), () => old.destroy())
  }
  const lastDrawAnchor: [number, number, number] = [0, 0, 0]
  let beamLoading: Promise<void> | null = null
  const ensureBeam = () => {
    if (!hasCompute || !BEAM_ON || beamPipeline || beamLoading) return
    const gen = reshadeGen
    beamLoading = shader(device, 'march-beam', beamCode(world, traceDeps, behind))
      .then((mod) => makeBeamPipeline(mod))
      .then(
        (pipe) => { if (pipe && gen === reshadeGen && !beamPipeline) beamPipeline = pipe },
        (error: unknown) => { console.error('The march-beam pipeline could not be compiled', error) },
      ).finally(() => { beamLoading = null })
  }
  let visPodiumLoading: Promise<void> | null = null
  const ensureVisPodium = () => {
    if (!hasCompute || visPodiumPipeline || visPodiumLoading) return
    const gen = reshadeGen
    visPodiumLoading = shader(device, 'march-vis-podium', visPodiumCode(traceDeps))
      .then((mod) => makeVisPodiumPipeline(mod))
      .then(
        (pipe) => { if (pipe && gen === reshadeGen && !visPodiumPipeline) visPodiumPipeline = pipe },
        (error: unknown) => { console.error('The march-vis-podium pipeline could not be compiled', error) },
      ).finally(() => { visPodiumLoading = null })
  }
  let sunRenderLoading: Promise<void> | null = null
  const ensureSunRender = () => {
    if (sunPipeline || sunRenderLoading) return
    const gen = reshadeGen
    sunRenderLoading = shader(device, 'march-sun', sunCode(world, traceDeps))
      .then((mod) => sunning(mod))
      .then(
        (pipe) => { if (gen === reshadeGen && !sunPipeline) sunPipeline = pipe },
        (error: unknown) => { console.error('The march-sun pipeline could not be compiled', error) },
      ).finally(() => { sunRenderLoading = null })
  }
  let sunUpdaterLoading: Promise<void> | null = null
  const ensureSunUpdater = () => {
    if (!hasCompute || !SUN_COMPUTE_ON || sunUpdater || sunUpdaterLoading) return
    const gen = reshadeGen
    sunUpdaterLoading = makeSunUpdater().then(
      (u) => {
        if (!u) return
        if (gen === reshadeGen && !sunUpdater) sunUpdater = u
        else u.destroy()
      },
      (error: unknown) => { console.error('The march-sun-compute pipeline could not be compiled', error) },
    ).finally(() => { sunUpdaterLoading = null })
  }
  let halfGbufLoading: Promise<void> | null = null
  const ensureHalfGbuf = () => {
    if (!hasCompute || behind || halfGbufPipeline || halfGbufLoading) return
    halfGbufLoading = shader(device, 'march-half-gbuf', halfGbufCode(traceDeps))
      .then((mod) => makeHalfGbufPipeline(mod))
      .then(
        (pipe) => { if (pipe && !halfGbufPipeline) halfGbufPipeline = pipe },
        (error: unknown) => { console.error('The march-half-gbuf pipeline could not be compiled', error) },
      ).finally(() => { halfGbufLoading = null })
  }
  let reflModLoading: Promise<GPUShaderModule | null> | null = null
  const ensureReflMod = (): Promise<GPUShaderModule | null> => {
    if (!hasCompute || behind) return Promise.resolve(null)
    if (reflModNow) return Promise.resolve(reflModNow)
    if (reflModLoading) return reflModLoading
    const gen = reshadeGen
    reflModLoading = shader(device, 'march-refl', reflCode(world, reflDeps, canF16)).then(
      (mod) => { if (gen === reshadeGen) reflModNow = mod; return gen === reshadeGen ? mod : reflModNow },
      (error: unknown) => { console.error('The march-refl shader module could not be compiled', error); return null },
    ).finally(() => { reflModLoading = null })
    return reflModLoading
  }
  let reflLoading: Promise<void> | null = null
  const ensureReflPipelines = () => {
    if (!hasCompute || behind || !splitReflOn) return
    if (reflClassifyPipe && reflTraceDayPipe && reflDenoisePipe && envProbeDayPipe && envProbe) return
    if (reflLoading) return
    const gen = reshadeGen
    const needNightNow = day < 0.35 || lightsNow() > 0 || screen.up > 0
    reflLoading = (async () => {
      const [mod, probe] = await Promise.all([
        ensureReflMod(),
        envProbe ? Promise.resolve(envProbe) : createEnvProbe(device, envProbeOpts(requestedEnvProbeSize)),
      ])
      if (!mod || gen !== reshadeGen) {
        if (probe && probe !== envProbe) probe.destroy()
        return
      }
      const [cls, trDay, den, envDay] = await Promise.all([
        reflClassifyPipe ? Promise.resolve(reflClassifyPipe) : makeReflClassifyPipeline(mod),
        reflTraceDayPipe ? Promise.resolve(reflTraceDayPipe) : makeReflTracePipeline(mod, false),
        reflDenoisePipe ? Promise.resolve(reflDenoisePipe) : makeReflDenoisePipeline(mod),
        envProbeDayPipe ? Promise.resolve(envProbeDayPipe) : makeEnvProbePipeline(mod, false),
      ])
      if (gen !== reshadeGen) {
        if (probe && probe !== envProbe) probe.destroy()
        return
      }
      reflClassifyPipe = cls
      reflTraceDayPipe = trDay
      reflDenoisePipe = den
      envProbeDayPipe = envDay
      if (!envProbe && probe) {
        envProbe = probe
        envProbeBind1 = null
      }
      if (needNightNow) ensureReflNightPipelines()
    })().catch((error: unknown) => {
      console.error('The march-refl compute pipelines could not be compiled', error)
    }).finally(() => { reflLoading = null })
  }
  let reflNightLoading: Promise<void> | null = null
  const ensureReflNightPipelines = () => {
    if (!hasCompute || behind || !splitReflOn) return
    if (reflTraceNightPipe && envProbeNightPipe) return
    if (reflNightLoading) return
    const gen = reshadeGen
    reflNightLoading = (async () => {
      const mod = await ensureReflMod()
      if (!mod || gen !== reshadeGen) return
      const [trNight, envNight] = await Promise.all([
        reflTraceNightPipe ? Promise.resolve(reflTraceNightPipe) : makeReflTracePipeline(mod, true),
        envProbeNightPipe ? Promise.resolve(envProbeNightPipe) : makeEnvProbePipeline(mod, true),
      ])
      if (gen !== reshadeGen) return
      reflTraceNightPipe = trNight
      envProbeNightPipe = envNight
    })().catch((error: unknown) => {
      console.error('The march-refl night compute pipelines could not be compiled', error)
    }).finally(() => { reflNightLoading = null })
  }
  let sunUpdater: ComputeSunUpdater | null = initSunUpdater
  let marchDestroyed = false
  let gtaoPass: GtaoPass | null = initGtao
  let gtaoGrowing: Promise<void> | null = null
  let gtaoFailed = false
  let voxelizer: WorldVoxelizer | null = initVoxelizer
  let voxelizerLoading: Promise<void> | null = null
  let voxelizerFailed = false
  const ensureVoxelizer = () => {
    if (marchDestroyed || !hasCompute || behind || voxelizer || voxelizerLoading || voxelizerFailed) return
    voxelizerLoading = import('./gi-world.ts').then(({ createWorldVoxelizer }) => createWorldVoxelizer(
      device,
      world,
      { GLOBALS, sunlitText, LIT_LETTERS, EDITS },
      { globals, looks, sunMap: sunMaps.all },
    )).then(
      (v) => {
        if (marchDestroyed) { v.destroy(); return }
        voxelizer = v
        voxelizer.rebind()
        if (extGi && !behind) {
          warmShade(true, false, false, under, false, undefined, format, false, defaultUseGtao(), false, true, false)
        }
      },
      (error: unknown) => { voxelizerFailed = true; console.error('WorldVoxelizer lazy init failed', error) },
    ).finally(() => { voxelizerLoading = null })
  }
  let lastGtaoRan = false
  let lastShadeKey = '', lastShadeWanted = false
  let lastGiRan = false
  let lastRestirRan = false
  let lastReflRan = false

  // 1x1 fallbacks bound when GTAO, GI, or ReSTIR-DI are disabled or unavailable.
  const gtaoFallbackTex = device.createTexture({ label: 'march-gtao-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: gtaoFallbackTex }, new Uint16Array([0x3c00, 0x7bff, 0, 0]), { bytesPerRow: 8 }, [1, 1])
  const gtaoFallbackView = gtaoFallbackTex.createView()

  const zeroHalfTex = device.createTexture({ label: 'march-moonshot-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: zeroHalfTex }, new Uint16Array([0, 0, 0, 0]), { bytesPerRow: 8 }, [1, 1])
  const zeroHalfView = zeroHalfTex.createView()
  const zeroHalfArrayTex = device.createTexture({ label: 'march-restir-array-fallback', size: [1, 1, 2], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: zeroHalfArrayTex }, new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0]), { bytesPerRow: 8, rowsPerImage: 1 }, [1, 1, 2])
  const zeroHalfArrayView = zeroHalfArrayTex.createView({ dimension: '2d-array', arrayLayerCount: 2 })
  let restirPackedTex: GPUTexture | null = null
  let restirPackedView: GPUTextureView | null = null
  let restirPackedW = 0
  let restirPackedH = 0
  const ensureRestirPacked = (w: number, h: number): GPUTexture => {
    if (!restirPackedTex || restirPackedW < w || restirPackedH < h) {
      restirPackedTex?.destroy()
      restirPackedW = Math.max(restirPackedW, w)
      restirPackedH = Math.max(restirPackedH, h)
      restirPackedTex = device.createTexture({
        label: 'march-restir-packed',
        size: [restirPackedW, restirPackedH, 2],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      restirPackedView = restirPackedTex.createView({ dimension: '2d-array', arrayLayerCount: 2 })
    }
    return restirPackedTex
  }

  let sparseVisOn: boolean = sparseVisInit
  const visPipelines = new Map<string, GPUComputePipeline>()
  if (initVisPlain) visPipelines.set(visKeyOf(false, false, false), initVisPlain)
  if (initVisMirrors) visPipelines.set(visKeyOf(true, false, false), initVisMirrors)
  const visMaking = new Map<string, Promise<unknown>>()
  const visCoarsePipelines = new Map<string, GPUComputePipeline>()
  const visFlatPipelines = new Map<string, GPUComputePipeline>()
  const visEdgePipelines = new Map<string, GPUComputePipeline>()
  if (initVisCoarsePlain) visCoarsePipelines.set(visKeyOf(false, false, false), initVisCoarsePlain)
  if (initVisFlatPlain) visFlatPipelines.set(visKeyOf(false, false, false), initVisFlatPlain)
  if (initVisEdgePlain) visEdgePipelines.set(visKeyOf(false, false, false), initVisEdgePlain)
  if (initVisCoarseMirrors) visCoarsePipelines.set(visKeyOf(true, false, false), initVisCoarseMirrors)
  if (initVisFlatMirrors) visFlatPipelines.set(visKeyOf(true, false, false), initVisFlatMirrors)
  if (initVisEdgeMirrors) visEdgePipelines.set(visKeyOf(true, false, false), initVisEdgeMirrors)
  const visSparseMaking = new Map<string, Promise<unknown>>()

  const shadePipelines = new Map<string, GPURenderPipeline>([[shadeKeyOf(false, false, false, false, false, format, false, initUseGtao), initPlain]])
  if (initMirrors) shadePipelines.set(shadeKeyOf(true, false, false, false, false, format, false, initUseGtao, false, false, false, initUseSplitRefl), initMirrors)
  const shadeMaking = new Map<string, Promise<unknown>>()
  const drawnShadePipelines = new WeakSet<GPURenderPipeline>()
  let coldShadeDraws = 0
  let coldShadePending = false
  let coldShadeToken = 0
  let lastDrawnShade: {
    pipeline: GPURenderPipeline
    mirrors: boolean
    foggy: boolean
    night: boolean
    isUnder: boolean
    occ: boolean
    useGtao: boolean
    useCluster: boolean
    useClusterGobo: boolean
    useGi: boolean
    useRestir: boolean
    useSplitRefl: boolean
    useCaustics: boolean
    useFastShade: boolean
    useAutotile: boolean
    trackCMask: number
    useStudioPodium: boolean
    format: GPUTextureFormat
  } | null = null
  let probeShadeMod: GPUShaderModule | null = null
  let probeShadeLayout1: GPUBindGroupLayout | null = null
  let probeShadeLayout: GPUPipelineLayout | null = null
  const probeShadePipelines = new Map<string, GPURenderPipeline>()
  let mirrorsStarted = bootMirrors
  let mirrorsReady = bootMirrors

  const warmSparseVis = (mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp = false) => {
    if (!hasCompute || !visModNow || !sparseVisOn || isUnder) return
    const k = visKeyOf(mirrors, far, isUnder, foliageWarp)
    if ((visCoarsePipelines.has(k) && visFlatPipelines.has(k) && visEdgePipelines.has(k)) || visSparseMaking.has(k)) return
    const of = visModNow
    const p = Promise.all([
      makeVisCoarsePipeline(of, mirrors, far, isUnder, foliageWarp),
      makeVisFlatPipeline(of, mirrors, far, isUnder, foliageWarp),
      makeVisEdgePipeline(of, mirrors, far, isUnder, foliageWarp),
    ]).then(
      ([coarse, flat, edge]) => {
        if (coarse && flat && edge && of === visModNow) {
          visCoarsePipelines.set(k, coarse)
          visFlatPipelines.set(k, flat)
          visEdgePipelines.set(k, edge)
        }
      },
      (error: unknown) => { console.error('The sparse vis compute pipeline could not be compiled', error) },
    ).finally(() => { if (visSparseMaking.get(k) === p) visSparseMaking.delete(k) })
    visSparseMaking.set(k, p)
  }

  const warmVis = (mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp = false) => {
    if (!hasCompute || !visModNow) return
    warmSparseVis(mirrors, far, isUnder, foliageWarp)
    const k = visKeyOf(mirrors, far, isUnder, foliageWarp)
    if (visPipelines.has(k) || visMaking.has(k)) return
    const of = visModNow
    const p = makeVisPipeline(of, mirrors, far, isUnder, foliageWarp).then(
      (ready) => { if (ready && of === visModNow && !visPipelines.has(k)) visPipelines.set(k, ready) },
      (error: unknown) => { console.error('The vis compute pipeline could not be compiled', error) },
    ).finally(() => { if (visMaking.get(k) === p) visMaking.delete(k) })
    visMaking.set(k, p)
  }
  const requireVisPipeline = (mirrors: boolean, far: boolean, isUnder: boolean, foliageWarp = false) => {
    const k = visKeyOf(mirrors, far, isUnder, foliageWarp)
    let p = visPipelines.get(k)
    if (!p && visModNow) {
      mark(SHADER_COMPILE)
      p = createComputePipeline(device, visDesc(visModNow, mirrors, far, isUnder, foliageWarp), { warmPhase: 'boot', allowSync: true })
      visPipelines.set(k, p)
    }
    return p!
  }

  const defaultUseGtao = () => gtaoWanted && hasCompute && !behind && (deferNonCritical || gtaoPass !== null)
  const warmShadeWith = (mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ = false, onReady?: () => void, targetFormat: GPUTextureFormat = format, readback = false, useGtao = defaultUseGtao(), useCluster = false, useGi = false, useRestir = false, useSplitRefl = defaultSplitRefl(mirrors), useClusterGobo = false, useCaustics = false, useStudioPodium = podiumBoot) => {
    const k = shadeKeyOf(mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium)
    if (shadePipelines.has(k) || shadeMaking.has(k)) return
    const of = shadeModNow
    const p = shadingAs(of, mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium).then(
      (ready) => { if (of === shadeModNow) { if (!shadePipelines.has(k)) shadePipelines.set(k, ready); onReady?.() } },
      (error: unknown) => { console.error('The march pipeline could not be compiled', error) },
    ).finally(() => { if (shadeMaking.get(k) === p) shadeMaking.delete(k) })
    shadeMaking.set(k, p)
  }
  const warmShade = (mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ = false, onReady?: () => void, targetFormat: GPUTextureFormat = format, readback = false, useGtao = defaultUseGtao(), useCluster = false, useGi = false, useRestir = false) => {
    warmShadeWith(mirrors, foggy, night, isUnder, occ, onReady, targetFormat, readback, useGtao, useCluster, useGi, useRestir, defaultSplitRefl(mirrors))
  }
  // Background-warm the daytime blast/local-light and daytime GI mirrors variants so boot and explosions never hitch.
  if (initMirrors && !behind) {
    warmShadeWith(true, false, true, false, true, undefined, format, false, initUseGtao, false, false, false, initUseSplitRefl)
    if (giOn) warmShadeWith(true, false, false, false, false, undefined, format, false, initUseGtao, false, true, false, initUseSplitRefl)
  }
  const requireShadePipelineWith = (mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ = false, targetFormat: GPUTextureFormat = format, readback = false, useGtao = false, useCluster = false, useGi = false, useRestir = false, useSplitRefl = false, useClusterGobo = false, useCaustics = false, useStudioPodium = podiumBoot) => {
    const k = shadeKeyOf(mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium)
    let p = shadePipelines.get(k)
    if (!p) {
      mark(SHADER_COMPILE)
      p = createRenderPipeline(device, shadeDesc(shadeModNow, mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, useStudioPodium), { warmPhase: 'boot', allowSync: true })
      shadePipelines.set(k, p)
    }
    return p
  }
  const requireShadePipeline = (mirrors: boolean, foggy: boolean, night: boolean, isUnder: boolean, occ = false, targetFormat: GPUTextureFormat = format, readback = false, useGtao = false, useCluster = false, useGi = false, useRestir = false) => {
    return requireShadePipelineWith(mirrors, foggy, night, isUnder, occ, targetFormat, readback, useGtao, useCluster, useGi, useRestir, false)
  }

  // ── Persistent grow-only Visibility, Beam & Half-Res G-Buffer textures (0 reallocs across steer scale changes!) ──
  const traceParams = device.createBuffer({ label: 'march-trace-params', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const shadeExtra = device.createBuffer({ label: 'march-shade-extra', size: SHADE_EXTRA_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const traceParamsRaw = new ArrayBuffer(64)
  const traceParamsU32 = new Uint32Array(traceParamsRaw)
  const traceParamsF32 = new Float32Array(traceParamsRaw)
  const shadeExtraRaw = new ArrayBuffer(SHADE_EXTRA_BYTES)
  const shadeExtraBuf = new Float32Array(shadeExtraRaw)
  const shadeExtraU32 = new Uint32Array(shadeExtraRaw)

  let visAllocW = 0, visAllocH = 0
  let coarseAllocW = 0, coarseAllocH = 0
  let halfAllocW = 0, halfAllocH = 0
  let beamTex: GPUTexture | null = null, beamView: GPUTextureView
  let vis0Tex: GPUTexture | null = null, vis0View: GPUTextureView
  let vis1Tex: GPUTexture | null = null, vis1View: GPUTextureView
  let vis0CoarseTex: GPUTexture | null = null, vis0CoarseView: GPUTextureView | null = null
  let vis1CoarseTex: GPUTexture | null = null, vis1CoarseView: GPUTextureView | null = null
  let halfDepthTex: GPUTexture | null = null, halfDepthView: GPUTextureView
  let halfGeomView: GPUTextureView | null = null
  let halfVelTex: GPUTexture | null = null, halfVelView: GPUTextureView
  let halfMatTex: GPUTexture | null = null, halfMatView: GPUTextureView
  let halfAlbedoTex: GPUTexture | null = null, halfAlbedoView: GPUTextureView
  const marchGraph = createRenderGraph(device, { cullUnused: false, mergePasses: true })
  let beamBind1: GPUBindGroup | null = null
  let visBind1: GPUBindGroup | null = null
  let visCoarseBind1: GPUBindGroup | null = null
  let visFlatBind1: GPUBindGroup | null = null
  let visEdgeBind1: GPUBindGroup | null = null
  let edgeArgsResetBuf: GPUBuffer | null = null
  let edgeArgsBuf: GPUBuffer | null = null
  let edgeArgsReadBuf: GPUBuffer | null = null
  let edgeListBuf: GPUBuffer | null = null
  let edgeListCapPixels = 0
  let halfGbufBind1: GPUBindGroup | null = null
  let shadeBind1: GPUBindGroup | null = null
  let shadeBind1Refl: [GPUBindGroup, GPUBindGroup] | null = null
  let boundGiView: GPUTextureView = zeroHalfView
  let boundRestirView: GPUTextureView = zeroHalfArrayView

  // Grow-only Pass 1.6 compacted reflection resources (allocated lazily ONLY when splitRefl runs -> 0 bytes on phones).
  const reflParamsRaw = new ArrayBuffer(48)
  const reflParamsU32 = new Uint32Array(reflParamsRaw)
  const reflParamsF32 = new Float32Array(reflParamsRaw)
  let reflParamsBuf: GPUBuffer | null = null
  let reflArgsResetBuf: GPUBuffer | null = null
  let reflArgsBuf: GPUBuffer | null = null
  let reflArgsReadBuf: GPUBuffer | null = null
  let reflListBuf: GPUBuffer | null = null
  let reflListCap = 0
  let reflAllocW = 0, reflAllocH = 0
  let reflReallocs = 0, reflDispatches = 0
  let reflRawView: GPUTextureView | null = null
  let reflBoundRawView: GPUTextureView | null = null
  let reflHistTex: [GPUTexture, GPUTexture] | null = null, reflHistView: [GPUTextureView, GPUTextureView] | null = null
  let reflMetaTex: [GPUTexture, GPUTexture] | null = null, reflMetaView: [GPUTextureView, GPUTextureView] | null = null
  let reflWorldBind0: GPUBindGroup | null = null
  let reflSkyBind2: GPUBindGroup | null = null
  let reflClassifyBind1: GPUBindGroup | null = null
  let reflTraceBind1: GPUBindGroup | null = null
  let reflDenoiseBind1: [GPUBindGroup, GPUBindGroup] | null = null
  let reflPing = 0
  let prevReflW = 0, prevReflH = 0, prevFullW = 0, prevFullH = 0
  let reflNeedsReset = true
  let reflAutoFrame = 0
  let lastReflTiles = 0

  const makeShadeBind1With = (reflView: GPUTextureView) => device.createBindGroup({
    layout: shadeLayout1,
    entries: [
      { binding: 0, resource: vis0View },
      { binding: 1, resource: vis1View },
      { binding: 2, resource: { buffer: shadeExtra } },
      { binding: 3, resource: gtaoPass ? gtaoPass.view : gtaoFallbackView },
      { binding: 4, resource: boundGiView },
      { binding: 5, resource: boundRestirView },
      { binding: 6, resource: halfGeomView ?? zeroHalfView },
      { binding: 7, resource: reflView },
    ],
  })

  const rebuildShadeBind1 = () => {
    if (!vis0View || !vis1View) return
    shadeBind1 = makeShadeBind1With(zeroHalfView)
    shadeBind1Refl = reflHistView ? [makeShadeBind1With(reflHistView[0]), makeShadeBind1With(reflHistView[1])] : null
  }

  const ensureGtaoSize = (needW: number, needH: number) => {
    if (marchDestroyed || !gtaoWanted || !hasCompute || behind || gtaoGrowing || gtaoFailed) return
    if (gtaoPass && needW <= gtaoMax[0] && needH <= gtaoMax[1]) return
    const nextMax: [number, number] = [Math.max(gtaoMax[0], needW), Math.max(gtaoMax[1], needH)]
    gtaoGrowing = import('./gtao.ts')
      .then(({ createGtao }) => createGtao(device, nextMax, { halfRes: true, temporal: taaMetaOn, visInput: true, skipPrivateRaw: true }))
      .then(
        (nextPass) => {
          if (marchDestroyed) { nextPass.destroy(); return }
          const oldPass = gtaoPass
          gtaoPass = nextPass
          gtaoMax = nextMax
          rebuildShadeBind1()
          if (oldPass) {
            const done = device.queue.onSubmittedWorkDone?.()
            if (done) void done.then(() => oldPass.destroy(), () => oldPass.destroy())
            else oldPass.destroy()
          }
        },
        (error: unknown) => { gtaoFailed = true; console.error('GTAO init/resize failed', error) },
      ).finally(() => { gtaoGrowing = null })
  }

  const ensureHalfGbufTextures = (w: number, h: number) => {
    const needHalfW = Math.max(1, (w + 1) >> 1)
    const needHalfH = Math.max(1, (h + 1) >> 1)
    if (needHalfW <= halfAllocW && needHalfH <= halfAllocH && halfDepthTex && halfVelTex && halfMatTex && halfAlbedoTex) return
    halfAllocW = Math.max(halfAllocW, needHalfW)
    halfAllocH = Math.max(halfAllocH, needHalfH)
    halfDepthTex?.destroy()
    halfVelTex?.destroy()
    halfMatTex?.destroy()
    halfAlbedoTex?.destroy()
    halfDepthTex = device.createTexture({ label: 'march-half-depth', size: [halfAllocW, halfAllocH], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    halfVelTex = device.createTexture({ label: 'march-half-vel', size: [halfAllocW, halfAllocH], format: VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    halfMatTex = device.createTexture({ label: 'march-half-mat', size: [halfAllocW, halfAllocH], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    halfAlbedoTex = device.createTexture({ label: 'march-half-albedo', size: [halfAllocW, halfAllocH], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    halfDepthView = halfDepthTex.createView()
    halfVelView = halfVelTex.createView()
    halfMatView = halfMatTex.createView()
    halfAlbedoView = halfAlbedoTex.createView()
    rebuildShadeBind1()
  }

  const ensureVisTextures = (w: number, h: number) => {
    const needW = Math.max(1, w), needH = Math.max(1, h)
    if (needW <= visAllocW && needH <= visAllocH && beamTex && vis0Tex && vis1Tex) return
    visAllocW = Math.max(visAllocW, needW)
    visAllocH = Math.max(visAllocH, needH)
    const bw = Math.max(1, Math.ceil(visAllocW / 4))
    const bh = Math.max(1, Math.ceil(visAllocH / 4))
    beamTex?.destroy()
    vis0Tex?.destroy()
    vis1Tex?.destroy()
    beamTex = device.createTexture({ label: 'march-beam', size: [bw, bh], format: 'r32float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
    vis0Tex = device.createTexture({ label: 'march-vis0', size: [visAllocW, visAllocH], format: 'rgba32uint', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC })
    vis1Tex = device.createTexture({ label: 'march-vis1', size: [visAllocW, visAllocH], format: 'rgba32float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC })
    beamView = beamTex.createView()
    vis0View = vis0Tex.createView()
    vis1View = vis1Tex.createView()
    beamBind1 = device.createBindGroup({
      layout: beamLayout1,
      entries: [{ binding: 0, resource: { buffer: traceParams } }, { binding: 1, resource: beamView }],
    })
    visBind1 = device.createBindGroup({
      layout: visLayout1,
      entries: [
        { binding: 0, resource: { buffer: traceParams } },
        { binding: 1, resource: beamView },
        { binding: 2, resource: vis0View },
        { binding: 3, resource: vis1View },
      ],
    })
    halfGbufBind1 = device.createBindGroup({
      layout: halfGbufLayout1,
      entries: [
        { binding: 0, resource: { buffer: shadeExtra } },
        { binding: 1, resource: vis0View },
        { binding: 2, resource: vis1View },
      ],
    })
    visCoarseBind1 = null
    visFlatBind1 = null
    visEdgeBind1 = null
    reflClassifyBind1 = null
    reflTraceBind1 = null
    reflDenoiseBind1 = null
    neonBind = null
    sdfClayBind = null
    if (halfDepthTex) ensureHalfGbufTextures(visAllocW, visAllocH)
    rebuildShadeBind1()
  }

  const ensureCoarseVisTextures = (w: number, h: number) => {
    const needW = Math.max(1, (w + 1) >> 1)
    const needH = Math.max(1, (h + 1) >> 1)
    const needPixels = Math.max(1, w * h)
    if (!edgeArgsResetBuf) {
      edgeArgsResetBuf = device.createBuffer({ label: 'march-vis-edge-reset', size: 16, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true })
      new Uint32Array(edgeArgsResetBuf.getMappedRange()).set([0, 1, 1, 0])
      edgeArgsResetBuf.unmap()
    }
    if (!edgeArgsBuf) {
      edgeArgsBuf = device.createBuffer({ label: 'march-vis-edge-args', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
      visFlatBind1 = null
      visEdgeBind1 = null
    }
    if (needPixels > edgeListCapPixels || !edgeListBuf) {
      edgeListCapPixels = Math.max(edgeListCapPixels, needPixels)
      edgeListBuf?.destroy()
      edgeListBuf = device.createBuffer({ label: 'march-vis-edge-list', size: edgeListCapPixels * 4, usage: GPUBufferUsage.STORAGE })
      visFlatBind1 = null
      visEdgeBind1 = null
    }
    if (needW > coarseAllocW || needH > coarseAllocH || !vis0CoarseTex || !vis1CoarseTex) {
      coarseAllocW = Math.max(coarseAllocW, needW)
      coarseAllocH = Math.max(coarseAllocH, needH)
      vis0CoarseTex?.destroy()
      vis1CoarseTex?.destroy()
      vis0CoarseTex = device.createTexture({ label: 'march-vis0-coarse', size: [coarseAllocW, coarseAllocH], format: 'rgba32uint', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
      vis1CoarseTex = device.createTexture({ label: 'march-vis1-coarse', size: [coarseAllocW, coarseAllocH], format: 'rgba32float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING })
      vis0CoarseView = vis0CoarseTex.createView()
      vis1CoarseView = vis1CoarseTex.createView()
      visCoarseBind1 = null
      visFlatBind1 = null
    }
    if (!visCoarseBind1) {
      visCoarseBind1 = device.createBindGroup({
        layout: visLayout1,
        entries: [
          { binding: 0, resource: { buffer: traceParams } },
          { binding: 1, resource: beamView },
          { binding: 2, resource: vis0CoarseView! },
          { binding: 3, resource: vis1CoarseView! },
        ],
      })
    }
    if (!visFlatBind1) {
      visFlatBind1 = device.createBindGroup({
        layout: visFlatLayout1,
        entries: [
          { binding: 0, resource: { buffer: traceParams } },
          { binding: 1, resource: beamView },
          { binding: 2, resource: vis0View },
          { binding: 3, resource: vis1View },
          { binding: 4, resource: vis0CoarseView! },
          { binding: 5, resource: vis1CoarseView! },
          { binding: 6, resource: { buffer: edgeArgsBuf } },
          { binding: 7, resource: { buffer: edgeListBuf } },
        ],
      })
    }
    if (!visEdgeBind1) {
      visEdgeBind1 = device.createBindGroup({
        layout: visEdgeLayout1,
        entries: [
          { binding: 0, resource: { buffer: traceParams } },
          { binding: 1, resource: beamView },
          { binding: 2, resource: vis0View },
          { binding: 3, resource: vis1View },
          { binding: 8, resource: { buffer: edgeArgsBuf } },
          { binding: 9, resource: { buffer: edgeListBuf } },
        ],
      })
    }
  }
  // ── Lazy additive neon-wash pass over vis0/vis1 for marched cells (#429) ──
  // Kept out of the 1,500-line march-shade mega-shader so night/day/park frames pay zero shader cost and
  // approaching a neon sign compiles a tiny ~60-line additive pass in milliseconds instead of duplicating march-shade.
  const neonLayout = device.createBindGroupLayout({
    label: 'march-neon-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  const neonPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [neonLayout] })
  const neonPassCode = () => /* wgsl */ `
${GLOBALS}
struct Material { colour: vec3f, wander: f32, rough: f32, mirror: f32, glow: f32, metallic: f32 }
struct NeonLooks { palette: array<vec4f, 256>, material: array<Material, 16> }
struct NeonExtra { prevViewProj: mat4x4f, info: vec4f, jitter: vec4f }
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<uniform> looks: NeonLooks;
@group(0) @binding(2) var vis0Tex: texture_2d<u32>;
@group(0) @binding(3) var vis1Tex: texture_2d<f32>;
@group(0) @binding(4) var<uniform> shadeExtra: NeonExtra;
${AIR}
${NOISE}
${FOG}
${NEON_LIGHT}
fn neonFace(idx: u32) -> vec3f {
  switch idx {
    case 1u: { return vec3f(1.0, 0.0, 0.0); }
    case 2u: { return vec3f(-1.0, 0.0, 0.0); }
    case 3u: { return vec3f(0.0, 1.0, 0.0); }
    case 4u: { return vec3f(0.0, -1.0, 0.0); }
    case 5u: { return vec3f(0.0, 0.0, 1.0); }
    case 6u: { return vec3f(0.0, 0.0, -1.0); }
    default: { return vec3f(0.0); }
  }
}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let dark = clamp(g.weather.z * 3.0, 0.0, 1.0);
  if (dark <= 0.0) { return vec4f(0.0); }
  let px = vec2i(at.xy);
  let v0 = textureLoad(vis0Tex, px, 0);
  let v1 = textureLoad(vis1Tex, px, 0);
  let packed = v0.w;
  let hitValid = ((packed >> 23u) & 1u) != 0u;
  let hasPane = ((packed >> 24u) & 1u) != 0u && v1.y >= 0.0;
  if (!hitValid && !hasPane) { return vec4f(0.0); }
  let jitUV = (at.xy + shadeExtra.jitter.xy) / g.res;
  let uv = jitUV * 2.0 - 1.0;
  var rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  rd = select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
  var t = v1.x;
  var n = neonFace((packed >> 20u) & 7u);
  var stuff = packed & 15u;
  var ci = (packed >> 8u) & 255u;
  if (hasPane) {
    let pMeta = u32(v1.z);
    t = v1.y;
    n = neonFace((pMeta >> 12u) & 7u);
    stuff = 11u;
    ci = pMeta & 255u;
  }
  if (t < 0.0) { return vec4f(0.0); }
  if (dot(n, n) < 0.5) { n = -rd; }
  let m = looks.material[stuff];
  let albedo = select(m.colour, looks.palette[ci].rgb, ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u));
  var add = neonLight(g.eye + rd * t, n, rd, albedo, m.rough) * dark;
  if (add.r + add.g + add.b <= 0.0) { return vec4f(0.0); }
  add *= 1.0 - haze(rd, t);
  if (g.fog.x > 0.0) { add *= 1.0 - fogged(rd, t).x; }
  return vec4f(max(add, vec3f(0.0)), 0.0);
}
`
  let neonModPromise: Promise<GPUShaderModule> | null = null
  const neonPipelines = new Map<GPUTextureFormat, GPURenderPipeline>()
  const neonMaking = new Set<GPUTextureFormat>()
  let neonBind: GPUBindGroup | null = null
  const warmMarchNeon = (targetFormat: GPUTextureFormat) => {
    if (neonPipelines.has(targetFormat) || neonMaking.has(targetFormat)) return
    neonMaking.add(targetFormat)
    neonModPromise ??= shader(device, 'march-neon', neonPassCode())
    void neonModPromise.then((module) => createRenderPipelineAsync(device, {
      label: `march-neon (${targetFormat})`,
      layout: neonPipelineLayout,
      vertex: { module, entryPoint: 'vs' },
      fragment: {
        module,
        entryPoint: 'fs',
        targets: [{
          format: targetFormat,
          blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } },
        }],
      },
    }, { warmPhase: 'first5m' })).then(
      (p) => { neonPipelines.set(targetFormat, p) },
      (error: unknown) => { console.error('The march-neon pipeline could not be compiled', error) },
    ).finally(() => { neonMaking.delete(targetFormat) })
  }
  // ── Lazy SDF clay sculpting preview overlay pass (#601, 0 VRAM & 0 compile until SdfSculpt is attached) ──
  const sdfClayLayout = device.createBindGroupLayout({
    label: 'march-sdf-clay-bgl',
    entries: [
      { binding: 0, visibility: F, buffer: {} },
      { binding: 1, visibility: F, buffer: {} },
      { binding: 2, visibility: F, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: F, texture: { sampleType: 'unfilterable-float' } },
    ],
  })
  const sdfClayPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [sdfClayLayout] })
  const sdfClayPassCode = () => /* wgsl */ `
${GLOBALS}
struct ClayExtra {
  prevViewProj: mat4x4f,
  info: vec4f,
  jitter: vec4f,
  gtaoInfo: vec4f,
  atmoInfo: vec4f,
  skySunDir: vec4f,
  skyOvercast: vec4f,
  anchorInfo: vec4f,
}
${SDF_SCULPT_WGSL}
@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<uniform> shadeExtra: ClayExtra;
@group(0) @binding(2) var<storage, read> sculpt: SculptList;
@group(0) @binding(3) var vis1Tex: texture_2d<f32>;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}

fn clayNormal(p: vec3f) -> vec3f {
  let e = 0.14;
  let k0 = vec3f(1.0, -1.0, -1.0);
  let k1 = vec3f(-1.0, -1.0, 1.0);
  let k2 = vec3f(-1.0, 1.0, -1.0);
  let k3 = vec3f(1.0, 1.0, 1.0);
  let grad =
    k0 * sculptField(p + k0 * e, 1e6) +
    k1 * sculptField(p + k1 * e, 1e6) +
    k2 * sculptField(p + k2 * e, 1e6) +
    k3 * sculptField(p + k3 * e, 1e6);
  let g2 = dot(grad, grad);
  return select(vec3f(0.0, 1.0, 0.0), grad * inverseSqrt(max(g2, 1e-12)), g2 > 1e-12);
}

@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  if (sculpt.header.x == 0u) { discard; }
  let px = vec2i(at.xy);
  let v1 = textureLoad(vis1Tex, px, 0);
  let maxT = select(600.0, min(v1.x, 600.0), v1.x >= 0.0);
  let jitUV = (at.xy + shadeExtra.jitter.xy) / g.res;
  let uv = jitUV * 2.0 - 1.0;
  let rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  let ro = g.eye + shadeExtra.anchorInfo.xyz;
  var t = 0.5;
  var hitT = -1.0;
  for (var i = 0u; i < 48u; i++) {
    let d = sculptField(ro + rd * t, 1e6);
    if (d < 0.08) { hitT = t; break; }
    t += max(d, 0.15);
    if (t >= maxT || d > 600.0) { break; }
  }
  if (hitT < 0.0) { discard; }
  let p = ro + rd * hitT;
  let n = clayNormal(p);
  let ndl = max(dot(n, g.sun), 0.0);
  let fres = pow(1.0 - max(dot(-rd, n), 0.0), 3.0);
  let clay = vec3f(0.86, 0.68, 0.52);
  let lit = clay * (g.lightFill.rgb * (0.55 + 0.45 * max(n.y, 0.0)) + g.lightSun.rgb * ndl * 0.9) + vec3f(0.28, 0.72, 0.95) * fres * 0.35;
  return vec4f(max(lit, vec3f(0.0)), 0.84);
}
`
  let sdfClayModPromise: Promise<GPUShaderModule> | null = null
  const sdfClayPipelines = new Map<GPUTextureFormat, GPURenderPipeline>()
  const sdfClayMaking = new Set<GPUTextureFormat>()
  let sdfClayBind: GPUBindGroup | null = null
  let sdfClayBoundBuf: GPUBuffer | null = null
  const warmSdfClay = (targetFormat: GPUTextureFormat) => {
    if (sdfClayPipelines.has(targetFormat) || sdfClayMaking.has(targetFormat)) return
    sdfClayMaking.add(targetFormat)
    sdfClayModPromise ??= shader(device, 'march-sdf-clay', sdfClayPassCode())
    void sdfClayModPromise.then((module) => createRenderPipelineAsync(device, {
      label: `march-sdf-clay (${targetFormat})`,
      layout: sdfClayPipelineLayout,
      vertex: { module, entryPoint: 'vs' },
      fragment: {
        module,
        entryPoint: 'fs',
        targets: [{
          format: targetFormat,
          blend: {
            color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
          },
        }],
      },
    }, { warmPhase: 'lazy' })).then(
      (p) => { sdfClayPipelines.set(targetFormat, p) },
      (error: unknown) => { console.error('The march-sdf-clay pipeline could not be compiled', error) },
    ).finally(() => { sdfClayMaking.delete(targetFormat) })
  }
  ensureVisTextures(1, 1)

  // Per-allocSize MRT auxiliary cache (panes + velocity + visNormal): matches exact target attachment dimensions
  // while causing 0 reallocs on dynamic resolution scaling (`steer`), since `to.allocSize` is grow-only.
  // True LRU eviction protects the live active frame's MRTs (and saved main-frame MRTs during portal/photo renders).
  const auxMax = DEVICE === 'phone' ? 2 : 4
  const destroyAux = (gone: TargetAux) => {
    const release = () => {
      gone.panes.destroy()
      gone.velocity.destroy()
      gone.visNormal.destroy()
    }
    const done = device.queue.onSubmittedWorkDone?.()
    if (done) void done.then(release, release)
    else release()
  }
  const auxCache = createAuxCache<TargetAux>(
    auxMax,
    (w, h) => {
      const panes = device.createTexture({ label: 'march-panes', size: [w, h], format: PANES_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
      const velocity = device.createTexture({ label: 'march-velocity', size: [w, h], format: VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
      const visNormal = device.createTexture({ label: 'march-vis-normal', size: [w, h], format: VIS_NORMAL_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
      return { panes, panesView: panes.createView(), velocity, velocityView: velocity.createView(), visNormal, visNormalView: visNormal.createView() }
    },
    destroyAux,
  )
  const auxFor = (size: readonly [number, number]): TargetAux => auxCache.get(size)
  let lastAux = auxFor([1, 1])
  auxCache.setActive(lastAux)
  let glassReady = true
  const panesWritten = new WeakSet<GPUTexture>()
  const panesView = (size: readonly [number, number]) => auxFor(size).panesView

  // ── Shared Buffers & Bind Groups ──
  const screenTexture = device.createTexture({ label: 'window screen', size: [...SCREEN_SIZE], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT })
  const screen = { texture: screenTexture, view: screenTexture.createView(), up: 0, moon: 0, sky: false, portal: false, rect: [0, 0, 1, 1] as [number, number, number, number] }
  const roadBuffer = device.createBuffer({ label: 'road survey', size: world.options.surveyedWalls ? (WALL_AT + WALL_WORDS) * 4 : 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const noWalk = new Float32Array(4)
  const fallbackWaterMap = device.createBuffer({ label: 'march-water-fallback', size: ROAD_WATER_BYTES, usage: GPUBufferUsage.UNIFORM })
  const runoffCommon = () => GLOBALS + treeCommonWgsl(world) + SKY_COLUMN + SUNLIT + ROAD_BASIS
  let runoff: Awaited<ReturnType<typeof createRoadRunoff>> | null = world.options.surveyedWalls && detailedRain && hasCompute && !behind && !deferNonCritical
    ? await createRoadRunoff(device, world, globals, roadBuffer, sunMaps.all, runoffCommon())
    : null
  let runoffLoading: Promise<void> | null = null
  let runoffFailed = false
  let pendingRunoffParked: Parameters<Marcher['roadWeather']>[0] = undefined
  const ensureRunoff = () => {
    if (marchDestroyed || !world.options.surveyedWalls || !detailedRain || !hasCompute || behind || runoff || runoffLoading || runoffFailed) return
    runoffLoading = createRoadRunoff(device, world, globals, roadBuffer, sunMaps.all, runoffCommon()).then(
      (r) => {
        if (marchDestroyed) { r.destroy(); return }
        runoff = r
        runoff.parked = pendingRunoffParked
        shadeBind0 = makeShadeBind0()
        if (reflWorldBind0) reflWorldBind0 = makeReflWorldBind0()
      },
      (err: unknown) => { runoffFailed = true; console.warn('road-runoff lazy init failed:', err) },
    ).finally(() => { runoffLoading = null })
  }
  const activeWaterMap = () => runoff?.map ?? fallbackWaterMap
  let marksBuffer = device.createBuffer({ label: 'marks', size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const localLights = createLocalLights(device)
  const tubeLights = createTubeLights(device, format)
  const knobs = createWorkbenchKnobs(device)

  // Lightweight fallback bindings for @group(2) (clustered lights) and @group(3) (dynamic shadows + sky LUTs)
  // so standalone marchers (portal / ?flag=0) validate cleanly with zero per-frame allocations.
  const clusterFallbackParams = device.createBuffer({ label: 'march-cluster-fallback-params', size: 112, usage: GPUBufferUsage.UNIFORM })
  const clusterFallbackLights = device.createBuffer({ label: 'march-cluster-fallback-lights', size: 64, usage: GPUBufferUsage.STORAGE })
  const clusterFallbackGrid = device.createBuffer({ label: 'march-cluster-fallback-grid', size: 16, usage: GPUBufferUsage.STORAGE })
  const clusterFallbackIndices = device.createBuffer({ label: 'march-cluster-fallback-indices', size: 16, usage: GPUBufferUsage.STORAGE })
  const clusterFallbackGobos = device.createBuffer({ label: 'march-cluster-fallback-gobos', size: 32, usage: GPUBufferUsage.STORAGE })
  const clusterFallbackGoboTex = device.createTexture({ label: 'march-cluster-fallback-gobo-atlas', size: [1, 1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
  const clusterFallbackGoboView = clusterFallbackGoboTex.createView({ dimension: '2d-array', arrayLayerCount: 1 })
  const clusterFallbackGoboSamp = device.createSampler({ label: 'march-cluster-fallback-gobo-samp', magFilter: 'linear', minFilter: 'linear' })
  const clusterFallbackBind = device.createBindGroup({
    label: 'march-cluster-fallback-bg',
    layout: shadeLayout2,
    entries: [
      { binding: 0, resource: { buffer: clusterFallbackParams } },
      { binding: 1, resource: { buffer: clusterFallbackLights } },
      { binding: 2, resource: { buffer: clusterFallbackGrid } },
      { binding: 3, resource: { buffer: clusterFallbackIndices } },
      { binding: 4, resource: { buffer: clusterFallbackGobos } },
      { binding: 5, resource: clusterFallbackGoboView },
      { binding: 6, resource: clusterFallbackGoboSamp },
    ],
  })

  const dynShadowFallbackUniform = device.createBuffer({ label: 'march-dynshadow-fallback-u', size: 176, usage: GPUBufferUsage.UNIFORM })
  const dynShadowFallbackTex = device.createTexture({
    label: 'march-dynshadow-fallback-tex',
    size: [1, 1, 2],
    format: 'depth32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const dynShadowFallbackView = dynShadowFallbackTex.createView({ dimension: '2d-array', arrayLayerCount: 2 })
  {
    const enc = device.createCommandEncoder({ label: 'march-dynshadow-fallback-clear' })
    for (let layer = 0; layer < 2; layer++) {
      enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: dynShadowFallbackTex.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 }),
          depthClearValue: 1,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      }).end()
    }
    device.queue.submit([enc.finish()])
  }
  const dynShadowFallbackCmp = device.createSampler({ label: 'march-dynshadow-fallback-cmp', compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' })
  const skyViewFallbackTex = device.createTexture({ label: 'march-skyview-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const skyViewFallbackView = skyViewFallbackTex.createView()
  const skyAerialFallbackTex = device.createTexture({ label: 'march-skyaerial-fallback', dimension: '3d', size: [1, 1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const skyAerialFallbackView = skyAerialFallbackTex.createView({ dimension: '3d' })
  const skyFallbackLinear = device.createSampler({ label: 'march-sky-fallback-samp', magFilter: 'linear', minFilter: 'linear' })
  const skyShFallbackBuf = createSkyShFallback(device)
  const waterCausticsFallbackBuf = device.createBuffer({ label: 'march-caustics-fallback', size: WATER_CAUSTICS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const wireShadowFallbackUniform = device.createBuffer({ label: 'march-wireshadow-fallback-u', size: WIRE_SHADOW_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM })
  const wireShadowFallbackTex = device.createTexture({
    label: 'march-wireshadow-fallback-tex',
    size: [1, 1, 2],
    format: 'rg16float',
    usage: GPUTextureUsage.TEXTURE_BINDING,
  })
  const wireShadowFallbackView = wireShadowFallbackTex.createView({ dimension: '2d-array', arrayLayerCount: 2 })
  const wireShadowFallbackSamp = device.createSampler({ label: 'march-wireshadow-fallback-samp', magFilter: 'linear', minFilter: 'linear' })
  const volCloudsFallbackTex = device.createTexture({ label: 'march-volclouds-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: volCloudsFallbackTex }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8 }, [1, 1])
  const volCloudsFallbackView = volCloudsFallbackTex.createView()
  const brickSurfaceFallbackBuf = device.createBuffer({ label: 'march-bricksurf-fallback', size: 128, usage: GPUBufferUsage.STORAGE })
  const groundTrailFallbackTex = device.createTexture({ label: 'march-groundtrails-fallback', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
  device.queue.writeTexture({ texture: groundTrailFallbackTex }, new Uint16Array([0, 0, 0, 0]), { bytesPerRow: 8 }, [1, 1])
  const groundTrailFallbackView = groundTrailFallbackTex.createView()
  const groundTrailFallbackSamp = device.createSampler({ label: 'march-groundtrails-fallback-samp', addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear' })
  const windFallbackUniform = device.createBuffer({ label: 'march-wind-fallback-u', size: WIND_SAMPLE_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM })
  const windFallbackTex = device.createTexture({ label: 'march-wind-fallback-3d', dimension: '3d', size: [1, 1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const windFallbackView = windFallbackTex.createView({ dimension: '3d' })
  const windFallbackSamp = device.createSampler({ label: 'march-wind-fallback-samp', magFilter: 'linear', minFilter: 'linear' })

  let extDynShadows: DynamicShadows | null = null
  let dynShadowSourceFor: DynamicShadows | null | undefined
  let dynShadowSource: { uniform: GPUBuffer; view: GPUTextureView; sampler: GPUSampler } | null = null
  let extCatenaryWires: CatenaryWires | null = null
  let extSkyLut: SkyLut | null = null
  let extVolClouds: VolumetricClouds | null = null
  let extGroundTrails: GroundTrails | null = null
  let lastGroundTrailView: GPUTextureView | null = null
  let extBrickSurface: BrickSurfacePass | null = null
  let lastBrickSurfaceBuf: GPUBuffer | null = null
  let extWindField: WindFieldPass | null = null
  let visBind0Cache = new WeakMap<GPUTextureView, GPUBindGroup>()
  const invalidateVisBind0 = () => { visBind0Cache = new WeakMap<GPUTextureView, GPUBindGroup>() }
  let extGi: VoxelGIPass | null = null
  let extRestir: RestirDIPass | null = null
  let extGlow: GlowPass | null = null
  let extTaa: TaaPass | null = null
  let extFroxelFog: FroxelFogPass | null = null
  let extRewind: Rewind | null = null
  let extVoxelBvh: VoxelBvh | null = null
  let ownedVoxelBvh: VoxelBvh | null = null
  let extDecals: DecalSystem | null = null
  let ownedDecals: DecalSystem | null = null
  let extSdfSculpt: SdfSculpt | null = null
  let photoPass: PhotoModePass | null = null
  let photoScratchTex: GPUTexture | null = null
  let photoScratchDepth: GPUTexture | null = null
  let photoScratchW = 0
  let photoScratchH = 0
  let lookTheme: LookThemeId = loadSavedLookTheme()
  let motionBlurStrength = 0
  let motionBlurMaxPx = 24
  let dofSettings: DofSettings | null = null
  let frameInterpEnabled = false
  let reducedMotion = prefersReducedMotion()
  let lastCameraCut = true
  let lastView: View | null = null
  const lastAnchor: [number, number, number] = [0, 0, 0]
  let lastRenderW = 0
  let lastRenderH = 0
  let lastAllocW = 0
  let lastAllocH = 0
  let lastColorView: GPUTextureView | null = null
  let lastDepthView: GPUTextureView | null = null
  let lastTime = 0
  const hoverWords = new Uint32Array(4)
  let orographicFog: FroxelOrographicParams | null = null
  let skylineFeed: SkylineRadianceFeed | null = null
  let waterCausticsEnabled = false
  let waterCausticsFeed: WaterCausticsFeed | null = null
  let waterCausticsOpts: WaterCausticsOptions = {}
  const causticsSunColor: [number, number, number] = [1, 1, 1]
  let portalTargetsList: readonly PortalRenderTarget[] = []
  const giSunIrrBuf: [number, number, number] = [0, 0, 0]
  const giSkyZenithBuf: [number, number, number] = [0, 0, 0]
  const giSkyHorizonBuf: [number, number, number] = [0, 0, 0]
  const giSkyGroundBuf: [number, number, number] = [0, 0, 0]
  const giSkyObj: { zenith: [number, number, number]; horizon: [number, number, number]; ground: [number, number, number]; sunGlow: number } = {
    zenith: giSkyZenithBuf,
    horizon: giSkyHorizonBuf,
    ground: giSkyGroundBuf,
    sunGlow: 0,
  }
  const restirJitterBuf: [number, number] = [0, 0]
  let shadeBind3Cache = new WeakMap<GPUTextureView, GPUBindGroup>()
  const invalidateShadeBind3 = () => { shadeBind3Cache = new WeakMap<GPUTextureView, GPUBindGroup>() }
  const resolveShadeBind3 = () => {
    const cloudView = extVolClouds?.view ?? volCloudsFallbackView
    const trailView = extGroundTrails?.textureView ?? groundTrailFallbackView
    const brickBuf = extBrickSurface?.buffer ?? brickSurfaceFallbackBuf
    if (trailView !== lastGroundTrailView || brickBuf !== lastBrickSurfaceBuf) {
      lastGroundTrailView = trailView
      lastBrickSurfaceBuf = brickBuf
      invalidateShadeBind3()
    }
    let bg = shadeBind3Cache.get(cloudView)
    if (!bg) {
      const entries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: extDynShadows?.uniformBuffer ?? dynShadowFallbackUniform } },
        { binding: 1, resource: extDynShadows?.shadowTextureView ?? dynShadowFallbackView },
        { binding: 2, resource: extDynShadows?.compareSampler ?? dynShadowFallbackCmp },
        { binding: 3, resource: extSkyLut?.skyView ?? skyViewFallbackView },
        { binding: 4, resource: extSkyLut?.skyViewSampler ?? skyFallbackLinear },
        { binding: 5, resource: extSkyLut?.aerialView ?? skyAerialFallbackView },
        { binding: 6, resource: extSkyLut?.clampSampler ?? skyFallbackLinear },
        { binding: 7, resource: { buffer: extSkyLut?.shBuffer ?? skyShFallbackBuf } },
        { binding: 8, resource: { buffer: waterCausticsFeed?.buffer ?? waterCausticsFallbackBuf } },
        { binding: 9, resource: { buffer: extCatenaryWires?.shadowUniformBuffer ?? wireShadowFallbackUniform } },
        { binding: 10, resource: extCatenaryWires?.shadowTextureView ?? wireShadowFallbackView },
        { binding: 11, resource: extCatenaryWires?.shadowSampler ?? wireShadowFallbackSamp },
        { binding: 12, resource: cloudView },
        { binding: 13, resource: extVolClouds?.sampler ?? skyFallbackLinear },
        { binding: 14, resource: { buffer: brickBuf } },
      ]
      if (canGroundTrails) {
        entries.push(
          { binding: 15, resource: trailView },
          { binding: 16, resource: extGroundTrails?.sampler ?? groundTrailFallbackSamp },
        )
      }
      bg = device.createBindGroup({
        label: 'march-shade-atmo-shadow-bg',
        layout: shadeLayout3,
        entries,
      })
      shadeBind3Cache.set(cloudView, bg)
    }
    return bg
  }
  let cachedClusterBg: GPUBindGroup | null = null
  let cachedClusterRef: GPUBuffer | null = null
  const resolveShadeBind2 = () => {
    const c = localLights.clustered
    if (!c) return clusterFallbackBind
    if (cachedClusterRef !== c.paramsBuffer || !cachedClusterBg) {
      cachedClusterRef = c.paramsBuffer
      cachedClusterBg = device.createBindGroup({
        label: 'march-shade-cluster-bg',
        layout: shadeLayout2,
        entries: [
          { binding: 0, resource: { buffer: c.paramsBuffer } },
          { binding: 1, resource: { buffer: c.lightsBuffer } },
          { binding: 2, resource: { buffer: c.clusterGridBuffer } },
          { binding: 3, resource: { buffer: c.lightIndexBuffer } },
          { binding: 4, resource: { buffer: c.goboBuffer } },
          { binding: 5, resource: c.goboAtlasView },
          { binding: 6, resource: c.goboSampler },
        ],
      })
    }
    return cachedClusterBg
  }

  const makeBeamBind0 = () => device.createBindGroup({
    layout: beamLayout0,
    entries: [{ binding: 0, resource: { buffer: globals } }, { binding: 1, resource: { buffer: world.poolBuffer } }, { binding: 2, resource: { buffer: world.topBuffer } }],
  })
  const makeVisBind0 = () => {
    invalidateVisBind0()
    const wView = extWindField?.textureView ?? windFallbackView
    const bg = device.createBindGroup({
      layout: visLayout0,
      entries: [
        { binding: 0, resource: { buffer: globals } },
        { binding: 1, resource: { buffer: world.poolBuffer } },
        { binding: 2, resource: { buffer: world.topBuffer } },
        { binding: 3, resource: { buffer: looks } },
        { binding: 4, resource: { buffer: roadBuffer } },
        { binding: 5, resource: { buffer: extWindField?.sampleUniformBuffer ?? windFallbackUniform } },
        { binding: 6, resource: wView },
        { binding: 7, resource: extWindField?.sampler ?? windFallbackSamp },
      ],
    })
    visBind0Cache.set(wView, bg)
    return bg
  }
  const resolveVisBind0 = () => {
    const wView = extWindField?.textureView ?? windFallbackView
    let bg = visBind0Cache.get(wView)
    if (!bg) {
      bg = device.createBindGroup({
        layout: visLayout0,
        entries: [
          { binding: 0, resource: { buffer: globals } },
          { binding: 1, resource: { buffer: world.poolBuffer } },
          { binding: 2, resource: { buffer: world.topBuffer } },
          { binding: 3, resource: { buffer: looks } },
          { binding: 4, resource: { buffer: roadBuffer } },
          { binding: 5, resource: { buffer: extWindField?.sampleUniformBuffer ?? windFallbackUniform } },
          { binding: 6, resource: wView },
          { binding: 7, resource: extWindField?.sampler ?? windFallbackSamp },
        ],
      })
      visBind0Cache.set(wView, bg)
    }
    return bg
  }
  const makeShadeBind0 = () => device.createBindGroup({
    layout: shadeLayout0,
    entries: [
      { binding: 0, resource: { buffer: globals } },
      { binding: 1, resource: { buffer: world.poolBuffer } },
      { binding: 2, resource: { buffer: world.topBuffer } },
      { binding: 3, resource: { buffer: looks } },
      { binding: 4, resource: sunMaps.all },
      { binding: 5, resource: screen.view },
      { binding: 6, resource: { buffer: marksBuffer } },
      { binding: 7, resource: { buffer: localLights.buffer } },
      { binding: 8, resource: { buffer: tubeLights.buffer } },
      { binding: 9, resource: { buffer: knobs.buffer } },
      { binding: 10, resource: { buffer: activeWaterMap() } },
    ],
  })
  const makeSunBind0 = () => device.createBindGroup({
    layout: sunLayout0,
    entries: [{ binding: 0, resource: { buffer: globals } }, { binding: 1, resource: { buffer: world.poolBuffer } }, { binding: 2, resource: { buffer: world.topBuffer } }],
  })
  const makeReflWorldBind0 = () => device.createBindGroup({
    label: 'march-refl-world-bg0',
    layout: reflWorldLayout0,
    entries: [
      { binding: 0, resource: { buffer: globals } },
      { binding: 1, resource: { buffer: world.poolBuffer } },
      { binding: 2, resource: { buffer: world.topBuffer } },
      { binding: 3, resource: { buffer: looks } },
      { binding: 4, resource: sunMaps.all },
      { binding: 10, resource: { buffer: activeWaterMap() } },
    ],
  })
  const makeReflSkyBind2 = () => device.createBindGroup({
    label: 'march-refl-sky-bg2',
    layout: reflSkyLayout2,
    entries: [
      { binding: 0, resource: extSkyLut?.skyView ?? skyViewFallbackView },
      { binding: 1, resource: extSkyLut?.skyViewSampler ?? skyFallbackLinear },
      { binding: 2, resource: extSkyLut?.aerialView ?? skyAerialFallbackView },
      { binding: 3, resource: extSkyLut?.clampSampler ?? skyFallbackLinear },
      { binding: 4, resource: { buffer: extSkyLut?.shBuffer ?? skyShFallbackBuf } },
    ],
  })

  const ensureReflTextures = (w: number, h: number, activeRawView: GPUTextureView) => {
    const needW = Math.max(1, (w + 1) >> 1)
    const needH = Math.max(1, (h + 1) >> 1)
    const needTiles = needW * needH
    let rebuiltTex = false
    if (!reflParamsBuf) {
      reflParamsBuf = device.createBuffer({ label: 'march-refl-params', size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    }
    if (!reflArgsResetBuf) {
      reflArgsResetBuf = device.createBuffer({ label: 'march-refl-args-reset', size: 16, usage: GPUBufferUsage.COPY_SRC, mappedAtCreation: true })
      new Uint32Array(reflArgsResetBuf.getMappedRange()).set([0, 1, 1, 0])
      reflArgsResetBuf.unmap()
    }
    if (!reflArgsBuf) {
      reflArgsBuf = device.createBuffer({ label: 'march-refl-args', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
      reflClassifyBind1 = null
      reflTraceBind1 = null
    }
    if (!reflListBuf || needTiles > reflListCap) {
      const hadList = reflListBuf !== null
      reflListCap = Math.max(reflListCap, needTiles)
      reflListBuf?.destroy()
      reflListBuf = device.createBuffer({ label: 'march-refl-list', size: reflListCap * 4, usage: GPUBufferUsage.STORAGE })
      reflClassifyBind1 = null
      reflTraceBind1 = null
      if (hadList) rebuiltTex = true
    }
    if (!reflHistTex || !reflMetaTex || needW > reflAllocW || needH > reflAllocH) {
      const hadTex = reflHistTex !== null
      reflAllocW = Math.max(reflAllocW, needW)
      reflAllocH = Math.max(reflAllocH, needH)
      if (reflHistTex) { reflHistTex[0].destroy(); reflHistTex[1].destroy() }
      if (reflMetaTex) { reflMetaTex[0].destroy(); reflMetaTex[1].destroy() }
      const usage = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
      const hist0 = device.createTexture({ label: 'march-refl-hist-0', size: [reflAllocW, reflAllocH], format: 'rgba16float', usage })
      const hist1 = device.createTexture({ label: 'march-refl-hist-1', size: [reflAllocW, reflAllocH], format: 'rgba16float', usage })
      const meta0 = device.createTexture({ label: 'march-refl-meta-0', size: [reflAllocW, reflAllocH], format: 'rgba16float', usage })
      const meta1 = device.createTexture({ label: 'march-refl-meta-1', size: [reflAllocW, reflAllocH], format: 'rgba16float', usage })
      reflHistTex = [hist0, hist1]
      reflHistView = [hist0.createView(), hist1.createView()]
      reflMetaTex = [meta0, meta1]
      reflMetaView = [meta0.createView(), meta1.createView()]
      reflClassifyBind1 = null
      reflTraceBind1 = null
      reflDenoiseBind1 = null
      reflNeedsReset = true
      rebuildShadeBind1()
      if (hadTex) rebuiltTex = true
    }
    reflRawView = activeRawView
    if (reflBoundRawView !== activeRawView) {
      reflBoundRawView = activeRawView
      reflClassifyBind1 = null
      reflTraceBind1 = null
      reflDenoiseBind1 = null
    }
    if (rebuiltTex) reflReallocs++
    if (!reflWorldBind0) reflWorldBind0 = makeReflWorldBind0()
    if (!reflSkyBind2) reflSkyBind2 = makeReflSkyBind2()
    if (!reflClassifyBind1) {
      reflClassifyBind1 = device.createBindGroup({
        label: 'march-refl-classify-bg1',
        layout: reflClassifyLayout1,
        entries: [
          { binding: 0, resource: { buffer: reflParamsBuf } },
          { binding: 1, resource: { buffer: shadeExtra } },
          { binding: 2, resource: vis0View },
          { binding: 3, resource: vis1View },
          { binding: 4, resource: { buffer: reflArgsBuf } },
          { binding: 5, resource: { buffer: reflListBuf } },
          { binding: 6, resource: reflRawView! },
        ],
      })
    }
    if (!reflTraceBind1) {
      reflTraceBind1 = device.createBindGroup({
        label: 'march-refl-trace-bg1',
        layout: reflTraceLayout1,
        entries: [
          { binding: 0, resource: { buffer: reflParamsBuf } },
          { binding: 1, resource: { buffer: shadeExtra } },
          { binding: 2, resource: vis0View },
          { binding: 3, resource: vis1View },
          { binding: 6, resource: reflRawView! },
          { binding: 7, resource: { buffer: reflArgsBuf } },
          { binding: 8, resource: { buffer: reflListBuf } },
          { binding: 16, resource: { buffer: localLights.buffer } },
        ],
      })
    }
    if (!reflDenoiseBind1) {
      const makeDen = (readIdx: 0 | 1) => {
        const writeIdx: 0 | 1 = readIdx === 0 ? 1 : 0
        return device.createBindGroup({
          label: `march-refl-denoise-bg1-${readIdx}`,
          layout: reflDenoiseLayout1,
          entries: [
            { binding: 0, resource: { buffer: reflParamsBuf! } },
            { binding: 1, resource: { buffer: shadeExtra } },
            { binding: 2, resource: vis0View },
            { binding: 3, resource: vis1View },
            { binding: 9, resource: reflRawView! },
            { binding: 10, resource: reflHistView![readIdx] },
            { binding: 11, resource: reflMetaView![readIdx] },
            { binding: 12, resource: reflHistView![writeIdx] },
            { binding: 13, resource: reflMetaView![writeIdx] },
          ],
        })
      }
      reflDenoiseBind1 = [makeDen(0), makeDen(1)]
    }
  }

  let beamBind0 = makeBeamBind0()
  let visBind0 = makeVisBind0()
  let shadeBind0 = makeShadeBind0()
  let sunBind0 = makeSunBind0()
  const halfGbufBind0 = device.createBindGroup({
    label: 'march-half-gbuf-bg0',
    layout: halfGbufLayout0,
    entries: [{ binding: 0, resource: { buffer: globals } }, { binding: 1, resource: { buffer: looks } }],
  })
  const sunTiles = Array.from({ length: SUN_TILES_A_FRAME + 1 }, () => {
    const buffer = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    return { buffer, bind: device.createBindGroup({ layout: sunLayout1, entries: [{ binding: 0, resource: { buffer } }] }) }
  })

  const block = new ArrayBuffer(GLOBALS_BYTES), f = new Float32Array(block), u = new Uint32Array(block), i32 = new Int32Array(block)
  const lightsNow = () => Math.max(1 - ((t) => t * t * (3 - 2 * t))(Math.max(0, Math.min(1, (day - 0.55) / 0.4))), 0.7 * rain, 0.45 * fog, 0.25 * cloud)
  const colours = () => {
    type Colour = readonly [number, number, number]
    const mix = (a: Colour, b: Colour, t: number): Colour => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
    const times = (c: Colour, k: number): Colour => [c[0] * k, c[1] * k, c[2] * k]
    const hour = (night: Colour, noon: Colour, dusk: Colour) => mix(night, mix(noon, dusk, low), day)
    // Night sky and fill come from the style's sky controls (#1117); the default controls hold today's values exactly.
    // Weight 1 at full night, 0 from day 0.35 on, so golden hour (day near 1) keeps today's light.
    const sc = getSkyControls(), nightW = nightWeight(day), nightFill = 1 + (sc.nightFill - 1) * nightW
    const nightZenith = mix(DEFAULT_SKY_CONTROLS.nightZenith, sc.nightZenith, nightW), nightHorizon = mix(DEFAULT_SKY_CONTROLS.nightHorizon, sc.nightHorizon, nightW)
    const [sx, , sz] = sunMaps.s, flat = Math.hypot(sx, sz) || 1, white: Colour = [1, 1, 1], dark: Colour = nightHorizon, cloudy: Colour = [0.035, 0.045, 0.075]
    const overcast = Math.max(rain, cloud, 0.2 * fog)
    const some = 0.42 + 0.58 * day, grey = times(mix([0.4, 0.43, 0.48], sc.nightOvercast, nightW), some), wet = (c: Colour, by = 0.85) => mix(c, grey, overcast * by)
    const fillGrey = 0.55 * (1 - sc.nightFillChroma * nightW), fillTint = mix(white, sc.nightFillTint, nightW)
    const fill = (c: Colour): Colour => { const k = world.options.surveyedWalls ? mix(c, times(white, 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]), fillGrey) : c; return [k[0] * fillTint[0], k[1] * fillTint[1], k[2] * fillTint[2]] }
    f.set([
      ...times(mix(times([0.45, 0.58, 0.9], MOON_DIRECT * moon.light), times(mix([0.8, 0.74, 0.64], [1, 0.52, 0.26], low), (1 - 0.45 * low) * direct), day), 1 - 0.8 * overcast), day * direct * (1 - 0.5 * low) * (1 - 0.6 * overcast),
      ...times(fill(wet(times(mix([0.19, 0.28, 0.5], [0.3, 0.26, 0.4], low), some), 0.7)), nightFill), some,
      ...wet(hour(nightZenith, [0.07, 0.22, 0.62], [0.07, 0.11, 0.36])), 0.42 + 0.18 * low,
      ...wet(hour(dark, [0.5, 0.66, 0.88], [0.62, 0.4, 0.46])), 1.1 * low * day * (1 - overcast),
      ...wet(hour(dark, [0.5, 0.66, 0.88], [1.25, 0.5, 0.1])), sx / flat,
      ...times(hour(cloudy, white, [0.4, 0.26, 0.4]), 1 - 0.5 * overcast), sz / flat,
      ...times(hour(cloudy, white, [1.5, 0.66, 0.22]), 1 - 0.5 * overcast), (30 - 18 * low) * (1 - overcast),
      rain, rain, lightsNow(), roofed,
    ], GLOBALS_LIGHT_SUN_F32)
    const s = (144 + MAX_LEVELS * 128 + 128) / 4
    const lit = mix(mix([0.8, 0.82, 0.85], [0.95, 0.72, 0.6], low), [0.6, 0.62, 0.66], Math.max(rain, cloud) * 0.8)
    f.set(mix(mix(DEFAULT_SKY_CONTROLS.nightFogTint, sc.nightFogTint, nightW), times(lit, 0.9), Math.min(1, day * 1.15)), s + 12)
    if (air.sky && day > 0.5 && !rain) {
      const own = Math.min(1, (day - 0.5) / 0.4)
      for (const [at, colour] of [[44, air.sky.zenith], [48, air.sky.horizon], [52, air.sky.horizon]] as const) { const i = at + MAX_LEVELS * 32; for (let k = 0; k < 3; k++) f[i + k] += (colour[k] - f[i + k]) * own }
    }
  }

  let farMap = [0, 0, 1, 0]
  let farWedge: readonly number[] | null = null
  let farKeep: readonly number[] | null = null
  let farEdits: readonly (readonly number[])[] = []
  let lit: Float32Array | null = new Float32Array((2 + 2 * LIT_LETTERS) * 4)
  const farBuf = new Float32Array(4), wedgeBuf = new Float32Array(8), keepBuf = new Float32Array(8), editsBuf = new Float32Array(EDITS * 8)
  const litBuf = new Float32Array((2 + 2 * LIT_LETTERS) * 4)

  // Zero-GC previous frame camera pose for analytic motion vectors (prevViewProj relative to current anchor).
  let hasPrevView = false
  const prevEye: [number, number, number] = [0, 0, 0]
  const prevFwd: [number, number, number] = [0, 0, -1]
  const prevRight: [number, number, number] = [1, 0, 0]
  const prevUp: [number, number, number] = [0, 1, 0]
  const prevEyeRel: [number, number, number] = [0, 0, 0]
  const prevCam = { eye: prevEyeRel, forward: prevFwd, right: prevRight, up: prevUp, tanHalf: 1 }
  let prevAspect = 1

  /** Fine-cell multiplier of the octree (`1 << world.options.fine`): `View.eye` and `starts[3]` stay in 10 cm world cells and are scaled once here for the march (#397). */
  const fineScale = 1 << (world.options.fine ?? 0)
  const marchView = (v: View): View => fineScale === 1 ? v : { ...v, eye: [v.eye[0] * fineScale, v.eye[1] * fineScale, v.eye[2] * fineScale] }

  const tell = (view: View, size: readonly [number, number], flags: number, time: number, starts?: readonly [number, number, number, number]) => {
    const anchor = view.eye.map((v) => Math.floor(v / SIDE) * SIDE)
    if (farMap[3] > 0) {
      farBuf[0] = farMap[0] - anchor[0]; farBuf[1] = farMap[1] - anchor[2]; farBuf[2] = farMap[2]; farBuf[3] = farMap[3]
      device.queue.writeBuffer(looks, 256 * 16 + 16 * 32, farBuf)
    }
    if (farWedge) {
      wedgeBuf[0] = farWedge[0] - anchor[0]; wedgeBuf[1] = farWedge[1] - anchor[2]
      wedgeBuf[2] = farWedge[2]; wedgeBuf[3] = farWedge[3]; wedgeBuf[4] = farWedge[4]; wedgeBuf[5] = farWedge[5]
      wedgeBuf[6] = 0; wedgeBuf[7] = 0
    } else wedgeBuf.fill(0)
    device.queue.writeBuffer(looks, 256 * 16 + 16 * 32 + 16 + 512, wedgeBuf)
    if (lit) {
      for (let i = 0; i < lit.length; i += 4) {
        litBuf[i] = lit[i] - anchor[0]; litBuf[i + 1] = lit[i + 1] - anchor[1]; litBuf[i + 2] = lit[i + 2] - anchor[2]; litBuf[i + 3] = lit[i + 3]
      }
      device.queue.writeBuffer(looks, 256 * 16 + 16 * 32 + 16 + 512 + 64, litBuf.subarray(0, lit.length))
    }
    if (farKeep) {
      keepBuf[0] = farKeep[0] - anchor[0]; keepBuf[1] = farKeep[1] - anchor[1]; keepBuf[2] = farKeep[2] - anchor[2]; keepBuf[3] = 0
      keepBuf[4] = farKeep[3] - anchor[0]; keepBuf[5] = farKeep[4] - anchor[1]; keepBuf[6] = farKeep[5] - anchor[2]; keepBuf[7] = 1
    } else keepBuf.fill(0)
    device.queue.writeBuffer(looks, 256 * 16 + 16 * 32 + 16 + 512 + 32, keepBuf)
    editsBuf.fill(0)
    const nEdits = Math.min(farEdits.length, EDITS)
    for (let i = 0; i < nEdits; i++) {
      const b = farEdits[i], o = i * 8
      editsBuf[o] = b[0] - anchor[0]; editsBuf[o + 1] = b[1] - anchor[1]; editsBuf[o + 2] = b[2] - anchor[2]; editsBuf[o + 3] = 0
      editsBuf[o + 4] = b[3] - anchor[0]; editsBuf[o + 5] = b[4] - anchor[1]; editsBuf[o + 6] = b[5] - anchor[2]; editsBuf[o + 7] = 1
    }
    device.queue.writeBuffer(looks, EDITS_AT, editsBuf)
    f.set([view.eye[0] - anchor[0], view.eye[1] - anchor[1], view.eye[2] - anchor[2], view.tanHalf], 0)
    f.set([...view.right, size[0] / size[1]], 4)
    f.set([...view.up, time], 8)
    f.set(view.forward, 12)
    u[15] = world.levels.length
    f.set(sunMaps.s, 16)
    u[19] = flags | (under ? UNDER : 0)
    f.set(size, 20)
    u[22] = fastShadeOn ? 128 : 384
    f[23] = -anchor[1]
    f[24] = (2 * view.tanHalf) / size[1]
    f[25] = detail
    f[26] = day
    f[27] = low
    f.set(sunMaps.u, 28)
    f[31] = sunMaps.s[0] * anchor[0] + sunMaps.s[1] * anchor[1] + sunMaps.s[2] * anchor[2]
    f.set(sunMaps.v, 32)
    u[35] = maps ? 1 : 0
    world.levels.forEach((level, k) => {
      const told = sunMaps.tell(k, anchor as [number, number, number]), sunAt = 36 + MAX_LEVELS * 20 + k * 12
      f.set(told.base, sunAt)
      u.set(told.drawn, sunAt + 4)
      const at = 36 + k * 20, cell = 1 << k, { low, high } = level.whole
      for (let a = 0; a < 3; a++) {
        f[at + a] = low[a] * SIDE * cell - anchor[a]
        f[at + 4 + a] = (high[a] - low[a]) * SIDE
        u[at + 8 + a] = ((low[a] % grid[a]) + grid[a]) % grid[a]
        i32[at + 12 + a] = low[a] * SIDE
      }
      f[at + 3] = 1 / cell
      f[at + 7] = level.roof - anchor[1]
      for (let q = 0; q < 4; q++) f[at + 16 + q] = level.roofs[q] - anchor[1]
    })
    const s = (144 + MAX_LEVELS * 128 + 128) / 4
    if (starts) f.set([starts[0], starts[1], starts[2], starts[3] * fineScale - starts[0] * anchor[0] - starts[1] * anchor[1] - starts[2] * anchor[2]], s); else f.fill(0, s, s + 4)
    f.set([air.haze, air.clouds, screen.up, screen.moon], s + 4)
    // While the froxels fog the picture (froxel-fog.ts, over the march and the far model's depth both) the bank is
    // told as nothing: the far model reads its thickness (far.ts `shadeFar`), and the skyline past the handover was
    // fogged twice, paler than the cells in front of it (#407). The rest of the row (top, front, corner) stays.
    f.set([froxelsOwnFog ? 0 : fog * FOG_THICK, FOG_TOP, front - anchor[0], anchor[0]], s + 8)
    f[s + 15] = anchor[2]
    for (let i = 0; i < 8; i++) {
      const b = beacons[i], at = s + 16 + i * 16
      if (!b) { f.fill(0, at, at + 16); continue }
      f.set([b.at[0] - anchor[0], b.at[1] - anchor[1], b.at[2] - anchor[2], b.night[2], b.night[0], b.night[1], b.night[3], b.night[8], b.night[4], b.night[5], b.night[6], b.night[7], b.night[9], b.night[10], b.night[11], b.reach], at)
    }
    f.set([...moon.sun, moon.disc], s + 16 + 8 * 16)
    if (screen.portal && screen.up > 0) f.set(screen.rect, s + 16 + 8 * 16 + 4)
    else f.fill(0, s + 16 + 8 * 16 + 4, s + 16 + 8 * 16 + 8)
    const neonBase = s + 16 + 8 * 16 + 8
    for (let i = 0; i < NEON_LIGHTS; i++) {
      const nl = neonLights[i], at = neonBase + i * 20
      if (!nl || nl.span <= 0 || nl.range <= 0) { f.fill(0, at, at + 20); continue }
      const invR2 = 1 / (nl.range * nl.range)
      const invH2 = 1 / Math.max(1, nl.dHalf * nl.dHalf)
      const ng = neonGain
      f.set([
        nl.from[0] - anchor[0], nl.from[1] - anchor[1], nl.from[2] - anchor[2], nl.span,
        nl.cyan[0] * ng, nl.cyan[1] * ng, nl.cyan[2] * ng, invR2,
        nl.red[0] * ng, nl.red[1] * ng, nl.red[2] * ng, invH2,
        nl.top[0] - anchor[0], nl.top[1] - anchor[1], nl.top[2] - anchor[2], nl.topPower * ng,
      ], at)
      u[at + 16] = nl.mask >>> 0
      u[at + 17] = Math.min(31, Math.max(0, nl.letters | 0)) >>> 0
      u[at + 18] = 0
      u[at + 19] = 0
    }
    f.set(skyGain, GLOBALS_SKY_GAIN_F32)
    device.queue.writeBuffer(globals, 0, block)
    return anchor as [number, number, number]
  }

  let detail = 1, day = 1, direct = 1, low = 0, under = false, rain = 0, roofed = 0, cloud = 0, fog = 0, front = 0
  /** Whether the last frame's draw had the froxels fog the picture: every `tell` until the next one says so (the sun's
   * plan and a readback write the globals too, and the last write before the submit is what the far model reads). */
  let froxelsOwnFog = false
  const skyGain = new Float32Array([1, 1, 1, 1])
  f.set(skyGain, GLOBALS_SKY_GAIN_F32)
  let air: Air = { haze: 1, clouds: 1 }
  let beacons: readonly Beacon[] = []
  let neonLights: readonly NeonLight[] = []
  let neonGain = 1
  let moon: Moon = WHOLE_MOON
  colours()

  // One pixel to ask what is under a point (always 4-byte rgba8unorm for exact integer bit-packing readback).
  const pickFormat: GPUTextureFormat = 'rgba8unorm'
  const pointTexture = device.createTexture({ size: [1, 1], format: pickFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
  const pointDepthTex = device.createTexture({ size: [1, 1], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
  const point: Target = { color: pointTexture.createView(), depth: pointDepthTex.createView(), size: [1, 1], format: pickFormat }
  const pointRead = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const once = async (view: View, plain: boolean) => {
    const encoder = device.createCommandEncoder()
    self.draw(encoder, point, { ...view, tanHalf: 0.0001 }, PICK | CELLS | (plain ? PLAIN : 0), 0)
    encoder.copyTextureToBuffer({ texture: pointTexture }, { buffer: pointRead }, [1, 1])
    device.queue.submit([encoder.finish()])
    await pointRead.mapAsync(GPUMapMode.READ)
    const b = new Uint8Array(pointRead.getMappedRange().slice(0, 4))
    pointRead.unmap()
    const v = b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)
    const material = (v >>> 20) & 15
    return material ? { t: (v & 0xfffff) / (8 * fineScale), material, colour: v >>> 24 } : null
  }
  let picking: Promise<unknown> = Promise.resolve()

  const wrap2048 = (x: number) => { const m = ((x % 2048) + 2048) % 2048; return m >= 1024 ? m - 2048 : m }
  const saveMainState = () => {
    auxCache.pin(lastAux)
    return {
      hasPrevView,
      prevEye: [prevEye[0], prevEye[1], prevEye[2]] as const,
      prevFwd: [prevFwd[0], prevFwd[1], prevFwd[2]] as const,
      prevRight: [prevRight[0], prevRight[1], prevRight[2]] as const,
      prevUp: [prevUp[0], prevUp[1], prevUp[2]] as const,
      prevTanHalf: prevCam.tanHalf,
      prevAspect,
      lastAux,
      lastColorView,
      lastDepthView,
      lastRenderW,
      lastRenderH,
      lastAllocW,
      lastAllocH,
      lastView,
      lastAnchor: [lastAnchor[0], lastAnchor[1], lastAnchor[2]] as const,
      lastCameraCut,
      lastTime,
      reflNeedsReset,
      froxelsOwnFog,
    }
  }
  const restoreMainState = (saved: ReturnType<typeof saveMainState>) => {
    hasPrevView = saved.hasPrevView
    prevEye[0] = saved.prevEye[0]; prevEye[1] = saved.prevEye[1]; prevEye[2] = saved.prevEye[2]
    prevFwd[0] = saved.prevFwd[0]; prevFwd[1] = saved.prevFwd[1]; prevFwd[2] = saved.prevFwd[2]
    prevRight[0] = saved.prevRight[0]; prevRight[1] = saved.prevRight[1]; prevRight[2] = saved.prevRight[2]
    prevUp[0] = saved.prevUp[0]; prevUp[1] = saved.prevUp[1]; prevUp[2] = saved.prevUp[2]
    prevCam.tanHalf = saved.prevTanHalf
    prevAspect = saved.prevAspect
    lastAux = saved.lastAux
    auxCache.setActive(lastAux)
    auxCache.unpin(saved.lastAux)
    lastColorView = saved.lastColorView
    lastDepthView = saved.lastDepthView
    lastRenderW = saved.lastRenderW
    lastRenderH = saved.lastRenderH
    lastAllocW = saved.lastAllocW
    lastAllocH = saved.lastAllocH
    lastView = saved.lastView
    lastAnchor[0] = saved.lastAnchor[0]; lastAnchor[1] = saved.lastAnchor[1]; lastAnchor[2] = saved.lastAnchor[2]
    lastCameraCut = saved.lastCameraCut
    lastTime = saved.lastTime
    reflNeedsReset = saved.reflNeedsReset
    froxelsOwnFog = saved.froxelsOwnFog
  }

  // Compatibility wrapper around `createDecalSystem`: delegates directly once `decals.ts` renames WGSL reserved
  // keyword `meta`, and meanwhile runs the exact `DecalRingBuffer` + sanitized `DECAL_WGSL` without touching `decals.ts`.
  const createMarchDecalSystem = async (capacity = MAX_WORLD_DECALS): Promise<DecalSystem> => {
    if (!/\bmeta\s*:/.test(DECAL_WGSL)) return createDecalSystem(device, capacity)
    const ring = new DecalRingBuffer(capacity)
    const decalBuffer = device.createBuffer({ label: 'world-decals', size: DECALS_BUFFER_BYTES, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(decalBuffer, 0, ring.stagingBuffer, 0, DECAL_HEADER_BYTES)
    const passUniforms = device.createBuffer({ label: 'world-decals-pass-u', size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const passBuf = new ArrayBuffer(96), passF32 = new Float32Array(passBuf), passI32 = new Int32Array(passBuf)
    const dummyVis1Tex = device.createTexture({ label: 'world-decals-vis1-dummy', size: [1, 1], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    device.queue.writeTexture({ texture: dummyVis1Tex }, new Float32Array([-1, -1, 0, 0]), { bytesPerRow: 16 }, [1, 1])
    const dummyVis1View = dummyVis1Tex.createView()
    const decalPassCode = /* wgsl */ `
struct DecalPassUniforms { fwdTan: vec4f, rightAspect: vec4f, upStrength: vec4f, resJitter: vec4f, eyeFracVis1: vec4f, eyeCellSpread: vec4u }
@group(0) @binding(0) var<uniform> dp: DecalPassUniforms;
@group(0) @binding(1) var<storage, read> worldDecals: WorldDecalBuffer;
@group(0) @binding(2) var vis0Tex: texture_2d<u32>;
@group(0) @binding(3) var vis1Tex: texture_2d<f32>;
${DECAL_WGSL.replace(/\bmeta\b/g, 'decalMeta')}
@vertex fn vs(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((idx << 1u) & 2u), f32(idx & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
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
      let rd = normalize(dp.fwdTan.xyz + dp.rightAspect.xyz * (ndc.x * dp.fwdTan.w * dp.rightAspect.w) - dp.upStrength.xyz * (ndc.y * dp.fwdTan.w));
      var relPos = vec3f(0.0);
      var distT = 10.0;
      var validPos = false;
      if (dp.eyeFracVis1.w > 0.5) {
        let v1 = textureLoad(vis1Tex, px, 0);
        if (v1.x >= 0.0) { distT = v1.x; relPos = rd * distT; validPos = true; }
      }
      if (!validPos) {
        let eyeCell = bitcast<vec3i>(dp.eyeCellSpread.xyz);
        let cellWorld = decalVis0WorldCell(v0);
        let lvl = (v0.w >> 16u) & 15u;
        let cellSpan = f32(1u << lvl);
        let cellRel = vec3f(cellWorld - eyeCell) - dp.eyeFracVis1.xyz;
        relPos = cellRel + vec3f(cellSpan * 0.5) + n * (cellSpan * 0.5);
        distT = max(length(relPos), 1.0);
      }
      let spread = bitcast<f32>(dp.eyeCellSpread.w);
      let ev = evalDecals(relPos, faceIdx, n, max(distT * spread, 0.05));
      let effA = clamp(ev.alpha * dp.upStrength.w, 0.0, 0.96);
      out = vec4f(ev.albedo * effA + ev.emissive * dp.upStrength.w, effA);
    }
  }
  return out;
}
`
    const passModule = await shader(device, 'world-decals-pass', decalPassCode)
    const passLayout = device.createBindGroupLayout({
      label: 'world-decals-bgl',
      entries: [
        { binding: 0, visibility: F, buffer: { type: 'uniform' } },
        { binding: 1, visibility: F, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: F, texture: { sampleType: 'uint', viewDimension: '2d' } },
        { binding: 3, visibility: F, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      ],
    })
    const passPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [passLayout] })
    const pipelines = new Map<GPUTextureFormat, GPURenderPipeline>()
    const decalDesc = (format: GPUTextureFormat): GPURenderPipelineDescriptor => ({
      label: `world-decals-${format}`,
      layout: passPipelineLayout,
      vertex: { module: passModule, entryPoint: 'vs' },
      fragment: {
        module: passModule,
        entryPoint: 'fs',
        targets: [{
          format,
          blend: {
            color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
            alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
          },
        }],
      },
    })
    if (typeof device.createRenderPipelineAsync === 'function') {
      const warmFmts: GPUTextureFormat[] = device.features?.has('rg11b10ufloat-renderable')
        ? ['rg11b10ufloat', 'rgba16float']
        : ['rgba16float']
      for (const fmt of warmFmts) {
        void createRenderPipelineAsync(device, decalDesc(fmt), { warmPhase: 'first5m' }).then((p) => {
          if (!destroyed && !pipelines.has(fmt)) pipelines.set(fmt, p)
        }, () => {})
      }
    }
    let cachedVis0: GPUTextureView | null = null, cachedVis1: GPUTextureView | null = null, cachedBind: GPUBindGroup | null = null
    let destroyed = false
    const sys: DecalSystem = {
      buffer: decalBuffer,
      ring,
      get count() { return ring.count },
      add(input) { return ring.add(input) },
      addBlastScorch(pos, normal, radius, intensity, emberGlow) { return ring.addBlastScorch(pos, normal, radius, intensity, emberGlow) },
      addLaserBurn(start, end, normal, width, heatGlow) { return ring.addLaserBurn(start, end, normal, width, heatGlow) },
      addWallSkid(start, end, normal, width, strength) { return ring.addWallSkid(start, end, normal, width, strength) },
      addGraffiti(pos, normal, size, color, seed, upHint) { return ring.addGraffiti(pos, normal, size, color, seed, upHint) },
      addPoster(pos, normal, width, height, color, seed, upHint) { return ring.addPoster(pos, normal, width, height, color, seed, upHint) },
      addConcreteSpall(pos, normal, radius, intensity, edgeContrast) { return ring.addConcreteSpall(pos, normal, radius, intensity, edgeContrast) },
      addMetalSlag(pos, normal, radius, slagGlow, coolRate) { return ring.addMetalSlag(pos, normal, radius, slagGlow, coolRate) },
      addWoodSplinter(pos, normal, radius, grainHint) { return ring.addWoodSplinter(pos, normal, radius, grainHint) },
      step(dt, rainIntensity = 0) { ring.step(dt, rainIntensity) },
      sync(referencePos, rainWetness = 0, worldTime = 0) {
        if (destroyed) throw new Error('decals: cannot sync after destroy()')
        const { count, byteLength } = ring.pack(referencePos, rainWetness, worldTime)
        device.queue.writeBuffer(decalBuffer, 0, ring.stagingBuffer, 0, byteLength)
        return count
      },
      apply(encoder, params) {
        if (destroyed) throw new Error('decals: cannot apply after destroy()')
        if (sys.sync(params.view.eye, params.rainWetness ?? 0, params.worldTime ?? 0) === 0) return
        const { view } = params
        const aspect = Math.max(params.aspect, 1e-3)
        const vw = params.viewportSize ? Math.max(1, params.viewportSize[0]) : 0
        const vh = params.viewportSize ? Math.max(1, params.viewportSize[1]) : 0
        const exCell = Math.floor(view.eye[0]), eyCell = Math.floor(view.eye[1]), ezCell = Math.floor(view.eye[2])
        passF32[0] = view.forward[0]; passF32[1] = view.forward[1]; passF32[2] = view.forward[2]; passF32[3] = view.tanHalf
        passF32[4] = view.right[0]; passF32[5] = view.right[1]; passF32[6] = view.right[2]; passF32[7] = aspect
        passF32[8] = view.up[0]; passF32[9] = view.up[1]; passF32[10] = view.up[2]; passF32[11] = Math.max(0, Math.min(1, params.strength ?? 1))
        passF32[12] = vw; passF32[13] = vh; passF32[14] = params.jitterPx ? params.jitterPx[0] : 0; passF32[15] = params.jitterPx ? params.jitterPx[1] : 0
        passF32[16] = view.eye[0] - exCell; passF32[17] = view.eye[1] - eyCell; passF32[18] = view.eye[2] - ezCell; passF32[19] = params.vis1 ? 1 : 0
        passI32[20] = exCell; passI32[21] = eyCell; passI32[22] = ezCell; passF32[23] = (2 * view.tanHalf) / Math.max(vh > 0 ? vh : 720, 1)
        device.queue.writeBuffer(passUniforms, 0, passBuf)
        const v1v = params.vis1 ?? dummyVis1View
        if (cachedVis0 !== params.vis0 || cachedVis1 !== v1v || !cachedBind) {
          cachedVis0 = params.vis0; cachedVis1 = v1v
          cachedBind = device.createBindGroup({
            label: 'world-decals-bg',
            layout: passLayout,
            entries: [
              { binding: 0, resource: { buffer: passUniforms } },
              { binding: 1, resource: { buffer: decalBuffer } },
              { binding: 2, resource: params.vis0 },
              { binding: 3, resource: v1v },
            ],
          })
        }
        let pipe = pipelines.get(params.format)
        if (!pipe) {
          pipe = createRenderPipeline(device, decalDesc(params.format), { warmPhase: 'first5m', allowSync: true })
          pipelines.set(params.format, pipe)
        }
        const pass = encoder.beginRenderPass({
          label: 'world-decals-apply',
          colorAttachments: [{ view: params.target, loadOp: 'load', storeOp: 'store' }],
          ...(params.timestampWrites ? { timestampWrites: params.timestampWrites } : {}),
        })
        if (params.viewportSize) { pass.setViewport?.(0, 0, vw, vh, 0, 1); pass.setScissorRect?.(0, 0, vw, vh) }
        pass.setPipeline(pipe)
        pass.setBindGroup(0, cachedBind)
        pass.draw(3)
        pass.end()
      },
      clear() {
        ring.clear()
        if (!destroyed) device.queue.writeBuffer(decalBuffer, 0, ring.stagingBuffer, 0, DECAL_HEADER_BYTES)
      },
      stats() { return { active: ring.count, capacity: ring.capacity, totalAdded: ring.totalAdded, evicted: ring.evicted, washedOff: ring.washedOff, vramBytes: DECALS_BUFFER_BYTES + 96 } },
      destroy() {
        if (destroyed) return
        destroyed = true
        decalBuffer.destroy(); passUniforms.destroy(); dummyVis1Tex.destroy()
        pipelines.clear(); cachedBind = null; cachedVis0 = null; cachedVis1 = null
      },
    }
    return sys
  }

  const self: Marcher = {
    get rain() { return rain },
    set rain(v: number) {
      const next = Math.max(0, Math.min(1, v))
      if (Math.abs(next - rain) > 0.08) reflNeedsReset = true
      rain = next
      colours()
      if (next > 0 && (mirrorsStarted || mirrorsReady)) {
        warmShade(true, false, true, under, false, () => { mirrorsReady = true })
      }
    },
    get cloud() { return cloud },
    set cloud(v: number) { cloud = Math.max(0, Math.min(1, v)); colours() },
    get fog() { return fog },
    set fog(v: number) { fog = Math.max(0, Math.min(1, v)); colours() },
    get front() { return front },
    set front(v: number) { front = v },
    get under() { return under },
    set under(v: boolean) { under = v },
    ablate: null,
    countAsDrawn: false,
    get roofed() { return roofed },
    set roofed(v: number) { if (v !== roofed) { roofed = v; colours() } },
    get detail() { return detail },
    set detail(v: number) { detail = v },
    get day() { return day },
    get direct() { return direct },
    fineScale,
    get skySh() { return extSkyLut?.shBuffer ?? skyShFallbackBuf },
    get aerialView() { return extSkyLut?.aerialView ?? skyAerialFallbackView },
    get moon() { return moon },
    set moon(m: Moon) { if (m.disc !== moon.disc || m.light !== moon.light || (m.fade ?? 1) !== (moon.fade ?? 1) || m.sun.some((v, i) => v !== moon.sun[i])) { moon = m; colours() } },
    get overlaySun(): readonly [number, number, number, number] {
      const i = GLOBALS_LIGHT_SUN_F32
      return [f[i], f[i + 1], f[i + 2], f[i + 3]]
    },
    get overlayAmbient(): readonly [number, number, number, number] {
      const i = GLOBALS_LIGHT_SUN_F32 + 4
      return [f[i], f[i + 1], f[i + 2], 1]
    },
    get overlayHorizon(): readonly [number, number, number] {
      const i = GLOBALS_LIGHT_SUN_F32 + 12
      return [f[i], f[i + 1], f[i + 2]]
    },
    get overlayFogTint(): readonly [number, number, number] {
      const i = (144 + MAX_LEVELS * 128 + 128) / 4 + 12
      return [f[i], f[i + 1], f[i + 2]]
    },
    light(sun, isDay, isLow, isDirect = 1) {
      if (Math.abs(isDay - day) > 0.08 || Math.abs(isLow - low) > 0.08 || Math.hypot(sun[0] - sunMaps.s[0], sun[1] - sunMaps.s[1], sun[2] - sunMaps.s[2]) > 0.05) {
        reflNeedsReset = true
      }
      sunMaps.turn(sun); day = isDay; low = isLow; direct = isDirect; colours()
      if ((isDay < 0.35 || lightsNow() > 0) && secondaryWarmStarted) ensureReflNightPipelines()
      if (lightsNow() > 0) {
        const wantOcc = localLights.count > 0 && localLights.stats.quality === 'high'
        warmShade(false, false, true, under, false)
        if (wantOcc) warmShade(false, false, true, under, true)
        if (mirrorsStarted || mirrorsReady) {
          warmShade(true, false, true, under, false, () => { mirrorsReady = true })
          if (wantOcc) warmShade(true, false, true, under, true, () => { mirrorsReady = true })
        }
        if (extGi && voxelizer) {
          warmShade(true, false, true, under, wantOcc, undefined, format, false, defaultUseGtao(), true, true, extRestir !== null)
        }
      }
    },
    get air() { return air },
    set air(a: Air) { air = a; colours() },
    get beacons() { return beacons },
    set beacons(b: readonly Beacon[]) { beacons = [...b].sort((p, q) => (q.night[7] > 0 ? 1 : 0) - (p.night[7] > 0 ? 1 : 0)).slice(0, 8) },
    get neonLights() { return neonLights },
    set neonLights(n: readonly NeonLight[]) { neonLights = n.slice(0, NEON_LIGHTS) },
    get neonGain() { return neonGain },
    set neonGain(v: number) { neonGain = Number.isFinite(v) ? Math.max(0, Math.min(3, v)) : 1 },
    screen,
    pick(view, plain = false) {
      const next = picking.then(() => once(view, plain))
      picking = next.catch(() => {})
      return next
    },
    get glassReady() { return glassReady },
    get coldShadeDraws() { return coldShadeDraws },
    get gtaoRan() { return lastGtaoRan },
    get shadeDrawn() { return { key: lastShadeKey, wanted: lastShadeWanted, localLights: lastDrawnShade?.night ?? false, mirrors: lastDrawnShade?.mirrors ?? false } },
    get giRan() { return lastGiRan },
    get restirRan() { return lastRestirRan },
    get worldBindGroupLayout() { return beamLayout0 },
    get restirOcclusionWgsl() { return restirOcclusionWgsl(world, traceDeps) },
    get gtaoStats() { return gtaoPass?.stats() ?? null },
    get sunComputeStats() { return sunUpdater?.stats() ?? null },
    get sun() { return sunMaps },
    get looks() { return looks },
    get globals() { return globals },
    get shadeExtra() { return shadeExtra },
    get localLights() { return localLights },
    get tubeLights() { return tubeLights },
    get knobs() { return knobs },
    probeShade(encoder, to, queryBuf, worldTexView, scissor) {
      if (!vis0View || !vis1View || !lastDrawnShade) return
      if (!probeShadeMod) {
        const probeSrc = shadeCode(world, shadeDepsFor(canF16), canF16, true, canGroundTrails)
        probeShadeMod = device.createShaderModule({ label: 'march-shade-probe', code: probeSrc })
        probeShadeLayout1 = device.createBindGroupLayout({
          label: 'march-shade-probe-bgl1',
          entries: [
            { binding: 0, visibility: F, texture: { sampleType: 'uint' } },
            { binding: 1, visibility: F, texture: { sampleType: 'unfilterable-float' } },
            { binding: 2, visibility: F, buffer: {} },
            { binding: 3, visibility: F, texture: { sampleType: 'unfilterable-float' } },
            { binding: 4, visibility: F, texture: { sampleType: 'unfilterable-float' } },
            { binding: 5, visibility: F, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
            { binding: 6, visibility: F, texture: { sampleType: 'unfilterable-float' } },
            { binding: 7, visibility: F, texture: { sampleType: 'unfilterable-float' } },
            { binding: 8, visibility: F, buffer: { type: 'uniform' } },
            { binding: 9, visibility: F, storageTexture: { access: 'write-only', format: 'rgba32float' } },
          ],
        })
        probeShadeLayout = device.createPipelineLayout({ bindGroupLayouts: [shadeLayout0, probeShadeLayout1, shadeLayout2, shadeLayout3] })
      }
      if (!probeShadeMod || !probeShadeLayout1 || !probeShadeLayout) return
      const s = lastDrawnShade
      const key = shadeKeyOf(s.mirrors, s.foggy, s.night, s.isUnder, s.occ, s.format, false, s.useGtao, s.useCluster, s.useGi, s.useRestir, s.useSplitRefl, s.useClusterGobo, s.useCaustics, s.useStudioPodium)
      let pipe = probeShadePipelines.get(key)
      if (!pipe) {
        pipe = createRenderPipeline(device, {
          label: 'march-shade-probe-pipe',
          layout: probeShadeLayout,
          vertex: { module: probeShadeMod, entryPoint: 'vs' },
          fragment: {
            module: probeShadeMod,
            entryPoint: 'fs',
            constants: {
              MIRRORS: s.mirrors && !s.isUnder ? 1 : 0,
              SPLIT_REFL: s.mirrors && s.useSplitRefl && !s.isUnder ? 1 : 0,
              FOGGY: s.foggy ? 1 : 0,
              NIGHT: s.night ? 1 : 0,
              UNDERWATER: s.isUnder ? 1 : 0,
              LOCAL_OCCLUDE: s.occ ? 1 : 0,
              USE_GTAO: s.useGtao && !s.isUnder ? 1 : 0,
              USE_CLUSTER_LIGHTS: s.useCluster && s.night && !s.isUnder ? 1 : 0,
              USE_CLUSTER_GOBO: s.useCluster && s.useClusterGobo && s.night && !s.isUnder && !fastShadeOn ? 1 : 0,
              USE_GI: s.useGi && !s.isUnder ? 1 : 0,
              USE_RESTIR: s.useRestir && s.night && !s.isUnder ? 1 : 0,
              USE_WATER_CAUSTICS: s.useCaustics && !s.isUnder ? 1 : 0,
              USE_BRICK_SURFACE: brickSurfaceEnabled && !s.isUnder && !fastShadeOn ? 1 : 0,
              USE_GROUND_TRAILS: canGroundTrails && groundTrailsEnabled && !s.isUnder && !fastShadeOn ? 1 : 0,
              USE_FOLIAGE_SHADE: foliageShadeEnabled && !s.isUnder && !fastShadeOn ? 1 : 0,
              USE_LAYERED_ASPHALT: layeredAsphaltEnabled && !s.isUnder && !fastShadeOn ? 1 : 0,
              USE_UPPER_WINDOW: upperWindowEnabled && !s.isUnder && !fastShadeOn ? 1 : 0,
              USE_STUDIO_PODIUM: s.useStudioPodium && !s.isUnder ? 1 : 0,
              AUTOTILE: autotileOn ? 1 : 0,
              TERRACE_SUN: TERRACE_SUN_ON ? 1 : 0,
              FAST_SHADE: fastShadeOn ? 1 : 0,
              ...shadeExtraConstants,
            },
            targets: [{ format: s.format, writeMask: 0 }],
          },
        }, { warmPhase: 'studio', allowSync: true })
        probeShadePipelines.set(key, pipe)
      }
      const reflView = s.useSplitRefl && reflHistView ? reflHistView[reflPing] : zeroHalfView
      const probeBg1 = device.createBindGroup({
        layout: probeShadeLayout1,
        entries: [
          { binding: 0, resource: vis0View },
          { binding: 1, resource: vis1View },
          { binding: 2, resource: { buffer: shadeExtra } },
          { binding: 3, resource: gtaoPass?.view ?? gtaoFallbackView },
          { binding: 4, resource: boundGiView },
          { binding: 5, resource: boundRestirView },
          { binding: 6, resource: halfGeomView ?? zeroHalfView },
          { binding: 7, resource: reflView },
          { binding: 8, resource: { buffer: queryBuf } },
          { binding: 9, resource: worldTexView },
        ],
      })
      const pass = encoder.beginRenderPass({
        label: 'march-shade-probe',
        colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
      })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(scissor[0], scissor[1], scissor[2], scissor[3])
      pass.setPipeline(pipe)
      pass.setBindGroup(0, shadeBind0)
      pass.setBindGroup(1, probeBg1)
      pass.setBindGroup(2, resolveShadeBind2())
      pass.setBindGroup(3, resolveShadeBind3())
      pass.draw(3)
      pass.end()
    },
    panes: panesView,
    dynShadowSource() {
      if (dynShadowSourceFor !== extDynShadows) {
        dynShadowSourceFor = extDynShadows
        dynShadowSource = {
          uniform: extDynShadows?.uniformBuffer ?? dynShadowFallbackUniform,
          view: extDynShadows?.shadowTextureView ?? dynShadowFallbackView,
          sampler: extDynShadows?.compareSampler ?? dynShadowFallbackCmp,
        }
      }
      return dynShadowSource!
    },
    get velocityView() { return lastAux.velocityView },
    velocityFor(size) { return lastAux.velocity.width === size[0] && lastAux.velocity.height === size[1] ? lastAux.velocityView : null },
    get visNormalView() { return lastAux.visNormalView },
    get surfaceAuxView() { return lastAux.visNormalView },
    get sparseVis() { return sparseVisOn },
    set sparseVis(v: boolean) {
      const next = Boolean(v) && hasCompute
      if (next === sparseVisOn) return
      sparseVisOn = next
      if (sparseVisOn && secondaryWarmStarted) warmSparseVis(mirrorsReady, farMap[3] > 0, under)
    },
    get splitRefl() { return splitReflOn },
    set splitRefl(v: boolean) {
      const next = Boolean(v) && hasCompute && !behind
      if (next === splitReflOn) return
      splitReflOn = next
      reflNeedsReset = true
      if (next && secondaryWarmStarted) ensureReflPipelines()
      if (mirrorsStarted || mirrorsReady) {
        const wantNightNow = lightsNow() > 0 || screen.up > 0 || localLights.count > 0
        warmShadeWith(true, false, wantNightNow, under, false, undefined, format, false, gtaoWanted && (gtaoPass !== null || deferNonCritical), false, false, false, next)
      }
    },
    get fastShade() { return fastShadeOn },
    set fastShade(v: boolean) {
      const next = Boolean(v)
      if (next === fastShadeOn) return
      fastShadeOn = next
      if (fastShadeOn) autotileOn = false
      else if (autotileQuery !== '0' && AUTOTILE_ON) autotileOn = true
      coldShadePending = false
      // Keep USE_GTAO = 1 when GTAO is wanted even while gtaoPass is still warming so LLVM/SPIR-V dead-code-eliminates `openness()`.
      const shadeGtao = gtaoWanted && !behind && hasCompute
      warmShadeWith(false, false, false, under, false, undefined, format, false, shadeGtao)
      if (mirrorsStarted || mirrorsReady) warmShadeWith(true, false, false, under, false, undefined, format, false, shadeGtao, false, false, false, defaultSplitRefl(true))
    },
    get autotile() { return autotileOn },
    set autotile(v: boolean) {
      const next = Boolean(v)
      if (next === autotileOn) return
      autotileOn = next
      coldShadePending = false
    },
    get gtao() { return gtaoWanted },
    set gtao(v: boolean) {
      const next = Boolean(v) && hasCompute && !behind
      if (next === gtaoWanted) return
      gtaoWanted = next
      if (next && secondaryWarmStarted) ensureGtaoSize(gtaoMax[0], gtaoMax[1])
    },
    get taaMeta() { return taaMetaOn },
    set taaMeta(v: boolean) { taaMetaOn = Boolean(v) },
    get brickSurface() { return brickSurfaceEnabled },
    set brickSurface(v: boolean) {
      const next = Boolean(v) && hasCompute
      if (next === brickSurfaceEnabled) return
      brickSurfaceEnabled = next
      coldShadePending = false
    },
    get groundTrails() { return groundTrailsEnabled },
    set groundTrails(v: boolean) {
      const next = Boolean(v) && hasCompute
      if (next === groundTrailsEnabled) return
      groundTrailsEnabled = next
      coldShadePending = false
    },
    get foliageShade() { return foliageShadeEnabled },
    set foliageShade(v: boolean) {
      const next = Boolean(v)
      if (next === foliageShadeEnabled) return
      foliageShadeEnabled = next
      coldShadePending = false
    },
    get foliageWarp() { return foliageWarpEnabled },
    set foliageWarp(v: boolean) {
      const next = Boolean(v) && hasCompute
      if (next === foliageWarpEnabled) return
      foliageWarpEnabled = next
    },
    get upperWindow() { return upperWindowEnabled },
    set upperWindow(v: boolean) {
      const next = Boolean(v)
      if (next === upperWindowEnabled) return
      upperWindowEnabled = next
      coldShadePending = false
    },
    get layeredAsphalt() { return layeredAsphaltEnabled },
    set layeredAsphalt(v: boolean) {
      const next = Boolean(v)
      if (next === layeredAsphaltEnabled) return
      layeredAsphaltEnabled = next
      coldShadePending = false
    },
    get reflRan() { return lastReflRan },
    get reflStats() {
      return {
        active: lastReflRan,
        size: [reflAllocW, reflAllocH] as readonly [number, number],
        reallocs: reflReallocs,
        dispatches: reflDispatches,
      }
    },
    async readReflWorklistStats() {
      if (!reflArgsBuf) return null
      if (!reflArgsReadBuf) {
        reflArgsReadBuf = device.createBuffer({ label: 'march-refl-args-read', size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      }
      const enc = device.createCommandEncoder({ label: 'march-refl-stats-readback' })
      enc.copyBufferToBuffer(reflArgsBuf, 0, reflArgsReadBuf, 0, 16)
      device.queue.submit([enc.finish()])
      await reflArgsReadBuf.mapAsync(GPUMapMode.READ, 0, 16)
      const words = new Uint32Array(reflArgsReadBuf.getMappedRange(0, 16).slice(0))
      reflArgsReadBuf.unmap()
      return { wgX: words[0], wgY: words[1], count: words[3], totalTiles: lastReflTiles }
    },
    async readEdgeWorklistStats() {
      if (!edgeArgsBuf) return null
      if (!edgeArgsReadBuf) {
        edgeArgsReadBuf = device.createBuffer({ label: 'march-vis-edge-args-read', size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      }
      const enc = device.createCommandEncoder({ label: 'march-edge-stats-readback' })
      enc.copyBufferToBuffer(edgeArgsBuf, 0, edgeArgsReadBuf, 0, 16)
      device.queue.submit([enc.finish()])
      await edgeArgsReadBuf.mapAsync(GPUMapMode.READ, 0, 16)
      const words = new Uint32Array(edgeArgsReadBuf.getMappedRange(0, 16).slice(0))
      edgeArgsReadBuf.unmap()
      return { wgX: words[0], wgY: words[1], count: words[3] }
    },
    get vis0View() { return vis0View },
    get vis1View() { return vis1View },
    get vis0Texture() { return vis0Tex },
    get vis1Texture() { return vis1Tex },
    get lookTheme() { return lookTheme },
    get motionBlur() { return motionBlurStrength },
    get dof() { return dofSettings },
    get frameInterp() { return frameInterpEnabled },
    get reducedMotion() { return reducedMotion },
    get cameraCut() { return lastCameraCut },
    setLookTheme(theme, persist = true) {
      lookTheme = theme
      if (persist) saveLookTheme(theme)
      if (theme !== 'natural') void extGlow?.warmLook()
      return lookTheme
    },
    setMotionBlur(strength, maxPx) {
      motionBlurStrength = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : 0
      if (maxPx !== undefined && Number.isFinite(maxPx)) {
        motionBlurMaxPx = Math.max(4, Math.min(48, maxPx))
      }
      if (motionBlurStrength > 0) void extGlow?.warmLook()
    },
    setDof(dof) {
      dofSettings = dof ? { ...dof } : null
      if (dofSettings?.enabled) void extGlow?.warmLook()
    },
    setFrameInterp(enabled) {
      frameInterpEnabled = Boolean(enabled)
    },
    setReducedMotion(reduced) {
      reducedMotion = Boolean(reduced)
    },
    buildGlowLook(extra) {
      const renderSize = lastRenderW > 0 && lastRenderH > 0 ? [lastRenderW, lastRenderH] as const : undefined
      const allocSize = lastAllocW > 0 && lastAllocH > 0 ? [lastAllocW, lastAllocH] as const : renderSize
      const defaultBuffers = {
        vis0: vis0View,
        vis1: vis1View,
        surfaceAux: lastAux.visNormalView,
        velocity: lastAux.velocityView,
        depth: lastDepthView,
        ...(renderSize ? { renderSize } : {}),
        ...(allocSize ? { allocSize } : {}),
      }
      return {
        theme: extra?.theme ?? lookTheme,
        buffers: extra?.buffers === null ? null : { ...defaultBuffers, ...extra?.buffers },
        view: extra?.view !== undefined ? extra.view : lastView,
        aspect: extra?.aspect ?? (lastRenderH > 0 ? lastRenderW / lastRenderH : 1),
        worldAnchor: extra?.worldAnchor ?? [wrap2048(lastAnchor[0]), wrap2048(lastAnchor[1]), wrap2048(lastAnchor[2])],
        motionBlur: extra?.motionBlur ?? motionBlurStrength,
        motionBlurMaxPx: extra?.motionBlurMaxPx ?? motionBlurMaxPx,
        dof: extra?.dof !== undefined ? extra.dof : dofSettings,
        reducedMotion: extra?.reducedMotion ?? reducedMotion,
        cameraCut: extra?.cameraCut ?? lastCameraCut,
        time: extra?.time ?? lastTime,
        cityLamps: !world.options.surveyedWalls,
        ...(extra?.inkScale !== undefined ? { inkScale: extra.inkScale } : {}),
        ...(extra?.exposureEv !== undefined ? { exposureEv: extra.exposureEv } : {}),
        ...(extra?.albedoPreserveBloom !== undefined ? { albedoPreserveBloom: extra.albedoPreserveBloom } : {}),
        ...(extra?.letterbox !== undefined ? { letterbox: extra.letterbox } : {}),
      }
    },
    resolveTaa(encoder, input, timing) {
      if (!extTaa) return null
      return extTaa.resolve(encoder, {
        ...input,
        velocity: input.velocity ?? lastAux.velocityView,
        vis0: input.vis0 !== undefined ? input.vis0 : vis0View,
        vis1: input.vis1 !== undefined ? input.vis1 : vis1View,
        surfaceAux: input.surfaceAux !== undefined ? input.surfaceAux : lastAux.visNormalView,
        reset: input.reset ?? lastCameraCut,
      }, timing)
    },
    interpolateFrame(encoder, input, timing) {
      if (!extTaa || !frameInterpEnabled) return null
      const depth = input.depth ?? lastDepthView
      if (!depth) return null
      return extTaa.interpolateFrame(encoder, {
        ...input,
        velocity: input.velocity ?? lastAux.velocityView,
        depth,
        reset: input.reset ?? lastCameraCut,
      }, timing)
    },
    presentGlow(encoder, from, to, opts) {
      if (!extGlow) return false
      const look = opts?.look === null ? null : self.buildGlowLook(opts?.look ?? undefined)
      extGlow(
        encoder,
        from,
        to,
        opts?.rain ?? rain,
        opts?.time ?? lastTime,
        opts?.grade,
        opts?.night ?? lightsNow(),
        opts?.tint,
        opts?.drive ?? 0,
        opts?.drift ?? 0,
        opts?.fx ?? null,
        opts?.depth !== undefined ? opts.depth : lastDepthView,
        opts?.portal ?? null,
        look,
        day,
        1,
        low,
      )
      return true
    },
    async capturePhoto(options) {
      const photoView = options?.view ?? lastView
      if (!photoView) throw new Error('march.capturePhoto: draw a frame first or pass options.view')
      const reqW = Math.max(1, Math.round(options?.size?.[0] ?? options?.target?.size[0] ?? (lastRenderW > 0 ? lastRenderW : 640)))
      const reqH = Math.max(1, Math.round(options?.size?.[1] ?? options?.target?.size[1] ?? (lastRenderH > 0 ? lastRenderH : 360)))
      const drawFlags = options?.flags ?? (SHADOWS | MIRRORS)
      const photoTime = options?.time ?? lastTime
      if (!photoPass) {
        const { createPhotoMode } = await import('./photo.ts')
        photoPass = await createPhotoMode(device, [reqW, reqH])
      }
      let renderTarget = options?.target
      if (!renderTarget) {
        if (!photoScratchTex || !photoScratchDepth || photoScratchW < reqW || photoScratchH < reqH) {
          photoScratchTex?.destroy()
          photoScratchDepth?.destroy()
          photoScratchW = Math.max(photoScratchW, reqW)
          photoScratchH = Math.max(photoScratchH, reqH)
          photoScratchTex = device.createTexture({
            label: 'march-photo-scratch',
            size: [photoScratchW, photoScratchH],
            format,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
          })
          photoScratchDepth = device.createTexture({
            label: 'march-photo-scratch-depth',
            size: [photoScratchW, photoScratchH],
            format: DEPTH,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
          })
        }
        renderTarget = {
          color: photoScratchTex.createView(),
          depth: photoScratchDepth.createView(),
          size: [reqW, reqH],
          allocSize: [photoScratchW, photoScratchH],
          format,
        }
      }
      const saved = saveMainState()
      try {
        photoPass.begin({
          theme: lookTheme,
          ...(dofSettings ? { dof: dofSettings } : {}),
          ...options?.config,
        })
        const total = photoPass.config.targetSamples
        const targetAlloc = renderTarget.allocSize ?? renderTarget.size
        for (let i = 0; i < total; i++) {
          const sample = photoPass.nextJitter(reqW, reqH)
          const enc = device.createCommandEncoder({ label: `march-photo-sample-${i}` })
          self.draw(enc, renderTarget, photoView, drawFlags, photoTime, undefined, undefined, undefined, {
            ...options?.extra,
            jitter: sample.jitter,
            resetHistory: i === 0,
          })
          photoPass.accumulate(enc, {
            color: renderTarget.color,
            renderSize: [reqW, reqH],
            allocSize: targetAlloc,
            outputSize: [reqW, reqH],
            reset: i === 0,
          })
          device.queue.submit([enc.finish()])
        }
        const photoLook = photoPass.buildLookOptions(
          {
            vis0: vis0View,
            vis1: vis1View,
            surfaceAux: lastAux.visNormalView,
            velocity: lastAux.velocityView,
            depth: renderTarget.depth,
            renderSize: [reqW, reqH],
            allocSize: targetAlloc,
          },
          {
            view: marchView(photoView),
            aspect: reqW / reqH,
            worldAnchor: [wrap2048(lastAnchor[0]), wrap2048(lastAnchor[1]), wrap2048(lastAnchor[2])],
            reducedMotion,
            cameraCut: true,
            time: photoTime,
            cityLamps: !world.options.surveyedWalls,
          },
        )
        if (options?.presentTo && extGlow) {
          const presentEnc = device.createCommandEncoder({ label: 'march-photo-present' })
          extGlow(presentEnc, photoPass.source, options.presentTo, rain, photoTime, undefined, lightsNow(), undefined, 0, 0, null, renderTarget.depth, null, photoLook, day, 1, low)
          device.queue.submit([presentEnc.finish()])
        }
        return {
          source: photoPass.source,
          texture: photoPass.texture,
          look: photoLook,
          stats: photoPass.stats(),
          photo: photoPass,
        }
      } finally {
        restoreMainState(saved)
      }
    },
    async pickVis0(u, v) {
      if (!vis0Tex || !vis1Tex || lastRenderW <= 0 || lastRenderH <= 0) return null
      if (!Number.isFinite(u) || !Number.isFinite(v)) return null
      const px = Math.min(lastRenderW - 1, Math.max(0, Math.floor(u * lastRenderW)))
      const py = Math.min(lastRenderH - 1, Math.max(0, Math.floor(v * lastRenderH)))
      const { pickVis0: pickVis0FromTex } = await import('./wand.ts')
      return pickVis0FromTex(device, vis0Tex, vis1Tex, [px, py])
    },
    async pickDrawn(u, v) {
      const hit = await self.pickVis0(u, v)
      // The same words the readback shade packs (march-shade.ts `g.flags & 16u`): material is kind's low four bits, colour its high byte.
      const material = hit && hit.hitT >= 0 ? hit.kind & 15 : 0
      return hit && material ? { t: hit.hitT / fineScale, material, colour: (hit.kind >> 8) & 255 } : null
    },
    setHoverHighlight(hit) {
      if (hit) {
        hoverWords[0] = hit.cell[0]
        hoverWords[1] = hit.cell[1]
        hoverWords[2] = hit.cell[2]
        hoverWords[3] = hit.kind | (hit.level << 16) | (hit.faceIdx << 20) | (1 << 23)
      } else {
        hoverWords.fill(0)
      }
    },
    get sdfSculpt() { return extSdfSculpt },
    setSdfSculpt(sculpt) {
      if (extSdfSculpt !== sculpt) {
        extSdfSculpt = sculpt
        sdfClayBind = null
        sdfClayBoundBuf = null
      }
      if (sculpt) warmSdfClay(format)
    },
    get decalSystem() { return extDecals ?? ownedDecals },
    async ensureDecalSystem(capacity) {
      const existing = extDecals ?? ownedDecals
      if (existing) return existing
      ownedDecals = await createMarchDecalSystem(capacity)
      return ownedDecals
    },
    setDecalSystem(system) {
      extDecals = system
    },
    async stampDecal(input) {
      const sys = await self.ensureDecalSystem()
      return sys.add(input)
    },
    get timeBubbles() { return extRewind },
    setTimeBubbles(rewind) {
      extRewind = rewind
    },
    get froxelFog() { return extFroxelFog },
    get orographicFog() { return orographicFog },
    pushFogWake(wake) {
      return extFroxelFog ? extFroxelFog.pushWake(wake) : -1
    },
    setOrographicFog(params) {
      orographicFog = params ? { ...params } : null
    },
    updateFroxelFog(encoder, params) {
      if (!extFroxelFog) return false
      paceRan(PACE_GPU_FROXEL)
      let sunMapParam: FroxelSunMapParams | undefined = params.sunMap ?? undefined
      if (!sunMapParam && params.sunMap === undefined && !params.sunShadowMap && maps && sunMaps.s[1] > 0.04) {
        const tilesSide = SUN_SIDE / SUN_TILE
        const needTiles = Math.max(1, (2 * SUN_AROUND + 1) * (2 * SUN_AROUND + 1) - 8)
        const countBits = (arr: Uint32Array): number => {
          let total = 0
          for (let i = 0; i < arr.length; i++) {
            let v = arr[i]
            v = v - ((v >>> 1) & 0x55555555)
            v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
            total += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
          }
          return total
        }
        const maxLvl = world.levels.length - 1
        const tryLevels = tilesSide >= 16 ? [Math.min(3, maxLvl), Math.min(4, maxLvl)] : [Math.min(4, maxLvl), Math.min(3, maxLvl)]
        for (const lvl of tryLevels) {
          const told = sunMaps.tell(lvl, lastAnchor)
          if (countBits(told.drawn) >= needTiles) {
            const texel = 1 << lvl
            const ex = params.view.eye[0], ey = params.view.eye[1], ez = params.view.eye[2]
            const su = sunMaps.u, sv = sunMaps.v, sd = sunMaps.s
            const eyeU = (((ex * su[0] + ey * su[1] + ez * su[2]) / texel) % SUN_SIDE + SUN_SIDE) % SUN_SIDE
            const eyeV = (((ex * sv[0] + ey * sv[1] + ez * sv[2]) / texel) % SUN_SIDE + SUN_SIDE) % SUN_SIDE
            const eyeS = ex * sd[0] + ey * sd[1] + ez * sd[2]
            sunMapParam = {
              view: sunMaps.layers[lvl],
              u: su,
              v: sv,
              dir: sd,
              texel,
              sunSide: SUN_SIDE,
              sunAroundTexels: SUN_AROUND * SUN_TILE - 2,
              eyeU,
              eyeV,
              eyeS,
              minVisibility: 0.14,
            }
            break
          }
        }
      }
      extFroxelFog.update(encoder, {
        ...params,
        orographic: params.orographic ?? orographicFog ?? undefined,
        sunMap: sunMapParam,
      })
      return true
    },
    get voxelBvh() { return extVoxelBvh ?? ownedVoxelBvh },
    get voxelBvhBindGroup() { return (extVoxelBvh ?? ownedVoxelBvh)?.bindGroup ?? null },
    initVoxelBvh(options) {
      const existing = extVoxelBvh ?? ownedVoxelBvh
      if (existing) return existing
      ownedVoxelBvh = createVoxelBvh(device, options)
      return ownedVoxelBvh
    },
    setVoxelBvh(bvh) {
      extVoxelBvh = bvh
    },
    get voxelizer() { return voxelizer },
    setSkylineRadiance(feed) {
      skylineFeed = feed
      if (feed && localLights.clustered) {
        localLights.clustered.updateVideoGobo(feed.radiance)
      }
    },
    syncSkylineLights(feed) {
      const active = feed !== undefined ? feed : skylineFeed
      if (!active || !localLights.clustered) return 0
      return localLights.clustered.addSkylineVideoLights(active.radiance, active.placement, active.gain)
    },
    get waterCausticsEnabled() { return waterCausticsEnabled },
    setWaterCaustics(opts) {
      if (opts === null || opts === false) {
        waterCausticsEnabled = false
        return
      }
      if (opts === true) {
        waterCausticsEnabled = true
      } else {
        waterCausticsOpts = { ...waterCausticsOpts, ...opts }
        waterCausticsEnabled = opts.enabled ?? true
      }
      if (waterCausticsEnabled && !waterCausticsFeed) {
        waterCausticsFeed = createWaterCausticsUniforms(device)
        invalidateShadeBind3()
      }
      if (waterCausticsEnabled && !behind) {
        const wantNightNow = lightsNow() > 0 || screen.up > 0 || localLights.count > 0
        warmShadeWith(mirrorsReady, false, wantNightNow, under, false, undefined, format, false, defaultUseGtao(), false, false, false, defaultSplitRefl(mirrorsReady), false, true)
      }
    },
    get portalTargets() { return portalTargetsList },
    setPortalTargets(targets) {
      portalTargetsList = targets ? [...targets] : []
    },
    renderAuxView(encoder, to, view, flags = SHADOWS | MIRRORS, time = lastTime, options) {
      const saved = saveMainState()
      try {
        self.draw(encoder, to, view, flags, time, undefined, options?.only, options?.clip, {
          ...options?.extra,
          resetHistory: true,
        })
      } finally {
        restoreMainState(saved)
      }
    },
    async captureBuffers(options) {
      const color = options?.color ?? lastColorView
      const width = options?.width ?? lastRenderW
      const height = options?.height ?? lastRenderH
      if (!color || width <= 0 || height <= 0) {
        throw new Error('march.captureBuffers: draw a non-readback frame first or pass color, width, and height')
      }
      const { captureBufferFrame } = await import('./buffer-qa.ts')
      return captureBufferFrame(device, {
        width,
        height,
        color,
        surfaceAux: lastAux.visNormalView,
        velocityView: lastAux.velocityView,
        ...(options?.includeVis0 !== false && vis0View ? { vis0: { kind: 'packed', view: vis0View } } : {}),
      })
    },
    get maps() { return maps },
    set maps(v: boolean) { maps = v },
    setExternalPasses(ext) {
      let changedBind3 = false
      if (ext.dynShadows !== undefined && ext.dynShadows !== extDynShadows) {
        extDynShadows = ext.dynShadows ?? null
        changedBind3 = true
      }
      if (ext.catenaryWires !== undefined && ext.catenaryWires !== extCatenaryWires) {
        extCatenaryWires = ext.catenaryWires ?? null
        changedBind3 = true
      }
      if (ext.skyLut !== undefined && ext.skyLut !== extSkyLut) {
        extSkyLut = ext.skyLut ?? null
        changedBind3 = true
        if (reflSkyBind2) reflSkyBind2 = makeReflSkyBind2()
      }
      if (ext.volClouds !== undefined && ext.volClouds !== extVolClouds) {
        extVolClouds = ext.volClouds ?? null
        changedBind3 = true
      }
      if (ext.groundTrails !== undefined && ext.groundTrails !== extGroundTrails) {
        extGroundTrails = ext.groundTrails ?? null
        changedBind3 = true
      }
      if (ext.brickSurface !== undefined && ext.brickSurface !== extBrickSurface) {
        extBrickSurface = ext.brickSurface ?? null
        changedBind3 = true
      }
      if (ext.windField !== undefined && ext.windField !== extWindField) {
        extWindField = ext.windField ?? null
        invalidateVisBind0()
        if (extWindField && foliageWarpEnabled && !fastShadeOn && secondaryWarmStarted && !behind) {
          warmVis(mirrorsReady, farMap[3] > 0, under, true)
        }
      }
      if (changedBind3) invalidateShadeBind3()
      let changedBind1 = false
      if (ext.gi !== undefined && ext.gi !== extGi) {
        extGi = ext.gi ?? null
        boundGiView = extGi?.giView ?? zeroHalfView
        changedBind1 = true
        if (extGi && !behind) {
          ensureHalfGbuf()
          if (!voxelizer) ensureVoxelizer()
        }
        if (extGi && voxelizer && !behind) {
          warmShade(true, false, false, under, false, undefined, format, false, defaultUseGtao(), false, true, false)
        }
      }
      if (ext.restir !== undefined && ext.restir !== extRestir) {
        extRestir = ext.restir ?? null
        boundRestirView = extRestir && restirPackedView ? restirPackedView : zeroHalfArrayView
        changedBind1 = true
        if (extRestir && !behind) ensureHalfGbuf()
        if (extRestir && !behind && lightsNow() > 0) {
          warmShade(true, false, true, under, true, undefined, format, false, defaultUseGtao(), true, Boolean(extGi && voxelizer), true)
        }
      }
      if (ext.glow !== undefined) {
        extGlow = ext.glow ?? null
        if (extGlow && (lookTheme !== 'natural' || motionBlurStrength > 0 || dofSettings?.enabled)) {
          void extGlow.warmLook()
        }
      }
      if (ext.taa !== undefined) {
        extTaa = ext.taa ?? null
      }
      if (ext.froxelFog !== undefined) extFroxelFog = ext.froxelFog ?? null
      if (ext.rewind !== undefined) extRewind = ext.rewind ?? null
      if (ext.voxelBvh !== undefined) extVoxelBvh = ext.voxelBvh ?? null
      if (ext.decalSystem !== undefined) extDecals = ext.decalSystem ?? null
      if (ext.sdfSculpt !== undefined) self.setSdfSculpt(ext.sdfSculpt ?? null)
      if (changedBind1) rebuildShadeBind1()
    },
    tend(encoder, rawView, ready, most = SUN_TILES_A_FRAME, timing) {
      const view = marchView(rawView)
      const canCompute = hasCompute && SUN_COMPUTE_ON && typeof encoder.beginComputePass === 'function'
      if (canCompute && !sunUpdater) {
        ensureSunUpdater()
        return 0
      }
      const useCompute = sunUpdater !== null && typeof encoder.beginComputePass === 'function'
      if (!useCompute && !sunPipeline) {
        ensureSunRender()
        return 0
      }
      const anchor = tell(view, [1, 1], 0, 0), tiles = sunMaps.plan(view.eye, Math.min(useCompute ? MAX_SUN_TILES : SUN_TILES_A_FRAME, most), ready)
      if (!tiles.length) return 0
      if (useCompute) {
        return sunUpdater!.dispatch(encoder, prepareSunTiles(tiles, sunMaps, anchor), sunMaps.all, beamBind0, timing)
      }
      const activeSun = sunPipeline!
      tiles.forEach((tile, i) => {
        const { buffer, bind: tileBind } = sunTiles[i], corner = sunMaps.corner(tile, anchor), tileBlock = new ArrayBuffer(32)
        new Float32Array(tileBlock).set([corner[0], corner[1], 1 << tile.level, 0, tile.slotX * SUN_TILE, tile.slotY * SUN_TILE])
        new Uint32Array(tileBlock)[3] = tile.level
        device.queue.writeBuffer(buffer, 0, tileBlock)
        const first = timing && i === 0, last = timing && i === tiles.length - 1
        const pass = encoder.beginRenderPass({ label: 'sun-map-tile', colorAttachments: [{ view: sunMaps.layers[tile.level], loadOp: 'load', storeOp: 'store' }], ...(first || last ? { timestampWrites: { querySet: timing!.querySet, ...(first ? { beginningOfPassWriteIndex: timing!.begin } : {}), ...(last ? { endOfPassWriteIndex: timing!.end } : {}) } } : {}) })
        pass.setPipeline(activeSun)
        pass.setBindGroup(0, sunBind0)
        pass.setBindGroup(1, tileBind)
        pass.setViewport(tile.slotX * SUN_TILE, tile.slotY * SUN_TILE, SUN_TILE, SUN_TILE, 0, 1)
        pass.setScissorRect(tile.slotX * SUN_TILE, tile.slotY * SUN_TILE, SUN_TILE, SUN_TILE)
        pass.draw(3)
        pass.end()
      })
      return tiles.length
    },
    rebind() {
      beamBind0 = makeBeamBind0()
      visBind0 = makeVisBind0()
      shadeBind0 = makeShadeBind0()
      sunBind0 = makeSunBind0()
      if (reflWorldBind0) reflWorldBind0 = makeReflWorldBind0()
      runoff?.rebind()
      voxelizer?.rebind()
    },
    roadWeather(parked, detailed) {
      const prev = detailedRain
      detailedRain = detailed && !isPhone
      pendingRunoffParked = parked
      if (runoff) runoff.parked = parked
      if (detailedRain && !prev && secondaryWarmStarted) ensureRunoff()
    },
    roadField(knots, walk) {
      if (world.options.surveyedWalls) {
        device.queue.writeBuffer(roadBuffer, 0, knots)
        const tail = marksBuffer.size - SIDEWALK_WORDS * 4
        if (tail >= 32) device.queue.writeBuffer(marksBuffer, tail, walk && walk.length <= SIDEWALK_WORDS ? walk : noWalk)
        // A rolled-back core with only the two survey planes has no detail flag.
        if (knots.length === ROAD_WORDS) device.queue.writeBuffer(roadBuffer, ROAD_WORDS * 4, new Uint32Array(1))
      }
    },
    wallField(planes) {
      if (world.options.surveyedWalls && planes.length <= WALL_WORDS) device.queue.writeBuffer(roadBuffer, WALL_AT * 4, planes)
    },
    marks(bytes, onFinish) {
      const words = marksGrid(bytes, onFinish)
      if (!words) return -1
      const count = words.length > 8 ? words[7] : 0
      marksBuffer.destroy()
      marksBuffer = device.createBuffer({ label: 'marks', size: words.byteLength + SIDEWALK_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(marksBuffer, 0, words)
      releaseBuffer(words.buffer)
      shadeBind0 = makeShadeBind0()
      return count
    },
    letters(data) { lit = data ?? new Float32Array((2 + 2 * LIT_LETTERS) * 4) },
    get lights() { return lightsNow() },
    farCover(corner, size, reach, held, wedge = null, keep = null, edits = []) {
      farMap = [corner[0] * size, corner[1] * size, size, reach]
      farWedge = wedge
      farKeep = keep
      farEdits = edits
      device.queue.writeBuffer(looks, 256 * 16 + 16 * 32 + 16, held.subarray(0, 128))
      if (reach > 0 && secondaryWarmStarted) {
        warmVis(false, true, under)
        if (mirrorsStarted || mirrorsReady) warmVis(true, true, under)
        const hasLocal = localLights.count > 0
        const wantNight = lightsNow() > 0 || screen.up > 0 || hasLocal
        const wantOcc = wantNight && hasLocal && localLights.stats.quality === 'high'
        warmShade(false, false, wantNight, under, wantOcc)
        if (mirrorsStarted || mirrorsReady) warmShade(true, false, wantNight, under, wantOcc, () => { mirrorsReady = true })
      }
    },
    async checkShaders(change, changeTrace) { await buildModules(change, changeTrace, { all: true }) },
    async reshade(change, changeTrace) {
      const began = performance.now()
      const gen = ++reshadeGen
      const wantSunRender = !hasCompute || !SUN_COMPUTE_ON || sunPipeline !== null
      const wantPodium = visPodiumPipeline !== null
      const wantRefl = reflModNow !== null || reflClassifyPipe !== null || splitReflOn
      const wantReflNight = wantRefl && (day < 0.35 || lightsNow() > 0 || screen.up > 0 || reflTraceNightPipe !== null || envProbeNightPipe !== null)
      const nextMods = await buildModules(change, changeTrace, {
        all: false,
        sunRender: wantSunRender,
        beam: BEAM_ON && beamPipeline !== null,
        visPodium: wantPodium,
        halfGbuf: false,
        refl: wantRefl,
      })
      const compiled = performance.now() - began
      const useGtaoDefault = gtaoWanted && gtaoPass !== null
      const useSplitDefault = defaultSplitRefl(true)
      const [[nextMirrors, nextPlain], nextSun, nextBeam, nextVisPodium, nextVisPlain, nextVisMirrors, nextReflCls, nextReflDay, nextReflNight, nextReflDen, nextEnvDay, nextEnvNight, nextSunUpdater] = await Promise.all([
        shading(nextMods.shadeMod, false, useGtaoDefault, useSplitDefault),
        nextMods.sunMod ? sunning(nextMods.sunMod) : Promise.resolve(null),
        makeBeamPipeline(nextMods.beamMod),
        makeVisPodiumPipeline(nextMods.visPodiumMod),
        makeVisPipeline(nextMods.visMod, false, false, false),
        makeVisPipeline(nextMods.visMod, true, false, false),
        makeReflClassifyPipeline(nextMods.reflMod),
        makeReflTracePipeline(nextMods.reflMod, false),
        wantReflNight ? makeReflTracePipeline(nextMods.reflMod, true) : Promise.resolve(null),
        makeReflDenoisePipeline(nextMods.reflMod),
        makeEnvProbePipeline(nextMods.reflMod, false),
        wantReflNight ? makeEnvProbePipeline(nextMods.reflMod, true) : Promise.resolve(null),
        hasCompute && SUN_COMPUTE_ON ? makeSunUpdater() : Promise.resolve(null),
      ])
      if (gen !== reshadeGen) {
        nextSunUpdater?.destroy()
        return { compiled, ms: performance.now() - began }
      }
      shadeModNow = nextMods.shadeMod
      visModNow = nextMods.visMod
      reflModNow = nextMods.reflMod
      beamPipeline = nextBeam
      visPodiumPipeline = nextVisPodium
      sunPipeline = nextSun
      reflClassifyPipe = nextReflCls
      reflTraceDayPipe = nextReflDay
      reflTraceNightPipe = nextReflNight
      reflDenoisePipe = nextReflDen
      envProbeDayPipe = nextEnvDay
      envProbeNightPipe = nextEnvNight
      envProbe?.invalidate()
      reflNeedsReset = true
      if (nextSunUpdater) { sunUpdater?.destroy(); sunUpdater = nextSunUpdater }
      visPipelines.clear()
      visMaking.clear()
      visCoarsePipelines.clear()
      visFlatPipelines.clear()
      visEdgePipelines.clear()
      visSparseMaking.clear()
      if (nextVisPlain) visPipelines.set(visKeyOf(false, false, false), nextVisPlain)
      if (nextVisMirrors) visPipelines.set(visKeyOf(true, false, false), nextVisMirrors)
      if (sparseVisOn) {
        warmSparseVis(false, false, false)
        warmSparseVis(true, false, false)
      }
      shadePipelines.clear()
      shadeMaking.clear()
      coldShadeToken++
      coldShadePending = false
      lastDrawnShade = null
      shadePipelines.set(shadeKeyOf(false, false, false, false, false, format, false, useGtaoDefault), nextPlain)
      if (nextMirrors) shadePipelines.set(shadeKeyOf(true, false, false, false, false, format, false, useGtaoDefault, false, false, false, useSplitDefault), nextMirrors)
      mirrorsStarted = true
      mirrorsReady = true
      beamBind0 = makeBeamBind0()
      visBind0 = makeVisBind0()
      shadeBind0 = makeShadeBind0()
      sunBind0 = makeSunBind0()
      if (reflWorldBind0) reflWorldBind0 = makeReflWorldBind0()
      return { compiled, ms: performance.now() - began }
    },
    draw(encoder, to, rawView, flags, time, timing, only, starts, extra) {
      const view = marchView(rawView)
      // Ensure topBuffer matches any poolBuffer writes that arrived between frames or while paused (#330).
      world.flush()
      const isReadback = (flags & (PICK | COUNT)) !== 0
      const runCompute = hasCompute && typeof encoder.beginComputePass === 'function'
      const wantUnder = !isReadback && (under || (flags & UNDER) !== 0)
      if (extra?.podiumActive && !visPodiumPipeline && runCompute && !isReadback) ensureVisPodium()
      const podiumFast = Boolean(
        extra?.podiumActive && visPodiumPipeline && fineScale === 1
        && !isReadback && !wantUnder && !only && runCompute
        && (flags & (PLAIN | PICK | HEAT | COUNT | UNDER)) === 0,
      )
      // On the pure flat Studio Podium, there are zero voxel crevices/corners, so FLAT (bit 32) skips openness()/GTAO/grime
      // with bit-identical AO=1.0 while letting USE_GTAO=1 dead-code-eliminate openness() from march-shade.
      const marchFlags = podiumFast ? (flags | FLAT) : flags
      const baseSkyExposure = extra?.skyExposure ?? DEFAULT_SKY_EXPOSURE
      const visibleSkyGain = extra?.visibleSkyGain ?? 1.0
      const reflectedSkyGain = extra?.reflectedSkyGain ?? 1.0
      const skyShExposure = extra?.skyShExposure ?? baseSkyExposure
      const aerialExposure = extra?.aerialExposure ?? baseSkyExposure
      if (!isReadback) {
        froxelsOwnFog = Boolean(extra?.froxelFogActive)
        skyGain[0] = visibleSkyGain
        skyGain[1] = reflectedSkyGain
        skyGain[2] = extra?.skyShExposure !== undefined && skyShExposure !== baseSkyExposure && baseSkyExposure > 0 ? skyShExposure / baseSkyExposure : 1.0
        skyGain[3] = extra?.aerialExposure !== undefined && aerialExposure !== baseSkyExposure && baseSkyExposure > 0 ? aerialExposure / baseSkyExposure : 1.0
      }
      const richRain = detailedRain && !fastShadeOn
      const film = runoff && !isReadback && !podiumFast ? runoff.advance(encoder, rawView.eye, time, rain, richRain) : rain
      f[GLOBALS_LIGHT_SUN_F32 + 29] = Math.max(rain, film)
      const anchor = tell(view, to.size, marchFlags, time, starts)
      if (!isReadback) {
        lastDrawAnchor[0] = anchor[0]
        lastDrawAnchor[1] = anchor[1]
        lastDrawAnchor[2] = anchor[2]
      }
      if (!isReadback) tubeLights.upload(anchor[0], anchor[1], anchor[2])
      const targetFormat: GPUTextureFormat = to.format ?? (isReadback ? pickFormat : format)
      const wantsMirrors = !isReadback && !podiumFast && (flags & MIRRORS) !== 0
      const wantsCluster = !isReadback && Boolean(extra?.clusterActive) && localLights.clustered !== null
      const clusterActiveCount = wantsCluster ? Math.max(localLights.clusterCount, localLights.clustered?.stats().lightCount ?? 0) : 0
      const hasLocal = !extra?.skipLocalLights && (localLights.count > 0 || clusterActiveCount > 0)
      const wantNight = !isReadback && (lightsNow() > 0 || screen.up > 0 || hasLocal)
      const wantFar = !wantUnder && !podiumFast && farMap[3] > 0
      const wantFog = !isReadback && !wantUnder && !podiumFast && fog > 0 && !extra?.froxelFogActive
      const wantOcc = !wantUnder && !podiumFast && wantNight && hasLocal && localLights.stats.quality === 'high'
      const wantClusterShade = wantNight && !wantUnder && wantsCluster
      const wantClusterGobo = Boolean(wantClusterShade && !podiumFast && (localLights.clustered?.stats().goboCount ?? 0) > 0)
      const wantCaustics = Boolean(!isReadback && !wantUnder && !podiumFast && waterCausticsEnabled && waterCausticsFeed !== null && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0)
      // Run the march-neon wash only when an active neon blade emitter's reach can touch marched cells (never by day,
      // never under boards.dark, and not at the park, where 555 California is the far model's: far.ts washes it there).
      let wantNeon = false
      if (!isReadback && !wantUnder && wantNight && lightsNow() > 0 && neonLights.length > 0) {
        const farReach = farMap[3]
        const cellReachSq = (farReach + 640) * (farReach + 640)
        for (let i = 0; i < neonLights.length; i++) {
          const nl = neonLights[i]
          if (nl.span <= 0 || nl.range <= 0) continue
          if (farReach <= 0) { wantNeon = true; break }
          const dx = Math.max(0, Math.abs(nl.from[0] - view.eye[0]) - nl.range)
          const dz = Math.max(0, Math.abs(nl.from[2] - view.eye[2]) - nl.range)
          if (dx * dx + dz * dz < cellReachSq) { wantNeon = true; break }
          for (let ei = 0; ei < farEdits.length; ei++) {
            const eb = farEdits[ei]
            if (eb[3] >= nl.from[0] - nl.range && eb[0] <= nl.from[0] + nl.range && eb[5] >= nl.from[2] - nl.range && eb[2] <= nl.from[2] + nl.range) {
              wantNeon = true; break
            }
          }
          if (wantNeon) break
        }
      }

      // At low-lying streets give the active night/road shader priority over
      // speculative underwater shading. Close to water, warm it immediately.
      if (!isReadback && !wantUnder && rawView.eye[1] < 120 && (rawView.eye[1] < 40 || !wantNight || (lastShadeWanted && !shadeMaking.size))) {
        warmVis(false, false, true)
        warmShade(false, false, wantNight, true, false, undefined, targetFormat, false, false, false)
      }

      const allocSize = to.allocSize ?? to.size
      const w = Math.max(1, to.size[0]), h = Math.max(1, to.size[1])

      let runGtao = false
      if (gtaoWanted && !podiumFast && runCompute && gtaoPass && !isReadback && !wantUnder && !only && (flags & SHADOWS) !== 0 && (flags & (FLAT | HEAT | COUNT | PICK)) === 0 && w >= 16 && h >= 16) {
        if (allocSize[0] <= gtaoMax[0] && allocSize[1] <= gtaoMax[1]) runGtao = true
        else ensureGtaoSize(allocSize[0], allocSize[1])
      }
      // Reuse the leaner USE_GTAO=1 pipeline (which dead-code-eliminates openness()) while GTAO warms
      // (reading `gtaoFallbackView` = 1.0 when `runGtao` is false) and when shadows are off or FLAT is set.
      let shadeUseGtao = !isReadback && !wantUnder && (runGtao || (gtaoWanted && hasCompute && !behind && !only && (deferNonCritical || (gtaoPass !== null && ((marchFlags & SHADOWS) === 0 || (marchFlags & FLAT) !== 0)))))

      let runGi = Boolean(
        !podiumFast && runCompute && extGi && voxelizer && halfGbufPipeline
        && extra?.giActive
        && !isReadback && !wantUnder && !only
        && (flags & SHADOWS) !== 0
        && (flags & (FLAT | HEAT | COUNT | PICK | PLAIN)) === 0
        && w >= 16 && h >= 16,
      )
      let runRestir = Boolean(
        !podiumFast && runCompute && extRestir && halfGbufPipeline
        && extra?.restirActive
        && wantNight && wantsCluster && clusterActiveCount > 0
        && !isReadback && !wantUnder && !only
        && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0
        && w >= 16 && h >= 16,
      )
      const wantGi = runGi
      const wantRestir = runRestir

      // Select active vis + shade pipelines with non-blocking async warming so FAR_MODEL / MIRRORS / NIGHT / LOCAL_OCCLUDE / CLUSTER / GI / RESTIR
      // transitions never stall the main thread with synchronous Metal compilation.
      const deferWarmThisFrame = deferNonCritical && !secondaryWarmStarted
      const secondaryInFlight = Boolean(gtaoGrowing || reflLoading)
      let useFar = wantFar
      if (runCompute && wantFar && !visPipelines.has(visKeyOf(false, true, wantUnder)) && !visPipelines.has(visKeyOf(true, true, wantUnder))) {
        if (!deferWarmThisFrame) {
          warmVis(false, true, wantUnder)
          if (wantsMirrors) warmVis(true, true, wantUnder)
        }
        if (visPipelines.has(visKeyOf(false, false, wantUnder))) useFar = false
      }

      let mirrors = false
      let useNight = wantNight
      let useOcc = wantOcc
      let useCluster = wantClusterShade
      let useClusterGobo = wantClusterGobo
      let useGi = runGi
      let useRestir = runRestir
      let useCaustics = wantCaustics
      if (wantNight && splitReflOn && secondaryWarmStarted && !isReadback && !wantUnder) {
        // The night trace alone cannot display a wet road. Start the common
        // classify/denoise passes with it, before speculative GI and ocean work.
        if (rain > 0.01 && wantsMirrors && !reflClassifyPipe) ensureReflPipelines()
        if (!reflTraceNightPipe) ensureReflNightPipelines()
      }
      const reflPipesReady = Boolean(reflClassifyPipe && reflDenoisePipe && (wantNight ? reflTraceNightPipe : reflTraceDayPipe))
      const canSplitRefl = Boolean(
        runCompute && !behind && splitReflOn
        && !(podiumFast && tubeLights.darkBackdrop > 0.5)
        && !isReadback && !wantUnder && !only
        && w >= 16 && h >= 16
        && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0,
      )
      const wantSplitRefl = canSplitRefl && reflPipesReady
      const wantStudioPodium = !isReadback && !wantUnder && Boolean(podiumBoot || extra?.podiumActive || tubeLights.active || knobs.active)
      let useSplitRefl = wantSplitRefl
      if (wantsMirrors && !wantUnder) {
        const visMirrorsReady = !runCompute || visPipelines.has(visKeyOf(true, useFar, wantUnder))
        if (!visMirrorsReady && !deferWarmThisFrame) warmVis(true, useFar, wantUnder)
        const wantMirrorFog = wantFog && shadePipelines.has(shadeKeyOf(true, true, wantNight, wantUnder, wantOcc, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium))
        if (visMirrorsReady && shadePipelines.has(shadeKeyOf(true, wantMirrorFog, wantNight, wantUnder, wantOcc, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium))) {
          mirrors = true
          mirrorsReady = true
        } else if (visMirrorsReady && wantOcc && shadePipelines.has(shadeKeyOf(true, false, wantNight, wantUnder, false, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium))) {
          mirrors = true
          useOcc = false
          if (!deferWarmThisFrame) warmShadeWith(true, false, wantNight, wantUnder, true, undefined, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium)
        } else if (visMirrorsReady && (runGi || runRestir) && shadePipelines.has(shadeKeyOf(true, false, wantNight, wantUnder, wantOcc, targetFormat, false, shadeUseGtao, wantClusterShade, false, false, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium))) {
          // Keep transparent glass alive while the GI/ReSTIR mirrors permutation warms in the background.
          mirrors = true
          useGi = false
          useRestir = false
          runGi = false
          runRestir = false
          if (!deferWarmThisFrame) warmShadeWith(true, false, wantNight, wantUnder, wantOcc, () => { mirrorsReady = true }, targetFormat, false, shadeUseGtao, wantClusterShade, wantGi, wantRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium)
        } else if (visMirrorsReady && wantNight && ((lightsNow() === 0 && screen.up === 0) || day > 0.5) && shadePipelines.has(shadeKeyOf(true, false, false, wantUnder, false, targetFormat, false, shadeUseGtao, false, runGi, false, wantSplitRefl, false, wantCaustics, wantStudioPodium))) {
          // Transient daytime local light or daytime rain onset: keep glass & split reflections alive while night+mirrors warms.
          mirrors = true
          useNight = false
          useOcc = false
          useCluster = false
          useClusterGobo = false
          useRestir = false
          runRestir = false
          if (!deferWarmThisFrame) warmShadeWith(true, false, true, wantUnder, wantOcc, () => { mirrorsReady = true }, targetFormat, false, shadeUseGtao, wantClusterShade, wantGi, wantRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium)
        } else if (!deferWarmThisFrame) {
          mirrorsStarted = true
          // Avoid compiling a throwaway intermediate mirrors variant while warmSecondary() is actively
          // bringing up GTAO / split-reflection pipelines and already warming the steady-state variant.
          const skipIntermediate = secondaryInFlight && !wantNight && !wantFog && ((gtaoWanted && !shadeUseGtao) || (splitReflOn && !wantSplitRefl))
          // Wet night boots can otherwise start two additional, short-lived
          // inline-reflection pipelines (with and without local occlusion).
          const waitingForSplit = canSplitRefl && !reflPipesReady && (reflLoading || (wantNight && reflNightLoading))
          if (!skipIntermediate && !waitingForSplit) {
            warmShadeWith(true, false, wantNight, wantUnder, wantOcc, () => { mirrorsReady = true }, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium)
            if (wantFog) warmShadeWith(true, true, wantNight, wantUnder, wantOcc, () => { mirrorsReady = true }, targetFormat, false, shadeUseGtao, wantClusterShade, runGi, runRestir, wantSplitRefl, wantClusterGobo, wantCaustics, wantStudioPodium)
          }
        }
      }
      if (!mirrors) useSplitRefl = false
      if (!mirrors && useOcc && !shadePipelines.has(shadeKeyOf(false, false, useNight, wantUnder, true, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium))) {
        if (!deferWarmThisFrame) warmShadeWith(false, false, useNight, wantUnder, true, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
        if (shadePipelines.has(shadeKeyOf(false, false, useNight, wantUnder, false, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium))) {
          useOcc = false
        }
      }
      let useFog = false
      if (wantFog) {
        if (shadePipelines.has(shadeKeyOf(mirrors, true, useNight, wantUnder, useOcc, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, wantStudioPodium))) useFog = true
        else if (!deferWarmThisFrame) warmShadeWith(mirrors, true, useNight, wantUnder, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, wantStudioPodium)
      }
      // On the plain fallback path, keep reusing an already-cached simpler pipeline while upgraded
      // GTAO / GI / ReSTIR / cluster / caustics (or transient daytime local-light night) permutations
      // compile asynchronously (zero sync stall in frame()).
      if (!isReadback && !wantUnder && !mirrors) {
        const fullPlainKey = shadeKeyOf(false, useFog, useNight, false, useOcc, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
        if (!shadePipelines.has(fullPlainKey)) {
          const transientDayLight = useNight && ((lightsNow() === 0 && screen.up === 0) || day > 0.5)
          const hasUpgrades = useCluster || useClusterGobo || useGi || useRestir || useCaustics
          const gtaoPlainKey = hasUpgrades ? shadeKeyOf(false, useFog, useNight, false, useOcc, targetFormat, false, shadeUseGtao, false, false, false, false, false, false, wantStudioPodium) : ''
          const basePlainKey = (hasUpgrades || shadeUseGtao) ? shadeKeyOf(false, useFog, useNight, false, useOcc, targetFormat, false, false, false, false, false, false, false, false, wantStudioPodium) : ''
          const dayGtaoKey = transientDayLight ? shadeKeyOf(false, useFog, false, false, false, targetFormat, false, shadeUseGtao, false, false, false, false, false, false, wantStudioPodium) : ''
          const dayBaseKey = transientDayLight ? shadeKeyOf(false, useFog, false, false, false, targetFormat, false, false, false, false, false, false, false, false, wantStudioPodium) : ''
          if (gtaoPlainKey && shadePipelines.has(gtaoPlainKey)) {
            if (!deferWarmThisFrame && !(wantsMirrors && secondaryWarmStarted)) {
              warmShadeWith(false, useFog, useNight, false, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
            }
            useCluster = false; useClusterGobo = false; useGi = false; useRestir = false; useCaustics = false; runGi = false; runRestir = false
          } else if (basePlainKey && shadePipelines.has(basePlainKey)) {
            if (!deferWarmThisFrame && !(wantsMirrors && secondaryWarmStarted)) {
              warmShadeWith(false, useFog, useNight, false, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
            }
            shadeUseGtao = false; runGtao = false; useCluster = false; useClusterGobo = false; useGi = false; useRestir = false; useCaustics = false; runGi = false; runRestir = false
          } else if (dayGtaoKey && shadePipelines.has(dayGtaoKey)) {
            if (!deferWarmThisFrame && !(wantsMirrors && secondaryWarmStarted)) {
              warmShadeWith(false, useFog, true, false, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
            }
            useNight = false; useOcc = false; useCluster = false; useClusterGobo = false; useGi = false; useRestir = false; useCaustics = false; runGi = false; runRestir = false
          } else if (dayBaseKey && shadePipelines.has(dayBaseKey)) {
            if (!deferWarmThisFrame && !(wantsMirrors && secondaryWarmStarted)) {
              warmShadeWith(false, useFog, true, false, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, false, useClusterGobo, useCaustics, wantStudioPodium)
            }
            useNight = false; useOcc = false; shadeUseGtao = false; runGtao = false; useCluster = false; useClusterGobo = false; useGi = false; useRestir = false; useCaustics = false; runGi = false; runRestir = false
          }
        }
      }
      const wantShadeKey = shadeKeyOf(mirrors, useFog, useNight, wantUnder, useOcc, targetFormat, isReadback, shadeUseGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, wantStudioPodium)
      let activeShade = shadePipelines.get(wantShadeKey)
      const curTrackCMask = trackCShadeMask(wantUnder, isReadback)
      const canReuseLast = !isReadback
        && !wantUnder
        && lastDrawnShade !== null
        && lastDrawnShade.format === targetFormat
        && (!runCompute || !lastDrawnShade.mirrors || visPipelines.has(visKeyOf(true, useFar, wantUnder)))
        && (
          !activeShade
          || (coldShadePending && lastDrawnShade.useFastShade === fastShadeOn && lastDrawnShade.useAutotile === autotileOn && lastDrawnShade.trackCMask === curTrackCMask && lastDrawnShade.useStudioPodium === wantStudioPodium)
        )
      if (canReuseLast && (!activeShade || !drawnShadePipelines.has(activeShade))) {
        // Pace cold `march-shade` Metal specialization to one pipeline per GPU drain and compile missing
        // interactive variants asynchronously while reusing the last compatible pipeline so the thread never stalls (#431, #903).
        if (!activeShade && !deferWarmThisFrame) {
          warmShadeWith(mirrors, useFog, useNight, wantUnder, useOcc, undefined, targetFormat, false, shadeUseGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, wantStudioPodium)
        }
        activeShade = lastDrawnShade!.pipeline
        lastShadeWanted = false
        mirrors = lastDrawnShade!.mirrors
        shadeUseGtao = lastDrawnShade!.useGtao
        if (!shadeUseGtao) runGtao = false
        useCluster = lastDrawnShade!.useCluster
        useClusterGobo = lastDrawnShade!.useClusterGobo
        useGi = lastDrawnShade!.useGi
        if (!useGi) runGi = false
        useRestir = lastDrawnShade!.useRestir
        if (!useRestir) runRestir = false
        useSplitRefl = lastDrawnShade!.useSplitRefl
        useCaustics = lastDrawnShade!.useCaustics
      } else {
        if (!activeShade) activeShade = requireShadePipelineWith(mirrors, useFog, useNight, wantUnder, useOcc, targetFormat, isReadback, shadeUseGtao, useCluster, useGi, useRestir, useSplitRefl, useClusterGobo, useCaustics, wantStudioPodium)
        if (!isReadback && !wantUnder) {
          lastShadeKey = wantShadeKey; lastShadeWanted = true
          if (!drawnShadePipelines.has(activeShade)) {
            drawnShadePipelines.add(activeShade)
            coldShadeDraws++
            if (typeof device.queue.onSubmittedWorkDone === 'function') {
              const token = ++coldShadeToken
              coldShadePending = true
              queueMicrotask(() => {
                void device.queue.onSubmittedWorkDone().then(
                  () => { if (coldShadeToken === token) coldShadePending = false },
                  () => { if (coldShadeToken === token) coldShadePending = false },
                )
              })
            }
          }
          lastDrawnShade = { pipeline: activeShade, mirrors, foggy: useFog, night: useNight, isUnder: wantUnder, occ: useOcc, useGtao: shadeUseGtao, useCluster, useClusterGobo, useGi, useRestir, useSplitRefl: mirrors && useSplitRefl, useCaustics, useFastShade: fastShadeOn, useAutotile: autotileOn, trackCMask: curTrackCMask, useStudioPodium: wantStudioPodium, format: targetFormat }
        }
      }

      const aux = isReadback ? lastAux : auxFor(allocSize)
      if (!isReadback) { lastAux = aux; auxCache.setActive(aux) }
      const jx = isReadback ? 0 : (extra?.jitter?.[0] ?? 0)
      const jy = isReadback ? 0 : (extra?.jitter?.[1] ?? 0)
      const aoW = runGtao ? Math.max(1, (w + 1) >> 1) : 1
      const aoH = runGtao ? Math.max(1, (h + 1) >> 1) : 1
      const halfW = Math.max(1, (w + 1) >> 1)
      const halfH = Math.max(1, (h + 1) >> 1)
      const runSplitRefl = Boolean(wantSplitRefl && mirrors && useSplitRefl && !self.ablate?.has('refl'))

      if (extra?.resetHistory) { hasPrevView = false; reflNeedsReset = true }
      if (!isReadback) {
        lastCameraCut = !hasPrevView || Boolean(extra?.resetHistory)
        lastColorView = to.color
        lastDepthView = to.depth
        lastRenderW = w
        lastRenderH = h
        lastAllocW = allocSize[0]
        lastAllocH = allocSize[1]
        lastView = view
        lastAnchor[0] = anchor[0]; lastAnchor[1] = anchor[1]; lastAnchor[2] = anchor[2]
        lastTime = time
      }
      const reflFrame = extra === undefined
        ? 0
        : (extra.reflFrame !== undefined
            ? (extra.reflFrame >>> 0)
            : (extra.gtaoFrame !== undefined && extra.gtaoFrame > 0 ? (extra.gtaoFrame >>> 0) : ((reflAutoFrame++) >>> 0)))
      const reflTemporalValid = extra !== undefined && !reflNeedsReset && hasPrevView && !extra.resetHistory && prevReflW === halfW && prevReflH === halfH ? 1 : 0

      // Upload previous-frame unjittered viewProjection relative to CURRENT anchor + jitter + GTAO + GI/ReSTIR metadata
      // BEFORE Pass 1.5 so both `fs_half_gbuf` and Pass 2 `march-shade` share one exact upload with zero extra copies.
      if (!isReadback && hasPrevView) {
        prevEyeRel[0] = prevEye[0] - anchor[0]
        prevEyeRel[1] = prevEye[1] - anchor[1]
        prevEyeRel[2] = prevEye[2] - anchor[2]
        const vp = viewProjection(prevCam, prevAspect, NEAR, FAR)
        shadeExtraBuf.set(vp, 0)
        shadeExtraBuf[16] = 1
        shadeExtraBuf[17] = w
        shadeExtraBuf[18] = h
        shadeExtraBuf[19] = runSplitRefl ? (reflFrame & 3) : 0
      } else {
        shadeExtraBuf.fill(0)
        shadeExtraBuf[17] = w
        shadeExtraBuf[18] = h
        shadeExtraBuf[19] = runSplitRefl ? (reflFrame & 3) : 0
      }
      shadeExtraBuf[20] = jx
      shadeExtraBuf[21] = jy
      shadeExtraBuf[22] = halfW
      shadeExtraBuf[23] = halfH
      shadeExtraBuf[24] = aoW
      shadeExtraBuf[25] = aoH
      shadeExtraBuf[26] = runGtao ? 1 : 0
      shadeExtraBuf[27] = moon.disc < 0 ? 0 : (moon.fade ?? 1)
      // Atmosphere, volumetric clouds, dynamic shadows, cluster shading & anchor metadata (floats 28..43).
      const physSun = extra?.skySunDir ?? sunMaps.s
      const skyLutBlend = !isReadback && extSkyLut ? Math.max(0, Math.min(1, extra?.skyLutBlend ?? 0)) : 0
      shadeExtraBuf[28] = skyLutBlend
      shadeExtraBuf[29] = !isReadback && extVolClouds && extra?.volCloudsActive ? 1 : 0
      shadeExtraBuf[30] = !isReadback && extDynShadows && extra?.dynShadowActive ? 1 : 0
      shadeExtraBuf[31] = useCluster ? 1 : 0
      shadeExtraBuf[32] = physSun[0]
      shadeExtraBuf[33] = physSun[1]
      shadeExtraBuf[34] = physSun[2]
      shadeExtraBuf[35] = baseSkyExposure
      shadeExtraBuf[36] = extra?.skyOvercast ?? 0
      shadeExtraBuf[37] = extra?.aerialStrength ?? 0
      shadeExtraBuf[38] = extra?.camAltKm ?? Math.max(0.005, rawView.eye[1] * 0.0001)
      shadeExtraBuf[39] = extra?.dayFade ?? day
      shadeExtraBuf[40] = anchor[0]
      shadeExtraBuf[41] = anchor[1]
      shadeExtraBuf[42] = anchor[2]
      shadeExtraBuf[43] = extra?.skipLocalLights ? 1 : 0
      // Moonshot half-res G-Buffer dims, GI gain, and ReSTIR-DI active flag (floats 44..47).
      shadeExtraBuf[44] = halfW
      shadeExtraBuf[45] = halfH
      shadeExtraBuf[46] = useGi ? (extra?.giGain ?? 0.87) : 0
      shadeExtraBuf[47] = useRestir ? 1 : 0
      // World-fixed pattern lattice phases at the march anchor, wrapped in f64 mod 2048 into [-1024, 1024) so
      // noise2/soft (& 2047) stay seamless across 64-cell anchor hops with zero per-pixel anchor splitting (#407).
      const ax = anchor[0], ay = anchor[1], az = anchor[2]
      const wrap = wrap2048
      const wrap1 = (x: number) => ((x % 1) + 1) % 1
      shadeExtraBuf[48] = wrap(ax * 0.23); shadeExtraBuf[49] = wrap(az * 0.23)
      shadeExtraBuf[50] = wrap(az * 0.29); shadeExtraBuf[51] = wrap(ax * 0.29)
      shadeExtraBuf[52] = wrap(ax * 0.11 + time * 0.5); shadeExtraBuf[53] = wrap(az * 0.11 + time * 0.31)
      shadeExtraBuf[54] = wrap(az * 0.13 - time * 0.43); shadeExtraBuf[55] = wrap(ax * 0.13 - time * 0.27)
      shadeExtraBuf[56] = wrap(ax * 0.37 - time * 0.9); shadeExtraBuf[57] = wrap(az * 0.37)
      shadeExtraBuf[58] = wrap(az * 0.41); shadeExtraBuf[59] = wrap(ax * 0.41 + time * 0.8)
      shadeExtraBuf[60] = wrap(ax * 0.05 + time * 1.1); shadeExtraBuf[61] = wrap(az * 0.05 + time * 0.8)
      shadeExtraBuf[62] = wrap(az * 0.21 - time * 0.7); shadeExtraBuf[63] = wrap(ax * 0.21 - time * 1.3)
      shadeExtraBuf[64] = wrap1(ax / 7.5); shadeExtraBuf[65] = wrap1(ay / 14.0); shadeExtraBuf[66] = wrap1(az / 7.5); shadeExtraBuf[67] = 0
      shadeExtraBuf[68] = wrap(ax * 0.065); shadeExtraBuf[69] = wrap(ay * 0.065); shadeExtraBuf[70] = wrap(az * 0.065); shadeExtraBuf[71] = 0
      shadeExtraBuf[72] = wrap(ax * 0.034 + time * 0.21); shadeExtraBuf[73] = wrap(az * 0.034 + time * 0.13)
      shadeExtraBuf[74] = wrap(ax * 0.047 + 7.3 - time * 0.17); shadeExtraBuf[75] = wrap(az * 0.047 + 1.9 - time * 0.24)
      shadeExtraBuf[76] = wrap(ax * 0.09 + time * 0.5); shadeExtraBuf[77] = wrap(az * 0.09 + time * 0.3)
      shadeExtraBuf[78] = wrap(az * 0.11 - time * 0.4); shadeExtraBuf[79] = wrap(ax * 0.11 - time * 0.27)
      shadeExtraBuf[80] = wrap(ax * 0.13 + time * 0.4); shadeExtraBuf[81] = wrap(az * 0.13 + time * 0.23)
      shadeExtraBuf[82] = wrap(ax * 0.19 + 3.1 - time * 0.31); shadeExtraBuf[83] = wrap(az * 0.19 + 8.7 - time * 0.37)
      shadeExtraBuf[84] = wrap(ax * 0.023 + time * 0.05); shadeExtraBuf[85] = wrap(az * 0.023)
      shadeExtraBuf[86] = wrap(ax * 0.045 + time * 0.11); shadeExtraBuf[87] = wrap(az * 0.045 + time * 0.07)
      shadeExtraBuf[88] = wrap(ax * 0.006 + time * 0.05); shadeExtraBuf[89] = wrap(az * 0.006 + time * 0.035)
      shadeExtraBuf[90] = wrap(ax * 0.006); shadeExtraBuf[91] = wrap(az * 0.006)
      shadeExtraBuf[92] = wrap(ax * 0.023); shadeExtraBuf[93] = wrap(az * 0.023)
      shadeExtraBuf[94] = wrap(ax * 0.071); shadeExtraBuf[95] = wrap(az * 0.071)
      shadeExtraBuf[96] = wrap(ax * 0.25); shadeExtraBuf[97] = wrap(az * 0.25)
      shadeExtraBuf[98] = wrap(ax * 0.37); shadeExtraBuf[99] = wrap(az * 0.37)
      shadeExtraU32[100] = isReadback ? 0 : hoverWords[0]
      shadeExtraU32[101] = isReadback ? 0 : hoverWords[1]
      shadeExtraU32[102] = isReadback ? 0 : hoverWords[2]
      shadeExtraU32[103] = isReadback ? 0 : hoverWords[3]
      // Decoupled sky/IBL/aerial exposures (floats 104..107, #1042).
      shadeExtraBuf[SHADE_EXTRA_SKY_EXPOSURES_F32] = baseSkyExposure * visibleSkyGain
      shadeExtraBuf[SHADE_EXTRA_SKY_EXPOSURES_F32 + 1] = baseSkyExposure * reflectedSkyGain
      shadeExtraBuf[SHADE_EXTRA_SKY_EXPOSURES_F32 + 2] = skyShExposure
      shadeExtraBuf[SHADE_EXTRA_SKY_EXPOSURES_F32 + 3] = aerialExposure
      // Style C surface controls (floats 108..111, #1051, #1159): x = reflected-sky whitening, y = Bay water, z = clean foliage.
      shadeExtraBuf[SHADE_EXTRA_SKY_REFLECT_F32] = extra?.reflectedSkyWhiten ?? 0
      shadeExtraBuf[SHADE_EXTRA_SKY_REFLECT_F32 + 1] = extra?.bayWaterStyle ?? 0
      shadeExtraBuf[SHADE_EXTRA_SKY_REFLECT_F32 + 2] = extra?.foliageClean ?? 0
      shadeExtraBuf[SHADE_EXTRA_SKY_REFLECT_F32 + 3] = richRain ? (runoff && film > 0.01 ? 1 : 0) : -1
      // Rolling toroidal ground trails (floats 112..119, #1559).
      if (canGroundTrails && extGroundTrails && !isReadback) {
        const tp = extGroundTrails.shaderParams(anchor)
        shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32] = tp.originRelX
        shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 1] = tp.originRelZ
        shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 2] = tp.wrapUvX
        shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 3] = tp.wrapUvZ
        shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32] = tp.active
        shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 1] = tp.invDim
        shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 2] = tp.trailTime
        shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 3] = tp.snowSparkle
      } else {
        shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32] = 0
        shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 1] = 0
        shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 2] = 0
        shadeExtraBuf[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 3] = 0
        shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32] = 0
        shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 1] = 0
        shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 2] = 0
        shadeExtraBuf[SHADE_EXTRA_TRAIL_PARAMS_F32 + 3] = canGroundTrails && !isReadback ? 1 : 0
      }
      if (extVolClouds) {
        const vc = extVolClouds.compositeParams
        for (let i = 0; i < 12; i++) shadeExtraBuf[SHADE_EXTRA_VOL_CLOUDS_F32 + i] = vc[i]
      } else {
        for (let i = 0; i < 12; i++) shadeExtraBuf[SHADE_EXTRA_VOL_CLOUDS_F32 + i] = 0
      }
      if (extWindField && extWindField.enabled && !isReadback) {
        const wh = extWindField.windHeader
        const ws = extWindField.windState
        shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32] = wh[0]
        shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 1] = wh[1]
        shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 2] = wh[2]
        shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 3] = wh[3]
        shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32] = ws[0]
        shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 1] = ws[1]
        shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 2] = ws[2]
        shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 3] = ws[3]
      } else {
        shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32] = 0.84
        shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 1] = 0.54
        shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 2] = 0
        shadeExtraBuf[SHADE_EXTRA_WIND_INFO_F32 + 3] = 0
        shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32] = time
        shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 1] = time
        shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 2] = 0
        shadeExtraBuf[SHADE_EXTRA_WIND_STATE_F32 + 3] = 0
      }
      if (extVolClouds && extVolClouds.cloudShadowActive && !isReadback) {
        const cs = extVolClouds.cloudShadowParams
        // Wrap anchor XZ in f64 onto the same 256-cell cloud shadow lattice so camera hops never shift cloud shadows.
        const invPatch = cs[4]
        const axCloud = (((anchor[0] * invPatch) % 256) + 256) % 256
        const azCloud = (((anchor[2] * invPatch) % 256) + 256) % 256
        const driftX = (cs[0] + axCloud) % 256
        const driftZ = (cs[1] + azCloud) % 256
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32] = driftX
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 1] = driftZ
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 2] = cs[2]
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 3] = cs[3]
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32] = invPatch
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 1] = cs[5]
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 2] = cs[6]
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 3] = cs[7] - anchor[1]
      } else {
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32] = 0
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 1] = 0
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 2] = 0
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW0_F32 + 3] = 0
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32] = 0
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 1] = 0
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 2] = 0
        shadeExtraBuf[SHADE_EXTRA_CLOUD_SHADOW1_F32 + 3] = 0
      }
      device.queue.writeBuffer(shadeExtra, 0, shadeExtraRaw)
      if (useCaustics && waterCausticsFeed) {
        causticsSunColor[0] = f[GLOBALS_LIGHT_SUN_F32]
        causticsSunColor[1] = f[GLOBALS_LIGHT_SUN_F32 + 1]
        causticsSunColor[2] = f[GLOBALS_LIGHT_SUN_F32 + 2]
        waterCausticsFeed.update({
          ...waterCausticsOpts,
          anchor,
          seaLevelCells: waterCausticsOpts.seaLevelCells ?? 0,
          time,
          sunDir: physSun,
          sunColor: causticsSunColor,
          overcast: waterCausticsOpts.overcast ?? Math.max(rain, cloud),
          pool: extra?.waterCausticsPool !== undefined ? extra.waterCausticsPool : (waterCausticsOpts.pool ?? null),
          enabled: true,
        })
      }

      lastGiRan = false
      lastRestirRan = false
      lastReflRan = false

      if (runCompute) {
        paceRan(PACE_GPU_VIS_TRACE)
        ensureVisTextures(allocSize[0], allocSize[1])
        const ox = only ? only[0] : 0
        const oy = only ? only[1] : 0
        const ow = only ? only[2] : w
        const oh = only ? only[3] : h
        const beamW = Math.max(1, Math.ceil(w / 4))
        const beamH = Math.max(1, Math.ceil(h / 4))
        const asDrawn = self.countAsDrawn && (flags & (PLAIN | PICK | HEAT | COUNT | UNDER)) === COUNT
        const useBeam = !podiumFast
          && BEAM_ON
          && ((flags & (PLAIN | PICK | HEAT | COUNT | UNDER)) === 0 || asDrawn)
          && !under
          && w >= 16 && h >= 16
          && beamPipeline !== null
        const bx0 = Math.max(0, Math.floor(ox / 4) - 1)
        const by0 = Math.max(0, Math.floor(oy / 4) - 1)
        const bx1 = Math.min(beamW, Math.ceil((ox + ow) / 4) + 1)
        const by1 = Math.min(beamH, Math.ceil((oy + oh) / 4) + 1)

        traceParamsU32[0] = ox; traceParamsU32[1] = oy; traceParamsU32[2] = ow; traceParamsU32[3] = oh
        traceParamsU32[4] = bx0; traceParamsU32[5] = by0; traceParamsU32[6] = bx1; traceParamsU32[7] = by1
        traceParamsU32[8] = beamW; traceParamsU32[9] = beamH; traceParamsU32[10] = useBeam ? 1 : 0; traceParamsU32[11] = 0
        // When darkBackdrop is full darkroom void on podium, let cs_vis_podium emit sky misses past the voidFade
        // cutoff radius so march-shade takes its fast pure-sky early exit instead of running 14-tube PBR on black pixels.
        let podiumVoidCutoff = 0
        if (podiumFast && tubeLights.darkBackdrop > 0.99) {
          const rOut = Math.max(tubeLights.fadeRadius, 80)
          const vfStart = knobs.values.voidFadeStart >= 0 ? knobs.values.voidFadeStart : 0.18
          const vfEnd = knobs.values.voidFadeEnd >= 0 ? knobs.values.voidFadeEnd : 0.72
          const stageOff = Math.hypot(tubeLights.stageCenter[0], tubeLights.stageCenter[2])
          podiumVoidCutoff = rOut * Math.max(vfEnd, vfStart + 0.01) + stageOff + 16
        }
        traceParamsF32[12] = jx; traceParamsF32[13] = jy; traceParamsF32[14] = podiumVoidCutoff; traceParamsF32[15] = 0
        device.queue.writeBuffer(traceParams, 0, traceParamsRaw)

        const frozen = self.ablate
        const activeVisBind0 = resolveVisBind0()
        if (podiumFast && visPodiumPipeline && visBind1) {
          // Analytic Studio Podium fast-path (#584): exact flat-floor intersection at y = 256.0, skipping cs_beam and 3D octree cs_vis.
          const podiumPass = encoder.beginComputePass({
            label: 'march-vis-podium',
            ...(timing?.beginningOfPassWriteIndex !== undefined ? { timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex } } : {}),
          })
          podiumPass.setPipeline(visPodiumPipeline)
          podiumPass.setBindGroup(0, activeVisBind0)
          podiumPass.setBindGroup(1, visBind1)
          podiumPass.dispatchWorkgroups(Math.ceil(ow / 8), Math.ceil(oh / 8), 1)
          podiumPass.end()
        } else {
        // Pass 0: 1/4-res conservative cone beam pre-pass.
        if (useBeam && beamPipeline && beamBind1 && !frozen?.has('beam')) {
          const beamPass = encoder.beginComputePass({
            label: 'march-beam',
            ...(timing?.beginningOfPassWriteIndex !== undefined ? { timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex } } : {}),
          })
          beamPass.setPipeline(beamPipeline)
          beamPass.setBindGroup(0, beamBind0)
          beamPass.setBindGroup(1, beamBind1)
          beamPass.dispatchWorkgroups(Math.ceil((bx1 - bx0) / 8), Math.ceil((by1 - by0) / 8), 1)
          beamPass.end()
        }

        // Pass 1: Primary geometry + glass visibility pass (vis0/vis1), 3-stage compacted sparse 2x2 + indirect edge trace when warm.
        const visMirrors = (mirrors || (asDrawn && (flags & MIRRORS) !== 0 && (visPipelines.has(visKeyOf(true, useFar, false, false)) || visPipelines.has(visKeyOf(true, useFar, false, true))))) && !wantUnder
        const wantFoliageWarp = Boolean(foliageWarpEnabled && !fastShadeOn && !wantUnder && !podiumFast && extWindField && extWindField.enabled)
        let useFoliageWarp = wantFoliageWarp
        let activeVisKey = visKeyOf(visMirrors, useFar, wantUnder, useFoliageWarp)
        if (!visPipelines.has(activeVisKey) && useFoliageWarp) {
          if (!deferWarmThisFrame) warmVis(visMirrors, useFar, wantUnder, true)
          const noWarpKey = visKeyOf(visMirrors, useFar, wantUnder, false)
          if (visPipelines.has(noWarpKey)) {
            useFoliageWarp = false
            activeVisKey = noWarpKey
          }
        }
        if (!visPipelines.has(activeVisKey) && useFar && !visMirrors) {
          if (visPipelines.has(visKeyOf(false, false, wantUnder, useFoliageWarp))) {
            if (!deferWarmThisFrame) warmVis(false, true, wantUnder, useFoliageWarp)
            activeVisKey = visKeyOf(false, false, wantUnder, useFoliageWarp)
          } else if (useFoliageWarp && visPipelines.has(visKeyOf(false, false, wantUnder, false))) {
            if (!deferWarmThisFrame) warmVis(false, true, wantUnder, true)
            useFoliageWarp = false
            activeVisKey = visKeyOf(false, false, wantUnder, false)
          }
        }
        if (sparseVisOn && !wantUnder && !deferWarmThisFrame) warmSparseVis(visMirrors, useFar, wantUnder, useFoliageWarp)
        const coarsePipe = sparseVisOn && !only && w >= 32 && h >= 32 && ((flags & (PLAIN | PICK | HEAT | COUNT | UNDER)) === 0 || asDrawn) && !wantUnder
          ? visCoarsePipelines.get(activeVisKey) : undefined
        const flatPipe = coarsePipe ? visFlatPipelines.get(activeVisKey) : undefined
        const edgePipe = flatPipe ? visEdgePipelines.get(activeVisKey) : undefined
        if (coarsePipe && flatPipe && edgePipe) {
          ensureCoarseVisTextures(visAllocW, visAllocH)
          const cw = Math.max(1, (ow + 1) >> 1)
          const ch = Math.max(1, (oh + 1) >> 1)
          // (Frozen for a costing, a stage keeps what it last wrote: the edge list too, so the edge trace does the same work.)
          const noVis = frozen?.has('vis') ?? false, noFlat = noVis || (frozen?.has('visFlat') ?? false)
          if (!noFlat) encoder.copyBufferToBuffer(edgeArgsResetBuf!, 0, edgeArgsBuf!, 0, 16)

          const coarsePass = encoder.beginComputePass({
            label: 'march-vis-coarse',
            ...(!useBeam && timing?.beginningOfPassWriteIndex !== undefined ? { timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex } } : {}),
          })
          if (!noVis && !frozen?.has('visCoarse')) {
            coarsePass.setPipeline(coarsePipe)
            coarsePass.setBindGroup(0, activeVisBind0)
            coarsePass.setBindGroup(1, visCoarseBind1!)
            coarsePass.dispatchWorkgroups(Math.ceil(cw / 8), Math.ceil(ch / 8), 1)
          }
          coarsePass.end()

          if (!noFlat) {
            const flatPass = encoder.beginComputePass({ label: 'march-vis-flat' })
            flatPass.setPipeline(flatPipe)
            flatPass.setBindGroup(0, activeVisBind0)
            flatPass.setBindGroup(1, visFlatBind1!)
            flatPass.dispatchWorkgroups(Math.ceil(ow / 8), Math.ceil(oh / 8), 1)
            flatPass.end()
          }

          if (!noVis && !frozen?.has('visEdges')) {
            const edgePass = encoder.beginComputePass({ label: 'march-vis-edges' })
            edgePass.setPipeline(edgePipe)
            edgePass.setBindGroup(0, activeVisBind0)
            edgePass.setBindGroup(1, visEdgeBind1!)
            edgePass.dispatchWorkgroupsIndirect(edgeArgsBuf!, 0)
            edgePass.end()
          }
        } else {
          const activeVis = visPipelines.get(activeVisKey) ?? requireVisPipeline(visMirrors, useFar, wantUnder, useFoliageWarp)
          if (visBind1) {
            const visPass = encoder.beginComputePass({
              label: 'march-vis',
              ...(!useBeam && timing?.beginningOfPassWriteIndex !== undefined ? { timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex } } : {}),
            })
            if (!frozen?.has('vis')) {
              visPass.setPipeline(activeVis)
              visPass.setBindGroup(0, activeVisBind0)
              visPass.setBindGroup(1, visBind1)
              visPass.dispatchWorkgroups(Math.ceil(ow / 8), Math.ceil(oh / 8), 1)
            }
            visPass.end()
          }
        }
        }

        // Passes 1.5a..1.6 + Pass 2 + Pass 2b/2c: Declarative Render Graph (#1495) with lifetime-aliased
        // half-res `rgba16float` transient VRAM pool (gtao-raw, half-geom, gi-raw/atrous1, restir-scratch-a/b,
        // refl-raw) and automatic merging of adjacent color-only overlays (march-neon + march-sdf-clay).
        if ((runGi || runRestir) && halfGbufPipeline) ensureHalfGbufTextures(visAllocW, visAllocH)
        const runHalfGbuf = Boolean((runGi || runRestir) && halfGbufPipeline && halfGbufBind1)
        const runGiPass = Boolean(runHalfGbuf && runGi && extGi && voxelizer)
        const runRestirPass = Boolean(runHalfGbuf && runRestir && extRestir && localLights.clustered)
        const reflTracePipe = runSplitRefl && reflClassifyPipe && reflDenoisePipe
          ? (useNight ? reflTraceNightPipe : reflTraceDayPipe)
          : null
        const runReflPass = Boolean(runSplitRefl && reflClassifyPipe && reflDenoisePipe && reflTracePipe)
        const runGtaoLive = Boolean(runGtao && gtaoPass && vis0View && vis1View && !frozen?.has('gtao'))
        const giAtrousCount = Math.max(0, Math.min(3, lightBudget().giAtrous, 3))
        const halfPoolW = Math.max(1, (visAllocW + 1) >> 1)
        const halfPoolH = Math.max(1, (visAllocH + 1) >> 1)

        marchGraph.beginFrame()
        // If GI is disabled this frame, drop any retained pooled GI view so trim() can never destroy a bound texture.
        let needShadeBindRebuild = false
        if (!runGiPass && boundGiView !== zeroHalfView) {
          boundGiView = zeroHalfView
          needShadeBindRebuild = true
        }
        // Periodically reclaim idle transient textures left behind by prior canvas/viewport resizes.
        if (marchGraph.trim(120) > 0) {
          halfGeomView = null
          reflRawView = null
          boundGiView = zeroHalfView
          needShadeBindRebuild = true
        }
        if (needShadeBindRebuild) rebuildShadeBind1()
        const sceneColorH = marchGraph.importTexture('march-scene-color', null, to.color)
        const sceneDepthH = marchGraph.importTexture('march-scene-depth', null, to.depth)

        let gtaoRawH: RgTextureHandle | null = null
        if (runGtaoLive) {
          gtaoRawH = marchGraph.createTransient({
            label: 'gtao-raw-ao',
            size: [halfPoolW, halfPoolH],
            format: 'rgba16float',
            usage: RG_TRANSIENT_RGBA16F_USAGE,
          })
          const gtaoH = gtaoRawH
          marchGraph.addPass({
            name: 'march-gtao',
            kind: 'custom',
            writes: [gtaoH],
            sideEffect: true,
            execute({ encoder: enc, resolveView }) {
              gtaoPass!.dispatch(enc, {
                vis0: vis0View,
                vis1: vis1View,
                normalSpace: 'world',
                normalEncoding: 'snorm',
                renderSize: [w, h],
                allocSize,
                projParams: {
                  tanHalfFovY: view.tanHalf,
                  aspect: w / h,
                  near: NEAR,
                  far: FAR,
                  right: view.right,
                  up: view.up,
                  forward: view.forward,
                },
                radius: 12.0,
                power: 1.35,
                falloffRange: 0.55,
                maxScreenRadius: 96,
                slices: 2,
                steps: taaMetaOn ? 2 : 3,
                frameIndex: extra?.gtaoFrame ?? 0,
                halfRes: true,
                timestampWrites: extra?.gtaoTiming,
                prevViewProj: hasPrevView ? shadeExtraBuf.subarray(0, 16) : null,
                eyeLocal: [view.eye[0] - anchor[0], view.eye[1] - anchor[1], view.eye[2] - anchor[2]],
                eyeDelta: hasPrevView ? [view.eye[0] - prevEye[0], view.eye[1] - prevEye[1], view.eye[2] - prevEye[2]] : [0, 0, 0],
                prevForward: prevFwd,
                reset: !hasPrevView || Boolean(extra?.resetHistory),
                jitter: [jx, jy],
                surfTagInNormalAlpha: true,
                rawView: resolveView(gtaoH),
              })
              lastGtaoRan = true
            },
          })
        } else if (runGtao && gtaoPass && frozen?.has('gtao')) {
          lastGtaoRan = true
        } else {
          lastGtaoRan = false
        }

        let halfGeomH: RgTextureHandle | null = null
        let giAtrousOutH: RgTextureHandle | null = null
        if (runHalfGbuf) {
          ensureHalfGbufTextures(visAllocW, visAllocH)
          halfGeomH = marchGraph.createTransient({
            label: 'march-half-geom',
            size: [halfAllocW, halfAllocH],
            format: VIS_NORMAL_FORMAT,
            usage: RG_TRANSIENT_RGBA16F_USAGE,
          })
          const geomH = halfGeomH
          marchGraph.addPass({
            name: 'march-half-gbuf',
            kind: 'custom',
            writes: [geomH],
            sideEffect: true,
            execute({ encoder: enc, resolveView }) {
              const gView = resolveView(geomH)
              if (halfGeomView !== gView) {
                halfGeomView = gView
                rebuildShadeBind1()
              }
              const hgPass = enc.beginRenderPass({
                label: 'march-half-gbuf',
                colorAttachments: [
                  { view: gView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
                  { view: halfVelView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
                  { view: halfMatView, loadOp: 'clear', storeOp: 'store', clearValue: [0.9, 0, 0, 0] },
                  { view: halfAlbedoView, loadOp: 'clear', storeOp: 'store', clearValue: [1, 1, 1, 0] },
                ],
                depthStencilAttachment: { view: halfDepthView, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
              })
              hgPass.setViewport?.(0, 0, halfW, halfH, 0, 1)
              hgPass.setScissorRect?.(0, 0, halfW, halfH)
              hgPass.setPipeline(halfGbufPipeline!)
              hgPass.setBindGroup(0, halfGbufBind0)
              hgPass.setBindGroup(1, halfGbufBind1!)
              hgPass.draw(3)
              hgPass.end()
            },
          })

          if (runGiPass) {
            const giRawH = marchGraph.createTransient({
              label: 'gi-raw',
              size: [halfAllocW, halfAllocH],
              format: 'rgba16float',
              usage: RG_TRANSIENT_RGBA16F_USAGE,
            })
            if (giAtrousCount === 2) {
              giAtrousOutH = marchGraph.createTransient({
                label: 'gi-atrous-1',
                size: [halfAllocW, halfAllocH],
                format: 'rgba16float',
                usage: RG_TRANSIENT_RGBA16F_USAGE,
              })
            }
            const atrous1H = giAtrousOutH ?? giRawH
            marchGraph.addPass({
              name: 'march-gi',
              kind: 'custom',
              reads: [geomH],
              writes: giAtrousOutH ? [giRawH, giAtrousOutH] : [giRawH],
              sideEffect: true,
              execute({ encoder: enc, resolveTexture, resolveView }) {
                const lb = GLOBALS_LIGHT_SUN_F32
                const hDay = day
                const golden = low * hDay * (1 - Math.max(rain, cloud))
                const sunScale = 7.2 + 4.8 * hDay
                giSunIrrBuf[0] = f[lb] * sunScale
                giSunIrrBuf[1] = f[lb + 1] * sunScale
                giSunIrrBuf[2] = f[lb + 2] * sunScale
                const skyZenDay = 1.08 + 0.92 * hDay
                giSkyZenithBuf[0] = f[lb + 4] * (1 + 0.08 * golden) * skyZenDay
                giSkyZenithBuf[1] = f[lb + 5] * (1 + 0.03 * golden) * skyZenDay
                giSkyZenithBuf[2] = f[lb + 6] * (1 - 0.04 * golden) * skyZenDay
                const skyHorDay = 1.04 + 1.56 * hDay
                const horWarm = 0.28 * golden
                const baseHorR = (f[lb + 4] * 0.62 + f[lb + 12] * 0.38 * 1.16) * hDay + f[lb + 4] * (1 - hDay)
                const baseHorG = (f[lb + 5] * 0.62 + f[lb + 13] * 0.38 * 1.01) * hDay + f[lb + 5] * (1 - hDay)
                const baseHorB = (f[lb + 6] * 0.62 + f[lb + 14] * 0.38 * 0.84) * hDay + f[lb + 6] * (1 - hDay)
                giSkyHorizonBuf[0] = (baseHorR * (1 - horWarm) + f[lb + 16] * horWarm * 0.65) * skyHorDay
                giSkyHorizonBuf[1] = (baseHorG * (1 - horWarm) + f[lb + 17] * horWarm * 0.65) * skyHorDay
                giSkyHorizonBuf[2] = (baseHorB * (1 - horWarm) + f[lb + 18] * horWarm * 0.65) * skyHorDay
                const gndDay = 0.28 + 0.24 * hDay
                giSkyGroundBuf[0] = gndDay * (1.14 + 0.24 * golden) * f[lb + 7]
                giSkyGroundBuf[1] = gndDay * (1.00 + 0.10 * golden) * f[lb + 7]
                giSkyGroundBuf[2] = gndDay * (0.84 - 0.08 * golden) * f[lb + 7]
                giSkyObj.sunGlow = (0.15 + 0.32 * low) * hDay * (1 - Math.max(rain, cloud))

                const giForceFull = Boolean(extra?.giForceFull || extra?.giReset)
                const giStride = giForceFull ? 1 : (extra?.giAmortizeStride ?? 8)
                const activeSkyline = extra?.giSkylineRadiance !== undefined ? extra.giSkylineRadiance : skylineFeed
                const sources = voxelizer!.voxelize(enc, {
                  cameraPosCells: view.eye,
                  anchor,
                  dark: lightsNow(),
                  day,
                  flames: extra?.giFlames,
                  emitters: extra?.giEmitters,
                  skylineRadiance: activeSkyline ?? undefined,
                  amortizeStride: giStride,
                  forceFull: giForceFull,
                  beginTimestamp: extra?.giTiming?.cascadeBegin,
                })
                extGi!.inject(
                  enc,
                  {
                    cameraPosCells: view.eye,
                    cascadeSources: sources,
                    sunDir: sunMaps.s,
                    sunIrradiance: giSunIrrBuf,
                    sky: giSkyObj,
                    bounceFeedback: 0.85,
                    amortizeStride: giStride,
                    gatherRays: giForceFull ? 8 : 6,
                    reset: Boolean(extra?.giReset),
                  },
                  extra?.giTiming?.cascadeEnd ? { all: extra.giTiming.cascadeEnd } : undefined,
                )
                const giOut = extGi!.traceAndDenoise(
                  enc,
                  {
                    depth: halfDepthView,
                    normal: resolveView(geomH),
                    velocity: halfVelView,
                    renderSize: [halfW, halfH],
                    allocSize: [halfAllocW, halfAllocH],
                    camera: {
                      eye: view.eye,
                      forward: view.forward,
                      right: view.right,
                      up: view.up,
                      tanHalf: view.tanHalf,
                      aspect: w / h,
                      near: NEAR,
                      far: FAR,
                    },
                    sunDir: sunMaps.s,
                    sky: giSkyObj,
                    spp: 1,
                    atrousPasses: 3,
                    surfTag: halfMatView,
                    reset: Boolean(extra?.giReset || extra?.giSvgfReset),
                    scratchRaw: { texture: resolveTexture(giRawH), view: resolveView(giRawH) },
                    scratchAtrous: { texture: resolveTexture(atrous1H), view: resolveView(atrous1H) },
                  },
                  extra?.giTiming && (extra.giTiming.trace || extra.giTiming.svgfBegin || extra.giTiming.svgfEnd)
                    ? {
                        trace: extra.giTiming.trace,
                        temporal: extra.giTiming.svgfBegin,
                        atrous: extra.giTiming.svgfEnd,
                      }
                    : undefined,
                )
                if (giOut !== boundGiView) {
                  boundGiView = giOut
                  rebuildShadeBind1()
                }
                paceRan(PACE_GPU_GI)
                lastGiRan = true
              },
            })
          }

          if (runRestirPass) {
            const restirAH = marchGraph.createTransient({
              label: 'restir-scratch-a',
              size: [halfAllocW, halfAllocH],
              format: 'rgba16float',
              usage: RG_TRANSIENT_RGBA16F_USAGE,
            })
            const restirBH = marchGraph.createTransient({
              label: 'restir-scratch-b',
              size: [halfAllocW, halfAllocH],
              format: 'rgba16float',
              usage: RG_TRANSIENT_RGBA16F_USAGE,
            })
            marchGraph.addPass({
              name: 'march-restir',
              kind: 'custom',
              reads: [geomH],
              writes: [restirAH, restirBH],
              sideEffect: true,
              execute({ encoder: enc, resolveView }) {
                const c = localLights.clustered!
                restirJitterBuf[0] = jx * 0.5 - 0.25
                restirJitterBuf[1] = jy * 0.5 - 0.25
                const restirOut = extRestir!.dispatch(
                  enc,
                  {
                    depth: halfDepthView,
                    normal: resolveView(geomH),
                    albedo: halfAlbedoView,
                    material: halfMatView,
                    velocity: halfVelView,
                    lightsBuffer: c.lightsBuffer,
                    lightCount: clusterActiveCount,
                    cluster: {
                      gridBuffer: c.clusterGridBuffer,
                      indexBuffer: c.lightIndexBuffer,
                      indexPoolCapacity: c.indexPoolCapacity,
                    },
                    occlusionBindGroup: beamBind0,
                    camera: {
                      eye: view.eye,
                      forward: view.forward,
                      right: view.right,
                      up: view.up,
                      tanHalf: view.tanHalf,
                      aspect: w / h,
                      near: NEAR,
                      far: FAR,
                      jitter: restirJitterBuf,
                    },
                    renderSize: [halfW, halfH],
                    anchor,
                    wetness: rain,
                    shadowBias: 3.0,
                    initialCandidates: 12,
                    maxTemporalM: 20,
                    spatialNeighbors: 3,
                    spatialRadius: 10,
                    reset: Boolean(extra?.restirReset),
                    frameIndex: extra?.restirFrame,
                    dt: extra?.restirDt,
                    scratchA: resolveView(restirAH),
                    scratchB: resolveView(restirBH),
                  },
                )
                const packed = ensureRestirPacked(halfW, halfH)
                enc.copyTextureToTexture({ texture: extRestir!.outputTexture }, { texture: packed, origin: [0, 0, 0] }, [halfW, halfH, 1])
                enc.copyTextureToTexture({ texture: extRestir!.specOutputTexture }, { texture: packed, origin: [0, 0, 1] }, [halfW, halfH, 1])
                if (restirPackedView && restirPackedView !== boundRestirView) {
                  boundRestirView = restirPackedView
                  rebuildShadeBind1()
                }
                paceRan(PACE_GPU_RESTIR)
                lastRestirRan = true
              },
            })
          }
        }

        if (runReflPass) {
          const reflRawH = marchGraph.createTransient({
            label: 'march-refl-raw',
            size: [halfPoolW, halfPoolH],
            format: 'rgba16float',
            usage: RG_TRANSIENT_RGBA16F_USAGE,
          })
          marchGraph.addPass({
            name: 'march-refl',
            kind: 'custom',
            writes: [reflRawH],
            sideEffect: true,
            execute({ encoder: enc, resolveView }) {
              ensureReflTextures(visAllocW, visAllocH, resolveView(reflRawH))
              reflParamsU32[0] = w; reflParamsU32[1] = h; reflParamsU32[2] = halfW; reflParamsU32[3] = halfH
              reflParamsU32[4] = reflFrame; reflParamsU32[5] = reflTemporalValid; reflParamsU32[6] = (flags & SHADOWS) !== 0 ? 1 : 0; reflParamsU32[7] = 0
              reflParamsF32[8] = prevReflW; reflParamsF32[9] = prevReflH; reflParamsF32[10] = prevFullW; reflParamsF32[11] = prevFullH
              device.queue.writeBuffer(reflParamsBuf!, 0, reflParamsRaw)
              enc.copyBufferToBuffer(reflArgsResetBuf!, 0, reflArgsBuf!, 0, 16)

              const clsPass = enc.beginComputePass({ label: 'march-refl-classify' })
              clsPass.setPipeline(reflClassifyPipe!)
              clsPass.setBindGroup(0, reflWorldBind0!)
              clsPass.setBindGroup(1, reflClassifyBind1!)
              clsPass.dispatchWorkgroups(Math.ceil(halfW / 8), Math.ceil(halfH / 8), 1)
              clsPass.end()

              const trPass = enc.beginComputePass({ label: 'march-refl-trace' })
              trPass.setPipeline(reflTracePipe!)
              trPass.setBindGroup(0, reflWorldBind0!)
              trPass.setBindGroup(1, reflTraceBind1!)
              trPass.setBindGroup(2, reflSkyBind2!)
              trPass.dispatchWorkgroupsIndirect(reflArgsBuf!, 0)
              trPass.end()

              const readIdx = reflPing
              const writeIdx = readIdx === 0 ? 1 : 0
              const denPass = enc.beginComputePass({ label: 'march-refl-denoise' })
              denPass.setPipeline(reflDenoisePipe!)
              denPass.setBindGroup(0, reflWorldBind0!)
              denPass.setBindGroup(1, reflDenoiseBind1![readIdx])
              denPass.dispatchWorkgroups(Math.ceil(halfW / 8), Math.ceil(halfH / 8), 1)
              denPass.end()

              reflPing = writeIdx
              prevReflW = halfW
              prevReflH = halfH
              prevFullW = w
              prevFullH = h
              lastReflTiles = halfW * halfH
              reflNeedsReset = false
              lastReflRan = true
              reflDispatches++
            },
          })
        }

        // Keep halfGeom (and giAtrous1 when 2-pass) live through march-shade so nothing aliases over them.
        const shadeReads: RgTextureHandle[] = []
        if (halfGeomH !== null) shadeReads.push(halfGeomH)
        if (giAtrousOutH !== null) shadeReads.push(giAtrousOutH)
        marchGraph.addPass({
          name: 'march-shade',
          kind: 'custom',
          reads: shadeReads,
          writes: [sceneColorH, sceneDepthH],
          sideEffect: true,
          execute({ encoder: enc }) {
            glassReady = !wantsMirrors || mirrors
            if (!isReadback) {
              if (mirrors) panesWritten.add(aux.panes)
              else if (panesWritten.has(aux.panes)) {
                enc.beginRenderPass({ label: 'march-panes-clear', colorAttachments: [{ view: aux.panesView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] }).end()
                panesWritten.delete(aux.panes)
              }
            }
            const colorAttachments: GPURenderPassColorAttachment[] = isReadback
              ? [{ view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }]
              : [
                  { view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
                  { view: aux.velocityView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
                  { view: aux.visNormalView, loadOp: 'clear', storeOp: 'store', clearValue: [1, 1, 1, 0] },
                  ...(mirrors ? [{ view: aux.panesView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] } as const] : []),
                ]
            if (!isReadback) paceRan(PACE_GPU_SHADE)
            const passTiming: GPURenderPassTimestampWrites | undefined = timing
              ? timing.endOfPassWriteIndex !== undefined
                ? { querySet: timing.querySet, endOfPassWriteIndex: timing.endOfPassWriteIndex }
                : undefined
              : undefined
            const pass = enc.beginRenderPass({
              label: 'march-shade',
              colorAttachments,
              depthStencilAttachment: { view: to.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
              ...(passTiming ? { timestampWrites: passTiming } : {}),
            })
            pass.setViewport?.(0, 0, w, h, 0, 1)
            if (only) pass.setScissorRect?.(only[0], only[1], only[2], only[3])
            else pass.setScissorRect?.(0, 0, w, h)
            pass.setPipeline(activeShade)
            pass.setBindGroup(0, shadeBind0)
            const activeShadeBind1 = runSplitRefl && shadeBind1Refl ? shadeBind1Refl[reflPing] : shadeBind1
            if (activeShadeBind1) pass.setBindGroup(1, activeShadeBind1)
            pass.setBindGroup(2, resolveShadeBind2())
            pass.setBindGroup(3, resolveShadeBind3())
            if (!self.ablate?.has('shade')) pass.draw(3)
            pass.end()
          },
        })

        // Pass 2a: Deferred world decals projected over vis0/vis1 (blast scorches, laser scars, graffiti, posters).
        const activeDecals = extDecals ?? ownedDecals
        if (!isReadback && !only && vis0View && vis1View && activeDecals && activeDecals.count > 0 && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0) {
          if (extra?.dt && extra.dt > 0) activeDecals.step(extra.dt, rain)
          if (activeDecals.count > 0) {
            marchGraph.addPass({
              name: 'march-decals',
              kind: 'custom',
              reads: [sceneColorH],
              writes: [sceneColorH],
              sideEffect: true,
              execute({ encoder: enc }) {
                activeDecals.apply(enc, {
                  target: to.color,
                  format: targetFormat,
                  vis0: vis0View,
                  vis1: vis1View,
                  view,
                  aspect: w / h,
                  viewportSize: [w, h],
                  jitterPx: [jx, jy],
                  rainWetness: rain,
                  worldTime: time,
                })
              },
            })
          }
        }

        // Pass 2b + 2c: Adjacent color-only overlays (neon wall-wash + SDF clay preview) auto-merge via RenderGraph (#1495).
        if (wantNeon && vis0View && vis1View && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0) {
          const neonPipe = neonPipelines.get(targetFormat)
          if (neonPipe) {
            if (!neonBind) {
              neonBind = device.createBindGroup({
                layout: neonLayout,
                entries: [
                  { binding: 0, resource: { buffer: globals } },
                  { binding: 1, resource: { buffer: looks } },
                  { binding: 2, resource: vis0View },
                  { binding: 3, resource: vis1View },
                  { binding: 4, resource: { buffer: shadeExtra } },
                ],
              })
            }
            const nb = neonBind
            marchGraph.addPass({
              name: 'march-neon',
              kind: 'render',
              colorAttachments: [{ texture: sceneColorH, loadOp: 'load', storeOp: 'store' }],
              viewport: [w, h],
              scissor: only ? [only[0], only[1], only[2], only[3]] : [0, 0, w, h],
              sideEffect: true,
              execute({ pass: np }) {
                np.setPipeline(neonPipe)
                np.setBindGroup(0, nb)
                np.draw(3)
              },
            })
          } else {
            warmMarchNeon(targetFormat)
          }
        }

        if (!isReadback && !only && vis1View && extSdfSculpt && extSdfSculpt.count > 0 && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0) {
          const clayPipe = sdfClayPipelines.get(targetFormat)
          if (clayPipe) {
            if (!sdfClayBind || sdfClayBoundBuf !== extSdfSculpt.buffer) {
              sdfClayBoundBuf = extSdfSculpt.buffer
              sdfClayBind = device.createBindGroup({
                label: 'march-sdf-clay-bg',
                layout: sdfClayLayout,
                entries: [
                  { binding: 0, resource: { buffer: globals } },
                  { binding: 1, resource: { buffer: shadeExtra } },
                  { binding: 2, resource: { buffer: extSdfSculpt.buffer } },
                  { binding: 3, resource: vis1View },
                ],
              })
            }
            const cb = sdfClayBind
            marchGraph.addPass({
              name: 'march-sdf-clay',
              kind: 'render',
              colorAttachments: [{ texture: sceneColorH, loadOp: 'load', storeOp: 'store' }],
              viewport: [w, h],
              scissor: [0, 0, w, h],
              sideEffect: true,
              execute({ pass: cp }) {
                cp.setPipeline(clayPipe)
                cp.setBindGroup(0, cb)
                cp.draw(3)
              },
            })
          } else {
            warmSdfClay(targetFormat)
          }
        }

        marchGraph.execute(encoder)
      } else {
        lastGtaoRan = false
        glassReady = !wantsMirrors || mirrors
        if (!isReadback) {
          if (mirrors) panesWritten.add(aux.panes)
          else if (panesWritten.has(aux.panes)) {
            encoder.beginRenderPass({ label: 'march-panes-clear', colorAttachments: [{ view: aux.panesView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] }).end()
            panesWritten.delete(aux.panes)
          }
        }
        const colorAttachments: GPURenderPassColorAttachment[] = isReadback
          ? [{ view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }]
          : [
              { view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
              ...(mirrors ? [{ view: aux.panesView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] } as const] : []),
            ]
        if (!isReadback) paceRan(PACE_GPU_SHADE)
        const pass = encoder.beginRenderPass({
          label: 'march-shade',
          colorAttachments,
          depthStencilAttachment: { view: to.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
          ...(timing ? { timestampWrites: timing } : {}),
        })
        pass.setViewport?.(0, 0, w, h, 0, 1)
        if (only) pass.setScissorRect?.(only[0], only[1], only[2], only[3])
        else pass.setScissorRect?.(0, 0, w, h)
        pass.setPipeline(activeShade)
        pass.setBindGroup(0, shadeBind0)
        pass.setBindGroup(2, resolveShadeBind2())
        pass.setBindGroup(3, resolveShadeBind3())
        if (!self.ablate?.has('shade')) pass.draw(3)
        pass.end()
      }

      // Pass 2d: Optional local time-bubble overlay (rewind.ts) when bubbles are active.
      if (!isReadback && !only && extRewind && extRewind.bubbles.count > 0 && targetFormat === format && (flags & (HEAT | COUNT | PICK | PLAIN)) === 0) {
        extRewind.drawBubbles(encoder, to, rawView, time, {
          velocityView: aux.velocityView,
          viewportSize: [w, h],
        })
      }

      if (!isReadback) {
        prevEye[0] = view.eye[0]; prevEye[1] = view.eye[1]; prevEye[2] = view.eye[2]
        prevFwd[0] = view.forward[0]; prevFwd[1] = view.forward[1]; prevFwd[2] = view.forward[2]
        prevRight[0] = view.right[0]; prevRight[1] = view.right[1]; prevRight[2] = view.right[2]
        prevUp[0] = view.up[0]; prevUp[1] = view.up[1]; prevUp[2] = view.up[2]
        prevCam.tanHalf = view.tanHalf
        prevAspect = w / h
        hasPrevView = true
      }
    },
    renderGraphStats() { return marchGraph.stats() },
    destroy() {
      if (marchDestroyed) return
      marchDestroyed = true
      reshadeGen++
      envProbeResize++
      const safe = (fn: () => void) => { try { fn() } catch { /* already destroyed or device lost */ } }
      safe(() => marchGraph.destroy())
      safe(() => gtaoPass?.destroy()); gtaoPass = null
      safe(() => voxelizer?.destroy()); voxelizer = null
      safe(() => ownedDecals?.destroy()); ownedDecals = null
      safe(() => envProbe?.destroy()); envProbe = null
      safe(() => pendingEnvProbe?.destroy()); pendingEnvProbe = null
      safe(() => photoPass?.destroy()); photoPass = null
      safe(() => waterCausticsFeed?.destroy()); waterCausticsFeed = null
      for (const tile of sunTiles) safe(() => tile.buffer.destroy())
      safe(() => sunMaps.destroy?.())
      safe(() => localLights.destroy?.())
      safe(() => tubeLights.destroy())
      safe(() => knobs.buffer.destroy())
      safe(() => auxCache.destroyAll((gone) => {
        safe(() => gone.panes.destroy())
        safe(() => gone.velocity.destroy())
        safe(() => gone.visNormal.destroy())
      }))
      for (const tex of [
        gtaoFallbackTex, zeroHalfTex, zeroHalfArrayTex, restirPackedTex, beamTex, vis0Tex, vis1Tex,
        vis0CoarseTex, vis1CoarseTex, halfDepthTex, halfVelTex, halfMatTex, halfAlbedoTex,
        screenTexture, clusterFallbackGoboTex, dynShadowFallbackTex, skyViewFallbackTex,
        skyAerialFallbackTex, wireShadowFallbackTex, volCloudsFallbackTex, groundTrailFallbackTex, windFallbackTex,
        pointTexture, pointDepthTex, photoScratchTex, photoScratchDepth,
        ...(reflHistTex ?? []), ...(reflMetaTex ?? []),
      ]) {
        if (tex) safe(() => tex.destroy())
      }
      runoff?.destroy()
      fallbackWaterMap.destroy()
      for (const buf of [
        globals, looks, traceParams, shadeExtra, roadBuffer, marksBuffer,
        clusterFallbackParams, clusterFallbackLights, clusterFallbackGrid, clusterFallbackIndices, clusterFallbackGobos,
        dynShadowFallbackUniform, waterCausticsFallbackBuf, wireShadowFallbackUniform, brickSurfaceFallbackBuf, windFallbackUniform,
        skyShFallbackBuf, edgeArgsResetBuf, edgeArgsBuf, edgeListBuf, edgeArgsReadBuf,
        reflParamsBuf, reflArgsResetBuf, reflArgsBuf, reflListBuf, reflArgsReadBuf, pointRead,
      ]) {
        if (buf) safe(() => buf.destroy())
      }
    },
    get envProbeStats() { return (pendingEnvProbe ?? envProbe)?.stats ?? null },
    // Under ?style=c also re-reads the style's night sky and fill (#1117): `engine.style.setSky` calls this after a change.
    // Without the switch this call is main's: the probe only.
    invalidateEnvProbe() { if (STYLE_C) colours(); envProbe?.invalidate(); pendingEnvProbe?.invalidate() },
    async setEnvProbeSize(size) {
      if (marchDestroyed) return null
      if (!isEnvProbeSize(size)) throw new Error(`env probe size must be 64, 128 or 256 (got ${String(size)})`)
      requestedEnvProbeSize = size
      if (reflLoading) await reflLoading
      if (marchDestroyed || !envProbe || !hasCompute) return null
      // Every call takes a ticket, so an in-flight build from an earlier call never lands over a later one.
      const ticket = ++envProbeResize
      const current = pendingEnvProbe ?? envProbe
      if (current.size === size) return size
      const next = await createEnvProbe(device, envProbeOpts(size))
      // A later resize or destroy() won the race; drop this one.
      if (marchDestroyed || ticket !== envProbeResize) { next.destroy(); return (pendingEnvProbe ?? envProbe)?.size ?? null }
      pendingEnvProbe?.destroy()
      pendingEnvProbe = next
      return size
    },
    async whenWarm() {
      for (;;) {
        const pending = [
          ...shadeMaking.values(),
          ...visMaking.values(),
          ...visSparseMaking.values(),
          ...(gtaoGrowing ? [gtaoGrowing] : []),
          ...(reflLoading ? [reflLoading] : []),
        ]
        if (!pending.length) break
        await Promise.allSettled(pending)
      }
    },
    async warmClusterShade() {
      if (marchDestroyed || !hasCompute || behind || podiumBoot) return
      const targetGtao = gtaoWanted && !behind
      const targetSplit = defaultSplitRefl(true)
      const useCluster = Boolean(localLights.clustered)
      const wantMirrors = mirrorsStarted || mirrorsReady
      // Warm active night variants sequentially (one await per variant) so WebKit's serial Metal queue never
      // receives a multi-pipeline burst and tiers without mirrors skip mirrored variants (#1611, #1594).
      warmShadeWith(false, false, true, under, false, undefined, format, false, targetGtao, false, false, false, false)
      await self.whenWarm()
      if (marchDestroyed) return
      if (wantMirrors) {
        warmShadeWith(true, false, true, under, false, () => { mirrorsReady = true }, format, false, targetGtao, false, false, false, targetSplit)
        await self.whenWarm()
        if (marchDestroyed) return
      }
      if (useCluster) {
        warmShadeWith(false, false, true, under, false, undefined, format, false, targetGtao, true, false, false, false)
        await self.whenWarm()
        if (marchDestroyed) return
        if (wantMirrors) {
          warmShadeWith(true, false, true, under, false, () => { mirrorsReady = true }, format, false, targetGtao, true, false, false, targetSplit)
          await self.whenWarm()
          if (marchDestroyed) return
          if (giOn) {
            warmShadeWith(true, false, true, under, false, () => { mirrorsReady = true }, format, false, targetGtao, true, true, false, targetSplit)
            await self.whenWarm()
            if (marchDestroyed) return
          }
          if (extRestir) {
            warmShadeWith(true, false, true, under, false, () => { mirrorsReady = true }, format, false, targetGtao, true, giOn, true, targetSplit)
            await self.whenWarm()
          }
        }
      }
    },
    warmSecondarySteps() {
      if (secondaryWarmStarted) return []
      secondaryWarmStarted = true
      const wait = () => self.whenWarm()
      if (!hasCompute) {
        if (!mirrorsReady && !behind) {
          return [async () => {
            mirrorsStarted = true
            warmShadeWith(true, false, false, under, false, () => { mirrorsReady = true }, format, false, false, false, false, false, false)
            await wait()
          }]
        }
        return []
      }
      const steps: (() => Promise<void>)[] = []
      if (!podiumBoot) steps.push(async () => { ensureBeam(); await wait() })
      if (world.options.surveyedWalls && detailedRain && !podiumBoot && !behind) {
        steps.push(async () => { ensureRunoff(); await runoffLoading })
      }
      const targetGtao = gtaoWanted && !behind
      const targetSplit = defaultSplitRefl(true)
      if (targetGtao) steps.push(async () => { ensureGtaoSize(gtaoMax[0], gtaoMax[1]); await wait() })
      if ((giOn || extGi || extRestir) && !behind) steps.push(async () => { ensureHalfGbuf(); await wait() })
      if ((giOn || extGi) && !behind) steps.push(async () => { ensureVoxelizer(); await wait() })
      if (splitReflOn && !behind) {
        steps.push(async () => { ensureReflPipelines(); await wait() })
        if (day < 0.35 || lightsNow() > 0 || screen.up > 0) {
          steps.push(async () => { ensureReflNightPipelines(); await wait() })
        }
      }
      steps.push(async () => {
        const hasFar = farMap[3] > 0
        warmVis(true, hasFar, under)
        await wait()
      })
      steps.push(async () => {
        const hasFar = farMap[3] > 0
        if (hasFar) { warmVis(false, true, under); await wait() }
      })
      if (sparseVisOn && !under) {
        steps.push(async () => { warmSparseVis(false, farMap[3] > 0, under); await wait() })
        steps.push(async () => { warmSparseVis(true, farMap[3] > 0, under); await wait() })
      }
      if (!behind && !podiumBoot) {
        steps.push(async () => {
          mirrorsStarted = true
          const wantNightNow = lightsNow() > 0 || screen.up > 0 || localLights.count > 0
          // Warm the active lighting mode first so night boots never block behind a daytime shade compile.
          warmShadeWith(true, false, wantNightNow, under, false, () => { mirrorsReady = true }, format, false, targetGtao, false, false, false, targetSplit)
          await wait()
        })
        if (giOn) {
          steps.push(async () => {
            const wantNightNow = lightsNow() > 0 || screen.up > 0 || localLights.count > 0
            warmShadeWith(true, false, wantNightNow, under, false, () => { mirrorsReady = true }, format, false, targetGtao, false, true, false, targetSplit)
            await wait()
          })
        }
        steps.push(async () => {
          const wantNightNow = lightsNow() > 0 || screen.up > 0 || localLights.count > 0
          if (wantNightNow) {
            warmShadeWith(true, false, false, under, false, () => { mirrorsReady = true }, format, false, targetGtao, false, false, false, targetSplit)
            await wait()
          }
        })
      }
      return steps
    },
    warmSecondary() {
      if (secondaryWarmStarted) return
      secondaryWarmStarted = true
      if (!hasCompute) {
        if (!mirrorsReady && !behind) {
          mirrorsStarted = true
          warmShadeWith(true, false, false, under, false, () => { mirrorsReady = true }, format, false, false, false, false, false, false)
        }
        return
      }
      if (!podiumBoot) ensureBeam()
      if (world.options.surveyedWalls && detailedRain && !podiumBoot && !behind) ensureRunoff()
      const targetGtao = gtaoWanted && !behind
      const targetSplit = defaultSplitRefl(true)
      if (targetGtao) ensureGtaoSize(gtaoMax[0], gtaoMax[1])
      if ((giOn || extGi || extRestir) && !behind) ensureHalfGbuf()
      if ((giOn || extGi) && !behind) ensureVoxelizer()
      if (splitReflOn && !behind) {
        ensureReflPipelines()
        ensureReflNightPipelines()
      }
      const hasFar = farMap[3] > 0
      warmVis(true, hasFar, under)
      if (hasFar) warmVis(false, true, under)
      if (sparseVisOn && !under) {
        warmSparseVis(false, hasFar, under)
        warmSparseVis(true, hasFar, under)
      }
      if (!behind && !podiumBoot) {
        mirrorsStarted = true
        warmShadeWith(true, false, false, under, false, () => { mirrorsReady = true }, format, false, targetGtao, false, false, false, targetSplit)
        if (giOn) warmShadeWith(true, false, false, under, false, () => { mirrorsReady = true }, format, false, targetGtao, false, true, false, targetSplit)
        warmShadeWith(true, false, true, under, false, () => { mirrorsReady = true }, format, false, targetGtao, false, false, false, targetSplit)
        if (hasCompute) warmShadeWith(true, false, true, under, false, () => { mirrorsReady = true }, format, false, targetGtao, true, false, false, targetSplit)
      }
    },
    updateEnvProbe(encoder, worldPos, opts) {
      adoptPendingEnvProbe()
      if (opts?.podiumDarkroom || !hasCompute) return null
      const useNight = lightsNow() > 0 || screen.up > 0
      if (!envProbe) {
        if (secondaryWarmStarted && splitReflOn && !behind) ensureReflPipelines()
        return null
      }
      if (useNight && !envProbeNightPipe && secondaryWarmStarted) ensureReflNightPipelines()
      const pipe = useNight ? envProbeNightPipe : envProbeDayPipe
      if (!pipe) return null
      if (!reflWorldBind0) reflWorldBind0 = makeReflWorldBind0()
      if (!reflSkyBind2) reflSkyBind2 = makeReflSkyBind2()
      if (!envProbeBind1) {
        envProbeBind1 = device.createBindGroup({
          label: 'march-env-probe-bg1',
          layout: envProbeLayout1,
          entries: [
            { binding: 1, resource: { buffer: shadeExtra } },
            { binding: 14, resource: { buffer: envProbe.paramsBuffer } },
            { binding: 15, resource: envProbe.mip0StorageView },
          ],
        })
      }
      const fogLvl = Math.max(fog, opts?.fog ?? 0)
      const liftedPos: [number, number, number] = [worldPos[0], worldPos[1] + ENV_PROBE_LIFT_CELLS, worldPos[2]]
      const plan = envProbe.plan({
        worldPos: liftedPos,
        anchor: lastDrawAnchor,
        fineScale,
        cameraCut: Boolean(opts?.cameraCut),
        sunDir: sunMaps.s,
        day,
        fog: fogLvl,
        rain,
        cloud,
      })
      const fogLit = 0.16 + 0.84 * day
      const fogTint: [number, number, number] = [0.68 * fogLit, 0.74 * fogLit, 0.82 * fogLit]
      paceRan(PACE_GPU_ENV_PROBE); if (plan.isWarmup) mark(ENV_PROBE_WARMUP)
      envProbe.writeParams(plan.originAnchorRel, plan.faceStart, plan.faceCount, opts?.shadows !== false, fogLvl, fogTint)
      const pass = encoder.beginComputePass({ label: 'march-env-probe-trace', timestampWrites: opts?.timing })
      pass.setPipeline(pipe)
      pass.setBindGroup(0, reflWorldBind0)
      pass.setBindGroup(1, envProbeBind1)
      pass.setBindGroup(2, reflSkyBind2)
      pass.dispatchWorkgroups(envProbe.size >> 3, envProbe.size >> 3, plan.faceCount)
      pass.end()
      envProbe.prefilterMips(encoder, plan.faceCount)
      return { texture: envProbe.cubeView, sampler: envProbe.sampler, maxMip: envProbe.mips - 1, stats: envProbe.stats }
    },
  }
  return self
}
