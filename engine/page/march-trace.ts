// Pass 0 (1/4-res conservative beam pre-pass), Pass 1 (compute primary geometry + glass visibility pass),
// and sun-map tile pass for Voxelwright's deferred visibility-buffer marcher (#165).
//
// Splitting pure octree traversal out of lighting/shading cuts register pressure dramatically on Apple Silicon
// Metal, eliminates 2x2 fragment helper-quad waste on silhouette edges, skips empty sky/air at 1/16th pixel cost,
// and keeps Metal shader compilation well under 1 s across every mode permutation.
import type { World } from './world.ts'
import { LOCAL_LIGHTS_STRUCT } from './lights.ts'
import { WET_LAMP_WGSL } from './lamp-reflections.ts'
import { DISPLAY_PANE } from './storefront-layout.ts'
import { UPPER_WINDOW_CI_MIN } from './upper-window.ts'
import { STYLE_C, nightGlowAtWgsl, styleCWallWgsl, warmWindowWgsl } from './style.ts'
import { CUBE_FACE_DIR_WGSL, ENV_PROBE_SIZE } from './env-probe.ts'
import { ROAD_WATER } from './road-runoff.ts'
import { ROAD_SURFACE } from './road-surface.ts'
import { UPPER_WINDOW_WALL_PLANE_WGSL, WALL_PACK_WGSL, WALL_SURFACE } from './wall-surface.ts'
import { ASPHALT_WET_WGSL } from './asphalt-look.ts'
import { SKY_LUT_WGSL, STYLE_C_WATER_NORMAL_WGSL, STYLE_C_WATER_REFL, skyLutBindings, wgslF32 } from './march-shade-wgsl.ts'
import {
  FOLIAGE_META_PACK_WGSL,
  FOLIAGE_WARP_MAX_XZ,
  FOLIAGE_WARP_MAX_Y,
  WIND_SAMPLE_WGSL,
  windFieldBindings,
} from './wind-field-wgsl.ts'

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
  INLOOP: boolean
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
fn refinedRoad(packed: u32, metaValue: f32) -> bool {
  return metaValue > 0.0 && ((packed & 0x210f000fu) == 6u || (packed & 0x210fff1fu) == 0x0607u);
}
// The primary surface is continuous but secondary rays traverse full cells.
// Start above the containing block (including a partially filled cap). A
// constant vertical lift keeps the ray origin continuous across cell edges.
// Leave cuts, glass, non-roads and the actual puddle coordinates alone.
fn roadRayPoint(p: vec3f, packed: u32, metaValue: f32, unit: f32) -> vec3f {
  return p + vec3f(0.0, select(0.0, 1.25 * unit, refinedRoad(packed, metaValue)), 0.0);
}
// Both sun map samplers already lift the receiver by 0.6 texels along
// the normal. Budget that into the clearance over a refined road so a
// low curb still casts a shadow. Only L0 road hits carry a slope.
fn roadSunPoint(p: vec3f, packed: u32, metaValue: f32, n: vec3f, top: f32, unit: f32) -> vec3f {
  let lift = clamp(top - p.y + 0.025 * unit, 0.8 * unit, 1.025 * unit);
  return p + vec3f(0.0, select(0.0, lift - 0.6 * n.y, refinedRoad(packed, metaValue)), 0.0);
}
${WALL_PACK_WGSL}fn surfaceNormal(packed: u32, metaValue: f32) -> vec3f {
  if (refinedWall(packed, metaValue)) { return wallNormal(metaValue); }
  if (refinedRoad(packed, metaValue)) {
    let code = u32(metaValue) - 1u;
    let grade = (vec2f(f32(code & 2047u), f32(code >> 11u)) - 1024.0) / 1800.0;
    return normalize(vec3f(-grade.x, 1.0, -grade.y));
  }
  return unpackFace((packed >> 20u) & 7u);
}
fn packVis0W(kind: u32, level: u32, faceIdx: u32, hitValid: bool, hasPane: bool, paneLevel: u32) -> u32 {
  return (kind & 0xffffu)
    | ((level & 15u) << 16u)
    | ((faceIdx & 7u) << 20u)
    | (u32(hitValid) << 23u)
    | (u32(hasPane) << 24u)
    | ((paneLevel & 15u) << 25u);
}
// Packs first-pane metadata into 23 exact integer bits stored safely in f32 (never NaN/Inf).
fn packPaneMeta(kind: u32, faceIdx: u32, thickCells: f32) -> f32 {
  let ci = (kind >> 8u) & 255u;
  let kf = (kind >> 4u) & 15u;
  let th = u32(clamp(round(thickCells * 8.0), 0.0, 255.0));
  return f32(ci | (kf << 8u) | ((faceIdx & 7u) << 12u) | (th << 15u));
}
`

/** Shared 8-bit voxel plane/face identifier (1..255, 0 = sky/unmarched/overlay) and single-exit coplanarity weight. */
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

const TRACE_PARAMS_WGSL = /* wgsl */ `
struct TraceParams {
  // Active full-res pixel rect: x=ox, y=oy, z=ow, w=oh
  onlyRect: vec4u,
  // Active 1/4-res beam rect: x=bx0, y=by0, z=bx1, w=by1
  beamRect: vec4u,
  // x=beamW, y=beamH, z=useBeam (0 or 1), w=pad
  beamFull: vec4u,
  // xy: Halton(2, 3) sub-pixel jitter in render-res pixels ([-0.5, 0.5]), zw: pad
  jitter: vec4f,
}
`

/** Shared 64-tree constants, bit helpers, and node lookup routines (used by trace, beam, sun, and shade). */
export const treeCommonWgsl = (world: World) => {
  const grid = world.options.grid
  const slots = grid[0] * grid[1] * grid[2]
  const roofs = slots + (slots / 64) * 2
  const blockRoofs = roofs + grid[0] * grid[2]
  return /* wgsl */ `
const GRID = vec3u(${grid[0]}u, ${grid[1]}u, ${grid[2]}u);
const ROAD_UNIT = ${1 << (world.options.fine ?? 0)}.0;
const SLOTS = ${slots}u;
const STRIDE = ${world.stride}u;
const ROOFS = ${roofs}u;
const BLOCK_ROOFS = ${blockRoofs}u;
const UNIFORM = 0x80000000u;

struct Hit { t: f32, kind: u32, n: vec3f, level: u32, cell: vec3i, left: bool, out: f32 }
var<private> work: u32;
var<private> visPx: vec2f = vec2f(0.0);
var<private> ditherOn: bool = false;

fn has(lo: u32, hi: u32, i: u32) -> bool {
  return ((select(lo, hi, i >= 32u) >> (i & 31u)) & 1u) != 0u;
}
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
fn sectorOf(c: vec3i, L: u32) -> u32 {
  let lv = g.level[L];
  if (any(c < vec3i(0)) || any(c >= vec3i(lv.boxSize))) { return 0u; }
  let w = (vec3u(c >> vec3u(6u)) + lv.wrap) & (GRID - 1u);
  let base = L * STRIDE;
  let sup = w >> vec3u(2u);
  let at = base + SLOTS + 2u * (sup.x + (GRID.x >> 2u) * (sup.z + (GRID.z >> 2u) * sup.y));
  if (!has(top[at], top[at + 1u], (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) { return 0u; }
  return top[base + w.x + GRID.x * (w.z + GRID.z * w.y)];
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
  let leaf = entry + (pool[mid + 2u] & 0xfffffu) + 4u * before(midLo, midHi, bit);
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
  let leaf = entry + (pool[mid + 2u] & 0xfffffu) + 4u * before(midLo, midHi, bit);
  if ((pool[leaf + 3u] & UNIFORM) != 0u) { return pool[leaf + 3u] & 0xffffu; }
  let leafLo = pool[leaf]; let leafHi = pool[leaf + 1u];
  let cc = vec3u(c) & vec3u(3u);
  let cell = cc.x + 4u * cc.z + 16u * cc.y;
  if (!has(leafLo, leafHi, cell)) { return 0u; }
  let nth = before(leafLo, leafHi, cell);
  return (pool[entry + pool[leaf + 2u] + (nth >> 1u)] >> (16u * (nth & 1u))) & 0xffffu;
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
  let leaf = entry + (pool[mid + 2u] & 0xfffffu) + 4u * before(midLo, midHi, mbit);
  let lInfo = pool[leaf + 3u];
  if ((lInfo & UNIFORM) != 0u) { return lInfo & 0xffffu; }
  let leafLo = pool[leaf]; let leafHi = pool[leaf + 1u];
  let cc = vec3u(c) & vec3u(3u);
  let cell = cc.x + 4u * cc.z + 16u * cc.y;
  if (!has(leafLo, leafHi, cell)) { return 0u; }
  let nth = before(leafLo, leafHi, cell);
  return (pool[entry + pool[leaf + 2u] + (nth >> 1u)] >> (16u * (nth & 1u))) & 0xffffu;
}
`
}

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
  let leaf = entry + (pool[mid + 2u] & 0xfffffu) + 4u * before(midLo, midHi, bit);
  if ((pool[leaf + 3u] & UNIFORM) != 0u) { return 0u; }
  let leafLo = pool[leaf]; let leafHi = pool[leaf + 1u];
  let cc = vec3u(c) & vec3u(3u);
  let cell = cc.x + 4u * cc.z + 16u * cc.y;
  if (!has(leafLo, leafHi, cell)) { return 0u; }
  let nth = before(leafLo, leafHi, cell);
  let kinds = entry + pool[leaf + 2u];
  if (((pool[kinds + (nth >> 1u)] >> (16u * (nth & 1u))) & 64u) == 0u) { return 0u; }
  return pool[kinds + ((countOneBits(leafLo) + countOneBits(leafHi) + 1u) >> 1u) + nth];
}
`,
  REFINE: /* wgsl */ `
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
  var r: Fine;
  r.kind = 0u;
  r.leave = min(out.x, min(out.y, out.z)) + 0.002 / lv.scale;
  r.side = select(select(vec3f(0.0, 0.0, -f32(toward.z)), vec3f(0.0, -f32(toward.y), 0.0), out.y <= out.z), vec3f(-f32(toward.x), 0.0, 0.0), out.x <= out.y && out.x <= out.z);
  let entry = sectorOf(c, hit.level);
  let word = fineWord(entry, c);
  if (word == 0u) { return r; }
  let block = entry + (word & 0x7fffffffu);
  let side = select(4, 8, (word >> 31u) != 0u);
  let fs = f32(side);
  let words = u32(side * side * side) >> 5u;
  var sub = clamp(vec3i(floor((q0 + rd * (hit.t * lv.scale) - vec3f(c)) * fs)), vec3i(0), vec3i(side - 1));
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
fn refine(ro: vec3f, rd: vec3f, met: Hit, most: u32, wide: f32, spread: f32, rough: bool, eyed: bool) -> Hit {
  var hit = met;
  for (var tries = 0u; tries < FINE_TRIES; tries++) {
    if ((wide + spread * hit.t) * g.level[hit.level].scale >= 1.0) { break; }
    let f = finer(ro, rd, hit);
    if (f.kind != 0u) { hit.t = f.t; hit.kind = f.kind; hit.n = f.n; hit.out = f.out; break; }
    let leave = f.leave;
    hit = march(ro, rd, leave, hit.level, most, wide, spread, rough, false, eyed);
    if (hit.t >= 0.0 && hit.t <= leave + 0.5 / g.level[hit.level].scale && dot(hit.n, hit.n) < 0.5) { hit.n = f.side; }
    if ((hit.kind & 64u) == 0u) { break; }
  }
  return hit;
}
`,
  BLOCK: /* wgsl */ `
          if ((kind & 64u) == 0u || width >= 1.0) { break; }
          let word = pool[leafChild + ((countOneBits(leafLo) + countOneBits(leafHi) + 1u) >> 1u) + nth];
          let block = entry + (word & 0x7fffffffu);
          let fside = select(4, 8, (word >> 31u) != 0u);
          let ff = f32(fside);
          let fwords = u32(fside * fside * fside) >> 5u;
          var sub = clamp(vec3i(floor((q0 + rdS * t - vec3f(cell)) * ff)), vec3i(0), vec3i(fside - 1));
          var fnext = ((vec3f(cell) + (vec3f(sub) + ahead) / ff) - q0) * k;
          var ft = t;
          var fnorm = n;
          var found = false;
          var fbit = 0u;
          for (var j = 0; j < 24; j++) {
            fbit = u32(sub.x + fside * (sub.z + fside * sub.y));
            if (((pool[block + (fbit >> 5u)] >> (fbit & 31u)) & 1u) != 0u) { found = true; break; }
            if (fnext.x <= fnext.y && fnext.x <= fnext.z) {
              ft = fnext.x; fnext.x += each.x / ff; sub.x += toward.x; fnorm = vec3f(-f32(toward.x), 0.0, 0.0);
            } else if (fnext.y <= fnext.z) {
              ft = fnext.y; fnext.y += each.y / ff; sub.y += toward.y; fnorm = vec3f(0.0, -f32(toward.y), 0.0);
            } else {
              ft = fnext.z; fnext.z += each.z / ff; sub.z += toward.z; fnorm = vec3f(0.0, 0.0, -f32(toward.z));
            }
            if (any(sub < vec3i(0)) || any(sub >= vec3i(fside))) { break; }
            work++;
          }
          if (found) {
            let one = pool[block + fwords];
            if ((one & UNIFORM) != 0u) { kind = (one & 0xffffu) | 0x10040u; } else {
              var fi = countOneBits(pool[block + (fbit >> 5u)] & ((1u << (fbit & 31u)) - 1u));
              for (var w = 0u; w < (fbit >> 5u); w++) { fi += countOneBits(pool[block + w]); }
              kind = ((pool[block + fwords + 1u + (fi >> 1u)] >> (16u * (fi & 1u))) & 0xffffu) | 0x10040u;
            }
            t = ft;
            n = fnorm;
            break;
          }
          kind = 0u;`,
})

/**
 * Generates Pass 0 — 1/4-Res Conservative Cone Beam Pre-Pass WGSL.
 * Marches at ceil(w/4) x ceil(h/4) into a persistent r32float beamDepth texture.
 * Conservative guarantees (zero clipping of thin wires, poles, roofs, or building corners):
 *  - Treats FINE sub-cell voxels as full cells (never calls refine()).
 *  - Stops immediately on non-empty 4/16/64/256-cell hierarchy nodes whenever cone spacing reaches their tier.
 *  - Inflates tight AABBs by conservative cone margin so a narrow pole inside a larger node cannot slip past.
 *  - Pulls back by max(2.0 / lv.scale, 6.0 * g.pixel * t) cells so Pass 1 always begins strictly in empty air.
 */
