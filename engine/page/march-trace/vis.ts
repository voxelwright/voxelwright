// The beam pre-pass and the visibility compute passes (full, coarse, flat, edge and the studio podium) (#1603: split from march-trace.ts).
import type { ShaderWorldSpec } from './common.ts'
import { type TraceCodeDeps, CASCADE_BAND, FINER_ON_WGSL, TRACE_PARAMS_WGSL, treeCommonWgsl, VIS_PACK_WGSL } from './common.ts'
import { windFieldBindings, WIND_SAMPLE_WGSL, FOLIAGE_META_PACK_WGSL } from '../wind-field-wgsl.ts'
import { marchTraceCoreWgsl, SASH_GAP_WGSL, VEIL_KIND, VEIL_KIND_MASK } from './core.ts'
import { ROAD_SURFACE, roadCutWgsl } from '../road-surface.ts'
import { HOUSE_SURFACE } from '../house-surface.ts'
import { FAR_WALL_AT, WALL_SURFACE, FAR_WALL_SURFACE, UPPER_WINDOW_WALL_PLANE_WGSL } from '../wall-surface.ts'
import { BRIDGE_MAY_BE, BRIDGE_SURFACE } from '../bridge-surface.ts'
import { SPAN_LINE, SPAN_DECK } from '../march/span.ts'
import { WINDOW_UNLIT_CI } from '../upper-window.ts'
import { RING_WGSL } from '../march-shade/common.ts'

/**
 * Generates Pass 0 — 1/4-Res Conservative Cone Beam Pre-Pass WGSL.
 * Marches at ceil(w/4) x ceil(h/4) into a persistent r32float beamDepth texture.
 * Conservative guarantees (zero clipping of thin wires, poles, roofs, or building corners):
 *  - Treats FINE sub-cell voxels as full cells (never calls refine()).
 *  - Stops immediately on non-empty 4/16/64/256-cell hierarchy nodes whenever cone spacing reaches their tier.
 *  - Inflates tight AABBs by conservative cone margin so a narrow pole inside a larger node cannot slip past.
 *  - Pulls back by max(2.0 / lv.scale, 6.0 * g.pixel * t) cells so Pass 1 always begins strictly in empty air.
 */
