import { FAR_WALL_AT, FAR_WALL_WORDS } from './wall-surface.ts'
import type { Core } from './main/types.ts'
import type { Marcher } from './march.ts'
import { wasmView } from './wasm.ts'

// Analytic elevated freeway deck paint, edges and Jersey barriers (#2839).
// Every span of `bridges.bin` within 512 m of the eye is packed by the Rust core
// (`Bridges::pack_field` -> `bay_bridge_field`) into a 64 x 64 grid of 16 m bins
// appended right after `FAR_WALL` in the shared `roadField` storage buffer (zero
// extra storage buffer bindings).
//
// In the visibility pass:
// - `bridgeMayBe` is a 1-bin + Y-range prefilter safe for `cs_vis_coarse`/`cs_vis_edges`
//   (zero segment loop, zero extra register pressure when no freeway is in view).
// - `bridgeHit` runs in `cs_vis_walls` (desktop multi-pass), `cs_vis_flat`, and fallback
//   `cs_vis`: it intersects the exact 3D Jersey barrier prism, outer girder fascia, and
//   smooth sloped deck plane from L0 through L4 (up to 500 m), draws straight lane dashes,
//   yellow/white edge lines, shoulders and barriers at any bearing, respects merge gores
//   and stacked viaducts, and emits `over` (`farOver`) on protruding edge/top teeth.
export const BRIDGE_REACH = 5120
export const BRIDGE_BIN = 160
export const BRIDGE_SIDE = 64
export const BRIDGE_SEG = 16
export const BRIDGE_SLOTS = 64
export const BRIDGE_WORDS = 32768
/** Where bridge segments start in `roadField`, right after `FAR_WALL`. */
export const BRIDGE_AT = FAR_WALL_AT + FAR_WALL_WORDS
/** `?bridgedeck=0` draws raw bridge voxel cells, for A/B at one camera. */
export const BRIDGE_DECKS_ON = new URLSearchParams(globalThis.location?.search ?? '').get('bridgedeck') !== '0'

type BridgeCore = Pick<Core, 'memory' | 'bay_road_epoch' | 'bay_bridge_field' | 'bay_bridge_field_words'>

/** Sends nearby bridge segments again after 40 m of travel, or when a pack / bridges.bin lands (#2839). */
export function bridgeFieldUpdater(enabled = BRIDGE_DECKS_ON) {
  let epoch = -1, x = 0, z = 0, memory: WebAssembly.Memory | undefined
  return (core: BridgeCore, march: Partial<Pick<Marcher, 'bridgeField'>>, eyeX: number, eyeZ: number, active: boolean) => {
    if (!enabled || !march.bridgeField || !core.bay_bridge_field || !core.bay_bridge_field_words || !core.bay_road_epoch) {
      if (memory && march.bridgeField) march.bridgeField(new Float32Array(4))
      memory = undefined
      return
    }
    const current = core.bay_road_epoch()
    if (!active && (!memory || (memory === core.memory && epoch === current))) return
    if (epoch === current && memory === core.memory && Math.abs(eyeX - x) <= 400 && Math.abs(eyeZ - z) <= 400) return
    x = Math.floor(eyeX)
    z = Math.floor(eyeZ)
    epoch = current
    memory = core.memory
    const ptr = core.bay_bridge_field(x, z)
    march.bridgeField(wasmView(Float32Array, memory, ptr, core.bay_bridge_field_words()))
  }
}

/**
 * Cheap bin + Y-range prefilter for `cs_vis_coarse`, `cs_vis_edges`, `cs_vis_flat`, and `cs_vis_walls`.
 * Single-exit, zero segment loops, zero reserved WGSL identifiers.
 */