export function beamCode(world: World, deps: TraceCodeDeps, behind = false): string {
  return /* wgsl */ `
${deps.GLOBALS}
${TRACE_PARAMS_WGSL}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;
@group(1) @binding(0) var<uniform> tp: TraceParams;
@group(1) @binding(1) var beamOut: texture_storage_2d<r32float, write>;

${treeCommonWgsl(world)}

fn beamMarch(ro: vec3f, rd: vec3f, t0: f32, most: u32) -> f32 {
  let inv = 1.0 / rd;
  let ahead = max(sign(rd), vec3f(0.0));
  let toward = vec3i(sign(rd));
  let beamSpread = g.pixel * 4.0 * max(g.detail, 1.0);
  var t = t0;
  var L = 0u;
  var have = 0u;
  var held = vec3i(0);
  var supAt = 0xffffffffu;
  var supLo = 0u; var supHi = 0u;
  var entry = 0u; var rootLo = 0u; var rootHi = 0u; var rootChild = 0u;
  var midLo = 0u; var midHi = 0u; var midChild = 0u;
  var lvScale = 1.0;
  var lvInvScale = 1.0;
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
    if (fresh) {
      if (L >= g.levels) { break; }
      let lv = g.level[L];
      lvScale = lv.scale;
      lvInvScale = 1.0 / lvScale;
      lvCellY = lv.cells.y;
      lvWrap = lv.wrap;
      q0 = (ro - lv.boxMin) * lvScale;
      rdS = rd * lvScale;
      k = inv * lvInvScale;
      eps = 0.002 * lvInvScale;
      last = vec3i(lv.boxSize) - 1;
      let a = -q0 * k;
      let b = (lv.boxSize - q0) * k;
      let near = min(a, b);
      let far = max(a, b);
      let comeAt = max(near.x, max(near.y, near.z));
      leaveAt = min(far.x, min(far.y, far.z));
      let roof = lv.roofs[u32(rd.x > 0.0) + 2u * u32(rd.z > 0.0)];
      if (rd.y > 0.0) {
        let tRoof = (roof - ro.y) * inv.y;
        let rPad = max(2.0 * lvInvScale, beamSpread * max(tRoof, 0.0) * 1.25);
        leaveAt = min(leaveAt, (roof + rPad - ro.y) * inv.y);
      }
      if (rd.y < 0.0 && ro.y > g.sea) { leaveAt = min(leaveAt, (g.sea - ro.y) * inv.y); }
      have = 0u;
      supAt = 0xffffffffu;
      fresh = false;
      if (comeAt > t || leaveAt <= t) { L += 1u; fresh = true; continue; }
      if (rd.y < 0.0) {
        let tRoof = (roof - ro.y) * inv.y;
        let rPad = max(2.0 * lvInvScale, beamSpread * max(tRoof, 0.0) * 1.25);
        if (ro.y + rd.y * t > roof + rPad) {
          let drop = min((roof + rPad - ro.y) * inv.y, leaveAt);
          if (drop > t) { t = drop + eps; }
        }
      }
    }
    if (t >= leaveAt) { L += 1u; fresh = true; continue; }
    let q = q0 + rdS * t;
    let c = clamp(vec3i(floor(q)), vec3i(0), last);
    let moved = c ^ held;
    let apart = u32(moved.x | moved.y | moved.z);
    if (apart >= 64u) { have = 0u; } else if (apart >= 16u) { have = min(have, 1u); } else if (apart >= 4u) { have = min(have, 2u); }
    held = c;
    // Conservative beam spacing in level-L cells (1.25x safety margin covers diagonal pixel offsets).
    let cw = beamSpread * t * lvScale * 1.25;
    var size = 0;
    var low = c;
    if (have == 0u) {
      let kSec = c >> vec3u(6u);
      let w = (vec3u(kSec) + lvWrap) & (GRID - 1u);
      let base = L * STRIDE;
      let sup = w >> vec3u(2u);
      // Cone-conservative column/block roof skip: keep cone strictly above roofTop + cw.
      var roofTop = f32(bitcast<i32>(top[base + BLOCK_ROOFS + sup.x + (GRID.x >> 2u) * sup.z]) - lvCellY);
      var across = 256.0;
      var corner = vec2f((kSec.xz - vec2i(w.xz & vec2u(3u))) * 64);
      var roofOk = cw < 48.0;
      if (!roofOk || q.y <= roofTop + cw) {
        roofTop = f32(bitcast<i32>(top[base + ROOFS + w.x + GRID.x * w.z]) - lvCellY);
        across = 64.0;
        corner = vec2f(kSec.xz * 64);
        roofOk = cw < 12.0;
      }
      if (roofOk && q.y > roofTop + cw) {
        let o = ((corner + ahead.xz * across) - q0.xz) * k.xz;
        let leave = min(o.x, o.y);
        if (q0.y + rdS.y * leave > roofTop + cw) {
          t = min(max(leave, t), leaveAt) + eps;
          continue;
        }
        let down = (roofTop + cw - q0.y) * k.y;
        if (down > t) {
          t = down + eps;
          continue;
        }
      }
      let at = base + SLOTS + 2u * (sup.x + (GRID.x >> 2u) * (sup.z + (GRID.z >> 2u) * sup.y));
      if (at != supAt) { supAt = at; supLo = top[at]; supHi = top[at + 1u]; }
      if ((supLo | supHi) == 0u) {
        size = 256;
        low = (kSec - vec3i(w & vec3u(3u))) * 64;
      } else if (cw >= 48.0) {
        return max(t0, t - max(2.0 * lvInvScale, beamSpread * t * 1.5));
      } else if (!has(supLo, supHi, (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) {
        size = 64;
        low = kSec * 64;
      } else {
        entry = top[base + w.x + GRID.x * (w.z + GRID.z * w.y)];
        if ((entry & UNIFORM) != 0u || cw >= 12.0) {
          return max(t0, t - max(2.0 * lvInvScale, beamSpread * t * 1.5));
        } else {
          let info = pool[entry + 3u];
          let child = pool[entry + 2u];
          let pad = vec3f(max(cw, select(0.0, select(4.0, 16.0, cw >= 3.0), cw >= 0.75)));
          let sMin = vec3f(kSec * 64);
          let sMax = sMin + vec3f(64.0);
          let bLo = max(sMin, vec3f(kSec * 64 + vec3i((vec3u(info) >> vec3u(16u, 20u, 24u)) & vec3u(15u)) * 4) - pad);
          let bHi = min(sMax, vec3f(kSec * 64 + vec3i(((vec3u(child) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u) * 4) + pad);
          let m = meet(bLo, bHi, q0, k);
          let enter = max(m.near.x, max(m.near.y, m.near.z));
          if (m.leave <= max(enter, t)) {
            size = 64;
            low = kSec * 64;
          } else {
            rootLo = pool[entry]; rootHi = pool[entry + 1u]; rootChild = entry + (child & 0xfffffu);
            have = 1u;
            if (enter > t) { t = enter + eps; continue; }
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
        if ((info & UNIFORM) != 0u || cw >= 3.0) {
          return max(t0, t - max(2.0 * lvInvScale, beamSpread * t * 1.5));
        }
        let child = pool[node + 2u];
        let pad = vec3f(max(cw, select(0.0, 4.0, cw >= 0.75)));
        let mMin = vec3f(kMid * 16);
        let mMax = mMin + vec3f(16.0);
        let bLo = max(mMin, vec3f(kMid * 16 + vec3i((vec3u(info) >> vec3u(16u, 20u, 24u)) & vec3u(15u))) - pad);
        let bHi = min(mMax, vec3f(kMid * 16 + vec3i(((vec3u(child) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u)) + pad);
        let m = meet(bLo, bHi, q0, k);
        let enter = max(m.near.x, max(m.near.y, m.near.z));
        if (m.leave <= max(enter, t)) {
          size = 16;
          low = kMid * 16;
        } else {
          midLo = pool[node]; midHi = pool[node + 1u]; midChild = entry + (child & 0xfffffu);
          have = 2u;
          if (enter > t) { t = enter + eps; continue; }
        }
      }
    }
    if (have == 2u && size == 0) {
      let kLeaf = c >> vec3u(2u);
      let cc = vec3u(kLeaf) & vec3u(3u);
      let bit = cc.x + 4u * cc.z + 16u * cc.y;
      if (!has(midLo, midHi, bit)) {
        size = 4;
        low = kLeaf * 4;
      } else {
        let node = midChild + 4u * before(midLo, midHi, bit);
        let info = pool[node + 3u];
        if ((info & UNIFORM) != 0u || cw >= 0.75) {
          return max(t0, t - max(2.0 * lvInvScale, beamSpread * t * 1.5));
        }
        let pad = vec3f(cw);
        let lMin = vec3f(kLeaf * 4);
        let lMax = lMin + vec3f(4.0);
        let bLo = max(lMin, vec3f(kLeaf * 4 + vec3i((vec3u(info) >> vec3u(16u, 18u, 20u)) & vec3u(3u))) - pad);
        let bHi = min(lMax, vec3f(kLeaf * 4 + vec3i(((vec3u(info) >> vec3u(22u, 24u, 26u)) & vec3u(3u)) + 1u)) + pad);
        let m = meet(bLo, bHi, q0, k);
        let enter = max(m.near.x, max(m.near.y, m.near.z));
        if (m.leave <= max(enter, t)) {
          size = 4;
          low = kLeaf * 4;
        } else {
          var cell = c;
          if (enter > t) {
            t = enter + eps;
            if (t >= leaveAt) { continue; }
            cell = clamp(vec3i(floor(q0 + rdS * t)), kLeaf * 4, kLeaf * 4 + 3);
          }
          let leafLo = pool[node];
          let leafHi = pool[node + 1u];
          var side = ((vec3f(cell) + ahead) - q0) * k;
          let each = abs(k);
          loop {
            let lcc = vec3u(cell) & vec3u(3u);
            let lbit = lcc.x + 4u * lcc.z + 16u * lcc.y;
            if (has(leafLo, leafHi, lbit)) {
              return max(t0, t - max(2.0 * lvInvScale, beamSpread * t * 1.5));
            }
            if (side.x <= side.y && side.x <= side.z) {
              t = side.x; side.x += each.x; cell.x += toward.x;
            } else if (side.y <= side.z) {
              t = side.y; side.y += each.y; cell.y += toward.y;
            } else {
              t = side.z; side.z += each.z; cell.z += toward.z;
            }
            if (any((cell >> vec3u(2u)) != kLeaf)) { break; }
          }
          t += eps;
          continue;
        }
      }
    }
    let out = ((vec3f(low) + ahead * f32(size)) - q0) * k;
    let next = min(out.x, min(out.y, out.z));
    t = min(max(next, t), leaveAt) + eps;
  }
  // Exited all boxes cleanly: check sea plane before emitting sky sentinel (1e30).
  if (L >= g.levels) {
    if (rd.y < 0.0 && ro.y > g.sea) {
      let tSea = (g.sea - ro.y) / rd.y;
      let p = ro + rd * tSea;
      for (var k2 = 0u; k2 < g.levels; k2++) {
        let q = (p.xz - g.level[k2].boxMin.xz) * g.level[k2].scale;
        if (all(q >= vec2f(0.0)) && all(q < g.level[k2].boxSize.xz)) {
          return max(t0, tSea - max(2.0 / g.level[k2].scale, beamSpread * tSea * 1.5));
        }
      }
    }
    return 1e30;
  }
  // Ran out of steps: conservatively return current distance minus pullback (never sky).
  let sL = g.level[min(L, g.levels - 1u)].scale;
  return max(t0, t - max(2.0 / sL, beamSpread * t * 1.5));
}

@compute @workgroup_size(8, 8)
fn cs_beam(@builtin(global_invocation_id) gid: vec3u) {
  let bpx = tp.beamRect.xy + gid.xy;
  if (bpx.x >= tp.beamRect.z || bpx.y >= tp.beamRect.w) { return; }
  let at = vec2f(bpx) * 4.0 + vec2f(2.0);
  let uv = (at / g.res) * 2.0 - 1.0;
  var rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  rd = select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
  ${behind ? `let toward = dot(rd, g.starts.xyz);
  let begins = select(0.0, max(0.0, (g.starts.w - dot(g.eye, g.starts.xyz)) / toward), toward != 0.0);` : 'let begins = 0.0;'}
  let d = beamMarch(g.eye, rd, begins, g.most);
  textureStore(beamOut, vec2i(bpx), vec4f(d, 0.0, 0.0, 0.0));
}
`
}

