// The march through the world's cells that the visibility and reflection traces share, and the glass classes (#1603: split from march-trace.ts).
import type { ShaderWorldSpec } from './common.ts'
import { type TraceCodeDeps, fineCellWgsl, OCTANT_SKIP, CASCADE_BAND } from './common.ts'
import { FOLIAGE_WARP_MAX_XZ, FOLIAGE_WARP_MAX_Y } from '../wind-field-wgsl.ts'
import { DISPLAY_PANE } from '../storefront-layout.ts'
import { UPPER_WINDOW_CI_MIN } from '../upper-window.ts'

/** The tree veil's (tree-veil.ts, #2647) texel in 10 cm cells, and what is added to a cell's height so it fits a u16. */
export const VEIL_TEXEL_CELLS = 10
export const VEIL_Y_BIAS = 32768
/** A kind is leaves a mesh may stand for: LEAVES (13) without bit 128, which is an awning's cloth. */
export const VEIL_KIND_MASK = 143
export const VEIL_KIND = 13

/**
 * Whether a mesh stands for leaves in a cell, from `treeVeilTex` and `tp.veil` (origin xz in texels, side, how far a look
 * may pass leaves). For looks from the eye alone. The caller asks `t < f32(tp.veil.w)` first, which is false everywhere
 * while no veil is up, so these are then never run. `cell` counts from the world's corner in cells of box `L`.
 */
const TREE_VEIL_WGSL = /* wgsl */ `
// A 10 cm cell is ROAD_UNIT (a power of two) of the finest cells: the shift between them.
const VEIL_FINE = countTrailingZeros(u32(ROAD_UNIT));
var<private> lastBrickVeil: u32 = 0u;
fn veilTexel(cell: vec2i, L: u32) -> vec2i {
  let mid = ((cell << vec2u(L)) + vec2i((1 << L) >> 1u)) >> vec2u(VEIL_FINE);
  return select(mid, mid - ${VEIL_TEXEL_CELLS - 1}, mid < vec2i(0)) / ${VEIL_TEXEL_CELLS};
}
fn veilSpanTexel(texel: vec2i) -> vec2i {
  let from0 = texel - tp.veil.xy;
  var span = vec2i(0, -1);
  if (all(from0 >= vec2i(0)) && all(from0 < vec2i(tp.veil.z))) {
    let turn = texel % vec2i(tp.veil.z);
    let held = vec2i(textureLoad(treeVeilTex, select(turn, turn + tp.veil.z, turn < vec2i(0)), 0).rg);
    if (held.y != 0) { span = held; }
  }
  return span;
}
// The foot and top (biased 10 cm cells) of the leaves veiled over a cell's middle; a top of -1 where there are none.
fn veilSpan(cell: vec2i, L: u32) -> vec2i {
  return veilSpanTexel(veilTexel(cell, L));
}
fn veiled(cell: vec3i, L: u32) -> bool {
  let span = veilSpan(cell.xz, L);
  let low = ((cell.y << L) >> VEIL_FINE) + ${VEIL_Y_BIAS};
  return low <= span.y && low + max((1 << L) >> VEIL_FINE, 1) > span.x;
}
// How much of the 4 x 4 x 4 cells from \`low\` is veiled: 0 none, 1 some, 2 all. In the two finest boxes they lie over
// two texels each way at most, so their corners tell; in coarser ones they may lie over more, and are never called all.
fn veilBrick(low: vec3i, L: u32) -> u32 {
  let size = max((1 << L) >> VEIL_FINE, 1);
  let y0 = ((low.y << L) >> VEIL_FINE) + ${VEIL_Y_BIAS};
  let y1 = (((low.y + 3) << L) >> VEIL_FINE) + ${VEIL_Y_BIAS};
  let t0 = veilTexel(low.xz, L);
  let t1 = veilTexel(low.xz + vec2i(3), L);
  let s00 = veilSpanTexel(t0);
  var some = y0 <= s00.y && y1 + size > s00.x;
  var whole = L <= 1u && y1 <= s00.y && y0 + size > s00.x;
  if (t1.x != t0.x) {
    let s10 = veilSpanTexel(vec2i(t1.x, t0.y));
    some = some || (y0 <= s10.y && y1 + size > s10.x);
    whole = whole && y1 <= s10.y && y0 + size > s10.x;
  }
  if (t1.y != t0.y) {
    let s01 = veilSpanTexel(vec2i(t0.x, t1.y));
    some = some || (y0 <= s01.y && y1 + size > s01.x);
    whole = whole && y1 <= s01.y && y0 + size > s01.x;
  }
  if (t1.x != t0.x && t1.y != t0.y) {
    let s11 = veilSpanTexel(t1);
    some = some || (y0 <= s11.y && y1 + size > s11.x);
    whole = whole && y1 <= s11.y && y0 + size > s11.x;
  }
  let res = select(u32(some), 2u, whole);
  lastBrickVeil = res;
  return res;
}
// Whether a non-uniform 4x4x4 leaf brick can contain veiled LEAVES (#2646):
// 0 = guaranteed zero LEAVES cells (opaque paged brick or non-leaf uniform/endpoint/palette4 brick),
// 2 = guaranteed every occupied cell is non-cloth LEAVES, 1 = mixed or unknown.
fn leafVeilClass(node: u32, info: u32) -> u32 {
  var res = 1u;
  if ((info & 0x50000000u) == 0x40000000u) {
    res = 0u;
  } else {
    let side = pagedSide(node);
    let refWord = pool[node + 2u];
    let mode = refWord >> 28u;
    if (mode == 0u) {
      if (refWord == 0u && side == 0u) {
        res = select(0u, 2u, (info & ${VEIL_KIND_MASK}u) == ${VEIL_KIND}u);
      } else {
        let mat = (pool[node + 4u] >> 16u) & 15u;
        res = select(0u, select(1u, 2u, side == 0u), mat == ${VEIL_KIND}u);
      }
    } else if (mode == 4u) {
      let mat = (pool[(refWord & 0xfffffffu) + 1u] >> 16u) & 15u;
      res = select(0u, select(1u, 2u, side == 0u), mat == ${VEIL_KIND}u);
    } else if (mode == 1u) {
      let base = refWord & 0xfffffffu;
      var anyLeaf = false;
      var anyOther = false;
      for (var i = 0u; i < 4u; i++) {
        let a = pool[base + i];
        let mat = (a >> 16u) & 15u;
        if (mat != 0u) {
          anyLeaf = anyLeaf || (mat == ${VEIL_KIND}u);
          anyOther = anyOther || (mat != ${VEIL_KIND}u);
        }
      }
      res = select(select(1u, 2u, !anyOther && side == 0u), 0u, !anyLeaf);
    }
  }
  return res;
}
`