export function beamCode(world: ShaderWorldSpec, deps: TraceCodeDeps, behind = false): string {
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
  var lvGrid = GRID;
  var lvBase = 0u;
  var lvSlots = SLOTS;
  var lvRoofs = ROOFS;
  var lvBlockRoofs = BLOCK_ROOFS;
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
      // The whole box and an unmade sector met by its word, as the march walks it (#1616), so the head start it gives
      // is for the same boxes. (Where the march's look leaves early in its band, the coarser box's cells lie within
      // what this box holds by their middles, and the head start stops short of those by its margin.)
      let r = reachOf(L);
      lvScale = lv.scale;
      lvInvScale = 1.0 / lvScale;
      lvCellY = r.cells.y;
      lvWrap = r.wrap;
      lvGrid = levelGrid(L);
      lvBase = levelBase(L);
      lvSlots = levelSlots(L);
      lvRoofs = levelRoofs(L);
      lvBlockRoofs = levelBlockRoofs(L);
      q0 = (ro - r.boxMin) * lvScale;
      rdS = rd * lvScale;
      k = inv * lvInvScale;
      eps = 0.002 * lvInvScale;
      last = vec3i(r.boxSize) - 1;
      let a = -q0 * k;
      let b = (r.boxSize - q0) * k;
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
      if (rd.y < 0.0 && (lv.reach & 0x40000000u) == 0u) {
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
      let w = wrapSec(vec3u(kSec), lvWrap, lvGrid);
      let base = lvBase;
      let sup = w >> vec3u(2u);
      // Cone-conservative column/block roof skip: keep cone strictly above roofTop + cw.
      var roofTop = f32(bitcast<i32>(top[base + lvBlockRoofs + sup.x + (lvGrid.x >> 2u) * sup.z]) - lvCellY);
      var across = 256.0;
      var corner = vec2f((kSec.xz - vec2i(w.xz & vec2u(3u))) * 64);
      var roofOk = cw < 48.0;
      if (!roofOk || q.y <= roofTop + cw) {
        roofTop = f32(bitcast<i32>(top[base + lvRoofs + w.x + lvGrid.x * w.z]) - lvCellY);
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
          // (Four columns may reach past the box's edge, and the look be under their roof only there: it is the next box's then.)
          t = min(down, leaveAt) + eps;
          continue;
        }
      }
      let at = base + lvSlots + 2u * (sup.x + (lvGrid.x >> 2u) * (sup.z + (lvGrid.z >> 2u) * sup.y));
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
        entry = top[base + w.x + lvGrid.x * (w.z + lvGrid.z * w.y)];
        // An unmade sector (UNREADY, #1616) has the uniform bit, so the beam stops before it here, as it should: the
        // pixels' own march goes on into the next coarser box from there.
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
        let node = leafNode(midChild, before(midLo, midHi, bit));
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
/** Words before the second indirect call of a list of what is left for a later pass, and before its entries: both begin where a binding may. */
export const LATER_GO = 64
export const LATER_HEAD = 128
/** Header words for the compacted near-L0 surface refinement list (`cs_vis_near`, #2855). */
export const NEAR_HEAD = 8

/** Puts a ray on such a list to be taken up again, two words from its back: the pixel with the level and the sides it is come to by, and where. `done` runs where there was room. */
const goPutWgsl = (list: string, px: string, how: string, at: string, done: string) => /* wgsl */ `{
      let most = arrayLength(&${list}.list);
      let i = atomicAdd(&${list}.goCount, 1u) & ~TAKEN_UP;
      if (i * 2u + 1u < most) {
        ${list}.list[most - 1u - i * 2u] = ${px}.x | (${px}.y << 13u) | ((${how}) << 26u);
        ${list}.list[most - 2u - i * 2u] = ${at};
        if ((i & 63u) == 0u) {
          let groups = (i >> 6u) + 1u;
          atomicMax(&${list}.goX, min(groups, EDGE_WG_X));
          atomicMax(&${list}.goY, (groups + EDGE_WG_X - 1u) >> 15u);
        }
        ${done}
      }
    }`

/**
 * Generates Pass 1 — Pure Primary Geometry & Glass Visibility Compute Shader WGSL.
 * Reads min of 2x2 beamDepth neighborhood as t0, runs ONLY trace() + optional glass pane discovery,
 * and writes compact vis0 (rgba32uint) + vis1 (rgba32float) with ZERO lighting/paint/localLights registers.
 */
export function visCode(world: ShaderWorldSpec, deps: TraceCodeDeps, behind = false): string {
  const firstBrick = world.options.surveyedWalls && world.options.bricks && !behind && !CASCADE_BAND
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
// What the coarse stage's texture says where a ray is to be taken up again: no hit, and no sky either.
const VIS_UNKNOWN: u32 = 1u;
// Set in the count of a list of rays that are taken up again.
const TAKEN_UP: u32 = 0x80000000u;

@group(1) @binding(4) var vis0CoarseIn: texture_2d<u32>;
@group(1) @binding(5) var vis1CoarseIn: texture_2d<f32>;
@group(1) @binding(6) var<storage, read_write> edgeArgsRW: EdgeArgsRW;
@group(1) @binding(7) var<storage, read_write> edgeListRW: array<u32>;
@group(1) @binding(8) var<storage, read> edgeArgsRO: EdgeArgsRO;
@group(1) @binding(9) var<storage, read> edgeListRO: array<u32>;
@group(1) @binding(10) var treeVeilTex: texture_2d<u32>;
// What one pass leaves for another, two words a pixel (visLater, march/draw.ts). From the front the far walls still to be
// laid smooth (farPut), which cs_vis_walls does; from the back the rays that are taken up again (goPut) by a pass that has
// the whole walk in it, as they look through a pane or go on past the end of a far wall. Before them how many groups are to
// be run and the count of each, and how often a ray may still go on.
struct LaterRW {
  wgX: atomic<u32>, wgY: atomic<u32>, wgZ: u32, count: atomic<u32>, goes: u32, pad: array<u32, ${LATER_GO - 5}>,
  goX: atomic<u32>, goY: atomic<u32>, goZ: u32, goCount: atomic<u32>, goPad: array<u32, ${LATER_HEAD - LATER_GO - 4}>, list: array<u32>,
}
struct LaterRO { wgX: u32, wgY: u32, wgZ: u32, count: u32, goes: u32, pad: array<u32, ${LATER_HEAD - 5}>, list: array<u32> }
@group(1) @binding(11) var<storage, read_write> laterRW: LaterRW;
${world.options.surveyedWalls ? `@group(1) @binding(12) var<storage, read> laterRO: LaterRO;
@group(1) @binding(13) var<storage, read_write> againRW: LaterRW;
struct NearRW { wgX: atomic<u32>, wgY: atomic<u32>, wgZ: u32, count: atomic<u32>, coarse: u32, pad0: u32, pad1: u32, pad2: u32, list: array<u32> }
struct NearRO { wgX: u32, wgY: u32, wgZ: u32, count: u32, coarse: u32, pad0: u32, pad1: u32, pad2: u32, list: array<u32> }
@group(1) @binding(14) var<storage, read> nearRO: NearRO;
@group(1) @binding(15) var<storage, read_write> nearRW: NearRW;` : ''}
// The pane a pass that leaves panes to another met: its level and the sides it was come to by, and where (0: none).
var<private> paneAsk: vec2u = vec2u(0u);
// Where a ray is taken up again (0: it is a new one), the level it is in, and by which sides it came.
var<private> goFrom: f32 = 0.0;
var<private> goLevel: u32 = 0u;
var<private> goCame: u32 = 0u;

var<workgroup> shVis0: array<vec4u, 25>;
var<workgroup> shVis1: array<vec4f, 25>;
var<workgroup> wgEdgeMask: array<atomic<u32>, 2>;
var<workgroup> wgBase: u32;

override MIRRORS: bool = true;
override FAR_MODEL: bool = false;
override UNDERWATER: bool = false;
override USE_FOLIAGE_WARP: bool = false;
// Unveiled L0 foliage bricks are deferred to march-vis-panes (paneAsk) so coarse/edge passes omit traceFoliageBrick (#2855).
override WARP_LATER: bool = false;
// A pane that is looked through is another pass's (\`paneAsk\`): this one is for the first thing a ray meets. The walk on
// behind glass is as much program again as the walk to it, and with it here every ray of a tower street, few of which
// meet such a pane, took half as long again.
override PANES_LATER: bool = false;
${world.options.surveyedWalls ? `override FAR_WALLS: bool = true;
// Far walls are laid smooth in a pass of their own (cs_vis_walls), and this one only says which: beside the walk in one
// program they cost a tower street 14 ms a frame that they do not take by themselves.
override FAR_LATER: bool = false;
// Near L0 surface refinement (road/wall/house/upperWindow/deck/pane) is deferred to cs_vis_near so cs_vis_coarse and
// cs_vis_edges fit in L1 I-cache with zero local-memory spills (#2855).
override NEAR_LATER: bool = false;
// This program is that pass: it is given cells of levels 1 to 5 and nothing else.
override FAR_PASS: bool = false;` : ''}

${treeCommonWgsl(world)}
${VIS_PACK_WGSL}
${WIND_SAMPLE_WGSL}
${FOLIAGE_META_PACK_WGSL}
${deps.GLASS}
${world.options.bricks ? '// The brick the last walk met its cell in (0: a whole node of one kind).\nvar<private> hitLeaf: u32 = 0u;\n// Where that brick is, in bricks from the corner of its level\'s box, and the level.\nvar<private> hitLeafAt: vec4i = vec4i(0);' : ''}
${marchTraceCoreWgsl(world, deps, true, false, true, true)}
${world.options.bricks ? FINER_ON_WGSL : ''}

${SASH_GAP_WGSL}fn leaving(ro: vec3f, rd: vec3f, hit: Hit, whole: bool) -> f32 {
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

${world.options.surveyedWalls ? roadCutWgsl(Boolean(world.options.bricks)) + ROAD_SURFACE + WALL_SURFACE + FAR_WALL_SURFACE + BRIDGE_MAY_BE + BRIDGE_SURFACE + (world.options.bricks ? HOUSE_SURFACE : '') + UPPER_WINDOW_WALL_PLANE_WGSL + SPAN_LINE + SPAN_DECK + `
// The flat fill (cs_vis_flat) goes by how far off a cell's own flat top is, so what it goes by keeps a bridge's steps as
// they are met (and a step is no wall to smooth).
var<private> deckAsMet: bool = false;
// Optional verification gate for cs_vis_flat sloped-road (1) and angled-wall (2) fast paths so storeOpaque remains
// the sole call site for roadHit/wallHit/upperWindowPlane/houseHit/deckHit (#2646).
var<private> flatRefinedReq: u32 = 0u;
var<private> flatWallTurn: u32 = 0u;
var<private> flatWallT: f32 = 0.0;
var<private> flatStored: bool = true;
// Where the ray goes on that met no wall but a cell standing out of one, past its end (farWallHit), and how often it still may.
var<private> farOver: f32 = 0.0;
// The side it goes on by.
var<private> farBy: vec3f = vec3f(0.0);
var<private> farGoes: u32 = 1u;
// What a pass that leaves far walls to cs_vis_walls says of this pixel's (0: nothing).
var<private> farAsk: vec2u = vec2u(0u);
// What a pass that leaves near L0 refinement to cs_vis_near says of this pixel's (0: nothing, #2855).
var<private> nearAsk: u32 = 0u;
var<private> nearCell: vec3i = vec3i(0);
var<private> nearLevel: u32 = 0u;
var<private> nearKind: u32 = 0u;
var<private> nearFace: u32 = 0u;
var<private> nearT: f32 = 0.0;
fn roadKind(cell: vec3i) -> u32 {
  return kindExactAt(cell - g.level[0].cells, 0u);
}
// Whether any far wall is told round the eye (Marcher.farWallField). Where none is there is no pass to leave them to.
fn farWallsTold() -> bool { return roadField[${FAR_WALL_AT + 2}] != 0.0; }
` : ''}
// What is told of a pane on the cell it is in (which way its wall looks, and its coat), 0 where nothing is.
// (The walk asks it of the pane it meets and the store asks again: it is kept. And the walk knows the pane's brick, so the
// way down to it from the top of the tree is spared: over a street of glass towers that way was a millisecond.)
var<private> paneToldAt: vec4i = vec4i(0x7fffffff);
var<private> paneToldIs: u32 = 0u;
fn paneTold(cell: vec3i, level: u32, kind: u32) -> u32 {
  if (!windowGlass(kind)) { return 0u; }
  let at = vec4i(cell, i32(level));
  if (any(at != paneToldAt)) {
    let c = cell - g.level[level].cells;
    var attr = 0u;
    ${world.options.bricks ? `if (hitLeaf != 0u && all(vec4i(c >> vec3u(2u), at.w) == hitLeafAt)) {
      let cc = vec3u(c) & vec3u(3u);
      let bit = cc.x + 4u * cc.z + 16u * cc.y;
      if (has(pool[hitLeaf], pool[hitLeaf + 1u], bit)) { attr = pagedAttr(hitLeaf, bit); }
    } else { attr = pagedSurfaceAt(c, level); }` : 'attr = pagedSurfaceAt(c, level);'}
    paneToldIs = select(0u, attr, ((attr >> 16u) & 15u) == 11u);
    paneToldAt = at;
  }
  return paneToldIs;
}
// Whether it can be looked through by day: no coat on it, no colour, and no picture of a room.
fn paneClear(cell: vec3i, level: u32, kind: u32) -> bool {
  let ci = (kind >> 8u) & 255u;
  return windowGlass(kind) && (ci == 0u || ci == ${WINDOW_UNLIT_CI}u) && !paneHasCoat(kind, paneTold(cell, level, kind));
}
${world.options.surveyedWalls ? RING_WGSL + `
// A wall that looks to "n", with no shade told, as a wall's turn is packed (refinedWall).
fn packTurn(n: vec2f) -> f32 {
  return f32(1u + (u32(round(atan2(n.x, n.y) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u) + (31u << 12u) + (63u << 17u));
}
// Which way a wall of whole cells looks, told from which of the sixteen cells round one hold anything: packed as a wall's
// turn, 0 where that says nothing. Worked out here for glass, whose mirror is traced and drawn by two later passes.
// (Those behind it and then those before it, so that neighbours are asked one after another: the way down the tree is walked
// again only for a cell in another block of sixteen, and the brick is read again only for one in another brick.)
fn ringTurn(c: vec3i, L: u32, faceN: vec3f) -> f32 {
  var outward = vec2f(0.0);
  var block = vec2i(0x7fffffff);
  var brick = vec2i(0x7fffffff);
  // The block: 0 empty, 1 full, else its node, with which bricks it has and where they are.
  var mid = 0u;
  var midHas = vec2u(0u);
  var midChild = 0u;
  var cells = vec2u(0u);
  for (var i = 0u; i < 16u; i++) {
    let side = select(-1, 1, i < 8u);
    let at = c - side * vec3i(RING_OFF[i & 7u].x, 0, RING_OFF[i & 7u].y);
    if (any((at.xz >> vec2u(2u)) != brick)) {
      brick = at.xz >> vec2u(2u);
      if (any((at.xz >> vec2u(4u)) != block)) {
        block = at.xz >> vec2u(4u);
        let entry = sectorOf(at, L);
        mid = 0u;
        if ((entry & UNIFORM) != 0u) { mid = select(0u, 1u, (entry & 0xffffu) != 0u); }
        else if (entry != 0u) {
          mid = midOf(entry, pool[entry], pool[entry + 1u], pool[entry + 2u], at);
          if (mid >= 2u) {
            midHas = vec2u(pool[mid], pool[mid + 1u]);
            midChild = entry + (pool[mid + 2u] & 0xfffffu);
          }
        }
      }
      cells = vec2u(select(0u, 0xffffffffu, mid == 1u));
      if (mid >= 2u) {
        let cl = vec3u(at >> vec3u(2u)) & vec3u(3u);
        let bit = cl.x + 4u * cl.z + 16u * cl.y;
        if (has(midHas.x, midHas.y, bit)) {
          let leaf = leafNode(midChild, before(midHas.x, midHas.y, bit));
          let info = pool[leaf + 3u];
          if ((info & UNIFORM) != 0u) { cells = vec2u(select(0u, 0xffffffffu, (info & 0xffffu) != 0u)); }
          else { cells = vec2u(pool[leaf], pool[leaf + 1u]); }
        }
      }
    }
    let cc = vec3u(at) & vec3u(3u);
    if (has(cells.x, cells.y, cc.x + 4u * cc.z + 16u * cc.y)) { outward += f32(side) * RING_DIR[i & 7u]; }
  }
  if (length(outward) <= 3.3 || dot(outward, faceN.xz) <= 0.0) { return 0.0; }
  return packTurn(outward);
}
` : ''}fn storeOpaque(dest: vec2i, rd: vec3f, cell: vec3i, level: u32, kind: u32, face: u32, t: f32, foliageMeta: f32) {
  let stuff = kind & 15u;
  ${world.options.surveyedWalls ? `if (NEAR_LATER) {
    if (stuff == 13u) {
      textureStore(vis0Out, dest, vec4u(bitcast<vec3u>(cell), packVis0W(kind, level, face, true, false, 0u)));
      textureStore(vis1Out, dest, vec4f(t, -1.0, select(0.0, foliageMeta, foliageMeta > 0.0), visWVal(t, rd)));
    } else {
      let isDeck = deckMayBe(cell, level, kind);
      let isNearL0 = level == 0u && (
        ((stuff == 6u || (kind & 0xff1fu) == 0x0607u || retainingCourse(kind) || hardGroundKind(kind)) && t < 480.0 * ROAD_UNIT)
        || ((g.flags & 16u) == 0u && (
          isSealedUpperWindow(kind)
          || ((kind & 16u) == 0u && (
            (face != 0u && face != 3u && face != 4u && stuff != 6u && stuff != 15u)
            || (face != 0u && (stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 14u))
          ))
        ))
        || (windowGlass(kind) && face != 0u && face != 3u && face != 4u)
      );
      if (isDeck || isNearL0 || (windowGlass(kind) && level <= 1u)) {
        nearAsk = 1u; nearCell = cell; nearLevel = level; nearKind = kind; nearFace = face; nearT = t;
      } else if (FAR_WALLS && (g.flags & 16u) == 0u && bridgeMayBe(cell, level, kind, face)) {
        let c = vec3u(cell - g.level[level].cells);
        let size = vec3u(g.level[level].boxSize);
        let atIdx = c.x + size.x * (c.y + size.y * c.z);
        farAsk = vec2u(atIdx | select(0u, 0x80000000u, level == 0u), select(1u + (level - 1u) * 6u + (face - 1u), face, level == 0u));
      } else if (FAR_WALLS && level >= 1u && level <= 5u && (g.flags & 16u) == 0u
          && (kind & 80u) == 0u && face != 0u && !(face == 3u && rd.y >= -0.01) && ((stuff >= 7u && stuff <= 12u) || stuff == 14u)
          && (farWallsTold() || (FAR_LATER && face != 3u && face != 4u && stuff != 10u && stuff != 14u))) {
        let c = vec3u(cell - g.level[level].cells);
        let size = vec3u(g.level[level].boxSize);
        farAsk = vec2u(c.x + size.x * (c.y + size.y * c.z), 1u + (level - 1u) * 6u + (face - 1u));
      } else if (windowGlass(kind) && face != 0u && face != 3u && face != 4u) {
        nearAsk = 1u; nearCell = cell; nearLevel = level; nearKind = kind; nearFace = face; nearT = t;
      } else {
        textureStore(vis0Out, dest, vec4u(bitcast<vec3u>(cell), packVis0W(kind, level, face, true, false, 0u)));
        textureStore(vis1Out, dest, vec4f(t, -1.0, 0.0, visWVal(t, rd)));
      }
    }
  } else {` : ''}
  var hit = vec3f(t, 0.0, 0.0);
  var side = face;
  var ofCell = cell;
  var ofKind = kind;
  var bits = 0u;
  var visY = -1.0;
  var visZ = 0.0;
  var doStore = true;
  if (stuff == 13u) {
    visZ = select(0.0, foliageMeta, foliageMeta > 0.0);
  } else {
    ${world.options.surveyedWalls ? `var deck = vec2f(0.0);
    if (!FAR_PASS) { deck = deckHit(rd, t, cell, level, kind, face); }
    if (deck.y > 0.0 && !deckAsMet) { hit = vec3f(deck, 0.0); side = 3u; ofCell = deckCell; ofKind = deckKind; }
    if (!FAR_PASS && level == 0u && deck.y == 0.0) {
      if ((stuff == 6u || (kind & 0xff1fu) == 0x0607u || retainingCourse(kind) || hardGroundKind(kind)) && t < 480.0 * ROAD_UNIT) {
        hit = roadHit(rd, t, cell, face, kind);
        side = select(face, 3u, hit.y > 0.0);
        if (edgeKind != 0u) { ofKind = edgeKind; ofCell = edgeCell; }
        // Only the refined top receives the cast finish. Preserve the
        // actual kind and ordinary lighting on the tall vertical wall.
        if (hit.y > 0.0 && hitCoping) { ofKind = (ofKind & ~0xff00u) | 0x0600u; }
        if (nearGutter && (ofKind & 31u) == 6u && hit.y > 0.0) { bits = 0x10000000u; }
        if (hit.y > 0.0 && hitGround) { bits = GROUND_BIT; }
        if (hit.y <= -1024.0) { side = packFace(surfaceNormal(ofKind, hit.y)); }
      }
      var fromWall = false;
      if (hit.y == 0.0 && (g.flags & 16u) == 0u) {
        if (isSealedUpperWindow(kind)) {
          let up = upperWindowPlane(rd, t, cell, kind);
          visY = up.x;
          visZ = up.y;
        } else if ((kind & 80u) == 0u && face != 0u && face != 3u && face != 4u && (stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 12u || stuff == 14u)) {
          let wall = wallHit(rd, t, cell, kind, face);
          if (wall.y > 0.0) { hit = vec3f(wall, 0.0); bits = wallBits(wall.y); fromWall = true; }
        }
        ${world.options.bricks ? `// (A whole cell too: where a wall of whole cells ends in quarter ones, it has a side no plane was told for.)
        if (hit.y == 0.0 && visY == -1.0 && (kind & 16u) == 0u && stuff != 6u && stuff != 15u) {
          let past = wallPast(rd, t, cell, kind, face);
          if (past.packed > 0.0) {
            hit = vec3f(past.t, past.packed, 0.0);
            bits = wallBits(past.packed);
            ofKind = past.kind;
            ofCell = past.cell;
            side = past.face;
          } else {
            let fitted = houseHit(rd, t, kind, face);
            if (fitted.y > 0.0) { hit = vec3f(fitted, 0.0); bits = wallBits(fitted.y); }
          }
        }` : ''}
      }
      if (flatRefinedReq != 0u) {
        if (flatRefinedReq == 1u) {
          doStore = hit.y > 0.0 && (bits & ~GROUND_BIT) == 0u && abs(hit.x - t) < 0.75 * ROAD_UNIT;
        } else {
          doStore = fromWall && (((u32(hit.y) - 1u) & 4095u) == flatWallTurn) && abs(hit.x - flatWallT) < 0.15 * ROAD_UNIT;
        }
        flatStored = doStore;
      }
    } else if (flatRefinedReq != 0u) {
      doStore = false;
      flatStored = false;
    }
    if (FAR_WALLS && doStore && deck.y == 0.0 && hit.y == 0.0 && visY == -1.0 && (g.flags & 16u) == 0u
        && bridgeMayBe(cell, level, kind, face)) {
      if (FAR_LATER) {
        let c = vec3u(cell - g.level[level].cells);
        let size = vec3u(g.level[level].boxSize);
        let atIdx = c.x + size.x * (c.y + size.y * c.z);
        farAsk = vec2u(atIdx | select(0u, 0x80000000u, level == 0u), select(1u + (level - 1u) * 6u + (face - 1u), face, level == 0u));
        doStore = false;
      } else {
        let br = bridgeHit(rd, t, cell, level, kind, face);
        if (br.over > 0.0 && farGoes > 0u) {
          farOver = br.over;
          doStore = false;
          flatStored = false;
        } else if (br.hit) {
          hit = vec3f(br.t, br.packed, 0.0);
          bits = br.bits;
          ofCell = br.cell;
          ofKind = br.kind;
          side = br.face;
        }
      }
    }
    // (With no far wall told a side is still left to that pass, where which way it looks is worked out: beside the walk that
    // alone cost a street of the released city a millisecond and a half.)
    if (FAR_WALLS && doStore && level >= 1u && level <= 5u && deck.y == 0.0 && hit.y == 0.0 && (g.flags & 16u) == 0u
        && (kind & 80u) == 0u && face != 0u && !(face == 3u && rd.y >= -0.01) && ((stuff >= 7u && stuff <= 12u) || stuff == 14u)
        && (farWallsTold() || (FAR_LATER && face != 3u && face != 4u && stuff != 10u && stuff != 14u))) {
      if (FAR_LATER) {
        let c = vec3u(cell - g.level[level].cells);
        let size = vec3u(g.level[level].boxSize);
        farAsk = vec2u(c.x + size.x * (c.y + size.y * c.z), 1u + (level - 1u) * 6u + (face - 1u));
        doStore = false;
      } else {
        let fw = farWallHit(rd, t, cell, level, kind, face);
        if (fw.over > 0.0 && farGoes > 0u) {
          farOver = fw.over;
          farBy = unpackFace(fw.by);
          doStore = false;
          flatStored = false;
        } else if (fw.packed != 0.0) {
          hit = vec3f(fw.t, fw.packed, 0.0);
          bits = wallBits(fw.packed);
          ofCell = fw.cell;
          ofKind = fw.kind;
          side = fw.face;
        } else if (fw.face != face) {
          hit = vec3f(fw.t, 0.0, 0.0);
          ofCell = fw.cell;
          ofKind = fw.kind;
          side = fw.face;
        }
      }
    }
    if (!doStore) {
      // (Another pass's, or another's look again: nothing of it is told here.)
    } else if (windowGlass(ofKind) && side != 0u && side != 3u && side != 4u) {
      let attr = paneTold(ofCell, level, ofKind);
      if (level == 0u || hit.y == 0.0) {
        let told = paneBearing(attr, rd);
        if (any(told != vec3f(0.0))) { hit = vec3f(hit.x, packTurn(told.xz), 0.0); bits = wallBits(hit.y); }
        else if (!FAR_LATER && level > 0u && level <= 5u && hit.y == 0.0) {
          let turn = ringTurn(ofCell - g.level[level].cells, level, unpackFace(side));
          if (turn > 0.0) { hit = vec3f(t, turn, 0.0); bits = wallBits(turn); }
        }
      }
      if (paneHasCoat(ofKind, attr)) { bits |= COATED; }
    } else if (!FAR_LATER && hit.y == 0.0 && level > 0u && level <= 5u && side != 0u && side != 3u && side != 4u && deck.y == 0.0
        && (stuff == 8u || stuff == 9u || stuff == 12u || (stuff == 7u && solidAt(cell - g.level[level].cells + vec3i(0, 1, 0), level)))) {
      // (Paving with nothing over it is a kerb or a step of the ground.)
      let turn = ringTurn(cell - g.level[level].cells, level, unpackFace(side));
      if (turn > 0.0) { hit = vec3f(t, turn, 0.0); bits = wallBits(turn); }
    }` : ''}
    if (visZ == 0.0 && visY == -1.0) {
      visY = hit.z - 1.0;
      visZ = hit.y;
    }
  }
  if (doStore) {
    textureStore(vis0Out, dest, vec4u(bitcast<vec3u>(ofCell), packVis0W(ofKind, level, side, true, false, 0u) | bits));
    // Opaque hits leave pane distance negative, carrying a signed water bias (or packed upper-window parallax frame).
    textureStore(vis1Out, dest, vec4f(hit.x, visY, visZ, visWVal(hit.x, rd)));
  }
  ${world.options.surveyedWalls ? '}' : ''}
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

// What the primary ray and the four panes after it may each ask for (the cells of finer cells it is turned away from, and
// the walk that meets something), and 43 skips of the far model's ground between them.
const PANES_MOST = 5u;
override LEGS: u32 = PANES_MOST * (${world.options.bricks ? 'FINE_TRIES' : '0u'} + 1u) + 43u;
// One loop with one march() in it (#1597, #1880): the primary hit, each cell of finer cells it is turned away from, the
// far model's ground and up to 4 panes of glass all come back to the same leg. Every call is another whole copy of the
// walk in the program, and its registers with it: keep it at one.
fn tracePixel(px: vec2u, storeCoord: vec2i) {
  work = 0u;
  visPx = vec2f(px);
  cascadePx = visPx + floor((tp.jitter.xy + vec2f(0.5)) * 4.0);
  ditherOn = (g.flags & (64u | 256u)) == 0u;
  handoverJit = tp.jitter.xy;
  let rd = visRay(px);
  ${behind ? `let toward = dot(rd, g.starts.xyz);
  let begins = select(0.0, max(0.0, (g.starts.w - dot(g.eye, g.starts.xyz)) / toward), toward != 0.0);` : 'let begins = 0.0;'}
  var tCur = begins;
  if (goFrom == 0.0 && tp.beamFull.z != 0u) {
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
  var cameBy = 0u;
  var seg = 0u;
  var segLvl = 0u;
  var tries = 0u;
  var wideCur = 0.0;
  var spreadCur = g.pixel * g.detail;
  var inPane = false;
  var pane1T = 0.0;
  var pane1Kind = 0u;
  var pane1N = vec3f(0.0);
  var outAgain = false;
  var pane1Level = 0u;
  var totalThick = 0.0;
  var lastLeave = 0.0;
  var hit1: Hit;
  hit1.t = -1.0;
  var hit2: Hit;
  hit2.t = -1.0;

  if (goFrom > 0.0) { tCur = goFrom; lvlCur = goLevel; segLvl = goLevel; cameBy = goCame; }
  ${world.options.surveyedWalls ? `farGoes = select(0u, 8u, FAR_WALLS && !FAR_LATER);
  loop {
  farOver = 0.0;` : ''}
  for (var leg = 0u; leg < LEGS; leg++) {
    var hit = march(g.eye, rd, tCur, lvlCur, mostCur, wideCur, spreadCur, false, false, true, cameBy);
    if (WARP_LATER && warpAsk) {
      paneAsk = vec2u(1u + hit.level * 8u + faceBits(hit.n != vec3f(0.0)), bitcast<u32>(max(hit.t, 1e-6)));
      break;
    }
    if (FAR_MODEL && hit.t >= 0.0 && looks.far.w > 0.0) {
      let past = pastFar(rd, hit.t, 0.002 / g.level[hit.level].scale, (g.flags & 64u) != 0u);
      if (past > hit.t) {
        tCur = past;
        lvlCur = hit.level;
        cameBy = faceBits(hit.n != vec3f(0.0));
        continue;
      }
      if (past < 0.0) { hit.t = -1.0; hit.left = true; }
    }
    // (Where another pass is to take the ray up again.)
    let metT = hit.t;
    let metBy = faceBits(hit.n != vec3f(0.0));
    ${world.options.bricks ? `if ((hit.kind & 64u) != 0u && hit.t >= 0.0 && hitLeaf != 0u && tries < FINE_TRIES && (wideCur + spreadCur * hit.t) * g.level[hit.level].scale < 1.0) {
      let f = finerOn(g.eye, rd, hit, hitLeaf, vec2u(${VEIL_KIND_MASK}u, ${VEIL_KIND}u));
      if (f.kind == 0u) {
        tCur = f.leave;
        lvlCur = hit.level;
        cameBy = faceBits(f.side != vec3f(0.0));
        tries++;
        continue;
      }
      hit.t = f.t;
      hit.kind = f.kind;
      hit.n = f.n;
      hit.out = f.out;
      hit.cell = finerCell + g.level[hit.level].cells;
    }` : ''}
    hit = orSea(g.eye, rd, hit, segLvl);
    if (PANES_LATER || !inPane) {
      if (UNDERWATER && (g.flags & 128u) != 0u && rd.y > 0.0 && hit.t > (g.sea - g.eye.y) / rd.y) {
        hit.t = -1.0;
      }
      hit1 = hit;
      if (hit.t < 0.0) { break; }
      // When MIRRORS is active and the primary ray meets face-on glass at L0..L1, walk past the pane and trace
      // the surface behind it so Pass 2 shades both layers with zero primary ray-march registers.
      if (MIRRORS && (!UNDERWATER || (g.flags & 128u) == 0u) && (g.flags & 16u) == 0u && windowGlass(hit.kind) && !isSealedUpperWindow(hit.kind) && hit.level <= 1u) {
        let scale = g.level[hit.level].scale;
        let across = 1.0 / (scale * max(hit.t, 1.0) * g.pixel);
        // (A coated pane, #2580, shows the street and the sky by day and its own light by night, and never the room: it is asked
        // first, as which way a pane looks takes a dozen looks at the cells round it, and a tower is all coated panes.)
        var attr1 = 0u;
        var goes = across >= GLASS_THROUGH * glassFar(hit.kind) && GLASS_PANES > 1u;
        if (goes) {
          attr1 = paneTold(hit.cell, hit.level, hit.kind);
          goes = !paneHasCoat(hit.kind, attr1);
        }
        if (goes && !PANES_LATER) {
          let told1 = paneBearing(attr1, rd);
          let told = any(told1 != vec3f(0.0));
          ${world.options.surveyedWalls && world.options.bricks ? `if ((hit.kind & 64u) != 0u && !(told && abs(hit.n.y) < 0.5)) { hit.n = paneFace(rd, hit.t, hit.n, hit.level); }
          if (!told) { hit.n = panePlane(rd, hit.t, hit.n); }` : ''}
          if (told && abs(hit.n.y) < 0.5) { hit.n = told1; }
          var n1 = hit.n;
          if (dot(n1, n1) < 0.5) { n1 = -rd; }
          let polished = (hit.kind & 128u) != 0u && !displayPane(hit.kind);
          goes = !polished && sashMirror(hit.kind, rd, n1) < 0.33;
        } else if (goes && PANES_LATER) {
          // Defer uncoated non-polished panes without compiling paneFace/panePlane/sashMirror into coarse/edges (#2855).
          let polished = (hit.kind & 128u) != 0u && !displayPane(hit.kind);
          goes = !polished;
        }
        if (goes && PANES_LATER) {
          paneAsk = vec2u(1u + hit.level * 8u + metBy, bitcast<u32>(max(metT, 1e-6)));
          break;
        }
        if (goes && !PANES_LATER) {
          let whole = (hit.kind & 64u) != 0u && hit.t * g.pixel * max(g.detail, 2.0) * 2.0 * scale >= 1.0;
          var leave = leaving(g.eye, rd, hit, whole);
          if ((hit.kind & 64u) == 0u || whole) { leave = paneEnd(rd, hit, leave); }${world.options.surveyedWalls && world.options.bricks ? ' else { leave = paneOut(rd, leave, hit.level); }' : ''}
          pane1T = hit.t;
          pane1Kind = hit.kind;
          pane1N = hit.n;
          pane1Level = hit.level;
          totalThick = max(leave - pane1T, 0.0);
          lastLeave = leave;
          tCur = leave;
          lvlCur = hit.level;
          mostCur = min(g.most, 128u);
          spreadCur = g.pixel * max(g.detail, 2.0);
          wideCur = tCur * spreadCur;
          inPane = true;
          segLvl = lvlCur; cameBy = 0u; tries = 0u; seg++;
          continue;
        }
      }
      break;
    } else {
      hit2 = hit;
      if (hit2.t < 0.0) { break; }
      let sc2 = g.level[hit2.level].scale;
      var gap = 0.01;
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
        // (Between two steps of a sheet cut in quarter cells there is air too, less than half a cell of it.)
        if ((pane1Kind & 64u) != 0u) { gap = max(gap, 0.5); }
      }
      // One sheet in a wall at a bearing is a flight of steps, met again and again by a ray along it (#2580): what lies no
      // deeper into the wall than the sheet itself is the sheet, and the ray goes on from its far side in one go. (The ray
      // widens behind the pane, so the next step can be one of a coarser level.)
      let into = abs(dot(rd, pane1N));
      let quarters = (pane1Kind & 64u) != 0u && hit2.level == pane1Level && hit2.t * g.pixel * max(g.detail, 2.0) * 2.0 * sc2 < 1.0;
      let sheet = select(2.2, 0.8, quarters) / sc2;
      if (windowGlass(hit2.kind) && !displayPane(pane1Kind) && seg < PANES_MOST - 1u && abs(pane1N.y) < 0.5
          && into > 0.01 && (hit2.t - pane1T) * into < sheet) {
        lastLeave = pane1T + sheet / into;
        tCur = lastLeave; lvlCur = hit2.level; wideCur = tCur * spreadCur;
        segLvl = lvlCur; cameBy = 0u; tries = 0u; seg++;
        hit2.t = -1.0;
        continue;
      }
      if (windowGlass(hit2.kind) && hit2.t <= lastLeave + gap / sc2 && seg < PANES_MOST - 1u) {
        let whole2 = (hit2.kind & 64u) != 0u && hit2.t * g.pixel * max(g.detail, 2.0) * 2.0 * sc2 >= 1.0;
        var lv2 = leaving(g.eye, rd, hit2, whole2);
        if ((hit2.kind & 64u) == 0u || whole2) { lv2 = paneEnd(rd, hit2, lv2); }${world.options.surveyedWalls && world.options.bricks ? ' else { lv2 = paneOut(rd, lv2, hit2.level); }' : ''}
        totalThick += max(lv2 - hit2.t, 0.0);
        lastLeave = lv2; tCur = lv2; lvlCur = hit2.level; wideCur = tCur * spreadCur;
        segLvl = lvlCur; cameBy = 0u; tries = 0u; seg++;
        hit2.t = -1.0;
        continue;
      }
      // The far side of a room that is looked right through: the street goes on behind its pane too.
      if (!displayPane(pane1Kind) && abs(hit2.n.y) < 0.5 && seg < PANES_MOST - 1u && paneClear(hit2.cell, hit2.level, hit2.kind)) {
        let whole3 = (hit2.kind & 64u) != 0u && hit2.t * g.pixel * max(g.detail, 2.0) * 2.0 * sc2 >= 1.0;
        var lv3 = leaving(g.eye, rd, hit2, whole3);
        if ((hit2.kind & 64u) == 0u || whole3) { lv3 = paneEnd(rd, hit2, lv3); }${world.options.surveyedWalls && world.options.bricks ? ' else { lv3 = paneOut(rd, lv3, hit2.level); }' : ''}
        outAgain = true;
        lastLeave = lv3; tCur = lv3; lvlCur = hit2.level; wideCur = tCur * spreadCur;
        segLvl = lvlCur; cameBy = 0u; tries = 0u; seg++;
        hit2.t = -1.0;
        continue;
      }
      break;
    }
  }
  if ((PANES_LATER || WARP_LATER) && paneAsk.x != 0u) { return; }
  // The store and the surface it works out wait for the loop's end, where every ray of a thread does them together.
  if ((PANES_LATER || !inPane) && hit1.t >= 0.0) {
    storeOpaque(storeCoord, rd, hit1.cell, hit1.level, hit1.kind, packFace(hit1.n), hit1.t, hitFoliageMeta);
    ${world.options.surveyedWalls ? `if (!FAR_LATER && farOver > 0.0) {
      // (On from the far side of the cell at least, and into the next by the side it is left by.)
      let lv = g.level[hit1.level];
      let q0 = (g.eye - lv.boxMin) * lv.scale;
      let out = ((vec3f(hit1.cell - lv.cells) + max(sign(rd), vec3f(0.0))) - q0) / (rd * lv.scale);
      let left = min(out.x, min(out.y, out.z));
      tCur = max(left, farOver) + 0.002 / lv.scale;
      cameBy = select(faceBits(out == vec3f(left)), faceBits(farBy != vec3f(0.0)), farOver > left);
      lvlCur = hit1.level;
      segLvl = hit1.level;
      tries = 0u;
      hit1.t = -1.0;
      farGoes--;
      continue;
    }` : ''}
    return;
  }
  if (PANES_LATER || !inPane) {
    textureStore(vis0Out, storeCoord, vec4u(0u, 0u, 0u, 0u));
    textureStore(vis1Out, storeCoord, vec4f(-1.0, -1.0, 0.0, visWVal(-1.0, rd)));
    return;
  }
  ${world.options.surveyedWalls ? 'break; }' : ''}
  // A sheet is as thick as it was cut, however many of its steps the ray went through: 5 cm (\`houses\`).
  if ((pane1Kind & 64u) != 0u && !displayPane(pane1Kind) && abs(pane1N.y) < 0.5) {
    totalThick = min(0.5 / max(abs(dot(rd, pane1N)), 0.1), 4.0);
  }
  let valid2 = hit2.t >= 0.0;
  let cell2 = select(vec3u(0u), bitcast<vec3u>(hit2.cell), valid2);
  let w2 = packVis0W(select(0u, hit2.kind, valid2), select(0u, hit2.level, valid2), select(0u, packFace(hit2.n), valid2), valid2, true, pane1Level);
  textureStore(vis0Out, storeCoord, vec4u(cell2, w2));
  textureStore(vis1Out, storeCoord, vec4f(hit2.t, pane1T, packPaneMeta(pane1Kind, pane1N, totalThick, outAgain), visWVal(hit2.t, rd)));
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
  ${world.options.surveyedWalls ? 'deckAsMet = true;' : ''}
  tracePixel(px, vec2i(gid.xy));
  if ((PANES_LATER || WARP_LATER) && paneAsk.x != 0u) {
    // The flat stage sees this exact pixel again after the coarse lists
    // have been reset. Preserve its restart, keeping neighbours unknown.
    textureStore(vis0Out, vec2i(gid.xy), vec4u(paneAsk, 0u, VIS_UNKNOWN));
    textureStore(vis1Out, vec2i(gid.xy), vec4f(-1.0, -1.0, 0.0, 0.0));
  }
  ${world.options.surveyedWalls ? 'if (NEAR_LATER && nearAsk != 0u) { nearPut(px); }\n  if (FAR_LATER && farAsk.y != 0u) { farPut(px, true); }' : ''}
}
${world.options.surveyedWalls ? `
// Puts this pixel's near L0 / deck / pane surface on the list for cs_vis_near (4 words: px, exact t, local cell index, kind/level/face, #2855).
fn nearPut(px: vec2u) {
  let at = atomicAdd(&nearRW.count, 1u);
  if (at * 4u + 3u >= arrayLength(&nearRW.list)) { return; }
  let lv = g.level[nearLevel];
  let c = vec3u(nearCell - lv.cells);
  let size = vec3u(lv.boxSize);
  let atIdx = c.x + size.x * (c.y + size.y * c.z);
  nearRW.list[at * 4u + 0u] = px.x | (px.y << 13u);
  nearRW.list[at * 4u + 1u] = bitcast<u32>(nearT);
  nearRW.list[at * 4u + 2u] = atIdx;
  nearRW.list[at * 4u + 3u] = (nearKind & 0xffffu) | ((nearLevel & 15u) << 16u) | ((nearFace & 7u) << 20u);
  if ((at & 63u) == 0u) {
    let groups = (at >> 6u) + 1u;
    atomicMax(&nearRW.wgX, min(groups, EDGE_WG_X));
    atomicMax(&nearRW.wgY, (groups + EDGE_WG_X - 1u) >> 15u);
  }
}
// Puts this pixel's far wall on the list: its cell, and the pixel, the level and the side (farAsk), with the coarse stage's told apart.
fn farPut(px: vec2u, coarse: bool) {
  let at = atomicAdd(&laterRW.count, 1u);
  if (at * 2u + 1u >= arrayLength(&laterRW.list)) { return; }
  laterRW.list[at * 2u] = farAsk.x;
  laterRW.list[at * 2u + 1u] = px.x | (px.y << 13u) | (farAsk.y << 26u) | select(0u, 0x80000000u, coarse);
  if ((at & 63u) == 0u) {
    let groups = (at >> 6u) + 1u;
    atomicMax(&laterRW.wgX, min(groups, EDGE_WG_X));
    atomicMax(&laterRW.wgY, (groups + EDGE_WG_X - 1u) >> 15u);
  }
}
// Far walls laid smooth, of the pixels the coarse stage or the edge stage left to it (FAR_LATER).
@compute @workgroup_size(64, 1, 1)
fn cs_vis_walls(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.y * (EDGE_WG_X * 64u) + gid.x;
  if (idx >= laterRO.count || idx * 2u + 1u >= arrayLength(&laterRO.list)) { return; }
  let atRaw = laterRO.list[idx * 2u];
  let told = laterRO.list[idx * 2u + 1u];
  let px = vec2u(told & 8191u, (told >> 13u) & 8191u);
  let coarse = (told >> 31u) != 0u;
  let code = ((told >> 26u) & 31u) - 1u;
  let isL0 = (atRaw & 0x80000000u) != 0u;
  let at = atRaw & 0x7fffffffu;
  let level = select(1u + code / 6u, 0u, isL0);
  let face = select(1u + code % 6u, code + 1u, isL0);
  let lv = g.level[level];
  let size = vec3u(lv.boxSize);
  let local = vec3i(vec3u(at % size.x, (at / size.x) % size.y, at / (size.x * size.y)));
  let kind = kindExactAt(local, level);
  let rd = visRay(px);
  // (Where the ray meets the plane of the side it came in by.)
  let n = unpackFace(face);
  let plane = lv.boxMin + (vec3f(local) + max(n, vec3f(0.0))) / lv.scale;
  let t = dot((plane - g.eye) / rd, abs(n));
  let dest = vec2i(select(px, (px - tp.onlyRect.xy) >> vec2u(1u), coarse));
  work = 1u;
  deckAsMet = coarse;
  farGoes = select(min(laterRO.goes, 1u), 1u, coarse);
  // (Twice where it was to go on and the list of those that do is full.)
  for (var turn = 0u; turn < 2u; turn++) {
    farOver = 0.0;
    storeOpaque(dest, rd, local + lv.cells, level, kind, face, t, 0.0);
    if (farOver == 0.0) { break; }
    if (coarse) {
      // (Nothing of it is known yet: the flat stage leaves it and what is round it to the edge stage.)
      textureStore(vis0Out, dest, vec4u(0u, 0u, 0u, VIS_UNKNOWN));
      textureStore(vis1Out, dest, vec4f(-1.0, -1.0, 0.0, 0.0));
      break;
    }
    // (On from the far side of the cell at least, and into the next by the side it is left by.)
    let q0 = (g.eye - lv.boxMin) * lv.scale;
    let out = ((vec3f(local) + max(sign(rd), vec3f(0.0))) - q0) / (rd * lv.scale);
    let left = min(out.x, min(out.y, out.z));
    let came = select(faceBits(out == vec3f(left)), faceBits(farBy != vec3f(0.0)), farOver > left);
    // The list is as long as an eighth of the picture: they are the edges of towers against the sky.
    ${goPutWgsl('againRW', 'px', '1u + level * 8u + came', 'bitcast<u32>(max(left, farOver) + 0.002 / lv.scale)', 'break;')}
    farGoes = 0u;
  }
}
// Near L0 surface refinement (road/wall/house/upperWindow/deck/pane) split out of coarse and edge marching (#2855).
@compute @workgroup_size(64, 1, 1)
fn cs_vis_near(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.y * (EDGE_WG_X * 64u) + gid.x;
  if (idx >= nearRO.count || idx * 4u + 3u >= arrayLength(&nearRO.list)) { return; }
  let w0 = nearRO.list[idx * 4u + 0u];
  let t = bitcast<f32>(nearRO.list[idx * 4u + 1u]);
  let at = nearRO.list[idx * 4u + 2u];
  let w3 = nearRO.list[idx * 4u + 3u];
  let px = vec2u(w0 & 8191u, (w0 >> 13u) & 8191u);
  let kind = w3 & 0xffffu;
  let level = (w3 >> 16u) & 15u;
  let face = (w3 >> 20u) & 7u;
  let coarse = nearRO.coarse != 0u;
  let lv = g.level[level];
  let size = vec3u(lv.boxSize);
  let local = vec3i(vec3u(at % size.x, (at / size.x) % size.y, at / (size.x * size.y)));
  let rd = visRay(px);
  let dest = vec2i(select(px, (px - tp.onlyRect.xy) >> vec2u(1u), coarse));
  work = 1u;
  deckAsMet = coarse;
  farAsk = vec2u(0u);
  storeOpaque(dest, rd, local + lv.cells, level, kind, face, t, 0.0);
  if (FAR_LATER && farAsk.y != 0u) { farPut(px, coarse); }
}` : ''}

// Sealed upper-story windows and glassStock are single-hit opaque in tracePixel and never enter multi-pane traversal (#2646).
fn flatNeedsGlassTrace(kind: u32, level: u32) -> bool {
  return MIRRORS && level <= 1u && windowGlass(kind) && !isSealedUpperWindow(kind);
}

// Exact uniform kind or mixed brick address, zero for air. Keep the
// uniform mid's real kind (midOf only returns an occupancy bit for it).
fn flatBrickAt(c: vec3i, L: u32) -> vec2u {
  var brick = vec2u(0u);
  let entry = sectorOf(c, L);
  if ((entry & UNIFORM) != 0u) {
    brick.x = entry & 0xffffu;
  } else if (entry != 0u) {
    let rootLo = pool[entry];
    let rootHi = pool[entry + 1u];
    let cm = vec3u(c >> vec3u(4u)) & vec3u(3u);
    let rbit = cm.x + 4u * cm.z + 16u * cm.y;
    if (has(rootLo, rootHi, rbit)) {
      let mid = entry + (pool[entry + 2u] & 0xfffffu) + 4u * before(rootLo, rootHi, rbit);
      let mInfo = pool[mid + 3u];
      if ((mInfo & UNIFORM) != 0u) {
        brick.x = mInfo & 0xffffu;
      } else {
        let midLo = pool[mid];
        let midHi = pool[mid + 1u];
        let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
        let mbit = cl.x + 4u * cl.z + 16u * cl.y;
        if (has(midLo, midHi, mbit)) {
          let midChild = entry + (pool[mid + 2u] & 0xfffffu);
          let leaf = leafNode(midChild, before(midLo, midHi, mbit));
          let info = pool[leaf + 3u];
          if ((info & UNIFORM) != 0u) { brick.x = info & 0xffffu; }
          else { brick.y = leaf; }
        }
      }
    }
  }
  return brick;
}

fn flatProbePair(hitCell: vec3i, frontCell: vec3i, L: u32) -> vec2u {
  let brick = flatBrickAt(hitCell, L);
  var hitKind = brick.x;
  var frontSolid = 0u;
  // Retain the hit mask for the common same-brick pair. Crossings share
  // one solidAt instead of inlining it at each uniform exit.
  var brickMask = vec2u(0xffffffffu);
  if (brick.y != 0u) {
    brickMask = vec2u(pool[brick.y], pool[brick.y + 1u]);
    let cc = vec3u(hitCell) & vec3u(3u);
    let bit = cc.x + 4u * cc.z + 16u * cc.y;
    if (has(brickMask.x, brickMask.y, bit)) { hitKind = pagedKind(brick.y, bit); }
  }
  if (hitKind != 0u) {
    if (all((hitCell >> vec3u(2u)) == (frontCell >> vec3u(2u)))) {
      let cc = vec3u(frontCell) & vec3u(3u);
      frontSolid = u32(has(brickMask.x, brickMask.y, cc.x + 4u * cc.z + 16u * cc.y));
    } else {
      frontSolid = u32(solidAt(frontCell, L));
    }
  }
  return vec2u(hitKind, frontSolid);
}

${firstBrick ? `// A beam that starts in the very brick it hits needs no second tree
// walk. Intersect its occupied bounds exactly as march does. Only accept
// an occupied entry cell, so no earlier cell or skipped fine run can hide
// an occluder. A zero kind leaves the pixel to the ordinary edge walk.
fn flatBrickWall(rd: vec3f, start: f32) -> Hit {
  var hit: Hit;
  let lv = g.level[0];
  let r = reachOf(0u);
  let q0 = (g.eye - r.boxMin) * lv.scale;
  let q = q0 + rd * lv.scale * start;
  let c = vec3i(floor(q));
  let local = c + r.cells - lv.cells;
  let home = (c >> vec3u(2u)) * 4;
  let w = wrapSec(vec3u(c >> vec3u(6u)), r.wrap, GRID);
  // Stay in the ready box, away from the sea, level fade and even the
  // shortest possible far-model handover. The full walk owns wider rays.
  // The diagonal of a four-cell brick is shorter than seven L0 cells.
  let limit = start + 7.0;
  let reach = select(looks.far.w, min(looks.far.w, looks.wedge.w), looks.wedge.z > 0.0);
  if (all(local >= vec3i(0)) && all(local < vec3i(lv.boxSize))
      && f32(home.y) > (g.sea - r.boxMin.y) * lv.scale
      && (!FAR_MODEL || looks.far.w <= 0.0 || limit < 0.9 * reach)
      && (g.levels == 1u || top[FADE_BASE + w.x + GRID.x * w.z] == 0u)
      && g.pixel * g.detail * limit * lv.scale < 1.0) {
    let leaf = flatBrickAt(local, 0u).y;
    if (leaf != 0u) {
      let info = pool[leaf + 3u];
      let low = home + vec3i((vec3u(info) >> vec3u(16u, 18u, 20u)) & vec3u(3u));
      let high = home + vec3i(((vec3u(info) >> vec3u(22u, 24u, 26u)) & vec3u(3u)) + 1u);
      let inv = sign(rd) / max(abs(rd), vec3f(0.00001));
      let m = meet(vec3f(low), vec3f(high), q0, inv / lv.scale);
      let t = max(m.near.x, max(m.near.y, m.near.z));
      // A cell-edge tie can inherit a different entry face from an
      // enclosing node. Leave those and the entire warped canopy to march.
      let p = q0 + rd * lv.scale * t;
      let onGrid = abs(p - round(p)) < vec3f(0.001);
      if ((info & 15u) != 13u && t > start && t < min(limit, m.leave) && countOneBits(faceBits(onGrid)) == 1u) {
        let ex = m.near.x == t;
        let ey = !ex && m.near.y == t;
        let cell = enterCell(p, low, high, rd, ex, ey);
        let cc = vec3u(cell) & vec3u(3u);
        let at = cc.x + 4u * cc.z + 16u * cc.y;
        if (has(pool[leaf], pool[leaf + 1u], at)) {
          hit.t = t;
          hit.n = faceNormal(select(select(4u, 2u, ey), 1u, ex), rd);
          hit.cell = cell + r.cells;
          hit.kind = pagedKind(leaf, at);
          if ((hit.kind & 15u) != 13u && (hit.kind & 64u) != 0u && FINE_TRIES > 0u) {
            let f = finerOn(g.eye, rd, hit, leaf, vec2u(${VEIL_KIND_MASK}u, ${VEIL_KIND}u));
            hit.kind = f.kind;
            hit.t = f.t;
            hit.n = f.n;
            hit.cell = finerCell + lv.cells;
          }
          let stuff = hit.kind & 15u;
          if ((hit.kind & 16u) != 0u || !(stuff == 7u || stuff == 8u || stuff == 9u || stuff == 10u || stuff == 14u)) {
            hit.kind = 0u;
          }
        }
      }
    }
  }
  return hit;
}
` : ''}
// An empty column proves the entire segment from the beam to sea is
// clear. Check the march's full reaches, including unmade skirts. A ray
// crossing a column or starting near a finer box keeps the normal walk.
fn flatSeaClear(rd: vec3f, start: f32, seaT: f32) -> bool {
  let a = g.eye + rd * start;
  let b = g.eye + rd * seaT;
  var clear = false;
  for (var L = 0u; L < g.levels; L++) {
    let r = reachOf(L);
    let scale = g.level[L].scale;
    let lo = (min(a.xz, b.xz) - r.boxMin.xz) * scale;
    let hi = (max(a.xz, b.xz) - r.boxMin.xz) * scale;
    if (any(hi < vec2f(-1.0)) || any(lo > r.boxSize.xz + 1.0)) { continue; }
    let sec = floor(lo / 64.0);
    if (any(lo < sec * 64.0 + 0.01) || any(hi >= sec * 64.0 + 63.99)
        || any(lo < vec2f(1.0)) || any(hi >= r.boxSize.xz - 1.0)
        || (a.y - r.boxMin.y) * scale >= r.boxSize.y - 1.0 || g.sea <= r.boxMin.y) { break; }
    let grid = levelGrid(L);
    let w = wrapSec(vec3u(u32(sec.x), 0u, u32(sec.y)), r.wrap, grid);
    let roof = bitcast<i32>(top[levelBase(L) + levelRoofs(L) + w.x + grid.x * w.z]);
    // Unmade columns count to the top of the box. No solid hit means
    // pastFar has nothing to reject, just as in tracePixel before orSea.
    let roofY = f32(roof - r.cells.y);
    // Repeat the march's roof/sea comparison in ray space as well. A
    // rounded-down roof time at sea level could otherwise expose a cell.
    let invY = -1.0 / max(-rd.y, 0.00001);
    let down = (roofY - (g.eye.y - r.boxMin.y) * scale) * (invY / g.level[L].scale);
    clear = roofY <= (g.sea - r.boxMin.y) * scale && down >= (g.sea - g.eye.y) * invY;
    break;
  }
  return clear;
}

// Stage 2: Workgroup-cached coarse texel fetch (25 reads / 64 pixels), uniform analytic plane fill,
// surveyed road/wall projective fill, open-sea plane fill, and Morton-ordered edge compaction (zero early returns before barriers).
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
  if (lidx < 2u) {
    atomicStore(&wgEdgeMask[lidx], 0u);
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
      var v0 = shVis0[idx00];
      var v1 = shVis1[idx00];
      ${world.options.surveyedWalls ? `// (A hit, and none that is a pane, a smooth wall or a street already laid smooth.)
      let level = (v0.w >> 16u) & 15u;
      if ((v0.w & 0x21800000u) == 0x00800000u && v1.z == 0.0 && deckMayBe(bitcast<vec3i>(v0.xyz), level, v0.w)) {
        let rd = visRay(px);
        let deck = deckHit(rd, v1.x, bitcast<vec3i>(v0.xyz), level, v0.w & 0xffffu, (v0.w >> 20u) & 7u);
        if (deck.y > 0.0) {
          v0 = vec4u(bitcast<vec3u>(deckCell), packVis0W(deckKind, level, 3u, true, false, 0u));
          v1 = vec4f(deck.x, -1.0, deck.y, select(visWVal(deck.x, rd), v1.w, (g.flags & 12u) != 0u));
        }
      }` : ''}
      if (v0.w == VIS_UNKNOWN) {
        // Only pane continuations carry a restart. A coarse far-wall
        // overshoot still needs the full edge trace.
        if (v0.x != 0u) {
          ${goPutWgsl('laterRW', 'px', 'v0.x', 'v0.y', '')}
          v0 = vec4u(0u, 0u, 0u, VIS_UNKNOWN);
        } else { needEdge = true; }
      }
      textureStore(vis0Out, vec2i(px), v0);
      textureStore(vis1Out, vec2i(px), v1);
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
            let skyW = select(0.0, visWVal(-1.0, visRay(px)), UNDERWATER || (g.flags & 12u) != 0u);
            textureStore(vis0Out, vec2i(px), vec4u(0u, 0u, 0u, 0u));
            textureStore(vis1Out, vec2i(px), vec4f(-1.0, -1.0, 0.0, skyW));
            resolved = true;
          }
        } else if (!anyPane) {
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
          if (USE_FOLIAGE_WARP && allFoliageL0 && !anyFine && windU.foliageParams.x > 0.01) {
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
          if (!resolved && l00 == l10 && l00 == l01 && l00 == l11 && (!anyFine${firstBrick ? ' || l00 == 0u' : ''})) {
            let s00 = shVis1[idx00];
            let s10 = shVis1[idx00 + 1u];
            let s01 = shVis1[idx00 + 5u];
            let s11 = shVis1[idx00 + 6u];
            let t00 = s00.x;
            let t10 = s10.x;
            let t01 = s01.x;
            let t11 = s11.x;
            let minT4 = min(min(t00, t10), min(t01, t11));
            let maxT4 = max(max(t00, t10), max(t01, t11));
            let g00 = bitcast<vec3i>(v00.xyz);
            let g10 = bitcast<vec3i>(v10.xyz);
            let g01 = bitcast<vec3i>(v01.xyz);
            let g11 = bitcast<vec3i>(v11.xyz);
            var doFlatStore = false;
            var flatCell = vec3i(0);
            var flatKind = 0u;
            var flatFace = 0u;
            var flatT = 0.0;
            var flatMeta = 0.0;
            var flatRd = vec3f(0.0);

            if (!anyFine && f00 != 0u && f00 == f10 && f00 == f01 && f00 == f11) {
              let allNeedGlass = flatNeedsGlassTrace(v00.w, l00) && flatNeedsGlassTrace(v10.w, l00) && flatNeedsGlassTrace(v01.w, l00) && flatNeedsGlassTrace(v11.w, l00);
              let axis = (f00 - 1u) >> 1u;
              let p00 = select(select(g00.z, g00.y, axis == 1u), g00.x, axis == 0u);
              let p10 = select(select(g10.z, g10.y, axis == 1u), g10.x, axis == 0u);
              let p01 = select(select(g01.z, g01.y, axis == 1u), g01.x, axis == 0u);
              let p11 = select(select(g11.z, g11.y, axis == 1u), g11.x, axis == 0u);

              if (!allNeedGlass && p00 == p10 && p00 == p01 && p00 == p11) {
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
                  // Coarse corners of L0 surveyed roads/walls and L1..L3 far walls store post-projected t shifted from the raw voxel face.
                  let anyRefined = l00 == 0u && (s00.z > 0.0 || s10.z > 0.0 || s01.z > 0.0 || s11.z > 0.0)
                    && ((maskAny & 0x20000000u) != 0u || refinedRoad(v00.w, s00.z) || refinedRoad(v10.w, s10.z) || refinedRoad(v01.w, s01.z) || refinedRoad(v11.w, s11.z));
                  let anyFarRefined = ${world.options.surveyedWalls ? 'FAR_WALLS && l00 >= 1u && l00 <= 3u && (maskAny & 0x20000000u) != 0u' : 'false'};
                  let refinePad = select(select(0.05, 4.0 * ROAD_UNIT, anyRefined), 4.0 / lv.scale, anyFarRefined);
                  if (tPlane > begins && tPlane >= minT4 * 0.99 - refinePad && tPlane <= maxT4 * 1.01 + refinePad) {
                    let slopeSlack = 4.5 * max(maxT4 - minT4, 0.0);
                    let coneSlack = max(4.0 / lv.scale, 8.0 * g.pixel * max(g.detail, 1.0) * tPlane);
                    let width = g.pixel * g.detail * tPlane * lv.scale;
                    var ok = width <= 3.5;
                    if (ok && tp.beamFull.z != 0u) {
                      let refMinT = select(minT4, min(minT4, tPlane), anyRefined);
                      ok = beamMinAt(px) >= refMinT - slopeSlack - coneSlack;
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
                      let farMargin = select(0.0, max(handoverBand(baseReach), min(250.0, baseReach * 0.05)), baseReach >= 500.0 && (g.flags & (64u | 256u)) == 0u);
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
                        let probe = flatProbePair(localCell, frontCell, l00);
                        let hitKind = probe.x;
                        let passed = tPlane < f32(tp.veil.w) && (hitKind & ${VEIL_KIND_MASK}u) == ${VEIL_KIND}u && veiled(localCell + lv.cells, l00);
                        if (hitKind != 0u && !passed && (hitKind & 64u) == 0u && !flatNeedsGlassTrace(hitKind, l00) && probe.y == 0u) {
                          doFlatStore = true;
                          flatCell = localCell + lv.cells;
                          flatKind = hitKind;
                          flatFace = f00;
                          flatT = tPlane;
                          flatMeta = select(0.0, s00.z, USE_FOLIAGE_WARP && (hitKind & 15u) == 13u && l00 == 0u);
                          flatRd = rd;
                        } else if (hitKind == 0u && f00 == 3u && g.eye.y > g.sea && ((v00.w & 0xffffu) == 5u) && ((v10.w & 0xffffu) == 5u) && ((v01.w & 0xffffu) == 5u) && ((v11.w & 0xffffu) == 5u) && abs(planeW - g.sea) < 0.01 / lv.scale && !solidAt(frontCell, l00)) {
                          // Open Bay water synthesized analytically by orSea() has no voxel in pool[]; match orSea() bit-for-bit.
                          let seaT = (g.sea - g.eye.y) / rd.y;
                          let seaP = g.eye + rd * seaT;
                          let seaCell = vec3i(floor((seaP - lv.boxMin) * lv.scale - vec3f(0.0, 0.5, 0.0))) + lv.cells;
                          work = 1u;
                          textureStore(vis0Out, vec2i(px), vec4u(bitcast<vec3u>(seaCell), packVis0W(5u, l00, 3u, true, false, 0u)));
                          textureStore(vis1Out, vec2i(px), vec4f(seaT, -1.0, 0.0, visWVal(seaT, rd)));
                          resolved = true;
                        }
                      }
                    }
                  }
                }
              }
            }
            ${world.options.surveyedWalls ? `// Sloped surveyed L0 roads/sidewalks (1-2 cell height step across the 2x2 coarse quad) and angled surveyed walls:
            // projective 1/z interpolation from shVis1[].w recovers exact plane depth, verified by storeOpaque's roadHit/wallHit.
            if (!anyFine && !resolved && !doFlatStore && l00 == 0u && (g.flags & 12u) == 0u && minT4 > 2.0) {
              let w00 = s00.w;
              let w10 = s10.w;
              let w01 = s01.w;
              let w11 = s11.w;
              let minW4 = min(min(w00, w10), min(w01, w11));
              let wDiag = abs((w00 + w11) - (w10 + w01));
              let allRoad = maxT4 < 355.0 * ROAD_UNIT && refinedRoad(v00.w, s00.z) && refinedRoad(v10.w, s10.z) && refinedRoad(v01.w, s01.z) && refinedRoad(v11.w, s11.z);
              let rMat0 = v00.w & 15u;
              let allGround = (maskAll & GROUND_BIT) != 0u;
              let sameRoadMat = allRoad && (v10.w & 15u) == rMat0 && (v01.w & 15u) == rMat0 && (v11.w & 15u) == rMat0
                && (rMat0 == 6u || allGround || (((v00.w & 0xff1fu) == 0x0607u) && ((v10.w & 0xff1fu) == 0x0607u) && ((v01.w & 0xff1fu) == 0x0607u) && ((v11.w & 0xff1fu) == 0x0607u)));
              let minY = min(min(g00.y, g10.y), min(g01.y, g11.y));
              let maxY = max(max(g00.y, g10.y), max(g01.y, g11.y));
              let ySpan = maxY - minY;
              if (sameRoadMat && ySpan >= 1 && ySpan <= 2 && minW4 > 0.0 && wDiag <= 0.004 * minW4) {
                let rd = visRay(px);
                ${behind ? `let toward = dot(rd, g.starts.xyz);
                let begins = select(0.0, max(0.0, (g.starts.w - dot(g.eye, g.starts.xyz)) / toward), toward != 0.0);` : 'let begins = 0.0;'}
                let rCode0 = u32(s00.z) - 1u;
                let rGrade0 = (vec2f(f32(rCode0 & 2047u), f32(rCode0 >> 11u)) - 1024.0) / 1800.0;
                let toward0 = dot(rGrade0, rd.xz) - rd.y;
                let fx = f32(lpx.x & 1u) * 0.5;
                let fy = f32(lpx.y & 1u) * 0.5;
                let invZ = mix(mix(w00, w10, fx), mix(w01, w11, fx), fy);
                let fwdDot = dot(rd, g.forward);
                // Restrict sloped projective fill to full-fade range (t < 355, toward >= 0.14) where roadHit's fade == 1.0 and spline projection is exact.
                if (rd.y < -0.02 && toward0 >= 0.14 && invZ > 0.0 && fwdDot > 1e-4) {
                  let tEst = 1.0 / (invZ * fwdDot);
                  let lv = g.level[0u];
                  let slopeSlack = 4.5 * max(maxT4 - minT4, 0.0);
                  let coneSlack = max(4.0 / lv.scale, 8.0 * g.pixel * max(g.detail, 1.0) * tEst);
                  var ok = tEst > begins && tEst >= minT4 * 0.98 && tEst <= maxT4 * 1.02 && g.pixel * g.detail * tEst * lv.scale <= 3.5;
                  if (ok && tp.beamFull.z != 0u) {
                    ok = beamMinAt(px) >= minT4 - slopeSlack - coneSlack;
                  }
                  if (ok && FAR_MODEL && looks.far.w > 0.0) {
                    let pFar = g.eye + rd * (tEst + 0.25 * (0.002 / lv.scale));
                    let baseReach = select(reachAt(pFar, looks.far.w, looks.wedge, looks.bear, looks.keep0, looks.keep1), looks.far.w, (g.flags & 256u) != 0u);
                    let farMargin = select(0.0, max(handoverBand(baseReach), min(250.0, baseReach * 0.05)), baseReach >= 500.0 && (g.flags & (64u | 256u)) == 0u);
                    if (tEst > baseReach - farMargin && farHeld(pFar) && !edited(pFar)) { ok = false; }
                  }
                  if (ok) {
                    let pEst = g.eye + rd * tEst;
                    let colXZ = vec2i(floor((pEst.xz - lv.boxMin.xz) * lv.scale));
                    let localMaxY = maxY - lv.cells.y;
                    let localMinY = minY - lv.cells.y;
                    let boxI = vec3i(lv.boxSize);
                    if (all(colXZ >= vec2i(0)) && all(colXZ < boxI.xz) && localMinY >= 0 && localMaxY + 1 < boxI.y) {
                      let airCell = vec3i(colXZ.x, localMaxY + 1, colXZ.y);
                      var hitY = localMaxY;
                      // A single probe site for all two or three candidate heights.
                      var probe = vec2u(0u);
                      loop {
                        probe = flatProbePair(vec3i(colXZ.x, hitY, colXZ.y), airCell, 0u);
                        if (probe.x != 0u || hitY == localMinY) { break; }
                        hitY--;
                      }
                      let hitKind = probe.x;
                      let roadCell = vec3i(colXZ.x, hitY, colXZ.y) + lv.cells;
                      if (hitKind != 0u && probe.y == 0u && (hitKind & 64u) == 0u && (hitKind & 15u) == rMat0
                          && (rMat0 == 6u || (allGround && hardGroundKind(hitKind)) || (!allGround && (hitKind & 0xff1fu) == 0x0607u))
                          && !deckMayBe(roadCell, 0u, hitKind)) {
                        flatRefinedReq = 1u;
                        flatStored = false;
                        doFlatStore = true;
                        flatCell = roadCell;
                        flatKind = hitKind;
                        flatFace = 3u;
                        flatT = tEst;
                        flatRd = rd;
                      }
                    }
                  }
                }
              } else if ((g.flags & 16u) == 0u && (maskAll & 0x20000000u) != 0u && s00.z > 0.0 && s10.z > 0.0 && s01.z > 0.0 && s11.z > 0.0 && minW4 > 0.0 && wDiag <= 0.002 * minW4) {
                let wTag0 = (u32(s00.z) - 1u) & 0x800fffu;
                let sameWallPlane = (((u32(s10.z) - 1u) & 0x800fffu) == wTag0) && (((u32(s01.z) - 1u) & 0x800fffu) == wTag0) && (((u32(s11.z) - 1u) & 0x800fffu) == wTag0);
                let k00 = v00.w & 0xffffu;
                let k01 = v01.w & 0xffffu;
                let rowKindOk = (v10.w & 0xffffu) == k00 && (v11.w & 0xffffu) == k01 && (k00 & 80u) == 0u && (k01 & 80u) == 0u && (k00 & 0xff1fu) != 0x0607u && (k01 & 0xff1fu) != 0x0607u;
                let s0 = k00 & 15u;
                let s1 = k01 & 15u;
                let matOk = (s0 == 7u || s0 == 8u || s0 == 9u || s0 == 10u || s0 == 14u) && (s1 == 7u || s1 == 8u || s1 == 9u || s1 == 10u || s1 == 14u);
                if (sameWallPlane && rowKindOk && matOk) {
                  let rd = visRay(px);
                  ${behind ? `let toward = dot(rd, g.starts.xyz);
                  let begins = select(0.0, max(0.0, (g.starts.w - dot(g.eye, g.starts.xyz)) / toward), toward != 0.0);` : 'let begins = 0.0;'}
                  let nW = wallNormal(s00.z);
                  let fx = f32(lpx.x & 1u) * 0.5;
                  let fy = f32(lpx.y & 1u) * 0.5;
                  let invZ = mix(mix(w00, w10, fx), mix(w01, w11, fx), fy);
                  let fwdDot = dot(rd, g.forward);
                  if (dot(rd, nW) < -0.15 && invZ > 0.0 && fwdDot > 1e-4) {
                    let tEst = 1.0 / (invZ * fwdDot);
                    let lv = g.level[0u];
                    let slopeSlack = 4.5 * max(maxT4 - minT4, 0.0);
                    let coneSlack = max(4.0 / lv.scale, 8.0 * g.pixel * max(g.detail, 1.0) * tEst);
                    var ok = tEst > begins && tEst >= minT4 * 0.98 && tEst <= maxT4 * 1.02 && g.pixel * g.detail * tEst * lv.scale <= 3.5;
                    if (ok && tp.beamFull.z != 0u) {
                      ok = beamMinAt(px) >= minT4 - slopeSlack - coneSlack;
                    }
                    if (ok && FAR_MODEL && looks.far.w > 0.0) {
                      let pFar = g.eye + rd * (tEst + 0.25 * (0.002 / lv.scale));
                      let baseReach = select(reachAt(pFar, looks.far.w, looks.wedge, looks.bear, looks.keep0, looks.keep1), looks.far.w, (g.flags & 256u) != 0u);
                      let farMargin = select(0.0, max(handoverBand(baseReach), min(250.0, baseReach * 0.05)), baseReach >= 500.0 && (g.flags & (64u | 256u)) == 0u);
                      if (tEst > baseReach - farMargin && farHeld(pFar) && !edited(pFar)) { ok = false; }
                    }
                    if (ok) {
                      let domFace = select(select(6u, 5u, nW.z > 0.0), select(2u, 1u, nW.x > 0.0), abs(nW.x) >= abs(nW.z));
                      let nDom = vec3i(unpackFace(domFace));
                      let pEst = g.eye + rd * tEst;
                      let c0 = vec3i(floor((pEst - lv.boxMin) * lv.scale));
                      let cFront = c0 + nDom;
                      let cBack = c0 - nDom;
                      let cOut = vec3i(floor((pEst + nW * (0.85 * ROAD_UNIT) - lv.boxMin) * lv.scale));
                      let boxI = vec3i(lv.boxSize);
                      if (all(c0 >= vec3i(0)) && all(c0 < boxI) && all(cFront >= vec3i(0)) && all(cFront < boxI) && all(cBack >= vec3i(0)) && all(cBack < boxI) && all(cOut >= vec3i(0)) && all(cOut < boxI)) {
                        let p0 = flatProbePair(c0, cFront, 0u);
                        var wCell = c0;
                        var wKind = 0u;
                        if (p0.x != 0u) {
                          if (p0.y == 0u) { wKind = p0.x; }
                        } else {
                          wCell = cBack;
                          wKind = kindExactAt(cBack, 0u);
                        }
                        let clearOut = select(all(cOut == cFront), all(cOut == c0), p0.x == 0u) || !solidAt(cOut, 0u);
                        if (wKind != 0u && clearOut && (wKind == k00 || wKind == k01)) {
                          flatRefinedReq = 2u;
                          flatWallTurn = wTag0 & 4095u;
                          flatWallT = tEst;
                          flatStored = false;
                          doFlatStore = true;
                          flatCell = wCell + lv.cells;
                          flatKind = wKind;
                          flatFace = domFace;
                          flatT = tEst;
                          flatRd = rd;
                        }
                      }
                    }
                  }
                }
              }
            }` : ''}
            ${firstBrick ? `if (!resolved && !doFlatStore && l00 == 0u && (anyFine || (maskAll & 0x20000000u) != 0u)
                && tp.beamFull.z != 0u && (g.flags & 28u) == 0u && g.most >= 4u) {
              let rd = visRay(px);
              let start = beamMinAt(px);
              if (start > 0.0 && start < maxT4) {
                let hit = flatBrickWall(rd, start);
                if (hit.kind != 0u) {
                  doFlatStore = true;
                  flatCell = hit.cell;
                  flatKind = hit.kind;
                  flatFace = packFace(hit.n);
                  flatT = hit.t;
                  flatRd = rd;
                }
              }
            }` : ''}
            if (doFlatStore) {
              work = 1u;
              storeOpaque(vec2i(px), flatRd, flatCell, l00, flatKind, flatFace, flatT, flatMeta);
              ${world.options.surveyedWalls ? `resolved = farOver == 0.0 && (flatStored || flatRefinedReq == 0u);
              flatRefinedReq = 0u;
              if (FAR_LATER && farAsk.y != 0u && resolved) { farPut(px, false); }` : 'resolved = true;'}
            }
          }
        }
      }
      ${!behind && !CASCADE_BAND ? `// Mixed cascade levels and rejected coplanar quads over open water.
      // Never interpolate a level or assume matching water corners rule out land.
      if (!resolved && tp.beamFull.z != 0u && g.eye.y > g.sea && g.most > g.levels + 2u
          && (shVis0[idx00].w & 0x0180ffffu) == 0x00800005u && (g.flags & 76u) == 0u) {
        let rd = visRay(px);
        let start = beamMinAt(px);
        var miss: Hit;
        miss.t = -1.0;
        miss.left = true;
        let sea = orSea(g.eye, rd, miss, 0u);
        if (start > 0.0 && start < 1e29 && start < sea.t && flatSeaClear(rd, start, sea.t)) {
          textureStore(vis0Out, vec2i(px), vec4u(bitcast<vec3u>(sea.cell), packVis0W(5u, sea.level, 3u, true, false, 0u)));
          textureStore(vis1Out, vec2i(px), vec4f(sea.t, -1.0, 0.0, visWVal(sea.t, rd)));
          resolved = true;
        }
      }` : ''}
      if (!resolved) {
        needEdge = true;
      }
    }
  }

  var localSlot = 0u;
  // 2D Morton (Z-order) bitmask compaction keeps 2x2 and 4x4 sub-tile edge pixels contiguous inside each 32-thread warp (#2646).
  let mx = (lid.x & 1u) | ((lid.x & 2u) << 1u) | ((lid.x & 4u) << 2u);
  let my = (lid.y & 1u) | ((lid.y & 2u) << 1u) | ((lid.y & 4u) << 2u);
  let mIdx = mx | (my << 1u);
  if (needEdge) {
    atomicOr(&wgEdgeMask[mIdx >> 5u], 1u << (mIdx & 31u));
  }
  workgroupBarrier();

  if (lidx == 0u) {
    let n = countOneBits(atomicLoad(&wgEdgeMask[0])) + countOneBits(atomicLoad(&wgEdgeMask[1]));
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
    let m0 = atomicLoad(&wgEdgeMask[0]);
    let m1 = atomicLoad(&wgEdgeMask[1]);
    let loMask = (1u << (mIdx & 31u)) - 1u;
    localSlot = select(countOneBits(m0 & loMask), countOneBits(m0) + countOneBits(m1 & loMask), mIdx >= 32u);
    let px = tp.onlyRect.xy + lpx;
    let outIdx = wgBase + localSlot;
    if (outIdx < arrayLength(&edgeListRW)) {
      edgeListRW[outIdx] = px.x | (px.y << 13u);
    }
  }
}