/** Shared core octree `march()` + `trace()` WGSL used by both Pass 1 (`cs_vis`) and `fs_sun`. */
function marchTraceCoreWgsl(world: World, deps: TraceCodeDeps, withFarModel: boolean, withThrough: boolean, withWindFoliage = false): string {
  const fine = fineCellWgsl(deps.TRIES)
  const marched = `var hit = march(ro, rd, t0, level0, most, wide, spread, rough, through, eyed);${
    world.options.bricks && !deps.INLOOP ? `\n  if ((hit.kind & 64u) != 0u && !through) { hit = refine(ro, rd, hit, most, wide, spread, rough, eyed); }` : ''
  }`
  const windFoliageHelpers = withWindFoliage ? /* wgsl */ `
var<private> hitFoliageMeta: f32 = 0.0;
var<private> rayWindValid: bool = false;
var<private> rayDisp: vec3f = vec3f(0.0);
var<private> raySwayXZ: vec2f = vec2f(0.0);

struct FoliageBrickHit {
  hit: bool,
  t: f32,
  kind: u32,
  cell: vec3i,
  n: vec3f,
  packed: f32,
}

fn softClampFoliage(x: f32, lim: f32) -> f32 {
  return x / (1.0 + abs(x) / lim);
}

fn fastWave(x: f32) -> f32 {
  let u = fract(x * 0.15915494) * 2.0 - 1.0;
  return u * (1.0 - abs(u)) * 4.0;
}

fn initRayFoliageWind(w: vec4f, hFlex: f32, wp: vec3f, tNow: f32, tPrev: f32, warpScale: f32) {
  let flex = hFlex * hFlex * (0.35 + 0.65 * hFlex);
  let amp = 0.15 + 0.16 * w.a;
  let basePhase = wp.x * 0.14 + wp.z * 0.11;
  let yPhase = wp.y * 0.17 + 1.5707963;
  let wx = w.x * 0.068;
  let wz = w.z * 0.068;
  let ph0 = tNow * 2.25 + basePhase;
  let s0 = fastWave(ph0);
  let c0 = fastWave(ph0 + yPhase);
  let dx0 = softClampFoliage((wx + s0 * amp) * flex, ${FOLIAGE_WARP_MAX_XZ.toFixed(3)});
  let dy0 = softClampFoliage((w.y * 0.032 + c0 * (0.06 + 0.06 * w.a)) * flex, ${FOLIAGE_WARP_MAX_Y.toFixed(3)});
  let dz0 = softClampFoliage((wz + c0 * amp) * flex, ${FOLIAGE_WARP_MAX_XZ.toFixed(3)});
  let ph1 = tPrev * 2.25 + basePhase;
  let dx1 = softClampFoliage((wx + fastWave(ph1) * amp) * flex, ${FOLIAGE_WARP_MAX_XZ.toFixed(3)});
  let dz1 = softClampFoliage((wz + fastWave(ph1 + yPhase) * amp) * flex, ${FOLIAGE_WARP_MAX_XZ.toFixed(3)});
  rayDisp = vec3f(dx0, dy0, dz0) * warpScale;
  raySwayXZ = vec2f(dx0 - dx1, dz0 - dz1) * warpScale;
  rayWindValid = true;
}

fn fastClusterNormalRaw(qW: vec3f, enterFace: vec3f, rd: vec3f) -> vec3f {
  let f = fract(qW) - vec3f(0.5);
  let baseN = select(vec3f(0.0, 1.0, 0.0), enterFace, dot(enterFace, enterFace) > 0.5);
  let raw = baseN * 0.68 + f * 0.88 + vec3f(0.0, 0.22, 0.0);
  // Octahedral encoding is scale-invariant (n / L1(n)), avoiding SFU rsqrt entirely.
  return raw + max(0.18 - dot(raw, -rd), 0.0) * (-rd);
}

fn traceFoliageBrick(
  ro: vec3f,
  rd: vec3f,
  q0: vec3f,
  k: vec3f,
  ahead: vec3f,
  toward: vec3i,
  lvScale: f32,
  tEnter: f32,
  tExit: f32,
  kLeaf: vec3i,
  leafLo: u32,
  leafHi: u32,
  leafChild: u32,
  isUniform: bool,
  uniformKind: u32,
  enterFace: vec3f,
) -> FoliageBrickHit {
  var res: FoliageBrickHit;
  res.hit = false;
  res.packed = 0.0;
  // Compute 3D wind lookup + displacement ONCE per ray (wind grid cells are 2.5 m vs 0.4 m leaf bricks).
  if (!rayWindValid) {
    let pMid = ro + rd * (tEnter + max(tExit - tEnter, 0.02) * 0.5);
    let hGnd = max(pMid.y - windU.foliageParams.w, 0.0);
    var hFlex = smoothstep(14.0, 52.0, hGnd);
    if (hGnd > 10.0) { hFlex = max(hFlex, 0.22); }
    initRayFoliageWind(sampleWindField(pMid), hFlex, pMid + windU.phaseBurst.xyz, windU.invSpanTime.w, windU.foliageParams.z, windU.foliageParams.x);
  }
  let disp = rayDisp;
  let swayDeltaXZ = raySwayXZ;

  let bMin = kLeaf * 4;
  let bMax = bMin + vec3i(3);
  let q0w = q0 - disp;
  if (isUniform) {
    // Solid interior 4x4x4 foliage brick: exact sub-millimeter warped hit in O(1), zero loop.
    let qW = q0w + rd * (tEnter * lvScale);
    let cW = clamp(vec3i(floor(qW)), bMin, bMax);
    let clusterN = fastClusterNormalRaw(qW, enterFace, rd);
    res.hit = true;
    res.t = tEnter;
    res.kind = uniformKind;
    res.cell = cW;
    res.n = enterFace;
    res.packed = packFoliageMeta(clusterN, swayDeltaXZ);
    work++;
  } else {
    // Exact shifted-origin 4x4x4 integer DDA in warped brick space (max 4+3+3=10 diagonal steps, 1 pool[] read on leaf hit).
    var tCur = tEnter;
    var face = enterFace;
    var cell = clamp(vec3i(floor(q0w + rd * (tEnter * lvScale))), bMin, bMax);
    var side = ((vec3f(cell) + ahead) - q0w) * k;
    let each = abs(k);
    for (var step = 0u; step < 10u; step++) {
      let cc = vec3u(cell - bMin);
      let bit = cc.x + 4u * cc.z + 16u * cc.y;
      if (has(leafLo, leafHi, bit)) {
        let nth = before(leafLo, leafHi, bit);
        let kW = (pool[leafChild + (nth >> 1u)] >> (16u * (nth & 1u))) & 0xffffu;
        if ((kW & 15u) == 13u) {
          let qW = q0w + rd * (tCur * lvScale);
          let clusterN = fastClusterNormalRaw(qW, face, rd);
          res.hit = true;
          res.t = tCur;
          res.kind = kW;
          res.cell = cell;
          res.n = face;
          res.packed = packFoliageMeta(clusterN, swayDeltaXZ);
          break;
        }
      }
      if (side.x <= side.y && side.x <= side.z) {
        tCur = side.x; side.x += each.x; cell.x += toward.x; face = vec3f(-f32(toward.x), 0.0, 0.0);
      } else if (side.y <= side.z) {
        tCur = side.y; side.y += each.y; cell.y += toward.y; face = vec3f(0.0, -f32(toward.y), 0.0);
      } else {
        tCur = side.z; side.z += each.z; cell.z += toward.z; face = vec3f(0.0, 0.0, -f32(toward.z));
      }
      work++;
      if (tCur >= tExit || any((cell >> vec3u(2u)) != kLeaf)) { break; }
    }
    if (!res.hit) {
      // Exact unwarped rigid-voxel fallback DDA reusing tCur/face/cell/side VGPRs so thin branches inside mixed bricks never get holes (#1597).
      tCur = tEnter;
      face = enterFace;
      cell = clamp(vec3i(floor(q0 + rd * (tEnter * lvScale))), bMin, bMax);
      side = ((vec3f(cell) + ahead) - q0) * k;
      for (var stepR = 0u; stepR < 10u; stepR++) {
        let ccR = vec3u(cell - bMin);
        let bitR = ccR.x + 4u * ccR.z + 16u * ccR.y;
        if (has(leafLo, leafHi, bitR)) {
          let nthR = before(leafLo, leafHi, bitR);
          let rawKind = (pool[leafChild + (nthR >> 1u)] >> (16u * (nthR & 1u))) & 0xffffu;
          if ((rawKind & 15u) != 13u) {
            res.hit = true;
            res.t = tCur;
            res.kind = rawKind;
            res.cell = cell;
            res.n = face;
            res.packed = 0.0;
            break;
          }
        }
        if (side.x <= side.y && side.x <= side.z) {
          tCur = side.x; side.x += each.x; cell.x += toward.x; face = vec3f(-f32(toward.x), 0.0, 0.0);
        } else if (side.y <= side.z) {
          tCur = side.y; side.y += each.y; cell.y += toward.y; face = vec3f(0.0, -f32(toward.y), 0.0);
        } else {
          tCur = side.z; side.z += each.z; cell.z += toward.z; face = vec3f(0.0, 0.0, -f32(toward.z));
        }
        work++;
        if (tCur >= tExit || any((cell >> vec3u(2u)) != kLeaf)) { break; }
      }
    }
  }
  return res;
}
` : ''
  return /* wgsl */ `${windFoliageHelpers}
${withFarModel ? `
${deps.HANDOVER}
${deps.EDITED('looks.edits')}
fn farHeld(p: vec3f) -> bool {
  let t = vec2i(floor((p.xz - looks.far.xy) / looks.far.z));
  if (any(t < vec2i(0)) || any(t >= vec2i(64))) { return false; }
  let bit = u32(t.y * 64 + t.x);
  let word = bit >> 5u;
  return ((looks.cover[word >> 2u][word & 3u] >> (bit & 31u)) & 1u) != 0u;
}
fn beforeBox(next: f32, lo: vec4f, hi: vec4f, ro: vec3f, inv: vec3f, t: f32) -> f32 {
  if (hi.w <= 0.0) { return next; }
  let m = meet(lo.xyz, hi.xyz, ro, inv);
  let enter = max(m.near.x, max(m.near.y, m.near.z));
  return select(next, enter, enter > t && enter < min(next, m.leave));
}
fn farExit(ro: vec3f, rd: vec3f, inv: vec3f, p: vec3f, t: f32) -> f32 {
  let tile = floor((p.xz - looks.far.xy) / looks.far.z);
  let sides = looks.far.xy + (tile + vec2f(rd.xz > vec2f(0.0))) * looks.far.z;
  let ends = (sides - ro.xz) * inv.xz;
  var next = min(ends.x, ends.y);
  for (var i = 0u; i < ${deps.EDITS}u; i++) {
    next = beforeBox(next, looks.edits[2u * i], looks.edits[2u * i + 1u], ro, inv, t);
  }
  if (t < looks.far.w) {
    let d = ro.xz - looks.wedge.xy;
    for (var i = 0u; i < 2u; i++) {
      let normal = vec2f(cos(looks.bear[i]), sin(looks.bear[i]));
      let along = dot(rd.xz, normal);
      if (abs(along) > 1e-8) {
        let cross = -dot(d, normal) / along;
        if (cross > t) { next = min(next, cross); }
      }
    }
    let a = dot(rd.xz, rd.xz);
    let b = dot(d, rd.xz);
    let c = dot(d, d) - looks.wedge.z * looks.wedge.z;
    let leave = (-b + sqrt(max(0.0, b * b - a * c))) / a;
    next = min(next, max(t, leave));
    next = beforeBox(next, looks.keep0, looks.keep1, ro, inv, t);
  }
  return next;
}
` : ''}
// (#704) Whether the 2 x 2 x 2 of a node's children that child \`cc\` (0 to 3 each way) is in holds nothing: its
// eight bits are one pattern in one word of the mask (a child's bit is x + 4z + 16y), so a ray in an empty child
// steps over two at once where it would have met the same nothing in two or three steps.
const OCTANT_SKIP: bool = ${OCTANT_SKIP ? 'true' : 'false'};
fn emptyOctant(lo: u32, hi: u32, cc: vec3u) -> bool {
  let at = (cc.x & 2u) + 4u * (cc.z & 2u) + 16u * (cc.y & 2u);
  return (select(lo, hi, at >= 32u) & (0x00330033u << (at & 31u))) == 0u;
}
fn march(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, through: bool, eyed: bool) -> Hit {
  var hit: Hit;
  hit.t = -1.0;
  let inv = 1.0 / rd;
  let negSign = -sign(rd);
  let ahead = max(sign(rd), vec3f(0.0));
  let toward = vec3i(sign(rd));
  var t = t0;
  var n = vec3f(0.0);
  var L = level0;
  let plain = (g.flags & 64u) != 0u;
  var have = 0u;
  var held = vec3i(0);
  var supAt = 0xffffffffu;
  var supLo = 0u; var supHi = 0u;
  var entry = 0u; var rootLo = 0u; var rootHi = 0u; var rootChild = 0u;
  var midLo = 0u; var midHi = 0u; var midChild = 0u;
  ${withWindFoliage ? 'hitFoliageMeta = 0.0; rayWindValid = false;' : ''}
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
  ${withFarModel ? 'var skipping = false;' : ''}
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
      let seaOut = select(1e30, (g.sea - ro.y) * inv.y, rd.y > 0.0 && ro.y < g.sea && !through);
      if (t >= seaOut) { break; }
      if (rd.y > 0.0 && !plain) { leaveAt = min(leaveAt, (roof - ro.y) * inv.y); }
      if (rd.y < 0.0 && ro.y > g.sea && !through) { leaveAt = min(leaveAt, (g.sea - ro.y) * inv.y); }
      if (rd.y > 0.0 && ro.y < g.sea && !through) { leaveAt = min(leaveAt, seaOut); }
      have = 0u;
      supAt = 0xffffffffu;
      fresh = false;
      if (comeAt > t || leaveAt <= t) { if (t >= seaOut) { break; } L += select(1u, 2u, rough && L > level0); fresh = true; continue; }
      if (rd.y < 0.0 && ro.y + rd.y * t > roof && !plain) {
        let roofT = (roof - ro.y) * inv.y;
        if (roofT < leaveAt) { n = vec3f(0.0, 1.0, 0.0); }
        t = min(roofT, leaveAt) + eps;
      }
    }
    if (t >= leaveAt) { if (rd.y > 0.0 && ro.y < g.sea && !through && t >= (g.sea - ro.y) * inv.y) { break; } L += select(1u, 2u, rough && L > level0); fresh = true; continue; }
    var size = 0;
    var low = vec3i(0);
    var kind = 0u;
    var cell = vec3i(0);
    ${withFarModel ? 'if (!FAR_MODEL || !skipping) {' : ''}
    let q = q0 + rdS * t;
    let c = clamp(vec3i(floor(q)), vec3i(0), last);
    let moved = c ^ held;
    let apart = u32(moved.x | moved.y | moved.z);
    if (apart >= 64u) { have = 0u; } else if (apart >= 16u) { have = min(have, 1u); } else if (apart >= 4u) { have = min(have, 2u); }
    held = c;
    let width = (wide + spread * t) * lvScale;
    low = c;
    if (have == 0u) {
      let kSec = c >> vec3u(6u);
      let w = (vec3u(kSec) + lvWrap) & (GRID - 1u);
      let base = L * STRIDE;
      let sup = w >> vec3u(2u);
      if (!plain) {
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
      }
      let at = base + SLOTS + 2u * (sup.x + (GRID.x >> 2u) * (sup.z + (GRID.z >> 2u) * sup.y));
      if (at != supAt) { supAt = at; supLo = top[at]; supHi = top[at + 1u]; }
      if ((supLo | supHi) == 0u && !plain) {
        size = 256;
        low = (kSec - vec3i(w & vec3u(3u))) * 64;
      } else if (!has(supLo, supHi, (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) {
        size = 64;
        low = kSec * 64;
        if (OCTANT_SKIP && !plain && emptyOctant(supLo, supHi, w & vec3u(3u))) { size = 128; low = (kSec - vec3i(w & vec3u(1u))) * 64; }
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
        if (OCTANT_SKIP && !plain && emptyOctant(rootLo, rootHi, cc)) { size = 32; low = (kMid & vec3i(-2)) * 16; }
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
    cell = c;
    if (have == 2u && size == 0 && kind == 0u) {
      let kLeaf = c >> vec3u(2u);
      let cc = vec3u(kLeaf) & vec3u(3u);
      let bit = cc.x + 4u * cc.z + 16u * cc.y;
      if (!has(midLo, midHi, bit)) {
        size = 4;
        low = kLeaf * 4;
        if (OCTANT_SKIP && !plain && emptyOctant(midLo, midHi, cc)) { size = 8; low = (kLeaf & vec3i(-2)) * 4; }
      } else {
        let node = midChild + 4u * before(midLo, midHi, bit);
        let info = pool[node + 3u];
        let m = meet(vec3f(kLeaf * 4 + vec3i((vec3u(info) >> vec3u(16u, 18u, 20u)) & vec3u(3u))), vec3f(kLeaf * 4 + vec3i(((vec3u(info) >> vec3u(22u, 24u, 26u)) & vec3u(3u)) + 1u)), q0, k);
        let enter = max(m.near.x, max(m.near.y, m.near.z));
        ${withWindFoliage ? `let isFoliageBrick = USE_FOLIAGE_WARP && L == 0u && !through && !plain && (g.flags & 16u) == 0u && windU.foliageParams.x > 0.01 && t < windU.foliageParams.y && (info & 15u) == 13u && width <= 2.5;
        if (isFoliageBrick) {
          let isUni = (info & UNIFORM) != 0u;
          var bEnter = max(enter, t);
          var bExit = min(m.leave, leaveAt);
          var bmNear = m.near;
          if (!isUni && bExit <= bEnter + 1e-4) {
            let bMin4 = vec3f(kLeaf * 4);
            let bm = meet(bMin4, bMin4 + vec3f(4.0), q0, k);
            bEnter = max(max(bm.near.x, max(bm.near.y, bm.near.z)), t);
            bExit = min(bm.leave, leaveAt);
            bmNear = bm.near;
          }
          if (bExit > bEnter + 1e-4) {
            let enterF = select(n, negSign * vec3f(bmNear >= vec3f(bEnter - 1e-4)), bEnter > t + 1e-4);
            var fLo = 0xffffffffu;
            var fHi = 0xffffffffu;
            var fCh = 0u;
            if (!isUni) {
              fLo = pool[node];
              fHi = pool[node + 1u];
              fCh = entry + pool[node + 2u];
            }
            let fh = traceFoliageBrick(ro, rd, q0, k, ahead, toward, lvScale, bEnter, bExit, kLeaf, fLo, fHi, fCh, isUni, info & 0xffffu, enterF);
            if (fh.hit) {
              hitFoliageMeta = fh.packed;
              hit.t = fh.t;
              hit.kind = fh.kind;
              hit.n = fh.n;
              hit.level = L;
              hit.cell = fh.cell + g.level[L].cells;
              break;
            }
          }
          size = 4;
          low = kLeaf * 4;
        } else ` : ''}if (m.leave <= max(enter, t)) {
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
            let full = has(leafLo, leafHi, lbit);
            if (full && !through) {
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
            ${withThrough ? `if (full${world.options.bricks && deps.INLOOP ? ' && through' : ''}) {
              let nth = before(leafLo, leafHi, lbit);
              let kv = (pool[leafChild + (nth >> 1u)] >> (16u * (nth & 1u))) & 0xffffu;
              if (((kv & 15u) != 11u || L > 1u) && ((kv & 79u) != 76u || L > 2u)) { hit.t = t; hit.kind = 1u; }
            }` : ''}
            if (any((cell >> vec3u(2u)) != kLeaf)) { break; }
            work++;
          }
          if (kind == 0u) { t += eps; continue; }
        }
      }
    }
    ${withFarModel ? '}' : ''}
    if (${withFarModel ? '((FAR_MODEL && skipping) || kind != 0u)' : 'kind != 0u'} && !through) {
      ${withFarModel ? `if (FAR_MODEL && eyed && looks.far.w > 0.0 && all(ro == g.eye)) {
        let p = ro + rd * (t + 0.25 * eps);
        let baseReach = select(reachAt(p, looks.far.w, looks.wedge, looks.bear, looks.keep0, looks.keep1), looks.far.w, (g.flags & 256u) != 0u);
        let reach = select(baseReach, ditherReach(baseReach, visPx), !plain && (g.flags & 256u) == 0u && ditherOn);
        if (t > reach && farHeld(p) && !edited(p)) {
          let next = farExit(ro, rd, inv, p, t);
          if (next <= t) { hit.t = -1.0; hit.left = true; break; }
          t = next + eps;
          skipping = true;
          have = 0u;
          continue;
        }
      }
      if (FAR_MODEL && skipping) { skipping = false; continue; }` : ''}
      hit.t = t;
      hit.kind = kind & 0xffffu;
      hit.n = n;
      hit.level = L;
      hit.cell = cell + g.level[L].cells;
      break;
    }
    let out = ((vec3f(low) + ahead * f32(size)) - q0) * k;
    let next = min(out.x, min(out.y, out.z));
    ${withThrough ? `if (kind != 0u && (((kind & 15u) != 11u || L > 1u) && ((kind & 79u) != 76u || L > 2u))) { hit.t = max(next, t); hit.kind = kind & 0xffffu; }` : ''}
    n = negSign * vec3f(out <= vec3f(next));
    t = min(max(next, t), leaveAt) + eps;
  }
  if (hit.t < 0.0 && !hit.left) {
    hit.level = min(L, g.levels - 1u);
    hit.left = L >= g.levels;
  }
  return hit;
}
${world.options.bricks || world.options.fineSun ? fine.FINER + (world.options.bricks && !deps.INLOOP ? fine.REFINE : '') : ''}
fn trace(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, through: bool, eyed: bool) -> Hit {
  ${marched}
  if (through || rd.y >= 0.0 || ro.y <= g.sea) { return hit; }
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
`
}

// Used by visibility, primary and both reflection passes. Packed visibility
// also carries face and level above the low 16 bits of the cell.
export function glassClassWgsl(stock: boolean): string {
  return /* wgsl */ `
fn displayPane(kind: u32) -> bool {
  return ${stock ? `(kind & 65535u) == ${DISPLAY_PANE}u` : 'false'};
}
fn glassStock(kind: u32) -> bool {
  ${stock ? `let ci = (kind >> 8u) & 255u;
  return (kind & 15u) == 11u && (kind & 128u) != 0u && ci >= 16u && ci < 248u;` : 'return false;'}
}
fn windowGlass(kind: u32) -> bool {
  return (kind & 15u) == 11u && !glassStock(kind);
}
`
}

