import { FAR_WALL_AT, FAR_WALL_WORDS } from './wall-surface.ts'
import type { Core } from './main/types.ts'
import type { Marcher } from './march.ts'
import { wasmView } from './wasm.ts'

// Analytic elevated freeway decks, cantilevered wing soffits, girder sides, piers and bent caps (#2839, #2842).
// Every span and pier of `bridges.bin` within 512 m of the eye is packed by the Rust core
// (`Bridges::pack_field` -> `bay_bridge_field`) into a 64 x 64 grid of 16 m bins
// appended right after `FAR_WALL` in the shared `roadField` storage buffer (zero
// extra storage buffer bindings).
//
// In the visibility pass:
// - `bridgeMayBe` is a 1-bin + Y-range prefilter safe for `cs_vis_coarse`/`cs_vis_edges`
//   (zero segment/pier loop, zero extra register pressure when no freeway is in view).
// - `bridgeHit` runs in `cs_vis_walls` (desktop multi-pass), `cs_vis_flat`, and fallback
//   `cs_vis`: it intersects the exact 3D Jersey barrier prism, outer girder fascia/side,
//   sloping cantilevered wing underside, flat box-girder soffit, smooth sloped deck plane,
//   octagonal pier shafts, and rotated transverse bent caps from L0 through L4 (up to 500 m),
//   keeping player-dug holes visible by gating on the undamaged shape's skin and live backing cells.
export const BRIDGE_REACH = 5120
export const BRIDGE_BIN = 160
export const BRIDGE_SIDE = 64
export const BRIDGE_HEAD = 8
export const BRIDGE_SEG = 16
export const BRIDGE_PIER = 8
export const BRIDGE_SLOTS = 64
export const BRIDGE_WORDS = 49152
/** Where bridge segments and piers start in `roadField`, right after `FAR_WALL`. */
export const BRIDGE_AT = FAR_WALL_AT + FAR_WALL_WORDS
/** `?bridgedeck=0` draws raw bridge voxel cells, for A/B at one camera. */
export const BRIDGE_DECKS_ON = new URLSearchParams(globalThis.location?.search ?? '').get('bridgedeck') !== '0'

type BridgeCore = Pick<Core, 'memory' | 'bay_road_epoch' | 'bay_bridge_field' | 'bay_bridge_field_words'>

/** Sends nearby bridge segments and piers again after 40 m of travel, or when a pack / bridges.bin lands (#2839, #2842). */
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
 * Single-exit, zero segment/pier loops, zero reserved WGSL identifiers.
 */
export const BRIDGE_MAY_BE = /* wgsl */ `
fn bridgeMayBe(cell: vec3i, level: u32, kind: u32, face: u32) -> bool {
  var may = false;
  if (level <= 4u && (kind & 15u) == 7u && (kind & 16u) == 0u && face != 0u
      && arrayLength(&roadField) >= ${BRIDGE_AT + BRIDGE_WORDS}u && roadField[${BRIDGE_AT + 2}] == ${BRIDGE_SIDE}.0) {
    let lv = g.level[level];
    let cellDm = 1.0 / (lv.scale * ROAD_UNIT);
    let corner = vec2i(i32(roadField[${BRIDGE_AT}]), i32(roadField[${BRIDGE_AT + 1}]));
    let local = vec2i(floor((vec2f(cell.xz) + 0.5) * cellDm)) - corner;
    if (all(local >= vec2i(0)) && all(local < vec2i(${BRIDGE_BIN * BRIDGE_SIDE}))) {
      let bin = local / ${BRIDGE_BIN};
      let bIdx = ${BRIDGE_AT + BRIDGE_HEAD}u + u32(bin.y * ${BRIDGE_SIDE} + bin.x) * 2u;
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
 * Analytic bridge deck, lane paint, Jersey barriers, wing/girder soffits, octagonal piers and bent caps (#2839, #2842).
 * All helpers are single-exit for Metal AGX compile hygiene and free of WGSL reserved words.
 */
export const BRIDGE_SURFACE = /* wgsl */ `
struct BridgeRes { t: f32, packed: f32, cell: vec3i, kind: u32, face: u32, bits: u32, over: f32, hit: bool }

const BR_WHITE: u32 = 0x0207u;
const BR_YELLOW: u32 = 0x3c07u;
const BR_CAP: u32 = 0x0407u;
const BR_BARRIER: u32 = 0x0507u;
const BR_SIDEWALK: u32 = 0x0607u;
const BR_GIRDER: u32 = 0x0707u;
const BR_SOFFIT: u32 = 0x0807u;
const BR_SHOULDER: u32 = 0x0907u;
const BR_DECK: u32 = 0x0a07u;