// Stage 3: Indirect compacted edge pass — only full warps of silhouette/edge pixels run tracePixel().
@compute @workgroup_size(64, 1, 1)
fn cs_vis_edges(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.y * (EDGE_WG_X * 64u) + gid.x;
  if (idx >= (edgeArgsRO.count & ~TAKEN_UP)) { return; }
  var at = idx;
  // With pane deferral, only the separate wholePipe reads restarts.
  // Without mirrors, the edge pipeline itself also takes up rays (#2855).
  if (!PANES_LATER && (edgeArgsRO.count & TAKEN_UP) != 0u) {
    let most = arrayLength(&edgeListRO);
    if (idx * 2u + 1u >= most) { return; }
    at = most - 1u - idx * 2u;
    goFrom = bitcast<f32>(edgeListRO[at - 1u]);
  }
  let packed = edgeListRO[at];
  let px = vec2u(packed & 8191u, (packed >> 13u) & 8191u);
  if (goFrom > 0.0) {
    let on = (packed >> 26u) - 1u;
    goLevel = on / 8u;
    goCame = on & 7u;
  }
  tracePixel(px, vec2i(px));
  if ((PANES_LATER || WARP_LATER) && paneAsk.x != 0u) {
    ${goPutWgsl('laterRW', 'px', 'paneAsk.x', 'paneAsk.y', '')}
  }
  ${world.options.surveyedWalls ? 'if (NEAR_LATER && nearAsk != 0u) { nearPut(px); }\n  if (FAR_LATER && farAsk.y != 0u) { farPut(px, false); }' : ''}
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