export const BRIDGE_MAY_BE = /* wgsl */ `
fn bridgeMayBe(cell: vec3i, level: u32, kind: u32, face: u32) -> bool {
  var may = false;
  if (level <= 4u && (kind & 15u) == 7u && (kind & 16u) == 0u && face != 0u && face != 4u
      && arrayLength(&roadField) >= ${BRIDGE_AT + BRIDGE_WORDS}u && roadField[${BRIDGE_AT + 2}] == ${BRIDGE_SIDE}.0) {
    let lv = g.level[level];
    let cellDm = 1.0 / (lv.scale * ROAD_UNIT);
    let corner = vec2i(i32(roadField[${BRIDGE_AT}]), i32(roadField[${BRIDGE_AT + 1}]));
    let local = vec2i(floor((vec2f(cell.xz) + 0.5) * cellDm)) - corner;
    if (all(local >= vec2i(0)) && all(local < vec2i(${BRIDGE_BIN * BRIDGE_SIDE}))) {
      let bin = local / ${BRIDGE_BIN};
      let bIdx = ${BRIDGE_AT + 4}u + u32(bin.y * ${BRIDGE_SIDE} + bin.x) * 2u;
      let list = u32(roadField[bIdx]);
      if ((list % ${BRIDGE_SLOTS}u) > 0u) {
        let yr = u32(roadField[bIdx + 1u]);
        let minY = f32(i32(yr & 4095u) - 512) * 2.0;
        let maxY = f32(i32(yr >> 12u) - 512) * 2.0;
        let cellY = (f32(cell.y) + 0.5) * cellDm;
        may = cellY >= minY - cellDm && cellY <= maxY + cellDm;
      }
    }
  }
  return may;
}
`

/**
 * Analytic bridge deck, lane paint, edge lines, Jersey barriers, and outer fascia (#2839).
 * All helpers are single-exit for Metal AGX compile hygiene and free of WGSL reserved words.
 */