fn bridgeExt(code: u32) -> f32 {
  return select(select(0.0, 0.05, code == 1u), 10.0, code == 2u);
}

fn bridgeFade(dist: f32, ext: f32) -> f32 {
  return select(1.0, clamp((dist + ext) / max(2.0 * ext, 0.001), 0.0, 1.0), ext > 1.0);
}

// Plain upright wall metadata (wallPlain == true, full ambient/sun shade) so barriers, fascia,
// pier shafts and bent caps shade as smooth concrete without house cladding or voxel step stripes.
fn bridgePlainWall(n2: vec2f) -> f32 {
  let turn = u32(round(atan2(n2.x, n2.y) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u;
  return f32(1u + turn + (63u << 17u));
}

// Pack any 3D unit normal (using bit 22 of negative metaValue when ny < 0) as a plain refinedWall plane.
fn bridgePlainNormal(n3: vec3f) -> f32 {
  let nh = length(n3.xz);
  let turn = select(0u, u32(round(atan2(n3.x, n3.z) * ${(4096 / (2 * Math.PI)).toFixed(6)} + 4096.0)) & 4095u, nh > 1e-4);
  let ny10 = clamp(u32(round(abs(n3.y) * 1023.0)), 0u, 1023u);
  let negBit = select(0u, 0x400000u, n3.y < 0.0);
  return -f32(1u + turn + (ny10 << 12u) + negBit);
}

// Confirm at L0 that the cell just behind an analytic surface point is still solid (not a player-dug hole).
fn bridgeBacked(qProbe: vec3f, cell: vec3i, level: u32, corner: vec2i) -> bool {
  var ok = true;
  if (level == 0u) {
    let behind = (vec3i(floor(qProbe)) + vec3i(corner.x, 0, corner.y)) * i32(ROAD_UNIT);
    if (any(behind != cell)) {
      let live = kindExactAt(behind - g.level[0].cells, 0u) & 15u;
      ok = live != 0u && live != 5u && live != 11u;
    }
  }
  return ok;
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
fn bridgeBarSuppressed(qXZ: vec2f, ySeg: f32, sideOutN: vec2f, edgeDistSeg: f32, skipIdx: u32, first: u32, count: u32, segCount: u32, segsBase: u32) -> bool {
  var suppressed = false;
  for (var j = 0u; j < count; j++) {
    let rawId = u32(roadField[first + j]);
    if (rawId >= segCount) { break; }
    if (j == skipIdx) { continue; }
    let kj = segsBase + rawId * ${BRIDGE_SEG}u;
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
  if (level <= 4u && (kind & 15u) == 7u && (kind & 16u) == 0u && face != 0u
      && arrayLength(&roadField) >= ${BRIDGE_AT + BRIDGE_WORDS}u && roadField[${BRIDGE_AT + 2}] == ${BRIDGE_SIDE}.0) {
    let lv = g.level[level];
    let cellDm = 1.0 / (lv.scale * ROAD_UNIT);
    let corner = vec2i(i32(roadField[${BRIDGE_AT}]), i32(roadField[${BRIDGE_AT + 1}]));
    let cellMidXZ = (vec2f(cell.xz) + 0.5) * cellDm - vec2f(corner);
    let local = vec2i(floor(cellMidXZ));
    if (all(local >= vec2i(0)) && all(local < vec2i(${BRIDGE_BIN * BRIDGE_SIDE}))) {
      let bin = local / ${BRIDGE_BIN};
      let bIdx = ${BRIDGE_AT + BRIDGE_HEAD}u + u32(bin.y * ${BRIDGE_SIDE} + bin.x) * 2u;
      let list = u32(roadField[bIdx]);
      let count = list % ${BRIDGE_SLOTS}u;
      if (count > 0u) {
        let first = ${BRIDGE_AT}u + list / ${BRIDGE_SLOTS}u;
        let segsBase = ${BRIDGE_AT}u + u32(roadField[${BRIDGE_AT + 3}]);
        let piersBase = ${BRIDGE_AT}u + u32(roadField[${BRIDGE_AT + 4}]);
        let segCount = u32(roadField[${BRIDGE_AT + 5}]);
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

        // Segments precede piers in every bin list (rawId < segCount).
        var listIdx = 0u;
        for (; listIdx < count; listIdx++) {
          let rawId = u32(roadField[first + listIdx]);
          if (rawId >= segCount) { break; }
          let k = segsBase + rawId * ${BRIDGE_SEG}u;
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
          let soffitDepth = thick + 1.0;
          let fasciaDepth = max(thick - 5.24, 5.0);
          let wingCapD = min(0.0, (thick - 4.0) / 0.52 - 12.0);

          // Check whether the hit voxel cell lies longitudinally within this segment.
          let cAp = cellMidXZ - a;
          let cDa = dot(cAp, ta);
          let cDb = dot(b - cellMidXZ, tb);
          let cInSpan = cDa >= -extA - 0.5 * cellDm && cDb >= -extB - 0.5 * cellDm;
          let cDaP = max(cDa, 0.0);
          let cDbP = max(cDb, 0.0);
          let cDen = cDaP + cDbP;
          let cU = select(0.0, clamp(cDaP / cDen, 0.0, 1.0), cDen > 1e-4);
          let cVf = select(vfB, vfA, cU < 0.5);
          let cRamp = (cVf & 4u) != 0u;
          let cYSeg = ya + gradeS * dot(cAp, dir);

          let h0 = p.y - (ya + gradeS * dot(p.xz - a, dir));
          let dh = rd.y - gradeS * dot(rd.xz, dir);

          // 1) Jersey barrier prism, outer girder fascia/side, and cantilevered wing sloping underside.
          for (var sideI = 0u; sideI < 2u; sideI++) {
            let isLeft = sideI == 0u;
            let barFlag = select((fl & 4u) != 0u, (fl & 2u) != 0u, isLeft);
            let openBit = select(2u, 1u, isLeft);
            let alwaysOpen = !barFlag || (((vfA & openBit) != 0u) && ((vfB & openBit) != 0u));
            let eA = select(a - n * hrA, a + n * hlA, isLeft);
            let eB = select(b - n * hrB, b + n * hlB, isLeft);
            let eVec = eB - eA;
            let eDir = eVec / max(length(eVec), 1e-4);
            let outN = select(vec2f(eDir.y, -eDir.x), vec2f(-eDir.y, eDir.x), isLeft);
            let dOut = dot(p.xz - eA, outN);
            if (dOut < -12.0 - 4.0 * cellDm - 4.0 || dOut > 4.2 + 8.0 * cellDm + 8.0) { continue; }

            let rdOut = dot(rd.xz, outN);
            let cDOut = dot(cellMidXZ - eA, outN);
            let cWingH = min(-soffitDepth + 0.52 * (12.0 + clamp(cDOut, -12.0, 0.0)), -5.0);
            let wingCellOk = cInSpan && cDOut >= -12.0 - 1.5 * cellDm && cDOut <= 1.2 * cellDm
              && cellY >= cYSeg + cWingH - 1.2 * cellDm && cellY <= cYSeg + cWingH + 1.15 * cellDm;
            let fasciaCellOk = cInSpan && cDOut >= -1.2 * cellDm - 0.5 && cDOut <= 1.2 * cellDm + 0.5;

            if (!alwaysOpen && !(((vfA & 4u) != 0u) && ((vfB & 4u) != 0u))) {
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

              // Protruding outer fascia/wing-corner tooth or barrier-height tooth may step past via farOver.
              if (cInSpan && !cRamp && (cVf & openBit) == 0u
                  && dOut >= -max(4.2, cellDm) - 1.5 * cellDm && dOut <= 2.0 * cellDm + 2.0
                  && ((p.y >= yMid - 0.25 * cellDm && cellY <= yMid + 10.5 + 1.5 * cellDm)
                      || (dOut > -0.05 && cellY >= yMid - soffitDepth - 0.5 * cellDm && p.y < yMid - 0.25 * cellDm)
                      || (wingCellOk && dOut >= -1.2 * cellDm && p.y < yMid - fasciaDepth + 0.5 * cellDm && rd.y > -0.05))) {
                nearBridgeEdge = true;
                var clearS = 1e9;
                if (rd.y > 1e-3 && p.y < yVoxTop + cellDm) {
                  let sUp = (yVoxTop + 0.25 * cellDm - p.y) / rd.y;
                  if (sUp > 0.0) { clearS = min(clearS, sUp); }
                }
                if (rdOut > 1e-3) {
                  let sOut = (2.0 * innerR + 0.25 * cellDm - dOut) / rdOut;
                  if (sOut > 0.0) { clearS = min(clearS, sOut); }
                } else if (rdOut < -1e-3 && dOut > 0.0) {
                  let tOutPl = -dOut / rdOut;
                  if (h0 + dh * tOutPl < -fasciaDepth - 0.25 * cellDm) {
                    clearS = min(clearS, tOutPl);
                  }
                }
                if (dh < -1e-3 && p.y < yMid - fasciaDepth + 0.5 * cellDm) {
                  let sDn = (-soffitDepth - 0.5 * cellDm - h0) / dh;
                  if (sDn > 0.0) { clearS = min(clearS, sDn); }
                }
                if (clearS < 1e8) {
                  bestOverSlide = max(bestOverSlide, min(clearS, 16.0 * cellDm));
                }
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
                      if (!bridgeBarSuppressed(q.xz, yAtQ, outN, max(-dOutQ, 0.0), listIdx, first, count, segCount, segsBase)) {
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
              if (rdOut < -1e-4 && (level > 0u || fasciaCellOk)) {
                let tOuter = -dOut / rdOut;
                if (tOuter < bestBarSlide && abs(tOuter) <= maxSlide && t + tOuter * ROAD_UNIT >= 0.05) {
                  let hHit = h0 + dh * tOuter;
                  if (hHit >= -fasciaDepth - 0.05 && hHit <= 0.05) {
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
                        let qProbe = vec3f(q.x - outN.x * 0.75, clamp(q.y, yAtQ - fasciaDepth + 0.1, yAtQ - 0.1), q.z - outN.y * 0.75);
                        if (bridgeBacked(qProbe, cell, level, corner)
                            && !bridgeBarSuppressed(q.xz, yAtQ, outN, 0.0, listIdx, first, count, segCount, segsBase)) {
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

            // Cantilevered wing sloping underside (from dOut = -12.0 out to wingCapD / 0.0) on non-open sides.
            if (!alwaysOpen && wingCellOk) {
              let wRate = dh - 0.52 * rdOut;
              if (wRate > 0.002) {
                let wVal = h0 - 0.52 * dOut + (soffitDepth - 6.24);
                let tWing = -wVal / wRate;
                if (tWing < bestBarSlide && abs(tWing) <= maxSlide && t + tWing * ROAD_UNIT >= 0.05) {
                  let dOutQ = dOut + rdOut * tWing;
                  if (dOutQ >= -12.05 && dOutQ <= wingCapD + 0.05) {
                    let q = p + rd * tWing;
                    let qAp = q.xz - a;
                    let qDa = dot(qAp, ta);
                    let qDb = dot(b - q.xz, tb);
                    if (qDa >= -extA - 0.1 && qDb >= -extB - 0.1) {
                      let qDaP = max(qDa, 0.0);
                      let qDbP = max(qDb, 0.0);
                      let qDen = qDaP + qDbP;
                      let qU = select(0.0, clamp(qDaP / qDen, 0.0, 1.0), qDen > 1e-4);
                      let qVf = select(vfB, vfA, qU < 0.5);
                      if ((qVf & openBit) == 0u) {
                        let wingN = normalize(vec3f(gradeS * dir.x + 0.52 * outN.x, -1.0, gradeS * dir.y + 0.52 * outN.y));
                        let qProbe = q + vec3f(-outN.x * 0.75, 0.75, -outN.y * 0.75);
                        if (bridgeBacked(qProbe, cell, level, corner)) {
                          barFound = true;
                          bestBarSlide = tWing;
                          bestBarKind = BR_SOFFIT;
                          bestBarFace = face;
                          bestBarPacked = bridgePlainNormal(wingN);
                          bestBarBits = wallBits(bestBarPacked);
                        }
                      }
                    }
                  }
                }
              }
              // Flat outer wing underside cap when thick < 10.24 clamps (thick - wing_lift).max(4).
              if (wingCapD < -0.01 && dh > 0.002) {
                let tCap = (-5.0 - h0) / dh;
                if (tCap < bestBarSlide && abs(tCap) <= maxSlide && t + tCap * ROAD_UNIT >= 0.05) {
                  let dOutQ = dOut + rdOut * tCap;
                  if (dOutQ >= wingCapD - 0.05 && dOutQ <= 0.05) {
                    let q = p + rd * tCap;
                    let qAp = q.xz - a;
                    let qDa = dot(qAp, ta);
                    let qDb = dot(b - q.xz, tb);
                    if (qDa >= -extA - 0.1 && qDb >= -extB - 0.1) {
                      let qDaP = max(qDa, 0.0);
                      let qDbP = max(qDb, 0.0);
                      let qDen = qDaP + qDbP;
                      let qU = select(0.0, clamp(qDaP / qDen, 0.0, 1.0), qDen > 1e-4);
                      let qVf = select(vfB, vfA, qU < 0.5);
                      if ((qVf & openBit) == 0u) {
                        let capN = normalize(vec3f(gradeS * dir.x, -1.0, gradeS * dir.y));
                        let qProbe = q + vec3f(-outN.x * 0.75, 0.75, -outN.y * 0.75);
                        if (bridgeBacked(qProbe, cell, level, corner)) {
                          barFound = true;
                          bestBarSlide = tCap;
                          bestBarKind = BR_SOFFIT;
                          bestBarFace = face;
                          bestBarPacked = bridgePlainNormal(capN);
                          bestBarBits = wallBits(bestBarPacked);
                        }
                      }
                    }
                  }
                }
              }
            }

            // Open-side vertical box-girder side wall (no barrier/wing, outside merge gores).
            if ((alwaysOpen || (cVf & openBit) != 0u) && rdOut < -1e-4 && !cRamp && fasciaCellOk) {
              let tSide = -dOut / rdOut;
              if (tSide < bestBarSlide && abs(tSide) <= maxSlide && t + tSide * ROAD_UNIT >= 0.05) {
                let hHit = h0 + dh * tSide;
                if (hHit >= -soffitDepth - 0.05 && hHit <= 0.05) {
                  let q = p + rd * tSide;
                  let qAp = q.xz - a;
                  let qDa = dot(qAp, ta);
                  let qDb = dot(b - q.xz, tb);
                  if (qDa >= -extA - 0.1 && qDb >= -extB - 0.1) {
                    let qDaP = max(qDa, 0.0);
                    let qDbP = max(qDb, 0.0);
                    let qDen = qDaP + qDbP;
                    let qU = select(0.0, clamp(qDaP / qDen, 0.0, 1.0), qDen > 1e-4);
                    let qVf = select(vfB, vfA, qU < 0.5);
                    if ((!barFlag || (qVf & openBit) != 0u) && (qVf & 4u) == 0u) {
                      let yAtQ = mix(ya, yb, qU);
                      let qProbe = vec3f(q.x - outN.x * 0.75, clamp(q.y, yAtQ - soffitDepth + 0.1, yAtQ - 0.1), q.z - outN.y * 0.75);
                      if (bridgeBacked(qProbe, cell, level, corner)
                          && !bridgeBarSuppressed(q.xz, yAtQ, outN, 0.0, listIdx, first, count, segCount, segsBase)) {
                        barFound = true;
                        bestBarSlide = tSide;
                        bestBarKind = select(BR_SIDEWALK, BR_SOFFIT, hHit < -soffitDepth + 1.5);
                        bestBarFace = face;
                        bestBarPacked = bridgePlainWall(outN);
                        bestBarBits = wallBits(bestBarPacked);
                      }
                    }
                  }
                }
              }
            }
          }

          // 1b) Flat box-girder soffit (inward of the 12-cell wing taper, or full width on open sides).
          if (dh > 0.002 && cInSpan
              && cellY >= cYSeg - soffitDepth - 1.2 * cellDm && cellY <= cYSeg - soffitDepth + 1.15 * cellDm) {
            let tSof = (-soffitDepth - h0) / dh;
            if (tSof < bestBarSlide && abs(tSof) <= maxSlide && t + tSof * ROAD_UNIT >= 0.05) {
              let q = p + rd * tSof;
              let qAp = q.xz - a;
              let qDa = dot(qAp, ta);
              let qDb = dot(b - q.xz, tb);
              if (qDa >= -extA - 0.1 && qDb >= -extB - 0.1) {
                let qDaP = max(qDa, 0.0);
                let qDbP = max(qDb, 0.0);
                let qDen = qDaP + qDbP;
                let qU = select(0.0, clamp(qDaP / qDen, 0.0, 1.0), qDen > 1e-4);
                let hl = mix(hlA, hlB, qU);
                let hr = mix(hrA, hrB, qU);
                let signed = dot(qAp, n);
                let qVf = select(vfB, vfA, qU < 0.5);
                let leftOpen = ((qVf & 1u) != 0u) || ((fl & 2u) == 0u);
                let rightOpen = ((qVf & 2u) != 0u) || ((fl & 4u) == 0u);
                let maxS = select(hr - select(12.0, 0.0, rightOpen), hl - select(12.0, 0.0, leftOpen), signed >= 0.0);
                if (abs(signed) <= maxS + 0.05) {
                  let soffitN = normalize(vec3f(gradeS * dir.x, -1.0, gradeS * dir.y));
                  let qProbe = q - soffitN * 0.75;
                  if (bridgeBacked(qProbe, cell, level, corner)) {
                    barFound = true;
                    bestBarSlide = tSof;
                    bestBarKind = BR_SOFFIT;
                    bestBarFace = face;
                    bestBarPacked = bridgePlainNormal(soffitN);
                    bestBarBits = wallBits(bestBarPacked);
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

        // 3) Concrete viaduct piers (8-sided octagonal shaft) and transverse bent caps at any bearing (#2842).
        for (; listIdx < count; listIdx++) {
          let pierId = u32(roadField[first + listIdx]) - segCount;
          let kp = piersBase + pierId * ${BRIDGE_PIER}u;
          let pyTop = roadField[kp + 2u];
          let pyBot = roadField[kp + 3u];
          if (cellY < pyBot - 2.0 * cellDm - 1.0 || cellY > pyTop + 2.0 * cellDm + 2.0) { continue; }
          let pPos = vec2f(roadField[kp], roadField[kp + 1u]);
          let rad = max(roadField[kp + 4u], 0.5 * cellDm);
          let capN = vec2f(roadField[kp + 5u], roadField[kp + 6u]);
          let capT = vec2f(-capN.y, capN.x);
          let capPacked = u32(roadField[kp + 7u]);
          let capL = f32(capPacked & 255u);
          let capR = f32((capPacked >> 8u) & 255u);
          let capHalf = max(7.0, 0.5 * cellDm);
          let reach = max(rad, max(capL, capR)) + capHalf + 2.0 * cellDm + 2.0;
          let cRel = cellMidXZ - pPos;
          if (abs(cRel.x) > reach || abs(cRel.y) > reach) { continue; }

          let o = p.xz - pPos;
          let r = rd.xz;
          let yTopFace = pyTop + 1.0;

          // 3a) Eight-sided octagonal pier shaft: |dx| <= rad, |dz| <= rad, |dx| + |dz| <= 1.42 * rad.
          let dDiag = rad * 1.42;
          let cAx = abs(cRel.x);
          let cAz = abs(cRel.y);
          let shaftSdXZ = max(max(cAx - rad, cAz - rad), (cAx + cAz - dDiag) * 0.70710678);
          let shaftSdY = max(cellY - yTopFace, pyBot - cellY);
          let shaftSkin = shaftSdXZ >= -1.05 * cellDm && shaftSdXZ <= 0.85 * cellDm && shaftSdY <= 0.65 * cellDm;
          if (shaftSkin) {
            var sOk = true;
            var sEnter = -1e9;
            var sExit = 1e9;
            var sN = vec3f(0.0, 1.0, 0.0);

            if (abs(r.x) > 1e-5) {
              let tA = (-rad - o.x) / r.x;
              let tB = (rad - o.x) / r.x;
              let lo = min(tA, tB);
              let hi = max(tA, tB);
              if (lo > sEnter) { sEnter = lo; sN = vec3f(select(1.0, -1.0, tA < tB), 0.0, 0.0); }
              sExit = min(sExit, hi);
            } else if (abs(o.x) > rad) { sOk = false; }

            if (sOk) {
              if (abs(r.y) > 1e-5) {
                let tA = (-rad - o.y) / r.y;
                let tB = (rad - o.y) / r.y;
                let lo = min(tA, tB);
                let hi = max(tA, tB);
                if (lo > sEnter) { sEnter = lo; sN = vec3f(0.0, 0.0, select(1.0, -1.0, tA < tB)); }
                sExit = min(sExit, hi);
              } else if (abs(o.y) > rad) { sOk = false; }
            }

            if (sOk) {
              let os = o.x + o.y;
              let rs = r.x + r.y;
              if (abs(rs) > 1e-5) {
                let tA = (-dDiag - os) / rs;
                let tB = (dDiag - os) / rs;
                let lo = min(tA, tB);
                let hi = max(tA, tB);
                if (lo > sEnter) {
                  sEnter = lo;
                  let sgn = select(0.70710678, -0.70710678, tA < tB);
                  sN = vec3f(sgn, 0.0, sgn);
                }
                sExit = min(sExit, hi);
              } else if (abs(os) > dDiag) { sOk = false; }
            }

            if (sOk) {
              let od = o.x - o.y;
              let rDiff = r.x - r.y;
              if (abs(rDiff) > 1e-5) {
                let tA = (-dDiag - od) / rDiff;
                let tB = (dDiag - od) / rDiff;
                let lo = min(tA, tB);
                let hi = max(tA, tB);
                if (lo > sEnter) {
                  sEnter = lo;
                  let sgn = select(0.70710678, -0.70710678, tA < tB);
                  sN = vec3f(sgn, 0.0, -sgn);
                }
                sExit = min(sExit, hi);
              } else if (abs(od) > dDiag) { sOk = false; }
            }

            if (sOk) {
              if (abs(rd.y) > 1e-5) {
                let tA = (pyBot - p.y) / rd.y;
                let tB = (yTopFace - p.y) / rd.y;
                let lo = min(tA, tB);
                let hi = max(tA, tB);
                if (lo > sEnter) { sEnter = lo; sN = vec3f(0.0, select(1.0, -1.0, tA < tB), 0.0); }
                sExit = min(sExit, hi);
              } else if (p.y < pyBot || p.y > yTopFace) { sOk = false; }
            }

            if (sOk && sExit >= sEnter) {
              if (sEnter < bestBarSlide && abs(sEnter) <= maxSlide && t + sEnter * ROAD_UNIT >= 0.05) {
                let q = p + rd * sEnter;
                let probeY = select(q.y - sN.y * 0.75, clamp(q.y, pyBot + 0.1, yTopFace - 0.1), abs(sN.y) < 0.5);
                let qProbe = vec3f(q.x - sN.x * 0.75, probeY, q.z - sN.z * 0.75);
                if (bridgeBacked(qProbe, cell, level, corner)) {
                  barFound = true;
                  bestBarSlide = sEnter;
                  if (abs(sN.y) < 0.5) {
                    bestBarKind = select(BR_SIDEWALK, BR_GIRDER, q.y >= pyTop - 5.0);
                    bestBarFace = face;
                    bestBarPacked = bridgePlainWall(sN.xz);
                    bestBarBits = wallBits(bestBarPacked);
                  } else if (sN.y < 0.0) {
                    bestBarKind = BR_GIRDER;
                    bestBarFace = face;
                    bestBarPacked = bridgePlainNormal(sN);
                    bestBarBits = wallBits(bestBarPacked);
                  } else {
                    bestBarKind = BR_GIRDER;
                    bestBarFace = 3u;
                    bestBarPacked = roadSlope(vec2f(0.0));
                    bestBarBits = 0u;
                  }
                }
              }
            } else {
              // Grazing ray clipped a protruding octagonal voxel corner tooth: step past the inflated voxel shell in one hop.
              let radO = rad + 1.05 * cellDm;
              let dDiagO = dDiag + 1.5 * cellDm;
              var sOut = 1e9;
              if (abs(r.x) > 1e-5) { sOut = min(sOut, max((-radO - o.x) / r.x, (radO - o.x) / r.x)); }
              if (abs(r.y) > 1e-5) { sOut = min(sOut, max((-radO - o.y) / r.y, (radO - o.y) / r.y)); }
              let rsO = r.x + r.y;
              if (abs(rsO) > 1e-5) { sOut = min(sOut, max((-dDiagO - (o.x + o.y)) / rsO, (dDiagO - (o.x + o.y)) / rsO)); }
              let rdO = r.x - r.y;
              if (abs(rdO) > 1e-5) { sOut = min(sOut, max((-dDiagO - (o.x - o.y)) / rdO, (dDiagO - (o.x - o.y)) / rdO)); }
              nearBridgeEdge = true;
              bestOverSlide = max(bestOverSlide, clamp(select(0.001, sOut + 0.1 * cellDm, sOut < 1e8 && sOut > 0.0), 0.001, 16.0 * cellDm));
            }
          }

          // 3b) Transverse bent cap OBB at any bearing: along in [-capR, capL], across in [-capHalf, capHalf], y in [capBot, pyTop + 1].
          if (capL > 0.0 || capR > 0.0) {
            let capBot = max(pyTop - 8.0, pyBot);
            let cAlong = dot(cRel, capN);
            let cAcross = abs(dot(cRel, capT));
            let capSdXZ = max(max(cAlong - capL, -capR - cAlong), cAcross - capHalf);
            let capSdY = max(cellY - yTopFace, capBot - cellY);
            let capSd = max(capSdXZ, capSdY);
            let capSkin = capSd >= -1.05 * cellDm && capSd <= 0.85 * cellDm
              && (capSdXZ >= -1.05 * cellDm || face == 4u || face == 3u
                  || abs(cellY - capBot) <= 1.15 * cellDm || abs(cellY - yTopFace) <= 1.15 * cellDm);
            if (capSkin) {
              var cOk = true;
              var cEnter = -1e9;
              var cExit = 1e9;
              var cN = vec3f(0.0, 1.0, 0.0);

              let oA = dot(o, capN);
              let rA = dot(r, capN);
              if (abs(rA) > 1e-5) {
                let tA = (-capR - oA) / rA;
                let tB = (capL - oA) / rA;
                let lo = min(tA, tB);
                let hi = max(tA, tB);
                if (lo > cEnter) {
                  cEnter = lo;
                  let cn2 = select(capN, -capN, tA < tB);
                  cN = vec3f(cn2.x, 0.0, cn2.y);
                }
                cExit = min(cExit, hi);
              } else if (oA < -capR || oA > capL) { cOk = false; }

              if (cOk) {
                let oT = dot(o, capT);
                let rT = dot(r, capT);
                if (abs(rT) > 1e-5) {
                  let tA = (-capHalf - oT) / rT;
                  let tB = (capHalf - oT) / rT;
                  let lo = min(tA, tB);
                  let hi = max(tA, tB);
                  if (lo > cEnter) {
                    cEnter = lo;
                    let ct2 = select(capT, -capT, tA < tB);
                    cN = vec3f(ct2.x, 0.0, ct2.y);
                  }
                  cExit = min(cExit, hi);
                } else if (abs(oT) > capHalf) { cOk = false; }
              }

              if (cOk) {
                if (abs(rd.y) > 1e-5) {
                  let tA = (capBot - p.y) / rd.y;
                  let tB = (yTopFace - p.y) / rd.y;
                  let lo = min(tA, tB);
                  let hi = max(tA, tB);
                  if (lo > cEnter) { cEnter = lo; cN = vec3f(0.0, select(1.0, -1.0, tA < tB), 0.0); }
                  cExit = min(cExit, hi);
                } else if (p.y < capBot || p.y > yTopFace) { cOk = false; }
              }

              if (cOk && cExit >= cEnter) {
                if (cEnter < bestBarSlide && abs(cEnter) <= maxSlide && t + cEnter * ROAD_UNIT >= 0.05) {
                  let q = p + rd * cEnter;
                  let probeY = select(q.y - cN.y * 0.75, clamp(q.y, capBot + 0.1, yTopFace - 0.1), abs(cN.y) < 0.5);
                  let qProbe = vec3f(q.x - cN.x * 0.75, probeY, q.z - cN.z * 0.75);
                  if (bridgeBacked(qProbe, cell, level, corner)) {
                    barFound = true;
                    bestBarSlide = cEnter;
                    if (abs(cN.y) < 0.5) {
                      bestBarKind = select(BR_SIDEWALK, BR_GIRDER, q.y <= capBot + 2.0);
                      bestBarFace = face;
                      bestBarPacked = bridgePlainWall(cN.xz);
                      bestBarBits = wallBits(bestBarPacked);
                    } else if (cN.y < 0.0) {
                      bestBarKind = BR_GIRDER;
                      bestBarFace = face;
                      bestBarPacked = bridgePlainNormal(cN);
                      bestBarBits = wallBits(bestBarPacked);
                    } else {
                      bestBarKind = BR_GIRDER;
                      bestBarFace = 3u;
                      bestBarPacked = roadSlope(vec2f(0.0));
                      bestBarBits = 0u;
                    }
                  }
                }
              } else {
                let padO = 1.05 * cellDm;
                var cOut = 1e9;
                if (abs(rA) > 1e-5) { cOut = min(cOut, max((-(capR + padO) - oA) / rA, ((capL + padO) - oA) / rA)); }
                let oTo = dot(o, capT);
                let rTo = dot(r, capT);
                if (abs(rTo) > 1e-5) { cOut = min(cOut, max((-(capHalf + padO) - oTo) / rTo, ((capHalf + padO) - oTo) / rTo)); }
                if (abs(rd.y) > 1e-5) { cOut = min(cOut, max((capBot - padO - p.y) / rd.y, (yTopFace + padO - p.y) / rd.y)); }
                nearBridgeEdge = true;
                bestOverSlide = max(bestOverSlide, clamp(select(0.001, cOut + 0.1 * cellDm, cOut < 1e8 && cOut > 0.0), 0.001, 16.0 * cellDm));
              }
            }
          }
        }

        // Resolve deck vs barrier/fascia/wing/soffit/pier: whichever is nearer along the ray wins.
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
          // Protruding edge, barrier-top, pier, or bent-cap voxel tooth missed by the true surface: step past it.
          res.over = t + max(bestOverSlide, 0.001) * ROAD_UNIT;
        }
      }
    }
  }
  return res;
}
`