export const SASH_GAP_WGSL = /* wgsl */ `
fn sashGap(first: u32, second: u32, delta: vec3i) -> f32 {
  // Diagonal steps share an edge or corner. Separate parallel sheets
  // with a cell of air between them are at least two cells apart.
  let step = abs(delta);
  let sameSash = ((first >> 8u) & 255u) >= ${UPPER_WINDOW_CI_MIN}u && second == first
    && step.x == 1 && step.z == 1 && step.y <= 1;
  return select(0.01, 1.5, sameSash);
}
`

/**
 * Generates Pass 1 — Pure Primary Geometry & Glass Visibility Compute Shader WGSL.
 * Reads min of 2x2 beamDepth neighborhood as t0, runs ONLY trace() + optional glass pane discovery,
 * and writes compact vis0 (rgba32uint) + vis1 (rgba32float) with ZERO lighting/paint/localLights registers.
 */
export function visCode(world: World, deps: TraceCodeDeps, behind = false): string {
  return /* wgsl */ `
override GLASS_THROUGH: f32 = 2.0;
override GLASS_PANES: u32 = 2u;
${deps.GLOBALS}
${TRACE_PARAMS_WGSL}
struct Material { colour: vec3f, wander: f32, rough: f32, mirror: f32, glow: f32, metallic: f32 }
struct Looks { palette: array<vec4f, 256>, material: array<Material, 16>, far: vec4f, cover: array<vec4u, 32>, wedge: vec4f, bear: vec4f, keep0: vec4f, keep1: vec4f, letters: array<vec4f, ${2 + 2 * deps.LIT_LETTERS}>, edits: array<vec4f, ${2 * deps.EDITS}> }

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;
@group(0) @binding(3) var<uniform> looks: Looks;
${windFieldBindings(0, 5)}
@group(1) @binding(0) var<uniform> tp: TraceParams;
@group(1) @binding(1) var beamIn: texture_2d<f32>;
@group(1) @binding(2) var vis0Out: texture_storage_2d<rgba32uint, write>;
@group(1) @binding(3) var vis1Out: texture_storage_2d<rgba32float, write>;
struct EdgeArgsRW { wgX: atomic<u32>, wgY: atomic<u32>, wgZ: u32, count: atomic<u32> }
struct EdgeArgsRO { wgX: u32, wgY: u32, wgZ: u32, count: u32 }
const EDGE_WG_X: u32 = 32768u;

@group(1) @binding(4) var vis0CoarseIn: texture_2d<u32>;
@group(1) @binding(5) var vis1CoarseIn: texture_2d<f32>;
@group(1) @binding(6) var<storage, read_write> edgeArgsRW: EdgeArgsRW;
@group(1) @binding(7) var<storage, read_write> edgeListRW: array<u32>;
@group(1) @binding(8) var<storage, read> edgeArgsRO: EdgeArgsRO;
@group(1) @binding(9) var<storage, read> edgeListRO: array<u32>;

var<workgroup> shVis0: array<vec4u, 25>;
var<workgroup> shVis1: array<vec4f, 25>;
var<workgroup> wgEdgeCount: atomic<u32>;
var<workgroup> wgBase: u32;

override MIRRORS: bool = true;
override FAR_MODEL: bool = false;
override UNDERWATER: bool = false;
override USE_FOLIAGE_WARP: bool = false;

${treeCommonWgsl(world)}
${VIS_PACK_WGSL}
${WIND_SAMPLE_WGSL}
${FOLIAGE_META_PACK_WGSL}
${deps.GLASS}
${marchTraceCoreWgsl(world, deps, true, false, true)}

${STYLE_C ? SASH_GAP_WGSL : ''}fn leaving(ro: vec3f, rd: vec3f, hit: Hit, whole: bool) -> f32 {
  let lv = g.level[hit.level];
  let fine = (hit.kind & 64u) != 0u && !whole;
  if (fine && hit.out > hit.t) { return hit.out + 0.0003 / lv.scale; }
  let size = select(1.0, 0.125, fine);
  let q0 = (ro - lv.boxMin) * lv.scale / size;
  let c = floor(q0 + rd * (hit.t * lv.scale / size) + rd * 0.001);
  let out = ((c + max(sign(rd), vec3f(0.0))) - q0) * ((size / rd) / lv.scale);
  return max(min(out.x, min(out.y, out.z)), hit.t) + 0.002 * size / lv.scale;
}
fn paneEnd(rd: vec3f, hit: Hit, leave: f32) -> f32 {
  let lv = g.level[hit.level];
  let q0 = (g.eye - lv.boxMin) * lv.scale;
  let k = (1.0 / rd) / lv.scale;
  let ahead = max(sign(rd), vec3f(0.0));
  var out = leave;
  for (var j = 0; j < 3; j++) {
    let c = vec3i(floor(q0 + rd * (out * lv.scale)));
    if (any(c < vec3i(0)) || any(c >= vec3i(lv.boxSize)) || !windowGlass(kindAt(c, hit.level))) { break; }
    let side = ((vec3f(c) + ahead) - q0) * k;
    out = max(min(side.x, min(side.y, side.z)), out) + 0.002 / lv.scale;
  }
  return out;
}

fn visWVal(t: f32, rd: vec3f) -> f32 {
  if ((g.flags & 12u) != 0u) { return f32(work); }
  var depthT = t;
  if (UNDERWATER && (g.flags & 128u) != 0u && depthT < 0.0 && rd.y > 0.0) {
    depthT = max((g.sea - g.eye.y) / rd.y, 0.0);
  }
  if (depthT < 0.0) { return 0.0; }
  return clamp(1.0 / max(depthT * dot(rd, g.forward), 1.0), 0.0, 1.0);
}

${world.options.surveyedWalls ? ROAD_SURFACE + WALL_SURFACE + UPPER_WINDOW_WALL_PLANE_WGSL + `
fn roadKind(cell: vec3i) -> u32 {
  return kindExactAt(cell - g.level[0].cells, 0u);
}
` : ''}
fn storeOpaque(dest: vec2i, rd: vec3f, cell: vec3i, level: u32, kind: u32, face: u32, t: f32, foliageMeta: f32) {
  let stuff = kind & 15u;
  var hit = vec3f(t, 0.0, 0.0);
  var side = face;
  var bits = 0u;
  var visY = -1.0;
  var visZ = 0.0;
  if (stuff == 13u) {
    visZ = select(0.0, foliageMeta, foliageMeta > 0.0);
  } else {
    ${world.options.surveyedWalls ? `if (level == 0u) {
      if ((stuff == 6u || (kind & 0xff1fu) == 0x0607u) && t < 480.0 * ROAD_UNIT) {
        hit = roadHit(rd, t, cell, face, kind);
        side = select(face, 3u, hit.y > 0.0);
      }
      if (hit.y == 0.0 && (g.flags & 16u) == 0u) {
        if (isSealedUpperWindow(kind)) {
          let up = upperWindowPlane(rd, t, cell, kind);
          visY = up.x;
          visZ = up.y;
        } else if ((kind & 80u) == 0u && face != 0u && face != 3u && face != 4u && (stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 14u)) {
          let wall = wallHit(rd, t, cell, kind, face);
          if (wall.y > 0.0) { hit = vec3f(wall, 0.0); bits = wallBits(wall.y); }
        }
      }
    }` : ''}
    if (visZ == 0.0 && visY == -1.0) {
      visY = hit.z - 1.0;
      visZ = hit.y;
    }
  }
  textureStore(vis0Out, dest, vec4u(bitcast<vec3u>(cell), packVis0W(kind, level, side, true, false, 0u) | bits));
  // Opaque hits leave pane distance negative, carrying a signed water bias (or packed upper-window parallax frame).
  textureStore(vis1Out, dest, vec4f(hit.x, visY, visZ, visWVal(hit.x, rd)));
}

fn visRay(px: vec2u) -> vec3f {
  let at = vec2f(px) + vec2f(0.5) + tp.jitter.xy;
  let uv = (at / g.res) * 2.0 - 1.0;
  let rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  return select(rd, vec3f(0.00001), abs(rd) < vec3f(0.00001));
}

fn beamMinAt(px: vec2u) -> f32 {
  if (tp.beamFull.z == 0u) { return 0.0; }
  let at = vec2f(px) + vec2f(0.5) + tp.jitter.xy;
  let bDim = vec2i(tp.beamFull.xy);
  let f = (at * 0.25) - vec2f(0.5);
  let b0 = clamp(vec2i(floor(f)), vec2i(0), bDim - vec2i(1));
  let b1 = min(b0 + vec2i(1), bDim - vec2i(1));
  let d00 = textureLoad(beamIn, b0, 0).r;
  let d10 = textureLoad(beamIn, vec2i(b1.x, b0.y), 0).r;
  let d01 = textureLoad(beamIn, vec2i(b0.x, b1.y), 0).r;
  let d11 = textureLoad(beamIn, b1, 0).r;
  return min(min(d00, d10), min(d01, d11));
}

// Single-call-site trace() loop: primary hit + up to 4 glass-pane follow-throughs share ONE inlined march/refine/foliage body (#1597).
fn tracePixel(px: vec2u, storeCoord: vec2i) {
  work = 0u;
  visPx = vec2f(px);
  ditherOn = (g.flags & (64u | 256u)) == 0u;
  let rd = visRay(px);
  ${behind ? `let toward = dot(rd, g.starts.xyz);
  let begins = select(0.0, max(0.0, (g.starts.w - dot(g.eye, g.starts.xyz)) / toward), toward != 0.0);` : 'let begins = 0.0;'}
  var tCur = begins;
  if (tp.beamFull.z != 0u) {
    let bMin = beamMinAt(px);
    if (bMin >= 1e29) {
      textureStore(vis0Out, storeCoord, vec4u(0u, 0u, 0u, 0u));
      textureStore(vis1Out, storeCoord, vec4f(-1.0, -1.0, 0.0, visWVal(-1.0, rd)));
      return;
    }
    tCur = max(begins, bMin);
  }
  var lvlCur = 0u;
  var mostCur = g.most;
  var wideCur = 0.0;
  var spreadCur = g.pixel * g.detail;
  var inPane = false;
  var pane1T = 0.0;
  var pane1Kind = 0u;
  var pane1Face = 0u;
  var pane1Level = 0u;
  var totalThick = 0.0;
  var lastLeave = 0.0;
  var hit2: Hit;
  hit2.t = -1.0;

  for (var seg = 0u; seg < 5u; seg++) {
    var hit = trace(g.eye, rd, tCur, lvlCur, mostCur, wideCur, spreadCur, false, false, true);
    if (!inPane) {
      if (UNDERWATER && (g.flags & 128u) != 0u && rd.y > 0.0 && hit.t > (g.sea - g.eye.y) / rd.y) {
        hit.t = -1.0;
      }
      if (hit.t < 0.0) {
        textureStore(vis0Out, storeCoord, vec4u(0u, 0u, 0u, 0u));
        textureStore(vis1Out, storeCoord, vec4f(-1.0, -1.0, 0.0, visWVal(-1.0, rd)));
        return;
      }
      // When MIRRORS is active and the primary ray meets face-on glass at L0..L1, walk past the pane and trace
      // the surface behind it so Pass 2 shades both layers with zero primary ray-march registers.
      if (MIRRORS && (!UNDERWATER || (g.flags & 128u) == 0u) && (g.flags & 16u) == 0u && windowGlass(hit.kind) && !isSealedUpperWindow(hit.kind) && hit.level <= 1u) {
        let scale = g.level[hit.level].scale;
        let across = 1.0 / (scale * max(hit.t, 1.0) * g.pixel);
        var n1 = hit.n;
        if (dot(n1, n1) < 0.5) { n1 = -rd; }
        let polished = (hit.kind & 128u) != 0u && !displayPane(hit.kind);
        var mir1 = sashMirror(hit.kind, rd, n1);
        if (polished) { mir1 = max(mir1, 0.62); }
        let goes = across >= GLASS_THROUGH && GLASS_PANES > 1u && mir1 < 0.33;
        if (goes) {
          let whole = (hit.kind & 64u) != 0u && hit.t * g.pixel * max(g.detail, 2.0) * 2.0 * scale >= 1.0;
          var leave = leaving(g.eye, rd, hit, whole);
          if ((hit.kind & 64u) == 0u || whole) { leave = paneEnd(rd, hit, leave); }
          pane1T = hit.t;
          pane1Kind = hit.kind;
          pane1Face = packFace(hit.n);
          pane1Level = hit.level;
          totalThick = max(leave - pane1T, 0.0);
          lastLeave = leave;
          tCur = leave;
          lvlCur = hit.level;
          mostCur = min(g.most, 128u);
          spreadCur = g.pixel * max(g.detail, 2.0);
          wideCur = tCur * spreadCur;
          inPane = true;
          continue;
        }
      }
      storeOpaque(storeCoord, rd, hit.cell, hit.level, hit.kind, packFace(hit.n), hit.t, hitFoliageMeta);
      return;
    } else {
      hit2 = hit;
      if (hit2.t < 0.0) { break; }
      let sc2 = g.level[hit2.level].scale;
      ${STYLE_C ? `var gap = 0.01;
      if (hit2.level == pane1Level && hit2.kind == pane1Kind) {
        // Sample just inside the exit, undoing paneEnd's epsilon. The
        // first hit may be several cells back along a thick pane.
        let lv = g.level[pane1Level];
        let prior = vec3i(floor((g.eye - lv.boxMin) * sc2 + rd * (lastLeave * sc2 - 0.004)));
        // A look back through the open glass door can also cross the
        // display beside its hinge. Trace through both within the depth
        // of the leaf instead of shading the second pane as a mirror.
        gap = select(sashGap(pane1Kind, hit2.kind, hit2.cell - lv.cells - prior),
                     10.0, displayPane(pane1Kind) && hit2.t - pane1T <= 10.0 / sc2);
      }
      ` : ''}if (windowGlass(hit2.kind) && hit2.t <= lastLeave + ${STYLE_C ? 'gap' : '0.01'} / sc2 && seg < 4u) {
        let whole2 = (hit2.kind & 64u) != 0u && hit2.t * g.pixel * max(g.detail, 2.0) * 2.0 * sc2 >= 1.0;
        var lv2 = leaving(g.eye, rd, hit2, whole2);
        if ((hit2.kind & 64u) == 0u || whole2) { lv2 = paneEnd(rd, hit2, lv2); }
        totalThick += max(lv2 - hit2.t, 0.0);
        lastLeave = lv2; tCur = lv2; lvlCur = hit2.level; wideCur = tCur * spreadCur;
        continue;
      }
      break;
    }
  }
  let valid2 = hit2.t >= 0.0;
  let cell2 = select(vec3u(0u), bitcast<vec3u>(hit2.cell), valid2);
  let w2 = packVis0W(select(0u, hit2.kind, valid2), select(0u, hit2.level, valid2), select(0u, packFace(hit2.n), valid2), valid2, true, pane1Level);
  textureStore(vis0Out, storeCoord, vec4u(cell2, w2));
  textureStore(vis1Out, storeCoord, vec4f(hit2.t, pane1T, packPaneMeta(pane1Kind, pane1Face, totalThick), visWVal(hit2.t, rd)));
}

@compute @workgroup_size(8, 8)
fn cs_vis(@builtin(global_invocation_id) gid: vec3u) {
  let px = tp.onlyRect.xy + gid.xy;
  if (px.x >= tp.onlyRect.x + tp.onlyRect.z || px.y >= tp.onlyRect.y + tp.onlyRect.w) { return; }
  tracePixel(px, vec2i(px));
}

@compute @workgroup_size(8, 8)
fn cs_vis_coarse(@builtin(global_invocation_id) gid: vec3u) {
  let px = tp.onlyRect.xy + gid.xy * 2u;
  if (px.x >= tp.onlyRect.x + tp.onlyRect.z || px.y >= tp.onlyRect.y + tp.onlyRect.w) { return; }
  tracePixel(px, vec2i(gid.xy));
}

// Stage 2: Workgroup-cached coarse texel fetch (25 reads / 64 pixels), uniform analytic plane fill,
// and compacted per-workgroup edge pixel emission (zero early returns before barriers).
@compute @workgroup_size(8, 8)
fn cs_vis_flat(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_index) lidx: u32,
) {
  let lpx = gid.xy;
  let inBounds = lpx.x < tp.onlyRect.z && lpx.y < tp.onlyRect.w;
  let cw = (tp.onlyRect.z + 1u) >> 1u;
  let ch = (tp.onlyRect.w + 1u) >> 1u;
  if (lidx == 0u) {
    atomicStore(&wgEdgeCount, 0u);
  }
  if (lidx < 25u && cw > 0u && ch > 0u) {
    let ox = lidx % 5u;
    let oy = lidx / 5u;
    let cc = vec2i(min(vec2u(wid.x * 4u + ox, wid.y * 4u + oy), vec2u(cw - 1u, ch - 1u)));
    shVis0[lidx] = textureLoad(vis0CoarseIn, cc, 0);
    shVis1[lidx] = textureLoad(vis1CoarseIn, cc, 0);
  }
  workgroupBarrier();

  var needEdge = false;
  if (inBounds) {
    let px = tp.onlyRect.xy + lpx;
    let lx = lid.x >> 1u;
    let ly = lid.y >> 1u;
    let idx00 = ly * 5u + lx;
    if ((lpx.x & 1u) == 0u && (lpx.y & 1u) == 0u) {
      textureStore(vis0Out, vec2i(px), shVis0[idx00]);
      textureStore(vis1Out, vec2i(px), shVis1[idx00]);
    } else {
      let cx = lpx.x >> 1u;
      let cy = lpx.y >> 1u;
      var resolved = false;
      if (cx + 1u < cw && cy + 1u < ch) {
        let v00 = shVis0[idx00];
        let v10 = shVis0[idx00 + 1u];
        let v01 = shVis0[idx00 + 5u];
        let v11 = shVis0[idx00 + 6u];

        let maskAll = (v00.w & v10.w & v01.w & v11.w);
        let maskAny = (v00.w | v10.w | v01.w | v11.w);
        let allHit = ((maskAll >> 23u) & 1u) != 0u;
        let anyPane = ((maskAny >> 24u) & 1u) != 0u;
        let anyFine = (maskAny & 64u) != 0u;

        // Defer beamMinAt(px) (4 beamIn textureLoads) until after checking workgroup-cached coarse vis0 (#1597).
        if (!allHit) {
          if (tp.beamFull.z != 0u && beamMinAt(px) >= 1e29) {
            let rd = visRay(px);
            textureStore(vis0Out, vec2i(px), vec4u(0u, 0u, 0u, 0u));
            textureStore(vis1Out, vec2i(px), vec4f(-1.0, -1.0, 0.0, visWVal(-1.0, rd)));
            resolved = true;
          }
        } else if (!anyPane && !anyFine) {
          let f00 = (v00.w >> 20u) & 7u;
          let f10 = (v10.w >> 20u) & 7u;
          let f01 = (v01.w >> 20u) & 7u;
          let f11 = (v11.w >> 20u) & 7u;
          let l00 = (v00.w >> 16u) & 15u;
          let l10 = (v10.w >> 16u) & 15u;
          let l01 = (v01.w >> 16u) & 15u;
          let l11 = (v11.w >> 16u) & 15u;

          let allFoliageL0 = l00 == 0u && l10 == 0u && l01 == 0u && l11 == 0u
            && ((v00.w & 15u) == 13u) && ((v10.w & 15u) == 13u) && ((v01.w & 15u) == 13u) && ((v11.w & 15u) == 13u);
          if (USE_FOLIAGE_WARP && allFoliageL0 && windU.foliageParams.x > 0.01) {
            let t00 = shVis1[idx00].x;
            let t10 = shVis1[idx00 + 1u].x;
            let t01 = shVis1[idx00 + 5u].x;
            let t11 = shVis1[idx00 + 6u].x;
            let minT4 = min(min(t00, t10), min(t01, t11));
            let maxT4 = max(max(t00, t10), max(t01, t11));
            // Smooth interior canopy quads within the foliage warp range interpolate depth & packed foliage metadata;
            // direct textureStore avoids duplicating roadHit/wallHit/upperWindowPlane inside cs_vis_flat (#1597).
            if (maxT4 < windU.foliageParams.y && maxT4 - minT4 < 4.5) {
              let rd = visRay(px);
              let fx = f32(px.x & 1u) * 0.5;
              let fy = f32(px.y & 1u) * 0.5;
              let tInterp = mix(mix(t00, t10, fx), mix(t01, t11, fx), fy);
              let pickC0 = select(v00, v10, (px.x & 1u) != 0u);
              let pickC1 = select(v01, v11, (px.x & 1u) != 0u);
              let pickV0 = select(pickC0, pickC1, (px.y & 1u) != 0u);
              let pickM0 = select(shVis1[idx00].z, shVis1[idx00 + 1u].z, (px.x & 1u) != 0u);
              let pickM1 = select(shVis1[idx00 + 5u].z, shVis1[idx00 + 6u].z, (px.x & 1u) != 0u);
              let pickMeta = select(pickM0, pickM1, (px.y & 1u) != 0u);
              work = 1u;
              textureStore(vis0Out, vec2i(px), vec4u(pickV0.xyz, packVis0W(pickV0.w & 0xffffu, 0u, (pickV0.w >> 20u) & 7u, true, false, 0u)));
              textureStore(vis1Out, vec2i(px), vec4f(tInterp, -1.0, select(0.0, pickMeta, pickMeta > 0.0), visWVal(tInterp, rd)));
              resolved = true;
            }
          }
          if (!resolved && f00 != 0u && f00 == f10 && f00 == f01 && f00 == f11 && l00 == l10 && l00 == l01 && l00 == l11) {
            let t00 = shVis1[idx00].x;
            let t10 = shVis1[idx00 + 1u].x;
            let t01 = shVis1[idx00 + 5u].x;
            let t11 = shVis1[idx00 + 6u].x;
            let glassBlocked = MIRRORS && l00 <= 1u && (((v00.w & 15u) == 11u) || ((v10.w & 15u) == 11u) || ((v01.w & 15u) == 11u) || ((v11.w & 15u) == 11u));
            let axis = (f00 - 1u) >> 1u;
            let g00 = bitcast<vec3i>(v00.xyz);
            let g10 = bitcast<vec3i>(v10.xyz);
            let g01 = bitcast<vec3i>(v01.xyz);
            let g11 = bitcast<vec3i>(v11.xyz);
            let p00 = select(select(g00.z, g00.y, axis == 1u), g00.x, axis == 0u);
            let p10 = select(select(g10.z, g10.y, axis == 1u), g10.x, axis == 0u);
            let p01 = select(select(g01.z, g01.y, axis == 1u), g01.x, axis == 0u);
            let p11 = select(select(g11.z, g11.y, axis == 1u), g11.x, axis == 0u);

            if (!glassBlocked && p00 == p10 && p00 == p01 && p00 == p11) {
              let rd = visRay(px);
              ${behind ? `let toward = dot(rd, g.starts.xyz);
              let begins = select(0.0, max(0.0, (g.starts.w - dot(g.eye, g.starts.xyz)) / toward), toward != 0.0);` : 'let begins = 0.0;'}
              let n = unpackFace(f00);
              let rdAx = select(select(rd.z, rd.y, axis == 1u), rd.x, axis == 0u);
              if (dot(rd, n) < -1e-4 && abs(rdAx) > 1e-4) {
                let lv = g.level[l00];
                let eyeAx = select(select(g.eye.z, g.eye.y, axis == 1u), g.eye.x, axis == 0u);
                let bMinAx = select(select(lv.boxMin.z, lv.boxMin.y, axis == 1u), lv.boxMin.x, axis == 0u);
                let cCellAx = select(select(lv.cells.z, lv.cells.y, axis == 1u), lv.cells.x, axis == 0u);
                let localPlane = p00 - cCellAx;
                let planeW = bMinAx + (f32(localPlane) + select(0.0, 1.0, (f00 & 1u) != 0u)) / lv.scale;
                let tPlane = (planeW - eyeAx) / rdAx;
                let minT4 = min(min(t00, t10), min(t01, t11));
                let maxT4 = max(max(t00, t10), max(t01, t11));
                if (tPlane > begins && tPlane >= minT4 * 0.99 - 0.05 && tPlane <= maxT4 * 1.01 + 0.05) {
                  let slopeSlack = 4.5 * max(maxT4 - minT4, 0.0);
                  let coneSlack = max(4.0 / lv.scale, 8.0 * g.pixel * max(g.detail, 1.0) * tPlane);
                  let width = g.pixel * g.detail * tPlane * lv.scale;
                  var ok = width <= 3.5;
                  if (ok && tp.beamFull.z != 0u) {
                    ok = beamMinAt(px) >= minT4 - slopeSlack - coneSlack;
                  }
                  let pHit = g.eye + rd * tPlane;
                  if (ok && l00 > 0u) {
                    let lvPrev = g.level[l00 - 1u];
                    let qPrev = (pHit - lvPrev.boxMin) * lvPrev.scale;
                    if (all(qPrev >= vec3f(-1.0)) && all(qPrev < lvPrev.boxSize + vec3f(1.0))) {
                      ok = false;
                    }
                  }
                  if (ok && FAR_MODEL && looks.far.w > 0.0) {
                    let pFar = g.eye + rd * (tPlane + 0.25 * (0.002 / lv.scale));
                    let baseReach = select(reachAt(pFar, looks.far.w, looks.wedge, looks.bear, looks.keep0, looks.keep1), looks.far.w, (g.flags & 256u) != 0u);
                    let farMargin = select(0.0, min(250.0, baseReach * 0.05), baseReach >= 500.0 && (g.flags & (64u | 256u)) == 0u);
                    if (tPlane > baseReach - farMargin && farHeld(pFar) && !edited(pFar)) {
                      ok = false;
                    }
                  }
                  if (ok) {
                    let qHit = (pHit - lv.boxMin) * lv.scale;
                    var localCell = vec3i(floor(qHit));
                    if (axis == 0u) { localCell.x = localPlane; }
                    else if (axis == 1u) { localCell.y = localPlane; }
                    else { localCell.z = localPlane; }
                    let frontCell = localCell + vec3i(n);
                    let boxI = vec3i(lv.boxSize);
                    if (all(localCell >= vec3i(0)) && all(localCell < boxI) && all(frontCell >= vec3i(0)) && all(frontCell < boxI)) {
                      let hitKind = kindExactAt(localCell, l00);
                      if (hitKind != 0u && (hitKind & 64u) == 0u && !(MIRRORS && (hitKind & 15u) == 11u && l00 <= 1u) && !solidAt(frontCell, l00)) {
                        work = 1u;
                        let flatMeta = select(0.0, shVis1[idx00].z, USE_FOLIAGE_WARP && (hitKind & 15u) == 13u && l00 == 0u);
                        storeOpaque(vec2i(px), rd, localCell + lv.cells, l00, hitKind, f00, tPlane, flatMeta);
                        resolved = true;
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
      if (!resolved) {
        needEdge = true;
      }
    }
  }

  var localSlot = 0u;
  if (needEdge) {
    localSlot = atomicAdd(&wgEdgeCount, 1u);
  }
  workgroupBarrier();

  if (lidx == 0u) {
    let n = atomicLoad(&wgEdgeCount);
    if (n > 0u) {
      let base = atomicAdd(&edgeArgsRW.count, n);
      wgBase = base;
      // 2D indirect grid (wgX <= 32768, wgY = ceil(totalWg / 32768)): stays within WebGPU's 65535 per-dimension
      // workgroup limit on ultrawide/4K canvases above 5.59 MP (e.g. 3840x2160 = 97,200 edge wgs), where 1D wgX > 65535 silently no-ops (#704).
      let totalWg = (base + n + 63u) >> 6u;
      if (totalWg <= EDGE_WG_X) {
        atomicMax(&edgeArgsRW.wgX, totalWg);
      } else {
        atomicMax(&edgeArgsRW.wgX, EDGE_WG_X);
        atomicMax(&edgeArgsRW.wgY, (totalWg + EDGE_WG_X - 1u) >> 15u);
      }
    } else {
      wgBase = 0u;
    }
  }
  workgroupBarrier();

  if (needEdge) {
    let px = tp.onlyRect.xy + lpx;
    let outIdx = wgBase + localSlot;
    if (outIdx < arrayLength(&edgeListRW)) {
      edgeListRW[outIdx] = (px.x & 0xffffu) | ((px.y & 0xffffu) << 16u);
    }
  }
}

// Stage 3: Indirect compacted edge pass — only full warps of silhouette/edge pixels run tracePixel().
@compute @workgroup_size(64, 1, 1)
fn cs_vis_edges(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.y * (EDGE_WG_X * 64u) + gid.x;
  if (idx >= edgeArgsRO.count) { return; }
  let packed = edgeListRO[idx];
  let px = vec2u(packed & 0xffffu, packed >> 16u);
  tracePixel(px, vec2i(px));
}
`
}

