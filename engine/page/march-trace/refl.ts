// Split reflections: classify, trace and denoise compute passes and the env probe (#1603: split from march-trace.ts).
import type { ShaderWorldSpec } from './common.ts'
import { fineCellWgsl, treeCommonWgsl, STREET_IN_GLASS_WGSL, VIS_PACK_WGSL, VIS_SURF_TAG_WGSL } from './common.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from '../lights.ts'
import { NEON_LIGHT } from '../march/materials.ts'
import { WET_LAMP_WGSL } from '../lamp-reflections.ts'
import { SKY_LUT_WGSL, skyLutBindings, BAY_WATER_NORMAL_WGSL, wgslF32, BAY_WATER_REFL } from '../march-shade-wgsl.ts'
import { ASPHALT_WET_WGSL } from '../asphalt-look.ts'
import { RAIN_PUDDLE_WGSL } from './sky.ts'
import { warmWindowWgsl, nightGlowAtWgsl } from '../style.ts'
import { UPPER_WINDOW_CI_MIN, WINDOW_UNLIT_CI } from '../upper-window.ts'
import { CUBE_FACE_DIR_WGSL, ENV_PROBE_SIZE } from '../env-probe.ts'
import { SHADE_CLASS_WGSL } from '../march-shade/shade-class.ts'
import { SHADE_TILE_BUCKET_WGSL, SHADE_TILE_BUCKETS } from '../march-shade/tile-lists.ts'

export interface ReflCodeDeps {
  GLOBALS: string
  LIGHT: string
  GLASS: string
  AIR: string
  NOISE: string
  LANDMARK_LIGHT: string
  sunlitText: (marks: boolean) => string
  PANE_LIGHT: number
  LIT_LETTERS: number
  EDITS: number
  TRIES: number
}

/**
 * Generates Pass 1.6 — Compacted Material-Split Reflection Indirect Worklist + 2x2 Bayer Temporal Rough GGX Denoiser (#601).
 * Three compute entry points sharing one module and explicit bind group layouts (zero extra VRAM when gated off on phones):
 *   1. `cs_refl_classify` (the plan's `cs_surface`, #2646): scans half-res 2x2 tiles in Bayer phase order, skips
 *      matte/sky/dry-overhang tiles, and atomically compacts reflective/mirror/rough-GGX/wet-puddle tiles into
 *      `reflListRW` + `reflArgsRW`. From the same `vis0`/`vis1` read it writes the half-res G-buffer for GI and ReSTIR,
 *      and reduces each 8x8 half-res workgroup (one exact 16x16 full-res tile) into 5 disjoint shade-class tile lists
 *      (`tileListsRW` + `tileArgsRW` `DrawIndirectParameters`, slice S5). `rp.state.w` asks for the half G-buffer or
 *      reflection job, and `rp.tileInfo.w` toggles tile-list emission (`tileListsOff` in `engine.off`). Its four
 *      storage textures and six storage buffers stay within WebGPU's core baseline.
 *   2. `cs_refl_trace`: `dispatchWorkgroupsIndirect(reflArgsBuf, 0)` tracing only compacted reflective tiles with
 *      exact mirror or R2-rotated GGX lobe rays and shading via `litReflect` + Hillaire `skyBasePhys`.
 *   3. `cs_refl_denoise`: 3x3 `visSurfTag` plane-ID bilateral filter + virtual reflection path (`hit.t + reflT`)
 *      temporal reprojection with plane-ID validation and variance clamping into ping-pong `reflHistOut` / `reflMetaOut`.
 */
