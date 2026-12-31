// What every trace shares: the deps it is built from, visibility packing, trace params, trees and fine cells (#1603: split from march-trace.ts).
import { pagedLeafWgsl } from '../paged-bricks-wgsl.ts'
import { WALL_PACK_WGSL } from '../wall-surface.ts'
import type { WorldOptions } from '../world-types.ts'

/** Minimal world geometry/feature spec read by pure march WGSL builders (satisfied by `World`). */
export interface ShaderWorldSpec {
  readonly stride: number
  readonly levels: readonly { readonly grid: readonly [number, number, number] }[]
  readonly options: Pick<WorldOptions, 'grid' | 'fine' | 'bricks' | 'surveyedWalls' | 'fineSun' | 'roadMaterial'>
}

export interface TraceCodeDeps {
  GLOBALS: string
  HANDOVER: string
  EDITED: (boxes: string) => string
  GLASS: string
  LIT_LETTERS: number
  EDITS: number
  TRIES: number
  THROUGH: string
  PANES: number
}
/** Shared WGSL helpers for packing/unpacking cardinal face normals and visibility-buffer metadata. */
export const VIS_PACK_WGSL = /* wgsl */ `
fn packFace(n: vec3f) -> u32 {
  let a = abs(n);
  if (a.x + a.y + a.z < 0.5) { return 0u; }
  if (a.x >= a.y && a.x >= a.z) { return select(2u, 1u, n.x > 0.0); }
  if (a.y >= a.z) { return select(4u, 3u, n.y > 0.0); }
  return select(6u, 5u, n.z > 0.0);
}
fn unpackFace(idx: u32) -> vec3f {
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
// Shared by shading, the normal prepass and wet reflections. Panes retain
// exclusive use of the third floating-point channel when present. A smooth
// wall (bit 29, wall-surface.ts) uses it too and is never a road.
// Bit 26 tags L0 hard ground laid smooth by roadHit (distinct from bridge decks in surface.ts).
// A bridge's deck (march/span.ts) is laid smooth in far cells too: its blacktop, sidewalks and paint, looked down on.
const GROUND_BIT = 0x04000000u;
fn refinedRoad(packed: u32, metaValue: f32) -> bool {
  let stuff = packed & 15u;
  return metaValue > 0.0 && ((packed & 0x210f000fu) == 6u || (packed & 0x210fff1fu) == 0x0607u
    || (packed & (0x21000000u | GROUND_BIT)) == GROUND_BIT
    || ((packed & 0x21700000u) == 0x00300000u && (stuff == 6u || stuff == 7u || stuff == 9u)));
}
// The primary surface is continuous but secondary rays traverse full cells.
// Start above the containing block (including a partially filled cap). A
// constant vertical lift keeps the ray origin continuous across cell edges.
// Leave cuts, glass, non-roads and the actual puddle coordinates alone.
fn roadRayPoint(p: vec3f, packed: u32, metaValue: f32, unit: f32) -> vec3f {
  return p + vec3f(0.0, select(0.0, 1.25 * unit * f32(1u << ((packed >> 16u) & 15u)), refinedRoad(packed, metaValue)), 0.0);
}
// Both sun map samplers already lift the receiver by 0.6 texels along
// the normal. Budget that into the clearance over a refined road so a
// low curb still casts a shadow. Only L0 road hits carry a slope, but for
// a bridge's deck: over far cells, whose top is not told here, a whole one.
fn roadSunPoint(p: vec3f, packed: u32, metaValue: f32, n: vec3f, unit: f32) -> vec3f {
  let level = (packed >> 16u) & 15u;
  let lift = 1.025 * unit * f32(1u << level);
  return p + vec3f(0.0, select(0.0, lift - 0.6 * n.y, refinedRoad(packed, metaValue)), 0.0);
}
${WALL_PACK_WGSL}fn surfaceNormal(packed: u32, metaValue: f32) -> vec3f {
  if (refinedWall(packed, metaValue)) { return wallNormal(metaValue); }
  // A continuous curb face has its own azimuth. The top twelve bits
  // remain available for the depth of the contact band.
  if (metaValue <= -1024.0 && (packed & 0xff1fu) == 0x0607u) {
    let bits = u32(-metaValue - 1024.0);
    let x = f32(bits & 2047u) * (2.0 / 2047.0) - 1.0;
    return normalize(vec3f(x, 0.0, select(1.0, -1.0, (bits & 2048u) != 0u) * (1.0 - abs(x))));
  }
  if (refinedRoad(packed, metaValue)) {
    let code = u32(metaValue) - 1u;
    let grade = (vec2f(f32(code & 2047u), f32(code >> 11u)) - 1024.0) / 1800.0;
    return normalize(vec3f(-grade.x, 1.0, -grade.y));
  }
  return unpackFace((packed >> 20u) & 7u);
}
// A pane that is not looked through and has a coat on it (#2580): a mirror of its own colour. (With a pane in front the bit
// is of that pane's level.)
const COATED = 0x02000000u;
// How many pixels a cell of a pane spans, at the least, where what it mirrors is traced. A pane is looked at from down the
// street as much as from the pavement: with 2 for clear ones, a row of shops 40 m off stood there as sheets of white sky.
const PANE_ASK = 0.5;
fn visCoated(packed: u32) -> bool { return (packed & 0x03800000u) == 0x02800000u; }
// How far over its face, in cells, what a surface mirrors is looked for from. A pane on its wall's own bearing is a flight
// of steps in the cells, whole ones or quarters: from the face itself the ray ends on the next step, a strip of bare sky
// at each.
fn mirrorLift(packed: u32, clear: bool, n: vec3f) -> f32 {
  if (visCoated(packed)) { return 1.2; }
  if (!clear) { return 0.06; }
  if ((packed & 64u) != 0u) { return 0.5; }
  return select(0.06, 1.2, min(abs(n.x), abs(n.z)) > 0.002);
}
fn packVis0W(kind: u32, level: u32, faceIdx: u32, hitValid: bool, hasPane: bool, paneLevel: u32) -> u32 {
  return (kind & 0xffffu)
    | ((level & 15u) << 16u)
    | ((faceIdx & 7u) << 20u)
    | (u32(hitValid) << 23u)
    | (u32(hasPane) << 24u)
    | ((paneLevel & 15u) << 25u);
}
// Packs first-pane metadata into 24 exact integer bits stored safely in f32 (never NaN/Inf): the swatch, the high kind
// flags, the face, how thick it is (the root of eighths of a cell, up to 6), whether the ray went out of the room again by
// another clear pane, and how far its wall is turned from that face, in 32nds of a quarter turn, 0 where it is not (#2580). A wall at 45 degrees is met on two faces by turns, and must mirror one sky.
fn packPaneMeta(kind: u32, n: vec3f, thickCells: f32, outAgain: bool) -> f32 {
  let ci = (kind >> 8u) & 255u;
  let kf = (kind >> 4u) & 15u;
  let th = u32(clamp(round(sqrt(thickCells * 8.0)), 0.0, 7.0));
  let alongX = abs(n.x) > abs(n.z);
  let main = select(n, select(vec3f(0.0, 0.0, sign(n.z)), vec3f(sign(n.x), 0.0, 0.0), alongX), abs(n.y) < 0.5 && any(n != vec3f(0.0)));
  let off = select(0.0, atan2(main.z * n.x - main.x * n.z, dot(main.xz, n.xz)), abs(n.y) < 0.5 && any(n != vec3f(0.0)));
  let turn = u32(clamp(round(off * ${(32 / (Math.PI / 2)).toFixed(6)}) + 16.0, 0.0, 31.0));
  return f32(ci | (kf << 8u) | ((packFace(main) & 7u) << 12u) | (th << 15u) | (u32(outAgain) << 18u) | ((turn ^ 16u) << 19u));
}
fn paneThick(pMeta: u32) -> f32 { let r = f32((pMeta >> 15u) & 7u); return r * r * 0.125; }
fn paneOutAgain(pMeta: u32) -> bool { return (pMeta & 0x40000u) != 0u; }
// Which way a packed pane looks, 0 where it was met with no face.
fn paneNormal(pMeta: u32) -> vec3f {
  let main = unpackFace((pMeta >> 12u) & 7u);
  let off = (f32(((pMeta >> 19u) & 31u) ^ 16u) - 16.0) * ${((Math.PI / 2) / 32).toFixed(9)};
  if (off == 0.0 || abs(main.y) > 0.5) { return main; }
  let c = cos(off);
  let s = sin(off);
  return vec3f(main.x * c + main.z * s, 0.0, main.z * c - main.x * s);
}
`
/** Shared 8-bit voxel plane/face identifier (1..255, 0 = sky/unmarched/overlay) and single-exit coplanarity weight. */
/** What a pane mirrors where a trace has no answer: used by both passes that trace mirrors (#2580). */
export const STREET_IN_GLASS_WGSL = /* wgsl */ `
// How bright a street is in a pane, of the light that lies on open ground.
const STREET_IN_GLASS = 0.45;
fn streetInGlass() -> vec3f {
  return (g.lightFill.rgb * 0.55 + vec3f(0.14, 0.145, 0.155) * (g.lightFill.a * 0.35 + g.lightSun.a * 0.95)) * STREET_IN_GLASS;
}
// Along \`dir\` where a trace met nothing on its way out: the sky, and under the horizon the street. The haze at the sky's
// foot lay over every shop like milk.
fn overStreet(dir: vec3f, above: vec3f) -> vec3f { return mix(above, streetInGlass(), smoothstep(0.0, 0.02, -dir.y)); }
// Along \`dir\` where nothing was traced: a pane over a street has the houses across the way up to their roofs, 5 to 20
// degrees over the horizon, and only then the sky.
fn acrossStreet(dir: vec3f, above: vec3f) -> vec3f { return mix(streetInGlass(), above, smoothstep(0.09, 0.34, dir.y)); }
`
export const VIS_SURF_TAG_WGSL = /* wgsl */ `
// Compact 8-bit voxel plane hash (1..255, 0 = sky/unmarched/overlay) from (face, level, planeCoord).
fn visSurfTag(v0: vec4u, marched: bool) -> u32 {
  if (!marched || ((v0.w >> 23u) & 1u) == 0u) { return 0u; }
  let face = (v0.w >> 20u) & 7u;
  if (face == 0u) { return 0u; }
  // Every step of a wall drawn on its plane (wall-surface.ts) is one surface.
  if ((v0.w & 0x20000000u) != 0u) { return 201u + 13u * (v0.w >> 30u); }
  let level = (v0.w >> 16u) & 15u;
  let cell = bitcast<vec3i>(v0.xyz);
  let planeCoord = select(select(cell.z, cell.y, face == 3u || face == 4u), cell.x, face == 1u || face == 2u);
  var h = (u32(planeCoord) * 73856093u) ^ (face * 19349663u) ^ (level * 83492791u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  h = h ^ (h >> 15u);
  return (h % 255u) + 1u;
}

fn sameVoxelPlane(a: vec4u, b: vec4u) -> f32 {
  var w = 1.0;
  let aHit = ((a.w >> 23u) & 1u) != 0u;
  let bHit = ((b.w >> 23u) & 1u) != 0u;
  if (aHit && bHit) {
    if ((a.w & b.w & 0x20000000u) != 0u) { return select(0.0, 1.0, (a.w >> 30u) == (b.w >> 30u)); }
    let fA = (a.w >> 20u) & 7u;
    let fB = (b.w >> 20u) & 7u;
    let lA = (a.w >> 16u) & 15u;
    let lB = (b.w >> 16u) & 15u;
    if (fA == fB && lA == lB && fA != 0u) {
      let cA = bitcast<vec3i>(a.xyz);
      let cB = bitcast<vec3i>(b.xyz);
      let pA = select(select(cA.z, cA.y, fA == 3u || fA == 4u), cA.x, fA == 1u || fA == 2u);
      let pB = select(select(cB.z, cB.y, fA == 3u || fA == 4u), cB.x, fA == 1u || fA == 2u);
      if (abs(pA - pB) >= 2) { w = 0.02; }
    } else if (fA != 0u && fB != 0u) {
      w = 0.0;
    }
  }
  return w;
}
`
/**
 * Whether the primary march and the sun's lines step over an empty 2 x 2 x 2 of a node's children in one step
 * (#704): a node's mask says in one test that the eight children round the ray hold nothing, and the step is then
 * as wide as two. The same things are met (test/skips.mjs asks with and without). `?octskip=0` steps a child at a time.
 */