/**
 * Generates Pass 1 analytic Studio Podium visibility compute shader WGSL (#584, #630).
 * Replaces cs_beam + 3D octree cs_vis when rendering the pure flat studio floor (engine/core/src/podium.rs)
 * with an exact closed-form plane intersection at world y = 256.0 (FLOOR_Y = 255) and identical
 * turntable / ring / tick material classification.
 */
export function visPodiumCode(deps: Pick<TraceCodeDeps, 'GLOBALS'>): string {
  return /* wgsl */ `
${deps.GLOBALS}
${TRACE_PARAMS_WGSL}
${VIS_PACK_WGSL}

@group(0) @binding(0) var<uniform> g: Globals;
@group(1) @binding(0) var<uniform> tp: TraceParams;
@group(1) @binding(2) var vis0Out: texture_storage_2d<rgba32uint, write>;
@group(1) @binding(3) var vis1Out: texture_storage_2d<rgba32float, write>;

const PODIUM_FLOOR_Y: i32 = 255;
const PODIUM_TOP_Y: f32 = 256.0;
const PODIUM_TURNTABLE_R: i32 = 65;
const PODIUM_RING_INNER_R: i32 = 62;
const PODIUM_OUTER_FLOOR_KIND: u32 = 2825u;
const PODIUM_TURNTABLE_KIND: u32 = 3081u;
const PODIUM_RING_KIND: u32 = 1676u;
const PODIUM_TICK_KIND: u32 = 2313u;

fn podiumVisWVal(t: f32, rd: vec3f) -> f32 {
  if ((g.flags & 12u) != 0u) { return select(1.0, 0.0, t < 0.0); }
  if (t < 0.0) { return 0.0; }
  return clamp(1.0 / max(t * dot(rd, g.forward), 1.0), 0.0, 1.0);
}

fn podiumSurfaceKind(x: i32, z: i32) -> u32 {
  if (abs(x) > PODIUM_TURNTABLE_R || abs(z) > PODIUM_TURNTABLE_R) {
    return PODIUM_OUTER_FLOOR_KIND;
  }
  let r2 = x * x + z * z;
  if (r2 > PODIUM_TURNTABLE_R * PODIUM_TURNTABLE_R) {
    return PODIUM_OUTER_FLOOR_KIND;
  }
  if (r2 >= PODIUM_RING_INNER_R * PODIUM_RING_INNER_R) {
    return PODIUM_RING_KIND;
  }
  if ((x == 0 && (z % 10) == 0) || (z == 0 && (x % 10) == 0) || (abs(x) <= 1 && abs(z) <= 1)) {
    return PODIUM_TICK_KIND;
  }
  return PODIUM_TURNTABLE_KIND;
}

@compute @workgroup_size(8, 8)
fn cs_vis_podium(@builtin(global_invocation_id) gid: vec3u) {
  let px = tp.onlyRect.xy + gid.xy;
  if (px.x >= tp.onlyRect.x + tp.onlyRect.z || px.y >= tp.onlyRect.y + tp.onlyRect.w) { return; }
  let at = vec2f(px) + vec2f(0.5) + tp.jitter.xy;
  let uv = (at / g.res) * 2.0 - 1.0;
  let rawRd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  let rd = select(rawRd, vec3f(0.00001), abs(rawRd) < vec3f(0.00001));
  let dy = (PODIUM_TOP_Y + g.sea) - g.eye.y;
  if (rd.y >= 0.0 || dy >= 0.0) {
    textureStore(vis0Out, vec2i(px), vec4u(0u, 0u, 0u, 0u));
    textureStore(vis1Out, vec2i(px), vec4f(-1.0, -1.0, 0.0, podiumVisWVal(-1.0, rd)));
    return;
  }
  let t = dy / rd.y;
  let hitWorldXZ = (g.eye.xz + rd.xz * t) + vec2f(g.fog.w, g.fogTint.a);
  if (tp.jitter.z > 0.0 && length(hitWorldXZ) > tp.jitter.z) {
    textureStore(vis0Out, vec2i(px), vec4u(0u, 0u, 0u, 0u));
    textureStore(vis1Out, vec2i(px), vec4f(-1.0, -1.0, 0.0, podiumVisWVal(-1.0, rd)));
    return;
  }
  let cx = i32(clamp(floor(hitWorldXZ.x), -1e7, 1e7));
  let cz = i32(clamp(floor(hitWorldXZ.y), -1e7, 1e7));
  let kind = podiumSurfaceKind(cx, cz);
  let level = select(0u, 1u, g.levels > 1u);
  let hitCell = select(vec3i(cx, PODIUM_FLOOR_Y, cz), vec3i(cx >> 1u, PODIUM_FLOOR_Y >> 1u, cz >> 1u), level == 1u);
  let w = packVis0W(kind, level, 3u, true, false, 0u);
  textureStore(vis0Out, vec2i(px), vec4u(bitcast<vec3u>(hitCell), w));
  textureStore(vis1Out, vec2i(px), vec4f(t, -1.0, 0.0, podiumVisWVal(t, rd)));
}
`
}

