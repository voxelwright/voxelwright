// Pass 2 — Deferred Shading, Reflections, Sky, Depth, World Normals & Analytic Motion Vectors (#165).
//
// Reads the compact visibility buffer (vis0 rgba32uint + vis1 rgba32float) produced by Pass 1 (march-trace.ts),
// evaluates material paint, slope/diagonal normals, openness, sun shadows, GGX Metallic/Roughness PBR,
// night windows/landmarks/local lights (with optional LOCAL_OCCLUDE), reflections (MIRRORS), sky/clouds/fog,
// and writes linear HDR color, frag_depth, rg16float analytic motion vectors (prevUV - curUV),
// rgba16float world normals, and optional rgba16float glass panes MRT.
//
// Enables WGSL shader-f16 when gpu.canF16 is supported to cut VGPR footprint on Apple Silicon Metal.
import type { World } from './world.ts'
import { SHOP_WINDOWS } from './storefront-layout.ts'
import { MARKS } from './marks.ts'
import { STYLE_C, LIT_PANE_SURFACE, nightGlowAtWgsl, styleCWallWgsl, warmWindowWgsl } from './style.ts'
import { ASPHALT_FINISH, asphaltLookWgsl, ASPHALT_WET_WGSL } from './asphalt-look.ts'
import { BROADWAY_WGSL } from './broadway-wgsl.ts'
import { CLUSTER_LIGHTS_WGSL, LOCAL_LIGHTS_STRUCT, clusterLightsBindings, localLightsEval } from './lights.ts'
import { WET_LAMP_WGSL } from './lamp-reflections.ts'
import { TUBE_LIGHTS_EVAL_WGSL, TUBE_LIGHTS_STRUCT } from './tube-lights.ts'
import { WORKBENCH_KNOBS_STRUCT } from './workbench-knobs.ts'
import {
  CLUSTER_GOBO_WGSL,
  DYNAMIC_SHADOW_WGSL,
  FOLIAGE_SHADE_WGSL,
  GROUND_TRAIL_WGSL,
  GTAO_WGSL,
  HOVER_HIGHLIGHT_WGSL,
  NIGHT_SURFACE_WGSL,
  SHADER_PROBE_FIND_WGSL,
  SHADER_PROBE_STRUCTS_WGSL,
  SKY_LUT_WGSL,
  SHADE_EXTRA_WGSL,
  SURFACE_AIR_WGSL,
  SURFACE_SKY_SH_WGSL,
  STYLE_C_WATER_NORMAL_WGSL,
  STYLE_C_WATER_REFL,
  WIRE_SHADOW_WGSL,
  clusterGoboBindings,
  dynamicShadowBindings,
  groundTrailBindings,
  skyLutBindings,
  wgslF32,
  wireShadowBindings,
} from './march-shade-wgsl.ts'
import { WALL_FINISH_WGSL } from './wall-surface.ts'
import { UPPER_WINDOW_CI_MIN, UPPER_WINDOW_PARALLAX_WGSL } from './upper-window.ts'
import { BRICK_SURFACE_SHADE_WGSL, BRICK_SURF_TUNE, brickSurfaceBindings } from './brick-surface-wgsl.ts'
import { FOLIAGE_META_PACK_WGSL } from './wind-field-wgsl.ts'
import { fineCellWgsl, RAIN_PUDDLE_WGSL, treeCommonWgsl, VIS_PACK_WGSL, VIS_SURF_TAG_WGSL } from './march-trace.ts'
import { volumetricCloudsBindings, volumetricCloudsWgsl } from './volumetric-clouds.ts'

/**
 * Style C distant hillsides (#1288), in 10 cm cells: from `midFrom` (1.2 km) to `midTo` (2.2 km) hillside terrain
 * (earth, rock, grass, sand, leaves) blends into the macro folds at every hour, as it already did by day from 3.2 km.
 * Within the band the folds also lift the sun map's coarse self-shadow and the screen-space AO.
 */
export const STYLE_C_HILL = { midFrom: 12000, midTo: 22000 } as const
/** `?stepwalls=0` (#255): a far wall's steps lit a face at a time, as they were (for A/B at one camera). */
const STEP_WALLS = new URLSearchParams(globalThis.location?.search ?? '').get('stepwalls') !== '0'
/**
 * Whether the normals fitted from a cell's neighbours (a slope's steps, a wall off the grid) ask for those cells
 * through `solidNear`, which keeps the walk down the tree to the last block of sixteen asked (#704): the same answers
 * with about a third of the reads. `?nearprobes=0` asks each cell from the top, as before.
 */
export const NEAR_PROBES = new URLSearchParams(globalThis.location?.search ?? '').get('nearprobes') !== '0'
/**
 * Whether the sky a mirror shows is worked out only where no traced reflection takes its place (#704): the same
 * picture. `?lazysky=0` works it out for every mirror, as before.
 */
export const LAZY_MIRROR_SKY = new URLSearchParams(globalThis.location?.search ?? '').get('lazysky') !== '0'

// Precomputed WGSL constant tables (eliminates per-pixel transcendental/normalize ops & local var arrays on Metal, #1597).
const SUN_VOGEL_8_WGSL = `const SUN_VOGEL_8 = array<vec2f, 8>(${Array.from({ length: 8 }, (_, k) => {
  const rad = Math.sqrt((k + 0.5) * 0.125)
  const ang = k * 2.3999632 + 0.35
  return `vec2f(${(Math.cos(ang) * rad).toFixed(7)}, ${(Math.sin(ang) * rad).toFixed(7)})`
}).join(', ')});`
const KRING_OFF_LIST = [[2, 0], [2, 2], [0, 2], [-2, 2], [-2, 0], [-2, -2], [0, -2], [2, -2]] as const
const KRING_WGSL = `const KRING_OFF = array<vec2i, 8>(${KRING_OFF_LIST.map(([x, z]) => `vec2i(${x}, ${z})`).join(', ')});
const KRING_DIR = array<vec2f, 8>(${KRING_OFF_LIST.map(([x, z]) => {
  const inv = 1 / Math.hypot(x, z)
  return `vec2f(${(x * inv).toFixed(7)}, ${(z * inv).toFixed(7)})`
}).join(', ')});`
const RING_OFF_LIST = [[5, 0], [4, 2], [3, 3], [2, 4], [0, 5], [-2, 4], [-3, 3], [-4, 2]] as const
const RING_WGSL = `const RING_OFF = array<vec2i, 8>(${RING_OFF_LIST.map(([x, z]) => `vec2i(${x}, ${z})`).join(', ')});
const RING_DIR = array<vec2f, 8>(${RING_OFF_LIST.map(([x, z]) => {
  const inv = 1 / Math.hypot(x, z)
  return `vec2f(${(x * inv).toFixed(7)}, ${(z * inv).toFixed(7)})`
}).join(', ')});`
const BESIDE4_WGSL = `const BESIDE4 = array<vec3i, 4>(vec3i(1, 0, 0), vec3i(-1, 0, 0), vec3i(0, 0, 1), vec3i(0, 0, -1));`
const AROUND13_WGSL = `const AROUND13 = array<vec3i, 13>(vec3i(3,0,0), vec3i(0,3,0), vec3i(0,0,3), vec3i(2,2,0), vec3i(2,-2,0), vec3i(2,0,2), vec3i(2,0,-2), vec3i(0,2,2), vec3i(0,2,-2), vec3i(2,2,2), vec3i(2,2,-2), vec3i(2,-2,2), vec3i(2,-2,-2));`

// A stepped sash can cross the active image edge inside a larger allocation.
export const DISPLAY_CUT_WGSL = /* wgsl */ `
fn onScreenPane(p: vec2i, res: vec2i) -> bool {
  return all(p >= vec2i(0)) && all(p < res);
}
fn cutGlint(light: vec3f, facet: f32) -> vec3f {
  // Fresh facets reflect the pane's sun, sky and local light before tinting.
  return vec3f(1.3, 1.7, 2.1) * light * smoothstep(0.34, 0.76, facet);
}
`

export interface ShadeCodeDeps {
  GLOBALS: string
  SCREEN: string
  LIGHT: string
  GLASS: string
  PAINT: string
  AIR: string
  NOISE: string
  NIGHT_WALL: string
  LANDMARK_LIGHT: string
  LEAF_NIGHT: string
  FOG: string
  sunlitText: (marks: boolean) => string
  PANE_LIGHT: number
  LIT_LETTERS: number
  EDITS: number
  TRIES: number
  THROUGH: string
  INLOOP: boolean
  SUN_AROUND: number
  SUN_SIDE: number
  SUN_TILE: number
  WATER_CAUSTICS_WGSL: string
  WATER_CAUSTICS_BINDING: string
}

/**
 * Generates Pass 2 — Deferred Shading WGSL.
 * Keeps `litPrimary`, `litPane`, and `litReflect` separated so Metal never duplicates the 200-line primary
 * shading + localLights + worldClear body across reflection/pane loops, preventing the >60 s compile cliff.
 */