export const OCTANT_SKIP = new URLSearchParams(globalThis.location?.search ?? '').get('octskip') !== '0'
/**
 * How deep the band is, in a box's own cells, over which a look from the eye leaves the box at its sides for the next
 * coarser one by a 4 x 4 Bayer threshold (#1616). Off unless asked for (`?cascadeband=96`, a sector and a half): in SF
 * frames (Columbus Ave, 11:00) the band showed as a checker on a facade about 55 m off and took its windows to the
 * coarser box's flat wall, as the still pattern of #898 did, though the threshold moves with TAA's jitter. The hard
 * edge loses less: the next box is whole and the step is under three pixels (rendering, references/media-and-lod.md).
 */
export const CASCADE_BAND = (() => {
  const said = Number(new URLSearchParams(globalThis.location?.search ?? '').get('cascadeband') ?? NaN)
  return Number.isFinite(said) ? Math.max(0, Math.min(128, Math.round(said))) : 0
})()
/** Bytes of `TraceParams`, and where its `veil` lies. */
export const TRACE_PARAMS_BYTES = 80
export const TRACE_PARAMS_VEIL_AT = 64
export const TRACE_PARAMS_WGSL = /* wgsl */ `
struct TraceParams {
  // Active full-res pixel rect: x=ox, y=oy, z=ow, w=oh
  onlyRect: vec4u,
  // Active 1/4-res beam rect: x=bx0, y=by0, z=bx1, w=by1
  beamRect: vec4u,
  // x=beamW, y=beamH, z=useBeam (0 or 1), w=pad
  beamFull: vec4u,
  // xy: Halton(2, 3) sub-pixel jitter in render-res pixels ([-0.5, 0.5]), zw: pad
  jitter: vec4f,
  // The tree veil (tree-veil.ts): xy = its low corner in 1 m texels, z = its side, w = how far a look passes leaves (0 = no veil)
  veil: vec4i,
}
`
/** Shared 64-tree constants, bit helpers, and node lookup routines (used by trace, beam, sun, and shade). */
export const treeCommonWgsl = (world: ShaderWorldSpec) => {
  const levels = world.levels?.length ? world.levels : [{ grid: world.options.grid }]
  const g0 = levels[0].grid
  const uniform = levels.every((l) => l.grid[0] === g0[0] && l.grid[1] === g0[1] && l.grid[2] === g0[2])
  const slots0 = g0[0] * g0[1] * g0[2]
  const roofs0 = slots0 + (slots0 / 64) * 2
  const blockRoofs0 = roofs0 + g0[0] * g0[2]
  const levelInfo = levels.map((l) => {
    const g = l.grid
    const slots = g[0] * g[1] * g[2]
    const roofs = slots + (slots / 64) * 2
    const blockRoofs = roofs + g[0] * g[2]
    const stride = blockRoofs + (g[0] / 4) * (g[2] / 4)
    return { g, base: 0, slots, roofs, blockRoofs, stride }
  })
  for (let i = 1; i < levelInfo.length; i++) levelInfo[i].base = levelInfo[i - 1].base + levelInfo[i - 1].stride
  const totalTopWords = levelInfo[levelInfo.length - 1].base + levelInfo[levelInfo.length - 1].stride
  // Build branchless `select()` chains (zero `switch` control flow in hot `sectorOf` / `march` loops, #1654):
  // find the uniform tail starting at `tailFrom` so L >= tailFrom computes `base` linearly in 1 instruction.
  const last = levelInfo[levelInfo.length - 1]
  let tailFrom = levelInfo.length - 1
  while (
    tailFrom > 0
    && levelInfo[tailFrom - 1].g[0] === last.g[0]
    && levelInfo[tailFrom - 1].g[1] === last.g[1]
    && levelInfo[tailFrom - 1].g[2] === last.g[2]
  ) {
    tailFrom--
  }
  const selectChain = (expr: (info: (typeof levelInfo)[number]) => string) => {
    let acc = expr(last)
    for (let i = tailFrom - 1; i >= 0; i--) {
      const e = expr(levelInfo[i])
      if (e !== expr(last)) acc = `select(${acc}, ${e}, L == ${i}u)`
    }
    return acc
  }
  let baseExpr = `${levelInfo[tailFrom].base}u + (L - ${tailFrom}u) * ${last.stride}u`
  for (let i = tailFrom - 1; i >= 0; i--) {
    baseExpr = `select(${baseExpr}, ${levelInfo[i].base}u, L == ${i}u)`
  }
  const levelHelpers = uniform
    ? /* wgsl */ `
fn levelGrid(L: u32) -> vec3u { return GRID; }
fn levelBase(L: u32) -> u32 { return L * STRIDE; }
fn levelSlots(L: u32) -> u32 { return SLOTS; }
fn levelRoofs(L: u32) -> u32 { return ROOFS; }
fn levelBlockRoofs(L: u32) -> u32 { return BLOCK_ROOFS; }`
    : /* wgsl */ `
fn levelGrid(L: u32) -> vec3u { return ${selectChain((d) => `vec3u(${d.g[0]}u, ${d.g[1]}u, ${d.g[2]}u)`)}; }
fn levelBase(L: u32) -> u32 { return ${baseExpr}; }
fn levelSlots(L: u32) -> u32 { return ${selectChain((d) => `${d.slots}u`)}; }
fn levelRoofs(L: u32) -> u32 { return ${selectChain((d) => `${d.roofs}u`)}; }
fn levelBlockRoofs(L: u32) -> u32 { return ${selectChain((d) => `${d.blockRoofs}u`)}; }`
  return /* wgsl */ `
const GRID = vec3u(${g0[0]}u, ${g0[1]}u, ${g0[2]}u);
const ROAD_UNIT = ${1 << (world.options.fine ?? 0)}.0;
const SLOTS = ${slots0}u;
const STRIDE = ${world.stride}u;
const FADE_BASE = ${totalTopWords}u;
const ROOFS = ${roofs0}u;
const BLOCK_ROOFS = ${blockRoofs0}u;
const UNIFORM = 0x80000000u;
${levelHelpers}
fn wrapSec(k: vec3u, lvWrap: vec3u, g: vec3u) -> vec3u {
  let s = k + lvWrap;
  return select(s, s - g, s >= g);
}

struct Hit { t: f32, kind: u32, n: vec3f, level: u32, cell: vec3i, left: bool, out: f32 }
var<private> work: u32;
var<private> visPx: vec2f = vec2f(0.0);
// Where the box-exit band's Bayer threshold is read (#1616): the pixel moved by TAA's own jitter, so the threshold a
// pixel takes changes from frame to frame and TAA's history blends the two boxes; with no jitter it holds still.
var<private> cascadePx: vec2f = vec2f(0.0);
var<private> ditherOn: bool = false;
// The frame's TAA jitter, which turns the far handover's threshold (HANDOVER ditherReach, #1657); 0 outside the march.
var<private> handoverJit: vec2f = vec2f(0.0);

fn has(lo: u32, hi: u32, i: u32) -> bool {
  return ((select(lo, hi, i >= 32u) >> (i & 31u)) & 1u) != 0u;
}
${pagedLeafWgsl('pool')}
fn before(lo: u32, hi: u32, i: u32) -> u32 {
  if (i >= 32u) { return countOneBits(lo) + countOneBits(hi & ((1u << (i - 32u)) - 1u)); }
  return countOneBits(lo & ((1u << i) - 1u));
}
struct Met { near: vec3f, leave: f32 }
fn meet(lo: vec3f, hi: vec3f, q0: vec3f, k: vec3f) -> Met {
  let a = (lo - q0) * k;
  let b = (hi - q0) * k;
  let far = max(a, b);
  return Met(min(a, b), min(far.x, min(far.y, far.z)));
}
// The whole of box L, its unmade slots too (#1616): the march and its beam walk this, meet an unmade sector by its word
// (UNREADY, world.ts) and go on in the next coarser box from there. Every other reader keeps to \`whole\` (boxMin,
// boxSize), where every slot is made. With no reach told (a box not placed yet) it is \`whole\` itself.
const UNREADY = 0x80000000u;
// A 4 x 4 Bayer threshold for the pixel, in (0, 1): the bits of x ^ y and y interleaved, reversed.
fn cascadeDither(px: vec2f) -> f32 {
  let p = vec2u(floor(px)) & vec2u(3u);
  let a = p.x ^ p.y;
  return (f32(((a & 1u) << 3u) | ((p.y & 1u) << 2u) | (a & 2u) | ((p.y & 2u) >> 1u)) + 0.5) * (1.0 / 16.0);
}
struct Reach { boxMin: vec3f, boxSize: vec3f, wrap: vec3u, cells: vec3i }
// With the reach not told the offset is 0 and the size is whole's (selects, so each inlined copy has no branch).
fn reachOf(L: u32) -> Reach {
  let lv = g.level[L];
  let lg = levelGrid(L);
  let told = (lv.reach & 0x80000000u) != 0u;
  let off = (vec3u(lv.reach) >> vec3u(0u, 8u, 16u)) & vec3u(select(0u, 255u, told));
  let back = vec3i(off) * 64;
  let dw = lv.wrap + lg - off;
  return Reach(lv.boxMin - vec3f(back) / lv.scale, select(lv.boxSize, vec3f(lg) * 64.0, told), select(dw, dw - lg, dw >= lg), lv.cells - back);
}
// \`c\` is counted from \`whole\`'s corner. A hit the march found past \`whole\` (#1616) is asked about in the whole box,
// or its neighbours read as air and every cell of a road there is bevelled into cobbles: the slot is the same either way
// (the box's wrap is \`whole\`'s less the same offset), only the bounds differ. An unmade sector's word (UNREADY) is a
// uniform sector of kind 0, which every caller takes for air.
fn sectorOf(c: vec3i, L: u32) -> u32 {
  let lv = g.level[L];
  let lg = levelGrid(L);
  let told = (lv.reach & 0x80000000u) != 0u;
  let off = (vec3u(lv.reach) >> vec3u(0u, 8u, 16u)) & vec3u(select(0u, 255u, told));
  let back = vec3i(off) * 64;
  let size = select(vec3i(lv.boxSize), vec3i(lg) * 64, told);
  if (any(c < -back) || any(c >= size - back)) { return 0u; }
  let dw = lv.wrap + lg - off;
  let rWrap = select(dw, dw - lg, dw >= lg);
  let w = wrapSec(vec3u((c + back) >> vec3u(6u)), rWrap, lg);
  let base = levelBase(L);
  let sup = w >> vec3u(2u);
  let at = base + levelSlots(L) + 2u * (sup.x + (lg.x >> 2u) * (sup.z + (lg.z >> 2u) * sup.y));
  if (!has(top[at], top[at + 1u], (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) { return 0u; }
  return top[base + w.x + lg.x * (w.z + lg.z * w.y)];
}
fn midOf(entry: u32, rootLo: u32, rootHi: u32, rootChild: u32, c: vec3i) -> u32 {
  let cm = vec3u(c >> vec3u(4u)) & vec3u(3u);
  let bit = cm.x + 4u * cm.z + 16u * cm.y;
  if (!has(rootLo, rootHi, bit)) { return 0u; }
  let mid = entry + (rootChild & 0xfffffu) + 4u * before(rootLo, rootHi, bit);
  let info = pool[mid + 3u];
  if ((info & UNIFORM) != 0u) { return select(0u, 1u, (info & 0xffffu) != 0u); }
  return mid;
}
fn solidInMid(entry: u32, mid: u32, c: vec3i) -> bool {
  if (mid < 2u) { return mid == 1u; }
  let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
  let bit = cl.x + 4u * cl.z + 16u * cl.y;
  let midLo = pool[mid]; let midHi = pool[mid + 1u];
  if (!has(midLo, midHi, bit)) { return false; }
  let leaf = leafNode(entry + (pool[mid + 2u] & 0xfffffu), before(midLo, midHi, bit));
  if ((pool[leaf + 3u] & UNIFORM) != 0u) { return (pool[leaf + 3u] & 0xffffu) != 0u; }
  let cc = vec3u(c) & vec3u(3u);
  return has(pool[leaf], pool[leaf + 1u], cc.x + 4u * cc.z + 16u * cc.y);
}
fn solidIn(entry: u32, rootLo: u32, rootHi: u32, rootChild: u32, c: vec3i) -> bool {
  if ((entry & UNIFORM) != 0u) { return (entry & 0xffffu) != 0u; }
  return solidInMid(entry, midOf(entry, rootLo, rootHi, rootChild, c), c);
}
fn solidAt(c: vec3i, L: u32) -> bool {
  let entry = sectorOf(c, L);
  if (entry == 0u) { return false; }
  if ((entry & UNIFORM) != 0u) { return (entry & 0xffffu) != 0u; }
  return solidIn(entry, pool[entry], pool[entry + 1u], pool[entry + 2u], c);
}
fn kindAt(c: vec3i, L: u32) -> u32 {
  let entry = sectorOf(c, L);
  if (entry == 0u) { return 0u; }
  if ((entry & UNIFORM) != 0u) { return entry & 0xffffu; }
  let mid = midOf(entry, pool[entry], pool[entry + 1u], pool[entry + 2u], c);
  if (mid < 2u) { return mid; }
  let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
  let midLo = pool[mid]; let midHi = pool[mid + 1u];
  let bit = cl.x + 4u * cl.z + 16u * cl.y;
  if (!has(midLo, midHi, bit)) { return 0u; }
  let leaf = leafNode(entry + (pool[mid + 2u] & 0xfffffu), before(midLo, midHi, bit));
  if ((pool[leaf + 3u] & UNIFORM) != 0u) { return pool[leaf + 3u] & 0xffffu; }
  let leafLo = pool[leaf]; let leafHi = pool[leaf + 1u];
  let cc = vec3u(c) & vec3u(3u);
  let cell = cc.x + 4u * cc.z + 16u * cc.y;
  if (!has(leafLo, leafHi, cell)) { return 0u; }
  return pagedKind(leaf, cell);
}
${EXACT_CELL_WGSL}
`
}
// The deferred pass and exact Kind probes walk the same directory. Paged
// mid/leaf uniform shortcuts still have real records with a surface word.
const EXACT_CELL_WGSL = /* wgsl */ `
fn pagedSurfaceHitAt(c: vec3i, L: u32) -> vec2u {
  let entry = sectorOf(c, L);
  if (entry == 0u) { return vec2u(0u, 0u); }
  if ((entry & UNIFORM) != 0u) { return vec2u(pagedUniform(entry & 0xffffu), 0u); }
  let rootLo = pool[entry]; let rootHi = pool[entry + 1u];
  let cm = vec3u(c >> vec3u(4u)) & vec3u(3u);
  let rbit = cm.x + 4u * cm.z + 16u * cm.y;
  if (!has(rootLo, rootHi, rbit)) { return vec2u(0u, 0u); }
  let mid = entry + (pool[entry + 2u] & 0xfffffu) + 4u * before(rootLo, rootHi, rbit);
  let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
  let midLo = pool[mid]; let midHi = pool[mid + 1u];
  let mbit = cl.x + 4u * cl.z + 16u * cl.y;
  if (!has(midLo, midHi, mbit)) { return vec2u(0u, 0u); }
  let leaf = leafNode(entry + (pool[mid + 2u] & 0xfffffu), before(midLo, midHi, mbit));
  let leafLo = pool[leaf]; let leafHi = pool[leaf + 1u];
  let cc = vec3u(c) & vec3u(3u);
  let cell = cc.x + 4u * cc.z + 16u * cc.y;
  if (!has(leafLo, leafHi, cell)) { return vec2u(0u, 0u); }
  return vec2u(pagedAttr(leaf, cell), leaf);
}
fn pagedSurfaceAt(c: vec3i, L: u32) -> u32 {
  return pagedSurfaceHitAt(c, L).x;
}
fn kindExactAt(c: vec3i, L: u32) -> u32 {
  let entry = sectorOf(c, L);
  if (entry == 0u) { return 0u; }
  if ((entry & UNIFORM) != 0u) { return entry & 0xffffu; }
  let rootLo = pool[entry]; let rootHi = pool[entry + 1u];
  let cm = vec3u(c >> vec3u(4u)) & vec3u(3u);
  let rbit = cm.x + 4u * cm.z + 16u * cm.y;
  if (!has(rootLo, rootHi, rbit)) { return 0u; }
  let mid = entry + (pool[entry + 2u] & 0xfffffu) + 4u * before(rootLo, rootHi, rbit);
  let mInfo = pool[mid + 3u];
  if ((mInfo & UNIFORM) != 0u) { return mInfo & 0xffffu; }
  let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
  let midLo = pool[mid]; let midHi = pool[mid + 1u];
  let mbit = cl.x + 4u * cl.z + 16u * cl.y;
  if (!has(midLo, midHi, mbit)) { return 0u; }
  let leaf = leafNode(entry + (pool[mid + 2u] & 0xfffffu), before(midLo, midHi, mbit));
  let lInfo = pool[leaf + 3u];
  if ((lInfo & UNIFORM) != 0u) { return lInfo & 0xffffu; }
  let leafLo = pool[leaf]; let leafHi = pool[leaf + 1u];
  let cc = vec3u(c) & vec3u(3u);
  let cell = cc.x + 4u * cc.z + 16u * cc.y;
  if (!has(leafLo, leafHi, cell)) { return 0u; }
  return pagedKind(leaf, cell);
}
`