/**
 * Generates the shared half-res G-Buffer pass (`vs` + `fs_half_gbuf`) consumed by live Voxel GI
 * and ReSTIR-DI right after Pass 1 (`cs_vis`) and before Pass 2 (`march-shade.ts`).
 * Outputs half-res depth (reversed-Z `depth32float`), world normal + linearZ (`rgba16float`), analytic motion
 * vectors (`rg16float`, `prevUV - jitUV`), surface material (`rgba8unorm`: rough, metal, wetSurf, surfTag),
 * and linear surface albedo (`rgba8unorm`: baseAlbedo.rgb, surfTag).
 */
export function halfGbufCode(deps: Pick<TraceCodeDeps, 'GLOBALS' | 'LIT_LETTERS' | 'EDITS'>): string {
  return /* wgsl */ `
${deps.GLOBALS}
${VIS_PACK_WGSL}
${VIS_SURF_TAG_WGSL}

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
}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<uniform> looks: Looks;
@group(1) @binding(0) var<uniform> shadeExtra: ShadeExtra;
@group(1) @binding(1) var vis0Tex: texture_2d<u32>;
@group(1) @binding(2) var vis1Tex: texture_2d<f32>;

const NEAR = 1.0;
const FAR = 100000.0;

struct HalfGbufOut {
  @location(0) geom: vec4f,
  @location(1) velocity: vec2f,
  @location(2) material: vec4f,
  @location(3) albedo: vec4f,
  @builtin(frag_depth) depth: f32,
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}

@fragment fn fs_half_gbuf(@builtin(position) at: vec4f) -> HalfGbufOut {
  let hpx = vec2i(at.xy);
  let maxFull = max(vec2i(g.res) - vec2i(1), vec2i(0));
  let fpx = clamp(hpx * 2, vec2i(0), maxFull);
  let v1 = textureLoad(vis1Tex, fpx, 0);
  if (v1.x < 0.0) {
    return HalfGbufOut(vec4f(0.0), vec2f(0.0), vec4f(0.9, 0.0, 0.0, 0.0), vec4f(1.0, 1.0, 1.0, 0.0), 0.0);
  }
  let jitUV = (vec2f(fpx) + vec2f(0.5) + shadeExtra.jitter.xy) / g.res;
  let uv = jitUV * 2.0 - 1.0;
  let rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  let linZ = max(v1.x * dot(rd, g.forward), NEAR);
  let d = clamp(NEAR / linZ, 0.0, 1.0);

  let v0 = textureLoad(vis0Tex, fpx, 0);
  let kind = v0.w & 0xffffu;
  let stuff = kind & 15u;
  let ci = (kind >> 8u) & 255u;
  var n = surfaceNormal(v0.w, v1.z);
  if (dot(n, n) < 0.5) { n = -rd; }
  if (abs(n.y) < 0.5) {
    if (stuff == 1u || stuff == 3u || stuff == 4u || stuff == 6u) {
      n = vec3f(0.0, 1.0, 0.0);
    } else if (stuff == 7u && fpx.y > 0) {
      let above = textureLoad(vis0Tex, vec2i(fpx.x, fpx.y - 1), 0);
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
  var baseAlb = m.colour;
  if (ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u)) { baseAlb = looks.palette[ci].rgb${STYLE_C ? ` * ${styleCWallWgsl('stuff', 'ci')}` : ''}; }
  baseAlb = clamp(baseAlb, vec3f(0.04), vec3f(1.0));
  return HalfGbufOut(vec4f(n, min(linZ, 65000.0)), vel, vec4f(surfRough, surfMet, wetSurf, surfTagNorm), vec4f(baseAlb, surfTagNorm), d);
}
`
}

/**
 * Generates Voxelwright's real 64-tree voxel occlusion snippet for `restir.ts`'s `occlusionWgsl` hook.
 * Binds `march.ts`'s `beamLayout0` (`@group(1)`: `g`, `pool`, `top`) and traces a bounded 64-tree DDA
 * shadow ray (`traceShadowRay(origin, dir, maxDist) -> f32`) skipping glass (11) and lamp housings (15)
 * while blocking light cleanly on buildings, walls, and solid terrain.
 */
export function restirOcclusionWgsl(world: World, deps: Pick<TraceCodeDeps, 'GLOBALS'>): string {
  return /* wgsl */ `
${deps.GLOBALS}

@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var<storage, read> pool: array<u32>;
@group(1) @binding(2) var<storage, read> top: array<u32>;

${treeCommonWgsl(world)}

fn traceShadowRay(ro: vec3f, rdIn: vec3f, maxDist: f32) -> f32 {
  if (maxDist <= 0.5) { return 1.0; }
  let rd = select(rdIn, vec3f(0.00001), abs(rdIn) < vec3f(0.00001));
  let inv = 1.0 / rd;
  let ahead = max(sign(rd), vec3f(0.0));
  let toward = vec3i(sign(rd));
  var t = 0.0;
  var L = 0u;
  var have = 0u;
  var held = vec3i(0);
  var supAt = 0xffffffffu;
  var supLo = 0u; var supHi = 0u;
  var entry = 0u; var rootLo = 0u; var rootHi = 0u; var rootChild = 0u;
  var midLo = 0u; var midHi = 0u; var midChild = 0u;
  var leafLo = 0u; var leafHi = 0u; var leafChild = 0u;
  var lv: Level;
  var q0 = vec3f(0.0);
  var k = vec3f(0.0);
  var eps = 0.0;
  var leaveAt = 0.0;
  var last = vec3i(0);
  var fresh = true;

  let maxL = min(g.levels, 3u);
  for (var i = 0u; i < 32u; i++) {
    if (t >= maxDist) { return 1.0; }
    if (fresh) {
      if (L >= maxL) { return 1.0; }
      lv = g.level[L];
      q0 = (ro - lv.boxMin) * lv.scale;
      k = inv / lv.scale;
      eps = 0.004 / lv.scale;
      last = vec3i(lv.boxSize) - 1;
      let a = -q0 * k;
      let b = (lv.boxSize - q0) * k;
      let nearT = min(a, b);
      let farT = max(a, b);
      let comeAt = max(nearT.x, max(nearT.y, nearT.z));
      leaveAt = min(min(farT.x, min(farT.y, farT.z)), maxDist);
      if (rd.y > 0.0) { leaveAt = min(leaveAt, (lv.roof - ro.y) * inv.y); }
      have = 0u;
      supAt = 0xffffffffu;
      fresh = false;
      if (comeAt > t || leaveAt <= t) { L += 1u; fresh = true; continue; }
      if (rd.y < 0.0 && ro.y + rd.y * t > lv.roof) { t = min((lv.roof - ro.y) * inv.y, leaveAt) + eps; }
    }
    if (t >= leaveAt) {
      if (leaveAt >= maxDist - eps) { return 1.0; }
      L += 1u;
      fresh = true;
      continue;
    }
    let q = q0 + rd * (t * lv.scale);
    let c = clamp(vec3i(floor(q)), vec3i(0), last);
    let moved = c ^ held;
    let apart = u32(moved.x | moved.y | moved.z);
    if (apart >= 64u) { have = 0u; } else if (apart >= 16u) { have = min(have, 1u); } else if (apart >= 4u) { have = min(have, 2u); }
    held = c;
    var size = 0;
    var low = c;
    var kind = 0u;
    var skip = -1.0;

    if (have == 0u) {
      let kSec = c >> vec3u(6u);
      let w = (vec3u(kSec) + lv.wrap) & (GRID - 1u);
      let base = L * STRIDE;
      let sup = w >> vec3u(2u);
      let roofTop = f32(bitcast<i32>(top[base + ROOFS + w.x + GRID.x * w.z]) - lv.cells.y);
      if (q.y > roofTop) {
        let o = ((vec2f(kSec.xz * 64) + ahead.xz * 64.0) - q0.xz) * k.xz;
        let leave = min(o.x, o.y);
        if (q0.y + rd.y * (leave * lv.scale) > roofTop) {
          t = min(max(leave, t), leaveAt) + eps;
          continue;
        }
        let down = (roofTop - q0.y) * k.y;
        if (down > t) { t = min(down, leaveAt) + eps; continue; }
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
          kind = entry & 0xffffu;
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
          } else {
            rootLo = pool[entry]; rootHi = pool[entry + 1u]; rootChild = entry + (child & 0xfffffu);
            have = 1u;
            if (enter > t) { skip = enter; }
          }
        }
      }
    }
    if (have == 1u && skip < 0.0 && size == 0) {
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
        } else if ((info & UNIFORM) != 0u) {
          kind = info & 0xffffu;
          size = 16;
          low = kMid * 16;
        } else {
          midLo = pool[node]; midHi = pool[node + 1u]; midChild = entry + (child & 0xfffffu);
          have = 2u;
          if (enter > t) { skip = enter; }
        }
      }
    }
    if (have == 2u && skip < 0.0 && size == 0 && kind == 0u) {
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
        } else if ((info & UNIFORM) != 0u) {
          kind = info & 0xffffu;
          size = 4;
          low = kLeaf * 4;
        } else {
          leafLo = pool[node]; leafHi = pool[node + 1u]; leafChild = entry + pool[node + 2u];
          have = 3u;
          if (enter > t) { skip = enter; }
        }
      }
    }
    if (skip >= 0.0) {
      t = skip + eps;
      continue;
    }
    if (have == 3u && size == 0 && kind == 0u) {
      var cell = c;
      let leaf = c >> vec3u(2u);
      var side = ((vec3f(cell) + ahead) - q0) * k;
      let each = abs(k);
      loop {
        if (t >= maxDist) { return 1.0; }
        let cc = vec3u(cell) & vec3u(3u);
        let bit = cc.x + 4u * cc.z + 16u * cc.y;
        if (has(leafLo, leafHi, bit)) {
          let nth = before(leafLo, leafHi, bit);
          let kCell = (pool[leafChild + (nth >> 1u)] >> (16u * (nth & 1u))) & 0xffffu;
          let st = kCell & 15u;
          if (st != 0u && st != 11u && st != 15u) { return 0.0; }
        }
        if (side.x <= side.y && side.x <= side.z) {
          t = side.x; side.x += each.x; cell.x += toward.x;
        } else if (side.y <= side.z) {
          t = side.y; side.y += each.y; cell.y += toward.y;
        } else {
          t = side.z; side.z += each.z; cell.z += toward.z;
        }
        if (any((cell >> vec3u(2u)) != leaf)) { break; }
      }
      t += eps;
      continue;
    }
    if (kind != 0u) {
      let st = kind & 15u;
      if (st != 11u && st != 15u) { return 0.0; }
    }
    let out = ((vec3f(low) + ahead * f32(size)) - q0) * k;
    let next = min(out.x, min(out.y, out.z));
    t = min(max(next, t), leaveAt) + eps;
  }
  return 1.0;
}
`
}

/**
 * Generates the post-overlay velocity patch pass (`vs` + `fs_patch_vel`) that runs right before
 * `taa.resolve()` when TAA is active:
 *   - Any dynamic overlay pixel written to `to.depth` in front of static world (`march` + `far`)
 *     — moving cars, wheels, pedestrians, flying airplane + tow banner, debris, animated water,
 *     or unjittered billboards — writes `(2.0, 2.0)` to `velocity` so TAA reconstructs it cleanly
 *     with zero temporal smearing or ghosting.
 *   - Static `farModel` skyline pixels (`farInvZ > 0` and closer than marched cells) get exact 3D
 *     camera reprojection motion vectors (`prevUV - curUV`) so moving cameras keep far towers crisp.
 *   - Static marched world and sky pixels execute `discard` and keep their exact unjittered velocity.
 */
export function patchVelocityCode(deps: Pick<TraceCodeDeps, 'GLOBALS'>): string {
  return /* wgsl */ `
${deps.GLOBALS}
struct ShadeExtra {
  prevViewProj: mat4x4f,
  info: vec4f,
  jitter: vec4f,
  gtaoInfo: vec4f,
}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<uniform> shadeExtra: ShadeExtra;
@group(0) @binding(2) var vis1Tex: texture_2d<f32>;
@group(0) @binding(3) var sceneDepth: texture_depth_2d;
@group(0) @binding(4) var farDepth: texture_depth_2d;

const NEAR = 1.0;
const FAR = 100000.0;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}

@fragment fn fs_patch_vel(@builtin(position) at: vec4f) -> @location(0) vec2f {
  let px = vec2i(at.xy);
  var visT = textureLoad(vis1Tex, px, 0).x;
  let jitUV = (at.xy + shadeExtra.jitter.xy) / g.res;
  let uv = jitUV * 2.0 - 1.0;
  let rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  if ((g.flags & 128u) != 0u && visT < 0.0 && rd.y > 0.0) {
    visT = max((g.sea - g.eye.y) / rd.y, 0.0);
  }
  var marchD = 0.0;
  if (visT >= 0.0) {
    marchD = clamp(NEAR / max(visT * dot(rd, g.forward), NEAR), 0.0, 1.0);
  }
  let fdDim = vec2i(textureDimensions(farDepth, 0));
  var farInvZ = 0.0;
  if (fdDim.x > 1 && px.x < fdDim.x && px.y < fdDim.y) {
    farInvZ = textureLoad(farDepth, px, 0);
  }
  let staticD = max(marchD, farInvZ);
  let finalD = textureLoad(sceneDepth, px, 0);

  if (finalD > staticD + max(1e-7, staticD * 1e-4)) {
    return vec2f(2.0, 2.0);
  }

  if (farInvZ > 0.0 && farInvZ > marchD) {
    if (shadeExtra.info.x < 0.5) { return vec2f(0.0); }
    let curUV = at.xy / g.res;
    let ndc = curUV * 2.0 - 1.0;
    let ray = g.forward + g.right * (ndc.x * g.tanHalf * g.aspect) - g.up * (ndc.y * g.tanHalf);
    let worldPos = g.eye + ray / farInvZ;
    let prevClip = shadeExtra.prevViewProj * vec4f(worldPos, 1.0);
    if (prevClip.w <= 1e-4) { return vec2f(2.0, 2.0); }
    let prevNdc = prevClip.xy / prevClip.w;
    let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
    return prevUV - curUV;
  }

  discard;
  return vec2f(0.0);
}
`
}

/**
 * Shared WGSL helpers for physically dry rain shadows (vertical 64-tree sky visibility),
 * world-locked rainwater puddles + animated concentric raindrop ripples on upward horizontal faces (`faceIdx == 3`),
 * and 2x2 Bayer / R2-rotated GGX microfacet reflection lobe sampling (#601).
 * Shared between `reflCode` (`march-trace.ts`) and `shadeCode` (`march-shade.ts`) so one rule owns both paths.
 */