/**
 * The one walk through the world's cells, `march()`, for Pass 1 (`cs_vis`) and the sun's maps. A sun line asks it by
 * `trace()` and is done. A look from the eye (vis.ts `tracePixel`) calls it once a leg, in one loop: what it meets may
 * be fine cells to look into, ground the far model draws, or glass to look through, and the next leg goes on from there.
 */
export function marchTraceCoreWgsl(world: ShaderWorldSpec, deps: TraceCodeDeps, withFarModel: boolean, withThrough: boolean, withWindFoliage = false, veilLeaves = false): string {
  // A line through everything (a sun map's) must meet the whole crown, whoever asks.
  if (veilLeaves && withThrough) throw new Error('only a look from the eye may pass veiled leaves')
  const fine = fineCellWgsl(deps.TRIES)
  const windFoliageHelpers = withWindFoliage ? /* wgsl */ `
var<private> hitFoliageMeta: f32 = 0.0;
var<private> warpAsk: bool = false;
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
  node: u32,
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
        let kW = pagedKind(node, bit);
        if ((kW & ${VEIL_KIND_MASK}u) == ${VEIL_KIND}u) {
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
          let rawKind = pagedKind(node, bitR);
          if ((rawKind & ${VEIL_KIND_MASK}u) != ${VEIL_KIND}u) {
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
  return /* wgsl */ `${veilLeaves ? TREE_VEIL_WGSL : ''}${windFoliageHelpers}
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
// Where a look from the eye goes on from, when what it met at t is ground the far model draws: past that ground, or
// -1 when there is no end to it. The t it was given where the cells are drawn.
fn pastFar(rd: vec3f, met: f32, eps: f32, plain: bool) -> f32 {
  // Neither the wedge nor the dither can hand over this early. The
  // band takes at most a tenth of either reach. Preserve the work count
  // of the first iteration that would break before testing coverage.
  let shortest = select(looks.far.w, min(looks.far.w, looks.wedge.w), looks.wedge.z > 0.0);
  if (met < shortest - 0.1 * shortest) { work++; return met; }
  var t = met;
  let inv = 1.0 / rd;
  for (var i = 0u; i < 256u; i++) {
    work++;
    let p = g.eye + rd * (t + 0.25 * eps);
    let baseReach = select(reachAt(p, looks.far.w, looks.wedge, looks.bear, looks.keep0, looks.keep1), looks.far.w, (g.flags & 256u) != 0u);
    let reach = select(baseReach, ditherReach(baseReach, visPx, handoverJit), !plain && (g.flags & 256u) == 0u && ditherOn);
    // march/globals.ts packs active edit boxes first and zeroes the tail.
    if (t <= reach || !farHeld(p) || (looks.edits[1].w > 0.0 && edited(p))) { break; }
    let next = farExit(g.eye, rd, inv, p, t);
    if (next <= t) { return -1.0; }
    t = next + eps;
  }
  return t;
}
fn farExit(ro: vec3f, rd: vec3f, inv: vec3f, p: vec3f, t: f32) -> f32 {
  let tile = floor((p.xz - looks.far.xy) / looks.far.z);
  let sides = looks.far.xy + (tile + vec2f(rd.xz > vec2f(0.0))) * looks.far.z;
  let ends = (sides - ro.xz) * inv.xz;
  var next = min(ends.x, ends.y);
  for (var i = 0u; i < ${deps.EDITS}u; i++) {
    if (looks.edits[2u * i + 1u].w <= 0.0) { break; }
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
// What the loop keeps from step to step is what it costs (#1880). A 16-wide thread on Intel's integrated GPUs has room
// for 64 scalars, and past that every step spills to memory: with each level's numbers, the ray's signs and a whole
// normal kept, and this loop compiled a second time inside the fine cells' retries, it had 774 spills and took 50 ms of
// a 480,000 px frame. So a level's layout is read again where a sector is looked up, the cell and the box are packed in
// a word each, the face met is three bits, and everything rare (the kind met, fine cells, the far model's ground,
// glass) is the caller's, which comes back for the next leg. Keep it so: count spills before adding a variable here.
fn faceBits(b: vec3<bool>) -> u32 { return u32(b.x) | (u32(b.y) << 1u) | (u32(b.z) << 2u); }
fn faceNormal(bits: u32, rd: vec3f) -> vec3f {
  return -sign(rd) * vec3f((vec3u(bits) >> vec3u(0u, 1u, 2u)) & vec3u(1u));
}
fn pack3(v: vec3u) -> u32 { return v.x | (v.y << 8u) | (v.z << 16u); }
fn unpack3(w: u32) -> vec3u { return (vec3u(w) >> vec3u(0u, 8u, 16u)) & vec3u(255u); }
fn packCell(c: vec3i) -> u32 {
  let ok = c.x >= 0 && c.x < 2048 && c.y >= 0 && c.y < 1024 && c.z >= 0 && c.z < 2048;
  let w = u32(c.x) | (u32(c.y) << 11u) | (u32(c.z) << 21u);
  return select(0xffffffffu, w, ok && w != 0xffffffffu);
}
fn unpackCell(w: u32) -> vec3i {
  return vec3i(i32(w & 2047u), i32((w >> 11u) & 1023u), i32((w >> 21u) & 2047u));
}
fn enterCell(q: vec3f, lo: vec3i, hi: vec3i, rd: vec3f, eX: bool, eY: bool) -> vec3i {
  var cE = clamp(vec3i(floor(q)), lo, hi - vec3i(1));
  if (eX) { cE.x = select(hi.x - 1, lo.x, rd.x > 0.0); }
  else if (eY) { cE.y = select(hi.y - 1, lo.y, rd.y > 0.0); }
  else { cE.z = select(hi.z - 1, lo.z, rd.z > 0.0); }
  return cE;
}
// \`cameBy\` is the face (faceBits) the ray came to t0 by, for a cell solid right there.
fn march(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, through: bool, eyed: bool, cameBy: u32) -> Hit {
  var hit: Hit;
  hit.t = -1.0;
  let plain = (g.flags & 64u) != 0u;
  var t = t0;
  var L = level0;
  var faces = cameBy;
  // Bits 0..1 hold \`have\` (0..2); bit 2 holds \`fresh\`.
  var st = 4u;
  var held = 0u;
  var entry = 0u; var rootLo = 0u; var rootHi = 0u; var rootChild = 0u;
  var midLo = 0u; var midHi = 0u; var midChild = 0u;
  ${veilLeaves && world.options.bricks ? 'hitLeaf = 0u;\n  ' : ''}${withWindFoliage ? 'hitFoliageMeta = 0.0; rayWindValid = false; warpAsk = false;' : ''}
  var lvScale = 1.0;
  var lvSectors = 0u;
  var q0 = vec3f(0.0);
  var k = vec3f(0.0);
  var leaveAt = 0.0;
  var nextC = 0xffffffffu;
  var leaf = 0u;
  for (var i = 0u; i < most; i++) {
    work++;
    if ((st & 4u) != 0u) {
      nextC = 0xffffffffu;
      if (L >= g.levels) { break; }
      let lv = g.level[L];
      let inv = 1.0 / rd;
      // The whole box, its unmade sectors too (#1616): an unmade one is met by its word below, and the ray goes on in
      // the next coarser box from there, so one sector still being made beside or behind the eye no longer cuts the
      // box down for the road ahead.
      let r = reachOf(L);
      lvScale = lv.scale;
      lvSectors = pack3(vec3u(r.boxSize) >> vec3u(6u));
      q0 = (ro - r.boxMin) * lvScale;
      k = inv / lvScale;
      // With ?cascadeband=N a look from the eye leaves a box at its sides somewhere in its last N cells, by a 4 x 4
      // Bayer threshold that moves with TAA's jitter (cascadePx). Off by default: it still read as a checker on facades
      // (common.ts CASCADE_BAND). Never for the sun's lines or rays that go through things (their maps want one answer),
      // nor where nothing coarser follows. With the band at 0 the compiler drops all of it.
      let inset = ${CASCADE_BAND ? `select(vec2f(0.0), vec2f(cascadeDither(cascadePx) * ${CASCADE_BAND}.0), eyed && ditherOn && !through && !plain && L + 1u < g.levels)` : 'vec2f(0.0)'};
      let a = (vec3f(inset.x, 0.0, inset.y) - q0) * k;
      let b = ((r.boxSize - vec3f(inset.x, 0.0, inset.y)) - q0) * k;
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
      st = 0u;
      if (comeAt > t || leaveAt <= t) { if (t >= seaOut) { break; } L += select(1u, 2u, rough && L > level0); st = 4u; continue; }
      // (Not while a sector of the box is unmade: the box's roof is then of what is made, and an unmade tower may stand
      // over it. The roofs of columns, which count it at the box's top, still bring the look down.)
      if (rd.y < 0.0 && ro.y + rd.y * t > roof && !plain && (lv.reach & 0x40000000u) == 0u) {
        let roofT = (roof - ro.y) * inv.y;
        if (roofT < leaveAt) {
          faces = 2u;
          let qR = q0 + rd * lvScale * roofT;
          let boxMax = vec3i(unpack3(lvSectors) * 64u) - 1;
          let cR = clamp(vec3i(i32(floor(qR.x)), i32(round((roof - r.boxMin.y) * lvScale)) - 1, i32(floor(qR.z))), vec3i(0), boxMax);
          t = roofT;
          nextC = packCell(cR);
        } else {
          t = leaveAt;
        }
      }
    }
    if (t >= leaveAt) { if (rd.y > 0.0 && ro.y < g.sea && !through && t >= (g.sea - ro.y) * (1.0 / rd.y)) { break; } L += select(1u, 2u, rough && L > level0); st = 4u; continue; }
    var size = 0;
    var low = vec3i(0);
    var kind = 0u;
    let ahead = max(sign(rd), vec3f(0.0));
    let boxCells = vec3i(unpack3(lvSectors) * 64u);
    let q = q0 + rd * lvScale * t;
    let c = select(clamp(vec3i(floor(q - faceNormal(faces, rd) * 1e-4)), vec3i(0), boxCells - 1), unpackCell(nextC), nextC != 0xffffffffu);
    nextC = 0xffffffffu;
    // The nodes held are still the cell's own until it leaves their 4, 16 or 64 cells.
    let at4 = vec3u(c) >> vec3u(2u);
    let cell4 = at4.x | (at4.y << 10u) | (at4.z << 20u);
    let apart = cell4 ^ held;
    if ((apart & 0x3f0fc3f0u) != 0u) { st = 0u; } else if ((apart & 0x3fcff3fcu) != 0u) { st = min(st, 1u); } else if (apart != 0u) { st = min(st, 2u); }
    held = cell4;
    let width = (wide + spread * t) * lvScale;
    low = c;
    if (st == 0u) {
      let lvGrid = levelGrid(L);
      let base = levelBase(L);
      let r0 = reachOf(L);
      let kSec = c >> vec3u(6u);
      let w = wrapSec(vec3u(kSec), r0.wrap, lvGrid);
      let sup = w >> vec3u(2u);
      if (!plain) {
        var roofTopI = bitcast<i32>(top[base + levelBlockRoofs(L) + sup.x + (lvGrid.x >> 2u) * sup.z]) - r0.cells.y;
        var across = 256.0;
        var corner = vec2f((kSec.xz - vec2i(w.xz & vec2u(3u))) * 64);
        if (c.y < roofTopI) {
          roofTopI = bitcast<i32>(top[base + levelRoofs(L) + w.x + lvGrid.x * w.z]) - r0.cells.y;
          across = 64.0;
          corner = vec2f(kSec.xz * 64);
        }
        let roofTop = f32(roofTopI);
        if (c.y >= roofTopI) {
          let o = ((corner + ahead.xz * across) - q0.xz) * k.xz;
          let leave = min(o.x, o.y);
          let loXZ = vec2i(corner);
          let acI = i32(across);
          if (q0.y + rd.y * lvScale * leave > roofTop) {
            let nextL = max(leave, t);
            let stepX = o.x <= o.y;
            faces = select(4u, 1u, stepX);
            if (leaveAt <= nextL) {
              t = leaveAt;
            } else {
              let qL = q0 + rd * lvScale * nextL;
              var cL = vec3i(clamp(i32(floor(qL.x)), loXZ.x, loXZ.x + acI - 1), max(i32(floor(qL.y)), roofTopI), clamp(i32(floor(qL.z)), loXZ.y, loXZ.y + acI - 1));
              if (stepX) { cL.x = loXZ.x + select(-1, acI, rd.x > 0.0); } else { cL.z = loXZ.y + select(-1, acI, rd.z > 0.0); }
              if (any(cL < vec3i(0)) || any(cL >= boxCells)) {
                t = leaveAt;
              } else {
                t = nextL;
                nextC = packCell(cL);
              }
            }
            continue;
          }
          let down = (roofTop - q0.y) * k.y;
          if (down > t) {
            faces = 2u;
            if (leaveAt <= down) {
              t = leaveAt;
            } else {
              let qD = q0 + rd * lvScale * down;
              let cD = vec3i(clamp(i32(floor(qD.x)), loXZ.x, loXZ.x + acI - 1), roofTopI - 1, clamp(i32(floor(qD.z)), loXZ.y, loXZ.y + acI - 1));
              if (cD.y < 0) {
                t = leaveAt;
              } else {
                t = down;
                nextC = packCell(cD);
              }
            }
            continue;
          }
        }
      }
      let at = base + levelSlots(L) + 2u * (sup.x + (lvGrid.x >> 2u) * (sup.z + (lvGrid.z >> 2u) * sup.y));
      let supLo = top[at]; let supHi = top[at + 1u];
      if ((supLo | supHi) == 0u && !plain) {
        size = 256;
        low = (kSec - vec3i(w & vec3u(3u))) * 64;
      } else if (!has(supLo, supHi, (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) {
        size = 64;
        low = kSec * 64;
        if (OCTANT_SKIP && !plain && emptyOctant(supLo, supHi, w & vec3u(3u))) { size = 128; low = (kSec - vec3i(w & vec3u(1u))) * 64; }
      } else {
        entry = top[base + w.x + lvGrid.x * (w.z + lvGrid.z * w.y)];
        ${world.options.surveyedWalls ? `// A newly arrived street column gives the ready skirt back to L0 over 200 ms.
        if (L == 0u && g.levels > 1u && eyed && ditherOn && !through && !plain) {
          let fading = top[FADE_BASE + w.x + lvGrid.x * w.z];
          entry = select(entry, UNREADY, f32(fading) > cascadeDither(cascadePx) * 16.0);
        }` : ''}
        if ((entry & UNIFORM) != 0u) {
          // Not made yet (#1616): this sector is the next coarser box's to draw, from where the ray is now. It is air
          // here and the box ends at t, so the step below holds t and the box's own exit (above) takes the ray on: the
          // loop gets no new path out.
          let unmade = entry == UNREADY;
          leaveAt = select(leaveAt, t, unmade);
          kind = select((entry & 0xffffu) | 0x10000u, 0u, unmade);
          size = 64;
          low = kSec * 64;
        } else {
          let info = pool[entry + 3u];
          let child = pool[entry + 2u];
          let bLoI = kSec * 64 + vec3i((vec3u(info) >> vec3u(16u, 20u, 24u)) & vec3u(15u)) * 4;
          let bHiI = kSec * 64 + vec3i(((vec3u(child) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u) * 4;
          let m = meet(vec3f(bLoI), vec3f(bHiI), q0, k);
          let enter = max(m.near.x, max(m.near.y, m.near.z));
          let inBox = all(c >= bLoI) && all(c < bHiI);
          if (!inBox && m.leave <= max(enter, t)) {
            size = 64;
            low = kSec * 64;
          } else if (width > 64.0) {
            if (!inBox && enter > t) {
              let eX = m.near.x >= m.near.y && m.near.x >= m.near.z;
              let eY = !eX && m.near.y >= m.near.z;
              faces = select(select(4u, 2u, eY), 1u, eX);
              t = enter;
            }
            kind = (info & 0xffffu) | 0x10000u;
            size = 64;
            low = kSec * 64;
          } else {
            rootLo = pool[entry]; rootHi = pool[entry + 1u]; rootChild = entry + (child & 0xfffffu);
            st = 1u;
            if (!inBox && enter > t) {
              let eX = m.near.x >= m.near.y && m.near.x >= m.near.z;
              let eY = !eX && m.near.y >= m.near.z;
              faces = select(select(4u, 2u, eY), 1u, eX);
              if (enter >= leaveAt) {
                t = leaveAt;
              } else {
                t = enter;
                nextC = packCell(enterCell(q0 + rd * lvScale * enter, bLoI, bHiI, rd, eX, eY));
              }
              continue;
            }
          }
        }
      }
    }
    if (st == 1u) {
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
        let bLoI = kMid * 16 + vec3i((vec3u(info) >> vec3u(16u, 20u, 24u)) & vec3u(15u));
        let bHiI = kMid * 16 + vec3i(((vec3u(child) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u);
        let m = meet(vec3f(bLoI), vec3f(bHiI), q0, k);
        let enter = max(m.near.x, max(m.near.y, m.near.z));
        let inBox = all(c >= bLoI) && all(c < bHiI);
        if (!inBox && m.leave <= max(enter, t)) {
          size = 16;
          low = kMid * 16;
        } else if ((info & UNIFORM) != 0u || width > 16.0) {
          if (!inBox && enter > t) {
            let eX = m.near.x >= m.near.y && m.near.x >= m.near.z;
            let eY = !eX && m.near.y >= m.near.z;
            faces = select(select(4u, 2u, eY), 1u, eX);
            t = enter;
          }
          kind = (info & 0xffffu) | 0x10000u;
          size = 16;
          low = kMid * 16;
        } else {
          midLo = pool[node]; midHi = pool[node + 1u]; midChild = entry + (child & 0xfffffu);
          st = 2u;
          if (!inBox && enter > t) {
            let eX = m.near.x >= m.near.y && m.near.x >= m.near.z;
            let eY = !eX && m.near.y >= m.near.z;
            faces = select(select(4u, 2u, eY), 1u, eX);
            if (enter >= leaveAt) {
              t = leaveAt;
            } else {
              t = enter;
              nextC = packCell(enterCell(q0 + rd * lvScale * enter, bLoI, bHiI, rd, eX, eY));
            }
            continue;
          }
        }
      }
    }
    var cell = c;
    if (st == 2u && size == 0 && kind == 0u) {
      let kLeaf = c >> vec3u(2u);
      let cc = vec3u(kLeaf) & vec3u(3u);
      let bit = cc.x + 4u * cc.z + 16u * cc.y;
      if (!has(midLo, midHi, bit)) {
        size = 4;
        low = kLeaf * 4;
        if (OCTANT_SKIP && !plain && emptyOctant(midLo, midHi, cc)) { size = 8; low = (kLeaf & vec3i(-2)) * 4; }
      } else {
        let node = leafNode(midChild, before(midLo, midHi, bit));
        let info = pool[node + 3u];
        let toward = vec3i(sign(rd));
        let lLoI = kLeaf * 4 + vec3i((vec3u(info) >> vec3u(16u, 18u, 20u)) & vec3u(3u));
        let lHiI = kLeaf * 4 + vec3i(((vec3u(info) >> vec3u(22u, 24u, 26u)) & vec3u(3u)) + 1u);
        let m = meet(vec3f(lLoI), vec3f(lHiI), q0, k);
        let enter = max(m.near.x, max(m.near.y, m.near.z));
        let inBox = all(c >= lLoI) && all(c < lHiI);
        ${withWindFoliage ? `// Exclude HAS_FINE (bit 29, e.g. quarter-cell potted plants) and POLISHED (bit 7, cloth awnings) from whole-cell wind foliage warp (#3212).
        let foliageCand = L == 0u && !through && !plain && (g.flags & 16u) == 0u && windU.foliageParams.x > 0.01 && t < windU.foliageParams.y && (info & 0x2000008fu) == 13u && width <= 2.5;
        let foliageUnveiled = foliageCand${veilLeaves ? `
          // Under the veil the plain walk below takes a brick cell by cell, and steps over one that is all leaves.
          && !(t < f32(tp.veil.w) && veilBrick(kLeaf * 4 + reachOf(L).cells, L) != 0u)` : ''};
        let isFoliageBrick = USE_FOLIAGE_WARP && foliageUnveiled;
        if (WARP_LATER && foliageUnveiled) {
          warpAsk = true;
          hit.t = t;
          hit.level = L;
          hit.n = faceNormal(faces, rd);
          return hit;
        } else if (isFoliageBrick) {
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
            let enterF = faceNormal(select(faces, faceBits(bmNear >= vec3f(bEnter - 1e-4)), bEnter > t + 1e-4), rd);
            var fLo = 0xffffffffu;
            var fHi = 0xffffffffu;
            if (!isUni) {
              fLo = pool[node];
              fHi = pool[node + 1u];
            }
            let fh = traceFoliageBrick(ro, rd, q0, k, ahead, toward, lvScale, bEnter, bExit, kLeaf, fLo, fHi, node, isUni, info & 0xffffu, enterF);
            if (fh.hit) {
              ${veilLeaves && world.options.bricks ? 'hitLeaf = select(node, 0u, isUni); hitLeafAt = vec4i(fh.cell >> vec3u(2u), i32(L));\n              ' : ''}hitFoliageMeta = fh.packed;
              hit.t = fh.t;
              hit.kind = fh.kind;
              hit.n = fh.n;
              hit.level = L;
              hit.cell = fh.cell + reachOf(L).cells;
              return hit;
            }
          }
          size = 4;
          low = kLeaf * 4;
        } else ` : ''}if (!inBox && m.leave <= max(enter, t)) {
          size = 4;
          low = kLeaf * 4;
        } else if ((info & UNIFORM) != 0u || width > 4.0) {
          if (!inBox && enter > t) {
            let eX = m.near.x >= m.near.y && m.near.x >= m.near.z;
            let eY = !eX && m.near.y >= m.near.z;
            faces = select(select(4u, 2u, eY), 1u, eX);
            t = enter;
            cell = enterCell(q0 + rd * lvScale * enter, lLoI, lHiI, rd, eX, eY);
          }
          kind = (info & 0xffffu) | 0x10000u;
          size = 4;
          low = kLeaf * 4;
        } else {
          ${veilLeaves ? `var leafClass = 0u;
          if (!through && t < f32(tp.veil.w)) { leafClass = leafVeilClass(node, info); }
          var brickVeil = 0u;
          if (leafClass != 0u) {
            if (L <= 1u) {
              brickVeil = select(veilBrick(kLeaf * 4 + reachOf(L).cells, L), lastBrickVeil, ${withWindFoliage ? '(USE_FOLIAGE_WARP || WARP_LATER) && foliageCand && !foliageUnveiled' : 'false'});
            } else {
              brickVeil = 1u;
            }
          }
          if (leafClass == 2u && brickVeil == 2u && m.leave + 0.002 / lvScale < f32(tp.veil.w)) {
            size = 4;
            low = kLeaf * 4;
          } else {` : ''}
          if (!inBox && enter > t) {
            let eX = m.near.x >= m.near.y && m.near.x >= m.near.z;
            let eY = !eX && m.near.y >= m.near.z;
            faces = select(select(4u, 2u, eY), 1u, eX);
            if (enter >= leaveAt) { t = leaveAt; continue; }
            t = enter;
            cell = enterCell(q0 + rd * lvScale * enter, lLoI, lHiI, rd, eX, eY);
          }
          let leafLo = pool[node];
          let leafHi = pool[node + 1u];
          var side = ((vec3f(cell) + ahead) - q0) * k;
          let each = abs(k);
          loop {
            let lcc = vec3u(cell) & vec3u(3u);
            let lbit = lcc.x + 4u * lcc.z + 16u * lcc.y;
            let full = has(leafLo, leafHi, lbit);
            if (full && !through${veilLeaves ? ` && !(brickVeil != 0u && t < f32(tp.veil.w) && (brickVeil == 2u || veiled(cell + reachOf(L).cells, L)) && (pagedKind(node, lbit) & ${VEIL_KIND_MASK}u) == ${VEIL_KIND}u)` : ''}) { leaf = node; kind = lbit | 0x10000u; break; }
            if (side.x <= side.y && side.x <= side.z) {
              t = side.x; side.x += each.x; cell.x += toward.x; faces = 1u;
            } else if (side.y <= side.z) {
              t = side.y; side.y += each.y; cell.y += toward.y; faces = 2u;
            } else {
              t = side.z; side.z += each.z; cell.z += toward.z; faces = 4u;
            }
            ${withThrough ? `if (full) {
              var kv = 1u;
              if (!leafOpaque(info)) { kv = pagedKind(node, lbit); }
              if (((kv & 15u) != 11u || L > 1u) && ((kv & 79u) != 76u || L > 2u)) { hit.t = t; hit.kind = 1u; }
            }` : ''}
            if (any((cell >> vec3u(2u)) != kLeaf)) { break; }
            work++;
          }
          if (kind == 0u) {
            if (t >= leaveAt || any(cell < vec3i(0)) || any(cell >= boxCells)) {
              t = leaveAt;
            } else {
              nextC = packCell(cell);
            }
            continue;
          }${veilLeaves ? `
          }` : ''}
        }
      }
    }
    ${veilLeaves ? `// A whole node of leaves (a brick's own cells were asked about above, where \`kind\` holds no material yet) that a
    // mesh stands for is air, a brick at a time where the brick is all under the veil, else a cell at a time.
    if (leaf == 0u && t < f32(tp.veil.w) && (kind & ${VEIL_KIND_MASK}u) == ${VEIL_KIND}u) {
      let at = c + reachOf(L).cells;
      if (veiled(at, L)) {
        let whole = veilBrick(at & vec3i(-4), L) == 2u;
        kind = 0u;
        size = select(1, 4, whole);
        low = select(c, c & vec3i(-4), whole);
      }
    }
    ` : ''}if (kind != 0u && !through) {
      hit.t = t;
      hit.kind = kind & 0xffffu;
      hit.cell = cell;
      break;
    }
    let out = ((vec3f(low) + ahead * f32(size)) - q0) * k;
    let next = min(out.x, min(out.y, out.z));
    ${withThrough ? `if (kind != 0u && (((kind & 15u) != 11u || L > 1u) && ((kind & 79u) != 76u || L > 2u))) { hit.t = max(next, t); hit.kind = kind & 0xffffu; }` : ''}
    // An unmade sector (#1616) set leaveAt to t: keep the face the ray came in by, not the far face of a sector it
    // never crossed, for a coarser box solid right there. (Everywhere else leaveAt is past t, or the box was left above.)
    let nextT = max(next, t);
    if (leaveAt <= nextT) {
      if (leaveAt > t) {
        let stepX = out.x <= out.y && out.x <= out.z;
        let stepY = !stepX && out.y <= out.z;
        faces = select(select(4u, 2u, stepY), 1u, stepX);
      }
      t = leaveAt;
    } else {
      let stepX = out.x <= out.y && out.x <= out.z;
      let stepY = !stepX && out.y <= out.z;
      faces = select(select(4u, 2u, stepY), 1u, stepX);
      var cNext = clamp(vec3i(floor(q0 + rd * lvScale * nextT)), low, low + vec3i(size - 1));
      if (stepX) { cNext.x = low.x + select(-1, size, rd.x > 0.0); }
      else if (stepY) { cNext.y = low.y + select(-1, size, rd.y > 0.0); }
      else { cNext.z = low.z + select(-1, size, rd.z > 0.0); }
      if (any(cNext < vec3i(0)) || any(cNext >= boxCells)) {
        t = leaveAt;
      } else {
        t = nextT;
        nextC = packCell(cNext);
      }
    }
  }
  hit.left = hit.t < 0.0 && L >= g.levels;
  hit.level = min(L, g.levels - 1u);
  if (hit.t >= 0.0 && !through) {
    ${veilLeaves && world.options.bricks ? 'hitLeaf = leaf; hitLeafAt = vec4i(hit.cell >> vec3u(2u), i32(L));\n    ' : ''}if (leaf != 0u) { hit.kind = pagedKind(leaf, hit.kind); }
    hit.n = faceNormal(faces, rd);
    hit.cell += reachOf(L).cells;
  }
  return hit;
}
${world.options.bricks || world.options.fineSun ? fine.FINER + (world.options.bricks && !withThrough ? fine.FINE : '') : ''}
${withThrough ? `// The whole of a line through everything on it, as the sun's maps ask.
fn trace(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, through: bool, eyed: bool) -> Hit {
  return march(ro, rd, t0, level0, most, wide, spread, rough, through, eyed, 0u);
}` : `// What a ray that looks down from over the sea meets: the sea, where nothing \`met\` stands before it.
fn orSea(ro: vec3f, rd: vec3f, met: Hit, level0: u32) -> Hit {
  var hit = met;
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
}`}
`
}
// Used by visibility, primary and both reflection passes. Packed visibility
// also carries face and level above the low 16 bits of the cell.
export function glassClassWgsl(stock: boolean): string {
  return /* wgsl */ `
// Ignore bit 64 (quarter-cell FINE) so generated house SHOP_PANE sashes match DISPLAY_PANE (#3212).
fn displayPane(kind: u32) -> bool {
  return ${stock ? `(kind & 65471u) == ${DISPLAY_PANE}u` : 'false'};
}
fn glassStock(kind: u32) -> bool {
  ${stock ? `let ci = (kind >> 8u) & 255u;
  return (kind & 15u) == 11u && (kind & 128u) != 0u && ci >= 16u && ci < 248u;` : 'return false;'}
}
fn windowGlass(kind: u32) -> bool {
  return (kind & 15u) == 11u && !glassStock(kind);
}
// Glass cut in quarter cells has a room behind it, that is looked into from three times as far off.
fn glassFar(kind: u32) -> f32 { return select(1.0, 0.3, (kind & 64u) != 0u || displayPane(kind)); }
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