/** What a ray that met a cell of finer cells finds inside it: one of them, or where it leaves. */
const FINE_CELL_WGSL = /* wgsl */ `
override FINE_TRIES: u32 = 16u;
struct Fine { t: f32, kind: u32, n: vec3f, leave: f32, out: f32, side: vec3f }
fn finer(ro: vec3f, rd: vec3f, hit: Hit) -> Fine {
  let lv = g.level[hit.level];
  let c = hit.cell - lv.cells;
  let q0 = (ro - lv.boxMin) * lv.scale;
  let k = (1.0 / rd) / lv.scale;
  let ahead = max(sign(rd), vec3f(0.0));
  let toward = vec3i(sign(rd));
  let out = ((vec3f(c) + ahead) - q0) * k;
  let exitT = min(out.x, min(out.y, out.z));
  let stepX = out.x <= out.y && out.x <= out.z;
  let stepY = !stepX && out.y <= out.z;
  let cNext = c + select(select(vec3i(0, 0, toward.z), vec3i(0, toward.y, 0), stepY), vec3i(toward.x, 0, 0), stepX);
  let outNext = ((vec3f(cNext) + ahead) - q0) * k;
  let tLeaveNext = min(outNext.x, min(outNext.y, outNext.z));
  var r: Fine;
  r.kind = 0u;
  r.leave = min(exitT + 0.002 / lv.scale, 0.5 * (exitT + max(tLeaveNext, exitT)));
  r.side = select(select(vec3f(0.0, 0.0, -f32(toward.z)), vec3f(0.0, -f32(toward.y), 0.0), stepY), vec3f(-f32(toward.x), 0.0, 0.0), stepX);
  let entry = sectorOf(c, hit.level);
  let word = fineWord(entry, c);
  if (word == 0u) { return r; }
  let block = leafFineBlock(word);
  let side = select(4, 8, (word >> 31u) != 0u);
  let fs = f32(side);
  let words = u32(side * side * side) >> 5u;
  var sub = clamp(vec3i(floor((q0 + rd * (hit.t * lv.scale) - vec3f(c)) * fs)), vec3i(0), vec3i(side - 1));
  if (abs(hit.n.x) > 0.5) { sub.x = select(0, side - 1, hit.n.x > 0.0); }
  else if (abs(hit.n.y) > 0.5) { sub.y = select(0, side - 1, hit.n.y > 0.0); }
  else if (abs(hit.n.z) > 0.5) { sub.z = select(0, side - 1, hit.n.z > 0.0); }
  var next = ((vec3f(c) + (vec3f(sub) + ahead) / fs) - q0) * k;
  let each = abs(k) / fs;
  r.t = hit.t;
  r.n = hit.n;
  for (var j = 0; j < 24; j++) {
    let bit = u32(sub.x + side * (sub.z + side * sub.y));
    if (((pool[block + (bit >> 5u)] >> (bit & 31u)) & 1u) != 0u) {
      r.out = min(next.x, min(next.y, next.z));
      let one = pool[block + words];
      if ((one & UNIFORM) != 0u) { r.kind = (one & 0xffffu) | 64u; return r; }
      var i = countOneBits(pool[block + (bit >> 5u)] & ((1u << (bit & 31u)) - 1u));
      for (var w = 0u; w < (bit >> 5u); w++) { i += countOneBits(pool[block + w]); }
      r.kind = ((pool[block + words + 1u + (i >> 1u)] >> (16u * (i & 1u))) & 0xffffu) | 64u;
      return r;
    }
    if (next.x <= next.y && next.x <= next.z) {
      r.t = next.x; next.x += each.x; sub.x += toward.x; r.n = vec3f(-f32(toward.x), 0.0, 0.0);
    } else if (next.y <= next.z) {
      r.t = next.y; next.y += each.y; sub.y += toward.y; r.n = vec3f(0.0, -f32(toward.y), 0.0);
    } else {
      r.t = next.z; next.z += each.z; sub.z += toward.z; r.n = vec3f(0.0, 0.0, -f32(toward.z));
    }
    if (any(sub < vec3i(0)) || any(sub >= vec3i(side))) { break; }
    work++;
  }
  return r;
}
`
/**
 * `finer` for a look from the eye, which knows the brick it met the cell in (`leaf`): on through that brick, cell by cell,
 * until it meets something or leaves it. A moulding is a row of cells that hold finer ones, mostly air: walked one by one,
 * each with the whole tree read twice again (once to find its finer cells, once for the walk to go on), they were the
 * dearest part of a street of houses.
 */