export const SKY_COLUMN = /* wgsl */ `
fn verticalSkyColumn(p: vec3f, level0: u32) -> f32 {
  var vis = 1.0;
  var L = level0;
  let maxL = min(g.levels, 3u);
  var yOff = 0.25 / g.level[min(level0, g.levels - 1u)].scale;
  for (var iter = 0u; iter < 28u; iter++) {
    if (L >= maxL || yOff >= 320.0) { break; }
    let lvScale = g.level[L].scale;
    let lvBoxMin = g.level[L].boxMin;
    let pTest = vec3f(p.x, p.y + yOff, p.z);
    let q = (pTest - lvBoxMin) * lvScale;
    let c = vec3i(floor(q));
    if (any(c < vec3i(0)) || any(c >= vec3i(g.level[L].boxSize))) {
      L += 1u;
      continue;
    }
    let kSec = c >> vec3u(6u);
    let w = (vec3u(kSec) + g.level[L].wrap) & (GRID - 1u);
    let base = L * STRIDE;
    let roofTop = bitcast<i32>(top[base + ROOFS + w.x + GRID.x * w.z]) - g.level[L].cells.y;
    if (c.y >= roofTop) {
      L += 1u;
      continue;
    }
    let sup = w >> vec3u(2u);
    let at = base + SLOTS + 2u * (sup.x + (GRID.x >> 2u) * (sup.z + (GRID.z >> 2u) * sup.y));
    let supLo = top[at];
    let supHi = top[at + 1u];
    var nextCellY = (kSec.y + 1) * 64;
    if ((supLo | supHi) == 0u) {
      let supY = (kSec.y - i32(w.y & 3u) + 4) * 64;
      nextCellY = max(nextCellY, supY);
    } else if (has(supLo, supHi, (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) {
      let entry = top[base + w.x + GRID.x * (w.z + GRID.z * w.y)];
      if ((entry & UNIFORM) != 0u) {
        let st = entry & 15u;
        if (st != 0u) {
          if (st == 13u) { vis = min(vis, 0.18); }
          else { vis = 0.0; break; }
        }
      } else {
        let rootLo = pool[entry];
        let rootHi = pool[entry + 1u];
        let rootChild = entry + (pool[entry + 2u] & 0xfffffu);
        let kMid = c >> vec3u(4u);
        let cm = vec3u(kMid) & vec3u(3u);
        let mbit = cm.x + 4u * cm.z + 16u * cm.y;
        nextCellY = (kMid.y + 1) * 16;
        if (has(rootLo, rootHi, mbit)) {
          let mNode = rootChild + 4u * before(rootLo, rootHi, mbit);
          let mInfo = pool[mNode + 3u];
          if ((mInfo & UNIFORM) != 0u) {
            let st = mInfo & 15u;
            if (st != 0u) {
              if (st == 13u) { vis = min(vis, 0.18); }
              else { vis = 0.0; break; }
            }
          } else {
            let midLo = pool[mNode];
            let midHi = pool[mNode + 1u];
            let midChild = entry + (pool[mNode + 2u] & 0xfffffu);
            let kLeaf = c >> vec3u(2u);
            let cl = vec3u(kLeaf) & vec3u(3u);
            let lbit = cl.x + 4u * cl.z + 16u * cl.y;
            nextCellY = (kLeaf.y + 1) * 4;
            if (has(midLo, midHi, lbit)) {
              let lNode = midChild + 4u * before(midLo, midHi, lbit);
              let lInfo = pool[lNode + 3u];
              if ((lInfo & UNIFORM) != 0u) {
                let st = lInfo & 15u;
                if (st != 0u) {
                  if (st == 13u) { vis = min(vis, 0.18); }
                  else { vis = 0.0; break; }
                }
              } else {
                let leafLo = pool[lNode];
                let leafHi = pool[lNode + 1u];
                let leafKinds = entry + pool[lNode + 2u];
                let ccx = u32(c.x) & 3u;
                let ccz = u32(c.z) & 3u;
                var hitSolid = false;
                for (var cy = u32(c.y) & 3u; cy < 4u; cy++) {
                  let cbit = ccx + 4u * ccz + 16u * cy;
                  if (has(leafLo, leafHi, cbit)) {
                    let nth = before(leafLo, leafHi, cbit);
                    let kv = (pool[leafKinds + (nth >> 1u)] >> (16u * (nth & 1u))) & 0xffffu;
                    let st = kv & 15u;
                    if (st == 13u) { vis = min(vis, 0.18); }
                    else if (st != 0u) { vis = 0.0; hitSolid = true; break; }
                  }
                }
                if (hitSolid) { break; }
              }
            }
          }
        }
      }
    }
    let invScale = 1.0 / lvScale;
    let jumpOff = (f32(nextCellY) * invScale + lvBoxMin.y) - p.y + 0.02 * invScale;
    yOff = max(yOff + invScale, jumpOff);
  }
  return vis;
}

`

export const RAIN_PUDDLE_WGSL = SKY_COLUMN + ROAD_WATER + /* wgsl */ `
// Vertical sky openness with 15 cm inward rain-splash edge feather under overhang lips (fast O(1) exit on open streets).
fn rainSkyVisibility(p: vec3f, level: u32, packed: u32) -> f32 {
  // At an awning, a hard 10 cm shadow cuts square holes into a continuous
  // reflection. Interpolate four sky columns on a world-aligned splash
  // footprint. The 40 cm spacing divides a sector, including after a rebase.
  if (asphWetPaving(packed)) {
    let spacing = 4.0 * ROAD_UNIT;
    let uv = p.xz / spacing - 0.5;
    let f = fract(uv);
    var visibility = 0.0;
    for (var i = 0u; i < 4u; i++) {
      let corner = vec2f(f32(i & 1u), f32(i >> 1u));
      let w = mix(1.0 - f, f, corner);
      let d = (corner - f) * spacing;
      visibility += w.x * w.y * verticalSkyColumn(p + vec3f(d.x, 0.0, d.y), level);
    }
    return visibility;
  }
  let center = verticalSkyColumn(p, level);
  if ((packed & 15u) == 6u) { return center; }
  if (center >= 0.99) { return 1.0; }
  let stepXZ = 1.6 / g.level[min(level, g.levels - 1u)].scale;
  let sx = max(verticalSkyColumn(p + vec3f(stepXZ, 0.0, 0.0), level), verticalSkyColumn(p - vec3f(stepXZ, 0.0, 0.0), level));
  let sz = max(verticalSkyColumn(p + vec3f(0.0, 0.0, stepXZ), level), verticalSkyColumn(p - vec3f(0.0, 0.0, stepXZ), level));
  return clamp(center * 0.72 + max(sx, sz) * 0.28, 0.0, 1.0);
}

fn surfaceWater(p: vec3f, level: u32, packed: u32, checkRainSky: bool) -> vec2f {
  var water = vec2f(g.weather.y, 0.0);
  if ((packed & 15u) == 6u && shadeExtra.skyReflect.w > 0.0) { water = roadWaterAt(p); }
  if (checkRainSky && water.x > 0.01) { water.x *= rainSkyVisibility(p, level, packed); }
  return water;
}

// The trace and its roughness classifier must agree on pool edges.
// Leave exposed binder between the deep spots in a soaked street.
fn puddleCover(p: vec3f, stuff: u32, retention: f32, wet: f32) -> f32 {
  let low = noise2(p.xz * 0.023 + shadeExtra.patPuddle.xy);
  let mid = noise2(p.xz * 0.071 + shadeExtra.patPuddle.zw);
  let field = low * 0.68 + mid * 0.32 + retention;
  let bias = select(0.0, 0.12, stuff == 6u && shadeExtra.skyReflect.w > 0.0);
  let depth = smoothstep(0.52 - 0.16 * wet, 0.64 - 0.12 * wet, field - bias);
  return depth * smoothstep(0.04, 0.26, wet) * select(0.58, 1.0, stuff == 6u || stuff == 7u);
}

struct WetPuddle { localWet: f32, puddle: f32, rippleN: vec3f }

// Evaluates physically dry rain shadows, world-locked puddles, and animated concentric raindrop ripples on faceIdx == 3.
fn evalWetPuddle(p: vec3f, n: vec3f, packed: u32, stuff: u32, localWet: f32, wide: f32, retention: f32) -> WetPuddle {
  var res = WetPuddle(0.0, 0.0, n);
  let canWet = stuff == 6u || stuff == 7u || stuff == 2u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u;
  if (g.weather.y > 0.01 && n.y > 0.5 && canWet) {
    if (localWet > 0.01) {
      let puddle = puddleCover(p, stuff, retention, localWet);
      var outN = n;
      let microWet = (vec2f(noise2(p.xz * 0.23 + shadeExtra.patWet.xy), noise2(p.zx * 0.29 + shadeExtra.patWet.zw)) - vec2f(0.5))
        * (0.024 * localWet * (1.0 - puddle * 0.85));
      outN = vec3f(outN.x + microWet.x, outN.y, outN.z + microWet.y);
      if (shadeExtra.skyReflect.w >= 0.0 && g.weather.x > 0.01 && puddle > 0.04 && localWet > 0.08 && wide > 0.65) {
        let ripFade = smoothstep(0.65, 2.2, wide) * puddle * min(g.weather.x, localWet);
        let r0 = p.xz * 0.25 + shadeExtra.patRipple.xy;
        let ci0 = vec2i(floor(r0)) & vec2i(2047);
        let cf0 = fract(r0);
        let h0a = hash2i(ci0);
        let h0b = hash2i((ci0 + vec2i(137, 293)) & vec2i(2047));
        let h0c = hash2i((ci0 + vec2i(521, 71)) & vec2i(2047));
        let age0 = fract(g.time * 1.15 + h0a);
        let off0 = cf0 - vec2f(0.32 + 0.36 * h0b, 0.32 + 0.36 * h0c);
        let dist0 = length(off0);
        let wave0 = sin((dist0 - age0 * 0.42) * 38.0) * exp(-abs(dist0 - age0 * 0.42) * 14.0)
          * (1.0 - age0) * smoothstep(0.0, 0.08, age0) * (1.0 - smoothstep(0.14, 0.32, dist0));

        let r1 = p.xz * 0.37 + shadeExtra.patRipple.zw;
        let ci1 = vec2i(floor(r1)) & vec2i(2047);
        let cf1 = fract(r1);
        let h1a = hash2i((ci1 + vec2i(409, 613)) & vec2i(2047));
        let h1b = hash2i((ci1 + vec2i(733, 191)) & vec2i(2047));
        let h1c = hash2i((ci1 + vec2i(89, 887)) & vec2i(2047));
        let age1 = fract(g.time * 1.45 + h1a);
        let off1 = cf1 - vec2f(0.32 + 0.36 * h1b, 0.32 + 0.36 * h1c);
        let dist1 = length(off1);
        let wave1 = sin((dist1 - age1 * 0.40) * 42.0) * exp(-abs(dist1 - age1 * 0.40) * 15.0)
          * (1.0 - age1) * smoothstep(0.0, 0.08, age1) * (1.0 - smoothstep(0.14, 0.32, dist1));

        let ripGrad = (off0 / max(dist0, 1e-4)) * wave0 + (off1 / max(dist1, 1e-4)) * wave1 * 0.75;
        outN = vec3f(outN.x + ripGrad.x * 0.068 * ripFade, outN.y, outN.z + ripGrad.y * 0.068 * ripFade);
      }
      res = WetPuddle(localWet, puddle, normalize(outN));
    }
  }
  return res;
}

// Spatio-temporal R2 + spatial-hash low-discrepancy GGX microfacet reflection ray sampler.
fn ggxSampleDir(rd: vec3f, n: vec3f, rough: f32, coord: vec2u, frameIdx: u32) -> vec3f {
  if (rough < 0.08) { return reflect(rd, n); }
  var h0 = (coord.x * 374761393u) ^ (coord.y * 668265263u) ^ 0x9e3779b9u;
  h0 = (h0 ^ (h0 >> 15u)) * 0x2c1b3c6du;
  let seed0 = f32((h0 ^ (h0 >> 13u)) >> 8u) / 16777216.0;
  var h1 = (coord.x * 2246822519u) ^ (coord.y * 3266489917u) ^ 0x85ebca6bu;
  h1 = (h1 ^ (h1 >> 15u)) * 0x297a2d39u;
  let seed1 = f32((h1 ^ (h1 >> 13u)) >> 8u) / 16777216.0;
  let fi = f32(frameIdx & 63u);
  let u1 = fract(seed0 + fi * 0.7548776662) * 0.80;
  let u2 = fract(seed1 + fi * 0.5698402910);
  let a = clamp(rough * rough, 0.004, 0.45);
  let a2 = a * a;
  let cosT = sqrt(clamp((1.0 - u1) / max(1.0 + (a2 - 1.0) * u1, 1e-4), 0.0, 1.0));
  let sinT = sqrt(max(1.0 - cosT * cosT, 0.0));
  let phi = 6.2831853 * u2;
  let upRef = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(n.y) > 0.9);
  let tanX = normalize(cross(upRef, n));
  let tanY = cross(n, tanX);
  let halfVec = normalize(tanX * (cos(phi) * sinT) + tanY * (sin(phi) * sinT) + n * cosT);
  var dir = reflect(rd, halfVec);
  let dn = dot(dir, n);
  if (dn < 0.04) {
    dir = normalize(dir + n * (0.04 - dn));
  }
  return dir;
}
`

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
  INLOOP: boolean
}

/**
 * Generates Pass 1.6 — Compacted Material-Split Reflection Indirect Worklist + 2x2 Bayer Temporal Rough GGX Denoiser (#601).
 * Three compute entry points sharing one module and explicit bind group layouts (zero extra VRAM when gated off on phones):
 *   1. `cs_refl_classify`: scans half-res 2x2 tiles in Bayer phase order, skips matte/sky/dry-overhang tiles, and
 *      atomically compacts reflective/mirror/rough-GGX/wet-puddle tiles into `reflListRW` + `reflArgsRW`.
 *   2. `cs_refl_trace`: `dispatchWorkgroupsIndirect(reflArgsBuf, 0)` tracing only compacted reflective tiles with
 *      exact mirror or R2-rotated GGX lobe rays and shading via `litReflect` + Hillaire `skyBasePhys`.
 *   3. `cs_refl_denoise`: 3x3 `visSurfTag` plane-ID bilateral filter + virtual reflection path (`hit.t + reflT`)
 *      temporal reprojection with plane-ID validation and variance clamping into ping-pong `reflHistOut` / `reflMetaOut`.
 */
export function reflCode(world: World, deps: ReflCodeDeps, useF16: boolean): string {
  const fine = fineCellWgsl(deps.TRIES)
  const marchedRefl = `var hit = reflMarch(ro, rd, t0, level0, most, wide, spread, rough, eyed);${
    world.options.bricks && !deps.INLOOP ? `\n  if ((hit.kind & 64u) != 0u) { hit = refine(ro, rd, hit, most, wide, spread, rough, eyed); }` : ''
  }`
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
  // x=frameIdx, y=temporalValid, z=shadowsFlag, w=pad
  state: vec4u,
  // xy=prevReflDims, zw=prevFullDims
  prevDims: vec4f,
}
struct ReflArgsRW { wgX: atomic<u32>, wgY: atomic<u32>, wgZ: u32, count: atomic<u32> }
struct ReflArgsRO { wgX: u32, wgY: u32, wgZ: u32, count: u32 }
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
${WET_LAMP_WGSL}

${SKY_LUT_WGSL}
${skyLutBindings(2, 0)}
${STYLE_C_WATER_NORMAL_WGSL}
${ASPHALT_WET_WGSL}

override NIGHT: bool = false;

var<workgroup> wgReflCount: atomic<u32>;
var<workgroup> wgReflBase: u32;

