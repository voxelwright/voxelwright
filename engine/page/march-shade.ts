// Pass 2 — Deferred Shading, Reflections, Sky, Depth, World Normals & Analytic Motion Vectors (#165).
//
// Reads the compact visibility buffer (vis0 rgba32uint + vis1 rgba32float) produced by Pass 1 (march-trace.ts),
// evaluates material paint, slope/diagonal normals, openness, sun shadows, GGX Metallic/Roughness PBR,
// night windows/landmarks/local lights (with optional LOCAL_OCCLUDE), reflections (MIRRORS), sky/clouds/fog,
// and writes linear HDR color, frag_depth, rg16float analytic motion vectors (prevUV - curUV),
// rgba16float world normals, and optional rgba16float glass panes MRT.
//
// Enables WGSL shader-f16 when gpu.canF16 is supported to cut VGPR footprint on Apple Silicon Metal.
import type { ShaderWorldSpec } from './march-trace/common.ts'
import { MARKS } from './marks.ts'
import { asphaltLookWgsl, ASPHALT_WET_WGSL } from './asphalt-look.ts'
import { BROADWAY_WGSL } from './broadway-wgsl.ts'
import { CLUSTER_LIGHTS_WGSL, LOCAL_LIGHTS_STRUCT, clusterLightsBindings } from './lights.ts'
import { TUBE_LIGHTS_EVAL_WGSL, TUBE_LIGHTS_STRUCT } from './tube-lights.ts'
import { WORKBENCH_KNOBS_STRUCT } from './workbench-knobs.ts'
import { CLUSTER_GOBO_WGSL, DYNAMIC_SHADOW_WGSL, FOLIAGE_SHADE_WGSL, GROUND_TRAIL_WGSL, HOVER_HIGHLIGHT_WGSL, SHADER_PROBE_FIND_WGSL, SHADER_PROBE_STRUCTS_WGSL, SKY_LUT_WGSL, SHADE_EXTRA_WGSL, SURFACE_AIR_WGSL, SURFACE_SKY_SH_WGSL, BAY_WATER_NORMAL_WGSL, WIRE_SHADOW_WGSL, clusterGoboBindings, dynamicShadowBindings, groundTrailBindings, skyLutBindings, wireShadowBindings } from './march-shade-wgsl.ts'
import { BRICK_SURFACE_SHADE_WGSL, brickSurfaceBindings } from './brick-surface-wgsl.ts'
import { DEFERRED_SURFACE_MATERIAL } from './deferred-surface-material.ts'
import { SURFACE_CLASS_WGSL } from './material/surface-class.ts'
import { WALL_RAIN_WGSL } from './material/wall-rain.ts'
import { directionalMipLookupWgsl } from './paged-cascade-mips-wgsl.ts'
import { FOLIAGE_META_PACK_WGSL } from './wind-field-wgsl.ts'
import { fineCellWgsl, treeCommonWgsl, STREET_IN_GLASS_WGSL, VIS_PACK_WGSL, VIS_SURF_TAG_WGSL } from './march-trace.ts'
import { volumetricCloudsBindings, volumetricCloudsWgsl } from './volumetric-clouds.ts'
import { shadeTraceWgsl } from './march-shade/trace.ts'
import { shadeTrackCWgsl } from './march-shade/track-c.ts'
import { shadeSunSkyWgsl } from './march-shade/sun-sky.ts'
import { shadeLightsWgsl } from './march-shade/lights.ts'
import { litPrimaryWgsl } from './march-shade/lit-primary.ts'
import { surfaceWgsl } from './march-shade/surface.ts'
import { shadeFinishWgsl } from './march-shade/finish.ts'
import { SHADE_CLASS_GATES_WGSL, SHADE_CLASS_WGSL } from './march-shade/shade-class.ts'
import { NEAR_PROBES, LAZY_MIRROR_SKY, SUN_VOGEL_8_WGSL, KRING_WGSL, RING_WGSL, BESIDE4_WGSL, AROUND13_WGSL } from './march-shade/common.ts'
export { HILL_FOLDS, NEAR_PROBES, LAZY_MIRROR_SKY, DISPLAY_CUT_WGSL } from './march-shade/common.ts'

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
export function shadeCode(world: ShaderWorldSpec, deps: ShadeCodeDeps, useF16: boolean, probe = false, canGroundTrails = true): string {
  const fine = fineCellWgsl(deps.TRIES)
  const marchedShade = `var hit = shadeMarch(ro, rd, t0, level0, most, wide, spread, rough, eyed);${
    world.options.bricks ? `\n  if ((hit.kind & 64u) != 0u) { hit = refine(ro, rd, hit, most, wide, spread, rough, eyed); }` : ''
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
${world.options.surveyedWalls ? asphaltLookWgsl(true) : ''}
${world.options.surveyedWalls ? world.options.roadMaterial ?? '' : ''}
${world.options.surveyedWalls ? BROADWAY_WGSL : ''}
${LOCAL_LIGHTS_STRUCT}
@group(0) @binding(7) var<uniform> localLights: LocalLights;
${TUBE_LIGHTS_STRUCT}
@group(0) @binding(8) var<uniform> tubeLights: TubeLights;
${WORKBENCH_KNOBS_STRUCT}
@group(0) @binding(9) var<uniform> wbKnobs: WorkbenchKnobs;
@group(0) @binding(11) var<storage, read> shadeTileLists: array<u32>;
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
${CLUSTER_GOBO_WGSL}
${clusterGoboBindings(2, 4)}
${DYNAMIC_SHADOW_WGSL}
${dynamicShadowBindings(3, 0)}
${SKY_LUT_WGSL}
${SURFACE_AIR_WGSL}
${SURFACE_SKY_SH_WGSL}
${skyLutBindings(3, 3, true)}
${BAY_WATER_NORMAL_WGSL}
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
override INLINE_REFL: bool = true;
override SUN_SHADOW_TRACE: bool = true;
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
// Debug only (#704, scripts/frame-ledger.ts \`march\`): parts of shading left out for costing them, as bits. The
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
// Debug only (#2646, test/shade-class-census.mjs): every pixel the flat colour of its shading class, and nothing shaded.
// Swapped through \`march.reshade\` like SHADE_CUT.
const CLASS_VIEW: bool = false;
// The class of pixel this pipeline draws (#2646, shade-class.ts): 0 is the monolith, which draws them all. Any other
// drops the pixels of the other classes and compiles out the code they need (the HAS_ gates).
override CLASS: u32 = 0u;
// Debug only (scripts/frame-ledger.ts): the one class of pixel drawn, whichever code draws it. With CLASS 0 that is the
// monolith's code and with CLASS the same number the class's own, on the same pixels.
const SHADE_ONLY: u32 = 0u;
// A class also keeps the parts its own pixels reach only here and there (shade-class.ts \`reached\`).
override CLASS_EXACT: bool = false;
// Per-pixel class discard gate: true for full-screen CLASS != 0 draws (S6); false for disjoint tiled pure buckets (S7a/S7b).
override CLASS_CHECK_DISCARD: bool = true;
// Disjoint tiled bucket index for vsTile (0..5) and compile-time surveyed-wall tag for bucket 5 (#2855).
override TILE_BUCKET: u32 = 0u;
override TILE_SURVEYED: bool = false;
override FAST_SHADE: bool = false;

const INDOORS = 0.45;
// How far behind a pane the sky still lights a thing (from, to, in cells), and how much of it.
const AT_GLASS = vec3f(4.0, 12.0, 0.9);
// How far behind a pane (cells) other glass is a window across the room and no longer the same window cut coarser.
const WINDOW_ACROSS = 20.0;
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
${directionalMipLookupWgsl('pool')}\n${DEFERRED_SURFACE_MATERIAL}
${SURFACE_CLASS_WGSL}
${WALL_RAIN_WGSL}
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
// Lets the walk go. Its ten scalars stay in registers as long as any later probe might still use them, across whatever
// runs in between: the marks, the sun's filter and the lighting spilled for it (#2855). The next probe walks once more.
fn nearForget() {
  nearHeld = false; nearLevel = 0u; nearBlock = vec3i(0); nearEntry = 0u;
  nearMid = 0u; nearMidLo = 0u; nearMidHi = 0u; nearMidChild = 0u;
}
fn solidNear(c: vec3i, L: u32) -> bool {
  if (!NEAR_PROBES) { if ((SHADE_CUT & 4096u) != 0u) { tally += 1u; } return solidAt(c, L); }
  nearSeek(c, L);
  if (nearMid < 2u) { return nearMid == 1u; }
  let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
  let bit = cl.x + 4u * cl.z + 16u * cl.y;
  if (!has(nearMidLo, nearMidHi, bit)) { return false; }
  let leaf = leafNode(nearMidChild, before(nearMidLo, nearMidHi, bit));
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
  let leaf = leafNode(nearMidChild, before(nearMidLo, nearMidHi, bit));
  let lInfo = pool[leaf + 3u];
  if ((lInfo & UNIFORM) != 0u) { return lInfo & 0xffffu; }
  let leafLo = pool[leaf]; let leafHi = pool[leaf + 1u];
  let cc = vec3u(c) & vec3u(3u);
  let cell = cc.x + 4u * cc.z + 16u * cc.y;
  if (!has(leafLo, leafHi, cell)) { return 0u; }
  return pagedKind(leaf, cell);
}
${SUN_VOGEL_8_WGSL}
${KRING_WGSL}
${RING_WGSL}
${BESIDE4_WGSL}
${AROUND13_WGSL}
${VIS_PACK_WGSL}
${STREET_IN_GLASS_WGSL}
${VIS_SURF_TAG_WGSL}
${SHADE_CLASS_WGSL}
${SHADE_CLASS_GATES_WGSL}
${HOVER_HIGHLIGHT_WGSL}

// Lean octree ray-march used ONLY by shadow fallback (sunMap miss / K mode) and MIRRORS reflection rays.
// Strips FAR_MODEL, through, plain checks, and 20-VGPR Level copy so Pass 2 stays low-register on Apple Silicon (#1597).
`
    + shadeTraceWgsl(world, deps, fine, marchedShade)
    + shadeTrackCWgsl()
    + shadeSunSkyWgsl(world, deps, useF16)
    + shadeLightsWgsl(world, deps, useF16)
    + litPrimaryWgsl(world, useF16, probe)
    + surfaceWgsl(world, canGroundTrails)
    + shadeFinishWgsl(world, probe)
}
