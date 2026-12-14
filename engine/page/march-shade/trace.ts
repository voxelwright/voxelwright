// The shade pass WGSL, split from march-shade.ts (#1603). `shadeCode` joins the chunks back into one module.
import { STYLE_C } from '../style.ts'
import { SHOP_WINDOWS } from '../storefront-layout.ts'
import { DISPLAY_CUT_WGSL } from './common.ts'
import { WALL_FINISH_WGSL } from '../wall-surface.ts'
import { RAIN_PUDDLE_WGSL } from '../march-trace.ts'
import { ASPHALT_FINISH } from '../asphalt-look.ts'
import { GTAO_WGSL } from '../march-shade-wgsl.ts'
import type { World } from '../world.ts'
import type { ShadeCodeDeps } from '../march-shade.ts'

/** The shade pass's own short marches: the cells near a hit, sun and sky lines, and refinement in finer cells. */
export function shadeTraceWgsl(world: World, deps: ShadeCodeDeps, fine: { FINER: string; REFINE: string; BLOCK: string; }, marchedShade: string): string {
  return /* wgsl */ `fn shadeMarch(ro: vec3f, rd: vec3f, t0: f32, level0: u32, most: u32, wide: f32, spread: f32, rough: bool, eyed: bool) -> Hit {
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
    work++;
    if (fresh) {
      if (L >= g.levels) { break; }
      let lv = g.level[L];
      lvScale = lv.scale;
      lvCellY = lv.cells.y;
      lvWrap = lv.wrap;
      lvGrid = levelGrid(L);
      lvBase = levelBase(L);
      lvSlots = levelSlots(L);
      lvRoofs = levelRoofs(L);
      lvBlockRoofs = levelBlockRoofs(L);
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
    ${world.options.pagedCore ? 'var opaqueNode = 0u; var opaqueBit = 0u;' : ''}
    if (have == 0u) {
      let kSec = c >> vec3u(6u);
      let w = wrapSec(vec3u(kSec), lvWrap, lvGrid);
      let base = lvBase;
      let sup = w >> vec3u(2u);
      var roofTop = f32(bitcast<i32>(top[base + lvBlockRoofs + sup.x + (lvGrid.x >> 2u) * sup.z]) - lvCellY);
      var across = 256.0;
      var corner = vec2f((kSec.xz - vec2i(w.xz & vec2u(3u))) * 64);
      if (q.y <= roofTop) {
        roofTop = f32(bitcast<i32>(top[base + lvRoofs + w.x + lvGrid.x * w.z]) - lvCellY);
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
      let at = base + lvSlots + 2u * (sup.x + (lvGrid.x >> 2u) * (sup.z + (lvGrid.z >> 2u) * sup.y));
      if (at != supAt) { supAt = at; supLo = top[at]; supHi = top[at + 1u]; }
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
        let node = leafNode(entry, midChild, before(midLo, midHi, bit));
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
          let payload = leafPayload(entry, node);
          var side = ((vec3f(cell) + ahead) - q0) * k;
          let each = abs(k);
          loop {
            let lcc = vec3u(cell) & vec3u(3u);
            let lbit = lcc.x + 4u * lcc.z + 16u * lcc.y;
            if (has(leafLo, leafHi, lbit)) {
              let nth = before(leafLo, leafHi, lbit);
              ${world.options.pagedCore ? `if (leafOpaque(info)) {
                opaqueNode = node; opaqueBit = lbit; kind = 0x10000u; break;
              }` : ''}
              kind = leafKind(payload, lbit, nth) | 0x10000u;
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
      ${world.options.pagedCore ? 'if (opaqueNode != 0u) { hit.kind = pagedKind(opaqueNode, opaqueBit); }' : ''}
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

`
}