export const FINER_ON_WGSL = /* wgsl */ `
// The cell it met something in, from the level's own corner.
var<private> finerCell: vec3i;
fn finerOn(ro: vec3f, rd: vec3f, hit: Hit, leaf: u32, leaves: vec2u) -> Fine {
  let lv = g.level[hit.level];
  var c = hit.cell - lv.cells;
  let home = c >> vec3u(2u);
  let q0 = (ro - lv.boxMin) * lv.scale;
  let k = (1.0 / rd) / lv.scale;
  let ahead = max(sign(rd), vec3f(0.0));
  let toward = vec3i(sign(rd));
  var out = ((vec3f(c) + ahead) - q0) * k;
  let leafLo = pool[leaf];
  let leafHi = pool[leaf + 1u];
  var r: Fine;
  r.kind = 0u;
  r.t = hit.t;
  r.n = hit.n;
  for (var cells = 0u; cells < 10u; cells++) {
    let cc = vec3u(c) & vec3u(3u);
    let at = cc.x + 4u * cc.z + 16u * cc.y;
    if (has(leafLo, leafHi, at)) {
      let word = leafFineWord(leaf, at);
      if (word == 0u) {
        // A whole cell: what it met, but for leaves a mesh may stand for, which the walk asks about.
        let whole = pagedKind(leaf, at);
        if ((whole & 64u) == 0u) {
          if ((whole & leaves.x) == leaves.y) { r.leave = r.t; r.side = r.n; return r; }
          r.kind = whole;
          break;
        }
      } else {
        let block = leafFineBlock(word);
        let side = select(4, 8, (word >> 31u) != 0u);
        let fs = f32(side);
        let words = u32(side * side * side) >> 5u;
        var sub = clamp(vec3i(floor((q0 + rd * (r.t * lv.scale) - vec3f(c)) * fs)), vec3i(0), vec3i(side - 1));
        if (abs(r.n.x) > 0.5) { sub.x = select(0, side - 1, r.n.x > 0.0); }
        else if (abs(r.n.y) > 0.5) { sub.y = select(0, side - 1, r.n.y > 0.0); }
        else if (abs(r.n.z) > 0.5) { sub.z = select(0, side - 1, r.n.z > 0.0); }
        var next = ((vec3f(c) + (vec3f(sub) + ahead) / fs) - q0) * k;
        let each = abs(k) / fs;
        for (var j = 0; j < 24; j++) {
          let bit = u32(sub.x + side * (sub.z + side * sub.y));
          let row = pool[block + (bit >> 5u)];
          if (((row >> (bit & 31u)) & 1u) != 0u) {
            r.out = min(next.x, min(next.y, next.z));
            let one = pool[block + words];
            if ((one & UNIFORM) != 0u) {
              r.kind = (one & 0xffffu) | 64u;
            } else {
              var i = countOneBits(row & ((1u << (bit & 31u)) - 1u));
              for (var w = 0u; w < (bit >> 5u); w++) { i += countOneBits(pool[block + w]); }
              r.kind = ((pool[block + words + 1u + (i >> 1u)] >> (16u * (i & 1u))) & 0xffffu) | 64u;
            }
            break;
          }
          if (next.x <= next.y && next.x <= next.z) {
            r.t = next.x; next.x += each.x; sub.x += toward.x; r.n = vec3f(-f32(toward.x), 0.0, 0.0);
          } else if (next.y <= next.z) {
            r.t = next.y; next.y += each.y; sub.y += toward.y; r.n = vec3f(0.0, -f32(toward.y), 0.0);
          } else {
            r.t = next.z; next.z += each.z; sub.z += toward.z; r.n = vec3f(0.0, 0.0, -f32(toward.z));
          }
          if (any(sub < vec3i(0)) || any(sub >= vec3i(side))) { break; }
          work++;
        }
        if (r.kind != 0u) { break; }
      }
    }
    if (out.x <= out.y && out.x <= out.z) {
      r.t = out.x; out.x += abs(k.x); c.x += toward.x; r.n = vec3f(-f32(toward.x), 0.0, 0.0);
    } else if (out.y <= out.z) {
      r.t = out.y; out.y += abs(k.y); c.y += toward.y; r.n = vec3f(0.0, -f32(toward.y), 0.0);
    } else {
      r.t = out.z; out.z += abs(k.z); c.z += toward.z; r.n = vec3f(0.0, 0.0, -f32(toward.z));
    }
    if (any((c >> vec3u(2u)) != home)) { break; }
    work++;
  }
  finerCell = c;
  r.leave = min(r.t + 0.002 / lv.scale, 0.5 * (r.t + max(min(out.x, min(out.y, out.z)), r.t)));
  r.side = r.n;
  return r;
}
`
/** The fine-cell `refine` walk; `marchCall` is the march it steps on with past an empty fine cell. */
const refineWgsl = (marchCall: string) => /* wgsl */ `${FINE_CELL_WGSL}fn refine(ro: vec3f, rd: vec3f, met: Hit, most: u32, wide: f32, spread: f32, rough: bool, eyed: bool) -> Hit {
  var hit = met;
  for (var tries = 0u; tries < FINE_TRIES; tries++) {
    if ((wide + spread * hit.t) * g.level[hit.level].scale >= 1.0) { break; }
    let f = finer(ro, rd, hit);
    if (f.kind != 0u) { hit.t = f.t; hit.kind = f.kind; hit.n = f.n; hit.out = f.out; break; }
    let leave = f.leave;
    hit = ${marchCall};
    if (hit.t >= 0.0 && hit.t <= leave + 0.5 / g.level[hit.level].scale && dot(hit.n, hit.n) < 0.5) { hit.n = f.side; }
    if ((hit.kind & 64u) == 0u) { break; }
  }
  return hit;
}
`
/** Fine-cell (4x4x4 / 8x8x8 sub-cell) traversal WGSL shared between primary trace, sun maps, and shadow/reflection trace. */
export const fineCellWgsl = (tries: number) => ({
  FINER: /* wgsl */ `
fn fineWord(entry: u32, c: vec3i) -> u32 {
  if (entry == 0u || (entry & UNIFORM) != 0u) { return 0u; }
  let mid = midOf(entry, pool[entry], pool[entry + 1u], pool[entry + 2u], c);
  if (mid < 2u) { return 0u; }
  let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
  let midLo = pool[mid]; let midHi = pool[mid + 1u];
  let bit = cl.x + 4u * cl.z + 16u * cl.y;
  if (!has(midLo, midHi, bit)) { return 0u; }
  let leaf = leafNode(entry + (pool[mid + 2u] & 0xfffffu), before(midLo, midHi, bit));
  if ((pool[leaf + 3u] & UNIFORM) != 0u) { return 0u; }
  let leafLo = pool[leaf]; let leafHi = pool[leaf + 1u];
  let cc = vec3u(c) & vec3u(3u);
  let cell = cc.x + 4u * cc.z + 16u * cc.y;
  if (!has(leafLo, leafHi, cell)) { return 0u; }
  return leafFineWord(leaf, cell);
}
`,
  FINE: FINE_CELL_WGSL,
  REFINE: refineWgsl('march(ro, rd, leave, hit.level, most, wide, spread, rough, false, eyed)'),
  /**
   * `REFINE` stepping on with another trace's own march, called as `marcher(ro, rd, leave, hit.level, most, wide,
   * spread, rough, eyed)` (the shade and reflection traces' marches, which take no `false`).
   */
  refineVia: (marcher: string) => refineWgsl(`${marcher}(ro, rd, leave, hit.level, most, wide, spread, rough, eyed)`),
})