export function reflCode(world: ShaderWorldSpec, deps: ReflCodeDeps, useF16: boolean): string {
  const fine = fineCellWgsl(deps.TRIES)
  // `refine` (march-trace/common.ts) with the first march folded into its loop: one inlined copy of the march instead of
  // two, and nothing of a second march's state to hold (#2855). Same steps, same order, same hits.
  const marchedRefl = world.options.bricks
    ? /* wgsl */ `var hit: Hit;
  var start = t0;
  var startLevel = level0;
  var side = 0u;
  for (var tries = 0u; ; tries++) {
    hit = reflMarch(ro, rd, start, startLevel, most, wide, spread, rough, eyed);
    if (tries > 0u && hit.t >= 0.0 && hit.t <= start + 0.5 / g.level[hit.level].scale && dot(hit.n, hit.n) < 0.5) { hit.n = reflFacing(rd, side); }
    if ((hit.kind & 64u) == 0u || tries >= FINE_TRIES || (wide + spread * hit.t) * g.level[hit.level].scale >= 1.0) { break; }
    let f = finer(ro, rd, hit);
    if (f.kind != 0u) { hit.t = f.t; hit.kind = f.kind; hit.n = f.n; break; }
    start = f.leave;
    startLevel = hit.level;
    side = reflFaces(abs(f.side) > vec3f(0.5));
  }`
    : 'var hit = reflMarch(ro, rd, t0, level0, most, wide, spread, rough, eyed);'
  return /* wgsl */ `${useF16 ? 'enable f16;\n' : ''}${deps.GLOBALS}
struct Material { colour: vec3f, wander: f32, rough: f32, mirror: f32, glow: f32, metallic: f32 }
struct Looks { palette: array<vec4f, 256>, material: array<Material, 16>, far: vec4f, cover: array<vec4u, 32>, wedge: vec4f, bear: vec4f, keep0: vec4f, keep1: vec4f, letters: array<vec4f, ${2 + 2 * deps.LIT_LETTERS}>, edits: array<vec4f, ${2 * deps.EDITS}> }
struct ShadeExtra {
  prevViewProj: mat4x4f,
  info: vec4f,
  jitter: vec4f,
  gtaoInfo: vec4f,
  atmoInfo: vec4f,
  skySunDir: vec4f,
  skyOvercast: vec4f,
  anchorInfo: vec4f,
  moonshotInfo: vec4f,
  patWet: vec4f,
  patWater0: vec4f,
  patWater1: vec4f,
  patGlint: vec4f,
  patPane: vec4f,
  patPaneS: vec4f,
  patDeep0: vec4f,
  patDeep1: vec4f,
  patDeep2: vec4f,
  patDeep3: vec4f,
  patDeep4: vec4f,
  patPuddle: vec4f,
  patRipple: vec4f,
  hover: vec4u,
  skyExposures: vec4f,
  // x: reflected-sky whitening (0 = off), y: Style C Bay water (0 = off), z: Style C foliage clean (0 = off), w: rain mode (-1 simple, 0 global, 1 local film).
  skyReflect: vec4f,
  trailOrigin: vec4f,
  trailParams: vec4f,
}
struct ReflParams {
  // x=fullW, y=fullH, z=reflW, w=reflH
  dims: vec4u,
  // x=frameIdx, y=temporalValid, z=shadowsFlag, w=flags (SURFACE_HALF_GBUF, SURFACE_REFL)
  state: vec4u,
  // xy=prevReflDims, zw=prevFullDims
  prevDims: vec4f,
  // x=tilesX, y=tilesY, z=tileMaxTiles, w=tileFlags (SURFACE_TILE_LISTS, SURFACE_TILE_MIRRORS)
  tileInfo: vec4u,
}
struct ReflArgsRW { wgX: atomic<u32>, wgY: atomic<u32>, wgZ: u32, count: atomic<u32> }
struct ReflArgsRO { wgX: u32, wgY: u32, wgZ: u32, count: u32 }
struct TileDrawArgsRW { vertexCount: u32, instanceCount: u32, firstVertex: u32, firstInstance: u32 }
const REFL_WG_X: u32 = 32768u;
struct EnvProbeParams {
  // xyz: probe origin in march anchor-relative fine cells, w: t0 start distance
  originT0: vec4f,
  // x: faceStart (0..5), y: faceCount (1..6, wraps 5 -> 0), z: shadowsFlag (0 or 1), w: face size (0 = legacy 64)
  faceInfo: vec4u,
  // x: fogStrength (0..1), yzw: linear RGB coastal fog tint
  fogInfo: vec4f,
}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;
@group(0) @binding(3) var<uniform> looks: Looks;
@group(0) @binding(4) var sunMap: texture_2d_array<f32>;

@group(1) @binding(0) var<uniform> rp: ReflParams;
@group(1) @binding(1) var<uniform> shadeExtra: ShadeExtra;
@group(1) @binding(2) var vis0Tex: texture_2d<u32>;
@group(1) @binding(3) var vis1Tex: texture_2d<f32>;
@group(1) @binding(4) var<storage, read_write> reflArgsRW: ReflArgsRW;
@group(1) @binding(5) var<storage, read_write> reflListRW: array<u32>;
@group(1) @binding(6) var reflRawOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(7) var<storage, read> reflArgsRO: ReflArgsRO;
@group(1) @binding(8) var<storage, read> reflListRO: array<u32>;
@group(1) @binding(9) var reflRawIn: texture_2d<f32>;
@group(1) @binding(10) var reflHistIn: texture_2d<f32>;
@group(1) @binding(11) var reflMetaIn: texture_2d<f32>;
@group(1) @binding(12) var reflHistOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(13) var reflMetaOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(14) var<uniform> envProbeParams: EnvProbeParams;
@group(1) @binding(15) var envProbeOut: texture_storage_2d_array<rgba16float, write>;
${LOCAL_LIGHTS_STRUCT}
@group(1) @binding(16) var<uniform> localLights: LocalLights;
@group(1) @binding(17) var halfGeomOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(18) var halfVelOut: texture_storage_2d<rgba16float, write>;
@group(1) @binding(19) var halfMatAlbedoOut: texture_storage_2d_array<rgba8unorm, write>;
@group(1) @binding(20) var halfDepthOut: texture_storage_2d<r32float, write>;
@group(1) @binding(28) var<storage, read_write> tileArgsRW: array<TileDrawArgsRW, ${SHADE_TILE_BUCKETS}>;
@group(1) @binding(29) var<storage, read_write> tileListsRW: array<u32>;
@group(1) @binding(30) var<storage, read_write> tileGridRW: array<u32>;
${WET_LAMP_WGSL}
${localLightsEval({ withOcclusion: false, withWet: false })}

${SKY_LUT_WGSL}
${skyLutBindings(2, 0)}
${BAY_WATER_NORMAL_WGSL}
${ASPHALT_WET_WGSL}

override NIGHT: bool = false;
override EMIT_TILE_LISTS: bool = true;

const SHADE_TILE_SPAN_CACHE: u32 = 2304u;
var<workgroup> wgReflCount: atomic<u32>;
var<workgroup> wgReflBase: u32;
var<workgroup> wgTileMask: atomic<u32>;
var<workgroup> wgSpanRows: array<u32, 1536>;
var<workgroup> wgRowSpans: array<u32, 2304>;

${SHADE_CLASS_WGSL}
${SHADE_TILE_BUCKET_WGSL}

${treeCommonWgsl(world)}
${VIS_PACK_WGSL}
${VIS_SURF_TAG_WGSL}
${STREET_IN_GLASS_WGSL}
${deps.NOISE}
${RAIN_PUDDLE_WGSL}
${deps.GLASS}
${deps.AIR}
${deps.LIGHT}
${deps.LANDMARK_LIGHT}
${NEON_LIGHT}
${deps.sunlitText(!!world.options.fineSun)}

fn reflHash3i(c: vec3i, seed: u32) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u) ^ (seed * 2654435761u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
fn reflSoft(p: vec2f, seed: u32) -> f32 {
  let i0 = vec2i(floor(p)) & vec2i(2047);
  let i1 = (i0 + vec2i(1)) & vec2i(2047);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(reflHash3i(vec3i(i0.x, i0.y, 0), seed), reflHash3i(vec3i(i1.x, i0.y, 0), seed), u.x),
    mix(reflHash3i(vec3i(i0.x, i1.y, 0), seed), reflHash3i(vec3i(i1.x, i1.y, 0), seed), u.x),
    u.y,
  );
}
fn reflCloud(p: vec2f) -> f32 {
  var q = p;
  var sum = 0.0;
  var weight = 0.5;
  for (var o = 0; o < 4; o++) {
    sum += noise2(q) * weight;
    q = q * 2.03 + vec2f(17.3, 9.1);
    weight *= 0.5;
  }
  return sum;
}
fn reflSkyBasePhys(rd: vec3f) -> vec3f {
  let analytic = skyBaseRaw(rd) * g.skyGain.y;
  let lutBlend = shadeExtra.atmoInfo.x;
  if (lutBlend <= 0.001) { return analytic; }
  let physSun = shadeExtra.skySunDir.xyz;
  let expo = shadeExtra.skyExposures.y;
  var phys = sampleSkyView(rd, physSun) * expo;
  if (rd.y < 0.0) {
    let horiz = sampleSkyView(normalize(vec3f(rd.x, 0.015, rd.z)), physSun) * expo;
    phys = mix(phys, horiz * 0.72, clamp(-rd.y * 6.0, 0.0, 1.0));
  }
  phys = phys / (vec3f(1.0) + max(phys - vec3f(2.2), vec3f(0.0)) * 0.38);
  // Style C (#1051): the sky's cobalt hue is for the eye; reflections keep a pale sky by lifting each channel toward the brightest.
  let whiten = shadeExtra.skyReflect.x;
  if (whiten > 0.0) { phys = mix(phys, vec3f(max(phys.r, max(phys.g, phys.b))), whiten); }
  let dayFade = shadeExtra.skyOvercast.w;
  let ov = shadeExtra.skyOvercast.x;
  if (ov > 0.001) {
    let lum = dot(phys, vec3f(0.2126, 0.7152, 0.0722));
    let grey = mix(vec3f(0.022, 0.028, 0.044), vec3f(0.50, 0.57, 0.67), dayFade);
    phys = mix(phys, mix(vec3f(lum), grey, 0.78), ov * 0.90);
  }
  let up = clamp(rd.y, 0.0, 1.0);
  let nightFloor = mix(vec3f(0.020, 0.030, 0.054), vec3f(0.004, 0.007, 0.020), pow(up, 0.55));
  phys = max(phys, nightFloor * (1.0 - dayFade * 0.92));
  return mix(analytic, phys, lutBlend);
}
// Style C Bay water sky reflection (#1159): shared math with march-shade's skyWaterBasePhys so open Bay water has
// zero seam at the reflection trace cutoff and never inherits car-paint whitening.
fn reflSkyWaterBasePhys(rd: vec3f) -> vec3f {
  let liftRd = normalize(vec3f(rd.x, max(rd.y, 0.14), rd.z));
  let analytic = skyBaseRaw(liftRd) * g.skyGain.y * 0.90;
  let lutBlend = shadeExtra.atmoInfo.x;
  if (lutBlend <= 0.001) { return analytic; }
  let physSun = shadeExtra.skySunDir.xyz;
  let expo = shadeExtra.skyExposures.y * 0.90;
  var phys = sampleSkyView(liftRd, physSun) * expo;
  phys = phys / (vec3f(1.0) + max(phys - vec3f(2.2), vec3f(0.0)) * 0.38);
  // Gently calm cobalt extremes toward coastal azure so open Bay reflections never turn electric blue (#1159).
  let dayFade = shadeExtra.skyOvercast.w;
  let lum = dot(phys, vec3f(0.2126, 0.7152, 0.0722));
  phys = mix(phys, vec3f(lum * 0.80, lum * 1.02, lum * 1.14), 0.24 * dayFade);
  let ov = shadeExtra.skyOvercast.x;
  if (ov > 0.001) {
    let grey = mix(vec3f(0.022, 0.028, 0.044), vec3f(0.50, 0.57, 0.67), dayFade);
    phys = mix(phys, mix(vec3f(lum), grey, 0.78), ov * 0.90);
  }
  let up = clamp(liftRd.y, 0.0, 1.0);
  let nightFloor = mix(vec3f(0.020, 0.030, 0.054), vec3f(0.004, 0.007, 0.020), pow(up, 0.55));
  phys = max(phys, nightFloor * (1.0 - dayFade * 0.92));
  return mix(analytic, phys, lutBlend);
}
fn reflSky(rd: vec3f, cloudWeight: f32) -> vec3f {
  var col = max(reflSkyBasePhys(rd), vec3f(0.0));
  let toward = max(dot(rd, g.sun), 0.0);
  if (g.day > 0.0) {
    let haloScale = mix(1.0, mix(0.26, 0.08, g.low), shadeExtra.atmoInfo.x);
    let discScale = mix(1.0, mix(0.55, 0.18, g.low), shadeExtra.atmoInfo.x);
    col += min(g.lightSun.rgb * (pow(toward, 900.0) * g.cloudTintSun.a * discScale + pow(toward, 60.0) * 0.35 * haloScale) * g.day, vec3f(60000.0));
  }
  let moonVis = shadeExtra.gtaoInfo.w;
  if (g.day < 1.0 && g.moon.w >= 0.0 && moonVis > 0.0) {
    let r = (1.0 + g.air.w) * (1.0 + g.air.w);
    var disc = smoothstep(1.0 - 0.00025 * r, 1.0 - 0.0002 * r, toward);
    var halo = pow(toward, 400.0 / r) * 0.06;
    if (g.moon.w > 0.0) {
      let across = (rd - g.sun * toward) / (0.02 * (1.0 + g.air.w));
      let n = across - g.sun * sqrt(max(0.0, 1.0 - dot(across, across)));
      disc *= mix(0.05, 1.0, smoothstep(-0.04, 0.04, dot(n, g.moon.xyz)));
      halo *= 0.5 - 0.5 * dot(g.sun, g.moon.xyz);
    }
    col += vec3f(0.8, 0.86, 1.0) * (disc * 0.9 + halo) * (1.0 - g.day) * moonVis;
  }
  if (cloudWeight > 0.001 && rd.y > 0.015) {
    let eye = shadeExtra.anchorInfo.xyz + g.eye;
    let distSky = (15000.0 - eye.y) / rd.y;
    let at = (eye.xz + rd.xz * distSky) / 9000.0 + vec2f(g.time * 0.004, g.time * 0.0015);
    let thick = reflCloud(at);
    let softReflect = shadeExtra.atmoInfo.y > 0.5;
    let cover = smoothstep(select(0.45, 0.40, softReflect), select(0.64, 0.74, softReflect), thick) * smoothstep(0.015, 0.16, rd.y) * g.air.y;
    if (cover > 0.0) {
      var body = mix(vec3f(1.0, 0.98, 0.94), vec3f(0.6, 0.65, 0.76), smoothstep(0.54, 0.78, thick));
      if (g.low > 0.0 || g.day < 1.0) { body *= mix(g.cloudTint.rgb, g.cloudTintSun.rgb, toward); }
      let cloudCol = min(body * mix(1.25, 1.85, g.day), vec3f(60000.0));
      col = mix(col, cloudCol, cover * 0.92 * cloudWeight);
    }
  }
  return col;
}

const PANE_LIGHT = ${deps.PANE_LIGHT};
struct ReflWinGlow { power: f32, tint: vec3f }
fn reflLitWindow(fine: vec3i) -> f32 {
  let w = reflHash3i(vec3i(fine.x >> 4u, fine.y / 30, fine.z >> 4u), 23u);
  return smoothstep(0.7, 0.72, w) * (0.35 + 0.65 * fract(w * 17.0));
}
${warmWindowWgsl('reflWindowGlow', 'ReflWinGlow')}(ci: u32, fine: vec3i) -> ReflWinGlow {
  var res = ReflWinGlow(0.0, vec3f(0.0));
  let wci = select(ci, ci + 6u, ci >= ${UPPER_WINDOW_CI_MIN}u && ci < 248u);
  if (wci >= 248u) {
    if (wci == 249u) { res = ReflWinGlow(0.45, vec3f(1.0, 0.64, 0.30)); }
    else if (wci == 250u) { res = ReflWinGlow(0.68, vec3f(1.0, 0.68, 0.36)); }
    else if (wci == 251u) { res = ReflWinGlow(0.90, vec3f(1.0, 0.74, 0.42)); }
    else if (wci == 252u) { res = ReflWinGlow(0.78, vec3f(1.0, 0.82, 0.56)); }
    else if (wci == 253u) { res = ReflWinGlow(0.72, vec3f(0.64, 0.80, 1.0)); }
    else if (wci == 254u) { res = ReflWinGlow(0.84, vec3f(1.0, 0.76, 0.46)); }
    else if (wci == 255u) { res = ReflWinGlow(1.00, vec3f(1.0, 0.84, 0.58)); }
  } else {
    let w = max(reflLitWindow(fine), select(0.0, 0.8, ci == 146u));
    let warm = mix(vec3f(1.0, 0.66, 0.34), vec3f(0.62, 0.78, 1.0), step(0.93, fract(w * 91.0)));
    res = ReflWinGlow(w, warm);
  }
  return res;
}
fn reflInBlock(fine: vec3i) -> vec2f {
  return vec2f(f32(fine.x - i32(floor(f32(fine.x) / 1280.0)) * 1280), f32(fine.z - i32(floor(f32(fine.z) / 800.0)) * 800));
}
fn reflNightPanePattern(p: vec3f, n: vec3f, fine: vec3i, dist: f32, ci: u32) -> f32 {
  let sideways = abs(n.x) > abs(n.z);
  let u = select(p.x, p.z, sideways) * 0.1;
  let v = p.y * 0.1;
  if (ci >= ${UPPER_WINDOW_CI_MIN}u) {
    return 0.86 + 0.14 * reflSoft(vec2f(u * 0.65 + select(shadeExtra.patPaneS.x, shadeExtra.patPaneS.z, sideways), v * 0.65 + shadeExtra.patPaneS.y), 31u);
  }
  let pxM = max(dist, 1.0) * g.pixel * 0.1;
  let bayPx = 0.75 / max(pxM, 1e-4);
  let detail = smoothstep(4.0, 12.0, bayPx);
  let bx = fract(u / 0.75 + select(shadeExtra.patPane.x, shadeExtra.patPane.z, sideways));
  let by = fract(v / 1.40 + shadeExtra.patPane.y);
  let ex = clamp(1.2 * pxM / 0.75, 0.015, 0.12);
  let ey = clamp(1.2 * pxM / 1.40, 0.010, 0.08);
  let frameX = smoothstep(0.08 - ex, 0.08 + ex, bx) * (1.0 - smoothstep(0.92 - ex, 0.92 + ex, bx));
  let frameY = smoothstep(0.07 - ey, 0.07 + ey, by) * (1.0 - smoothstep(0.93 - ey, 0.93 + ey, by));
  let transom = smoothstep(0.025, 0.055 + ey, abs(by - 0.56));
  let mullions = mix(0.10, 1.0, frameX * frameY * transom);
  let grad = 0.42 + 0.58 * smoothstep(0.06, 0.94, by);
  let shadeV = mix(1.0, mix(0.52, 1.0, step(0.58, reflHash3i(fine >> vec3u(4u), 19u))), step(0.54, by));
  return mix(0.78, mullions * grad * shadeV, detail);
}

// The faces a ray came in by, a bit an axis (x, y, z), and the normal they stand for: one register held across the walk, not three (#2855).
fn reflFacing(rd: vec3f, faces: u32) -> vec3f {
  return -sign(rd) * vec3f((vec3u(faces) >> vec3u(0u, 1u, 2u)) & vec3u(1u));
}
fn reflFaces(at: vec3<bool>) -> u32 {
  return dot(vec3u(at), vec3u(1u, 2u, 4u));
}

// Lean 64-tree octree march for compacted reflection worklist rays (strips 20-VGPR Level copy & leaf persistent regs, #1597).
fn reflMarch(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, eyed: bool) -> Hit {
  var hit: Hit;
  hit.t = -1.0;
  var t = t0;
  var face = 0u;
  var L = level0;
  var have = 0u;
  var held = vec3i(0);
  var entry = 0u; var rootLo = 0u; var rootHi = 0u; var rootChild = 0u;
  var midLo = 0u; var midHi = 0u; var midChild = 0u;
  var lvScale = 1.0;
  var q0 = vec3f(0.0);
  var k = vec3f(0.0);
  var leaveAt = 0.0;
  var fresh = true;
  for (var i = 0u; i < most; i++) {
    var eps = 0.002 / lvScale;
    if (fresh) {
      if (L >= g.levels) { break; }
      let lv = g.level[L];
      lvScale = lv.scale;
      eps = 0.002 / lvScale;
      q0 = (ro - lv.boxMin) * lvScale;
      let inv = 1.0 / rd;
      k = inv / lvScale;
      let a = -q0 * k;
      let b = (lv.boxSize - q0) * k;
      let nearT = min(a, b);
      let farT = max(a, b);
      let comeAt = max(nearT.x, max(nearT.y, nearT.z));
      leaveAt = min(farT.x, min(farT.y, farT.z));
      var roof = lv.roof;
      if (eyed) { roof = lv.roofs[u32(rd.x > 0.0) + 2u * u32(rd.z > 0.0)]; }
      if (rd.y > 0.0) { leaveAt = min(leaveAt, (roof - ro.y) * inv.y); }
      if (rd.y < 0.0 && ro.y > g.sea) { leaveAt = min(leaveAt, (g.sea - ro.y) * inv.y); }
      have = 0u;
      fresh = false;
      if (comeAt > t || leaveAt <= t) { L += select(1u, 2u, rough && L > level0); fresh = true; continue; }
      if (rd.y < 0.0 && ro.y + rd.y * t > roof) {
        let roofT = (roof - ro.y) * inv.y;
        if (roofT < leaveAt) { face = 2u; }
        t = min(roofT, leaveAt) + eps;
      }
    }
    if (t >= leaveAt) { L += select(1u, 2u, rough && L > level0); fresh = true; continue; }
    let q = q0 + rd * lvScale * t;
    let c = clamp(vec3i(floor(q)), vec3i(0), vec3i(g.level[L].boxSize) - 1);
    let moved = c ^ held;
    let apart = u32(moved.x | moved.y | moved.z);
    if (apart >= 64u) { have = 0u; } else if (apart >= 16u) { have = min(have, 1u); } else if (apart >= 4u) { have = min(have, 2u); }
    held = c;
    let width = (wide + spread * t) * lvScale;
    var size = 0;
    var low = c;
    var kind = 0u;
    var leaf = 0u;
    let ahead = max(sign(k), vec3f(0.0));
    if (have == 0u) {
      let kSec = c >> vec3u(6u);
      let lvGrid = levelGrid(L);
      let lvCellY = g.level[L].cells.y;
      let w = wrapSec(vec3u(kSec), g.level[L].wrap, lvGrid);
      let base = levelBase(L);
      let sup = w >> vec3u(2u);
      var roofTop = f32(bitcast<i32>(top[base + levelBlockRoofs(L) + sup.x + (lvGrid.x >> 2u) * sup.z]) - lvCellY);
      var across = 256.0;
      var corner = vec2f((kSec.xz - vec2i(w.xz & vec2u(3u))) * 64);
      if (q.y <= roofTop) {
        roofTop = f32(bitcast<i32>(top[base + levelRoofs(L) + w.x + lvGrid.x * w.z]) - lvCellY);
        across = 64.0;
        corner = vec2f(kSec.xz * 64);
      }
      if (q.y > roofTop) {
        let o = ((corner + ahead.xz * across) - q0.xz) * k.xz;
        let leave = min(o.x, o.y);
        if (q0.y + rd.y * lvScale * leave > roofTop) {
          face = u32(o.x <= leave) | (u32(o.y <= leave) << 2u);
          t = min(max(leave, t), leaveAt) + eps;
          continue;
        }
        let down = (roofTop - q0.y) * k.y;
        if (down > t) {
          // (Four columns may reach past the box's edge, and the ray be under their roof only there: see \`beamMarch\`.)
          if (down < leaveAt) { face = 2u; }
          t = min(down, leaveAt) + eps;
          continue;
        }
      }
      let at = base + levelSlots(L) + 2u * (sup.x + (lvGrid.x >> 2u) * (sup.z + (lvGrid.z >> 2u) * sup.y));
      let supLo = top[at];
      let supHi = top[at + 1u];
      if ((supLo | supHi) == 0u) {
        size = 256;
        low = (kSec - vec3i(w & vec3u(3u))) * 64;
      } else if (!has(supLo, supHi, (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) {
        size = 64;
        low = kSec * 64;
      } else {
        entry = top[base + w.x + lvGrid.x * (w.z + lvGrid.z * w.y)];
        if ((entry & UNIFORM) != 0u) {
          kind = (entry & 0xffffu) | 0x10000u;
          size = 64;
          low = kSec * 64;
        } else {
          let info = pool[entry + 3u];
          let child = pool[entry + 2u];
          let m = meet(vec3f(kSec * 64 + vec3i((vec3u(info) >> vec3u(16u, 20u, 24u)) & vec3u(15u)) * 4), vec3f(kSec * 64 + vec3i(((vec3u(child) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u) * 4), q0, k);
          let enter = max(m.near.x, max(m.near.y, m.near.z));
          if (m.leave <= max(enter, t)) {
            size = 64;
            low = kSec * 64;
          } else if (width > 64.0) {
            kind = (info & 0xffffu) | 0x10000u;
            size = 64;
            low = kSec * 64;
          } else {
            rootLo = pool[entry]; rootHi = pool[entry + 1u]; rootChild = entry + (child & 0xfffffu);
            have = 1u;
            if (enter > t) {
              face = reflFaces(m.near >= vec3f(enter));
              t = enter + eps;
              continue;
            }
          }
        }
      }
    }
    if (have == 1u) {
      let kMid = c >> vec3u(4u);
      let cc = vec3u(kMid) & vec3u(3u);
      let bit = cc.x + 4u * cc.z + 16u * cc.y;
      if (!has(rootLo, rootHi, bit)) {
        size = 16;
        low = kMid * 16;
      } else {
        let node = rootChild + 4u * before(rootLo, rootHi, bit);
        let info = pool[node + 3u];
        let child = pool[node + 2u];
        let m = meet(vec3f(kMid * 16 + vec3i((vec3u(info) >> vec3u(16u, 20u, 24u)) & vec3u(15u))), vec3f(kMid * 16 + vec3i(((vec3u(child) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u)), q0, k);
        let enter = max(m.near.x, max(m.near.y, m.near.z));
        if (m.leave <= max(enter, t)) {
          size = 16;
          low = kMid * 16;
        } else if ((info & UNIFORM) != 0u || width > 16.0) {
          kind = (info & 0xffffu) | 0x10000u;
          size = 16;
          low = kMid * 16;
        } else {
          midLo = pool[node]; midHi = pool[node + 1u]; midChild = entry + (child & 0xfffffu);
          have = 2u;
          if (enter > t) {
            face = reflFaces(m.near >= vec3f(enter));
            t = enter + eps;
            continue;
          }
        }
      }
    }
    var cell = c;
    if (have == 2u && size == 0 && kind == 0u) {
      let kLeaf = c >> vec3u(2u);
      let cc = vec3u(kLeaf) & vec3u(3u);
      let bit = cc.x + 4u * cc.z + 16u * cc.y;
      if (!has(midLo, midHi, bit)) {
        size = 4;
        low = kLeaf * 4;
      } else {
        let node = leafNode(midChild, before(midLo, midHi, bit));
        let info = pool[node + 3u];
        let m = meet(vec3f(kLeaf * 4 + vec3i((vec3u(info) >> vec3u(16u, 18u, 20u)) & vec3u(3u))), vec3f(kLeaf * 4 + vec3i(((vec3u(info) >> vec3u(22u, 24u, 26u)) & vec3u(3u)) + 1u)), q0, k);
        let enter = max(m.near.x, max(m.near.y, m.near.z));
        if (m.leave <= max(enter, t)) {
          size = 4;
          low = kLeaf * 4;
        } else if ((info & UNIFORM) != 0u || width > 4.0) {
          kind = (info & 0xffffu) | 0x10000u;
          size = 4;
          low = kLeaf * 4;
        } else {
          if (enter > t) {
            face = reflFaces(m.near >= vec3f(enter));
            t = enter + eps;
            if (t >= leaveAt) { continue; }
            cell = clamp(vec3i(floor(q0 + rd * lvScale * t)), kLeaf * 4, kLeaf * 4 + 3);
          }
          let leafLo = pool[node];
          let leafHi = pool[node + 1u];
          var side = ((vec3f(cell) + ahead) - q0) * k;
          // The cell in its brick, a byte an axis (x, z, y). A step off the brick on any side sets one of the bits 0xfcfcfc.
          let inLeaf = vec3u(cell) & vec3u(3u);
          var at = inLeaf.x | (inLeaf.z << 8u) | (inLeaf.y << 16u);
          loop {
            let lbit = (at | (at >> 6u) | (at >> 12u)) & 63u;
            if (has(leafLo, leafHi, lbit)) {
              // Which kind it is, is read once the walk is over.
              leaf = node;
              kind = 0x10000u;
              cell = kLeaf * 4 + vec3i((vec3u(at) >> vec3u(0u, 16u, 8u)) & vec3u(3u));
              break;
            }
            if (side.x <= side.y && side.x <= side.z) {
              t = side.x; side.x += abs(k.x); at += select(0xffffffffu, 1u, k.x > 0.0); face = 1u;
            } else if (side.y <= side.z) {
              t = side.y; side.y += abs(k.y); at += select(0xffff0000u, 0x10000u, k.y > 0.0); face = 2u;
            } else {
              t = side.z; side.z += abs(k.z); at += select(0xffffff00u, 0x100u, k.z > 0.0); face = 4u;
            }
            if ((at & 0xfcfcfcu) != 0u) { break; }
          }
          if (kind == 0u) { t += eps; continue; }
        }
      }
    }
    if (kind != 0u) {
      hit.t = t;
      hit.kind = kind & 0xffffu;
      if (leaf != 0u) { let lc = vec3u(cell) & vec3u(3u); hit.kind = pagedKind(leaf, lc.x + 4u * lc.z + 16u * lc.y); }
      hit.n = reflFacing(rd, face);
      hit.level = L;
      hit.cell = cell + g.level[L].cells;
      break;
    }
    let out = ((vec3f(low) + ahead * f32(size)) - q0) * k;
    let next = min(out.x, min(out.y, out.z));
    face = reflFaces(out <= vec3f(next));
    t = min(max(next, t), leaveAt) + eps;
  }
  if (hit.t < 0.0) {
    hit.level = min(L, g.levels - 1u);
    hit.left = L >= g.levels;
  }
  return hit;
}
${world.options.bricks ? fine.FINER + fine.FINE : ''}
fn reflTrace(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, eyed: bool) -> Hit {
  ${marchedRefl}
  if (rd.y >= 0.0 || ro.y <= g.sea) { return hit; }
  let t = (g.sea - ro.y) / rd.y;
  if (hit.t >= 0.0 && hit.t <= t) { return hit; }
  let p = ro + rd * t;
  var L = g.levels;
  for (var k = level0; k < g.levels; k++) {
    let q = (p.xz - g.level[k].boxMin.xz) * g.level[k].scale;
    if (all(q >= vec2f(0.0)) && all(q < g.level[k].boxSize.xz)) { L = k; break; }
  }
  if (L == g.levels || (hit.t < 0.0 && !hit.left)) { return hit; }
  let lv = g.level[L];
  hit.t = t;
  hit.kind = 5u;
  hit.n = vec3f(0.0, 1.0, 0.0);
  hit.level = L;
  hit.cell = vec3i(floor((p - lv.boxMin) * lv.scale - vec3f(0.0, 0.5, 0.0))) + lv.cells;
  return hit;
}

// Window lighting stays in the hit. Its daylight coating lives on the brick.
fn reflAlbedo(hit: Hit) -> vec3f {
  let stuff = hit.kind & 15u;
  let ci = (hit.kind >> 8u) & 255u;
  if (stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u) {
    if (ci >= ${WINDOW_UNLIT_CI}u) {
      let attr = pagedSurfaceAt(hit.cell - g.level[hit.level].cells, hit.level);
      if (((attr >> 16u) & 15u) == 11u && paneHasColour(ci, attr)) { return pagedAlbedoLinear(attr); }
    }
  } else if (ci != 0u) { return looks.palette[ci].rgb; }
  return looks.material[stuff].colour;
}

// given: how much of the local lights its caller adds (span-light.ts).
fn reflLitHit(ro: vec3f, rd: vec3f, hit: Hit, albedo: vec3f, shadows: u32, given: f32) -> vec3f {
  let stuff = hit.kind & 15u;
  let m = looks.material[stuff];
  let p = ro + rd * hit.t;
  var n = hit.n;
  if (dot(n, n) < 0.5) { n = -rd; }
  let ci = (hit.kind >> 8u) & 255u;
  var direct = max(dot(n, g.sun), 0.0);
  if (shadows > 0u && direct > 0.0 && g.sunMaps != 0u) {
    let sunny = sunlit(p, n, hit.level);
    if (sunny >= 0.0) { direct *= sunny; }
  }
  let isSign = stuff == 15u && ci != 46u;
  let surfRough = select(m.rough, min(m.rough, 0.22), (hit.kind & 128u) != 0u);
  let surfMet = select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((hit.kind & 128u) != 0u) || ci == 0u));
  // Style C street glow (#1117 round 4), as the march's own cells take it, so a wall and its reflection agree; the rain
  // night's lit-room spill (round 5) at its mean over the rooms (about 0.29 of them lit, at 0.68 on average, over 0.7 of the storey).
  nightGlowW = ${nightGlowAtWgsl('p', 10 * (1 << (world.options.fine ?? 0)), '0.14')};
  var col = shadePbr(albedo, n, rd, g.sun, direct, 1.0, surfRough, select(m.glow, 0.0, isSign), surfMet); nightGlowW = vec2f(0.0);
  if (NIGHT && g.weather.z > 0.0) {
    let dark = g.weather.z;
    // Distance-capped near-field proximity (0 beyond 320 cells = 32 m) for night HDR reflection headroom & local spill (#2095).
    let nearField = select(0.0, 1.0 - smoothstep(140.0, 320.0, hit.t), hit.t < 320.0);
    // Lift night neon signs & streetlamp HDR headroom so car clearcoat reflections via envProbeTex retain crisp ribbons after mip prefiltering.
    if (isSign) {
      let satSign = max(albedo + (albedo - vec3f(dot(albedo, vec3f(0.333)))) * 5.0, vec3f(0.0));
      col += satSign * (4.8 + 2.8 * nearField) * dark;
    }
    if (stuff == 15u && !isSign) { col += vec3f(1.0, 0.85, 0.60) * (14.5 + 7.5 * nearField) * dark; }
    let fine = hit.cell * i32(1u << hit.level);
    let blk = reflInBlock(fine);
    let lot = (blk.x >= 140.0 && blk.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'};
    if (windowGlass(hit.kind) && lot) {
      let wg = reflWindowGlow(ci, fine);
      let paneMod = reflNightPanePattern(p, n, fine, hit.t, ci);
      col += wg.tint * wg.power * dark * PANE_LIGHT * paneMod * (1.0 + 0.40 * nearField);
    }
    let own = landmarkLight(p, max(hit.t, 1.0) * g.pixel * 0.1);
    col += (own + landmarkLamp(p)) * clamp(dark * 3.0, 0.0, 1.0) + spanLight(p, n, albedo, given) * clamp(dark * 1.25, 0.0, 1.0);
    // Distance-capped (< 32 m) near-field night neon blade wash + wet-street streetlamp spill using Globals-bound data
    // (localLights @group(1) @binding(16) is intentionally omitted from envProbeLayout1; cs_refl_trace adds evalLocalLights separately).
    if (hit.t < 320.0) {
      col += neonLight(p, n, rd, albedo, surfRough) * (dark * nearField * 1.45);
      let isStreet = n.y > 0.65 && (stuff == 6u || stuff == 7u || stuff == 14u);
      if (isStreet) {
        let wetAmt = clamp(g.weather.y, 0.0, 1.0);
        // Exact power-of-2 world wrap matching reflSoft's 2048-cell lattice (12.8 m & 6.4 m scales, zero anchor-hop seams).
        let streetP = vec2f(fine.xz & vec2i(262143)) * 0.0078125;
        let fineP = vec2f(fine.xz & vec2i(131071)) * 0.015625;
        let poolNoise = reflSoft(streetP, 41u);
        let lampPool = smoothstep(0.32, 0.82, poolNoise);
        let streetSpill = vec3f(1.0, 0.72, 0.36) * (0.28 + 0.85 * lampPool) * (0.32 + 0.95 * wetAmt);
        // Wet night streets catch subtle urban neon / taillight specular glint reflected into car lower flanks via envProbeTex.
        let urbanMix = smoothstep(0.35, 0.75, reflSoft(fineP + vec2f(7.3, 4.1), 53u));
        let wetSpecGlint = mix(vec3f(0.20, 0.58, 0.95), vec3f(0.95, 0.12, 0.18), urbanMix) * (wetAmt * smoothstep(0.55, 0.90, poolNoise) * 0.55);
        col += (albedo * streetSpill + wetSpecGlint) * (dark * nearField);
      }
    }
  }
  return col;
}

fn reflRayAt(fpx: vec2u) -> vec3f {
  let at = vec2f(fpx) + vec2f(0.5) + shadeExtra.jitter.xy;
  let uv = (at / g.res) * 2.0 - 1.0;
  let rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  return select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
}

fn bayerSubOffset(idx: u32) -> vec2u {
  let k = idx & 3u;
  if (k == 0u) { return vec2u(0u, 0u); }
  if (k == 1u) { return vec2u(1u, 1u); }
  if (k == 2u) { return vec2u(1u, 0u); }
  return vec2u(0u, 1u);
}

const HALF_GBUF_NEAR = 1.0;
// rp.state.w bits: which of its two jobs cs_refl_classify does this frame.
const SURFACE_HALF_GBUF = 1u;
const SURFACE_REFL = 2u;
// rp.tileInfo.w bits: 16x16 disjoint shade-class tile lists (#2646, slice S5).
const SURFACE_TILE_LISTS = 1u;
const SURFACE_TILE_MIRRORS = 2u;

struct HalfGbufEncoded {
  geom: vec4f,
  velocity: vec4f,
  material: vec4f,
  albedo: vec4f,
  // Reversed-Z: 0 on sky.
  depth: f32,
}

// Single-exit half-res G-buffer encoder matching fs_half_gbuf in march-trace/gbuffer.ts (#2646).
fn encodeHalfGbuf(fpx: vec2u, v0: vec4u, v1: vec4f) -> HalfGbufEncoded {
  var res = HalfGbufEncoded(
    vec4f(0.0),
    vec4f(0.0),
    vec4f(0.9, 0.0, 0.0, 0.0),
    vec4f(1.0, 1.0, 1.0, 0.0),
    0.0,
  );
  if (v1.x >= 0.0) {
    let jitUV = (vec2f(fpx) + vec2f(0.5) + shadeExtra.jitter.xy) / g.res;
    let uv = jitUV * 2.0 - 1.0;
    let rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
    let linZ = max(v1.x * dot(rd, g.forward), HALF_GBUF_NEAR);

    let kind = v0.w & 0xffffu;
    let stuff = kind & 15u;
    let ci = (kind >> 8u) & 255u;
    var n = surfaceNormal(v0.w, v1.z);
    if (dot(n, n) < 0.5) { n = -rd; }
    if (!refinedWall(v0.w, v1.z) && abs(n.y) < 0.5) {
      let kerbLip = stuff == 7u && v1.z <= -5.0;
      if (stuff == 1u || stuff == 3u || stuff == 4u || stuff == 6u || kerbLip) {
        n = vec3f(0.0, 1.0, 0.0);
      } else if (stuff == 7u && fpx.y > 0u) {
        let above = textureLoad(vis0Tex, vec2i(i32(fpx.x), i32(fpx.y) - 1), 0);
        if (((above.w >> 20u) & 7u) == 3u && above.y == v0.y) {
          n = vec3f(0.0, 1.0, 0.0);
        }
      }
    }

    var vel = vec2f(0.0);
    if (shadeExtra.info.x >= 0.5) {
      let prevClip = shadeExtra.prevViewProj * vec4f(g.eye + rd * v1.x, 1.0);
      if (prevClip.w <= 1e-4) {
        vel = vec2f(2.0, 2.0);
      } else {
        let prevNdc = prevClip.xy / prevClip.w;
        let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
        vel = prevUV - jitUV;
      }
    }

    let m = looks.material[stuff];
    let surfRough = select(m.rough, min(m.rough, 0.22), (kind & 128u) != 0u);
    let surfMet = select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((kind & 128u) != 0u) || ci == 0u));
    let wetSurf = select(0.0, 1.0, (stuff == 6u || stuff == 7u) && n.y > 0.5);
    let surfTagNorm = f32(visSurfTag(v0, true)) / 255.0;
    let lodLevel = (v0.w >> 16u) & 15u;
    let lodCodeNorm = f32(min(lodLevel + 1u, 16u)) / 255.0;
    var baseAlb = m.colour;
    if (ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u)) { baseAlb = looks.palette[ci].rgb; }
    baseAlb = clamp(baseAlb, vec3f(0.04), vec3f(1.0));
    res = HalfGbufEncoded(
      vec4f(n, min(linZ, 65000.0)),
      vec4f(vel, 0.0, 0.0),
      vec4f(surfRough, surfMet, wetSurf, surfTagNorm),
      vec4f(baseAlb, lodCodeNorm),
      clamp(HALF_GBUF_NEAR / linZ, 0.0, 1.0),
    );
  }
  return res;
}

// Single-exit v0.w pre-check (#2646, Cut D): true whenever classifyPixel can possibly return hitRefl == true,
// letting cs_refl_classify and cs_refl_denoise skip vis1Tex loads on matte and sky subpixels with 0.00e+0 drift.
fn maybeReflectivePacked(packed: u32, wetFrame: bool) -> bool {
  let rawStuff = packed & 15u;
  let faceIdx = (packed >> 20u) & 7u;
  let isGlass = windowGlass(packed);
  let maybeWater = rawStuff == 5u && faceIdx == 3u;
  let maybeWet = wetFrame && canWet(rawStuff, faceIdx);
  let maybeSpec = ((packed & 128u) != 0u && !glassStock(packed) && rawStuff != 13u) || rawStuff == 12u;
  return isGlass || maybeWater || maybeWet || maybeSpec;
}

struct ReflClass { hitRefl: bool, isWater: bool, isGlass: bool, isWetTop: bool, isRoughSpec: bool, effRough: f32 }

// Single-exit classifier shared by cs_refl_classify, cs_refl_trace, and cs_refl_denoise.
fn classifyPixel(fpx: vec2u, v0: vec4u, v1: vec4f, checkRainSky: bool) -> ReflClass {
  var res = ReflClass(false, false, false, false, false, 0.9);
  let packed = v0.w;
  let hitValid = ((packed >> 23u) & 1u) != 0u;
  if (hitValid && v1.x >= 0.0) {
    let faceIdx = (packed >> 20u) & 7u;
    let rawStuff = packed & 15u;
    let polished = (packed & 128u) != 0u && !glassStock(packed) && (packed & 15u) != 13u;
    let isGlass = windowGlass(packed);
    let maybeWater = rawStuff == 5u && faceIdx == 3u;
    // A raw water top already enters through maybeWater. A seawall becomes paving below.
    let maybeWet = shadeExtra.skyReflect.w >= 0.0 && g.weather.y > 0.01 && canWet(rawStuff, faceIdx) && v1.x < 3200.0;
    let maybeSpec = polished || (rawStuff == 12u && v1.x < 2400.0);
    // Reject matte non-reflective pixels before computing reflRayAt (avoids normalize/rsqrt on ~85% of dry SF pixels, #1597).
    if (isGlass || maybeWater || maybeWet || maybeSpec) {
      let level = (packed >> 16u) & 15u;
      let scale = g.level[level].scale;
      let across = 1.0 / (scale * max(v1.x, 1.0) * g.pixel);
      if (isGlass) {
        if (across >= PANE_ASK) { res = ReflClass(true, false, true, false, false, 0.045); }
      } else {
        let rd = reflRayAt(fpx);
        let p = g.eye + rd * v1.x;
        let seawallWater = rawStuff == 5u && (faceIdx != 3u || !waterFace(packed, p.y - g.sea));
        let stuff = select(rawStuff, 7u, seawallWater);
        let isWater = stuff == 5u && faceIdx == 3u && waterFace(packed, p.y - g.sea);
        let isWetTop = shadeExtra.skyReflect.w >= 0.0 && !isWater && g.weather.y > 0.01 && canWet(stuff, faceIdx) && across >= 1.2 && v1.x < 3200.0;
        let isRoughSpec = !isWater && (polished || (stuff == 12u && v1.x < 2400.0)) && across >= 2.0;
        if (isWater && v1.x < select(6000.0, ${wgslF32(BAY_WATER_REFL.askEnd)}, shadeExtra.skyReflect.y > 0.001)) {
          res = ReflClass(true, true, false, false, false, 0.06);
        } else if (isWetTop || isRoughSpec) {
          let m = looks.material[stuff];
          let baseR = select(m.rough, min(m.rough, 0.22), polished);
          if (isRoughSpec) { res = ReflClass(true, false, false, false, true, baseR); }
          if (isWetTop) {
            let mode = select(WET_DENOISE, WET_CLASSIFY, checkRainSky);
            let wp = surfaceWet(p, vec3f(0.0, 1.0, 0.0), packed, stuff, v1.yz, across, baseR, mode, 0.0);
            if (wp.localWet > 0.01) { res = ReflClass(true, false, false, true, isRoughSpec, wp.rough); }
          }
        }
      }
    }
  }
  return res;
}

// Stage 1: Half-res 2x2 Bayer reflection classifier + workgroup atomic compaction into indirect worklist,
// half-res G-buffer from subpixel 0, and 16x16 disjoint shade-class tile lists (#2646 slice S5, #2855).
// Each 8x8 workgroup of half-res threads spans one exact 16x16 full-res tile (workgroup_id.xy).
// With SURFACE_REFL off nothing is picked, so the reflection worklist is left alone.
@compute @workgroup_size(8, 8, 1)
fn cs_refl_classify(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_index) lidx: u32,
) {
  let hpx = gid.xy;
  let inBounds = hpx.x < rp.dims.z && hpx.y < rp.dims.w;
  let emitTiles = EMIT_TILE_LISTS && (rp.tileInfo.w & SURFACE_TILE_LISTS) != 0u;
  let tileMirrors = (rp.tileInfo.w & SURFACE_TILE_MIRRORS) != 0u;
  if (lidx == 0u) {
    atomicStore(&wgReflCount, 0u);
    if (emitTiles) {
      atomicStore(&wgTileMask, 0u);
    }
  }
  workgroupBarrier();

  var picked = false;
  var pickedSub = 0u;
  var localClassMask = 0u;
  if (inBounds) {
    let bayerStart = rp.state.x & 3u;
    let maxFull = vec2u(rp.dims.x - 1u, rp.dims.y - 1u);
    let doHalfGbuf = (rp.state.w & SURFACE_HALF_GBUF) != 0u;
    let wetFrame = shadeExtra.skyReflect.w >= 0.0 && g.weather.y > 0.01;
    var haveSub0 = false;
    var sub0V0 = vec4u(0u);
    var sub0V1 = vec4f(-1.0, 0.0, 0.0, 0.0);
    var loadedSubs = 0u;
    if ((rp.state.w & SURFACE_REFL) != 0u) {
      var testedSubs = 0u;
      for (var s = 0u; s < 4u; s++) {
        let sub = (bayerStart + s) & 3u;
        let subOff = bayerSubOffset(sub);
        let rawPx = hpx * 2u + subOff;
        let inX = rawPx.x < rp.dims.x;
        let inY = rawPx.y < rp.dims.y;
        let rawIn = inX && inY;
        // Out-of-bounds right/bottom odd-edge pixels clamp onto an earlier subpixel in this same 2x2 block:
        // skip duplicate vis0/vis1 loads once that aliased subpixel has already been tested non-reflective.
        let effX = select(0u, subOff.x, inX);
        let effY = select(0u, subOff.y, inY);
        let effSub = select(select(0u, 3u, effY != 0u), select(2u, 1u, effY != 0u), effX != 0u);
        if (!rawIn && (testedSubs & (1u << effSub)) != 0u) {
          if (emitTiles) { loadedSubs |= 1u << sub; }
          continue;
        }
        testedSubs |= 1u << effSub;
        let fpx = min(rawPx, maxFull);
        let v0 = textureLoad(vis0Tex, vec2i(fpx), 0);
        let packed = v0.w;
        let hitValid = ((packed >> 23u) & 1u) != 0u;
        let needReflV1 = hitValid && maybeReflectivePacked(packed, wetFrame);
        let needPaneV1 = emitTiles && rawIn && tileMirrors && ((packed >> 24u) & 1u) != 0u;
        let needGbufV1 = doHalfGbuf && sub == 0u && hitValid;
        let needV1 = needReflV1 || needPaneV1 || needGbufV1;
        var v1 = vec4f(-1.0, 0.0, 0.0, 0.0);
        if (needV1) {
          v1 = textureLoad(vis1Tex, vec2i(fpx), 0);
        }
        if (emitTiles) {
          loadedSubs |= 1u << sub;
          if (rawIn) {
            let paneMet = needPaneV1 && v1.y >= 0.0;
            let hitT = select(select(-1.0, 1.0, hitValid), v1.x, needV1);
            localClassMask |= 1u << shadeTileClassOf(packed, hitT, paneMet);
          }
        }
        if (sub == 0u) {
          haveSub0 = true;
          if (doHalfGbuf) {
            sub0V0 = v0;
            sub0V1 = v1;
          }
        }
        if (needReflV1) {
          let cls = classifyPixel(fpx, v0, v1, true);
          if (cls.hitRefl) {
            picked = true;
            pickedSub = sub;
            break;
          }
        }
      }
    }
    if ((rp.state.w & SURFACE_HALF_GBUF) != 0u) {
      let fpx0 = min(hpx * 2u, maxFull);
      if (!haveSub0) {
        sub0V0 = textureLoad(vis0Tex, vec2i(fpx0), 0);
        let hitValid0 = ((sub0V0.w >> 23u) & 1u) != 0u;
        let needPane0 = emitTiles && tileMirrors && ((sub0V0.w >> 24u) & 1u) != 0u;
        if (hitValid0 || needPane0) {
          sub0V1 = textureLoad(vis1Tex, vec2i(fpx0), 0);
        }
        if (emitTiles) {
          loadedSubs |= 1u;
          let paneMet0 = needPane0 && sub0V1.y >= 0.0;
          localClassMask |= 1u << shadeTileClassOf(sub0V0.w, sub0V1.x, paneMet0);
        }
      }
      let hg = encodeHalfGbuf(fpx0, sub0V0, sub0V1);
      textureStore(halfGeomOut, vec2i(hpx), hg.geom);
      textureStore(halfVelOut, vec2i(hpx), hg.velocity);
      textureStore(halfMatAlbedoOut, vec2i(hpx), 0, hg.material);
      textureStore(halfMatAlbedoOut, vec2i(hpx), 1, hg.albedo);
      textureStore(halfDepthOut, vec2i(hpx), vec4f(hg.depth, 0.0, 0.0, 0.0));
    }
    if (emitTiles && loadedSubs != 15u) {
      // Early out when this 2x2 block already forces bucket 0 (any CLASS_CLEAR pixel, or any solid mix outside pure / wall+surveyed).
      let initSolid = localClassMask & ~(1u << CLASS_SKY);
      let canBePure = (localClassMask & (1u << CLASS_CLEAR)) == 0u
        && (countOneBits(initSolid) <= 1u || (initSolid & ~WALL_SURVEYED_MASK) == 0u);
      if (canBePure) {
        for (var sub = 0u; sub < 4u; sub++) {
          if ((loadedSubs & (1u << sub)) != 0u) { continue; }
          let rawPx = hpx * 2u + bayerSubOffset(sub);
          if (rawPx.x < rp.dims.x && rawPx.y < rp.dims.y) {
            let v0 = textureLoad(vis0Tex, vec2i(rawPx), 0);
            let hitValid = ((v0.w >> 23u) & 1u) != 0u;
            let paneMet = tileMirrors && ((v0.w >> 24u) & 1u) != 0u;
            localClassMask |= 1u << shadeTileClassOf(v0.w, select(-1.0, 1.0, hitValid), paneMet);
            let curSolid = localClassMask & ~(1u << CLASS_SKY);
            if ((localClassMask & (1u << CLASS_CLEAR)) != 0u
                || (countOneBits(curSolid) > 1u && (curSolid & ~WALL_SURVEYED_MASK) != 0u)) {
              break;
            }
          }
        }
      }
    }
  }

  var localSlot = 0u;
  if (picked) {
    localSlot = atomicAdd(&wgReflCount, 1u);
  }
  if (emitTiles && localClassMask != 0u) {
    atomicOr(&wgTileMask, localClassMask);
  }
  workgroupBarrier();

  if (lidx == 0u) {
    let n = atomicLoad(&wgReflCount);
    if (n > 0u) {
      let base = atomicAdd(&reflArgsRW.count, n);
      wgReflBase = base;
      let totalWg = (base + n + 63u) >> 6u;
      if (totalWg <= REFL_WG_X) {
        atomicMax(&reflArgsRW.wgX, totalWg);
      } else {
        atomicMax(&reflArgsRW.wgX, REFL_WG_X);
        atomicMax(&reflArgsRW.wgY, (totalWg + REFL_WG_X - 1u) >> 15u);
      }
    } else {
      wgReflBase = 0u;
    }
    if (emitTiles && wid.x < rp.tileInfo.x && wid.y < rp.tileInfo.y) {
      let tileMask = atomicLoad(&wgTileMask);
      let gridIdx = wid.y * rp.tileInfo.x + wid.x;
      if (gridIdx < arrayLength(&tileGridRW)) {
        tileGridRW[gridIdx] = select(CLASS_ALL, shadeTileBucketOfMask(tileMask), tileMask != 0u);
      }
    }
  }
  workgroupBarrier();

  if (picked) {
    let outIdx = wgReflBase + localSlot;
    if (outIdx < arrayLength(&reflListRW)) {
      reflListRW[outIdx] = (hpx.x & 0xfffu) | ((hpx.y & 0xfffu) << 12u) | ((pickedSub & 3u) << 24u);
    }
  }
}

// Stage 1b (#2646 slice S7b / Cut D, #2855): single-workgroup scanline horizontal row-span coalescer.
// Runs right after cs_refl_classify in the same compute pass (1 workgroup of 256 row threads = up to 4096 px tall).
// Scans each row of tileGridRW[ty * cols + tx] once in a flat loop, caching packed (tx0, spanLen, bucket) runs in
// workgroup shared memory (wgRowSpans + wgSpanRows = 15,360 B <= 16 KiB) with an exact flat-rescan fallback when
// a row exceeds its per-row cache cap, emitting strict top-to-bottom left-to-right spans into tileListsRW + tileArgsRW[0..5].
@compute @workgroup_size(256, 1, 1)
fn cs_shade_tile_spans(@builtin(local_invocation_index) lidx: u32) {
  let cols = rp.tileInfo.x;
  let rows = rp.tileInfo.y;
  let stride = rp.tileInfo.z;
  let gridLen = arrayLength(&tileGridRW);
  let listLen = arrayLength(&tileListsRW);
  let valid = cols > 0u && cols <= SHADE_TILE_MAX_COLS && rows > 0u && rows <= SHADE_TILE_SPAN_MAX_ROWS && stride > 0u;

  var c0 = 0u;
  var c1 = 0u;
  var c2 = 0u;
  var c3 = 0u;
  var c4 = 0u;
  var c5 = 0u;
  var rowTotal = 0u;
  var rowCap = 0u;
  if (valid && lidx < rows) {
    let rawRowCap = SHADE_TILE_SPAN_CACHE / rows;
    // Keep per-row stride odd so consecutive row threads hit distinct 32-bank shared-memory banks.
    rowCap = select(rawRowCap, rawRowCap - 1u, (rawRowCap & 1u) == 0u && rawRowCap > 1u);
    let cacheBase = lidx * rowCap;
    let rowBase = lidx * cols;
    let raw0 = select(0u, tileGridRW[rowBase], rowBase < gridLen);
    var curB = select(raw0, 0u, raw0 >= SHADE_TILE_BUCKETS);
    var tx0 = 0u;
    for (var tx = 1u; tx <= cols; tx++) {
      var nextB = SHADE_TILE_BUCKETS;
      if (tx < cols) {
        let idxN = rowBase + tx;
        let rawN = select(0u, tileGridRW[idxN], idxN < gridLen);
        nextB = select(rawN, 0u, rawN >= SHADE_TILE_BUCKETS);
      }
      if (nextB != curB) {
        let spanLen = tx - tx0;
        if (rowTotal < rowCap) {
          wgRowSpans[cacheBase + rowTotal] = (tx0 & 1023u) | (((spanLen - 1u) & 1023u) << 10u) | (curB << 20u);
        }
        rowTotal += 1u;
        if (curB == 0u) { c0 += 1u; }
        else if (curB == 1u) { c1 += 1u; }
        else if (curB == 2u) { c2 += 1u; }
        else if (curB == 3u) { c3 += 1u; }
        else if (curB == 4u) { c4 += 1u; }
        else { c5 += 1u; }
        curB = nextB;
        tx0 = tx;
      }
    }
  }
  wgSpanRows[lidx] = c0;
  wgSpanRows[256u + lidx] = c1;
  wgSpanRows[512u + lidx] = c2;
  wgSpanRows[768u + lidx] = c3;
  wgSpanRows[1024u + lidx] = c4;
  wgSpanRows[1280u + lidx] = c5;
  workgroupBarrier();

  if (lidx < SHADE_TILE_BUCKETS) {
    let bBase = lidx * 256u;
    var sum = 0u;
    if (valid) {
      for (var r = 0u; r < rows; r++) {
        let cnt = wgSpanRows[bBase + r];
        wgSpanRows[bBase + r] = sum;
        sum += cnt;
      }
    }
    tileArgsRW[lidx].vertexCount = SHADE_TILE_DRAW_VERTICES;
    tileArgsRW[lidx].instanceCount = min(sum, stride);
    tileArgsRW[lidx].firstVertex = 0u;
    tileArgsRW[lidx].firstInstance = 0u;
  }
  workgroupBarrier();

  if (valid && lidx < rows) {
    var o0 = wgSpanRows[lidx];
    var o1 = wgSpanRows[256u + lidx];
    var o2 = wgSpanRows[512u + lidx];
    var o3 = wgSpanRows[768u + lidx];
    var o4 = wgSpanRows[1024u + lidx];
    var o5 = wgSpanRows[1280u + lidx];
    if (rowTotal <= rowCap) {
      let cacheBase = lidx * rowCap;
      for (var k = 0u; k < rowTotal; k++) {
        let entry = wgRowSpans[cacheBase + k];
        let b = entry >> 20u;
        let tx0 = entry & 1023u;
        let spanLen = ((entry >> 10u) & 1023u) + 1u;
        var slot = 0u;
        if (b == 0u) { slot = o0; o0 += 1u; }
        else if (b == 1u) { slot = o1; o1 += 1u; }
        else if (b == 2u) { slot = o2; o2 += 1u; }
        else if (b == 3u) { slot = o3; o3 += 1u; }
        else if (b == 4u) { slot = o4; o4 += 1u; }
        else { slot = o5; o5 += 1u; }
        let outIdx = b * stride + slot;
        if (slot < stride && outIdx < listLen) {
          tileListsRW[outIdx] = packShadeTileSpan(tx0, spanLen, lidx);
        }
      }
    } else {
      let rowBase = lidx * cols;
      let raw0 = select(0u, tileGridRW[rowBase], rowBase < gridLen);
      var curB = select(raw0, 0u, raw0 >= SHADE_TILE_BUCKETS);
      var tx0 = 0u;
      for (var tx = 1u; tx <= cols; tx++) {
        var nextB = SHADE_TILE_BUCKETS;
        if (tx < cols) {
          let idxN = rowBase + tx;
          let rawN = select(0u, tileGridRW[idxN], idxN < gridLen);
          nextB = select(rawN, 0u, rawN >= SHADE_TILE_BUCKETS);
        }
        if (nextB != curB) {
          let spanLen = tx - tx0;
          var slot = 0u;
          if (curB == 0u) { slot = o0; o0 += 1u; }
          else if (curB == 1u) { slot = o1; o1 += 1u; }
          else if (curB == 2u) { slot = o2; o2 += 1u; }
          else if (curB == 3u) { slot = o3; o3 += 1u; }
          else if (curB == 4u) { slot = o4; o4 += 1u; }
          else { slot = o5; o5 += 1u; }
          let outIdx = curB * stride + slot;
          if (slot < stride && outIdx < listLen) {
            tileListsRW[outIdx] = packShadeTileSpan(tx0, spanLen, lidx);
          }
          curB = nextB;
          tx0 = tx;
        }
      }
    }
  }
}

// The sky along a traced ray: whitened for paint and glass, the Bay's own over open water (#1159).
fn reflSkySeen(dir: vec3f, isWater: bool) -> vec3f {
  let waterDayR = select(0.0, shadeExtra.skyReflect.y * clamp(g.day * 1.4, 0.0, 1.0), isWater);
  var sky = vec3f(0.0);
  if (waterDayR < 0.999) { sky = reflSky(dir, select(1.0, 0.38, shadeExtra.atmoInfo.y > 0.5)); }
  if (waterDayR > 0.001) {
    sky = mix(sky, max(reflSkyWaterBasePhys(dir), vec3f(0.0)), select(waterDayR, 1.0, waterDayR >= 0.999));
  }
  return sky;
}

// Stage 2: Indirect compacted reflection trace — only full warps of reflective/wet/rough-GGX tiles trace secondary rays.
@compute @workgroup_size(64, 1, 1)
fn cs_refl_trace(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.y * (REFL_WG_X * 64u) + gid.x;
  if (idx >= reflArgsRO.count) { return; }
  let packedItem = reflListRO[idx];
  let hpx = vec2u(packedItem & 0xfffu, (packedItem >> 12u) & 0xfffu);
  let sub = (packedItem >> 24u) & 3u;
  let maxFull = vec2u(rp.dims.x - 1u, rp.dims.y - 1u);
  let fpx = min(hpx * 2u + bayerSubOffset(sub), maxFull);
  let v0 = textureLoad(vis0Tex, vec2i(fpx), 0);
  let v1 = textureLoad(vis1Tex, vec2i(fpx), 0);
  let packed = v0.w;
  if (((packed >> 23u) & 1u) == 0u || v1.x < 0.0) {
    textureStore(reflRawOut, vec2i(hpx), vec4f(0.0, 0.0, 0.0, -1.0));
    return;
  }
  let rd = reflRayAt(fpx);
  let p = g.eye + rd * v1.x;
  let level = (packed >> 16u) & 15u;
  let faceIdx = (packed >> 20u) & 7u;
  let rawStuff = packed & 15u;
  let seawallWater = rawStuff == 5u && (faceIdx != 3u || !waterFace(packed, p.y - g.sea));
  let stuff = select(rawStuff, 7u, seawallWater);
  let scale = g.level[level].scale;
  let wide = 1.0 / (scale * max(v1.x, 1.0) * g.pixel);
  var n = surfaceNormal(packed, v1.z);
  if (dot(n, n) < 0.5) { n = -rd; }
  let polished = (packed & 128u) != 0u && !glassStock(packed) && (packed & 15u) != 13u;
  let isWater = stuff == 5u && faceIdx == 3u && waterFace(packed, p.y - g.sea);
  let isGlass = windowGlass(packed);

  var wetNight = 0.0;
  var effRough = looks.material[stuff].rough;
  if (polished) { effRough = min(effRough, 0.22); }
  if (isGlass) { effRough = 0.045; }
  else if (isWater) {
    effRough = 0.06;
    if (shadeExtra.skyReflect.y > 0.001) {
      n = stillWater(packed, evalStyleCWater(p, n, v1.x).normal);
    } else {
      let ripple = vec2f(noise2(p.xz * 0.11 + shadeExtra.patWater0.xy), noise2(p.zx * 0.13 + shadeExtra.patWater0.zw)) - vec2f(0.5)
        + (vec2f(noise2(p.xz * 0.37 + shadeExtra.patWater1.xy), noise2(p.zx * 0.41 + shadeExtra.patWater1.zw)) - vec2f(0.5)) * 0.5;
      n = stillWater(packed, normalize(n + vec3f(ripple.x, 0.0, ripple.y) * 0.16 * clamp(600.0 / max(v1.x, 1.0), 0.0, 1.0)));
    }
  } else if (g.weather.y > 0.01 && canWet(stuff, faceIdx)) {
    let wp = surfaceWet(p, n, packed, stuff, v1.yz, wide, effRough, WET_TRACE, 0.0);
    n = wp.rippleN;
    wetNight = wp.night;
    effRough = wp.rough;
  }

  var back = ggxSampleDir(rd, n, effRough, hpx, rp.state.x);
  if (isWater && back.y < 0.02) { back = normalize(vec3f(back.x, 0.02, back.z)); }
  var safe = select(back, vec3f(0.00001), abs(back) < vec3f(0.00001));
  if (isWater) {
    safe = vec3f(abs(safe.x) * select(-1.0, 1.0, rd.x > 0.0), safe.y, abs(safe.z) * select(-1.0, 1.0, rd.z > 0.0));
  }

  let roughTrace = isWater || effRough >= 0.14;
  let coarse = select(select(2.0, 3.0 + effRough * 22.0, effRough >= 0.08), 6.0, isWater);
  let styleWater = shadeExtra.skyReflect.y > 0.001;
  let stepCap = select(select(64u, 48u, effRough >= 0.14 && !isWater), ${BAY_WATER_REFL.stepCap}u, isWater && styleWater);
  let startR = roadRayPoint(p, packed, v1.z, ROAD_UNIT) + n * (mirrorLift(packed, isGlass, n) / scale);
  let hitR = reflTrace(startR, safe, 0.0, level, stepCap, v1.x * g.pixel * coarse, g.pixel * coarse, roughTrace, isWater);
  // The sky is asked for after the trace, and only by a ray that shows it: one that met nothing, or one off the water.
  let met = hitR.t >= 0.0;
  var seen = vec3f(0.0);
  if (select(!isGlass || hitR.left, isWater, met)) { seen = reflSkySeen(safe, isWater); }
  var outReflT = 60000.0;
  // (A ray that ran out of steps is somewhere down a street: the sky there stood in rows of windows as white bars, #2580.)
  if (isGlass && !met) { seen = select(streetInGlass(), overStreet(safe, seen), hitR.left); }
  if (met) {
    outReflT = min(hitR.t, 59000.0);
    let spillFade = 1.0 - smoothstep(200.0, 320.0, hitR.t);
    let hAlb = reflAlbedo(hitR);
    var hitCol = reflLitHit(startR, safe, hitR, hAlb, rp.state.z * 2u, spillFade);
    // Distance-capped (< 32 m) dynamic local-light spill in split reflections (localLights is bound in reflTraceLayout1, #2095).
    if (NIGHT && g.weather.z > 0.0 && hitR.t < 320.0) {
      let hStuff = hitR.kind & 15u;
      let hMat = looks.material[hStuff];
      let hN = select(-safe, hitR.n, dot(hitR.n, hitR.n) >= 0.5);
      let hRough = select(hMat.rough, min(hMat.rough, 0.22), (hitR.kind & 128u) != 0u);
      hitCol += evalLocalLights(startR + safe * hitR.t, hN, safe, hAlb, hRough, 0.0, 0.0) * (g.weather.z * spillFade);
    }
    let reflCol = air(hitCol, safe, hitR.t);
    if (isWater) {
      let distEnd = select(5600.0, ${wgslF32(BAY_WATER_REFL.distEnd)}, styleWater);
      let hitEnd = select(7200.0, ${wgslF32(BAY_WATER_REFL.hitEnd)}, styleWater);
      let waterFade = (1.0 - smoothstep(select(1800.0, ${wgslF32(BAY_WATER_REFL.distFrom)}, styleWater), distEnd, v1.x)) * (1.0 - smoothstep(select(2400.0, ${wgslF32(BAY_WATER_REFL.hitFrom)}, styleWater), hitEnd, hitR.t));
      seen = mix(seen, reflCol, waterFade);
    } else {
      seen = reflCol;
    }
  }
  if (NIGHT && wetNight > 0.0 && shadeExtra.anchorInfo.w < 0.5) {
    let lamp = wetLampHeads(startR, safe, hitR.t, effRough, g.pixel, v1.x);
    let signs = wetLitSigns(startR, safe, hitR.t, effRough, g.pixel);
    seen += lamp.rgb + signs.rgb;
    if (lamp.w >= 0.0) { outReflT = min(outReflT, lamp.w); }
    if (signs.w >= 0.0) { outReflT = min(outReflT, signs.w); }
  }
  textureStore(reflRawOut, vec2i(hpx), vec4f(min(max(seen, vec3f(0.0)), vec3f(60000.0)), outReflT));
}

// Stage 3: 3x3 visSurfTag plane-ID bilateral spatial filter + virtual-path (hit.t + reflT) temporal accumulation.
@compute @workgroup_size(8, 8, 1)
fn cs_refl_denoise(@builtin(global_invocation_id) gid: vec3u) {
  let hpx = gid.xy;
  if (hpx.x >= rp.dims.z || hpx.y >= rp.dims.w) { return; }
  let rawC = textureLoad(reflRawIn, vec2i(hpx), 0);
  if (rawC.a < 0.0) {
    textureStore(reflHistOut, vec2i(hpx), vec4f(0.0, 0.0, 0.0, -1.0));
    textureStore(reflMetaOut, vec2i(hpx), vec4f(0.0));
    return;
  }

  let bayerStart = rp.state.x & 3u;
  let maxFull = vec2u(rp.dims.x - 1u, rp.dims.y - 1u);
  let wetFrame = shadeExtra.skyReflect.w >= 0.0 && g.weather.y > 0.01;
  var fpx = min(hpx * 2u + bayerSubOffset(bayerStart), maxFull);
  var v0C = textureLoad(vis0Tex, vec2i(fpx), 0);
  var v1C = textureLoad(vis1Tex, vec2i(fpx), 0);
  var clsC = ReflClass(false, false, false, false, false, 0.9);
  if (((v0C.w >> 23u) & 1u) != 0u && maybeReflectivePacked(v0C.w, wetFrame)) {
    clsC = classifyPixel(fpx, v0C, v1C, false);
  }
  if (!clsC.hitRefl) {
    for (var s = 1u; s < 4u; s++) {
      let sub = (bayerStart + s) & 3u;
      let candPx = min(hpx * 2u + bayerSubOffset(sub), maxFull);
      let cv0 = textureLoad(vis0Tex, vec2i(candPx), 0);
      if (((cv0.w >> 23u) & 1u) != 0u && maybeReflectivePacked(cv0.w, wetFrame)) {
        let cv1 = textureLoad(vis1Tex, vec2i(candPx), 0);
        let ccls = classifyPixel(candPx, cv0, cv1, false);
        if (ccls.hitRefl) {
          fpx = candPx; v0C = cv0; v1C = cv1; clsC = ccls;
          break;
        }
      }
    }
  }
  let rdC = reflRayAt(fpx);
  let hitT = max(v1C.x, 0.0);
  let linZ = max(hitT * dot(rdC, g.forward), 1.0);
  let curTag = f32(visSurfTag(v0C, true));
  let effRough = clamp(clsC.effRough, 0.045, 1.0);
  let isSharp = effRough < 0.08;

  // 3x3 visSurfTag plane-ID + depth spatial filter & variance moments.
  let maxH = vec2i(i32(rp.dims.z) - 1, i32(rp.dims.w) - 1);
  let invZSig = 1.0 / max(linZ * 0.08, 1.5);
  let neighborGain = select(1.0, 0.14, isSharp);
  var sumCol = rawC.rgb;
  var sumW = 1.0;
  var m1 = rawC.rgb;
  var m2 = rawC.rgb * rawC.rgb;
  var mW = 1.0;

  for (var oy = -1; oy <= 1; oy++) {
    for (var ox = -1; ox <= 1; ox++) {
      if (ox == 0 && oy == 0) { continue; }
      let nCoord = clamp(vec2i(hpx) + vec2i(ox, oy), vec2i(0), maxH);
      let nRaw = textureLoad(reflRawIn, nCoord, 0);
      if (nRaw.a < 0.0) { continue; }
      let nfpx = min(vec2u(nCoord) * 2u + bayerSubOffset(bayerStart), maxFull);
      let v0N = textureLoad(vis0Tex, vec2i(nfpx), 0);
      let planeW = sameVoxelPlane(v0C, v0N);
      if (planeW <= 0.1) { continue; }
      let v1N = textureLoad(vis1Tex, vec2i(nfpx), 0);
      if (v1N.x < 0.0) { continue; }
      let nLinZ = max(v1N.x * dot(reflRayAt(nfpx), g.forward), 1.0);
      let dzW = exp(-abs(nLinZ - linZ) * invZSig);
      let kern = select(0.55, 0.80, ox == 0 || oy == 0);
      let w = kern * planeW * dzW * neighborGain;
      sumCol += nRaw.rgb * w;
      sumW += w;
      let mw = planeW * dzW;
      m1 += nRaw.rgb * mw;
      m2 += (nRaw.rgb * nRaw.rgb) * mw;
      mW += mw;
    }
  }
  let spatCol = sumCol / max(sumW, 1e-4);
  let meanCol = m1 / max(mW, 1e-4);
  let variance = max(m2 / max(mW, 1e-4) - meanCol * meanCol, vec3f(0.0));
  let sigma = sqrt(variance);

  // Temporal reprojection using virtual reflection path (hit.t + reflT) with surface-point fallback and plane-ID validation.
  var outCol = spatCol;
  var outReflT = rawC.a;
  var outLen = 1.0;
  if (rp.state.y != 0u && shadeExtra.info.x >= 0.5 && rp.prevDims.x >= 1.0 && rp.prevDims.y >= 1.0) {
    let prevMax = max(vec2i(rp.prevDims.xy) - vec2i(1), vec2i(0));
    var histValid = false;
    var prevHist = vec4f(0.0);
    var prevMeta = vec4f(0.0);
    let halfDimsF = max(vec2f(rp.dims.zw), vec2f(1.0));
    let curRayUV = (vec2f(fpx) + vec2f(0.5) + shadeExtra.jitter.xy) / max(g.res, vec2f(1.0));
    var reprojectedUV = curRayUV;

    // 1. Virtual reflection path (hit.t + reflT) tracks reflected parallax across smooth & moderately glossy planes.
    let useVirt = rawC.a >= 0.0 && effRough < 0.30;
    if (useVirt) {
      let virtDist = select(hitT + 20000.0, hitT + min(rawC.a, 20000.0), rawC.a < 59000.0);
      let vClip = shadeExtra.prevViewProj * vec4f(g.eye + rdC * virtDist, 1.0);
      if (vClip.w > 1e-4) {
        let vNdc = vClip.xy / vClip.w;
        let vUV = vec2f(vNdc.x * 0.5 + 0.5, 0.5 - vNdc.y * 0.5);
        if (all(vUV >= vec2f(0.0)) && all(vUV < vec2f(1.0))) {
          let pCoord = clamp(vec2i(floor(vUV * rp.prevDims.xy)), vec2i(0), prevMax);
          let hTap = textureLoad(reflHistIn, pCoord, 0);
          let mTap = textureLoad(reflMetaIn, pCoord, 0);
          if (hTap.a >= 0.0 && mTap.b > 0.5 && abs(mTap.r - curTag) < 0.5 && abs(mTap.g - linZ) < max(linZ * 0.14, 2.5)) {
            histValid = true;
            prevHist = hTap;
            prevMeta = mTap;
            reprojectedUV = vUV;
          }
        }
      }
    }
    // 2. Fallback to surface-point reprojection for rough GGX lobes or window-edge parallax clips.
    if (!histValid) {
      let sClip = shadeExtra.prevViewProj * vec4f(g.eye + rdC * hitT, 1.0);
      if (sClip.w > 1e-4) {
        let sNdc = sClip.xy / sClip.w;
        let sUV = vec2f(sNdc.x * 0.5 + 0.5, 0.5 - sNdc.y * 0.5);
        if (all(sUV >= vec2f(0.0)) && all(sUV < vec2f(1.0))) {
          let pCoord = clamp(vec2i(floor(sUV * rp.prevDims.xy)), vec2i(0), prevMax);
          let hTap = textureLoad(reflHistIn, pCoord, 0);
          let mTap = textureLoad(reflMetaIn, pCoord, 0);
          if (hTap.a >= 0.0 && mTap.b > 0.5 && abs(mTap.r - curTag) < 0.5 && abs(mTap.g - linZ) < max(linZ * 0.14, 2.5)) {
            histValid = true;
            prevHist = hTap;
            prevMeta = mTap;
            reprojectedUV = sUV;
          }
        }
      }
    }

    if (histValid) {
      // On a stationary reflection pixel with steady content, accumulate across 4+ full 2x2 Bayer cycles
      // (maxLen 16..24) so sharp window glass averages subpixels smoothly; moving camera or moving reflected
      // objects (cars/flames shifting prevHist away from meanCol) drop straight back to responsive 4..12 (#2883).
      let reflMovePx = length((reprojectedUV - curRayUV) * halfDimsF);
      let contentDiff = length(prevHist.rgb - meanCol);
      let sigLen = length(sigma);
      let contentStill = 1.0 - smoothstep(max(0.05, sigLen * 1.6), max(0.14, sigLen * 3.0), contentDiff);
      let stillRefl = (1.0 - smoothstep(0.05, 0.35, reflMovePx)) * contentStill;
      let gamma = mix(mix(1.35, 2.4, smoothstep(0.06, 0.35, effRough)), 2.8, stillRefl);
      let pad = vec3f(0.025) + meanCol * 0.04;
      let clamped = clamp(prevHist.rgb, max(meanCol - sigma * gamma - pad, vec3f(0.0)), meanCol + sigma * gamma + pad);
      let moveLen = mix(4.0, 12.0, smoothstep(0.05, 0.35, effRough));
      let stillLen = mix(16.0, 24.0, smoothstep(0.05, 0.35, effRough));
      let maxLen = mix(moveLen, stillLen, stillRefl);
      outLen = min(prevMeta.b + 1.0, maxLen);
      let alpha = 1.0 / outLen;
      outCol = mix(clamped, spatCol, alpha);
      if (prevHist.a >= 0.0 && prevHist.a < 59000.0 && rawC.a < 59000.0) {
        outReflT = mix(prevHist.a, rawC.a, 0.25);
      }
    }
  }

  textureStore(reflHistOut, vec2i(hpx), vec4f(min(max(outCol, vec3f(0.0)), vec3f(60000.0)), outReflT));
  textureStore(reflMetaOut, vec2i(hpx), vec4f(curTag, min(linZ, 65000.0), outLen, effRough));
}

${CUBE_FACE_DIR_WGSL}

// Stage 4: tiered (64/128/256) HDR City Environment Reflection Cubemap raytracer (#584).
// Traces mip 0 directly through the static 64-tree world around the active hero vehicle (lifted +1.2 m).
// Rolling faces wrap modulo 6 so a 2-face slice starting at face 5 covers faces 5 and 0.
@compute @workgroup_size(8, 8, 1)
fn cs_env_probe(@builtin(global_invocation_id) gid: vec3u) {
  let faceCount = envProbeParams.faceInfo.y;
  let probeSize = select(${ENV_PROBE_SIZE}u, envProbeParams.faceInfo.w, envProbeParams.faceInfo.w != 0u);
  let face = (envProbeParams.faceInfo.x + gid.z) % 6u;
  if (gid.x >= probeSize || gid.y >= probeSize || gid.z >= faceCount) { return; }
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / f32(probeSize);
  let rd = cubeFaceDir(face, uv);
  let safe = select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
  let ro = envProbeParams.originT0.xyz;
  let t0 = envProbeParams.originT0.w;

  // Cone footprint per texel: 0.016 rad/cell-distance was tuned for a 64 px face; scale it with the face size.
  let coneSpread = 0.016 * ${ENV_PROBE_SIZE}.0 / f32(probeSize);
  let hitR = reflTrace(ro, safe, t0, 0u, 52u, 0.25, coneSpread, true, false);
  let reflectCloud = select(0.55, 0.35, shadeExtra.atmoInfo.y > 0.5);
  var seen = reflSky(safe, reflectCloud);
  let fogLvl = envProbeParams.fogInfo.x;
  let fogCol = envProbeParams.fogInfo.yzw;
  if (hitR.t >= 0.0) {
    seen = air(reflLitHit(ro, safe, hitR, reflAlbedo(hitR), envProbeParams.faceInfo.z * 2u, 0.0), safe, hitR.t);
    if (fogLvl > 0.01) {
      let fogAmt = 1.0 - exp(-max(hitR.t - 80.0, 0.0) * (0.0006 + 0.0022 * fogLvl) * fogLvl);
      seen = mix(seen, fogCol, clamp(fogAmt, 0.0, 0.92));
    }
  } else {
    if (safe.y < -0.02) {
      let groundBounce = g.lightFill.rgb * 0.14;
      seen = mix(seen, groundBounce, smoothstep(-0.02, -0.28, safe.y));
    } else if (fogLvl > 0.01) {
      let horizFog = (1.0 - smoothstep(0.0, 0.42, safe.y)) * clamp(fogLvl * 0.85, 0.0, 0.85);
      seen = mix(seen, fogCol, horizFog);
    }
  }
  textureStore(envProbeOut, vec2i(gid.xy), i32(face), vec4f(min(max(seen, vec3f(0.0)), vec3f(48.0)), 1.0));
}
`
}