export function shadeCode(world: World, deps: ShadeCodeDeps, useF16: boolean, probe = false, canGroundTrails = true): string {
  const fine = fineCellWgsl(deps.TRIES)
  const marchedShade = `var hit = shadeMarch(ro, rd, t0, level0, most, wide, spread, rough, eyed);${
    world.options.bricks && !deps.INLOOP ? `\n  if ((hit.kind & 64u) != 0u) { hit = refine(ro, rd, hit, most, wide, spread, rough, eyed); }` : ''
  }`
  return /* wgsl */ `${useF16 ? 'enable f16;\n' : ''}${deps.GLOBALS}
struct Material { colour: vec3f, wander: f32, rough: f32, mirror: f32, glow: f32, metallic: f32 }
struct Looks { palette: array<vec4f, 256>, material: array<Material, 16>, far: vec4f, cover: array<vec4u, 32>, wedge: vec4f, bear: vec4f, keep0: vec4f, keep1: vec4f, letters: array<vec4f, ${2 + 2 * deps.LIT_LETTERS}>, edits: array<vec4f, ${2 * deps.EDITS}> }
${SHADE_EXTRA_WGSL}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;
@group(0) @binding(3) var<uniform> looks: Looks;
@group(0) @binding(4) var sunMap: texture_2d_array<f32>;
@group(0) @binding(5) var screen: texture_2d<f32>;
${world.options.surveyedWalls ? MARKS : ''}
${world.options.surveyedWalls ? asphaltLookWgsl(STYLE_C, true) : ''}
${world.options.surveyedWalls ? world.options.roadMaterial ?? '' : ''}
${world.options.surveyedWalls ? BROADWAY_WGSL : ''}
${LOCAL_LIGHTS_STRUCT}
@group(0) @binding(7) var<uniform> localLights: LocalLights;
${TUBE_LIGHTS_STRUCT}
@group(0) @binding(8) var<uniform> tubeLights: TubeLights;
${WORKBENCH_KNOBS_STRUCT}
@group(0) @binding(9) var<uniform> wbKnobs: WorkbenchKnobs;
${TUBE_LIGHTS_EVAL_WGSL}
@group(1) @binding(0) var vis0Tex: texture_2d<u32>;
@group(1) @binding(1) var vis1Tex: texture_2d<f32>;
@group(1) @binding(2) var<uniform> shadeExtra: ShadeExtra;
@group(1) @binding(3) var gtaoTex: texture_2d<f32>;
@group(1) @binding(4) var giTex: texture_2d<f32>;
@group(1) @binding(5) var restirTex: texture_2d_array<f32>;
@group(1) @binding(6) var halfGeomTex: texture_2d<f32>;
@group(1) @binding(7) var reflTex: texture_2d<f32>;
${probe ? `${SHADER_PROBE_STRUCTS_WGSL}
@group(1) @binding(8) var<uniform> probeQuery: ProbeQuery;
@group(1) @binding(9) var probeWorldTex: texture_storage_2d<rgba32float, write>;
${SHADER_PROBE_FIND_WGSL}
var<private> probeDiffuse: vec3f = vec3f(0.0);
var<private> probeClearcoat: vec3f = vec3f(0.0);
var<private> probeCoatFactor: f32 = 0.0;
var<private> probeEnv: vec3f = vec3f(0.0);
var<private> probeRoughVal: f32 = 0.5;
` : ''}
${CLUSTER_LIGHTS_WGSL}
${clusterLightsBindings(2, 0)}
${CLUSTER_GOBO_WGSL.replace(/\bmeta\b/g, 'goboMeta')}
${clusterGoboBindings(2, 4)}
${DYNAMIC_SHADOW_WGSL}
${dynamicShadowBindings(3, 0)}
${SKY_LUT_WGSL}
${SURFACE_AIR_WGSL}
${SURFACE_SKY_SH_WGSL}
${skyLutBindings(3, 3, true)}
${STYLE_C_WATER_NORMAL_WGSL}
${ASPHALT_WET_WGSL}
${deps.WATER_CAUSTICS_WGSL}
${deps.WATER_CAUSTICS_BINDING}
${WIRE_SHADOW_WGSL}
${wireShadowBindings(3, 9)}
${volumetricCloudsWgsl('shadeExtra.volClouds', false)}
${volumetricCloudsBindings(3, 12, false)}
${brickSurfaceBindings(3, 14)}
${BRICK_SURFACE_SHADE_WGSL}
${FOLIAGE_META_PACK_WGSL}
${FOLIAGE_SHADE_WGSL}
${canGroundTrails ? `${groundTrailBindings(3, 15, 16)}\n${GROUND_TRAIL_WGSL}` : ''}

override MIRRORS: bool = true;
override GLASS_THROUGH: f32 = 2.0;
override SPLIT_REFL: bool = false;
override FOGGY: bool = false;
override NIGHT: bool = false;
override UNDERWATER: bool = false;
override LOCAL_OCCLUDE: bool = false;
override USE_GTAO: bool = false;
override USE_CLUSTER_LIGHTS: bool = false;
override USE_CLUSTER_GOBO: bool = false;
override USE_GI: bool = false;
override USE_RESTIR: bool = false;
override USE_WATER_CAUSTICS: bool = false;
override USE_VOL_CLOUDS: bool = false;
override USE_BRICK_SURFACE: bool = false;
override USE_GROUND_TRAILS: bool = false;
override USE_FOLIAGE_SHADE: bool = false;
override USE_LAYERED_ASPHALT: bool = true;
override USE_UPPER_WINDOW: bool = true;
override USE_STUDIO_PODIUM: bool = false;
override AUTOTILE: bool = true;
override TERRACE_SUN: bool = true;
// Debug only (#704, scripts/frame-ledger.mjs \`march\`): parts of shading left out for costing them, as bits. The
// ledger swaps this line through \`march.reshade\`, so what a bit turns off is compiled out, not branched round.
// 1 floor (the surface's kind as a colour, every target still written), 2 normals fitted from neighbour cells,
// 4 autotile and bevels, 8 the sun's shadow taps, 16 the night's own lights on walls, 32 road marks and the
// surveyed-surface pass, 64 mirrors and glints, 128 haze, aerial perspective and fog, 256 the search for a shadow's
// soft edge (the four taps round the point are kept: what the penumbra costs over a plain shadow), 512 the shadow
// rays traced where the sun's maps have no tile drawn. 1024 is not a part left out but the near probes' audit: red
// where \`solidNear\` or \`kindNear\` answers other than \`solidAt\` or \`kindAt\` for any cell round the one met.
// 4096, 8192 and 16384 are tallies, shown by a step-count picture (\`COUNT\`) in place of the rays' steps, for costing
// a cut with no clock: walks down the tree from the top made for the near probes, texels of the sun's maps read,
// and road-mark segments walked, each a pixel.
const SHADE_CUT: u32 = 0u;
override FAST_SHADE: bool = false;

const INDOORS = 0.45;
// Retroreflective sheeting's return over a white diffuse surface under the same light, inside its cone (gameplay value:
// real sheeting is ~100x at 0.2 degrees; a chase camera sits further off the headlights' line than a driver).
const RETRO_GAIN = 24.0;
// Beaded white paint's share of that: about 20 times a white diffuse surface's light under a headlight 0.75 m up and
// 20 m off (R_L about 200 mcd per m2 per lx against 9.5 for white at that slant), less the march's grazing boost.
const RETRO_PAINT = 0.04;
const NEAR = 1.0;
const FAR = 100000.0;

${deps.SCREEN}
fn screenOf(at: vec3f) -> vec4f {
  if (g.air.z <= 0.0) { return vec4f(0.0); }
  let v = at - g.eye;
  let z = max(dot(v, g.forward), 1e-3);
  return screenAt(vec2f(dot(v, g.right) / (z * g.tanHalf * g.aspect), -dot(v, g.up) / (z * g.tanHalf)) * 0.5 + 0.5);
}

${treeCommonWgsl(world)}
// (#704) Shading asked up to 16 cells round a wall's and up to 38 round a step's, each from the top of the tree: 13
// reads in six hops a cell, when all of them lie in one or two blocks of sixteen. \`solidNear\` keeps the walk as far
// as the block (its sector's entry and its mid node) and asks again only when a cell is in another: \`solidAt\`'s
// answer, read for read from the block down. (A box is whole sectors, so a block is all inside it or all outside.)
const NEAR_PROBES: bool = ${NEAR_PROBES ? 'true' : 'false'};
const LAZY_MIRROR_SKY: bool = ${LAZY_MIRROR_SKY ? 'true' : 'false'};
var<private> tally: u32 = 0u;
var<private> nearHeld: bool = false;
var<private> nearLevel: u32;
var<private> nearBlock: vec3i;
var<private> nearEntry: u32;
var<private> nearMid: u32;
var<private> nearMidLo: u32;
var<private> nearMidHi: u32;
var<private> nearMidChild: u32;
fn nearSeek(c: vec3i, L: u32) {
  let block = c >> vec3u(4u);
  if (!nearHeld || L != nearLevel || any(block != nearBlock)) {
    if ((SHADE_CUT & 4096u) != 0u) { tally += 1u; }
    nearHeld = true; nearLevel = L; nearBlock = block;
    let entry = sectorOf(c, L);
    nearEntry = entry;
    if (entry == 0u) { nearMid = 0u; }
    else if ((entry & UNIFORM) != 0u) { nearMid = select(0u, 1u, (entry & 0xffffu) != 0u); }
    else {
      let mid = midOf(entry, pool[entry], pool[entry + 1u], pool[entry + 2u], c);
      nearMid = mid;
      if (mid >= 2u) {
        nearMidLo = pool[mid];
        nearMidHi = pool[mid + 1u];
        nearMidChild = entry + (pool[mid + 2u] & 0xfffffu);
      }
    }
  }
}
fn solidNear(c: vec3i, L: u32) -> bool {
  if (!NEAR_PROBES) { if ((SHADE_CUT & 4096u) != 0u) { tally += 1u; } return solidAt(c, L); }
  nearSeek(c, L);
  if (nearMid < 2u) { return nearMid == 1u; }
  let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
  let bit = cl.x + 4u * cl.z + 16u * cl.y;
  if (!has(nearMidLo, nearMidHi, bit)) { return false; }
  let leaf = nearMidChild + 4u * before(nearMidLo, nearMidHi, bit);
  let lInfo = pool[leaf + 3u];
  if ((lInfo & UNIFORM) != 0u) { return (lInfo & 0xffffu) != 0u; }
  let cc = vec3u(c) & vec3u(3u);
  return has(pool[leaf], pool[leaf + 1u], cc.x + 4u * cc.z + 16u * cc.y);
}
// \`kindAt\`'s answer the same way (a block all of one kind answers 1, as it does there).
fn kindNear(c: vec3i, L: u32) -> u32 {
  if (!NEAR_PROBES) { if ((SHADE_CUT & 4096u) != 0u) { tally += 1u; } return kindAt(c, L); }
  nearSeek(c, L);
  let entry = nearEntry;
  if (entry == 0u) { return 0u; }
  if ((entry & UNIFORM) != 0u) { return entry & 0xffffu; }
  if (nearMid < 2u) { return nearMid; }
  let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
  let bit = cl.x + 4u * cl.z + 16u * cl.y;
  if (!has(nearMidLo, nearMidHi, bit)) { return 0u; }
  let leaf = nearMidChild + 4u * before(nearMidLo, nearMidHi, bit);
  let lInfo = pool[leaf + 3u];
  if ((lInfo & UNIFORM) != 0u) { return lInfo & 0xffffu; }
  let leafLo = pool[leaf]; let leafHi = pool[leaf + 1u];
  let cc = vec3u(c) & vec3u(3u);
  let cell = cc.x + 4u * cc.z + 16u * cc.y;
  if (!has(leafLo, leafHi, cell)) { return 0u; }
  let nth = before(leafLo, leafHi, cell);
  return (pool[entry + pool[leaf + 2u] + (nth >> 1u)] >> (16u * (nth & 1u))) & 0xffffu;
}
${SUN_VOGEL_8_WGSL}
${KRING_WGSL}
${RING_WGSL}
${BESIDE4_WGSL}
${AROUND13_WGSL}
${VIS_PACK_WGSL}
${VIS_SURF_TAG_WGSL}
${HOVER_HIGHLIGHT_WGSL}

// Lean octree ray-march used ONLY by shadow fallback (sunMap miss / K mode) and MIRRORS reflection rays.
// Strips FAR_MODEL, through, plain checks, and 20-VGPR Level copy so Pass 2 stays low-register on Apple Silicon (#1597).
fn shadeMarch(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, eyed: bool) -> Hit {
  var hit: Hit;
  hit.t = -1.0;
  let inv = 1.0 / rd;
  let negSign = -sign(rd);
  let ahead = max(sign(rd), vec3f(0.0));
  let toward = vec3i(sign(rd));
  var t = t0;
  var n = vec3f(0.0);
  var L = level0;
  var have = 0u;
  var held = vec3i(0);
  var supAt = 0xffffffffu;
  var supLo = 0u; var supHi = 0u;
  var entry = 0u; var rootLo = 0u; var rootHi = 0u; var rootChild = 0u;
  var midLo = 0u; var midHi = 0u; var midChild = 0u;
  var lvScale = 1.0;
  var lvCellY = 0;
  var lvWrap = vec3u(0u);
  var q0 = vec3f(0.0);
  var rdS = vec3f(0.0);
  var k = vec3f(0.0);
  var eps = 0.0;
  var leaveAt = 0.0;
  var last = vec3i(0);
  var fresh = true;
  for (var i = 0u; i < most; i++) {
    work++;
    if (fresh) {
      if (L >= g.levels) { break; }
      let lv = g.level[L];
      lvScale = lv.scale;
      lvCellY = lv.cells.y;
      lvWrap = lv.wrap;
      q0 = (ro - lv.boxMin) * lvScale;
      rdS = rd * lvScale;
      k = inv / lvScale;
      eps = 0.002 / lvScale;
      last = vec3i(lv.boxSize) - 1;
      let a = -q0 * k;
      let b = (lv.boxSize - q0) * k;
      let near = min(a, b);
      let far = max(a, b);
      let comeAt = max(near.x, max(near.y, near.z));
      leaveAt = min(far.x, min(far.y, far.z));
      var roof = lv.roof;
      if (eyed) { roof = lv.roofs[u32(rd.x > 0.0) + 2u * u32(rd.z > 0.0)]; }
      if (rd.y > 0.0) { leaveAt = min(leaveAt, (roof - ro.y) * inv.y); }
      if (rd.y < 0.0 && ro.y > g.sea) { leaveAt = min(leaveAt, (g.sea - ro.y) * inv.y); }
      have = 0u;
      supAt = 0xffffffffu;
      fresh = false;
      if (comeAt > t || leaveAt <= t) { L += select(1u, 2u, rough && L > level0); fresh = true; continue; }
      if (rd.y < 0.0 && ro.y + rd.y * t > roof) {
        let roofT = (roof - ro.y) * inv.y;
        if (roofT < leaveAt) { n = vec3f(0.0, 1.0, 0.0); }
        t = min(roofT, leaveAt) + eps;
      }
    }
    if (t >= leaveAt) { L += select(1u, 2u, rough && L > level0); fresh = true; continue; }
    let q = q0 + rdS * t;
    let c = clamp(vec3i(floor(q)), vec3i(0), last);
    let moved = c ^ held;
    let apart = u32(moved.x | moved.y | moved.z);
    if (apart >= 64u) { have = 0u; } else if (apart >= 16u) { have = min(have, 1u); } else if (apart >= 4u) { have = min(have, 2u); }
    held = c;
    let width = (wide + spread * t) * lvScale;
    var size = 0;
    var low = c;
    var kind = 0u;
    if (have == 0u) {
      let kSec = c >> vec3u(6u);
      let w = (vec3u(kSec) + lvWrap) & (GRID - 1u);
      let base = L * STRIDE;
      let sup = w >> vec3u(2u);
      var roofTop = f32(bitcast<i32>(top[base + BLOCK_ROOFS + sup.x + (GRID.x >> 2u) * sup.z]) - lvCellY);
      var across = 256.0;
      var corner = vec2f((kSec.xz - vec2i(w.xz & vec2u(3u))) * 64);
      if (q.y <= roofTop) {
        roofTop = f32(bitcast<i32>(top[base + ROOFS + w.x + GRID.x * w.z]) - lvCellY);
        across = 64.0;
        corner = vec2f(kSec.xz * 64);
      }
      if (q.y > roofTop) {
        let o = ((corner + ahead.xz * across) - q0.xz) * k.xz;
        let leave = min(o.x, o.y);
        if (q0.y + rdS.y * leave > roofTop) {
          n = negSign * vec3f(f32(o.x <= leave), 0.0, f32(o.y <= leave));
          t = min(max(leave, t), leaveAt) + eps;
          continue;
        }
        let down = (roofTop - q0.y) * k.y;
        if (down > t) {
          n = vec3f(0.0, 1.0, 0.0);
          t = down + eps;
          continue;
        }
      }
      let at = base + SLOTS + 2u * (sup.x + (GRID.x >> 2u) * (sup.z + (GRID.z >> 2u) * sup.y));
      if (at != supAt) { supAt = at; supLo = top[at]; supHi = top[at + 1u]; }
      if ((supLo | supHi) == 0u) {
        size = 256;
        low = (kSec - vec3i(w & vec3u(3u))) * 64;
      } else if (!has(supLo, supHi, (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) {
        size = 64;
        low = kSec * 64;
      } else {
        entry = top[base + w.x + GRID.x * (w.z + GRID.z * w.y)];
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
              n = negSign * vec3f(m.near >= vec3f(enter));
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
            n = negSign * vec3f(m.near >= vec3f(enter));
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
        let node = midChild + 4u * before(midLo, midHi, bit);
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
            n = negSign * vec3f(m.near >= vec3f(enter));
            t = enter + eps;
            if (t >= leaveAt) { continue; }
            cell = clamp(vec3i(floor(q0 + rdS * t)), kLeaf * 4, kLeaf * 4 + 3);
          }
          let leafLo = pool[node];
          let leafHi = pool[node + 1u];
          let leafChild = entry + pool[node + 2u];
          var side = ((vec3f(cell) + ahead) - q0) * k;
          let each = abs(k);
          loop {
            let lcc = vec3u(cell) & vec3u(3u);
            let lbit = lcc.x + 4u * lcc.z + 16u * lcc.y;
            if (has(leafLo, leafHi, lbit)) {
              let nth = before(leafLo, leafHi, lbit);
              kind = ((pool[leafChild + (nth >> 1u)] >> (16u * (nth & 1u))) & 0xffffu) | 0x10000u;
              ${world.options.bricks && deps.INLOOP ? fine.BLOCK : 'break;'}
            }
            if (side.x <= side.y && side.x <= side.z) {
              t = side.x; side.x += each.x; cell.x += toward.x; n = vec3f(-f32(toward.x), 0.0, 0.0);
            } else if (side.y <= side.z) {
              t = side.y; side.y += each.y; cell.y += toward.y; n = vec3f(0.0, -f32(toward.y), 0.0);
            } else {
              t = side.z; side.z += each.z; cell.z += toward.z; n = vec3f(0.0, 0.0, -f32(toward.z));
            }
            if (any((cell >> vec3u(2u)) != kLeaf)) { break; }
            work++;
          }
          if (kind == 0u) { t += eps; continue; }
        }
      }
    }
    if (kind != 0u) {
      hit.t = t;
      hit.kind = kind & 0xffffu;
      hit.n = n;
      hit.level = L;
      hit.cell = cell + g.level[L].cells;
      break;
    }
    let out = ((vec3f(low) + ahead * f32(size)) - q0) * k;
    let next = min(out.x, min(out.y, out.z));
    n = negSign * vec3f(out <= vec3f(next));
    t = min(max(next, t), leaveAt) + eps;
  }
  if (hit.t < 0.0) {
    hit.level = min(L, g.levels - 1u);
    hit.left = L >= g.levels;
  }
  return hit;
}
${world.options.bricks ? fine.FINER + (deps.INLOOP ? '' : fine.REFINE.replace('march(ro, rd, leave, hit.level, most, wide, spread, rough, false, eyed)', 'shadeMarch(ro, rd, leave, hit.level, most, wide, spread, rough, eyed)')) : ''}
fn shadeTrace(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, eyed: bool) -> Hit {
  ${marchedShade}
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

${deps.LIGHT}
${deps.GLASS}
${STYLE_C && SHOP_WINDOWS ? DISPLAY_CUT_WGSL : ''}
${deps.PAINT}
${world.options.surveyedWalls ? WALL_FINISH_WGSL : ''}
${deps.AIR}
${deps.NOISE}
${RAIN_PUDDLE_WGSL}
${world.options.surveyedWalls ? ASPHALT_FINISH : ''}
var<private> primaryWater: vec2f;
${deps.NIGHT_WALL}
${deps.LANDMARK_LIGHT}
${deps.LEAF_NIGHT}
${deps.sunlitText(!!world.options.fineSun)}
${deps.FOG}
${GTAO_WGSL}

fn pow6(x: f32) -> f32 {
  let x2 = x * x;
  return x2 * x2 * x2;
}

struct GtaoSample {
  ao: f32,
  p: vec4f,
  b0: vec2i,
  b1: vec2i,
  frac: vec2f,
  hasHalf: bool,
}

// Single-exit branchless 4-tap bilateral GTAO upsample; exports its 4 vis0Tex voxel-plane weights
// so half-res GI & ReSTIR reuse them with zero extra vis0Tex loads and zero SIMD parity divergence (#1597).
fn sampleGtaoWithPlanes(px: vec2i, linearZ: f32, v0Center: vec4u) -> GtaoSample {
  var out = GtaoSample(1.0, vec4f(1.0), vec2i(0), vec2i(0), vec2f(0.0), false);
  let aoDim = vec2i(shadeExtra.gtaoInfo.xy);
  let maxAo = max(aoDim - vec2i(1), vec2i(0));
  if (shadeExtra.gtaoInfo.z < 0.5) {
    out.ao = clamp(textureLoad(gtaoTex, clamp(px, vec2i(0), maxAo), 0).r, 0.0, 1.0);
  } else {
    let maxFull = max(vec2i(g.res) - vec2i(1), vec2i(0));
    let f = vec2f(px) * 0.5;
    let b0 = clamp(vec2i(floor(f)), vec2i(0), maxAo);
    let b1 = min(b0 + vec2i(1), maxAo);
    let frac = clamp(f - vec2f(b0), vec2f(0.0), vec2f(1.0));
    let c10 = vec2i(b1.x, b0.y);
    let c01 = vec2i(b0.x, b1.y);
    let t00 = textureLoad(gtaoTex, b0, 0);
    let t10 = textureLoad(gtaoTex, c10, 0);
    let t01 = textureLoad(gtaoTex, c01, 0);
    let t11 = textureLoad(gtaoTex, b1, 0);
    let p00 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(b0 * 2, maxFull), 0));
    let p10 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(c10 * 2, maxFull), 0));
    let p01 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(c01 * 2, maxFull), 0));
    let p11 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(b1 * 2, maxFull), 0));
    let invSig = 1.0 / max(linearZ * 0.06, 0.5);
    let omx = 1.0 - frac.x;
    let omy = 1.0 - frac.y;
    let w00 = omx * omy * exp(-abs(t00.g - linearZ) * invSig) * p00;
    let w10 = frac.x * omy * exp(-abs(t10.g - linearZ) * invSig) * p10;
    let w01 = omx * frac.y * exp(-abs(t01.g - linearZ) * invSig) * p01;
    let w11 = frac.x * frac.y * exp(-abs(t11.g - linearZ) * invSig) * p11;
    let wSum = w00 + w10 + w01 + w11;
    let aoVal = select(t00.r, (t00.r * w00 + t10.r * w10 + t01.r * w01 + t11.r * w11) / max(wSum, 1e-5), wSum > 1e-5);
    out = GtaoSample(clamp(aoVal, 0.0, 1.0), vec4f(p00, p10, p01, p11), b0, b1, frac, true);
  }
  return out;
}

fn sampleGtao(px: vec2i, linearZ: f32, v0Center: vec4u) -> f32 {
  return sampleGtaoWithPlanes(px, linearZ, v0Center).ao;
}

struct HalfBilateral {
  b0: vec2i,
  b1: vec2i,
  w: vec4f,
}

// Single-exit branchless 4-tap depth + normal + voxel plane-ID bilateral weight solver (#1597).
// Reuses vis0Tex plane weights from sampleGtaoWithPlanes when half-res dimensions match (0 extra vis0Tex loads)
// and executes straight-line with zero SIMD parity divergence across 8x4 pixel quads.
fn computeHalfBilateral(px: vec2i, n: vec3f, linearZ: f32, v0Center: vec4u, gtaoCache: GtaoSample) -> HalfBilateral {
  let hDim = vec2i(shadeExtra.moonshotInfo.xy);
  let maxH = max(hDim - vec2i(1), vec2i(0));
  var b0 = gtaoCache.b0;
  var b1 = gtaoCache.b1;
  var frac = gtaoCache.frac;
  var p4 = gtaoCache.p;
  if (!gtaoCache.hasHalf || any(vec2i(shadeExtra.gtaoInfo.xy) != hDim)) {
    let maxFull = max(vec2i(g.res) - vec2i(1), vec2i(0));
    let f = vec2f(px) * 0.5;
    b0 = clamp(vec2i(floor(f)), vec2i(0), maxH);
    b1 = min(b0 + vec2i(1), maxH);
    frac = clamp(f - vec2f(b0), vec2f(0.0), vec2f(1.0));
    p4 = vec4f(
      sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(b0 * 2, maxFull), 0)),
      sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(vec2i(b1.x, b0.y) * 2, maxFull), 0)),
      sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(vec2i(b0.x, b1.y) * 2, maxFull), 0)),
      sameVoxelPlane(v0Center, textureLoad(vis0Tex, min(b1 * 2, maxFull), 0)),
    );
  }
  let c10 = vec2i(b1.x, b0.y);
  let c01 = vec2i(b0.x, b1.y);
  let g00 = textureLoad(halfGeomTex, b0, 0);
  let g10 = textureLoad(halfGeomTex, c10, 0);
  let g01 = textureLoad(halfGeomTex, c01, 0);
  let g11 = textureLoad(halfGeomTex, b1, 0);
  let invSig = 1.0 / max(linearZ * 0.08, 1.0);
  let omx = 1.0 - frac.x;
  let omy = 1.0 - frac.y;
  let w00 = select(0.0, omx * omy * exp(-abs(g00.w - linearZ) * invSig) * pow6(max(dot(g00.xyz, n), 0.0)) * p4.x, g00.w > 0.0);
  let w10 = select(0.0, frac.x * omy * exp(-abs(g10.w - linearZ) * invSig) * pow6(max(dot(g10.xyz, n), 0.0)) * p4.y, g10.w > 0.0);
  let w01 = select(0.0, omx * frac.y * exp(-abs(g01.w - linearZ) * invSig) * pow6(max(dot(g01.xyz, n), 0.0)) * p4.z, g01.w > 0.0);
  let w11 = select(0.0, frac.x * frac.y * exp(-abs(g11.w - linearZ) * invSig) * pow6(max(dot(g11.xyz, n), 0.0)) * p4.w, g11.w > 0.0);
  let wSum = w00 + w10 + w01 + w11;
  var outW = vec4f(w00, w10, w01, w11) / max(wSum, 1e-5);
  if (wSum <= 1e-5) {
    let d00 = select(1e9, abs(g00.w - linearZ) + select(50.0, 0.0, p4.x > 0.5), g00.w > 0.0);
    let d10 = select(1e9, abs(g10.w - linearZ) + select(50.0, 0.0, p4.y > 0.5), g10.w > 0.0);
    let d01 = select(1e9, abs(g01.w - linearZ) + select(50.0, 0.0, p4.z > 0.5), g01.w > 0.0);
    let d11 = select(1e9, abs(g11.w - linearZ) + select(50.0, 0.0, p4.w > 0.5), g11.w > 0.0);
    var bestD = d00;
    outW = vec4f(1.0, 0.0, 0.0, 0.0);
    if (d10 < bestD) { bestD = d10; outW = vec4f(0.0, 1.0, 0.0, 0.0); }
    if (d01 < bestD) { bestD = d01; outW = vec4f(0.0, 0.0, 1.0, 0.0); }
    if (d11 < bestD) { outW = vec4f(0.0, 0.0, 0.0, 1.0); }
  }
  return HalfBilateral(b0, b1, outW);
}

fn sampleHalfWithWeights(tex: texture_2d<f32>, hb: HalfBilateral) -> vec4f {
  let v00 = textureLoad(tex, hb.b0, 0);
  let v10 = textureLoad(tex, vec2i(hb.b1.x, hb.b0.y), 0);
  let v01 = textureLoad(tex, vec2i(hb.b0.x, hb.b1.y), 0);
  let v11 = textureLoad(tex, hb.b1, 0);
  return v00 * hb.w.x + v10 * hb.w.y + v01 * hb.w.z + v11 * hb.w.w;
}

struct HalfPair {
  a: vec4f,
  b: vec4f,
}

fn sampleHalfPairWithWeights(texArr: texture_2d_array<f32>, hb: HalfBilateral) -> HalfPair {
  let c10 = vec2i(hb.b1.x, hb.b0.y);
  let c01 = vec2i(hb.b0.x, hb.b1.y);
  let a00 = textureLoad(texArr, hb.b0, 0, 0);
  let a10 = textureLoad(texArr, c10, 0, 0);
  let a01 = textureLoad(texArr, c01, 0, 0);
  let a11 = textureLoad(texArr, hb.b1, 0, 0);
  let b00 = textureLoad(texArr, hb.b0, 1, 0);
  let b10 = textureLoad(texArr, c10, 1, 0);
  let b01 = textureLoad(texArr, c01, 1, 0);
  let b11 = textureLoad(texArr, hb.b1, 1, 0);
  return HalfPair(
    a00 * hb.w.x + a10 * hb.w.y + a01 * hb.w.z + a11 * hb.w.w,
    b00 * hb.w.x + b10 * hb.w.y + b01 * hb.w.z + b11 * hb.w.w,
  );
}

// 4-tap depth + normal + voxel plane-ID bilateral upsample from half-res GI / ReSTIR-DI targets.
fn sampleHalfBilateral(tex: texture_2d<f32>, px: vec2i, n: vec3f, linearZ: f32, v0Center: vec4u, gtaoCache: GtaoSample) -> vec4f {
  return sampleHalfWithWeights(tex, computeHalfBilateral(px, n, linearZ, v0Center, gtaoCache));
}

// 4-tap depth + visSurfTag voxel plane-ID bilateral upsample from compacted half-res reflTex (#601).
fn reflBayerOff(phase: u32) -> vec2i {
  let k = phase & 3u;
  if (k == 0u) { return vec2i(0, 0); }
  if (k == 1u) { return vec2i(1, 1); }
  if (k == 2u) { return vec2i(1, 0); }
  return vec2i(0, 1);
}
fn sampleReflBilateral(px: vec2i, hitT: f32, v0Center: vec4u) -> vec4f {
  let rDim = max(vec2i(shadeExtra.jitter.zw), vec2i(1));
  let maxR = rDim - vec2i(1);
  let maxFull = max(vec2i(g.res) - vec2i(1), vec2i(0));
  let bOff = reflBayerOff(u32(shadeExtra.info.w));
  let f = (vec2f(px) - vec2f(0.5)) * 0.5;
  let b0 = clamp(vec2i(floor(f)), vec2i(0), maxR);
  let b1 = min(b0 + vec2i(1), maxR);
  let frac = clamp(f - vec2f(b0), vec2f(0.0), vec2f(1.0));
  let c00 = b0;
  let c10 = vec2i(b1.x, b0.y);
  let c01 = vec2i(b0.x, b1.y);
  let c11 = b1;
  let r00 = textureLoad(reflTex, c00, 0);
  let r10 = textureLoad(reflTex, c10, 0);
  let r01 = textureLoad(reflTex, c01, 0);
  let r11 = textureLoad(reflTex, c11, 0);
  let fc00 = min(c00 * 2 + bOff, maxFull);
  let fc10 = min(c10 * 2 + bOff, maxFull);
  let fc01 = min(c01 * 2 + bOff, maxFull);
  let fc11 = min(c11 * 2 + bOff, maxFull);
  let p00 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, fc00, 0));
  let p10 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, fc10, 0));
  let p01 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, fc01, 0));
  let p11 = sameVoxelPlane(v0Center, textureLoad(vis0Tex, fc11, 0));
  let t00 = textureLoad(vis1Tex, fc00, 0).x;
  let t10 = textureLoad(vis1Tex, fc10, 0).x;
  let t01 = textureLoad(vis1Tex, fc01, 0).x;
  let t11 = textureLoad(vis1Tex, fc11, 0).x;
  let invSig = 1.0 / max(hitT * 0.08, 1.5);
  let w00 = select(0.0, (1.0 - frac.x) * (1.0 - frac.y) * p00 * exp(-abs(t00 - hitT) * invSig), r00.a >= 0.0 && t00 >= 0.0);
  let w10 = select(0.0, frac.x * (1.0 - frac.y) * p10 * exp(-abs(t10 - hitT) * invSig), r10.a >= 0.0 && t10 >= 0.0);
  let w01 = select(0.0, (1.0 - frac.x) * frac.y * p01 * exp(-abs(t01 - hitT) * invSig), r01.a >= 0.0 && t01 >= 0.0);
  let w11 = select(0.0, frac.x * frac.y * p11 * exp(-abs(t11 - hitT) * invSig), r11.a >= 0.0 && t11 >= 0.0);
  let wSum = w00 + w10 + w01 + w11;
  if (wSum > 1e-5) {
    let col = (r00.rgb * w00 + r10.rgb * w10 + r01.rgb * w01 + r11.rgb * w11) / wSum;
    let outT = (r00.a * w00 + r10.a * w10 + r01.a * w01 + r11.a * w11) / wSum;
    return vec4f(col, outT);
  }
  let ownCoord = clamp(px >> vec2u(1u), vec2i(0), maxR);
  let rOwn = textureLoad(reflTex, ownCoord, 0);
  if (rOwn.a >= 0.0) {
    let v0Own = textureLoad(vis0Tex, min(ownCoord * 2 + bOff, maxFull), 0);
    let ownStuff = v0Own.w & 15u;
    let ownHit = ((v0Own.w >> 23u) & 1u) != 0u;
    let ownMaybeRefl = ownHit && (ownStuff == 11u || ownStuff == 5u || ownStuff == 12u || (v0Own.w & 128u) != 0u || (g.weather.y > 0.01 && ((v0Own.w >> 20u) & 7u) == 3u));
    if (sameVoxelPlane(v0Center, v0Own) > 0.1 || !ownMaybeRefl) {
      return rOwn;
    }
  }
  return vec4f(0.0, 0.0, 0.0, -1.0);
}

// Coarse-to-edge variable-penumbra sun shadow lookup (#601):
//   1. Runs base 2x2 bilinear sunMap check + 4-tap coarse diamond probe (receiver-plane slope-biased).
//   2. Fast early-exit on deep sunlit (1.0) and deep umbra (0.0) pixels with zero extra taps.
//   3. On shadow edges, estimates blocker distance (r - d) from sunMap depths, scales an 8-tap golden-angle
//      Vogel PCF kernel proportionally to blocker distance, and clamps radius along visSurfTag plane edges
//      so penumbras soften cleanly without leaking across distinct voxel planes or thin walls.
fn sunMapTap(L: u32, uvCenter: vec2f, atCenter: vec2i, centerTile: u32, dBase: f32, slopeTexel: vec2f, maxDd: f32, off: vec2f) -> vec2f {
  let wrap = vec2i(${deps.SUN_SIDE - 1});
  let at = (vec2i(floor(uvCenter + off)) + ${deps.SUN_SIDE}) & wrap;
  let tile = u32(at.x >> ${Math.log2(deps.SUN_TILE)}u) + ${deps.SUN_SIDE / deps.SUN_TILE}u * u32(at.y >> ${Math.log2(deps.SUN_TILE)}u);
  var useAt = at;
  if (tile != centerTile) {
    let word = select(g.sunLevel[L].drawn0, g.sunLevel[L].drawn1, (tile >> 5u) >= 4u)[(tile >> 5u) & 3u];
    if (((word >> (tile & 31u)) & 1u) == 0u) { useAt = atCenter; }
  }
  let r = textureLoad(sunMap, useAt, L, 0).r;
  let dd = clamp(dot(off, slopeTexel), -maxDd, maxDd);
  let dTap = dBase + dd;
  let lit = step(r, dTap);
  let bDist = select(0.0, max(r - dTap, 0.0), r > dTap);
  return vec2f(lit, bDist);
}

// A street on a hill is terraces a cell high (the ground's posts every half metre, rounded to cells), and each
// riser shades the cell or two of tread below it when the sun comes from up the hill: dark lines across both lanes
// every metre or two on any grade (#704). The real street is one smooth slope, which the sun lights whole while it
// stands higher than the grade. So a tread that the sun's maps call shaded asks whether what is towards the sun is
// only the next terrace: the ground one cell higher, of the same stuff as the tread, with air over it, within the
// reach of that cell's shadow. A kerb (other stuff), a car, a wall or a stair two cells high is none of those and
// keeps its shadow. Asked only for treads already found shaded whose sunward-most blocker rises no more than two cells
// and a half over them (sunBlock; the probe itself refuses a step of two cells): a lit road, and a road in the shade of
// a building, a pole or a car, pay nothing.
fn terraceUpSun(c: vec3i, level: u32, stuff: u32) -> bool {
  let across = length(g.sun.xz);
  if (g.sun.y <= 0.0 || across < 1e-4) { return false; }
  let way = g.sun.xz / across;
  let reach = min(ceil(across / g.sun.y) + 1.0, 6.0);
  for (var k = 1.0; k <= reach; k += 1.0) {
    let o = vec2i(round(way * k));
    let next = c + vec3i(o.x, 1, o.y);
    let kind = kindNear(next, level);
    if (kind == 0u) { continue; }
    return (kind & 15u) == stuff && !solidNear(next + vec3i(0, 1, 0), level);
  }
  return false;
}

// How far (world units: 10 cm cells at the finest level) the sunward-most solid thing on the last sun line sunlitSoft
// read lies from the point it was asked about, along the sun; times the sun's height it is how far that thing rises
// over the point. A terrace rises a cell, a car or a wall or a stair two cells high more (terraceUpSun's gate).
var<private> sunBlock: f32 = 1e9;

fn sunlitSoft(p: vec3f, nFace: vec3f, level: u32, px: vec2i, v0Center: vec4u) -> f32 {
  let wrap = vec2i(${deps.SUN_SIDE - 1});
  let pU = dot(p, g.sunU);
  let pV = dot(p, g.sunV);
  let pS = dot(p, g.sun) + g.sunFar;
  let nU = dot(nFace, g.sunU);
  let nV = dot(nFace, g.sunV);
  let nS = dot(nFace, g.sun);
  let eU = dot(g.eye, g.sunU);
  let eV = dot(g.eye, g.sunV);
  for (var L = level; L < g.levels; L++) {
    let scale = g.level[L].scale;
    let uv = vec2f(pU * scale + 0.6 * nU, pV * scale + 0.6 * nV);
    let eye = vec2f(eU * scale, eV * scale);
    if (any(abs(uv - eye) > vec2f(${deps.SUN_AROUND * deps.SUN_TILE - 2}.0))) { continue; }
    let uvBase = uv + g.sunLevel[L].base;
    let at = (vec2i(floor(uvBase)) + ${deps.SUN_SIDE}) & wrap;
    let tile = u32(at.x >> ${Math.log2(deps.SUN_TILE)}u) + ${deps.SUN_SIDE / deps.SUN_TILE}u * u32(at.y >> ${Math.log2(deps.SUN_TILE)}u);
    let word = select(g.sunLevel[L].drawn0, g.sunLevel[L].drawn1, (tile >> 5u) >= 4u)[(tile >> 5u) & 3u];
    if (((word >> (tile & 31u)) & 1u) == 0u) { continue; }
    let texel = 1.0 / scale;
    let d = pS + (0.6 * nS + 0.35) * texel;
    let between = uvBase - 0.5;
    let low = vec2i(floor(between)) + ${deps.SUN_SIDE};
    let f = fract(between);
    if ((SHADE_CUT & 8192u) != 0u) { tally += 4u; }
    let r00 = textureLoad(sunMap, low & wrap, L, 0).r;
    let r10 = textureLoad(sunMap, (low + vec2i(1, 0)) & wrap, L, 0).r;
    let r01 = textureLoad(sunMap, (low + vec2i(0, 1)) & wrap, L, 0).r;
    let r11 = textureLoad(sunMap, (low + vec2i(1, 1)) & wrap, L, 0).r;
    sunBlock = max(max(r00, r10), max(r01, r11)) - d;
${world.options.fineSun ? `    if (((((bitcast<u32>(r00) & u32(d < r00)) | (bitcast<u32>(r10) & u32(d < r10)) | (bitcast<u32>(r01) & u32(d < r01)) | (bitcast<u32>(r11) & u32(d < r11)))) & 1u) != 0u) { return -2.0; }\n` : ''}    let s00 = step(r00, d);
    let s10 = step(r10, d);
    let s01 = step(r01, d);
    let s11 = step(r11, d);
    let baseVis = mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
    if (L > 2u || (SHADE_CUT & 256u) != 0u) { return baseVis; }

    if ((SHADE_CUT & 8192u) != 0u) { tally += 4u; }
    let invNds = -texel / max(nS, 0.18);
    let slopeTexel = vec2f(nU * invNds, nV * invNds);
    let maxDd = 6.0 * texel;

    // Coarse diamond probe at +-3.0 texels detects penumbra zones while fast-exiting deep lit/umbra regions.
    let c0 = sunMapTap(L, uvBase, at, tile, d, slopeTexel, maxDd, vec2f(3.0, 0.0));
    let c1 = sunMapTap(L, uvBase, at, tile, d, slopeTexel, maxDd, vec2f(-3.0, 0.0));
    let c2 = sunMapTap(L, uvBase, at, tile, d, slopeTexel, maxDd, vec2f(0.0, 3.0));
    let c3 = sunMapTap(L, uvBase, at, tile, d, slopeTexel, maxDd, vec2f(0.0, -3.0));
    let coarseLit = c0.x + c1.x + c2.x + c3.x;
    if (baseVis >= 0.999 && coarseLit >= 3.99) { return 1.0; }
    if (baseVis <= 0.001 && coarseLit <= 0.01) { return 0.0; }

    // Blocker-distance estimation from occluded base + coarse taps.
    var bSum = c0.y + c1.y + c2.y + c3.y;
    var bCnt = (1.0 - c0.x) + (1.0 - c1.x) + (1.0 - c2.x) + (1.0 - c3.x);
    if (r00 > d) { bSum += r00 - d; bCnt += 1.0; }
    if (r10 > d) { bSum += r10 - d; bCnt += 1.0; }
    if (r01 > d) { bSum += r01 - d; bCnt += 1.0; }
    if (r11 > d) { bSum += r11 - d; bCnt += 1.0; }
    let avgBlocker = bSum / max(bCnt, 1.0);
    var penR = clamp(avgBlocker * 0.024 * scale, 0.65, 5.2);

    // visSurfTag edge-aware clamp: keep penumbras crisp along plane boundaries & thin walls so shadows never bleed across.
    let maxFull = max(vec2i(g.res) - vec2i(1), vec2i(0));
    let eL = sameVoxelPlane(v0Center, textureLoad(vis0Tex, clamp(px + vec2i(-1, 0), vec2i(0), maxFull), 0));
    let eR = sameVoxelPlane(v0Center, textureLoad(vis0Tex, clamp(px + vec2i(1, 0), vec2i(0), maxFull), 0));
    let eU = sameVoxelPlane(v0Center, textureLoad(vis0Tex, clamp(px + vec2i(0, -1), vec2i(0), maxFull), 0));
    let eD = sameVoxelPlane(v0Center, textureLoad(vis0Tex, clamp(px + vec2i(0, 1), vec2i(0), maxFull), 0));
    let onPlane = min(min(eL, eR), min(eU, eD));
    penR *= mix(0.32, 1.0, onPlane);

    // 8-tap golden-angle Vogel disk PCF weighted smoothly with continuous bilinear center tap.
    if ((SHADE_CUT & 8192u) != 0u) { tally += 8u; }
    let wBase = mix(2.2, 0.75, smoothstep(0.75, 2.4, penR));
    var sumLit = baseVis * wBase;
    var sumW = wBase;
    for (var k = 0; k < 8; k++) {
      let off = SUN_VOGEL_8[k] * penR;
      let tap = sunMapTap(L, uvBase, at, tile, d, slopeTexel, maxDd, off);
      // Downweight shallow self-shadow taps on offset probes when center is lit to prevent thin-wall leak.
      let thinGuard = select(1.0, 0.25, tap.x < 0.5 && baseVis > 0.75 && tap.y < 1.2 * texel);
      sumLit += tap.x * thinGuard;
      sumW += thinGuard;
    }
    return clamp(sumLit / max(sumW, 1e-4), 0.0, 1.0);
  }
  return -1.0;
}

// Material-aware analytic sub-cell micro-bevel chamfer normal perturbation (#601, #1560).
// Smoothly widens and fades against pixel footprint (wide) so far edges never shimmer.
// When v2Bevel is false (?bricksurf=0), matches the baseline uniform 0.16-cell / 0.56 bevel exactly.
fn microBevelNormal(n: vec3f, rd: vec3f, cellLocal: vec3i, level: u32, qc: vec3f, wide: f32, stuff: u32, v2Bevel: bool) -> vec3f {
  let bevelFade = select(smoothstep(2.0, 6.0, wide), smoothstep(1.6, 5.5, wide), v2Bevel);
  var bn = n;
  if (bevelFade > 0.001) {
    // Material-calibrated chamfer width (in cell fractions, 1 cell = 10 cm) and strength:
    // metal = crisp machined bevel; brick/stone = worn masonry arris; concrete = cast chamfer; wood/plaster = clean trim.
    var effW = 0.16;
    var str = 0.56 * bevelFade;
    if (v2Bevel) {
      var baseW = 0.14;
      var baseStr = 0.52;
      if (stuff == 12u) { baseW = 0.11; baseStr = 0.72; }
      else if (stuff == 8u || stuff == 2u) { baseW = 0.17; baseStr = 0.58; }
      else if (stuff == 7u) { baseW = 0.14; baseStr = 0.54; }
      else if (stuff == 10u || stuff == 9u || stuff == 14u) { baseW = 0.13; baseStr = 0.46; }
      // Anti-alias chamfer width against screen pixel footprint to prevent sub-pixel edge shimmer.
      effW = max(baseW, min(0.28, 0.85 / max(wide, 1.0)));
      str = baseStr * (baseW / effW) * bevelFade;
    }

    var uAxis = vec3i(1, 0, 0);
    var vAxis = vec3i(0, 0, 1);
    if (abs(n.x) > 0.5) { uAxis = vec3i(0, 1, 0); vAxis = vec3i(0, 0, 1); }
    else if (abs(n.z) > 0.5) { uAxis = vec3i(1, 0, 0); vAxis = vec3i(0, 1, 0); }
    let fu = clamp(dot(qc, vec3f(uAxis)), 0.0, 1.0);
    let fv = clamp(dot(qc, vec3f(vAxis)), 0.0, 1.0);
    let du = min(fu, 1.0 - fu);
    let dv = min(fv, 1.0 - fv);
    if (du < effW || dv < effW) {
      let nInt = vec3i(round(n));
      var tilt = vec3f(0.0);
      if (du < effW) {
        let su = select(-1, 1, fu >= 0.5);
        let dirU = uAxis * su;
        if (!solidNear(cellLocal + dirU, level) && !solidNear(cellLocal + dirU + nInt, level)) {
          let t = 1.0 - smoothstep(0.0, effW, du);
          let s = t * t * (3.0 - 2.0 * t);
          tilt += vec3f(dirU) * (s * str);
        }
      }
      if (dv < effW) {
        let sv = select(-1, 1, fv >= 0.5);
        let dirV = vAxis * sv;
        if (!solidNear(cellLocal + dirV, level) && !solidNear(cellLocal + dirV + nInt, level)) {
          let t = 1.0 - smoothstep(0.0, effW, dv);
          let s = t * t * (3.0 - 2.0 * t);
          tilt += vec3f(dirV) * (s * str);
        }
      }
      if (dot(tilt, tilt) > 1e-6) {
        var cand = normalize(n + tilt);
        let ndv = dot(cand, -rd);
        if (ndv < 0.06) {
          let baseNdv = dot(n, -rd);
          let fracKeep = clamp((baseNdv - 0.06) / max(baseNdv - ndv, 1e-4), 0.0, 1.0);
          cand = normalize(mix(n, cand, fracKeep));
        }
        bn = cand;
      }
    }
  }
  return bn;
}

// Shared cell-thickness traversal along sun direction for backlit foliage canopy & fabric awning SSS (#601).
// Returns traversed cell count in [1..maxSteps] if exiting into open air, or -1.0 if blocked by opaque/thick geometry.
fn cellThickness(cellLocal: vec3i, dir: vec3f, level: u32, wantStuff: u32, maxSteps: i32) -> f32 {
  var thick = -1.0;
  for (var step = 1; step <= maxSteps; step++) {
    let probe = cellLocal + vec3i(round(dir * f32(step)));
    let kv = kindNear(probe, level);
    if (kv == 0u) {
      thick = f32(step);
      break;
    }
    if ((kv & 15u) != wantStuff) {
      thick = -1.0;
      break;
    }
  }
  return thick;
}

fn cloud(p: vec2f) -> f32 {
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
fn skyBasePhys(rd: vec3f) -> vec3f {
  let analytic = skyBase(rd);
  let lutBlend = shadeExtra.atmoInfo.x;
  if (lutBlend <= 0.001) { return analytic; }
  let physSun = shadeExtra.skySunDir.xyz;
  let expo = shadeExtra.skyExposures.x;
  var phys = sampleSkyView(rd, physSun) * expo;
  if (rd.y < 0.0) {
    let horiz = sampleSkyView(normalize(vec3f(rd.x, 0.015, rd.z)), physSun) * expo;
    phys = mix(phys, horiz * 0.72, clamp(-rd.y * 6.0, 0.0, 1.0));
  }
  // Soft-rolloff only extreme >3.0 linear sun-core Mie spikes so golden-hour sky keeps warm luminous glow (#810).
  phys = phys / (vec3f(1.0) + max(phys - vec3f(3.0), vec3f(0.0)) * 0.28);
  let dayFade = shadeExtra.skyOvercast.w;
  let ov = shadeExtra.skyOvercast.x;
  if (ov > 0.001) {
    let lum = dot(phys, vec3f(0.2126, 0.7152, 0.0722));
    // Cool coastal slate-blue mist sky so overcast/foggy glass reflections never read flat tan/beige.
    let grey = mix(vec3f(0.022, 0.028, 0.044), vec3f(0.50, 0.57, 0.67), dayFade);
    phys = mix(phys, mix(vec3f(lum), grey, 0.78), ov * 0.90);
  }
  let up = clamp(rd.y, 0.0, 1.0);
  let nightFloor = mix(vec3f(0.020, 0.030, 0.054), vec3f(0.004, 0.007, 0.020), pow(up, 0.55));
  phys = max(phys, nightFloor * (1.0 - dayFade * 0.92));
  return mix(analytic, phys, lutBlend);
}
// Style C Bay water sky reflection (#1159): matches march-trace's reflSkyWaterBasePhys so open Bay water has
// zero step seam at the reflection trace cutoff and split/inline paths agree.
fn skyWaterBasePhys(rd: vec3f) -> vec3f {
  let liftRd = normalize(vec3f(rd.x, max(rd.y, 0.14), rd.z));
  let analytic = skyBaseRaw(liftRd) * g.skyGain.y * 0.90;
  let lutBlend = shadeExtra.atmoInfo.x;
  if (lutBlend <= 0.001) { return analytic; }
  let physSun = shadeExtra.skySunDir.xyz;
  let expo = shadeExtra.skyExposures.y * 0.90;
  var phys = sampleSkyView(liftRd, physSun) * expo;
  phys = phys / (vec3f(1.0) + max(phys - vec3f(2.2), vec3f(0.0)) * 0.38);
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

// Analytical backlit translucent magenta V-wall cyclorama standing on the podium floor in nfs-neon (garage ref B).
// Evaluates cleanly BOTH above and below the horizon so the wall reaches y = 0.0 seamlessly with zero mid-air cutoff!
fn evalNeonVWall(ro: vec3f, rd: vec3f, maxT: f32) -> vec4f {
  if (tubeLights.header.y <= 0.5 || tubeLights.header.x < 8.0) { return vec4f(0.0); }
  if (tubeLights.tubes[0].col.r <= 0.85 || tubeLights.tubes[0].col.b <= 0.30 || tubeLights.tubes[0].col.g >= 0.25) { return vec4f(0.0); }
  if (rd.x <= 0.05) { return vec4f(0.0); }
  let sc = tubeLights.stage.xyz;
  let tWall = (sc.x + 38.0 - ro.x) / rd.x;
  if (tWall <= 0.0 || tWall >= maxT) { return vec4f(0.0); }
  let wp = ro + rd * tWall - sc;
  if (wp.y < 0.0 || wp.y > 76.0) { return vec4f(0.0); }
  // Inner backlit V-portal + right outer backlit translucent cyclorama panel, both grounded cleanly at wp.y = 0.0!
  let vCenter = abs(wp.z - 1.0) - wp.y * 0.69;
  let vInner = smoothstep(2.0, -3.0, vCenter) * smoothstep(0.0, 5.0, wp.y);
  let vRight = smoothstep(28.0, 38.0, wp.z - wp.y * 0.24) * smoothstep(0.0, 3.0, wp.y);
  let panelGlow = clamp(vInner * 0.72 + vRight * 0.72, 0.0, 0.94);
  if (panelGlow <= 0.002) { return vec4f(0.0); }
  let neonGain = select(1.0, wbKnobs.lighting1.w, wbKnobs.fx1.y > 0.5);
  let col = vec3f(1.58, 0.22, 0.62) * (panelGlow * (0.48 + 0.52 * smoothstep(0.0, 38.0, wp.y)) * neonGain);
  return vec4f(col, 1.0);
}

fn sky(rd: vec3f, cloudWeight: f32) -> vec3f {
  ${useF16 ? 'var col = vec3<f16>(min(max(skyBasePhys(rd), vec3f(0.0)), vec3f(60000.0)));' : 'var col = skyBasePhys(rd);'}
  let toward = max(dot(rd, g.sun), 0.0);
  if (g.day > 0.0) {
    let haloScale = mix(1.0, mix(0.26, 0.12, g.low), shadeExtra.atmoInfo.x);
    let discScale = mix(1.0, mix(0.55, 0.22, g.low), shadeExtra.atmoInfo.x);
    let horizonBand = 1.0 - smoothstep(0.02, 0.36, max(rd.y, 0.0));
    let goldenAureole = pow(toward, 10.0) * 0.20 * g.low * (1.0 - shadeExtra.skyOvercast.x) * horizonBand;
    let sunGlow = min((g.lightSun.rgb * (pow(toward, 900.0) * g.cloudTintSun.a * discScale + pow(toward, 60.0) * 0.35 * haloScale) + g.lightSun.rgb * vec3f(1.06, 0.85, 0.58) * goldenAureole) * g.day, vec3f(60000.0));
    ${useF16 ? 'col += vec3<f16>(sunGlow);' : 'col += sunGlow;'}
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
    let moonAdd = vec3f(0.8, 0.86, 1.0) * (disc * 0.9 + halo) * (1.0 - g.day) * moonVis;
    ${useF16 ? 'col += vec3<f16>(moonAdd);' : 'col += moonAdd;'}
  }
  if (g.day < 0.98 && rd.y > 0.0) {
    let cell = rd * 220.0;
    let square = vec3i(floor(cell));
    var star = hash3i(square, 19u);
    if (star > 0.9965) { star *= 1.0 - smoothstep(0.6, 1.4, length(cell - normalize(vec3f(square) + 0.5) * 220.0) / (220.0 * g.pixel)); }
    let starAdd = vec3f(0.9, 0.93, 1.0) * smoothstep(0.9965, 1.0, star) * (1.0 - g.day) * smoothstep(0.02, 0.3, rd.y) * 0.9 * clamp(1.0 - (g.skyZenith.g - 0.012) * 40.0, 0.0, 1.0);
    ${useF16 ? 'col += vec3<f16>(starAdd);' : 'col += starAdd;'}
  }
  if (g.air.y > 0.001 && cloudWeight > 0.001 && rd.y > 0.015) {
    // The 2D cloud deck is fixed to the world, not the march's 64-cell corner (#407).
    let eye = shadeExtra.anchorInfo.xyz + g.eye;
    let far = (15000.0 - eye.y) / rd.y;
    let at = (eye.xz + rd.xz * far) / 9000.0 + vec2f(g.time * 0.004, g.time * 0.0015);
    let thick = cloud(at);
    // Soften reflected legacy clouds when volumetric clouds drive the primary sky so glass reflections
    // harmonize naturally without harsh 2D cloud band cutouts.
    let softReflect = shadeExtra.atmoInfo.y > 0.5;
    let cover = smoothstep(select(0.45, 0.40, softReflect), select(0.64, 0.74, softReflect), thick) * smoothstep(0.015, 0.16, rd.y) * g.air.y;
    if (cover > 0.0) {
      var body = mix(vec3f(1.0, 0.98, 0.94), vec3f(0.6, 0.65, 0.76), smoothstep(0.54, 0.78, thick));
      if (g.low > 0.0 || g.day < 1.0) { body *= mix(g.cloudTint.rgb, g.cloudTintSun.rgb, toward); }
      let cloudCol = min(body * mix(1.25, 1.85, g.day), vec3f(60000.0));
      ${useF16 ? 'col = mix(col, vec3<f16>(cloudCol), f16(cover * 0.92 * cloudWeight));' : 'col = mix(col, cloudCol, cover * 0.92 * cloudWeight);'}
    }
  }
  if (USE_STUDIO_PODIUM) {
    let studioDark = tubeLights.header.y;
    if (studioDark > 0.001) {
      var darkSky = vec3f(0.0002, 0.0003, 0.0005);
      let vw = evalNeonVWall(g.eye, rd, 1e9);
      darkSky += vw.rgb;
      return mix(vec3f(col), darkSky, studioDark);
    }
  }
  return vec3f(col);
}

// A wall askew to the cells is steps: long faces that look one way, and where it steps a riser a cell or two wide
// that looks another. Lit a face at a time, a riser takes the sun its wall does not, and a tower turned nine degrees
// from the grid was striped down its height (the Pyramid from Columbus Ave, #255). This is the way the wall looks
// that the face n of the cell c is a step in: the way the riser's open end looks, where the riser is one cell wide or
// two and the wall's face goes on behind that end for longer than the riser is wide. A wall's own corner (both
// faces go on) and a post or a fin (neither does) are lit as they stand.
fn stepWall(c: vec3i, n: vec3i, L: u32) -> vec3i {
  let t = vec3i(n.z, 0, n.x);
  let a = c + t;
  let b = c - t;
  let openA = !solidNear(a, L);
  let openB = !solidNear(b, L);
  var outA = false;
  var outB = false;
  if (!openA && !openB) { outA = solidNear(a + n, L); outB = solidNear(b + n, L); }
  // The riser's cell at its open end, the way that end looks, and how wide the riser is.
  var end = c;
  var n2 = t;
  var wide = 1;
  if (openA != openB) {
    n2 = select(-t, t, openA);
    if (solidNear(c - n2, L) && !solidNear(c - n2 + n, L)) {
      if (solidNear(c - n2 * 2, L) && !solidNear(c - n2 * 2 + n, L)) { return n; }
      wide = 2;
    }
  } else {
    // The inner cell of a riser two wide: the wall steps out on one side of it, and two cells the other way is open.
    if (openA || outA == outB) { return n; }
    n2 = select(t, -t, outA);
    if (solidNear(c + n2 * 2, L)) { return n; }
    end = c + n2;
    wide = 2;
  }
  for (var k = 1; k <= wide; k++) {
    if (!solidNear(end - n * k, L) || solidNear(end - n * k + n2, L)) { return n; }
  }
  return n2;
}

fn worldSolid(q: vec3f) -> bool {
  let lv1 = g.level[1];
  let rel1 = (q - lv1.boxMin) * lv1.scale;
  if (all(rel1 >= vec3f(0.0)) && all(rel1 < lv1.boxSize)) { return solidAt(vec3i(floor(rel1)), 1u); }
  return false;
}
fn worldClear(p: vec3f, n: vec3f, lPos: vec3f) -> f32 {
  let a = p + n * 2.5 + vec3f(0.0, 2.5, 0.0);
  let b = lPos + vec3f(0.0, 1.5, 0.0);
  var vis = 1.0;
  if (worldSolid(mix(a, b, 0.36))) { vis -= 0.7; }
  if (worldSolid(mix(a, b, 0.68))) { vis -= 0.7; }
  return max(vis, 0.0);
}
${localLightsEval({ withOcclusion: true, withWet: true })}
${NIGHT_SURFACE_WGSL}

${WET_LAMP_WGSL}

// 512-light 3D frustum-clustered local-light evaluator using unified GGX + multiscattering PBR,
// unified attenuation/spot cone, and separated diffuse/specular HDR compression (#1492).
// (lights.ts scales cluster radiance by dHalf^2 and stores dHalf in extra.x, shadow in extra.y, focus in extra.w).
fn evalClusteredLocalLights(
  p: vec3f,
  n: vec3f,
  rd: vec3f,
  albedo: vec3f,
  rough: f32,
  metallic: f32,
  clearcoat: f32,
  wetSurface: f32,
  allowOcclude: bool,
  viewDist: f32,
  screenUv: vec2f,
  linDepth: f32,
) -> vec3f {
  if (clusterParams.counts.x == 0u || linDepth >= clusterParams.upFar.w) { return vec3f(0.0); }
  let cIdx = clusterIndexFor(screenUv, linDepth);
  if (cIdx >= clusterParams.counts.w) { return vec3f(0.0); }
  let cell = clusterGrid[cIdx];
  if (cell.count == 0u) { return vec3f(0.0); }
  let quality = localLights.info.y;
  let V = -rd;
  let occOn = LOCAL_OCCLUDE && allowOcclude && viewDist < 600.0 && (localLights.info.z & 1u) != 0u;
  let wet = localLights.grid.w * wetSurface;
  let back = reflect(rd, vec3f(0.0, 1.0, 0.0));
  let side = normalize(vec2f(-rd.z, rd.x) + vec2f(0.00001, 0.0));
  ${useF16 ? 'var diffSum = vec3<f16>(0.0h);\n  var specSum = vec3<f16>(0.0h);' : 'var diffSum = vec3f(0.0);\n  var specSum = vec3f(0.0);'}
  let lim = min(cell.count, clusterParams.counts.y);
  let poolCap = clusterParams.counts.z;
  for (var i = 0u; i < lim; i = i + 1u) {
    let slot = cell.offset + i;
    if (slot >= poolCap) { break; }
    let li = clusterLightIndices[slot];
    if (li >= clusterParams.counts.x) { continue; }
    let l = clusterLights[li];
    let toL = l.posRange.xyz - p;
    let d2 = dot(toL, toL);
    let range = max(l.posRange.w, 1e-4);
    let r2 = range * range;
    if (d2 >= r2 || d2 <= 1e-6) { continue; }
    let invD = inverseSqrt(d2);
    let L = toL * invD;
    let spot = localLightSpot(L, l.dirInner.xyz, l.colorType.w, l.dirInner.w, l.extra.w);
    if (spot <= 0.0) { continue; }
    let att = localLightAttenuation(d2, r2, l.extra.x);
    let ndl = dot(n, L);
    if (ndl <= -0.04) { continue; }
    var rad = l.colorType.rgb * (att * spot);
    if (USE_CLUSTER_GOBO) {
      rad *= sampleClusterGobo(l, clusterGobos[li], p);
    }
    if (occOn && l.extra.y > 0.5 && (abs(n.y) < 0.5 || d2 > 10000.0) && d2 > 900.0 && (rad.r + rad.g + rad.b) * max(max(ndl, 0.0), 0.12) > 0.10) {
      let vis = worldClear(p, n, l.posRange.xyz);
      if (vis <= 0.01) { continue; }
      rad *= vis;
    }
    if (!FAST_SHADE && quality >= 1u) {
      let brdf = evalLocalGgxBrdf(n, V, L, albedo, rough, metallic, clearcoat);
      ${useF16 ? 'diffSum = vec3<f16>(min(vec3f(diffSum) + max(albedo * rad * brdf.diffFactor, vec3f(0.0)), vec3f(60000.0)));' : 'diffSum += albedo * rad * brdf.diffFactor;'}
      if (ndl > 0.0) {
        let specBoost = localLightSpecBoost(l.extra.w);
        var sAdd = rad * (brdf.specFactor * specBoost);
        if (wet > 0.02) {
          sAdd += rad * (wetLightSheen(back, side, L, brdf.ndh, wet) * specBoost);
        }
        ${useF16 ? 'specSum = vec3<f16>(min(vec3f(specSum) + max(sAdd, vec3f(0.0)), vec3f(60000.0)));' : 'specSum += sAdd;'}
      }
    } else {
      let diff = select(pow(max(ndl, 0.0), 0.72), max(ndl, 0.0), FAST_SHADE);
      ${useF16 ? 'diffSum = vec3<f16>(min(vec3f(diffSum) + max(albedo * rad * diff, vec3f(0.0)), vec3f(60000.0)));' : 'diffSum += albedo * rad * diff;'}
    }
  }
  return compressLocalLightHdr(vec3f(diffSum), vec3f(specSum));
}

// Light the clustered local lights send back along -rd off a retroreflective surface (lane paint, sign sheeting):
// retro is the surface's share of a sign's sheeting (RETRO_PAINT for paint). Only retroreflective pixels run it, in both
// the ReSTIR and the clustered paths, so it is the same with ReSTIR on or off. No occlusion: what a headlight
// reaches straight back along the look is in view. Softly limited apart from the diffuse sum so a sign can outshine it.
fn retroLocalLights(p: vec3f, n: vec3f, rd: vec3f, albedo: vec3f, retro: f32, screenUv: vec2f, linDepth: f32) -> vec3f {
  if (clusterParams.counts.x == 0u || linDepth >= clusterParams.upFar.w) { return vec3f(0.0); }
  let cIdx = clusterIndexFor(screenUv, linDepth);
  if (cIdx >= clusterParams.counts.w) { return vec3f(0.0); }
  let cell = clusterGrid[cIdx];
  var sum = vec3f(0.0);
  let lim = min(cell.count, clusterParams.counts.y);
  for (var i = 0u; i < lim; i = i + 1u) {
    let slot = cell.offset + i;
    if (slot >= clusterParams.counts.z) { break; }
    let li = clusterLightIndices[slot];
    if (li >= clusterParams.counts.x) { continue; }
    let l = clusterLights[li];
    let toL = l.posRange.xyz - p;
    let d2 = dot(toL, toL);
    let range = max(l.posRange.w, 1e-4);
    if (d2 >= range * range || d2 <= 1e-6) { continue; }
    let L = toL * inverseSqrt(d2);
    let back = retroReturn(L, rd, n);
    if (back < 0.004) { continue; }
    var spot = 1.0;
    if (l.colorType.w > -1.5) {
      let u = clamp((dot(-L, l.dirInner.xyz) - l.colorType.w) / max(l.dirInner.w - l.colorType.w, 0.001), 0.0, 1.0);
      spot = u * u * (3.0 - 2.0 * u);
    }
    let norm2 = d2 / (range * range);
    let win = 1.0 - norm2 * norm2;
    let srcR = max(l.extra.x, 1.0);
    sum += l.colorType.rgb * (win * win / (srcR * srcR + d2) * spot * back);
  }
  let ret = albedo * sum * (RETRO_GAIN * retro);
  let peak = max(ret.r, max(ret.g, ret.b));
  return ret / (1.0 + max(peak - 2.0, 0.0) * 0.6);
}

fn openness(p: vec3f, n: vec3f, hit: Hit, ground: bool) -> f32 {
  let lv = g.level[hit.level];
  let front = hit.cell - lv.cells + vec3i(n);
  var u = vec3i(1, 0, 0);
  var v = vec3i(0, 0, 1);
  if (abs(n.x) > 0.5) { u = vec3i(0, 1, 0); } else if (abs(n.z) > 0.5) { v = vec3i(0, 1, 0); }
  let q = (p - lv.boxMin) * lv.scale - vec3f(hit.cell - lv.cells);
  let fu = clamp(dot(q, vec3f(u)), 0.0, 1.0);
  let fv = clamp(dot(q, vec3f(v)), 0.0, 1.0);
  let entry = sectorOf(front, hit.level);
  let whole = entry == 0u || (entry & UNIFORM) != 0u;
  var rootLo = 0u; var rootHi = 0u; var rootChild = 0u;
  var mid = 0u;
  if (!whole) { rootLo = pool[entry]; rootHi = pool[entry + 1u]; rootChild = pool[entry + 2u]; mid = midOf(entry, rootLo, rootHi, rootChild, front); }
  var side = array<f32, 4>(0.0, 0.0, 0.0, 0.0);
  for (var i = 0; i < 4; i++) {
    let c = front + select(u, v, i >= 2) * select(-1, 1, (i & 1) == 1);
    if (all((c >> vec3u(6u)) == (front >> vec3u(6u)))) {
      if (entry != 0u) {
        if (!whole && all((c >> vec3u(4u)) == (front >> vec3u(4u)))) { side[i] = f32(solidInMid(entry, mid, c)); } else { side[i] = f32(solidIn(entry, rootLo, rootHi, rootChild, c)); }
      }
      if (ground && side[i] > 0.5) {
        let over = kindAt(c + vec3i(0, 1, 0), hit.level);
        if (over == 0u || (over & 79u) == 71u) { side[i] = 0.0; }
      }
    } else {
      let other = sectorOf(c, hit.level);
      if (other != 0u) {
        if ((other & UNIFORM) != 0u) { side[i] = f32((other & 0xffffu) != 0u); } else { side[i] = f32(solidIn(other, pool[other], pool[other + 1u], pool[other + 2u], c)); }
      }
    }
  }
  let w = side[0]; let e = side[1]; let s = side[2]; let nn = side[3];
  let c00 = 3.0 - (w + s + w * s);
  let c10 = 3.0 - (e + s + e * s);
  let c01 = 3.0 - (w + nn + w * nn);
  let c11 = 3.0 - (e + nn + e * nn);
  return mix(mix(c00, c10, fu), mix(c01, c11, fu), fv) / 3.0;
}

struct Lettered { light: vec3f, own: bool, board: bool }
fn lettered(p: vec3f, n: vec3f, lamp: bool) -> Lettered {
  var out = Lettered(vec3f(0.0), false, false);
  let count = u32(looks.letters[0].w);
  if (count == 0u || any(p < looks.letters[0].xyz) || any(p > looks.letters[1].xyz)) { return out; }
  for (var i = 0u; i < min(count, ${deps.LIT_LETTERS}u); i++) {
    let a = looks.letters[2u + 2u * i];
    let b = looks.letters[3u + 2u * i];
    let facing = u32(floor(b.w));
    let hue = (fract(b.w) - 0.5) * 2.0;
    let out_ = array<vec3f, 4>(vec3f(-1.0, 0.0, 0.0), vec3f(0.0, 0.0, -1.0), vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0))[min(facing, 3u)];
    let colour = vec3f(1.0, 0.74 + 0.06 * hue, 0.46 + 0.12 * hue);
    let inside = all(p >= a.xyz - vec3f(0.5)) && all(p <= b.xyz + vec3f(0.5));
    if (inside) {
      out.board = true;
      if (lamp) {
        out.own = true;
        out.light = min(mix(colour, vec3f(1.0, 0.95, 0.84), 0.4) * 1.15 * select(0.35, 1.0, dot(n, out_) > 0.5) * a.w, vec3f(1.19));
        return out;
      }
    }
    if (a.w <= 0.0) { continue; }
    let size = max(b.y - a.y, 1.0);
    let to = (a.xyz + b.xyz) * 0.5 + out_ * size * 0.25 - p;
    let falls = 1.0 / (1.0 + dot(to, to) / (size * size * 0.3));
    out.light += colour * a.w * falls * max(dot(n, normalize(to)), 0.0);
  }
  out.light *= 0.6;
  return out;
}

const PANE_LIGHT = ${deps.PANE_LIGHT};
struct WindowGlow { power: f32, tint: vec3f }
fn litWindow(fine: vec3i) -> f32 {
  let w = hash3i(vec3i(fine.x >> 4u, fine.y / 30, fine.z >> 4u), 23u);
  return smoothstep(0.7, 0.72, w) * (0.35 + 0.65 * fract(w * 17.0));
}${STYLE_C ? `
// Style C rain night (#1117 round 5, style.ts NIGHT_RAIN_SPILL): how much a lit room behind this brick throws onto it, by
// litWindow's rooms (1.6 m by one 3 m storey), strongest at the windows' height and none by the floor slabs.
fn rainSpill(fine: vec3i) -> f32 { let fy = f32(((fine.y % 30) + 30) % 30); return litWindow(fine) * smoothstep(3.0, 9.0, fy) * (1.0 - smoothstep(22.0, 29.0, fy)); }` : ''}
${UPPER_WINDOW_PARALLAX_WGSL}
// Coherent per-window night lighting (#352, #1562): bay.rs encodes procedural window states in GLASS colour
// indices 242..247 (sealed upper-story parallax) and 248..255 (ground-floor / storefront / breached).
${STYLE_C ? warmWindowWgsl('windowGlow', 'WindowGlow') : 'fn windowGlow'}(ci: u32, fine: vec3i) -> WindowGlow {
  let wci = select(ci, ci + 6u, ci >= ${UPPER_WINDOW_CI_MIN}u && ci < 248u);
  if (wci >= 248u) {
    if (wci == 248u) { return WindowGlow(0.0, vec3f(0.0)); }
    if (wci == 249u) { return WindowGlow(0.45, vec3f(1.0, 0.64, 0.30)); }
    if (wci == 250u) { return WindowGlow(0.68, vec3f(1.0, 0.68, 0.36)); }
    if (wci == 251u) { return WindowGlow(0.90, vec3f(1.0, 0.74, 0.42)); }
    if (wci == 252u) { return WindowGlow(0.78, vec3f(1.0, 0.82, 0.56)); }
    if (wci == 253u) { return WindowGlow(0.72, vec3f(0.64, 0.80, 1.0)); }
    if (wci == 254u) { return WindowGlow(0.84, vec3f(1.0, 0.76, 0.46)); }
    return WindowGlow(1.00, vec3f(1.0, 0.84, 0.58));
  }
  let w = max(litWindow(fine), select(0.0, 0.8, ci == 146u));
  let warm = mix(vec3f(1.0, 0.66, 0.34), vec3f(0.62, 0.78, 1.0), step(0.93, fract(w * 91.0)));
  return WindowGlow(w, warm);
}
fn inBlock(fine: vec3i) -> vec2f {
  return vec2f(f32(fine.x - i32(floor(f32(fine.x) / 1280.0)) * 1280), f32(fine.z - i32(floor(f32(fine.z) / 800.0)) * 800));
}
fn leavingShadow(ro: vec3f, rd: vec3f, hit: Hit) -> f32 {
  let lv = g.level[hit.level];
  let fine = (hit.kind & 64u) != 0u;
  if (fine && hit.out > hit.t) { return hit.out + 0.0003 / lv.scale; }
  let size = select(1.0, 0.125, fine);
  let q0 = (ro - lv.boxMin) * lv.scale / size;
  let c = floor(q0 + rd * (hit.t * lv.scale / size) + rd * 0.001);
  let out = ((c + max(sign(rd), vec3f(0.0))) - q0) * ((size / rd) / lv.scale);
  return max(min(out.x, min(out.y, out.z)), hit.t) + 0.002 * size / lv.scale;
}

struct PrimaryLit { col: vec3f, n: vec3f, rough: f32, alpha: f32, albedo: vec3f, metallic: f32, trailMirror: f32 }

fn nightPanePattern(p: vec3f, n: vec3f, fine: vec3i, dist: f32, ci: u32) -> f32 {
  let sideways = abs(n.x) > abs(n.z);
  let u = select(p.x, p.z, sideways) * 0.1;
  let v = p.y * 0.1;
  // Procedural building windows (ci >= 248) already have real 10 cm voxel mullions from bay.rs:
  // add room-coherent ceiling falloff, partial blinds, and soft interior depth without misaligned world mullions (#352).
  // Use exact integer cell height (fine.y, 30 cells = 3 m floor) so blinds and gradients stay world-locked across anchor steps.
  ${STYLE_C && world.options.surveyedWalls ? '// The shops have their own fittings instead of residential blinds.\n  if (ci >= 254u) { return 1.0; }' : ''}
  if (ci >= ${UPPER_WINDOW_CI_MIN}u) {
    let roomH = hash3i(vec3i(fine.x >> 4u, fine.y / 30, fine.z >> 4u), 53u);
    let floorCell = f32(((fine.y % 30) + 30) % 30);
    let floorV = floorCell * (1.0 / 30.0);
    let ceilGrad = 0.56 + 0.44 * smoothstep(0.10, 0.88, floorV);
    let slatFade = smoothstep(800.0, 200.0, dist);
    let hasBlinds = step(0.55, roomH);
    let blindDrop = 0.52 + 0.28 * fract(roomH * 13.7);
    let slats = 0.44 + 0.10 * sin(floorCell * 2.6) * slatFade;
    let blinds = mix(1.0, slats, hasBlinds * smoothstep(blindDrop - 0.04, blindDrop + 0.04, floorV));
    let interior = 0.78 + 0.22 * soft(vec2f(u * 0.72 + select(shadeExtra.patPaneS.x, shadeExtra.patPaneS.z, sideways), v * 0.72 + shadeExtra.patPaneS.y), 31u);
    return clamp(ceilGrad * blinds * interior * 1.18, 0.25, 1.15);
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
  let shade = mix(1.0, mix(0.52, 1.0, step(0.58, hash3i(fine >> vec3u(4u), 19u))), step(0.54, by));
  return mix(0.78, mullions * grad * shade, detail);
}

// Single-site primary surface shading: evaluates paint, slope/diagonal normals, compute GTAO or legacy openness,
// shadows, GGX Metallic/Roughness PBR, night windows/landmarks, and local lights (with LOCAL_OCCLUDE / 3D clustering).
fn litPrimary(ro: vec3f, rd: vec3f, hit: Hit, shadows: u32, px: vec2i, screenUv: vec2f, v0Center: vec4u, roadMeta: f32) -> PrimaryLit {
  let rawStuff = hit.kind & 15u;
  let p = ro + rd * hit.t;
  let seawallWater = rawStuff == 5u && (abs(hit.n.y) < 0.5 || (p.y > g.sea + 0.5 && p.y < g.sea + 45.0));
  let stuff = select(rawStuff, 7u, seawallWater);
  let m = looks.material[stuff];
  let paintKind = select(hit.kind, 7u, seawallWater);
  var at = p;
  var n = hit.n;
  let faced = dot(n, n) >= 0.5;
  if (!faced) { n = -rd; }
  let lvScale = g.level[hit.level].scale;
  let lvInvScale = 1.0 / lvScale;
  let lvCells = g.level[hit.level].cells;
  let qc = clamp((p - g.level[hit.level].boxMin) * lvScale - vec3f(hit.cell - lvCells), vec3f(0.0), vec3f(0.999));
  var face = n;
  // Drawn on the wall's own plane (wall-surface.ts): nothing below may read a step's face, terrace or bevel into it.
  let onWall = ${world.options.surveyedWalls ? 'refinedWall(v0Center.w, roadMeta)' : 'false'};
  let ground = !onWall && (rawStuff == 1u || rawStuff == 3u || rawStuff == 4u || rawStuff == 6u || rawStuff == 7u);
  var slope = onWall;
  if (onWall) { at = p + n * (0.95 * lvInvScale); }
  var kerbFace = false;
  // A ground tread (or a riser lit as one, below) whose shade may be only the next terrace's (terraceUpSun).
  var tread = ground && faced && hit.n.y > 0.5 && hit.level <= 2u;
  if ((SHADE_CUT & 2u) == 0u && ground && faced && shadows == 1u && abs(n.y) < 0.5) {
    let c = hit.cell - lvCells;
    let kerb = ${world.options.surveyedWalls ? 'stuff == 7u && ((kindNear(c + vec3i(n) - vec3i(0, 1, 0), hit.level) & 15u) == 6u || (kindNear(c + vec3i(n) * 2 - vec3i(0, 1, 0), hit.level) & 15u) == 6u)' : 'false'};
    // (In far cells the ground before a step is three cells deep at least: a hill of one in three. A tower that
    // draws in as it rises is a ledge a cell or two deep every few storeys: lit as ground, each was a bright line
    // across a wall in shade, #255.)
    let ledge = ${world.options.surveyedWalls && STEP_WALLS ? 'hit.level > 2u && !(solidNear(c + vec3i(n) * 2 - vec3i(0, 1, 0), hit.level) && solidNear(c + vec3i(n) * 3 - vec3i(0, 1, 0), hit.level))' : 'false'};
    let aboveK = kindNear(c + vec3i(0, 1, 0), hit.level);
    // On a fine-carved curb or graded road column, the cell above holds the fine curb/road top, not a wall over the road (#1114).
    let clearAbove = aboveK == 0u || ((hit.kind & 64u) != 0u && stuff == 6u && (aboveK & 64u) != 0u && ((aboveK & 15u) == 6u || (aboveK & 15u) == 7u));
    if (!kerb && !ledge && clearAbove && solidNear(c + vec3i(n) - vec3i(0, 1, 0), hit.level)) {
      at = select((vec3f(c) + vec3f(0.5, 1.0, 0.5)) * lvInvScale + g.level[hit.level].boxMin, p + vec3f(0.0, 0.15 * lvInvScale, 0.0), (hit.kind & 64u) != 0u && stuff == 6u);
      n = vec3f(0.0, 1.0, 0.0);
      face = n;
      slope = true;
      tread = hit.level <= 2u;
    }
    ${world.options.surveyedWalls ? `if (!slope && stuff == 7u && hit.level <= 1u && (kerb || (hit.kind & 64u) != 0u)) {
      kerbFace = kerb;
      // Smooth curved/diagonal kerb normal from the road/sidewalk ground band two cells below, immune to street slope (#1114).
      var kOut = vec2f(0.0);
      var kRoad = false;
      var kPave = false;
      for (var i = 0u; i < 8u; i++) {
        let mk = kindNear(c + vec3i(KRING_OFF[i].x, -2, KRING_OFF[i].y), hit.level) & 15u;
        if (mk == 6u) { kOut += KRING_DIR[i]; kRoad = true; }
        else if (mk == 7u) { kOut -= KRING_DIR[i]; kPave = true; }
      }
      let atEdge = kRoad && kPave && length(kOut) > 1.2;
      kerbFace = kerbFace || atEdge;
      if (atEdge && dot(kOut, n.xz) > 0.0) {
        let kn = normalize(kOut);
        n = vec3f(kn.x, 0.0, kn.y);
        face = n;
        at = p + n * (0.25 * lvInvScale);
        slope = true;
      }
    }` : ''}
  }
  ${world.options.surveyedWalls ? `if ((SHADE_CUT & 2u) == 0u && ground && faced && hit.level <= 1u && (hit.kind & 64u) == 0u && !refinedRoad(v0Center.w, roadMeta)) {
    let c = hit.cell - lvCells;
    let up = vec3i(0, 1, 0);
    var step = false;
    if (abs(hit.n.y) < 0.5) {
      let back = -vec3i(hit.n);
      step = solidNear(c + back + up, hit.level) && solidNear(c + back * 2 + up * 2, hit.level);
    } else if (!solidNear(c + up, hit.level)) {
      for (var i = 0u; i < 4u && !step; i++) {
        step = solidNear(c + BESIDE4[i] + up, hit.level) && solidNear(c + BESIDE4[i] * 2 + up * 2, hit.level)
          && !solidNear(c + BESIDE4[i] + up * 4, hit.level);
      }
    }
    if (step) {
      // (One side of the cell, then the other: neighbours in one block of sixteen are asked one after another.)
      var rear = 0u;
      var fore = 0u;
      for (var i = 0u; i < 13u; i++) { rear |= u32(solidNear(c - AROUND13[i], hit.level)) << i; }
      for (var i = 0u; i < 13u; i++) { fore |= u32(solidNear(c + AROUND13[i], hit.level)) << i; }
      var grad = vec3f(0.0);
      for (var i = 0u; i < 13u; i++) {
        grad += vec3f(AROUND13[i]) * (f32((rear >> i) & 1u) - f32((fore >> i) & 1u));
      }
      if (grad.y > 0.0) {
        n = normalize(grad);
        at = p + n * lvInvScale;
        slope = true;
      }
    }
  }` : ''}
  ${world.options.surveyedWalls ? `if ((SHADE_CUT & 2u) == 0u && !onWall && faced && abs(n.y) < 0.5 && (stuff == 8u || stuff == 9u || (stuff == 7u && !slope)) && hit.level <= 2u) {
    let c = hit.cell - lvCells;
    var inward = 0u;
    var outside = 0u;
    for (var i = 0u; i < 8u; i++) { inward |= u32(solidNear(c - vec3i(RING_OFF[i].x, 0, RING_OFF[i].y), hit.level)) << i; }
    for (var i = 0u; i < 8u; i++) { outside |= u32(solidNear(c + vec3i(RING_OFF[i].x, 0, RING_OFF[i].y), hit.level)) << i; }
    var outward = vec2f(0.0);
    for (var i = 0u; i < 8u; i++) {
      let delta = i32((inward >> i) & 1u) - i32((outside >> i) & 1u);
      outward += RING_DIR[i] * f32(delta);
    }
    if (length(outward) > 3.3 && dot(outward,n.xz) > 0.0) {
      let plan = normalize(outward);
      n = vec3f(plan.x,0.0,plan.y);
      face = n;
      at += n * (0.85 * lvInvScale);
      slope = true;
    }
  }` : ''}
  // Past the near fit's reach (cells of 80 cm and more) a step's riser is lit as the wall it is a step in (stepWall).
  // A cell met with no face (the ray was already in it where its level's box begins, which at 410 m is the Pyramid
  // from Columbus Ave) was lit as if it looked at the eye, a bright speck on a wall in shade: it is given the face it
  // shows the eye, its top where that is open and the eye over it, else the open side nearest the eye.
  // Whatever a building is made of: a tower that draws in as it rises has a row of roofing at every ledge.
  // By day only: it is the sun that tells the faces apart. Not at a level's very edge, past which a cell reads as air.
  var stepped = false;
  ${world.options.surveyedWalls && STEP_WALLS ? `if ((SHADE_CUT & 2u) == 0u && !slope && hit.level > 2u && g.sun.y > 0.0 && (hit.kind & 64u) == 0u && (stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u) && (!faced || abs(hit.n.y) < 0.5)) {
    let c = hit.cell - lvCells;
    if (all(c >= vec3i(1)) && all(c < vec3i(g.level[hit.level].boxSize) - vec3i(1))) {
      var met = vec3i(hit.n);
      if (!faced) {
        let ax = vec3i(select(1, -1, rd.x > 0.0), 0, 0);
        let az = vec3i(0, 0, select(1, -1, rd.z > 0.0));
        let nearer = abs(rd.x) >= abs(rd.z);
        if (-rd.y > max(abs(rd.x), abs(rd.z)) && !solidNear(c + vec3i(0, 1, 0), hit.level)) { met = vec3i(0, 1, 0); }
        else if (!solidNear(c + select(az, ax, nearer), hit.level)) { met = select(az, ax, nearer); }
        else if (!solidNear(c + select(ax, az, nearer), hit.level)) { met = select(ax, az, nearer); }
      }
      if (met.y == 0 && any(met != vec3i(0))) { met = stepWall(c, met, hit.level); }
      if (any(met != vec3i(hit.n)) && any(met != vec3i(0))) {
        n = vec3f(met);
        face = n;
        stepped = true;
      }
    }
  }` : ''}
  var albedo = vec3f(0.0);
  ${world.options.surveyedWalls ? `if (onWall && !FAST_SHADE) {
    let tint = (paintKind >> 8u) & 255u;
    let plain = select(m.colour, looks.palette[tint].rgb${STYLE_C ? ` * ${styleCWallWgsl('stuff', 'tint')}` : ''}, tint != 0u);
    let pixel = hit.t * g.pixel / ROAD_UNIT;
    let lean = vec2f(abs(dot(rd, n)), sqrt(max(1.0 - rd.y * rd.y, 0.0)));
    albedo = wallFinish(paintKind, plain, vec3f(p.x, p.y - g.sea, p.z) / ROAD_UNIT, n, vec2f(pixel) / max(lean, vec2f(0.12)));
  } else if (stuff == 6u && n.y > 0.5 && (paintKind & 16u) == 0u && !FAST_SHADE) {
    // The old colour varied by whole block and re-seeded whenever the road
    // climbed a cell. Keep the material tint and get wear from continuous XZ.
    let tint = (paintKind >> 8u) & 255u;
    albedo = select(m.colour, looks.palette[tint].rgb, tint != 0u);
  } else {
    albedo = paint(paintKind, hit.cell * i32(1u << hit.level), face, select(0.0, 1.0, hit.level == 0u && faced), qc, select(0.0, 1.0 / (max(hit.t, 1.0) * g.pixel), hit.level == 0u && faced));
  }` : `albedo = paint(paintKind, hit.cell * i32(1u << hit.level), face, select(0.0, 1.0, hit.level == 0u && faced), qc, select(0.0, 1.0 / (max(hit.t, 1.0) * g.pixel), hit.level == 0u && faced));`}
  // Style C (#1159, #1288): distant hillside terrain is shaded by broad world-space macro folds instead of coarse voxel
  // faces, their 16.7 m albedo patches (warmA) and their sun-map self-shadow speckle (W-01, C-03). Two bands, combined
  // by max: by day from 3.2 km (Angel Island at ~6 km, unchanged), and at every hour from ${STYLE_C_HILL.midFrom / 10} m to
  // ${STYLE_C_HILL.midTo / 10} m (the Marin ridge behind the north approach in fog-dawn read as alternating dark-teal
  // and olive rectangles). Nothing nearer than ${STYLE_C_HILL.midFrom / 10} m is touched: street and park trees keep their own shading.
  var farHillW = 0.0;
  var hillFold = 0.5;
  var hillFoldN = vec3f(0.0, 1.0, 0.0);
  if (shadeExtra.skyReflect.z > 0.001 && hit.t > ${wgslF32(STYLE_C_HILL.midFrom)} && (stuff == 1u || stuff == 2u || stuff == 3u || stuff == 4u || stuff == 13u)) {
    let dayHillW = smoothstep(32000.0, 48000.0, hit.t) * smoothstep(0.25, 0.65, g.day);
    let midHillW = smoothstep(${wgslF32(STYLE_C_HILL.midFrom)}, ${wgslF32(STYLE_C_HILL.midTo)}, hit.t);
    farHillW = max(dayHillW, midHillW) * shadeExtra.skyReflect.z;
    let wq = (p.xz + shadeExtra.anchorInfo.xz) * 0.00042;
    let fold0 = noise2(wq) * 0.7 + noise2(wq * 2.3 + vec2f(5.1, 2.7)) * 0.3;
    let foldX = noise2(wq + vec2f(0.3, 0.0)) * 0.7 + noise2((wq + vec2f(0.3, 0.0)) * 2.3 + vec2f(5.1, 2.7)) * 0.3;
    let foldZ = noise2(wq + vec2f(0.0, 0.3)) * 0.7 + noise2((wq + vec2f(0.0, 0.3)) * 2.3 + vec2f(5.1, 2.7)) * 0.3;
    hillFold = smoothstep(0.30, 0.70, fold0);
    hillFoldN = normalize(vec3f(-(foldX - fold0) * 2.2, 1.0, -(foldZ - fold0) * 2.2));
  }
  if (stuff == 3u && shadeExtra.skyReflect.z > 0.001) {
    // Style C (#1159): smooth hillside lawn with stationary irregular sunlit olive patches (no per-cell stippling, matching C-03).
    let warmA = noise2(p.xz * 0.006 + shadeExtra.patDeep4.zw);
    let warmB = noise2(p.xz * 0.023 + shadeExtra.patPuddle.xy);
    let warmG = smoothstep(0.28, 0.78, warmA * 0.65 + warmB * 0.35);
    let patchG = noise2(p.xz * 0.023 + shadeExtra.patPuddle.xy + vec2f(7.3, 1.9)) - 0.5;
    let tuftG = noise2(p.xz * 0.071 + shadeExtra.patPuddle.zw) - 0.5;
    let coolHill = vec3f(0.105, 0.195, 0.046);
    let warmOlive = vec3f(0.255, 0.300, 0.068);
    var cleanGrass = mix(coolHill, warmOlive, clamp(warmG * 0.76 + patchG * 0.32 + 0.10, 0.0, 1.0)) * (0.94 + patchG * 0.12 + tuftG * 0.05);
    // Converge distant hillside grass (>800 m, e.g. Angel Island) into broad warm-olive sunlit folds and cooler olive shade (W-01).
    let farHillG = smoothstep(8000.0, 22000.0, hit.t);
    let hillFoldG = mix(smoothstep(0.28, 0.74, warmA), hillFold, farHillW);
    let hillOliveG = mix(vec3f(0.042, 0.095, 0.022), vec3f(0.150, 0.215, 0.024), hillFoldG);
    cleanGrass = mix(cleanGrass, hillOliveG, farHillG * 0.94);
    albedo = mix(albedo, max(cleanGrass, vec3f(0.035, 0.072, 0.018)), shadeExtra.skyReflect.z);
    // Soften vertical 10 cm grass terrace risers so low dawn sun never paints diagonal rows of bright yellow dots on slopes,
    // and flatten coarse >2 km hillside step normals so distant slopes show broad olive folds without blue shadow flecks.
    if (n.y < 0.88) {
      let riserTilt = mix(0.84, 0.98, farHillG);
      n = normalize(mix(n, vec3f(0.0, 1.0, 0.0), riserTilt * shadeExtra.skyReflect.z));
    }
  } else if (stuff == 13u && shadeExtra.skyReflect.z > 0.001) {
    // Style C (#1159): warm natural olive-leaf greens without vivid lime peaks or crushed near-black undersides (W-01/C-03).
    let olive = vec3f(albedo.r * 1.24 + albedo.g * 0.10, albedo.g * 0.93, albedo.b * 0.78);
    let leafLum = dot(olive, vec3f(0.2126, 0.7152, 0.0722));
    var balanced = max(mix(olive, vec3f(leafLum), 0.16), vec3f(0.042, 0.082, 0.024));
    // Converge distant hillside canopy (>800 m) toward broad warm-olive sunlit folds and deeper shaded folds.
    let farHillL = smoothstep(8000.0, 22000.0, hit.t);
    let hillFoldL = mix(smoothstep(0.28, 0.74, noise2(p.xz * 0.006 + shadeExtra.patDeep4.zw)), hillFold, farHillW);
    let hillOliveL = mix(vec3f(0.034, 0.078, 0.018), vec3f(0.125, 0.185, 0.022), hillFoldL);
    balanced = mix(balanced, hillOliveL, farHillL * 0.94);
    albedo = mix(albedo, balanced, shadeExtra.skyReflect.z);
    if (farHillL > 0.01 && n.y < 0.88) {
      n = normalize(mix(n, vec3f(0.0, 1.0, 0.0), 0.98 * farHillL * shadeExtra.skyReflect.z));
    }
  } else if ((stuff == 1u || stuff == 2u || stuff == 4u) && shadeExtra.skyReflect.z > 0.001 && hit.t > 14000.0) {
    // Distant bare/rock/soil hillside coarse faces (>1.4 km, e.g. Angel Island): blend stray flecks into broad olive hillside folds.
    let farHillE = smoothstep(14000.0, 24000.0, hit.t) * shadeExtra.skyReflect.z;
    let hillFoldE = mix(smoothstep(0.28, 0.74, noise2(p.xz * 0.006 + shadeExtra.patDeep4.zw)), hillFold, farHillW);
    let hillOliveE = mix(vec3f(0.040, 0.088, 0.020), vec3f(0.140, 0.200, 0.024), hillFoldE);
    albedo = mix(albedo, hillOliveE, farHillE * 0.92);
    if (n.y < 0.88) {
      n = normalize(mix(n, vec3f(0.0, 1.0, 0.0), 0.98 * farHillE));
    }
  }
  // (test/autotile.mjs switches the trims off by this line's first words: keep them.)
  if (AUTOTILE && !slope && (SHADE_CUT & 4u) == 0u && faced && hit.level == 0u) { albedo = autotile(albedo, paintKind, hit.cell, hit.level, n, qc, 1.0 / (max(hit.t, 1.0) * g.pixel)); }
  if (seawallWater) { albedo *= 0.84; }
  if ((hit.kind & 16u) != 0u) { albedo = max(albedo, vec3f(0.16)); }
  var bwRough = 0.0;
  var bwSmooth = false;
  var bwAo = 1.0;
  var bwEmit = 0.0;
  // The binder, beads, local lights and mirror share one exposure.
  // Compute rainSkyVisibility at this single site for all wettable top faces so fs() never inlines a second verticalSkyColumn (#1597).
  primaryWater = vec2f(g.weather.y, 0.0);
  if (g.weather.y > 0.01) {
    if ((stuff == 6u || stuff == 7u) && n.y > 0.5) {
      primaryWater = surfaceWater(roadRayPoint(p, v0Center.w, roadMeta, ROAD_UNIT), hit.level, v0Center.w, true);
    } else if (hit.n.y > 0.5 && USE_LAYERED_ASPHALT && !FAST_SHADE && shadeExtra.skyReflect.w >= 0.0 && (stuff == 2u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u)) {
      primaryWater.x *= rainSkyVisibility(roadRayPoint(p, v0Center.w, roadMeta, ROAD_UNIT), hit.level, v0Center.w);
    }
  }
  // Retroreflection share (see retroLocalLights): 1 for sign sheeting, RETRO_PAINT for beaded lane paint.
  var retro = 0.0;
  ${world.options.surveyedWalls ? `if ((SHADE_CUT & 32u) == 0u) {
  let bw = bwSurface(albedo, n, stuff, ro, rd, hit.t, p.y - g.sea, hit.level);
  albedo = bw.albedo;
  if (bw.smoothed) { n = bw.n; face = n; slope = true; at = p + n * (1.5 * lvInvScale); bwSmooth = true; bwAo = bw.ao; }
  bwRough = bw.rough;
  bwEmit = bw.emit;
  // The Broadway Tunnel's sign legend is sheeting; its own glow (bw.emit) is only the night floor under the lobe.
  if (stuff == 12u && bwSmooth && bwEmit > 0.0) { retro = 1.0; }
  if ((paintKind & 0xff1fu) == 0x0607u && !bw.skipMarks && n.y > -0.1 &&
      (refinedRoad(v0Center.w, roadMeta) || roadMeta <= -5.0 || kerbFace || hit.level == 1u)) {
    let walk = sidewalkLook(albedo, ro, rd, hit.t, n, roadMeta);
    albedo = walk.colour;
    n = walk.face;
    face = n;
  }
  if (((stuff == 6u && hit.out >= 0.0 && n.y > 0.5) || (stuff == 7u && n.y > 0.5 && (hit.kind & 16u) == 0u)) && !bw.skipMarks) {
    let railsOnly = stuff == 7u;
    let markings = marked(albedo, ro, rd, hit.t, railsOnly);
    albedo = markings.rgb;
    if (!railsOnly) {
      // Paint is the beads' light against the pixel's own, so a thin far line returns its share and steel returns none;
      // beads flooded by rain return less.
      let paint = markFinish.beads;
      retro = RETRO_PAINT * paint * (1.0 - 0.6 * primaryWater.x);
      // The inset lenses stand above the water film and return headlights
      // like sign sheeting. Without an aligned light they stay dark.
      retro = max(retro, markings.a);
    }
  }
  }` : ''}
  let wide = lvInvScale / (max(hit.t, 1.0) * g.pixel);
  let geomN = face;
  // Brickmap-v2 smooth/bent normals, incremental crevice AO, micro-bevels, triplanar PBR detail, and weathering (#1560).
  // All #1560 shading additions are gated cleanly by the brick-surface enable flag (?bricksurf=0 / off.has('brickSurface')).
  // Skip ground treads, kerbs, refined roads, and sidewalk paving (0x0607) so sloped SF hill terraces never show step seams.
  var brickSurfCfg = 0u;
  if (USE_BRICK_SURFACE && !FAST_SHADE) { brickSurfCfg = brickSurfaceConfig(); }
  let brickSurfOn = USE_BRICK_SURFACE && !FAST_SHADE && brickSurfCfg != 0u;
  let archEligible = isArchKind(paintKind) && !tread && !kerbFace && !refinedRoad(v0Center.w, roadMeta);
  var brickPacked = vec2u(0u, 0u);
  if (USE_BRICK_SURFACE && brickSurfOn && hit.level == 0u && !bwSmooth && (g.flags & 32u) == 0u && archEligible) {
    brickPacked = sampleBrickPacked(hit.cell, brickSurfCfg);
    // Smooth 3x3x3 occupancy normal softens harsh 90-degree flat shading on non-onWall/fractured voxels
    // while keeping intact wall-surface planes razor-flat.
    if (brickPacked.x != 0u && !onWall && !slope && faced && ((brickPacked.x >> 14u) & 63u) < 62u) {
      let bentN0 = brickOctDecode(brickPacked.x & 0x3fffu);
      if (dot(bentN0, geomN) > 0.35) {
        let smoothW = select(${BRICK_SURF_TUNE.smoothNormalBlend.toFixed(3)}, ${BRICK_SURF_TUNE.rockNormalBlend.toFixed(3)}, stuff == 2u) * bitcast<f32>(brickPacked.y);
        var sn = normalize(mix(n, bentN0, smoothW));
        let ndvS = dot(sn, -rd);
        if (ndvS < 0.06) {
          let baseNdv = dot(n, -rd);
          let fracKeep = clamp((baseNdv - 0.06) / max(baseNdv - ndvS, 1e-4), 0.0, 1.0);
          sn = normalize(mix(n, sn, fracKeep));
        }
        n = sn;
      }
    }
  }
  // Skip asphalt roads (stuff == 6u): convex edges on a sloped carriageway are 10 cm terrain terrace steps,
  // and beveling them under satin asphalt roughness creates bright stitched glints and creases across crosswalks (#810).
  let canBevel = stuff == 2u || stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u;
  let bevelMinWide = select(2.0, 1.6, brickSurfOn);
  if (!FAST_SHADE && (SHADE_CUT & 4u) == 0u && faced && !slope && !bwSmooth && !refinedRoad(v0Center.w, roadMeta) && hit.level == 0u && canBevel && wide > bevelMinWide) {
    n = microBevelNormal(n, rd, hit.cell - lvCells, hit.level, qc, wide, stuff, brickSurfOn);
  }
  // Sub-cm triplanar PBR surface detail keyed on wrapped integer cell coordinates (#1560).
  var archRoughDelta = 0.0;
  if (USE_BRICK_SURFACE && brickSurfOn && (SHADE_CUT & 4u) == 0u && faced && !bwSmooth && (g.flags & 32u) == 0u && hit.level <= 1u && archEligible) {
    let archScale = f32(1u << hit.level);
    let archSharp = 1.0 / (max(hit.t, 1.0) * g.pixel);
    let ciArch = select((hit.kind >> 8u) & 255u, 0u, seawallWater);
    let archDet = archTriplanarDetail(hit.cell * i32(1u << hit.level), qc * archScale, geomN, stuff, ciArch, archSharp, onWall);
    albedo *= archDet.albedoMul;
    archRoughDelta = archDet.roughDelta;
    if (dot(archDet.normalTilt, archDet.normalTilt) > 1e-7) {
      var dn = n + archDet.normalTilt;
      dn *= 1.5 - 0.5 * dot(dn, dn);
      let ndvD = dot(dn, -rd);
      if (ndvD < 0.06) {
        let baseNdv = dot(n, -rd);
        let fracKeep = clamp((baseNdv - 0.06) / max(baseNdv - ndvD, 1e-4), 0.0, 1.0);
        dn = normalize(mix(n, dn, fracKeep));
      }
      n = dn;
    }
  }
  // Soft dappled leaf cluster normals & gentle wind shimmer (#1561): dissolves the 10 cm cube look of voxel canopies
  // while combining cleanly with Pass 1 ray-warped cluster normals packed into roadMeta.
  var leafDapple = 0.5;
  if (USE_FOLIAGE_SHADE && stuff == 13u && hit.level <= 1u && farHillW < 0.5 && (g.flags & 32u) == 0u) {
    let hasWarp = isFoliageMeta(v0Center.w, roadMeta);
    let warpN = select(n, unpackFoliageNormal(roadMeta), hasWarp);
    if (!FAST_SHADE) {
      let leafDet = evalLeafClusterDetail(hit.cell * i32(1u << hit.level), qc, n, rd, hit.t, hasWarp, warpN, shadeExtra.windInfo, shadeExtra.windState);
      n = leafDet.normal;
      albedo *= leafDet.albedoMul;
      archRoughDelta += leafDet.roughDelta;
      leafDapple = leafDet.dapple;
    } else {
      // Mobile/Low trunk-rigid gentle leaf breeze shimmer (zero ray-warp cost).
      let wpL = vec3f((hit.cell * i32(1u << hit.level)) & vec3i(2047));
      let fl = sin(dot(wpL.xz, shadeExtra.windInfo.xy) * 0.22 - shadeExtra.windState.x * 2.2) * 0.14;
      n = normalize(n + vec3f(shadeExtra.windInfo.x * fl, 0.12, shadeExtra.windInfo.y * fl));
    }
  }
  // Wind-rippled normal perturbation on thin overhead storefront awnings (#1561): gated strictly to downward-facing
  // awning undersides within 22 m so vertical plaster walls pay zero extra tree lookups.
  if (USE_FOLIAGE_SHADE && !FAST_SHADE && stuff == 9u && hit.level == 0u && hit.t < 220.0 && geomN.y < -0.5 && (g.flags & 32u) == 0u && !onWall && shadeExtra.windInfo.z > 0.2) {
    let cAwn = hit.cell - lvCells;
    if (!solidNear(cAwn + vec3i(0, 2, 0), 0u)) {
      n = evalAwningWindNormal(hit.cell, qc, n, rd, hit.t, shadeExtra.windInfo, shadeExtra.windState);
    }
  }
  var asphRough = -1.0;
  var stoneGlint = 0.0;
  ${world.options.surveyedWalls ? `if (stuff == 6u && !bwSmooth && n.y > 0.5) {
    if (USE_LAYERED_ASPHALT && !FAST_SHADE) {
      let skin = finishRoad(albedo, m.rough, n, p, rd, hit, roadMeta, primaryWater, ${world.options.roadMaterial ?
        'roadFinish(roadRayPoint(p, v0Center.w, roadMeta, ROAD_UNIT), hit.level, v0Center.w, dot(n, -rd))' : '1.0'});
      albedo = skin.albedo;
      n = skin.n;
      asphRough = skin.rough;
      stoneGlint = skin.glint;
    } else {
      var leanAlbedo = albedo;
      var leanRough = mix(m.rough, markFinish.rough, markFinish.gloss);
      if (hit.out < 0.0) {
        let lScale = 1u << hit.level;
        let lCorner = hit.cell * i32(lScale);
        let lCell = roadCorner(lCorner, i32(ROAD_UNIT));
        let lResidual = lCorner - lCell * i32(ROAD_UNIT);
        let lq = ((p - g.level[hit.level].boxMin) - vec3f(hit.cell - lvCells) * f32(lScale) + vec3f(lResidual)) / ROAD_UNIT;
        leanAlbedo = exposedCourse(leanAlbedo, -roadMeta, lCell, lq);
        leanRough = 0.94;
      }
      asphRough = mix(leanRough, 0.32, primaryWater.x);
      albedo = leanAlbedo * (1.0 - 0.26 * primaryWater.x);
    }
  }` : `if (stuff == 6u && n.y > 0.5 && shadeExtra.skyReflect.w < 0.0) {
    asphRough = mix(m.rough, 0.32, primaryWater.x);
    albedo *= 1.0 - 0.26 * primaryWater.x;
  }`}
  var trailAo = 1.0;
  var trailRough = -1.0;
  var trailMirror = 0.0;
  var trailSparkle = stoneGlint;
  var trailWet = 0.0;
  ${canGroundTrails ? `if (USE_GROUND_TRAILS && !FAST_SHADE && !onWall && !bwSmooth && n.y > 0.5 && farHillW < 0.5) {
    let ciTrail = select((hit.kind >> 8u) & 255u, 0u, seawallWater);
    let rSeed = select(select(select(m.rough, min(m.rough, bwRough), bwRough > 0.0), min(m.rough, 0.22), (hit.kind & 128u) != 0u), asphRough, asphRough >= 0.0);
    let gt = evalGroundTrail(p, n, rd, albedo, rSeed, stuff, ciTrail, hit.t);
    albedo = gt.albedo;
    n = gt.n;
    trailAo = gt.ao;
    trailRough = gt.rough;
    trailMirror = gt.mirror;
    trailSparkle += gt.sparkle;
    trailWet = gt.wet;
  }` : ''}
  if (farHillW > 0.0) {
    let blendedN = mix(n, hillFoldN, farHillW);
    n = select(hillFoldN, normalize(blendedN), dot(blendedN, blendedN) > 1e-4);
  }
  var direct = max(dot(n, g.sun), 0.0);
  var sunVisOut = 1.0;
  if ((SHADE_CUT & 8u) == 0u && shadows > 0u && direct > 0.0 && farHillW < 0.999) {
    var sunny = -1.0;
    ${world.options.bricks && !world.options.fineSun ? 'at += g.sun * (1.8 * f32((hit.kind >> 6u) & 1u));' : ''}
    sunBlock = 1e9;
    if (g.sunMaps != 0u) {
      let receiver = roadSunPoint(at, v0Center.w, roadMeta, geomN, f32(hit.cell.y + 1) + g.sea, ROAD_UNIT);
      if (FAST_SHADE) { sunny = sunlit(receiver, geomN, hit.level); }
      else { sunny = sunlitSoft(receiver, geomN, hit.level, px, v0Center); }
    }
    if ((SHADE_CUT & 512u) != 0u && sunny < 0.0) { sunny = 1.0; }
    if (sunny < 0.0 && (shadows == 1u || g.sunMaps == 0u)) {
      let o = roadRayPoint(at, v0Center.w, roadMeta, ROAD_UNIT) + geomN * (0.05 * lvInvScale);
      var past = 0.0;
      var level = hit.level;
      sunny = 1.0;
      for (var k = 0; k < 24; k++) {
        let s = shadeTrace(o, g.sun, past, level, 96u, hit.t * g.pixel * 2.0, 0.04, true, false);
        if (s.t < 0.0) { break; }
        if ((((s.kind & 15u) != 11u || s.level > 1u) && ((s.kind & 79u) != 76u || s.level > 2u)) || k == 23) { sunny = 0.0; break; }
        past = leavingShadow(o, g.sun, s);
        level = s.level;
      }
    }
    // A ground tread whose shade rises no more than two cells and a half over it, from what the sun map says, and whose
    // next terrace towards the sun is all that is there (terraceUpSun), is lit. No second query: nothing to unroll.
    if (TERRACE_SUN && tread && sunny >= 0.0 && sunny < 0.999 && sunBlock * g.sun.y <= 2.5 * lvInvScale && terraceUpSun(hit.cell - lvCells, hit.level, rawStuff)) { sunny = 1.0; }
    var sunVis = max(sunny, 0.0);
    if (sunVis > 0.001 && shadeExtra.atmoInfo.z > 0.5) {
      let dynVis = sampleDynamicSunShadow(select(p, at, bwSmooth) + shadeExtra.anchorInfo.xyz, geomN);
      sunVis = min(sunVis, dynVis);
    }
    if (sunVis > 0.001 && wireShadow.params.x > 0.001) {
      let wireVis = sampleCatenaryWireShadow(select(p, at, bwSmooth), geomN);
      sunVis *= wireVis;
    }
    if (sunVis > 0.001 && !FAST_SHADE && shadeExtra.cloudShadow0.z > 0.001) {
      sunVis *= evalRollingCloudGroundShadow(select(p, at, bwSmooth));
    }
    // Style C (#1159): fade coarse-level sun-map self-occlusion on distant hillsides; the macro folds carry the shade.
    sunVis = mix(sunVis, 1.0, farHillW);
    sunVisOut = sunVis;
    direct *= sunVis;
  }
  var trimAo = 1.0;
  if (onWall) {
    let shade = wallShade(roadMeta);
    trimAo = shade.x;
    sunVisOut *= shade.y;
    direct *= shade.y;
  }
  let linZPrimary = max(hit.t * dot(rd, g.forward), NEAR);
  var gtaoCache = GtaoSample(1.0, vec4f(1.0), vec2i(0), vec2i(0), vec2f(0.0), false);
  var directOpen = 1.0;
  var ambientAo = vec3f(1.0);
  var specAo = 1.0;
  var aoScalar = 1.0;
  if (farHillW < 0.999) {
    if (USE_GTAO) {
      if (shadows == 1u && (g.flags & 32u) == 0u && stuff != 5u && stuff != 15u) {
        var ao = bwAo;
        if (!bwSmooth) {
          gtaoCache = sampleGtaoWithPlanes(px, linZPrimary, v0Center);
          ao = gtaoCache.ao;
        }
        if (kerbFace && !bwSmooth) { ao = kerbVisibility(ao, abs(dot(rd, n))); }
        // Compose incremental brickmap crevice AO via soft-min so 10 cm voxel corners stay crisp
        // without double-darkening seams alongside GTAO or #1557 screen-space contact shadows (#1560).
        if (USE_BRICK_SURFACE && brickPacked.x != 0u && !bwSmooth) {
          let cAo = mix(1.0, f32((brickPacked.x >> 14u) & 63u) * (1.0 / 63.0), bitcast<f32>(brickPacked.y));
          ao = mix(min(ao, cAo), ao * cAo, ${BRICK_SURF_TUNE.creviceGtaoCouple.toFixed(3)});
        }
        aoScalar = ao;
        ambientAo = max(gtaoMultiBounce(ao, albedo), vec3f(0.16));
        specAo = mix(ao, 1.0, 0.25);
      }
    } else {
      if (!FAST_SHADE && shadows == 1u && faced && !slope && (g.flags & 32u) == 0u && wide > 1.5${world.options.bricks ? ' && (hit.kind & 64u) == 0u' : ''}) {
        let o = openness(p, hit.n, hit, ground && hit.n.y > 0.5);
        directOpen = mix(1.0, 0.1 + 0.9 * o * o, clamp(wide - 1.5, 0.0, 1.0));
      }
      var baseAo = select(directOpen, bwAo, bwSmooth);
      if (USE_BRICK_SURFACE && brickPacked.x != 0u && !bwSmooth) {
        let cAo = mix(1.0, f32((brickPacked.x >> 14u) & 63u) * (1.0 / 63.0), bitcast<f32>(brickPacked.y));
        baseAo = mix(min(baseAo, cAo), baseAo * cAo, ${BRICK_SURF_TUNE.creviceGtaoCouple.toFixed(3)});
      }
      aoScalar = baseAo;
      ambientAo = vec3f(aoScalar);
      specAo = aoScalar;
    }
    if (farHillW > 0.0) {
      // Screen-space AO at ~6 km reads coarse voxel steps as speckle; distant Style C hillsides keep only macro shade.
      ambientAo = mix(ambientAo, vec3f(1.0), farHillW);
      specAo = mix(specAo, 1.0, farHillW);
      aoScalar = mix(aoScalar, 1.0, farHillW);
      directOpen = mix(directOpen, 1.0, farHillW);
    }
  }
  ambientAo *= trimAo * trailAo;
  specAo *= trimAo * trailAo;
  // Subtle GTAO-driven crevice grime on porous masonry/pavement joints (#601).
  var grimeRough = 0.0;
  let canGrime = stuff == 2u || stuff == 6u || stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 14u;
  if (shadows == 1u && (g.flags & 32u) == 0u && !bwSmooth && !onWall && canGrime && aoScalar < 0.74) {
    let crevice = smoothstep(0.74, 0.24, aoScalar);
    let grimeNoise = 0.65 + 0.35 * hash3i(hit.cell, 83u);
    let grimeAmt = crevice * grimeNoise * 0.24;
    albedo = mix(albedo, albedo * vec3f(0.54, 0.53, 0.49), grimeAmt);
    grimeRough = grimeAmt * 0.7;
  }
  let ci = select((hit.kind >> 8u) & 255u, 0u, seawallWater);
  let sign = stuff == 15u && ci != 46u;
  let baseRoughRaw = select(select(m.rough, min(m.rough, bwRough), bwRough > 0.0), min(m.rough, 0.22), (hit.kind & 128u) != 0u);
  let baseRoughAsph = select(baseRoughRaw, asphRough, asphRough >= 0.0);
  let baseRough = select(baseRoughAsph, trailRough, trailRough >= 0.0);
  var surfRough = clamp(max(baseRough, mix(baseRough, 0.94, grimeRough)) + archRoughDelta, 0.045, 1.0);
  // Apply one-shot on-stream weathering channels (rain streaks under sills, base damp/moss, subtle SW sun-fade).
  if (USE_BRICK_SURFACE && brickPacked.x != 0u && !bwSmooth) {
    let weathered = applyBrickWeatheringPacked(albedo, surfRough, brickPacked, stuff);
    albedo = weathered.rgb;
    surfRough = weathered.a;
  }
  let surfMet = select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((hit.kind & 128u) != 0u) || ci == 0u));
  // Single-site half-res bilateral solve shared by GI and ReSTIR-DI (#1597):
  // kills gtaoCache's 12-VGPR live range before shadePbrAo and avoids a second inlined computeHalfBilateral at night.
  ${useF16 ? 'var restirPreAdd = vec3<f16>(0.0h);' : 'var restirPreAdd = vec3f(0.0);'}
  let giMix = select(0.0, indirectWeight(hit.t, kerbFace), USE_GI && !bwSmooth && shadows > 0u && (g.flags & 32u) == 0u && stuff != 5u && stuff != 15u && shadeExtra.moonshotInfo.z > 0.001);
  let wantGi = USE_GI && giMix > 0.001;
  let wantRestir = NIGHT && USE_RESTIR && !bwSmooth && stuff != 5u && shadeExtra.anchorInfo.w < 0.5 && shadeExtra.moonshotInfo.w > 0.5 && hit.t < 4000.0;
  if (wantGi || wantRestir) {
    let hb = computeHalfBilateral(px, n, linZPrimary, v0Center, gtaoCache);
    if (wantGi) {
      let giRaw = sampleHalfWithWeights(giTex, hb);
      var giIrr = max(giRaw.rgb, vec3f(0.0)) * shadeExtra.moonshotInfo.z;
      ${world.options.surveyedWalls && STYLE_C ? 'if (onWall) { giIrr = wallLight(giIrr); }' : ''}
      giOverride = vec4f(min(giIrr, vec3f(60000.0)), giMix);
      // Soften GTAO slightly when combined with 80 cm voxel GI so fine contact creases stay crisp without double-darkening corners.
      ambientAo = mix(ambientAo, mix(vec3f(1.0), ambientAo, 0.76), giMix);
    }
    if (wantRestir) {
      let rs = sampleHalfPairWithWeights(restirTex, hb);
      let ptGainPre = select(1.0, wbKnobs.lighting1.x, USE_STUDIO_PODIUM && wbKnobs.fx1.y > 0.5);
      let localPre = compressLocalLightHdr(albedo * max(rs.a.rgb, vec3f(0.0)), max(rs.b.rgb, vec3f(0.0))) * ptGainPre;
      ${useF16 ? 'restirPreAdd = vec3<f16>(min(max(localPre, vec3f(0.0)), vec3f(60000.0)));' : 'restirPreAdd = localPre;'}
    }
  }
  var effDirect = direct;
  var effAmbientAo = ambientAo;
  var effSpecAo = specAo;
  if (USE_STUDIO_PODIUM && wbKnobs.fx1.y > 0.5) {
    effDirect = direct * wbKnobs.lighting0.y;
    effAmbientAo = mix(vec3f(1.0), ambientAo, wbKnobs.paint1.w) * wbKnobs.lighting0.z;
    effSpecAo = mix(1.0, specAo, wbKnobs.paint1.w) * wbKnobs.lighting0.z;
  }
  // Steer directional sky SH ambient irradiance with the 3x3x3 bent normal on curved/occluded voxels (#1560).
  // Flat unoccluded walls (ao6 >= 62u) have bentN == geomN, so skipping oct decode saves EM inverseSqrt on ~75% of wall pixels.
  var ambN = n;
  if (USE_BRICK_SURFACE && brickPacked.x != 0u && ((brickPacked.x >> 14u) & 63u) < 62u) {
    let bentN = brickOctDecode(brickPacked.x & 0x3fffu);
    if (dot(bentN, n) > 0.15) {
      ambN = normalize(mix(n, bentN, ${BRICK_SURF_TUNE.bentAmbientBlend.toFixed(3)} * bitcast<f32>(brickPacked.y)));
    }
  }
  skyShIrr = surfaceSkySH(ambN);
  ${world.options.surveyedWalls && STYLE_C ? 'if (onWall) { skyShIrr = vec4f(wallLight(skyShIrr.rgb), skyShIrr.a); }' : ''}
  ${STYLE_C ? `// Style C street glow (#1117 round 4): full on the lower storeys, gone up high; the street is taken as a little below the eye.
  nightGlowW = ${nightGlowAtWgsl('p', 10 * (1 << (world.options.fine ?? 0)), 'rainSpill(hit.cell * i32(1u << hit.level))')};
  ` : ''}${useF16 ? 'var col = vec3<f16>(min(max(shadePbrAo(albedo, n, rd, g.sun, effDirect, directOpen, effAmbientAo, effSpecAo, surfRough, max(select(m.glow, 0.0, sign), bwEmit), surfMet), vec3f(0.0)), vec3f(60000.0)));' : 'var col = shadePbrAo(albedo, n, rd, g.sun, effDirect, directOpen, effAmbientAo, effSpecAo, surfRough, max(select(m.glow, 0.0, sign), bwEmit), surfMet);'}
  giOverride = vec4f(0.0);${STYLE_C ? ' nightGlowW = vec2f(0.0);' : ''}
  skyShIrr = vec4f(0.0);
  if (trailSparkle > 0.001 && effDirect > 0.01 && g.day > 0.05) {
    let sparkAdd = g.lightSun.rgb * vec3f(0.95, 0.98, 1.04) * (trailSparkle * effDirect * g.day);
    ${useF16 ? 'col += vec3<f16>(min(max(sparkAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += max(sparkAdd, vec3f(0.0));'}
  }
  ${probe ? 'probeDiffuse = vec3f(col); probeClearcoat = vec3f(0.0); probeCoatFactor = 0.0; probeEnv = vec3f(0.0); probeRoughVal = surfRough;' : ''}
  if (USE_WATER_CAUSTICS && stuff != 5u && stuff != 15u && (g.flags & (4u | 8u | 16u | 32u)) == 0u) {
    let causticsIrr = evalWaterCaustics(p, n, sunVisOut, hit.t, max(hit.t, 1.0) * g.pixel);
    ${useF16 ? 'col += vec3<f16>(min(albedo * causticsIrr, vec3f(60000.0)));' : 'col += albedo * causticsIrr;'}
  }
  // Cell-thickness backlit subsurface scattering glow on foliage canopies and thin fabric awnings (#601).
  if (!FAST_SHADE && g.day > 0.05 && g.sun.y > 0.04) {
    let cLocal = hit.cell - lvCells;
    if (stuff == 13u && hit.level <= 2u) {
      let thick = cellThickness(cLocal, g.sun, hit.level, 13u, 5);
      if (thick > 0.0) {
        let exitP = p + g.sun * ((thick + 0.6) * lvInvScale);
        var exitSun = 1.0;
        if (shadows > 0u && g.sunMaps != 0u) {
          let es = sunlit(exitP, g.sun, hit.level);
          if (es >= 0.0) { exitSun = es; }
        }
        let trans = exp(-thick * 0.42) * exitSun;
        let vds = clamp(dot(rd, g.sun), 0.0, 1.0);
        let viewBack = vds * vds * vds;
        let backLobe = viewBack * 1.38 + 0.30 + 0.28 * max(-dot(geomN, g.sun), 0.0);
        // Dappled sunlit chlorophyll glow peaks on thin outer leaf clusters when backlit by the sun (#1561).
        let dappleGlow = 0.78 + 0.48 * leafDapple;
        let sssTint = mix(vec3f(1.38, 1.62, 0.42), vec3f(1.20, 1.34, 0.68), shadeExtra.skyReflect.z);
        let sssAdd = g.lightSun.rgb * (albedo * sssTint) * trans * backLobe * dappleGlow * g.day * 1.12;
        ${useF16 ? 'col += vec3<f16>(min(max(sssAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += max(sssAdd, vec3f(0.0));'}
      } else {
        // Porous multi-bounce backlit chlorophyll glow through deeper sunlit canopy clusters (#1561).
        let viewBackDeep = pow(clamp(dot(rd, g.sun), 0.0, 1.0), 2.5);
        if (viewBackDeep > 0.02) {
          let sssTint = mix(vec3f(1.28, 1.54, 0.38), vec3f(1.16, 1.32, 0.62), shadeExtra.skyReflect.z);
          let deepAdd = g.lightSun.rgb * (albedo * sssTint) * viewBackDeep * (0.14 + 0.16 * leafDapple) * max(effAmbientAo.g, 0.35) * g.day;
          ${useF16 ? 'col += vec3<f16>(min(max(deepAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += max(deepAdd, vec3f(0.0));'}
        }
      }
    } else if (stuff == 9u && hit.level <= 1u && dot(geomN, g.sun) < 0.15 && geomN.y < 0.5) {
      let openBelow = geomN.y < -0.5 || !solidNear(cLocal - vec3i(0, 1, 0), hit.level);
      let thinOverhead = !solidNear(cLocal + vec3i(0, 2, 0), hit.level);
      if (openBelow && thinOverhead) {
        let thick = cellThickness(cLocal, g.sun, hit.level, 9u, 3);
        if (thick > 0.0 && thick <= 2.5) {
          let exitP = p + g.sun * ((thick + 0.6) * lvInvScale);
          var exitSun = 1.0;
          if (shadows > 0u && g.sunMaps != 0u) {
            let es = sunlit(exitP, g.sun, hit.level);
            if (es >= 0.0) { exitSun = es; }
          }
          let trans = exp(-thick * 0.55) * exitSun;
          let backLobe = pow(clamp(dot(rd, g.sun), 0.0, 1.0), 2.5) * 0.72 + 0.30;
          let sssAdd = g.lightSun.rgb * (albedo * vec3f(1.22, 1.10, 0.92)) * trans * backLobe * g.day * 0.85;
          ${useF16 ? 'col += vec3<f16>(min(max(sssAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += max(sssAdd, vec3f(0.0));'}
        }
      }
    }
  }
  var outAlpha = 1.0;
  let portalOn = g.portal.z > g.portal.x && g.air.z > 0.0;
  if ((SHADE_CUT & 16u) == 0u && NIGHT && (g.weather.z > 0.0 || portalOn)) {
    let dark = g.weather.z;
    let letters = lettered(p, n, stuff == 15u && ci == 6u);
    let board = letters.board;
    var nightAdd = vec3f(0.0);
    if (sign && !letters.own) { nightAdd += max(albedo + (albedo - vec3f(dot(albedo, vec3f(0.333)))) * 5.0, vec3f(0.0)) * 3.2 * dark; }
    if (letters.own) {
      let c32 = mix(vec3f(col), letters.light, clamp(dot(letters.light, vec3f(1.0)), 0.0, 1.0));
      ${useF16 ? 'col = vec3<f16>(min(max(c32, vec3f(0.0)), vec3f(60000.0)));' : 'col = c32;'}
    } else { nightAdd += albedo * letters.light; }
    if (board && !letters.own && n.y > -0.5 && looks.letters[1].w > 0.0) {
      let up = clamp((p.y - looks.keep0.y) / max(looks.keep1.y - looks.keep0.y, 1.0), 0.0, 1.0);
      nightAdd += albedo * vec3f(1.0, 0.92, 0.78) * (1.5 + 1.5 * up) * clamp(dark * 3.0, 0.0, 1.0);
    }
    let boardsOff = looks.letters[1].w < 0.0 && looks.keep1.w > 0.0 && all(p >= looks.keep0.xyz) && all(p <= looks.keep1.xyz);
    if (stuff == 15u && !sign && !boardsOff) { nightAdd += vec3f(1.0, 0.85, 0.60) * 10.5 * dark; }
    let fine = hit.cell * i32(1u << hit.level);
    let block = inBlock(fine);
    let lot = (block.x >= 140.0 && block.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'};
    if (windowGlass(hit.kind) && lot && !(USE_UPPER_WINDOW && UPPER_PARALLAX_ENABLED && isSealedUpperWindow(hit.kind))) {
      let wg = windowGlow(ci, fine);
      let paneMod = nightPanePattern(p, n, fine, hit.t, ci);
      let vGrad = select(1.0 - 0.33 * f32(fine.y % 30) / 30.0, 0.92, ci >= ${UPPER_WINDOW_CI_MIN}u);
      if (portalOn) {
        let inPortal = screenUv.x >= g.portal.x && screenUv.x <= g.portal.z && screenUv.y >= g.portal.y && screenUv.y <= g.portal.w;
        let hole = select(0.0, g.air.z * 0.9, inPortal);
        outAlpha = min(outAlpha, 1.0 - hole);
        nightAdd += wg.tint * wg.power * dark * mix(1.5, PANE_LIGHT, smoothstep(1.5, 5.0, wide)) * vGrad * paneMod * (1.0 - hole);
      } else {
        let pic = screenOf(p);
        nightAdd += wg.tint * wg.power * dark * mix(1.5, PANE_LIGHT, smoothstep(1.5, 5.0, wide)) * vGrad * paneMod * (1.0 - pic.a) + pic.rgb * 0.8;
      }
    }${world.options.surveyedWalls ? `
    if (faced && abs(n.y) < 0.5 && !slope && !board && hit.level >= 2u && (stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u)) {
      let s = f32(1u << hit.level);
      let q = (vec3f(fine) + qc * s) * 0.1;
      let fx = select(q.x, q.z, abs(n.x) > abs(n.z)) / 1.6;
      let fy = q.y / 3.1;
      let wBay = max(hit.t, 1.0) * g.pixel * 0.1 / 1.6;
      let inPane = smoothstep(0.24, 0.26, fract(fx)) * (1.0 - smoothstep(0.74, 0.76, fract(fx))) * smoothstep(0.24, 0.26, fract(fy)) * (1.0 - smoothstep(0.76, 0.78, fract(fy)));
      let blur = smoothstep(0.3, 0.8, wBay);
      let seed = u32(hash2i(vec2i(floor(q.xz / 40.0)) + vec2i(i32(n.x * 7.0), i32(n.z * 13.0))) * 65535.0);
      let wall = nightWall(fx, fy, wBay, wBay * 1.6 / 3.1, 0.5, 0.25, 0.52, seed, 0.0);
      if (portalOn) {
        let inPortal = screenUv.x >= g.portal.x && screenUv.x <= g.portal.z && screenUv.y >= g.portal.y && screenUv.y <= g.portal.w;
        let hole = select(0.0, clamp(mix(inPane, 0.55, blur), 0.0, 1.0) * g.air.z * 0.92, inPortal);
        outAlpha = min(outAlpha, 1.0 - hole);
        nightAdd += wall.rgb * wall.a * clamp(dark * 3.0, 0.0, 1.0) * mix(mix(2.4, PANE_LIGHT, smoothstep(1.5, 4.0, 0.5 / max(wBay, 0.001))), 1.5, blur) * (1.0 - hole);
      } else {
        var pic = vec4f(0.0);
        if (g.air.z > 0.0) {
          let mid = (floor(vec2f(fx, fy)) + 0.5 - vec2f(fx, fy)) * vec2f(16.0, 31.0);
          pic = screenOf(p + select(vec3f(mid.x, mid.y, 0.0), vec3f(0.0, mid.y, mid.x), abs(n.x) > abs(n.z)));
        }
        nightAdd += wall.rgb * wall.a * clamp(dark * 3.0, 0.0, 1.0) * mix(mix(2.4, PANE_LIGHT, smoothstep(1.5, 4.0, 0.5 / max(wBay, 0.001))), 1.5, blur) * (1.0 - pic.a) + pic.rgb * mix(inPane * 1.6, 0.26 * 2.4, blur);
      }
    }` : `
    let out = (floor(vec2f(fine.xz) / vec2f(1280.0, 800.0)) + 0.5) * vec2f(1280.0, 800.0) - vec2f(700.0, 4070.0);
    let lamps = stuff != 5u && fine.y >= 0 && dot(out, out) < 35000.0 * 35000.0;
    var poolL = 0.0;
    let wet = select(0.0, primaryWater.x, (stuff == 6u || stuff == 7u) && n.y > 0.5);
    let back = reflect(rd, vec3f(0.0, 1.0, 0.0));
    let side = normalize(vec2f(-rd.z, rd.x) + vec2f(0.00001, 0.0));
    var streak = 0.0;
    for (var k = 0; k < 9 && lamps; k++) {
      let lamp = array<vec2f, 9>(vec2f(23.0, 9.0), vec2f(131.0, 23.0), vec2f(9.0, 117.0), vec2f(117.0, 131.0), vec2f(369.0, 35.0), vec2f(673.0, 105.0), vec2f(977.0, 35.0), vec2f(35.0, 361.0), vec2f(105.0, 581.0))[k];
      var d = abs(block - lamp);
      d = min(d, vec2f(1280.0, 800.0) - d);
      poolL += 1.0 / (1.0 + dot(d, d) / 6400.0);
      if (wet > 0.0) {
        var to = lamp - block;
        to -= round(to / vec2f(1280.0, 800.0)) * vec2f(1280.0, 800.0);
        let off = back - normalize(vec3f(to.x, 68.0, to.y));
        let across = dot(off.xz, side);
        streak += exp(-across * across * 700.0 - max(dot(off, off) - across * across, 0.0) * 9.0) / (1.0 + dot(d, d) / 90000.0);
      }
    }
    if (streak > 0.0) {
      let rgh = 0.45 + 1.1 * noise2(vec2f(fine.xz) * 0.31) * noise2(vec2f(fine.zx) * 0.07);
      nightAdd += vec3f(1.0, 0.72, 0.4) * streak * rgh * wet * dark * 2.6;
    }
    nightAdd += albedo * vec3f(1.0, 0.78, 0.48) * min(poolL * poolL, 1.2) * dark * (0.12 + 0.88 * max(n.y, 0.0)) * 1.5;`}
    if (stuff == 13u) { nightAdd += leafNight(albedo, n, p) * clamp(dark * 3.0, 0.0, 1.0) * 0.6; }
    let own = landmarkLight(p, max(hit.t, 1.0) * g.pixel * 0.1);
    if (own.r + own.g + own.b > 0.0) {
      if (portalOn) {
        let inPortal = screenUv.x >= g.portal.x && screenUv.x <= g.portal.z && screenUv.y >= g.portal.y && screenUv.y <= g.portal.w;
        let hole = select(0.0, min(own.g, 1.0) * 0.88 * g.air.z, inPortal);
        outAlpha = min(outAlpha, 1.0 - hole);
        nightAdd += own * clamp(dark * 3.0, 0.0, 1.0) * (1.0 - hole);
      } else {
        let shown = screenOf(p);
        nightAdd += own * clamp(dark * 3.0, 0.0, 1.0) * (1.0 - shown.a) + shown.rgb * min(own.g, 1.0) * 0.5;
      }
    }
    nightAdd += landmarkLamp(p) * clamp(dark * 3.0, 0.0, 1.0);
    ${useF16 ? 'col += vec3<f16>(min(max(nightAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += nightAdd;'}
  }
  if (USE_STUDIO_PODIUM) {
    let studioDark = tubeLights.header.y;
    let studioGloss = tubeLights.header.z;
    if (studioDark <= 0.001 && studioGloss > 0.04 && studioGloss < 0.45 && n.y > 0.5) {
      // Sleek outdoor architectural poured-concrete turntable plinth (replaces sterile 1m debug-grid tiles on sunlight/golden-hour/overcast podium!).
      // Applied BEFORE NIGHT/localLights so car headlights & brake lights still illuminate the plinth cleanly at twilight/night (#262, #630).
      let wxz = p.xz + shadeExtra.anchorInfo.xz;
      let dStage = length((p - tubeLights.stage.xyz).xz);
      let g0 = noise2(wxz * 0.08) * 0.55 + noise2(wxz * 0.35 + vec2f(13.7, 7.2)) * 0.45;
      let grain = noise2(wxz * 1.45 + vec2f(51.3, 29.1));
      let innerDeck = 1.0 - smoothstep(46.0, 96.0, dStage);
      let deckTone = mix(vec3f(0.25, 0.26, 0.28), vec3f(0.32, 0.33, 0.35), g0 * 0.7 + grain * 0.3);
      let outerTone = mix(vec3f(0.19, 0.20, 0.22), vec3f(0.26, 0.27, 0.29), g0 * 0.7 + grain * 0.3);
      let archAlbedo = mix(outerTone, deckTone, innerDeck);
      let litDeck = shadePbrAo(archAlbedo, n, rd, g.sun, effDirect, directOpen, effAmbientAo, effSpecAo, mix(0.66, 0.48, innerDeck), 0.0, 0.0);
      ${useF16 ? 'col = vec3<f16>(min(max(litDeck, vec3f(0.0)), vec3f(60000.0)));' : 'col = litDeck;'}
      ${probe ? 'probeDiffuse = litDeck; probeRoughVal = mix(0.66, 0.48, innerDeck);' : ''}
    }
  }
  if (NIGHT && stuff != 5u) {
    let wetSurf = max(select(0.0, primaryWater.x, (stuff == 6u || stuff == 7u) && n.y > 0.5), trailWet);
    let ptGain = select(1.0, wbKnobs.lighting1.x, USE_STUDIO_PODIUM && wbKnobs.fx1.y > 0.5);
    if (USE_RESTIR && !bwSmooth) {
      if (wantRestir) {
        ${useF16 ? 'col += restirPreAdd;' : 'col += restirPreAdd;'}
        ${probe ? 'probeDiffuse += vec3f(restirPreAdd);' : ''}
      }
    } else if (USE_CLUSTER_LIGHTS) {
      if (shadeExtra.anchorInfo.w < 0.5 && clusterParams.counts.x > 0u && hit.t < 4000.0) {
        let localAdd = evalClusteredLocalLights(select(p, at, bwSmooth), n, rd, albedo, surfRough, surfMet, 0.0, wetSurf, shadows == 1u && !bwSmooth, hit.t, screenUv, linZPrimary) * ptGain;
        ${useF16 ? 'col += vec3<f16>(min(max(localAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += localAdd;'}
        ${probe ? 'probeDiffuse += localAdd;' : ''}
      }
    } else if (shadeExtra.anchorInfo.w < 0.5 && localLights.info.x > 0u && hit.t < 1600.0) {
      let localAdd = evalLocalLights(select(p, at, bwSmooth), n, rd, albedo, surfRough, 0.0, wetSurf, shadows == 1u && !bwSmooth, hit.t) * ptGain;
      ${useF16 ? 'col += vec3<f16>(min(max(localAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += localAdd;'}
      ${probe ? 'probeDiffuse += localAdd;' : ''}
    }
  }
  var neonVWallHit = false;
  var outLit = PrimaryLit(vec3f(0.0), n, surfRough, outAlpha, albedo, surfMet, trailMirror);
  if (USE_STUDIO_PODIUM) {
    let studioDark = tubeLights.header.y;
    let studioGloss = tubeLights.header.z;
    if (studioDark > 0.001 || studioGloss > 0.001 || tubeLights.header.x > 0.5) {
      if (studioDark > 0.001) {
        // In darkroom studio presets, suppress world ambient & 1m floor tick marks cleanly so wet concrete reflects ONLY the studio tubes.
        let floorDarkKeep = select(1.0 - studioDark * 0.92, 1.0 - studioDark * 0.992, n.y > 0.5);
        ${useF16 ? 'col *= f16(floorDarkKeep);' : 'col *= floorDarkKeep;'}
      }
      if (studioDark > 0.5 && n.y > 0.5) {
        // If the camera ray hits the physical backlit nfs-neon V-wall BEFORE the floor behind it, draw the glowing
        // cyclorama wall cleanly all the way down to y = 0.0 with zero mid-air horizon cutoff (garage ref B)!
        let wallHit = evalNeonVWall(g.eye, rd, hit.t);
        if (wallHit.a > 0.5) {
          outLit = PrimaryLit(wallHit.rgb, vec3f(-1.0, 0.0, 0.0), 0.9, outAlpha, wallHit.rgb, 0.0, 0.0);
          neonVWallHit = true;
        }
      }
      if (!neonVWallHit) {
        var tubeN = n;
        var tubeAlbedo = albedo;
        var tubeRough = surfRough;
        var tubeMet = surfMet;
        var tubeCoat = 0.0;
        if (studioGloss > 0.001 && n.y > 0.5) {
          let wxz = p.xz + shadeExtra.anchorInfo.xz;
          let m0 = noise2(wxz * 0.032);
          let m1 = noise2(wxz * 0.095 + vec2f(17.3, 9.1));
          let m2 = noise2(wxz * 0.32 + vec2f(41.7, 23.4));
          let puddle = smoothstep(0.26, 0.74, m0 * 0.62 + m1 * 0.38);
          let mottle = clamp(puddle * 0.74 + m2 * 0.26, 0.0, 1.0);
          // Damp troweled dark concrete matching garage refs A & B: organic wet streaks alternating with satin damp concrete.
          let epTone = mix(vec3f(0.012, 0.013, 0.016), vec3f(0.040, 0.043, 0.050), m2 * 0.65 + m1 * 0.35);
          let baseFloor = select(albedo, vec3f(0.11, 0.115, 0.13), studioDark > 0.5);
          tubeAlbedo = mix(baseFloor, baseFloor * epTone, studioDark * 0.96);
          let rFloorMin = select(0.045, wbKnobs.floorVoid.x, wbKnobs.floorVoid.x >= 0.0);
          let rFloorMax = select(0.42, wbKnobs.floorVoid.y, wbKnobs.floorVoid.y >= 0.0);
          tubeRough = mix(surfRough, mix(rFloorMin, rFloorMax, mottle), studioGloss);
          tubeCoat = studioGloss * mix(0.88, 0.16, mottle);
          ${probe ? 'probeRoughVal = tubeRough; probeCoatFactor = tubeCoat;' : ''}
          tubeMet = select(max(surfMet, select(0.0, 0.25, stuff == 12u)), 0.0, studioDark > 0.5);
          // Keep the studio floor normal perfectly flat (no normal-bump squiggles); modulate wet/dry sheen via smooth roughness mottle only.
          tubeN = n;
        }
        if (tubeLights.header.x > 0.5) {
          var tubeAdd = evalTubeLights(p, tubeN, rd, tubeAlbedo, tubeRough, tubeMet, tubeCoat, 0.0);
          if (studioDark > 0.5 && n.y > 0.5) {
            // Reflect the backlit nfs-neon V-wall softly across the wet concrete floor in front of it!
            let rWall = evalNeonVWall(p, reflect(rd, tubeN), 1e9);
            if (rWall.a > 0.5) {
              let omR = 1.0 - clamp(-rd.y, 0.0, 1.0);
              let fresFloor = 0.16 + 0.68 * (omR * omR * omR);
              tubeAdd += rWall.rgb * (fresFloor * tubeCoat * 0.42);
            }
          }
          ${useF16 ? 'col += vec3<f16>(min(max(tubeAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += tubeAdd;'}
          ${probe ? 'probeEnv += tubeAdd; probeClearcoat += tubeAdd * tubeCoat;' : ''}
        }
      }
    }
  }
  if (!neonVWallHit) {
    // One call site for both the ReSTIR and the clustered paths (both keep the cluster lists current).
    if (USE_CLUSTER_LIGHTS && retro > 0.004 && shadeExtra.anchorInfo.w < 0.5 && hit.t < 4000.0) {
      let retroAdd = retroLocalLights(select(p, at, bwSmooth), n, rd, albedo, retro, screenUv, linZPrimary);
      ${useF16 ? 'col += vec3<f16>(min(max(retroAdd, vec3f(0.0)), vec3f(60000.0)));' : 'col += retroAdd;'}
    }
    outLit = PrimaryLit(vec3f(col), n, surfRough, outAlpha, albedo, surfMet, trailMirror);
  }
  return outLit;
}

// Lightweight glass-pane own-light evaluator (avoids duplicating litPrimary for the front pane of transparent glass).
fn litPane(rd: vec3f, p: vec3f, n: vec3f, kind: u32, level: u32, cell: vec3i, t: f32, shadows: u32, screenUv: vec2f) -> vec3f {
  let m = looks.material[11u];
  let ci = (kind >> 8u) & 255u;
  let lvh = g.level[level];
  let qc = clamp((p - lvh.boxMin) * lvh.scale - vec3f(cell - lvh.cells), vec3f(0.0), vec3f(0.999));
  let albedo = paint(kind, cell * i32(1u << level), n, select(0.0, 1.0, level == 0u), qc, select(0.0, 1.0 / (max(t, 1.0) * g.pixel), level == 0u));
  var direct = max(dot(n, g.sun), 0.0);
  if (shadows > 0u && direct > 0.0 && g.sunMaps != 0u) {
    let sunny = sunlit(p, n, level);
    if (sunny >= 0.0) { direct *= sunny; }
  }
  var col = shadePbr(albedo, n, rd, g.sun, direct, 1.0, m.rough, 0.0, 0.0);${STYLE_C ? '\n  var paneSurface = 1.0;' : ''}
  if (NIGHT && g.weather.z > 0.0) {
    let dark = g.weather.z;
    let fine = cell * i32(1u << level);
    let block = inBlock(fine);
    let lot = (block.x >= 140.0 && block.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'};
    if (lot) {
      let scale = g.level[level].scale;
      let wide = 1.0 / (scale * max(t, 1.0) * g.pixel);
      let wg = windowGlow(ci, fine);
      let pic = select(screenOf(p), vec4f(0.0, 0.0, 0.0, g.air.z * 0.9), g.portal.z > g.portal.x);
      let paneMod = nightPanePattern(p, n, fine, t, ci);
      let vGrad = select(1.0 - 0.33 * f32(fine.y % 30) / 30.0, 0.92, ci >= ${UPPER_WINDOW_CI_MIN}u);${STYLE_C ? `
      // Style C (#1117): a lit pane is a light. Its surface shading (the sky in smooth glass, the night fill, the street
      // lamps) added a pale blue-white on top of the amber and washed every lit window to cream.
      let nightT = clamp(1.0 - g.day / 0.35, 0.0, 1.0);
      if (wg.power > 0.0) { paneSurface = 1.0 - ${(1 - LIT_PANE_SURFACE).toFixed(2)} * nightT * nightT; col *= paneSurface; }` : ''}
      col += wg.tint * wg.power * dark * mix(1.5, PANE_LIGHT, smoothstep(1.5, 5.0, wide)) * vGrad * paneMod * (1.0 - pic.a) + pic.rgb * 0.8;
    }
  }
  if (NIGHT) {
    if (USE_CLUSTER_LIGHTS) {
      if (shadeExtra.anchorInfo.w < 0.5 && clusterParams.counts.x > 0u && t < 4000.0) {
        let linZ = max(t * dot(rd, g.forward), NEAR);
        col += evalClusteredLocalLights(p, n, rd, albedo, m.rough, 0.0, 0.0, 0.0, shadows == 1u, t, screenUv, linZ)${STYLE_C ? ' * paneSurface' : ''};
      }
    } else if (shadeExtra.anchorInfo.w < 0.5 && localLights.info.x > 0u && t < 1600.0) {
      col += evalLocalLights(p, n, rd, albedo, m.rough, 0.0, 0.0, shadows == 1u, t)${STYLE_C ? ' * paneSurface' : ''};
    }
  }
  return col;
}

// Lean reflection hit evaluator: no openness(), no diagonal/slope normal search, no road marks, no LOCAL_OCCLUDE,
// keeping MIRRORS x NIGHT shader IR small and compilation fast on Apple Silicon Metal.
fn litReflect(ro: vec3f, rd: vec3f, hit: Hit, shadows: u32) -> vec3f {
  let stuff = hit.kind & 15u;
  let m = looks.material[stuff];
  let p = ro + rd * hit.t;
  var n = hit.n;
  if (dot(n, n) < 0.5) { n = -rd; }
  let ci = (hit.kind >> 8u) & 255u;
  var albedo = m.colour;
  if (ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u)) { albedo = looks.palette[ci].rgb${STYLE_C ? ` * ${styleCWallWgsl('stuff', 'ci')}` : ''}; }
  var direct = max(dot(n, g.sun), 0.0);
  if (shadows > 0u && direct > 0.0 && g.sunMaps != 0u) {
    let sunny = sunlit(p, n, hit.level);
    if (sunny >= 0.0) { direct *= sunny; }
  }
  let sign = stuff == 15u && ci != 46u;
  let surfRough = select(m.rough, min(m.rough, 0.22), (hit.kind & 128u) != 0u);
  let surfMet = select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((hit.kind & 128u) != 0u) || ci == 0u));
  var col = shadePbr(albedo, n, rd, g.sun, direct, 1.0, surfRough, select(m.glow, 0.0, sign), surfMet);
  if (NIGHT && g.weather.z > 0.0) {
    let dark = g.weather.z;
    if (sign) { col += max(albedo + (albedo - vec3f(dot(albedo, vec3f(0.333)))) * 5.0, vec3f(0.0)) * 3.2 * dark; }
    if (stuff == 15u && !sign) { col += vec3f(1.0, 0.85, 0.60) * 10.5 * dark; }
    let fine = hit.cell * i32(1u << hit.level);
    let block = inBlock(fine);
    let lot = (block.x >= 140.0 && block.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'};
    if (windowGlass(hit.kind) && lot) {
      let wg = windowGlow(ci, fine);
      let paneMod = nightPanePattern(p, n, fine, hit.t, ci);
      col += wg.tint * wg.power * dark * PANE_LIGHT * paneMod;
    }
    let own = landmarkLight(p, max(hit.t, 1.0) * g.pixel * 0.1);
    col += (own + landmarkLamp(p)) * clamp(dark * 3.0, 0.0, 1.0);
  }
  return col;
}

fn net(at: vec2f) -> f32 {
  let a = noise2(at * 0.034 + shadeExtra.patDeep0.xy);
  let b = noise2(at * 0.047 + shadeExtra.patDeep0.zw);
  return pow(clamp(1.0 - abs(a - b) * 3.2, 0.0, 1.0), 5.0);
}
fn deep(rd: vec3f, hit: Hit, shadows: u32, px: vec2i, screenUv: vec2f, v0Center: vec4u, roadMeta: f32) -> PrimaryLit {
  let M = 0.1;
  let down = (g.sea - g.eye.y) * M;
  var out = 1e9;
  if (rd.y > 0.0) { out = (g.sea - g.eye.y) / rd.y; }
  let sun = normalize(vec3f(g.sun.x * 0.75, sqrt(1.0 - dot(g.sun.xz, g.sun.xz) * 0.5625), g.sun.z * 0.75));
  let strength = max(g.lightSun.r, max(g.lightSun.g, g.lightSun.b));
  let glow = mix(vec3f(0.0, 0.1, 0.19), vec3f(0.02, 0.66, 0.8), pow(smoothstep(-0.55, 1.0, rd.y), 1.6)) * exp(-down * 0.02) * (0.3 + 0.7 * strength);
  var col: vec3f;
  var outN = vec3f(0.0);
  var outR = 0.9;
  var far = min(out, 6000.0);
  if (hit.t >= 0.0) {
    far = hit.t;
    let p = g.eye + rd * hit.t;
    let under = max(g.sea - p.y, 0.0);
    let lp = litPrimary(g.eye, rd, hit, shadows, px, screenUv, v0Center, roadMeta);
    outN = lp.n;
    outR = lp.rough;
    col = lp.col * (1.05 + 1.1 * net(p.xz + sun.xz * (under / sun.y)) * (0.15 + 0.85 * max(hit.n.y, 0.0)));
    col *= exp(-vec3f(0.075, 0.024, 0.02) * (under * M + hit.t * M * 0.4));
    col += vec3f(0.01, 0.3, 0.36) * exp(-down * 0.02) * (0.3 + 0.7 * strength) * select(0.2, 0.36, abs(hit.n.y) < 0.5);
  } else {
    let at = g.eye.xz + rd.xz * out;
    let ripple = vec2f(noise2(at * 0.09 + shadeExtra.patDeep1.xy), noise2(at.yx * 0.11 + shadeExtra.patDeep1.zw)) - 0.5;
    let window = smoothstep(0.6, 0.74, rd.y + (ripple.x + ripple.y) * 0.22);
    let flat = vec2f(rd.x, rd.z) * 1.33 + ripple * 0.35;
    let bent = normalize(vec3f(flat.x, sqrt(max(1.0 - dot(flat, flat), 0.01)), flat.y));
    let wa = noise2(at * 0.13 + shadeExtra.patDeep2.xy);
    let wb = noise2(at * 0.19 + shadeExtra.patDeep2.zw);
    let waves = pow(clamp(1.0 - abs(wa - wb) * 2.6, 0.0, 1.0), 2.0) * (0.45 + 0.55 * noise2(at * 0.023 + shadeExtra.patDeep3.xy));
    let glint = sqrt(waves) * smoothstep(0.35, 0.7, noise2(at * 0.045 + shadeExtra.patDeep3.zw));
    let mirror = glow * 0.7 + vec3f(0.3, 0.85, 0.82) * strength * waves * 0.5 + vec3f(0.55, 0.95, 0.95) * strength * glint * 0.8;
    col = mix(mirror, sky(bent, select(1.0, 0.38, shadeExtra.atmoInfo.y > 0.5)) * vec3f(0.5, 0.72, 0.78) + g.lightSun.rgb * (net(at) * 0.4 + waves * 0.22), window);
  }
  col = mix(col, glow, 1.0 - exp(-far * M * 0.021));
  col *= 0.8;
  let towards = dot(rd, sun);
  let across = rd - sun * towards;
  let u = normalize(cross(sun, vec3f(1.0, 0.0, 0.0)));
  let round = normalize(vec2f(dot(across, u), dot(across, cross(sun, u))) + vec2f(1e-5, 0.0));
  let gathered = (noise2(round * 9.0 + g.eye.xz * 0.006 + shadeExtra.patDeep4.xy) * 0.7 + noise2(round * 23.0 - vec2f(g.time * 0.04, g.time * 0.06)) * 0.3) * (0.55 + 0.9 * noise2(round * 2.3 - vec2f(g.time * 0.03, 0.0) + vec2f(4.1, 9.2)));
  let shafts = smoothstep(0.42, 0.68, gathered) * (1.0 - exp(-far * M * 0.05)) * smoothstep(-0.35, 0.25, towards) * exp(-down * 0.03) * smoothstep(-0.55, 0.35, rd.y);
  col += g.lightSun.rgb * vec3f(0.25, 0.88, 0.95) * (shafts * 0.62 + pow(max(towards, 0.0), 6.0) * 0.25);
  return PrimaryLit(col, outN, outR, 1.0, vec3f(1.0), 0.0, 0.0);
}

// Analytic screen-space motion vector (prevUV - jitUV) from anchor-relative world position (or sky direction when visT < 0).
// Because rd passes through the jittered screen coordinate jitUV while prevViewProj is unjittered,
// subtracting jitUV cancels Halton(2, 3) jitter exactly so static world/sky pixels produce velocity == (0, 0).
fn motionVectorSway(rd: vec3f, visT: f32, jitUV: vec2f, swayDeltaXZ: vec2f) -> vec2f {
  if (shadeExtra.info.x < 0.5) { return vec2f(0.0); }
  let prevWorld = g.eye + rd * visT - vec3f(swayDeltaXZ.x, 0.0, swayDeltaXZ.y);
  let prevClip = select(shadeExtra.prevViewProj * vec4f(rd, 0.0), shadeExtra.prevViewProj * vec4f(prevWorld, 1.0), visT >= 0.0);
  if (prevClip.w <= 1e-3) { return vec2f(2.0, 2.0); }
  let prevNdc = prevClip.xy / prevClip.w;
  let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  let v = prevUV - jitUV;
  let ok = abs(v.x) < 1.45 && abs(v.y) < 1.45;
  return select(vec2f(2.0, 2.0), v, ok);
}
fn motionVector(rd: vec3f, visT: f32, jitUV: vec2f) -> vec2f {
  return motionVectorSway(rd, visT, jitUV, vec2f(0.0));
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}

// MRT layout stays <= 32 bytes/sample (24 B with rg11b10ufloat color):
//   @location(0) colour     : sceneFormat (rg11b10ufloat / rgba16float / rgba8unorm)
//   @location(1) velocity   : rg16float (analytic prevUV - jitUV motion vectors)
//   @location(2) surfaceAux : rgba16float (demodulation albedo rgb, reactive weight a; shares visNormalView after GTAO)
//   @location(3) panes      : rgba16float (attached only when MIRRORS is true)
struct Drawn {
  @location(0) colour: vec4f,
  @location(1) velocity: vec2f,
  @location(2) surfaceAux: vec4f,
  @location(3) panes: vec4f,
  @builtin(frag_depth) depth: f32,
}

fn depthOf(t: f32, rd: vec3f) -> f32 {
  if (t < 0.0) { return 0.0; }
  return clamp(NEAR / max(t * dot(rd, g.forward), NEAR), 0.0, 1.0);
}

@fragment fn fs(@builtin(position) at: vec4f) -> ${probe ? '@location(0) vec4f' : 'Drawn'} {
  ${probe ? 'let probeSlot = findProbeSlot(at.xy); if (probeSlot < 0) { discard; }' : ''}
  let px = vec2i(at.xy);
  let jitUV = (at.xy + shadeExtra.jitter.xy) / g.res;
  let uv = jitUV * 2.0 - 1.0;
  var rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  rd = select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
  let shadows = g.flags & 1u;

  let v0 = textureLoad(vis0Tex, px, 0);
  let v1 = textureLoad(vis1Tex, px, 0);
  let packed = v0.w;
  let hitValid = ((packed >> 23u) & 1u) != 0u;
  let hasPane = MIRRORS && (((packed >> 24u) & 1u) != 0u) && v1.y >= 0.0;
  work = u32(max(v1.w, 0.0));
  if ((SHADE_CUT & 28672u) != 0u) { work = 0u; }

  var hit: Hit;
  hit.t = select(-1.0, v1.x, hitValid);
  hit.kind = packed & 0xffffu;
  hit.level = (packed >> 16u) & 15u;
  hit.n = surfaceNormal(packed, v1.z);
  hit.cell = bitcast<vec3i>(v0.xyz);
  hit.left = !hitValid;
  hit.out = 0.0;
  ${world.options.surveyedWalls ? `if (!hasPane && (hit.kind & 15u) == 6u && hit.level == 0u) {
    if (v1.z < 0.0) { hit.out = -1.0; }
  }` : ''}

  if ((g.flags & 16u) != 0u) {
    var v = 0u;
    if (hit.t >= 0.0) { v = (u32(clamp(hit.t, 0.0, 131071.0) * 8.0) & 0xfffffu) | ((hit.kind & 15u) << 20u) | (((hit.kind >> 8u) & 255u) << 24u); }
    let d = depthOf(hit.t, rd);
    return ${probe ? 'vec4f(0.0)' : 'Drawn(vec4f(f32(v & 255u), f32((v >> 8u) & 255u), f32((v >> 16u) & 255u), f32(v >> 24u)) / 255.0, vec2f(0.0), vec4f(0.0), vec4f(0.0), d)'};
  }

  if (UNDERWATER && (g.flags & 128u) != 0u) {
    // Rising underwater rays that miss seabed geometry hit the water ceiling at g.sea:
    // write its depth so above-water rasterized passes (cars, people, billboards, far city)
    // are occluded by the surface instead of bleeding cleanly through from above.
    var depthT = hit.t;
    if (depthT < 0.0 && rd.y > 0.0) {
      depthT = max((g.sea - g.eye.y) / rd.y, 0.0);
    }
    let d = depthOf(depthT, rd);
    let dp = deep(rd, hit, shadows, px, jitUV, v0, v1.z);
    let vel = motionVector(rd, depthT, jitUV);
    let deepAux = vec4f(1.0, 1.0, 1.0, 0.65);
    if ((g.flags & 4u) != 0u) {
      let h = f32(work) / 128.0;
      return ${probe ? 'vec4f(0.0)' : 'Drawn(vec4f(h * 2.0, h * h * 2.0, pow(h, 4.0) * 2.0, 1.0), vel, deepAux, vec4f(0.0), d)'};
    }
    if ((g.flags & 8u) != 0u) { return ${probe ? 'vec4f(0.0)' : 'Drawn(vec4f(f32(work & 255u) / 255.0, f32(work >> 8u) / 255.0, 0.0, 1.0), vel, deepAux, vec4f(0.0), d)'}; }
    return ${probe ? 'vec4f(0.0)' : 'Drawn(vec4f(max(dp.col, vec3f(0.0)), 1.0), vel, deepAux, vec4f(0.0), d)'};
  }

  ${probe ? '' : `if ((SHADE_CUT & 1u) != 0u) {
    let kc = vec3f(f32(hit.kind & 15u) / 15.0, f32((hit.kind >> 8u) & 255u) / 255.0, select(0.0, 0.5, hitValid));
    return Drawn(vec4f(kc, 1.0), motionVector(rd, hit.t, jitUV), vec4f(1.0, 1.0, 1.0, 0.0), vec4f(0.0), select(0.0, depthOf(max(hit.t, 0.0), rd), hitValid));
  }`}
  ${probe ? '' : `if ((SHADE_CUT & 1024u) != 0u) {
    // The near probes' audit (test/march-cuts.mjs): every cell within five of the one met (four down to four up) is
    // asked both ways, a block at a time and from the top of the tree. Red where any answer differs, green where none.
    var differ = 0u;
    if (hitValid) {
      let cAudit = hit.cell - g.level[hit.level].cells;
      for (var az = -5; az <= 5; az++) { for (var ay = -4; ay <= 4; ay++) { for (var ax = -5; ax <= 5; ax++) {
        let q = cAudit + vec3i(ax, ay, az);
        if (solidNear(q, hit.level) != solidAt(q, hit.level)) { differ += 1u; }
        if (kindNear(q, hit.level) != kindAt(q, hit.level)) { differ += 1u; }
      } } }
    }
    let shown = select(vec3f(0.0, select(0.0, 0.3, hitValid), 0.0), vec3f(0.3, 0.0, 0.0), differ > 0u);
    return Drawn(vec4f(shown, 1.0), vec2f(0.0), vec4f(1.0, 1.0, 1.0, 0.0), vec4f(0.0), select(0.0, depthOf(max(hit.t, 0.0), rd), hitValid));
  }`}
  // Fast pure-sky early exit (zero material/lighting/reflection work; folds volumetric clouds inline behind USE_VOL_CLOUDS, #1182).
  if (!hasPane && hit.t < 0.0) {
    var col = sky(rd, select(1.0, 0.0, shadeExtra.atmoInfo.y > 0.5));
    if (FOGGY) { col = inFog(col, rd, 1e7); }
    if (USE_VOL_CLOUDS && shadeExtra.atmoInfo.y > 0.5) {
      col = compositeVolumetricCloudsSky(col, at.xy / g.res, shadeExtra.skyOvercast.z, rd.y);
    }
    ${probe ? `let ps = u32(probeSlot);
    let skyCol = max(col, vec3f(0.0));
    let pRow = i32(ps);
    textureStore(probeWorldTex, vec2i(0, pRow), vec4f(skyCol, 1.0));
    textureStore(probeWorldTex, vec2i(1, pRow), vec4f(0.0, 0.0, 0.0, 2.0));
    textureStore(probeWorldTex, vec2i(2, pRow), vec4f(0.0));
    textureStore(probeWorldTex, vec2i(3, pRow), vec4f(skyCol, 1.0));
    textureStore(probeWorldTex, vec2i(4, pRow), vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(probeWorldTex, vec2i(5, pRow), vec4f(skyCol, tubeLights.header.y));
    textureStore(probeWorldTex, vec2i(6, pRow), vec4f(1.0, 0.0, 0.0, 0.0));
    return vec4f(0.0);` : `let vel = motionVector(rd, -1.0, jitUV);
    let skyAux = vec4f(1.0, 1.0, 1.0, 0.0);
    if ((g.flags & 4u) != 0u) {
      let h = f32(work) / 128.0;
      return Drawn(vec4f(h * 2.0, h * h * 2.0, pow(h, 4.0) * 2.0, 1.0), vel, skyAux, vec4f(0.0), 0.0);
    }
    if ((g.flags & 8u) != 0u) { return Drawn(vec4f(f32(work & 255u) / 255.0, f32(work >> 8u) / 255.0, 0.0, 1.0), vel, skyAux, vec4f(0.0), 0.0); }
    return Drawn(vec4f(max(col, vec3f(0.0)), 1.0), vel, skyAux, vec4f(0.0), 0.0);`}
  }

  var col = vec3f(0.0);
  var outAlpha = 1.0;
  var keep = vec3f(1.0);
  var seenThrough = vec4f(0.0);
  var first = hit.t;
  var visT = hit.t;
  var demodAlbedo = vec3f(1.0);
  var reactive = 0.0;
  // Style C (#1159): share of the pixel's far Bay water that pales toward the horizon after aerial perspective.
  var waterPaleW = 0.0;
  var useReflVel = false;
  var reflVirtT = -1.0;
  var lights = shadows;
  roomLit = 1.0;
  skyLit = 1.0;

  var probeAlbedoOut = vec3f(0.0);
  var probeVoidOut = 0.0;
  var probeTransOut = vec4f(0.0, 0.0, 0.0, 1.0);
  // Optional front glass pane looked through (discovered in Pass 1 when MIRRORS is active).
  var shadeBehind = true;
  if (hasPane) {
    let pane1T = v1.y;
    first = pane1T;
    let pMeta = u32(v1.z);
    let pCi = pMeta & 255u;
    let pKf = (pMeta >> 8u) & 15u;
    let pFace = (pMeta >> 12u) & 7u;
    let pThick = f32((pMeta >> 15u) & 255u) * 0.125;
    let pane1Kind = 11u | (pKf << 4u) | (pCi << 8u);
    let pane1Level = (packed >> 25u) & 15u;
    let lv1 = g.level[pane1Level];
    let p1 = g.eye + rd * pane1T;
    let pane1Cell = vec3i(floor((g.eye + rd * (pane1T + 0.001 / lv1.scale) - lv1.boxMin) * lv1.scale)) + lv1.cells;
    var n1 = unpackFace(pFace);
    if (dot(n1, n1) < 0.5) { n1 = -rd; }
    var own1 = litPane(rd, p1, n1, pane1Kind, pane1Level, pane1Cell, pane1T, shadows, jitUV);
    var lamp1 = 0.0;
    if (NIGHT && g.weather.z > 0.0) {
      let fine1 = pane1Cell * i32(1u << pane1Level);
      let lot1 = inBlock(fine1);
      if (((lot1.x >= 140.0 && lot1.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'}) && windowGlow(pCi, fine1).power > 0.0) {
        lamp1 = clamp(g.weather.z * 3.0, 0.0, 1.0);
      }
      if (g.air.z > 0.0) { lamp1 = max(lamp1, screenOf(p1).a); }
    }
    ${STYLE_C && world.options.surveyedWalls ? `// A lit display would otherwise replace the entire view through the pane with amber.
    // Tint the lamp light by the actual fittings just behind the glass. The charcoal
    // plaster backboard (bay/frontage.rs) gets a diffuse wash from the pendants.
    if (NIGHT && pCi >= 254u && lamp1 > 0.0 && hit.t > pane1T && hit.t - pane1T < 6.0 / lv1.scale) {
      let surface = hit.kind & 15u;
      let pigment = (hit.kind >> 8u) & 255u;
      let tint = vec3f(0.10) + 0.85 * looks.palette[pigment].rgb;
      let backlight = 0.26 + 0.12 * (14.0 - f32(pigment));
      let display = select(tint, vec3f(backlight), surface == 9u && pigment >= 11u && pigment <= 14u);
      own1 *= mix(vec3f(1.0), display, lamp1);
    }` : ''}
    var mir1 = sashMirror(pane1Kind, rd, n1) * (1.0 - lamp1);
    let paneLight = own1;
    own1 *= mix(0.1, 1.0, lamp1);
    var add1 = own1;
    if (mir1 > 0.0) {
      let back1 = reflect(rd, n1);
      let safe1 = select(back1, vec3f(0.00001), abs(back1) < vec3f(0.00001));
      add1 += sky(safe1, select(1.0, 0.38, shadeExtra.atmoInfo.y > 0.5)) * 0.8 * mir1;
    }
    var through1 = glassTint(pane1Kind, pThick + 0.5) * 0.94 * (1.0 - mir1) * (1.0 - lamp1);
    let across1 = 1.0 / (lv1.scale * max(pane1T, 1.0) * g.pixel);
    let q1 = (p1 - lv1.boxMin) * lv1.scale;
    let side1 = min(q1, lv1.boxSize - q1);
    let edge1 = select(1e9, min(side1.x, min(side1.y, side1.z)), pane1Level == 1u);
    let fade1 = smoothstep(GLASS_THROUGH, GLASS_THROUGH * 1.5, across1) * smoothstep(0.0, 48.0, edge1) * smoothstep(0.33, 0.26, mir1);
    ${STYLE_C && SHOP_WINDOWS ? `// The clear, unlit shop sash has no painted sky or room of its own.
    // Highlight exposed cut edges where the adjacent ray goes through a hole.
    if (displayPane(pane1Kind) && pane1Level == 0u) {
      add1 = own1 * 0.25 + vec3f(0.060, 0.085, 0.105) * mir1;
      through1 = vec3f(0.93 * (1.0 - mir1));
      if (across1 > 4.0) {
        let stepPx = i32(clamp(round(across1 * 0.12), 1.0, 3.0));
        for (var i = 0; i < 4; i++) {
          let d = array<vec2i, 4>(vec2i(1,0), vec2i(-1,0), vec2i(0,1), vec2i(0,-1))[i];
          let neighbour = px + d * stepPx;
          if (!onScreenPane(neighbour, vec2i(g.res))) { continue; }
          let other = textureLoad(vis1Tex, neighbour, 0);
          if (other.y < 0.0 && (other.x < 0.0 || other.x > pane1T + 1.0)) {
            // Catch the light on short facets of the cut. Anchor them to
            // the pane so the highlights stay put as the camera moves.
            let at = q1 + vec3f(lv1.cells & vec3i(2047));
            let facet = noise2(vec2f(at.x + at.z, at.y) * 4.0);
            add1 += cutGlint(paneLight, facet) * select(0.65, 1.0, d.y < 0);
            break;
          }
        }
      }
    }` : ''}
    if (fade1 < 1.0) {
      let room1 = (g.lightFill.rgb * 0.3 + g.lightSun.rgb * g.lightSun.a * 0.12) * 0.35 * INDOORS;
      add1 += through1 * (1.0 - fade1) * room1;
      through1 *= fade1;
    }
    col += add1;
    keep = through1;
    reactive = max(reactive, clamp(mir1 * 0.55 + 0.25, 0.20, 0.65));
    if (fade1 > 0.0 && max(keep.r, max(keep.g, keep.b)) >= 0.02) {
      seenThrough = vec4f(keep, pane1T);
      lights = shadows * 2u;
      roomLit = 0.0;
      skyLit = mix(INDOORS, 1.0, g.weather.w);
      ${STYLE_C && SHOP_WINDOWS ? 'if (displayPane(pane1Kind)) { skyLit = 1.0; roomLit = 1.0; }' : ''}
    } else {
      shadeBehind = false;
      visT = pane1T;
    }
  }

  // Primary opaque surface (or surface behind the first transparent glass pane).
  if (shadeBehind) {
    if (hit.t < 0.0) {
      col += keep * sky(rd, select(1.0, 0.35, shadeExtra.atmoInfo.y > 0.5));
      visT = -1.0;
    } else {
      let p = g.eye + rd * hit.t;
      let rawStuff = hit.kind & 15u;
      let seawallWater = rawStuff == 5u && (abs(hit.n.y) < 0.5 || (p.y > g.sea + 0.5 && p.y < g.sea + 45.0));
      let stuff = select(rawStuff, 7u, seawallWater);
      // Polished coloured glass is dense stock. Trace already stops on it,
      // so shade its pigment and specular instead of transmitting a second sky.
      let glass = windowGlass(hit.kind) && MIRRORS;
      let scale = g.level[hit.level].scale;
      let m = looks.material[stuff];
      let lp = litPrimary(g.eye, rd, hit, select(lights, lights * 2u, glass), px, jitUV, v0, v1.z);
      probeAlbedoOut = lp.albedo;
      var own = lp.col;
      outAlpha = min(outAlpha, lp.alpha);
      var n = lp.n;
      let across = 1.0 / (scale * max(hit.t, 1.0) * g.pixel);
      var mirror = m.mirror;
      var ask = false;
      var lamp = 0.0;
      let polished = (hit.kind & 128u) != 0u && !glassStock(hit.kind);
      if (glassStock(hit.kind)) { mirror = 0.0; }
      let isWater = !glass && stuff == 5u && hit.n.y > 0.5 && (p.y <= g.sea + 0.5 || p.y >= g.sea + 45.0);
      var wp = WetPuddle(0.0, 0.0, n);
      // Style C night on wet streets. Zero by day or with the style off.
      var wetNight = 0.0;
      var effRough = lp.rough;
      let onPodiumFloor = USE_STUDIO_PODIUM && !glass && !isWater && hit.n.y > 0.5 && (tubeLights.header.y > 0.001 || (tubeLights.header.z > 0.04 && tubeLights.header.z < 0.45));
      let isRoughSpec = !glass && !isWater && !onPodiumFloor && (polished || (stuff == 12u && hit.t < 2400.0)) && across >= 2.0;
      let waterStyle = select(0.0, shadeExtra.skyReflect.y, isWater);
      let waterDay = waterStyle * clamp(g.day * 1.4, 0.0, 1.0);
      var waterCrest = 0.0;
      var waterSpark = 0.0;
      var upperParallax = false;
      var upperWg = WindowGlow(0.0, vec3f(0.0));
      if (glass) {
        let fine = hit.cell * i32(1u << hit.level);
        let lot = inBlock(fine);
        let ciG = (hit.kind >> 8u) & 255u;
        // Hard #1443 gate: parallax ray-box runs ONLY on sealed upper-story glass (ci 242..247, !POLISHED, !hasPane).
        upperParallax = USE_UPPER_WINDOW && UPPER_PARALLAX_ENABLED && !hasPane && isSealedUpperWindow(hit.kind);
        if (NIGHT && g.weather.z > 0.0 && ((lot.x >= 140.0 && lot.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'})) {
          upperWg = windowGlow(ciG, fine);
          if (upperWg.power > 0.0) { lamp = clamp(g.weather.z * 3.0, 0.0, 1.0); }
        }
        if (NIGHT && g.air.z > 0.0) { lamp = max(lamp, screenOf(p).a); }
        mirror = glassMirror(rd, n);
        if (polished) { mirror = max(mirror, 0.62); }
        mirror *= select(1.0 - lamp, 1.0, upperParallax);
        own *= mix(0.1, 1.0, select(lamp, 0.0, upperParallax));
        effRough = 0.045;
        ask = across >= 2.0 && mirror * max(keep.r, max(keep.g, keep.b)) > 0.12;
      } else {
        if (onPodiumFloor) { mirror = 0.0; }
        else {
          if (polished) { mirror = max(mirror, 0.62); }
          if (lp.trailMirror > 0.001) { mirror = max(mirror, lp.trailMirror); }
        }
        if (!isWater && shadeExtra.skyReflect.w >= 0.0 && g.weather.y > 0.01 && hit.n.y > 0.5) {
          if (USE_LAYERED_ASPHALT && !FAST_SHADE) {
            let rainPoint = roadRayPoint(p, packed, v1.z, ROAD_UNIT);
            let filmWet = primaryWater.x;
            wp = evalWetPuddle(rainPoint, n, packed, stuff, filmWet, across, select(0.0, 1.0 + v1.y, refinedRoad(packed, v1.z)));
            if (wp.localWet > 0.01) {
              n = wp.rippleN;
              // The surveyed road has already absorbed its water in roadLayer.
              ${world.options.surveyedWalls ? 'if (stuff != 6u) ' : ''}{ own *= asphWetAlbedo(packed, wp.localWet, wp.puddle); }
              wetNight = asphWetStreet(packed, stuff, wp.localWet, g.day);
              effRough = asphWetRough(mix(mix(effRough, 0.24, wp.localWet), 0.045, wp.puddle), wetNight);
              let wetMirror = wp.localWet * (0.24 + 0.72 * wp.puddle) + asphWetMirrorLift(wp.localWet, wp.puddle, wetNight);
              mirror = max(mirror, wetMirror);
              ${world.options.surveyedWalls ? `if (stuff == 6u && markFinish.coating > 0.0) {
                let film = coatingFilm(markFinish.coating, wp.localWet, wp.puddle);
                own *= film.x;
                mirror = min(1.0, mirror + film.y);
              }` : ''}
            }
          } else {
            let simpleWet = primaryWater.x;
            if (simpleWet > 0.01) {
              effRough = mix(effRough, 0.20, simpleWet);
              mirror = max(mirror, simpleWet * 0.28);
            }
          }
        }
        if (isWater) {
          if (waterStyle > 0.001) {
            let ws = evalStyleCWater(p, n, hit.t);
            n = ws.normal;
            waterCrest = ws.crest;
            waterSpark = ws.spark;
            effRough = 0.06;
          } else {
            let ripple = vec2f(noise2(p.xz * 0.11 + shadeExtra.patWater0.xy), noise2(p.zx * 0.13 + shadeExtra.patWater0.zw)) - 0.5
              + (vec2f(noise2(p.xz * 0.37 + shadeExtra.patWater1.xy), noise2(p.zx * 0.41 + shadeExtra.patWater1.zw)) - 0.5) * 0.5;
            n = normalize(n + vec3f(ripple.x, 0.0, ripple.y) * 0.16 * clamp(600.0 / hit.t, 0.0, 1.0));
            effRough = 0.06;
          }
        }
        let omV = 1.0 - max(dot(-rd, n), 0.0);
        let omV2 = omV * omV;
        let fresnel = 0.04 + 0.96 * (omV2 * omV2 * omV);
        mirror = clamp(mirror * (0.25 + 0.75 * fresnel), 0.0, 1.0);
        if (waterDay > 0.001) {
          // Painterly coastal turquoise-to-azure depth/angle gradient (C-02/DR-03/W-01: calm turquoise water, zero mottling).
          let ndvFlat = clamp(-rd.y, 0.0, 1.0);
          let depthGrad = clamp(smoothstep(250.0, 4800.0, hit.t) * 0.64 + (1.0 - smoothstep(0.04, 0.36, ndvFlat)) * 0.36, 0.0, 1.0);
          let nearTurq = vec3f(0.056, 0.172, 0.200);
          let farAzure = vec3f(0.048, 0.130, 0.198);
          let baseBody = mix(nearTurq, farAzure, depthGrad);
          let litScale = clamp(dot(own, vec3f(0.2126, 0.7152, 0.0722)) / max(dot(lp.albedo, vec3f(0.2126, 0.7152, 0.0722)), 0.02), 0.18, 4.5);
          let waveSlope = 0.68 + 0.64 * smoothstep(-0.48, 0.48, waterCrest);
          let styledOwn = baseBody * waveSlope * litScale;
          own = mix(own, styledOwn, waterDay);
          mirror = mix(mirror, clamp(0.22 + 0.34 * fresnel, 0.22, 0.54), waterDay);
          // Gentle horizon paling (applied after aerial perspective below): stays active even when mirrors are disabled (C-02/DR-03).
          let farDistW = smoothstep(2400.0, 11000.0, hit.t);
          let horizonGrazW = smoothstep(0.048, 0.010, max(-rd.y, 0.0)) * smoothstep(1600.0, 3400.0, hit.t);
          waterPaleW = max(waterPaleW, max(farDistW, horizonGrazW * 0.80) * waterDay * dot(keep, vec3f(0.3333)));
        }
        ask = (isWater && hit.t < select(6000.0, ${wgslF32(STYLE_C_WATER_REFL.askEnd)}, waterStyle > 0.001))
          || (!isWater && wp.localWet > 0.01 && across >= 1.2 && hit.t < 3200.0)
          || (!isWater && (mirror > 0.0 || isRoughSpec) && across >= 2.0);
      }
      var add = own;
      var reflT = -1.0;
      if ((SHADE_CUT & 64u) == 0u && (mirror > 0.0 || isRoughSpec) && MIRRORS) {
        var back = reflect(rd, n);
        if (isWater && back.y < 0.02) { back = normalize(vec3f(back.x, 0.02, back.z)); }
        var safe = select(back, vec3f(0.00001), abs(back) < vec3f(0.00001));
        if (isWater) { safe = vec3f(abs(safe.x) * select(-1.0, 1.0, rd.x > 0.0), safe.y, abs(safe.z) * select(-1.0, 1.0, rd.z > 0.0)); }
        let reflectCloud = select(1.0, 0.38, shadeExtra.atmoInfo.y > 0.5);
        var seen = vec3f(0.0);
        // (#704) The sky a mirror shows is worked out only where nothing traced takes its place: a pixel that has a
        // traced reflection paid for the sky's colour and threw it away.
        var skyShown = true;
        if (SPLIT_REFL) {
          // Material-split path: read pre-traced & plane-ID denoised half-res reflTex with zero inline trace registers.
          if (ask) {
            let rs = sampleReflBilateral(px, hit.t, v0);
            if (rs.a >= 0.0) {
              seen = rs.rgb;
              reflT = select(-1.0, rs.a, rs.a < 59000.0);
              skyShown = false;
            }
          }
        } else if (ask && !FAST_SHADE) { skyShown = false; }
        if (skyShown || !LAZY_MIRROR_SKY) {
          if (waterDay >= 0.999) {
            seen = max(skyWaterBasePhys(safe), vec3f(0.0));
          } else {
            seen = sky(safe, reflectCloud) * 0.8;
            if (waterDay > 0.001) { seen = mix(seen, max(skyWaterBasePhys(safe), vec3f(0.0)), waterDay); }
          }
        }
        if (!SPLIT_REFL && ask && !FAST_SHADE) {
          let traceDir = select(safe, select(ggxSampleDir(rd, n, effRough, vec2u(px), 0u), safe, effRough < 0.08), !isWater && !glass);
          let safeDir = select(traceDir, vec3f(0.00001), abs(traceDir) < vec3f(0.00001));
          let coarse = select(select(2.0, 3.0 + effRough * 22.0, effRough >= 0.08), 6.0, isWater);
          let roughTrace = isWater || effRough >= 0.14;
          let stepCap = select(select(64u, 48u, effRough >= 0.14 && !isWater), ${STYLE_C_WATER_REFL.stepCap}u, isWater && waterStyle > 0.001);
          let startR = roadRayPoint(p, packed, v1.z, ROAD_UNIT) + n * (0.06 / scale);
          let farHit = shadeTrace(startR, safeDir, 0.0, hit.level, stepCap, hit.t * g.pixel * coarse, g.pixel * coarse, roughTrace, isWater);
          var skySeen = vec3f(0.0);
          if (waterDay >= 0.999) {
            skySeen = max(skyWaterBasePhys(safeDir), vec3f(0.0));
          } else {
            skySeen = sky(safeDir, reflectCloud);
            if (waterDay > 0.001) { skySeen = mix(skySeen, max(skyWaterBasePhys(safeDir), vec3f(0.0)), waterDay); }
          }
          seen = skySeen;
          if (farHit.t >= 0.0) {
            reflT = farHit.t;
            let reflCol = air(litReflect(startR, safeDir, farHit, shadows * 2u), safeDir, farHit.t);
            if (isWater) {
              let styleWater = waterStyle > 0.001;
              let distEnd = select(5600.0, ${wgslF32(STYLE_C_WATER_REFL.distEnd)}, styleWater);
              let hitEnd = select(7200.0, ${wgslF32(STYLE_C_WATER_REFL.hitEnd)}, styleWater);
              let waterFade = (1.0 - smoothstep(select(1800.0, ${wgslF32(STYLE_C_WATER_REFL.distFrom)}, styleWater), distEnd, hit.t)) * (1.0 - smoothstep(select(2400.0, ${wgslF32(STYLE_C_WATER_REFL.hitFrom)}, styleWater), hitEnd, farHit.t));
              seen = mix(skySeen, reflCol, waterFade);
            } else {
              seen = reflCol;
            }
          }
          if (NIGHT && wetNight > 0.0 && shadeExtra.anchorInfo.w < 0.5) {
            let lamp = wetLampHeads(startR, safeDir, farHit.t, effRough, g.pixel, hit.t);
            seen += lamp.rgb;
            reflT = lamp.w;
          }
        }
        if (glass) {
          add += seen * mirror;
          ${probe ? 'probeEnv += seen * mirror;' : ''}
        } else if (isWater || wp.localWet > 0.01) {
          // Keep mirror weight continuous across reflection boundaries (no sharp diagonal step at shed rooflines) while modulating ripples cleanly.
          let waveMod = select(1.0, 0.68 + 0.64 * smoothstep(-0.38, 0.40, waterCrest), isWater && waterDay > 0.001);
          if (wetNight > 0.0) {
            // Style C wet night (#1082): the overcast sky and haze a soaked road mirrors are dimmed against the open sky in
            // the same direction, the lights it mirrors are lifted, and its own lamp sheens are not buried under the
            // mirror. Same on every path (split, inline, sky only past the trace's 320 m), so nothing steps at a cutoff.
            // A pixel with no traced hit (reflT < 0) shows sky, whichever sky function drew it (the split pass's
            // reflSky is whitened and on the reflected exposure), so it is its own reference: always the sky's share.
            let lumWet = vec3f(0.2126, 0.7152, 0.0722);
            var wetSkyLum = dot(seen, lumWet);
            if (reflT >= 0.0) { wetSkyLum = dot(sky(safe, reflectCloud), lumWet); }
            seen = asphWetSeen(seen, wetSkyLum, wetNight);
            add = own * asphWetOwn(mirror, wp.puddle, wetNight) + seen * waveMod * mirror;
          } else {
            add = mix(own, seen * waveMod, mirror);
          }
          if (isWater && waterDay > 0.001) {
            // Style C (#1159, #1288): reflections of piers, wharves, bridge footings and towers read darker and stronger,
            // weighted by how much darker the reflection is than the open sky in the same direction (continuous: no
            // reflT >= 0 edge). Soft within ~30 m (the shed's edge at the eye), strong past ~120 m of the water's or the
            // reflected thing's distance (a Bay Bridge tower 2 km off, seen in water near the eye), gone where traces end.
            let lumW = vec3f(0.2126, 0.7152, 0.0722);
            var openSky = max(dot(seen, lumW), 1e-4);
            if (!(skyShown && waterDay >= 0.999)) {
              openSky = max(dot(max(skyWaterBasePhys(safe), vec3f(0.0)), lumW), 1e-4);
            }
            let occluded = clamp(1.0 - dot(seen, lumW) / openSky, 0.0, 1.0);
            let occDist = max(hit.t, reflT);
            let occW = mix(${wgslF32(STYLE_C_WATER_REFL.occludedNear)}, ${wgslF32(STYLE_C_WATER_REFL.occludedFar)}, smoothstep(${wgslF32(STYLE_C_WATER_REFL.occludedFrom)}, ${wgslF32(STYLE_C_WATER_REFL.occludedTo)}, occDist))
              * (1.0 - smoothstep(${wgslF32(STYLE_C_WATER_REFL.occludedFadeFrom)}, ${wgslF32(STYLE_C_WATER_REFL.occludedFadeTo)}, hit.t));
            add = mix(add, seen * waveMod * 0.86, occluded * occW * waterDay);
          }
          ${probe ? 'probeEnv += seen * mirror;' : ''}
        } else if (isRoughSpec) {
          let rF0 = mix(vec3f(0.04), lp.albedo, lp.metallic);
          let omV = 1.0 - max(dot(-rd, n), 0.0);
          let omV2 = omV * omV;
          let rFres = rF0 + (max(vec3f(1.0 - effRough), rF0) - rF0) * (omV2 * omV2 * omV);
          let roughFade = smoothstep(2.0, 4.0, across) * (1.0 - smoothstep(1800.0, 2400.0, hit.t));
          let rWeight = clamp((1.0 - effRough * 0.72) * roughFade, 0.0, 0.85);
          add = mix(own, own * (vec3f(1.0) - rFres * 0.55) + seen * rFres, rWeight);
          ${probe ? 'probeEnv += seen * rFres * rWeight;' : ''}
        } else {
          add = mix(own, seen, mirror);
          ${probe ? 'probeEnv += seen * mirror;' : ''}
        }
        if (isWater) {
          let flat = reflect(rd, vec3f(0.0, 1.0, 0.0));
          let toward = dot(normalize(flat.xz + vec2f(0.0001, 0.0)), vec2f(g.skyHorizonSun.a, g.cloudTint.a));
          let rise = flat.y - g.sun.y;
          let glint = 0.35 + 1.3 * noise2(p.xz * 0.05 + shadeExtra.patGlint.xy) * noise2(p.zx * 0.21 + shadeExtra.patGlint.zw);
          add += mix(vec3f(0.8, 0.86, 1.0) * 0.25 * shadeExtra.gtaoInfo.w, g.lightSun.rgb * 3.6, g.day) * pow(max(toward, 0.0), 300.0) * exp(-rise * rise * 5.0) * glint;
          if (waterDay > 0.001) {
            // Style C (#1159): separated crisp sun-glint highlights on fine sunlit wave crests (matching C-02 & DR-03).
            let clearDay = waterDay * (1.0 - shadeExtra.skyOvercast.x * 0.85);
            let distFadeW = 1.0 - smoothstep(2600.0, 7200.0, hit.t);
            let Hw = normalize(g.sun - rd);
            let ndhW = max(dot(n, Hw), 0.0);
            let sunDirXZ = normalize(g.sun.xz + vec2f(0.0001, 0.0));
            let viewDirXZ = normalize(rd.xz + vec2f(0.0001, 0.0));
            let sunLane = 0.28 + 0.72 * smoothstep(-0.18, 0.42, dot(viewDirXZ, sunDirXZ));
            let crestMask = smoothstep(0.04, 0.36, waterCrest);
            let facetGlint = smoothstep(0.46, 0.88, ndhW) * waterSpark;
            let sunGlint = facetGlint * 1.95 * (0.40 + 0.60 * crestMask) * sunLane * clearDay * distFadeW;
            let directSpec = pow(ndhW, 48.0) * 1.85 * (0.12 + 1.55 * waterSpark) * (0.30 + 0.70 * crestMask) * clearDay * distFadeW;
            add += g.lightSun.rgb * vec3f(1.0, 0.98, 0.94) * min(sunGlint + directSpec, 1.85);
          }
        }
        if (!hasPane && ((glass && mirror > 0.55 && lamp < 0.25) || (!glass && wp.puddle > 0.45 && mirror > 0.45))) {
          useReflVel = true;
          reflVirtT = select(-1.0, hit.t + reflT, reflT >= 0.0);
        }
      }
      if (glass) {
        let through2 = glassTint(hit.kind, 1.5) * 0.94 * (1.0 - mirror) * select(1.0 - lamp, 1.0, upperParallax);
        var room2 = (g.lightFill.rgb * 0.3 + g.lightSun.rgb * g.lightSun.a * 0.12) * 0.35 * INDOORS;
        if (upperParallax) {
          let fineU = hit.cell * i32(1u << hit.level);
          let lvhU = g.level[hit.level];
          let qcU = clamp((p - lvhU.boxMin) * lvhU.scale - vec3f(hit.cell - lvhU.cells), vec3f(0.0), vec3f(0.999));
          let ciU = (hit.kind >> 8u) & 255u;
          let darkU = select(0.0, g.weather.z, NIGHT && g.weather.z > 0.0);
          var wgU = upperWg;
          if (!(NIGHT && g.weather.z > 0.0)) { wgU = windowGlow(ciU, fineU); }
          room2 = upperRoomParallax(rd, n, fineU, qcU, ciU, v1.y, v1.z, wgU.power, wgU.tint, darkU);
        }
        add += through2 * select(room2, skyBasePhys(vec3f(rd.x, max(rd.y, 0.02) * 0.3, rd.z)) * 0.7, hasPane);
        probeTransOut = vec4f(through2, clamp(1.0 - max(through2.r, max(through2.g, through2.b)), 0.0, 1.0));
      }
      if (hasPane) {
        add = mix(add, hazeColour(rd), 1.0 - (1.0 - haze(rd, hit.t)) / max(1.0 - haze(rd, first), 0.0001));
      }
      col += keep * add;
      visT = hit.t;

      // Voxel property-driven reactive weight + demodulation albedo for TSR (Pillar C/D).
      if (isWater) {
        reactive = max(reactive, 0.70);
      } else if (stuff == 15u || lamp > 0.15) {
        reactive = max(reactive, 0.45);
      } else if (glass) {
        reactive = max(reactive, select(clamp(mirror * (1.0 - mirror) * 2.4 + 0.12, 0.12, 0.55), 0.15, useReflVel));
      } else if (stuff == 13u) {
        reactive = max(reactive, 0.18);
      } else if (wp.localWet > 0.01) {
        reactive = max(reactive, clamp(mirror * 0.50 + wp.puddle * 0.22, 0.0, 0.65));
      }

      let isMetal = !onPodiumFloor && stuff == 12u && (((hit.kind & 128u) != 0u) || ((hit.kind >> 8u) & 255u) == 0u);
      if (!onPodiumFloor && !hasPane && !glass && !isWater && !isMetal && stuff != 15u && lamp < 0.05 && mirror < 0.22 && first < 16000.0) {
        var atmT = haze(rd, first);
        if (FOGGY) { atmT = clamp(atmT + fogged(rd, first).x, 0.0, 1.0); }
        let distFade = 1.0 - smoothstep(8000.0, 16000.0, first);
        let demodMix = (1.0 - smoothstep(0.10, 0.45, atmT)) * (1.0 - smoothstep(0.05, 0.22, mirror)) * distFade;
        demodAlbedo = mix(vec3f(1.0), clamp(lp.albedo, vec3f(0.25), vec3f(1.0)), demodMix);
      }
    }
  }

  let studioDarkFs = select(0.0, tubeLights.header.y, USE_STUDIO_PODIUM);
  if ((SHADE_CUT & 128u) == 0u && first >= 0.0) {
    if (USE_STUDIO_PODIUM && studioDarkFs > 0.001) {
      let pFirst = g.eye + rd * first;
      let dStage = length((pFirst - tubeLights.stage.xyz).xz);
      let rOut = max(tubeLights.stage.w, 80.0);
      let vfStart = select(0.18, wbKnobs.floorVoid.z, wbKnobs.floorVoid.z >= 0.0);
      let vfEnd = select(0.72, wbKnobs.floorVoid.w, wbKnobs.floorVoid.w >= 0.0);
      let v0f = smoothstep(rOut * vfStart, rOut * max(vfEnd, vfStart + 0.01), dStage);
      let voidFade = (v0f * (1.45 - 0.45 * v0f)) * studioDarkFs;
      probeVoidOut = voidFade;
      let voidCol = vec3f(0.0002, 0.0003, 0.0005);
      let atmoScale = 1.0 - studioDarkFs;
      if (atmoScale > 0.001) {
        col = mix(col, hazeColour(rd), haze(rd, first) * atmoScale);
      }
      col = mix(col, voidCol, voidFade);
      // Composite physical backlit nfs-neon V-wall cyclorama AFTER voidFade so it stands seamlessly on the podium floor
      // all the way down to y = 0.0 with zero horizontal horizon cutoff (garage ref B)!
      let wallHitFs = evalNeonVWall(g.eye, rd, first);
      if (wallHitFs.a > 0.5) {
        col = wallHitFs.rgb;
      }
    } else {
      col = surfaceAirLazy(col, rd, first, jitUV);
      if (waterPaleW > 0.0) {
        let paleL = dot(col, vec3f(0.2126, 0.7152, 0.0722));
        let mistTarget = mix(vec3f(paleL), col, 0.44) * 1.05 + vec3f(0.006, 0.012, 0.018);
        col = mix(col, mistTarget, waterPaleW * 0.38);
      }
    }
  }
  if ((SHADE_CUT & 128u) == 0u && FOGGY && studioDarkFs < 0.99) { col = mix(col, inFog(col, rd, select(1e7, first, first >= 0.0)), 1.0 - studioDarkFs); }
  ${probe ? `let ps = u32(probeSlot);
  let hdrOut = max(col, vec3f(0.0));
  let pRow = i32(ps);
  textureStore(probeWorldTex, vec2i(0, pRow), vec4f(probeAlbedoOut, probeRoughVal));
  textureStore(probeWorldTex, vec2i(1, pRow), vec4f(probeDiffuse, select(2.0, 1.0, hitValid)));
  textureStore(probeWorldTex, vec2i(2, pRow), vec4f(probeClearcoat, probeCoatFactor));
  textureStore(probeWorldTex, vec2i(3, pRow), vec4f(probeEnv, 1.0));
  textureStore(probeWorldTex, vec2i(4, pRow), probeTransOut);
  textureStore(probeWorldTex, vec2i(5, pRow), vec4f(hdrOut, probeVoidOut));
  textureStore(probeWorldTex, vec2i(6, pRow), vec4f(1.0, f32(hit.kind), 0.0, 0.0));
  return vec4f(0.0);` : `let depth = depthOf(visT, rd);
  let velT = select(visT, reflVirtT, useReflVel);
  let isSwayLeaf = USE_FOLIAGE_SHADE && !useReflVel && isFoliageMeta(packed, v1.z);
  let swayDelta = select(vec2f(0.0), unpackFoliageDeltaXZ(v1.z), isSwayLeaf);
  let vel = motionVectorSway(rd, velT, jitUV, swayDelta);
  if (isSwayLeaf) { reactive = max(reactive, clamp(length(swayDelta) * 1.25, 0.0, 0.22)); }
  let surfAux = vec4f(demodAlbedo, clamp(reactive, 0.0, 0.90));

  if ((g.flags & 4u) != 0u) {
    let h = f32(work) / 128.0;
    return Drawn(vec4f(h * 2.0, h * h * 2.0, pow(h, 4.0) * 2.0, 1.0), vel, surfAux, seenThrough, depth);
  }
  if ((g.flags & 8u) != 0u) {
    if ((SHADE_CUT & 28672u) != 0u) { work = tally; }
    return Drawn(vec4f(f32(work & 255u) / 255.0, f32(work >> 8u) / 255.0, 0.0, 1.0), vel, surfAux, seenThrough, depth);
  }
  if (hitValid && (g.flags & (4u | 8u | 16u)) == 0u) {
    col = hoverHighlight(col, v0, shadeExtra.hover);
  }
  return Drawn(vec4f(max(col, vec3f(0.0)), outAlpha), vel, surfAux, seenThrough, depth);`}
}
`
}