export const BRIDGE_SURFACE = /* wgsl */ `
struct BridgeRes { t: f32, packed: f32, cell: vec3i, kind: u32, face: u32, bits: u32, over: f32, hit: bool }

const BR_WHITE: u32 = 0x0207u;
const BR_YELLOW: u32 = 0x3c07u;
const BR_CAP: u32 = 0x0407u;
const BR_BARRIER: u32 = 0x0507u;
const BR_SIDEWALK: u32 = 0x0607u;
const BR_SOFFIT: u32 = 0x0807u;
const BR_SHOULDER: u32 = 0x0907u;
const BR_DECK: u32 = 0x0a07u;

fn bridgeExt(code: u32) -> f32 {
  return select(select(0.0, 0.05, code == 1u), 10.0, code == 2u);
}

fn bridgeFade(dist: f32, ext: f32) -> f32 {
  return select(1.0, clamp((dist + ext) / max(2.0 * ext, 0.001), 0.0, 1.0), ext > 1.0);
}

// Plain upright wall metadata (wallPlain == true, full ambient/sun shade) so barriers and fascia
// shade as smooth concrete without house cladding or voxel step stripes.
fn bridgePlainWall(n2: vec2f) -> f32 {
  let turn = u32(round(atan2(n2.x, n2.y) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u;
  return f32(1u + turn + (63u << 17u));
}

// Analytic lane markings, edge lines, shoulder, and sidewalk at (signed, edgeDist, along) in 10 cm cells,
// mirroring bridges.rs deck_marking + kind_at while keeping stripes crisp and straight out to 500 m.
fn bridgePaint(signed: f32, edgeDist: f32, along: f32, flags: u32, rampIn: bool, onSidewalk: bool, pxDm: f32) -> u32 {
  var outKind = BR_DECK;
  let lineHalf = clamp(max(0.85, 0.52 * pxDm), 0.85, 3.0);
  let lanes = max((flags >> 9u) & 7u, 1u);
  let isMw = (flags & 1u) != 0u;
  if (isMw) {
    if (edgeDist < 10.5 && !rampIn) {
      outKind = BR_SHOULDER;
    }
    if (abs(edgeDist - 10.2) < lineHalf) {
      let against = (flags & 16u) != 0u;
      let isLeft = select((signed < 0.0), (signed >= 0.0), against);
      outKind = select(BR_WHITE, BR_YELLOW, isLeft);
    } else if (lanes >= 2u && edgeDist > 14.0) {
      let laneW = 34.0;
      let totalW = f32(lanes) * laneW;
      let u = signed + totalW * 0.5;
      if (u > laneW * 0.5 && u < totalW - laneW * 0.5) {
        let k = round(u / laneW);
        let dash = along - 90.0 * floor(along / 90.0);
        if (k >= 1.0 && k < f32(lanes) && abs(u - k * laneW) < lineHalf && dash < 30.0) {
          outKind = BR_WHITE;
        }
      }
    }
  } else if (onSidewalk) {
    outKind = BR_SIDEWALK;
  } else if ((flags & 8u) != 0u) {
    let a = abs(signed);
    if (a >= 0.4 && a < 0.4 + 2.0 * lineHalf) {
      outKind = BR_YELLOW;
    } else if (lanes >= 4u && edgeDist > 20.0) {
      let perDir = lanes / 2u;
      if (perDir > 1u) {
        let k = clamp(round(a / 33.0), 1.0, f32(perDir - 1u));
        let dash = along - 90.0 * floor(along / 90.0);
        if (abs(a - k * 33.0) < lineHalf && dash < 30.0) {
          outKind = BR_WHITE;
        }
      }
    }
  } else if (lanes >= 2u && edgeDist > 18.0) {
    let laneW = 33.0;
    let totalW = f32(lanes) * laneW;
    let u = signed + totalW * 0.5;
    if (u > laneW * 0.5 && u < totalW - laneW * 0.5) {
      let k = round(u / laneW);
      let dash = along - 90.0 * floor(along / 90.0);
      if (k >= 1.0 && k < f32(lanes) && abs(u - k * laneW) < lineHalf && dash < 30.0) {
        outKind = BR_WHITE;
      }
    }
  }
  return outKind;
}

// True when another same-level deck covers qXZ without a barrier (a merge gore or fork),
// respecting bridges.rs WALL_STEP (3 cells) / WALL_CLEAR (10 cells) when the higher road keeps its wall.
fn bridgeBarSuppressed(qXZ: vec2f, ySeg: f32, sideOutN: vec2f, edgeDistSeg: f32, skipIdx: u32, first: u32, count: u32, segsBase: u32) -> bool {
  var suppressed = false;
  for (var j = 0u; j < count; j++) {
    if (j == skipIdx) { continue; }
    let kj = segsBase + u32(roadField[first + j]) * ${BRIDGE_SEG}u;
    let ya = roadField[kj + 8u];
    let yb = roadField[kj + 9u];
    if (ySeg < min(ya, yb) - 20.0 || ySeg > max(ya, yb) + 20.0) { continue; }
    let a = vec2f(roadField[kj], roadField[kj + 1u]);
    let b = vec2f(roadField[kj + 2u], roadField[kj + 3u]);
    let ta = vec2f(roadField[kj + 4u], roadField[kj + 5u]);
    let tb = vec2f(roadField[kj + 6u], roadField[kj + 7u]);
    let fl = u32(roadField[kj + 15u]);
    let extA = bridgeExt((fl >> 5u) & 3u);
    let extB = bridgeExt((fl >> 7u) & 3u);
    let ap = qXZ - a;
    let dA = dot(ap, ta);
    let dB = dot(b - qXZ, tb);
    if (dA < -extA || dB < -extB) { continue; }
    let daP = max(dA, 0.0);
    let dbP = max(dB, 0.0);
    let den = daP + dbP;
    let uF = select(0.0, clamp(daP / den, 0.0, 1.0), den > 1e-4);
    let yOth = mix(ya, yb, uF);
    if (abs(yOth - ySeg) > 18.0) { continue; }
    let ab = b - a;
    let dir = ab / max(length(ab), 1e-4);
    let n = vec2f(-dir.y, dir.x);
    let signed = dot(ap, n);
    let hl = mix(roadField[kj + 10u], roadField[kj + 12u], uF);
    let hr = mix(roadField[kj + 11u], roadField[kj + 13u], uF);
    let effH = select(hr, hl, signed >= 0.0);
    let absS = abs(signed);
    if (absS > effH) { continue; }
    let edgeOth = effH - absS;
    let vf = select((fl >> 15u) & 7u, (fl >> 12u) & 7u, uF < 0.5);
    let rampOth = (vf & 4u) != 0u;
    let sideOpenOth = select(((vf & 2u) != 0u) || ((fl & 4u) == 0u), ((vf & 1u) != 0u) || ((fl & 2u) == 0u), signed >= 0.0);
    let onBarOth = !sideOpenOth && !rampOth && edgeOth < 4.2;
    if (!onBarOth) {
      let outOth = select(-n, n, signed >= 0.0);
      let facing = dot(sideOutN, outOth) < 0.0;
      let keepsWall = ySeg > yOth + 3.0 && facing && (absS - edgeDistSeg) > 10.0;
      if (!keepsWall) {
        suppressed = true;
        break;
      }
    }
  }
  return suppressed;
}

fn bridgeHit(rd: vec3f, t: f32, cell: vec3i, level: u32, kind: u32, face: u32) -> BridgeRes {
  var res = BridgeRes(t, 0.0, cell, kind, face, 0u, 0.0, false);
  if (level <= 4u && (kind & 15u) == 7u && (kind & 16u) == 0u && face != 0u && face != 4u
      && arrayLength(&roadField) >= ${BRIDGE_AT + BRIDGE_WORDS}u && roadField[${BRIDGE_AT + 2}] == ${BRIDGE_SIDE}.0) {
    let lv = g.level[level];
    let cellDm = 1.0 / (lv.scale * ROAD_UNIT);
    let corner = vec2i(i32(roadField[${BRIDGE_AT}]), i32(roadField[${BRIDGE_AT + 1}]));
    let cellMidXZ = (vec2f(cell.xz) + 0.5) * cellDm - vec2f(corner);
    let local = vec2i(floor(cellMidXZ));
    if (all(local >= vec2i(0)) && all(local < vec2i(${BRIDGE_BIN * BRIDGE_SIDE}))) {
      let bin = local / ${BRIDGE_BIN};
      let bIdx = ${BRIDGE_AT + 4}u + u32(bin.y * ${BRIDGE_SIDE} + bin.x) * 2u;
      let list = u32(roadField[bIdx]);
      let count = list % ${BRIDGE_SLOTS}u;
      if (count > 0u) {
        let first = ${BRIDGE_AT}u + list / ${BRIDGE_SLOTS}u;
        let segsBase = ${BRIDGE_AT}u + u32(roadField[${BRIDGE_AT + 3}]);
        let anchor = vec2i(i32(g.fog.w), i32(g.fogTint.a)) / i32(ROAD_UNIT);
        let world = (g.eye + rd * t) / ROAD_UNIT;
        let p = vec3f(world.x + f32(anchor.x - corner.x), world.y - g.sea / ROAD_UNIT, world.z + f32(anchor.y - corner.y));
        let cellY = (f32(cell.y) + 0.5) * cellDm;
        let pxDm = (t / ROAD_UNIT) * g.pixel;
        let maxSlide = max(18.0, 12.0 * cellDm);

        var barFound = false;
        var bestBarSlide = 1e9;
        var bestBarPacked = 0.0;
        var bestBarKind = BR_BARRIER;
        var bestBarFace = face;
        var bestBarBits = 0u;

        var nearBridgeEdge = false;
        var bestOverSlide = 0.0;

        // Deck surface accumulation (supports same-level merge/fork blending and paint selection).
        var deckAny = false;
        var deckCount = 0u;
        var deckRefY = 0.0;
        var deckSumW = 0.0;
        var deckSumWY = 0.0;
        var deckSumWG = vec2f(0.0);
        var deckFirstSlide = 0.0;
        var deckFirstGrade = vec2f(0.0);
        var mergedEdge = 0.0;
        var mergedRamp = false;
        var mergedSidewalk = true;
        var winMw = false;
        var winWeight = -1.0;
        var winSegIdx = 0u;
        var winSigned = 0.0;
        var winAlong = 0.0;
        var winFlags = 0u;

        for (var i = 0u; i < count; i++) {
          let k = segsBase + u32(roadField[first + i]) * ${BRIDGE_SEG}u;
          let ya = roadField[k + 8u];
          let yb = roadField[k + 9u];
          let fl = u32(roadField[k + 15u]);
          let thick = f32((fl >> 18u) & 63u);
          if (cellY < min(ya, yb) - thick - 2.0 * cellDm - 4.0 || cellY > max(ya, yb) + 12.0 + 2.0 * cellDm) { continue; }

          let a = vec2f(roadField[k], roadField[k + 1u]);
          let b = vec2f(roadField[k + 2u], roadField[k + 3u]);
          let ta = vec2f(roadField[k + 4u], roadField[k + 5u]);
          let tb = vec2f(roadField[k + 6u], roadField[k + 7u]);
          let extA = bridgeExt((fl >> 5u) & 3u);
          let extB = bridgeExt((fl >> 7u) & 3u);
          let hlA = roadField[k + 10u];
          let hrA = roadField[k + 11u];
          let hlB = roadField[k + 12u];
          let hrB = roadField[k + 13u];
          let ab = b - a;
          let segLen = max(length(ab), 1e-4);
          let dir = ab / segLen;
          let n = vec2f(-dir.y, dir.x);
          let gradeS = (yb - ya) / segLen;
          let vfA = (fl >> 12u) & 7u;
          let vfB = (fl >> 15u) & 7u;
          let fasciaDepth = max(thick - 6.0, 4.0);

          // Check whether the hit voxel cell itself belongs to an outer edge / barrier of this segment.
          let cAp = cellMidXZ - a;
          let cDa = dot(cAp, ta);
          let cDb = dot(b - cellMidXZ, tb);
          if (cDa >= -extA - 1.5 * cellDm && cDb >= -extB - 1.5 * cellDm) {
            let cDaP = max(cDa, 0.0);
            let cDbP = max(cDb, 0.0);
            let cDen = cDaP + cDbP;
            let cU = select(0.0, clamp(cDaP / cDen, 0.0, 1.0), cDen > 1e-4);
            let cY = mix(ya, yb, cU);
            let cSigned = dot(cAp, n);
            let cEffH = select(mix(hrA, hrB, cU), mix(hlA, hlB, cU), cSigned >= 0.0);
            let cAbsS = abs(cSigned);
            let cVf = select(vfB, vfA, cU < 0.5);
            let cOpen = select(((cVf & 2u) != 0u) || ((fl & 4u) == 0u), ((cVf & 1u) != 0u) || ((fl & 2u) == 0u), cSigned >= 0.0);
            let cRamp = (cVf & 4u) != 0u;
            if (cDa >= -extA && cDb >= -extB && cAbsS <= cEffH + 2.0 * cellDm + 2.0
                && cAbsS >= cEffH - max(4.2, cellDm) - 1.5 * cellDm
                && cellY >= cY - fasciaDepth - 0.5 * cellDm && cellY <= cY + 10.5 + 1.5 * cellDm
                && !cOpen && !cRamp) {
              nearBridgeEdge = true;
            }
          }

          let h0 = p.y - (ya + gradeS * dot(p.xz - a, dir));
          let dh = rd.y - gradeS * dot(rd.xz, dir);

          // 1) 3D Jersey barrier prism + outer girder fascia on both walled sides.
          if (!(((vfA & 4u) != 0u) && ((vfB & 4u) != 0u))) {
            for (var sideI = 0u; sideI < 2u; sideI++) {
              let isLeft = sideI == 0u;
              let barFlag = select((fl & 4u) != 0u, (fl & 2u) != 0u, isLeft);
              let openBit = select(2u, 1u, isLeft);
              if (!barFlag || (((vfA & openBit) != 0u) && ((vfB & openBit) != 0u))) { continue; }
              let eA = select(a - n * hrA, a + n * hlA, isLeft);
              let eB = select(b - n * hrB, b + n * hlB, isLeft);
              let eVec = eB - eA;
              let eDir = eVec / max(length(eVec), 1e-4);
              let outN = select(vec2f(eDir.y, -eDir.x), vec2f(-eDir.y, eDir.x), isLeft);
              let dOut = dot(p.xz - eA, outN);
              if (abs(dOut) > 4.2 + 8.0 * cellDm + 8.0) { continue; }

              let rdOut = dot(rd.xz, outN);
              var latOk = true;
              var tLatMin = -1e9;
              var tLatMax = 1e9;
              var latEnterOuter = false;
              if (abs(rdOut) > 1e-5) {
                let tOuter = -dOut / rdOut;
                let tInner = (-4.2 - dOut) / rdOut;
                tLatMin = min(tOuter, tInner);
                tLatMax = max(tOuter, tInner);
                latEnterOuter = tOuter < tInner;
              } else if (dOut < -4.2 || dOut > 0.0) {
                latOk = false;
              }

              // Trim rising rays against the recessed voxel top edge (as wallHead does in wall-surface.ts)
              // so coarse 30-degree barrier silhouettes against the sky stay razor-straight.
              let yMid = ya + gradeS * dot(p.xz - a, dir);
              let yBarTop = yMid + 9.0;
              let yVoxTop = floor((yBarTop - 0.5 - 0.5 * cellDm) / cellDm + 1.0) * cellDm;
              let innerR = 0.5 * (abs(outN.x) + abs(outN.y)) * cellDm;
              let towardBar = max(abs(rdOut), 0.015);
              let hTop = select(9.0, min(9.0, (yVoxTop - yMid) - innerR * min(rd.y / towardBar, 16.0)), rd.y > 0.0);

              // Track exact clearance distance past a protruding barrier/edge voxel so farOver clears it in one hop
              // without overshooting any surface behind the bridge.
              var clearS = 1e9;
              if (rd.y > 1e-3 && p.y < yVoxTop + cellDm) {
                let sUp = (yVoxTop + 0.25 * cellDm - p.y) / rd.y;
                if (sUp > 0.0) { clearS = min(clearS, sUp); }
              }
              if (rdOut > 1e-3 && dOut > -0.5 * cellDm) {
                let sOut = (innerR + 0.75 * cellDm - dOut) / rdOut;
                if (sOut > 0.0) { clearS = min(clearS, sOut); }
              } else if (rdOut < -1e-3 && dOut > 0.0) {
                let sPl = -dOut / rdOut;
                if (sPl > 0.0) { clearS = min(clearS, sPl); }
              }
              if (rd.y < -1e-3 && p.y > yMid - thick - cellDm && clearS > 16.0 * cellDm) {
                let sDn = (p.y - (yMid - thick - 0.5 * cellDm)) / (-rd.y);
                if (sDn > 0.0) { clearS = min(clearS, sDn); }
              }
              if (clearS < 1e8) {
                bestOverSlide = max(bestOverSlide, min(clearS, 16.0 * cellDm));
              }

              var vertOk = hTop > 0.5;
              var tVertMin = -1e9;
              var tVertMax = 1e9;
              if (vertOk) {
                if (abs(dh) > 1e-5) {
                  let tTop = (hTop - h0) / dh;
                  let tBot = -h0 / dh;
                  tVertMin = min(tTop, tBot);
                  tVertMax = max(tTop, tBot);
                } else if (h0 < 0.0 || h0 > hTop) {
                  vertOk = false;
                }
              }

              if (latOk && vertOk) {
                let tEnter = max(tLatMin, tVertMin);
                let tExit = min(tLatMax, tVertMax);
                if (tExit >= tEnter && tEnter < bestBarSlide && abs(tEnter) <= maxSlide && t + tEnter * ROAD_UNIT >= 0.05) {
                  let q = p + rd * tEnter;
                  let qAp = q.xz - a;
                  let qDa = dot(qAp, ta);
                  let qDb = dot(b - q.xz, tb);
                  if (qDa >= -extA - 0.1 && qDb >= -extB - 0.1) {
                    let qDaP = max(qDa, 0.0);
                    let qDbP = max(qDb, 0.0);
                    let qDen = qDaP + qDbP;
                    let qU = select(0.0, clamp(qDaP / qDen, 0.0, 1.0), qDen > 1e-4);
                    let qVf = select(vfB, vfA, qU < 0.5);
                    if ((qVf & (openBit | 4u)) == 0u) {
                      let yAtQ = mix(ya, yb, qU);
                      let dOutQ = dot(q.xz - eA, outN);
                      if (!bridgeBarSuppressed(q.xz, yAtQ, outN, max(-dOutQ, 0.0), i, first, count, segsBase)) {
                        barFound = true;
                        bestBarSlide = tEnter;
                        let hHit = h0 + dh * tEnter;
                        if (tVertMin >= tLatMin && dh < 0.0) {
                          bestBarKind = BR_CAP;
                          bestBarFace = 3u;
                          bestBarPacked = roadSlope(gradeS * dir);
                          bestBarBits = 0u;
                        } else {
                          let fn2 = select(-outN, outN, latEnterOuter);
                          bestBarKind = select(BR_BARRIER, BR_CAP, hHit > hTop - 1.2);
                          bestBarFace = packFace(vec3f(fn2.x, 0.0, fn2.y));
                          bestBarPacked = bridgePlainWall(fn2);
                          bestBarBits = wallBits(bestBarPacked);
                        }
                      }
                    }
                  }
                }
              }

              // Outer vertical girder fascia below the barrier (from -fasciaDepth to 0.0).
              if (rdOut < -1e-4) {
                let tOuter = -dOut / rdOut;
                if (tOuter < bestBarSlide && abs(tOuter) <= maxSlide && t + tOuter * ROAD_UNIT >= 0.05) {
                  let hHit = h0 + dh * tOuter;
                  if (hHit >= -fasciaDepth && hHit <= 0.05) {
                    let q = p + rd * tOuter;
                    let qAp = q.xz - a;
                    let qDa = dot(qAp, ta);
                    let qDb = dot(b - q.xz, tb);
                    if (qDa >= -extA - 0.1 && qDb >= -extB - 0.1) {
                      let qDaP = max(qDa, 0.0);
                      let qDbP = max(qDb, 0.0);
                      let qDen = qDaP + qDbP;
                      let qU = select(0.0, clamp(qDaP / qDen, 0.0, 1.0), qDen > 1e-4);
                      let qVf = select(vfB, vfA, qU < 0.5);
                      if ((qVf & (openBit | 4u)) == 0u) {
                        let yAtQ = mix(ya, yb, qU);
                        if (!bridgeBarSuppressed(q.xz, yAtQ, outN, 0.0, i, first, count, segsBase)) {
                          barFound = true;
                          bestBarSlide = tOuter;
                          bestBarKind = select(BR_SIDEWALK, BR_SOFFIT, hHit < -fasciaDepth + 1.5);
                          bestBarFace = packFace(vec3f(outN.x, 0.0, outN.y));
                          bestBarPacked = bridgePlainWall(outN);
                          bestBarBits = wallBits(bestBarPacked);
                        }
                      }
                    }
                  }
                }
              }
            }
          }

          // 2) Smooth deck driving surface intersection (looking downward onto the deck).
          if (dh < -0.002 && cellY >= min(ya, yb) - 1.5 * cellDm - 1.5) {
            let tDeck = -h0 / dh;
            if (abs(tDeck) <= maxSlide && t + tDeck * ROAD_UNIT >= 0.05) {
              let qXZ = p.xz + rd.xz * tDeck;
              let qAp = qXZ - a;
              let qDa = dot(qAp, ta);
              let qDb = dot(b - qXZ, tb);
              if (qDa >= -extA && qDb >= -extB) {
                let qDaP = max(qDa, 0.0);
                let qDbP = max(qDb, 0.0);
                let qDen = qDaP + qDbP;
                let qU = select(0.0, clamp(qDaP / qDen, 0.0, 1.0), qDen > 1e-4);
                let ySeg = mix(ya, yb, qU);
                let hl = mix(hlA, hlB, qU);
                let hr = mix(hrA, hrB, qU);
                let signed = dot(qAp, n);
                let effH = select(hr, hl, signed >= 0.0);
                let absS = abs(signed);
                let qVf = select(vfB, vfA, qU < 0.5);
                let rampIn = (qVf & 4u) != 0u;
                // Keep yielded ramp-in tails grounded and reject decks at other vertical levels.
                let rampOk = !rampIn || abs(p.y - ySeg) <= 2.0 * cellDm + 2.0;
                if (absS <= effH && rampOk && abs(cellY - ySeg) <= 12.0 + 2.5 * cellDm
                    && (!deckAny || abs(ySeg - deckRefY) <= 18.0)) {
                  let edgeDist = max(effH - absS, 0.0);
                  let weight = edgeDist * bridgeFade(qDa, extA) * bridgeFade(qDb, extB);
                  let isMw = (fl & 1u) != 0u;
                  let sideOpen = select(((qVf & 2u) != 0u) || ((fl & 4u) == 0u), ((qVf & 1u) != 0u) || ((fl & 2u) == 0u), signed >= 0.0);
                  let onWalk = !isMw && !sideOpen && !rampIn && edgeDist >= 4.2 && edgeDist < 16.0;
                  if (!deckAny) {
                    deckAny = true;
                    deckRefY = ySeg;
                    deckFirstSlide = tDeck;
                    deckFirstGrade = gradeS * dir;
                  }
                  deckCount += 1u;
                  deckSumW += weight;
                  deckSumWY += ySeg * weight;
                  deckSumWG += (gradeS * dir) * weight;
                  mergedEdge = max(mergedEdge, edgeDist);
                  mergedRamp = mergedRamp || rampIn;
                  mergedSidewalk = mergedSidewalk && onWalk;
                  let keepNew = select(weight > winWeight, isMw, isMw != winMw) || deckCount == 1u;
                  if (keepNew) {
                    winMw = isMw;
                    winWeight = weight;
                    winSegIdx = k;
                    winSigned = signed;
                    winAlong = roadField[k + 14u] + qU * segLen;
                    winFlags = fl;
                  }
                }
              }
            }
          }
        }

        // Resolve deck vs barrier: whichever is nearer along the ray wins.
        var useDeck = false;
        var finalDeckSlide = deckFirstSlide;
        var finalDeckGrade = deckFirstGrade;
        if (deckAny) {
          if (deckCount > 1u && deckSumW > 1e-3) {
            let yBlend = deckSumWY / deckSumW;
            finalDeckGrade = deckSumWG / deckSumW;
            let dhBlend = rd.y - dot(finalDeckGrade, rd.xz);
            if (dhBlend < -0.002) {
              finalDeckSlide = clamp((yBlend - p.y) / dhBlend, -maxSlide, maxSlide);
            }
            // Re-evaluate paint coordinates at the blended slide on the winning segment.
            let kw = winSegIdx;
            let wa = vec2f(roadField[kw], roadField[kw + 1u]);
            let wb = vec2f(roadField[kw + 2u], roadField[kw + 3u]);
            let wta = vec2f(roadField[kw + 4u], roadField[kw + 5u]);
            let wtb = vec2f(roadField[kw + 6u], roadField[kw + 7u]);
            let wab = wb - wa;
            let wLen = max(length(wab), 1e-4);
            let wDir = wab / wLen;
            let wN = vec2f(-wDir.y, wDir.x);
            let qB = p.xz + rd.xz * finalDeckSlide;
            let wAp = qB - wa;
            let wDa = max(dot(wAp, wta), 0.0);
            let wDb = max(dot(wb - qB, wtb), 0.0);
            let wU = select(0.0, clamp(wDa / (wDa + wDb), 0.0, 1.0), (wDa + wDb) > 1e-4);
            winSigned = dot(wAp, wN);
            winAlong = roadField[kw + 14u] + wU * wLen;
          }
          if (mergedSidewalk) {
            let dhWalk = rd.y - dot(finalDeckGrade, rd.xz);
            if (dhWalk < -0.002) {
              finalDeckSlide += 1.0 / dhWalk;
            }
          }
          if (t + finalDeckSlide * ROAD_UNIT >= 0.05 && (!barFound || finalDeckSlide < bestBarSlide)) {
            useDeck = true;
          }
        }

        if (useDeck) {
          let paintK = bridgePaint(winSigned, mergedEdge, winAlong, winFlags, mergedRamp, mergedSidewalk, pxDm);
          res = BridgeRes(t + finalDeckSlide * ROAD_UNIT, roadSlope(finalDeckGrade), cell, paintK, 3u, 0u, 0.0, true);
        } else if (barFound) {
          res = BridgeRes(t + bestBarSlide * ROAD_UNIT, bestBarPacked, cell, bestBarKind, bestBarFace, bestBarBits, 0.0, true);
        } else if (nearBridgeEdge) {
          // Protruding edge or barrier-top voxel tooth missed by the true deck and barrier: step past it.
          res.over = t + max(bestOverSlide, 0.001) * ROAD_UNIT;
        }
      }
    }
  }
  return res;
}
`