${treeCommonWgsl(world)}
${VIS_PACK_WGSL}
${VIS_SURF_TAG_WGSL}
${deps.NOISE}
${RAIN_PUDDLE_WGSL}
${deps.GLASS}
${deps.AIR}
${deps.LIGHT}
${deps.LANDMARK_LIGHT}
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
${STYLE_C ? warmWindowWgsl('reflWindowGlow', 'ReflWinGlow') : 'fn reflWindowGlow'}(ci: u32, fine: vec3i) -> ReflWinGlow {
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

// Lean 64-tree octree march for compacted reflection worklist rays (strips 20-VGPR Level copy & leaf persistent regs, #1597).
fn reflMarch(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, eyed: bool) -> Hit {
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
      let nearT = min(a, b);
      let farT = max(a, b);
      let comeAt = max(nearT.x, max(nearT.y, nearT.z));
      leaveAt = min(farT.x, min(farT.y, farT.z));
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
${world.options.bricks ? fine.FINER + (deps.INLOOP ? '' : fine.REFINE.replace('march(ro, rd, leave, hit.level, most, wide, spread, rough, false, eyed)', 'reflMarch(ro, rd, leave, hit.level, most, wide, spread, rough, eyed)')) : ''}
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

fn reflLitHit(ro: vec3f, rd: vec3f, hit: Hit, shadows: u32) -> vec3f {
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
  let isSign = stuff == 15u && ci != 46u;
  let surfRough = select(m.rough, min(m.rough, 0.22), (hit.kind & 128u) != 0u);
  let surfMet = select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((hit.kind & 128u) != 0u) || ci == 0u));
  ${STYLE_C ? `// Style C street glow (#1117 round 4), as the march's own cells take it, so a wall and its reflection agree; the rain
  // night's lit-room spill (round 5) at its mean over the rooms (about 0.29 of them lit, at 0.68 on average, over 0.7 of the storey).
  nightGlowW = ${nightGlowAtWgsl('p', 10 * (1 << (world.options.fine ?? 0)), '0.14')};
  ` : ''}var col = shadePbr(albedo, n, rd, g.sun, direct, 1.0, surfRough, select(m.glow, 0.0, isSign), surfMet);${STYLE_C ? ' nightGlowW = vec2f(0.0);' : ''}
  if (NIGHT && g.weather.z > 0.0) {
    let dark = g.weather.z;
    if (isSign) { col += max(albedo + (albedo - vec3f(dot(albedo, vec3f(0.333)))) * 5.0, vec3f(0.0)) * 3.2 * dark; }
    if (stuff == 15u && !isSign) { col += vec3f(1.0, 0.85, 0.60) * 10.5 * dark; }
    let fine = hit.cell * i32(1u << hit.level);
    let blk = reflInBlock(fine);
    let lot = (blk.x >= 140.0 && blk.y >= 140.0) || ${world.options.surveyedWalls ? 'true' : 'false'};
    if (windowGlass(hit.kind) && lot) {
      let wg = reflWindowGlow(ci, fine);
      let paneMod = reflNightPanePattern(p, n, fine, hit.t, ci);
      col += wg.tint * wg.power * dark * PANE_LIGHT * paneMod;
    }
    let own = landmarkLight(p, max(hit.t, 1.0) * g.pixel * 0.1);
    col += (own + landmarkLamp(p)) * clamp(dark * 3.0, 0.0, 1.0);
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

struct ReflClass { hitRefl: bool, isWater: bool, isGlass: bool, isWetTop: bool, isRoughSpec: bool, effRough: f32 }

// Single-exit classifier shared by cs_refl_classify, cs_refl_trace, and cs_refl_denoise.
fn classifyPixel(fpx: vec2u, v0: vec4u, v1: vec4f, checkRainSky: bool) -> ReflClass {
  var res = ReflClass(false, false, false, false, false, 0.9);
  let packed = v0.w;
  let hitValid = ((packed >> 23u) & 1u) != 0u;
  if (hitValid && v1.x >= 0.0) {
    let faceIdx = (packed >> 20u) & 7u;
    let rawStuff = packed & 15u;
    let polished = (packed & 128u) != 0u && !glassStock(packed);
    let isGlass = windowGlass(packed);
    let maybeWater = rawStuff == 5u && faceIdx == 3u;
    let canWetRaw = rawStuff == 6u || rawStuff == 7u || rawStuff == 2u || rawStuff == 8u || rawStuff == 9u || rawStuff == 10u || rawStuff == 12u || rawStuff == 14u || rawStuff == 5u;
    let maybeWet = shadeExtra.skyReflect.w >= 0.0 && g.weather.y > 0.01 && faceIdx == 3u && canWetRaw && v1.x < 3200.0;
    let maybeSpec = polished || (rawStuff == 12u && v1.x < 2400.0);
    // Reject matte non-reflective pixels before computing reflRayAt (avoids normalize/rsqrt on ~85% of dry SF pixels, #1597).
    if (isGlass || maybeWater || maybeWet || maybeSpec) {
      let level = (packed >> 16u) & 15u;
      let scale = g.level[level].scale;
      let across = 1.0 / (scale * max(v1.x, 1.0) * g.pixel);
      if (isGlass) {
        if (across >= 2.0) { res = ReflClass(true, false, true, false, false, 0.045); }
      } else {
        let rd = reflRayAt(fpx);
        let p = g.eye + rd * v1.x;
        let seawallWater = rawStuff == 5u && (faceIdx != 3u || (p.y > g.sea + 0.5 && p.y < g.sea + 45.0));
        let stuff = select(rawStuff, 7u, seawallWater);
        let isWater = stuff == 5u && faceIdx == 3u && (p.y <= g.sea + 0.5 || p.y >= g.sea + 45.0);
        let canWet = stuff == 6u || stuff == 7u || stuff == 2u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u;
        let isWetTop = shadeExtra.skyReflect.w >= 0.0 && !isWater && g.weather.y > 0.01 && faceIdx == 3u && canWet && across >= 1.2 && v1.x < 3200.0;
        let isRoughSpec = !isWater && (polished || (stuff == 12u && v1.x < 2400.0)) && across >= 2.0;
        if (isWater && v1.x < select(6000.0, ${wgslF32(STYLE_C_WATER_REFL.askEnd)}, shadeExtra.skyReflect.y > 0.001)) {
          res = ReflClass(true, true, false, false, false, 0.06);
        } else if (isWetTop) {
          let localWet = surfaceWater(roadRayPoint(p, packed, v1.z, ROAD_UNIT), level, packed, checkRainSky).x;
          if (localWet > 0.01) {
            let puddle = puddleCover(p, stuff, select(0.0, 1.0 + v1.y, refinedRoad(packed, v1.z)), localWet);
            let m = looks.material[stuff];
            let baseR = select(m.rough, min(m.rough, 0.22), polished);
            let effR = asphWetRough(mix(mix(baseR, 0.24, localWet), 0.045, puddle), asphWetStreet(packed, stuff, localWet, g.day));
            res = ReflClass(true, false, false, true, isRoughSpec, effR);
          } else if (isRoughSpec) {
            let m = looks.material[stuff];
            let baseR = select(m.rough, min(m.rough, 0.22), polished);
            res = ReflClass(true, false, false, false, true, baseR);
          }
        } else if (isRoughSpec) {
          let m = looks.material[stuff];
          let baseR = select(m.rough, min(m.rough, 0.22), polished);
          res = ReflClass(true, false, false, false, true, baseR);
        }
      }
    }
  }
  return res;
}

// Stage 1: Half-res 2x2 Bayer reflection classifier + workgroup atomic compaction into indirect worklist.
@compute @workgroup_size(8, 8, 1)
fn cs_refl_classify(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lidx: u32,
) {
  let hpx = gid.xy;
  let inBounds = hpx.x < rp.dims.z && hpx.y < rp.dims.w;
  if (lidx == 0u) {
    atomicStore(&wgReflCount, 0u);
  }
  workgroupBarrier();

  var picked = false;
  var pickedSub = 0u;
  if (inBounds) {
    let bayerStart = rp.state.x & 3u;
    let maxFull = vec2u(rp.dims.x - 1u, rp.dims.y - 1u);
    for (var s = 0u; s < 4u; s++) {
      let sub = (bayerStart + s) & 3u;
      let fpx = min(hpx * 2u + bayerSubOffset(sub), maxFull);
      let v0 = textureLoad(vis0Tex, vec2i(fpx), 0);
      let v1 = textureLoad(vis1Tex, vec2i(fpx), 0);
      let cls = classifyPixel(fpx, v0, v1, true);
      if (cls.hitRefl) {
        picked = true;
        pickedSub = sub;
        break;
      }
    }
    if (!picked) {
      textureStore(reflRawOut, vec2i(hpx), vec4f(0.0, 0.0, 0.0, -1.0));
    }
  }

  var localSlot = 0u;
  if (picked) {
    localSlot = atomicAdd(&wgReflCount, 1u);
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
  }
  workgroupBarrier();

  if (picked) {
    let outIdx = wgReflBase + localSlot;
    if (outIdx < arrayLength(&reflListRW)) {
      reflListRW[outIdx] = (hpx.x & 0xfffu) | ((hpx.y & 0xfffu) << 12u) | ((pickedSub & 3u) << 24u);
    }
  }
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
  let seawallWater = rawStuff == 5u && (faceIdx != 3u || (p.y > g.sea + 0.5 && p.y < g.sea + 45.0));
  let stuff = select(rawStuff, 7u, seawallWater);
  let scale = g.level[level].scale;
  let wide = 1.0 / (scale * max(v1.x, 1.0) * g.pixel);
  var n = surfaceNormal(packed, v1.z);
  if (dot(n, n) < 0.5) { n = -rd; }
  let polished = (packed & 128u) != 0u && !glassStock(packed);
  let isWater = stuff == 5u && faceIdx == 3u && (p.y <= g.sea + 0.5 || p.y >= g.sea + 45.0);
  let isGlass = windowGlass(packed);

  var wetNight = 0.0;
  var effRough = looks.material[stuff].rough;
  if (polished) { effRough = min(effRough, 0.22); }
  if (isGlass) { effRough = 0.045; }
  else if (isWater) {
    effRough = 0.06;
    if (shadeExtra.skyReflect.y > 0.001) {
      n = evalStyleCWater(p, n, v1.x).normal;
    } else {
      let ripple = vec2f(noise2(p.xz * 0.11 + shadeExtra.patWater0.xy), noise2(p.zx * 0.13 + shadeExtra.patWater0.zw)) - vec2f(0.5)
        + (vec2f(noise2(p.xz * 0.37 + shadeExtra.patWater1.xy), noise2(p.zx * 0.41 + shadeExtra.patWater1.zw)) - vec2f(0.5)) * 0.5;
      n = normalize(n + vec3f(ripple.x, 0.0, ripple.y) * 0.16 * clamp(600.0 / max(v1.x, 1.0), 0.0, 1.0));
    }
  } else if (g.weather.y > 0.01 && faceIdx == 3u) {
    let rainPoint = roadRayPoint(p, packed, v1.z, ROAD_UNIT);
    let wp = evalWetPuddle(rainPoint, n, packed, stuff, surfaceWater(rainPoint, level, packed, true).x, wide, select(0.0, 1.0 + v1.y, refinedRoad(packed, v1.z)));
    if (wp.localWet > 0.01) {
      n = wp.rippleN;
      wetNight = asphWetStreet(packed, stuff, wp.localWet, g.day);
      effRough = asphWetRough(mix(mix(effRough, 0.24, wp.localWet), 0.045, wp.puddle), wetNight);
    }
  }

  var back = ggxSampleDir(rd, n, effRough, hpx, rp.state.x);
  if (isWater && back.y < 0.02) { back = normalize(vec3f(back.x, 0.02, back.z)); }
  var safe = select(back, vec3f(0.00001), abs(back) < vec3f(0.00001));
  if (isWater) {
    safe = vec3f(abs(safe.x) * select(-1.0, 1.0, rd.x > 0.0), safe.y, abs(safe.z) * select(-1.0, 1.0, rd.z > 0.0));
  }

  let reflectCloud = select(1.0, 0.38, shadeExtra.atmoInfo.y > 0.5);
  let waterDayR = select(0.0, shadeExtra.skyReflect.y * clamp(g.day * 1.4, 0.0, 1.0), isWater);
  var skySeen = vec3f(0.0);
  if (waterDayR >= 0.999) {
    skySeen = max(reflSkyWaterBasePhys(safe), vec3f(0.0));
  } else {
    skySeen = reflSky(safe, reflectCloud);
    if (waterDayR > 0.001) {
      skySeen = mix(skySeen, max(reflSkyWaterBasePhys(safe), vec3f(0.0)), waterDayR);
    }
  }
  let roughTrace = isWater || effRough >= 0.14;
  let coarse = select(select(2.0, 3.0 + effRough * 22.0, effRough >= 0.08), 6.0, isWater);
  let styleWater = shadeExtra.skyReflect.y > 0.001;
  let stepCap = select(select(64u, 48u, effRough >= 0.14 && !isWater), ${STYLE_C_WATER_REFL.stepCap}u, isWater && styleWater);
  let startR = roadRayPoint(p, packed, v1.z, ROAD_UNIT) + n * (0.06 / scale);
  let hitR = reflTrace(startR, safe, 0.0, level, stepCap, v1.x * g.pixel * coarse, g.pixel * coarse, roughTrace, isWater);
  var seen = skySeen;
  var outReflT = 60000.0;
  if (hitR.t >= 0.0) {
    outReflT = min(hitR.t, 59000.0);
    let reflCol = air(reflLitHit(startR, safe, hitR, rp.state.z * 2u), safe, hitR.t);
    if (isWater) {
      let distEnd = select(5600.0, ${wgslF32(STYLE_C_WATER_REFL.distEnd)}, styleWater);
      let hitEnd = select(7200.0, ${wgslF32(STYLE_C_WATER_REFL.hitEnd)}, styleWater);
      let waterFade = (1.0 - smoothstep(select(1800.0, ${wgslF32(STYLE_C_WATER_REFL.distFrom)}, styleWater), distEnd, v1.x)) * (1.0 - smoothstep(select(2400.0, ${wgslF32(STYLE_C_WATER_REFL.hitFrom)}, styleWater), hitEnd, hitR.t));
      seen = mix(skySeen, reflCol, waterFade);
    } else {
      seen = reflCol;
    }
  }
  if (NIGHT && wetNight > 0.0 && shadeExtra.anchorInfo.w < 0.5) {
    let lamp = wetLampHeads(startR, safe, hitR.t, effRough, g.pixel, v1.x);
    seen += lamp.rgb;
    if (lamp.w >= 0.0) { outReflT = min(outReflT, lamp.w); }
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
  var fpx = min(hpx * 2u + bayerSubOffset(bayerStart), maxFull);
  var v0C = textureLoad(vis0Tex, vec2i(fpx), 0);
  var v1C = textureLoad(vis1Tex, vec2i(fpx), 0);
  var clsC = classifyPixel(fpx, v0C, v1C, false);
  if (!clsC.hitRefl) {
    for (var s = 1u; s < 4u; s++) {
      let sub = (bayerStart + s) & 3u;
      let candPx = min(hpx * 2u + bayerSubOffset(sub), maxFull);
      let cv0 = textureLoad(vis0Tex, vec2i(candPx), 0);
      let cv1 = textureLoad(vis1Tex, vec2i(candPx), 0);
      let ccls = classifyPixel(candPx, cv0, cv1, false);
      if (ccls.hitRefl) {
        fpx = candPx; v0C = cv0; v1C = cv1; clsC = ccls;
        break;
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
          }
        }
      }
    }

    if (histValid) {
      let gamma = mix(1.35, 2.4, smoothstep(0.06, 0.35, effRough));
      let pad = vec3f(0.025) + meanCol * 0.04;
      let clamped = clamp(prevHist.rgb, max(meanCol - sigma * gamma - pad, vec3f(0.0)), meanCol + sigma * gamma + pad);
      let maxLen = mix(4.0, 12.0, smoothstep(0.05, 0.35, effRough));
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
    seen = air(reflLitHit(ro, safe, hitR, envProbeParams.faceInfo.z * 2u), safe, hitR.t);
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
  textureStore(envProbeOut, vec2i(gid.xy), i32(face), vec4f(min(max(seen, vec3f(0.0)), vec3f(24.0)), 1.0));
}
`
}

/**
 * Generates the shared `g: Globals` + `trace(..., through = true)` WGSL prefix used by
 * `sun-compute.ts` (`createComputeSunUpdater`) to update dirty sun-map tiles in one compute dispatch.
 */
export function sunTraceWgsl(world: World, deps: TraceCodeDeps): string {
  return /* wgsl */ `
${deps.GLOBALS}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;

${treeCommonWgsl(world)}
${marchTraceCoreWgsl(world, deps, false, true)}
`
}

/**
 * Generates the dedicated legacy Sun-Map Tile shader module (`vs` + `fs_sun`, `?sun_compute=0` fallback).
 * Kept separate from shading/lighting/far-model so it compiles in a few milliseconds.
 */
export function sunCode(world: World, deps: TraceCodeDeps): string {
  return /* wgsl */ `
${sunTraceWgsl(world, deps)}
struct SunTile { corner: vec2f, texel: f32, level: u32, origin: vec2f, pad: vec2f }
@group(1) @binding(0) var<uniform> sunTile: SunTile;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}

@fragment fn fs_sun(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let uv = sunTile.corner + (at.xy - sunTile.origin - 0.5) * sunTile.texel;
  let o = g.sunU * uv.x + g.sunV * uv.y + g.sun * dot(g.eye, g.sun);
  let lv = g.level[sunTile.level];
  let a = (lv.boxMin - o) / g.sun;
  let b = (lv.boxMin + lv.boxSize / lv.scale - o) / g.sun;
  let near = min(a, b);
  let far = max(a, b);
  let come = max(near.x, max(near.y, near.z));
  if (come >= min(far.x, min(far.y, far.z))) { return vec4f(-1e30, 0.0, 0.0, 1.0); }
  let hit = trace(o, g.sun, come + 0.01 * sunTile.texel, sunTile.level, 768u, 0.0, 0.0, false, true, false);
  if (hit.kind == 0u) { return vec4f(-1e30, 0.0, 0.0, 1.0); }
  ${world.options.fineSun ? `let inside = vec3i(floor((o + g.sun * (hit.t - 0.01 / lv.scale) - lv.boxMin) * lv.scale));
  let marked = fineWord(sectorOf(inside, sunTile.level), inside) != 0u;
  return vec4f(bitcast<f32>((bitcast<u32>(dot(o, g.sun) + hit.t + g.sunFar) & 0xfffffffeu) | u32(marked)), 0.0, 0.0, 1.0);` : 'return vec4f(dot(o, g.sun) + hit.t + g.sunFar, 0.0, 0.0, 1.0);'}
}
`
}
