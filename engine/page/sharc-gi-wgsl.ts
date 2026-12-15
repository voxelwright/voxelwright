// Phase 6 (#1768): 32-bit WebGPU SHaRC (Spatial Hash Radiance Cache) + Split Radiance Cascades.
//
// Adapts NVIDIA SHaRC to WebGPU's 32-bit `atomic<u32>` baseline with:
//   - Single-atomic 47-bit effective key (16-17 bit bucket index + 31-bit non-zero odd signature)
//     and 4-slot linear probing with tombstones (`0u` = never used, `2u` = evicted tombstone, odd = live)
//     so evictions never break probe chains or allow duplicate insertions.
//   - Overflow-safe per-cell accumulation capped at 256 samples/frame (`256 * 65536 << 2^32`).
//   - 6-face directional separation (`faceIdx` 0..5) so opposite sides of 10 cm thin walls never leak.
//   - Camera-relative f64->i32 world-locked cell hashing & world-locked wrapped edit-box eviction
//     (Rendering Rule 3: invariant to camera motion, window shifts, and SF 516k/664k coordinates).
//   - 2-cascade brick+NAADF traversal (Cascade 0 L0 0.4 m/brick + Ultra Cascade 1 L2 1.6 m/brick).
//   - Split Radiance Cascades near/far split (`rSplit`) + optional wavefront-sorted update entry point.
import { NAADF_COMMON_WGSL } from './secondary-accel-wgsl.ts'
import { SECONDARY_RAY_COMMON_WGSL } from './secondary-rays-wgsl.ts'

export const SHARC_ENTRY_WORDS = 8
export const SHARC_ENTRY_BYTES = SHARC_ENTRY_WORDS * 4 // 32 bytes
export const SHARC_MAX_EDIT_BOXES = 4
export const SHARC_FIXED_SCALE = 1024.0
export const SHARC_MAX_ACCUM_SAMPLES = 256

export const SHARC_COMMON_WGSL = /* wgsl */ `
const SHARC_FIXED_SCALE: f32 = 1024.0;
const SHARC_INV_FIXED_SCALE: f32 = 1.0 / 1024.0;
const SHARC_PROBE_STEPS: u32 = 4u;
const SHARC_TOMBSTONE: u32 = 2u;
const SHARC_MAX_ACCUM_SAMPLES: u32 = 256u;

struct SharcEntry {
  // 0 = never occupied; 2 = evicted tombstone; odd (bit 0 = 1) = live 31-bit secondary signature.
  tag: atomic<u32>,
  // Anchor-independent world-locked wrapped integer cell coords for edit-box invalidation:
  //   bits [0..9]   worldCell.x & 1023
  //   bits [10..19] worldCell.y & 1023
  //   bits [20..29] worldCell.z & 1023
  //   bits [30..31] cascade level (0..3)
  posPacked: u32,
  // Per-frame fixed-point (1/1024) accumulated RGB radiance and sample count (capped at 256).
  accR: atomic<u32>,
  accG: atomic<u32>,
  accB: atomic<u32>,
  accCount: atomic<u32>,
  // Resolved temporal HDR radiance (RG in f16x2, B + exact packed samples/age in f16x2).
  resolvedRG: u32,
  resolvedBA: u32,
}

struct SharcParams {
  // xy: active renderSize, zw: 1 / renderSize
  renderInfo: vec4f,
  // xyz: anchor-relative camera eye (cells), w: nearDist (cells)
  camEyeNear: vec4f,
  // xyz: camera forward, w: farDist (cells)
  camFwdFar: vec4f,
  // xyz: camera right, w: tanHalf
  camRightTan: vec4f,
  // xyz: camera up, w: aspect
  camUpAspect: vec4f,
  // xyz: brick/NAADF Cascade-0 origin in anchor-relative cells, w: brickCellsC0 (4.0)
  gridOriginCells: vec4f,
  // xyz: brick/NAADF Cascade-1 origin in anchor-relative cells, w: brickCellsC1 (16.0 on ultra, 0.0 = off)
  gridOriginC1: vec4f,
  // xyz: world anchor in integer cells (exact multiple of 64, Rendering Rule 3), w: tableMask (cap - 1)
  anchorMask: vec4i,
  // xyz: sunDir, w: rSplit (cells separating near exact trace from far cascade)
  sunSplit: vec4f,
  // xyz: sunIrradiance (linear HDR), w: bounceFeedback (<= 0.85)
  sunIrrBounce: vec4f,
  // xyz: skyZenith, w: maxRadiance
  skyZenithMax: vec4f,
  // xyz: skyHorizon, w: temporalMinAlpha (dt-normalized)
  skyHorAlpha: vec4f,
  // xy: half-res G-Buffer jitter matching gbuffer.ts, zw: pad
  jitterInfo: vec4f,
  // x: frameIdx, y: maxSamples (1..31), z: maxStaleFrames (1..63), w: flags (bit0=useNaadf, bit1=normalUnorm, bit2=enableSrc, bit3=resetAll)
  configU: vec4u,
  // x: editBoxCount (0..4), y: spp (1..2), z: maxSteps, w: baseCellCells (e.g. 4)
  traceU: vec4u,
  // Up to 4 active destruction/world-edit spheres in anchor-relative cells: xyz = center, w = radius.
  editBoxes: array<vec4f, 4>,
}

fn sharcCleanRgb(c: vec3f, maxRad: f32) -> vec3f {
  let nonNeg = select(vec3f(0.0), c, c >= vec3f(0.0));
  return select(vec3f(maxRad), nonNeg, nonNeg <= vec3f(maxRad));
}

fn sharcDominantFace(n: vec3f) -> u32 {
  let a = abs(n);
  if (a.x >= a.y && a.x >= a.z) { return select(1u, 0u, n.x >= 0.0); }
  if (a.y >= a.z) { return select(3u, 2u, n.y >= 0.0); }
  return select(5u, 4u, n.z >= 0.0);
}

fn sharcLevelForDist(distCells: f32) -> u32 {
  if (distCells < 80.0) { return 0u; }
  if (distCells < 200.0) { return 1u; }
  if (distCells < 480.0) { return 2u; }
  return 3u;
}

struct SharcKey {
  slot0: u32,
  sig: u32,
  posPacked: u32,
}

fn sharcMakeKey(
  posRel: vec3f,
  n: vec3f,
  eyeRel: vec3f,
  anchorCells: vec3i,
  baseCell: u32,
  tableMask: u32,
) -> SharcKey {
  let dist = length(posRel - eyeRel);
  let lvl = sharcLevelForDist(dist);
  let cellShift = lvl;
  let cellSize = f32(baseCell << cellShift);
  let invCell = 1.0 / cellSize;

  // World-locked integer cell coordinate: anchorCells is a multiple of 64, baseCell << lvl <= 32,
  // so anchorCells / (baseCell << lvl) is exact with zero remainder at SF 516k/664k!
  let cellDiv = i32(baseCell << cellShift);
  let anchorShift = vec3i(
    anchorCells.x / cellDiv,
    anchorCells.y / cellDiv,
    anchorCells.z / cellDiv,
  );
  let worldCell = vec3i(floor(posRel * invCell)) + anchorShift;
  let face = sharcDominantFace(n);

  let ux = bitcast<u32>(worldCell.x);
  let uy = bitcast<u32>(worldCell.y);
  let uz = bitcast<u32>(worldCell.z);
  var hA = (ux * 73856093u) ^ (uy * 19349663u) ^ (uz * 83492791u) ^ (face * 2654435761u) ^ (lvl * 374761393u);
  hA = (hA ^ (hA >> 16u)) * 0x45d9f3bu;
  hA = hA ^ (hA >> 16u);

  var hB = (ux * 2246822519u) ^ (uy * 3266489917u) ^ (uz * 668265263u) ^ (face * 1597334677u) ^ (lvl * 2869860233u);
  hB = (hB ^ (hB >> 15u)) * 0x2c1b3c6du;
  hB = (hB ^ (hB >> 12u)) * 0x297a2d39u;
  // Odd non-zero signature (bit 0 forced 1 -> never 0u empty and never 2u tombstone).
  let sig = (hB ^ (hB >> 15u)) | 1u;

  // Pack anchor-independent wrapped world integer cell coords (invariant to camera/window shifts!).
  let wx = ux & 1023u;
  let wy = uy & 1023u;
  let wz = uz & 1023u;
  let posPacked = wx | (wy << 10u) | (wz << 20u) | ((lvl & 3u) << 30u);

  return SharcKey(hA & tableMask, sig, posPacked);
}

fn sharcWrapDelta10(aMod: i32, bMod: i32) -> i32 {
  return ((aMod - bMod + 1536) & 1023) - 512;
}

// Single shared edit-box predicate used identically by BOTH sharcLookup (Pass 1) and cs_sharc_resolve (Pass 2),
// guaranteeing updates can never consume stale radiance from a cell that resolve evicts in the same frame (#1768).
fn sharcCellInEdit(posPacked: u32, sp: SharcParams) -> bool {
  let editCount = min(sp.traceU.x, 4u);
  if (editCount == 0u) { return false; }
  let wxMod = i32(posPacked & 1023u);
  let wyMod = i32((posPacked >> 10u) & 1023u);
  let wzMod = i32((posPacked >> 20u) & 1023u);
  let lvl = (posPacked >> 30u) & 3u;
  let baseCell = max(sp.traceU.w, 1u);
  let cellDiv = i32(baseCell << lvl);
  let cellSize = f32(cellDiv);
  let invCell = 1.0 / cellSize;
  let anchorShift = vec3i(
    sp.anchorMask.x / cellDiv,
    sp.anchorMask.y / cellDiv,
    sp.anchorMask.z / cellDiv,
  );
  for (var ei = 0u; ei < editCount; ei++) {
    let eb = sp.editBoxes[ei];
    let ebCellF = eb.xyz * invCell;
    let ebCellI = vec3i(floor(ebCellF)) + anchorShift;
    let ebFrac = fract(ebCellF);
    let dCells = vec3f(
      f32(sharcWrapDelta10(wxMod, ebCellI.x & 1023)) + 0.5 - ebFrac.x,
      f32(sharcWrapDelta10(wyMod, ebCellI.y & 1023)) + 0.5 - ebFrac.y,
      f32(sharcWrapDelta10(wzMod, ebCellI.z & 1023)) + 0.5 - ebFrac.z,
    ) * cellSize;
    let r = eb.w + cellSize * 1.5;
    if (dot(dCells, dCells) <= r * r) { return true; }
  }
  return false;
}

fn sharcEvalSky(rd: vec3f, sunDir: vec3f, zenith: vec3f, horizon: vec3f) -> vec3f {
  let up = clamp(rd.y, 0.0, 1.0);
  var sky = mix(horizon, zenith, pow(up, 0.55));
  if (rd.y < 0.0) {
    sky = mix(horizon * 0.35, horizon * 0.12, clamp(-rd.y * 2.0, 0.0, 1.0));
  }
  let sunCos = max(dot(rd, sunDir), 0.0);
  sky += zenith * pow(sunCos, 16.0) * 0.25;
  return max(sky, vec3f(0.0));
}

fn sharcPackSamplesAge(samples: u32, age: u32) -> f32 {
  return f32((min(samples, 31u)) | ((min(age, 63u)) << 5u));
}

fn sharcUnpackSamples(packed: f32) -> u32 {
  return u32(max(round(packed), 0.0)) & 31u;
}

fn sharcUnpackAge(packed: f32) -> u32 {
  return (u32(max(round(packed), 0.0)) >> 5u) & 63u;
}
`

/**
 * Pass 1 (`cs_sharc_update` / `cs_sharc_update_sorted`) + Pass 3 (`cs_sharc_query`):
 * Traces near/far split rays across Cascade 0 (+ Cascade 1 on ultra) with 6-axis NAADF acceleration,
 * evaluates direct sunlit + emissive + recursive SHaRC multi-bounce radiance, updates the 32-bit
 * spatial hash radiance cache, and outputs screen-space multi-bounce irradiance + sky openness.
 */
export const SHARC_TRACE_WGSL = /* wgsl */ `
${NAADF_COMMON_WGSL}
${SECONDARY_RAY_COMMON_WGSL}
${SHARC_COMMON_WGSL}

@group(0) @binding(0) var<uniform> sp: SharcParams;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var normalTex: texture_2d<f32>;
@group(0) @binding(3) var albedoTex: texture_2d<f32>;
@group(0) @binding(4) var<storage, read> brickOcc: array<vec2u>;
@group(0) @binding(5) var<storage, read> brickColor: array<u32>; // packed RGB565 + 3-bit HDR emissive (4/7 scale)
@group(0) @binding(6) var<storage, read> naadfIn: array<u32>;
@group(0) @binding(7) var<storage, read_write> sharcTable: array<SharcEntry>;

// Output GI texture + optional wavefront-sorted secondary rays on @group(1) (keeps <= 6 storage buffers total).
@group(1) @binding(0) var giOutTex: texture_storage_2d<rgba16float, write>;
@group(1) @binding(1) var<storage, read> sortedRaysIn: array<SecondaryRay>;
@group(1) @binding(2) var<storage, read> sortedArgsIn: RayDispatchArgsRO;

fn unpackBrickAlbedo(word: u32) -> vec3f {
  let srgb = vec3f(
    f32((word >> 11u) & 31u) * (1.0 / 31.0),
    f32((word >> 5u) & 63u) * (1.0 / 63.0),
    f32(word & 31u) * (1.0 / 31.0),
  );
  return pow(srgb, vec3f(2.2));
}

// Matches pagedEmissive() in paged-bricks-wgsl.ts:53-55 (3-bit HDR emissive in [0, 4.0]).
fn unpackBrickEmissive(word: u32) -> f32 {
  return f32((word >> 16u) & 7u) * (4.0 / 7.0);
}

fn sharcPixelUv(px: vec2u) -> vec2f {
  if (sp.jitterInfo.z > 0.0 && sp.jitterInfo.w > 0.0) {
    let fpx = min(vec2f(px) * 2.0, vec2f(sp.jitterInfo.z - 1.0, sp.jitterInfo.w - 1.0));
    return (fpx + vec2f(0.5) + sp.jitterInfo.xy) / sp.jitterInfo.zw;
  }
  return (vec2f(px) + vec2f(0.5) + sp.jitterInfo.xy) * sp.renderInfo.zw;
}

fn sharcLookup(posRel: vec3f, n: vec3f, rejectEdited: bool) -> vec4f {
  let mask = u32(sp.anchorMask.w);
  let key = sharcMakeKey(posRel, n, sp.camEyeNear.xyz, sp.anchorMask.xyz, max(sp.traceU.w, 1u), mask);
  if (rejectEdited && sharcCellInEdit(key.posPacked, sp)) { return vec4f(0.0); }
  for (var p = 0u; p < SHARC_PROBE_STEPS; p++) {
    let idx = (key.slot0 + p) & mask;
    let t = atomicLoad(&sharcTable[idx].tag);
    if (t == 0u) { return vec4f(0.0); }
    // Continue probing past SHARC_TOMBSTONE (2u) so evicted entries never hide later probe slots!
    if (t == key.sig) {
      let rg = unpack2x16float(sharcTable[idx].resolvedRG);
      let ba = unpack2x16float(sharcTable[idx].resolvedBA);
      let samples = sharcUnpackSamples(ba.y);
      if (samples == 0u) { return vec4f(0.0); }
      return vec4f(max(vec3f(rg.x, rg.y, ba.x), vec3f(0.0)), f32(samples));
    }
  }
  return vec4f(0.0);
}

fn sharcAccumulate(posRel: vec3f, n: vec3f, rad: vec3f) {
  let mask = u32(sp.anchorMask.w);
  let key = sharcMakeKey(posRel, n, sp.camEyeNear.xyz, sp.anchorMask.xyz, max(sp.traceU.w, 1u), mask);
  let clean = sharcCleanRgb(rad, sp.skyZenithMax.w);
  let qR = u32(clamp(round(clean.r * SHARC_FIXED_SCALE), 0.0, 65536.0));
  let qG = u32(clamp(round(clean.g * SHARC_FIXED_SCALE), 0.0, 65536.0));
  let qB = u32(clamp(round(clean.b * SHARC_FIXED_SCALE), 0.0, 65536.0));

  // Probe all 4 slots for an existing matching key first (prevents duplicate insertion past tombstones).
  var targetIdx: u32 = 0xffffffffu;
  var freeP: u32 = SHARC_PROBE_STEPS;
  var freeExpected: u32 = 0u;
  for (var p = 0u; p < SHARC_PROBE_STEPS; p++) {
    let idx = (key.slot0 + p) & mask;
    let t = atomicLoad(&sharcTable[idx].tag);
    if (t == key.sig) {
      targetIdx = idx;
      break;
    }
    if ((t == 0u || t == SHARC_TOMBSTONE) && freeP == SHARC_PROBE_STEPS) {
      freeP = p;
      freeExpected = t;
    }
    if (t == 0u) { break; }
  }

  // Claim starting from freeP without ever jumping past an unclaimed 0u empty slot on spurious weak-CAS failure.
  // Note: resolvedRG / resolvedBA are already 0u for both 0u (initial/reset) and SHARC_TOMBSTONE (zeroed by
  // cs_sharc_resolve), so no non-atomic resolved write is needed here (zero race with concurrent sharcLookup!).
  if (targetIdx == 0xffffffffu && freeP < SHARC_PROBE_STEPS) {
    for (var p = freeP; p < SHARC_PROBE_STEPS; p++) {
      let idx = (key.slot0 + p) & mask;
      var expected = select(atomicLoad(&sharcTable[idx].tag), freeExpected, p == freeP);
      if (expected == key.sig) {
        targetIdx = idx;
        break;
      }
      var claimedOther = false;
      for (var attempt = 0u; attempt < 4u; attempt++) {
        if (expected != 0u && expected != SHARC_TOMBSTONE) {
          claimedOther = true;
          break;
        }
        let res = atomicCompareExchangeWeak(&sharcTable[idx].tag, expected, key.sig);
        if (res.exchanged || res.old_value == key.sig) {
          if (res.exchanged) {
            sharcTable[idx].posPacked = key.posPacked;
          }
          targetIdx = idx;
          break;
        }
        expected = res.old_value;
      }
      if (targetIdx != 0xffffffffu) { break; }
      // Never advance past an empty slot unless another key actually occupied it.
      if (!claimedOther && expected == 0u) { break; }
    }
  }

  if (targetIdx == 0xffffffffu) { return; }
  // Overflow-safe accumulation: reserve a slot < 256 before adding RGB (256 * 65536 << 2^32).
  let prevCnt = atomicAdd(&sharcTable[targetIdx].accCount, 1u);
  if (prevCnt >= SHARC_MAX_ACCUM_SAMPLES) { return; }
  atomicAdd(&sharcTable[targetIdx].accR, qR);
  atomicAdd(&sharcTable[targetIdx].accG, qG);
  atomicAdd(&sharcTable[targetIdx].accB, qB);
}

struct SharcHit {
  hit: bool,
  covered: bool,
  tCells: f32,
  normal: vec3f,
  posRel: vec3f,
  brickIdx: u32,
}

fn sharcTraceSingleBrick(
  roLocal: vec3f,
  rd: vec3f,
  invRd: vec3f,
  b: vec3i,
  tEnterBrick: f32,
  maxTBrick: f32,
  occ: vec2u,
  initAxis: u32,
) -> BrickRayHit {
  let bMin = vec3f(b);
  let pIn = clamp((roLocal + rd * tEnterBrick - bMin) * 4.0, vec3f(0.0), vec3f(3.9995));
  var cell = vec3i(floor(pIn));
  let stepDir = select(vec3i(-1), vec3i(1), rd >= vec3f(0.0));
  let ahead = select(vec3f(0.0), vec3f(1.0), rd >= vec3f(0.0));
  let axisOn = abs(rd) >= vec3f(1e-6);
  var tSide = select(
    vec3f(1e20),
    (bMin + (vec3f(cell) + ahead) * 0.25 - roLocal) * invRd,
    axisOn,
  );
  let tDelta = select(vec3f(1e20), abs(invRd) * 0.25, axisOn);
  var tCur = tEnterBrick;
  var curAxis = initAxis;

  for (var s = 0u; s < 12u; s++) {
    if (tCur > maxTBrick) { break; }
    if (hasBrickVoxel(occ, u32(cell.x), u32(cell.y), u32(cell.z))) {
      return BrickRayHit(true, tCur, axisNormal(curAxis, rd), s + 1u, b * 4 + cell);
    }
    if (tSide.x <= tSide.y && tSide.x <= tSide.z) {
      tCur = tSide.x;
      tSide.x += tDelta.x;
      cell.x += stepDir.x;
      curAxis = 0u;
    } else if (tSide.y <= tSide.z) {
      tCur = tSide.y;
      tSide.y += tDelta.y;
      cell.y += stepDir.y;
      curAxis = 1u;
    } else {
      tCur = tSide.z;
      tSide.z += tDelta.z;
      cell.z += stepDir.z;
      curAxis = 2u;
    }
    if (any(cell < vec3i(0)) || any(cell >= vec3i(4))) { break; }
  }
  return BrickRayHit(false, tCur, vec3f(0.0), 0u, vec3i(0));
}

fn sharcTraceCascade(
  originCells: vec3f,
  rd: vec3f,
  tStartCells: f32,
  maxDistCells: f32,
  maxSteps: u32,
  useNaadf: bool,
  gridOrigin: vec3f,
  brickCells: f32,
  cascadeIdx: u32,
) -> SharcHit {
  let invBrick = 1.0 / max(brickCells, 1.0);
  let roLocal = (originCells - gridOrigin) * invBrick;
  let invRd = raySafeInvDir(rd);
  let tStartBrick = tStartCells * invBrick;
  let maxTBrick = maxDistCells * invBrick;

  let gridMax = vec3f(NAADF_DIM);
  let axisOn = abs(rd) >= vec3f(1e-6);
  let t0v = select(vec3f(-1e20), (vec3f(0.0) - roLocal) * invRd, axisOn);
  let t1v = select(vec3f(1e20), (gridMax - roLocal) * invRd, axisOn);
  let tNearV = min(t0v, t1v);
  let tFarV = max(t0v, t1v);
  let tEnter = max(tStartBrick, max(tNearV.x, max(tNearV.y, tNearV.z)));
  let tLeave = min(maxTBrick, min(tFarV.x, min(tFarV.y, tFarV.z)));
  if (tEnter >= tLeave) {
    return SharcHit(false, false, -1.0, vec3f(0.0), originCells, 0u);
  }
  if (
    (!axisOn.x && (roLocal.x < 0.0 || roLocal.x >= gridMax.x))
    || (!axisOn.y && (roLocal.y < 0.0 || roLocal.y >= gridMax.y))
    || (!axisOn.z && (roLocal.z < 0.0 || roLocal.z >= gridMax.z))
  ) {
    return SharcHit(false, false, -1.0, vec3f(0.0), originCells, 0u);
  }

  var t = tEnter;
  var p = roLocal + rd * t;
  var b = clamp(vec3i(floor(p)), vec3i(0), NAADF_DIM_I - vec3i(1));
  var enterAxis = 0u;
  if (tNearV.y >= tNearV.x && tNearV.y >= tNearV.z) { enterAxis = 1u; }
  else if (tNearV.z >= tNearV.x) { enterAxis = 2u; }

  let unitBox = NaadfBox(0u, 0u, 0u, 0u, 0u, 0u, false, true);
  let stepLimit = clamp(maxSteps, 8u, 192u);

  for (var iter = 0u; iter < 192u; iter++) {
    if (iter >= stepLimit || t >= tLeave) { break; }
    if (any(b < vec3i(0)) || any(b >= NAADF_DIM_I)) { break; }

    let idx = naadfIndex(vec3u(b), cascadeIdx);
    var jumpBox = unitBox;
    var isOcc = false;

    if (useNaadf) {
      let nb = naadfUnpack(naadfIn[idx]);
      if (nb.valid) {
        isOcc = nb.occupied;
        jumpBox = nb;
      } else {
        let occ = brickOcc[idx];
        isOcc = (occ.x | occ.y) != 0u;
      }
    } else {
      let occ = brickOcc[idx];
      isOcc = (occ.x | occ.y) != 0u;
    }

    if (isOcc) {
      let occ = brickOcc[idx];
      let sub = sharcTraceSingleBrick(roLocal, rd, invRd, b, t, tLeave, occ, enterAxis);
      if (sub.hit) {
        let hitDist = sub.tCells * brickCells;
        return SharcHit(true, true, hitDist, sub.normal, originCells + rd * hitDist, idx);
      }
      let stepOut = naadfExitEmptyBox(roLocal, rd, invRd, b, unitBox, t);
      t = stepOut.tExit;
      enterAxis = stepOut.exitAxis;
      b = stepOut.nextBrick;
    } else {
      let stepOut = naadfExitEmptyBox(roLocal, rd, invRd, b, jumpBox, t);
      t = stepOut.tExit;
      enterAxis = stepOut.exitAxis;
      b = stepOut.nextBrick;
    }
  }
  return SharcHit(false, true, tLeave * brickCells, vec3f(0.0), originCells + rd * (tLeave * brickCells), 0u);
}

// Multi-cascade trace: handles rays starting inside C0 (C0 -> C1) AND rays starting in C1 pointing into C0
// (C1 [0, tEnterC0] -> C0 [tEnterC0, tLeaveC0] -> C1 [tLeaveC0, maxDist]) so pre-C0 occluders are never skipped!
fn sharcTraceRay(originCells: vec3f, rd: vec3f, maxDistCells: f32, maxSteps: u32, useNaadf: bool) -> SharcHit {
  let hasC1 = sp.gridOriginC1.w > 0.5;
  let invRd = select(vec3f(1e20), 1.0 / rd, abs(rd) >= vec3f(1e-6));
  let c0Min = sp.gridOriginCells.xyz;
  let c0Max = c0Min + vec3f(NAADF_DIM) * sp.gridOriginCells.w;
  let t0 = (c0Min - originCells) * invRd;
  let t1 = (c0Max - originCells) * invRd;
  let tMinV = min(t0, t1);
  let tMaxV = max(t0, t1);
  let tEnterC0 = max(max(tMinV.x, max(tMinV.y, tMinV.z)), 0.0);
  let tLeaveC0 = min(min(tMaxV.x, min(tMaxV.y, tMaxV.z)), maxDistCells);
  let hitsC0Box = tLeaveC0 > tEnterC0 + 1e-4;

  // Segment 1 (pre-C0): if the ray originates outside C0 and C1 is active, trace C1 up to C0's entry first!
  var preC1Covered = false;
  if (hasC1 && (!hitsC0Box || tEnterC0 > 1e-3)) {
    let preEnd = select(maxDistCells, min(tEnterC0, maxDistCells), hitsC0Box);
    if (preEnd > 1e-4) {
      let c1Pre = sharcTraceCascade(originCells, rd, 0.0, preEnd, maxSteps, useNaadf, sp.gridOriginC1.xyz, sp.gridOriginC1.w, 1u);
      if (c1Pre.hit) { return c1Pre; }
      preC1Covered = c1Pre.covered;
    }
    if (!hitsC0Box) {
      return SharcHit(false, preC1Covered, -1.0, vec3f(0.0), originCells, 0u);
    }
  }

  // Segment 2: Cascade 0 [tEnterC0, tLeaveC0].
  let c0 = sharcTraceCascade(originCells, rd, tEnterC0, tLeaveC0, maxSteps, useNaadf, sp.gridOriginCells.xyz, sp.gridOriginCells.w, 0u);
  if (c0.hit) { return c0; }

  // Segment 3 (post-C0): Cascade 1 [tLeaveC0, maxDistCells].
  if (hasC1 && tLeaveC0 < maxDistCells - 1e-3) {
    let c1Post = sharcTraceCascade(originCells, rd, tLeaveC0, maxDistCells, maxSteps, useNaadf, sp.gridOriginC1.xyz, sp.gridOriginC1.w, 1u);
    if (c1Post.hit) { return c1Post; }
    return SharcHit(false, preC1Covered || c0.covered || c1Post.covered, -1.0, vec3f(0.0), originCells, 0u);
  }
  return SharcHit(false, preC1Covered || c0.covered, -1.0, vec3f(0.0), originCells, 0u);
}

// Evaluates direct sun + emissive + cached multi-bounce SHaRC radiance at a secondary hit point.
fn evalHitRadiance(hit: SharcHit, useNaadf: bool, maxSteps: u32, rejectEditedCache: bool) -> vec3f {
  let cWord = brickColor[hit.brickIdx];
  let alb = clamp(unpackBrickAlbedo(cWord), vec3f(0.0), vec3f(0.90));
  let emi = alb * unpackBrickEmissive(cWord);

  let sunDir = normalize(sp.sunSplit.xyz);
  let ndotl = max(dot(hit.normal, sunDir), 0.0);
  var direct = vec3f(0.0);
  if (ndotl > 1e-4) {
    let sunShadow = sharcTraceRay(hit.posRel + hit.normal * 0.45, sunDir, 256.0, min(maxSteps, 64u), useNaadf);
    if (!sunShadow.hit) {
      direct = alb * sp.sunIrrBounce.xyz * ndotl;
    }
  }

  // Recursive multi-bounce lookup in SHaRC at the secondary hit point (rejecting stale edited cells).
  let cached = sharcLookup(hit.posRel, hit.normal, rejectEditedCache);
  let bounce = alb * cached.rgb * sp.sunIrrBounce.w;
  return sharcCleanRgb(direct + emi + bounce, sp.skyZenithMax.w);
}

// Pass 1a: Direct 2D SHaRC update (used when wavefront sorting is disabled via ?ray_sort=0).
@compute @workgroup_size(8, 8, 1)
fn cs_sharc_update(@builtin(global_invocation_id) gid: vec3u) {
  let renderSize = vec2u(sp.renderInfo.xy);
  if (gid.x >= renderSize.x || gid.y >= renderSize.y) { return; }
  let px = vec2i(gid.xy);
  let rawDepth = textureLoad(depthTex, px, 0);
  let n = rayDecodeNormal(textureLoad(normalTex, px, 0).xyz, (sp.configU.w & 2u) != 0u);
  if (rawDepth <= 1e-7 || dot(n, n) < 0.25) { return; }

  let uv = sharcPixelUv(gid.xy);
  let sx = (uv.x * 2.0 - 1.0) * sp.camRightTan.w * sp.camUpAspect.w;
  let sy = (1.0 - uv.y * 2.0) * sp.camRightTan.w;
  let viewStep = sp.camFwdFar.xyz + sp.camRightTan.xyz * sx + sp.camUpAspect.xyz * sy;
  let linZ = rayLinearDepth(rawDepth, sp.camEyeNear.w, sp.camFwdFar.w);
  let worldPos = sp.camEyeNear.xyz + viewStep * linZ;

  let useNaadf = (sp.configU.w & 1u) != 0u;
  let maxSteps = sp.traceU.z;
  let frameIdx = sp.configU.x;
  let sunDir = normalize(sp.sunSplit.xyz);
  let basis = rayMakeBasis(n);

  let pxF = vec2f(gid.xy);
  let blue1 = rayIgn(pxF + vec2f(f32(frameIdx & 63u) * 5.588238, f32((frameIdx >> 6u) & 63u) * 3.719283));
  let blue2 = rayIgn(pxF.yx + vec2f(17.13, 31.47));
  let u1 = fract(blue1 + fract(f32(frameIdx) * 0.7548776662));
  let u2 = fract(blue2 + fract(f32(frameIdx) * 0.5698402910));

  let phi = 2.0 * RAY_PI * u1;
  let rad = sqrt(clamp(u2, 0.0, 0.9995));
  let rd = normalize(basis * vec3f(rad * cos(phi), rad * sin(phi), sqrt(max(0.0, 1.0 - u2))));
  let origin = worldPos + n * 0.45;

  let maxTraceDist = select(220.0, 480.0, sp.gridOriginC1.w > 0.5);
  let hit = sharcTraceRay(origin, rd, maxTraceDist, maxSteps, useNaadf);
  var incoming = vec3f(0.0);
  if (hit.hit) {
    incoming = evalHitRadiance(hit, useNaadf, maxSteps, true);
  } else if (hit.covered) {
    incoming = sharcEvalSky(rd, sunDir, sp.skyZenithMax.xyz, sp.skyHorAlpha.xyz);
  } else {
    // Surface outside active brick cascade coverage: conservative attenuated sky fill instead of unoccluded sky leak.
    incoming = sharcEvalSky(rd, sunDir, sp.skyZenithMax.xyz, sp.skyHorAlpha.xyz) * 0.35;
  }

  sharcAccumulate(worldPos, n, incoming);
}

// Pass 1b: Wavefront-sorted indirect SHaRC update consuming compacted 256-bin sorted rays (#1768).
@compute @workgroup_size(64, 1, 1)
fn cs_sharc_update_sorted(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.y * (RAY_WG_X * 64u) + gid.x;
  if (idx >= sortedArgsIn.activeCount) { return; }
  let r = sortedRaysIn[idx];
  let rayMeta = bitcast<u32>(r.dirMeta.w);
  let px = rayUnpackPx(rayMeta);
  let n = rayDecodeNormal(textureLoad(normalTex, px, 0).xyz, (sp.configU.w & 2u) != 0u);
  if (dot(n, n) < 0.25) { return; }

  let useNaadf = (sp.configU.w & 1u) != 0u;
  let maxSteps = sp.traceU.z;
  let sunDir = normalize(sp.sunSplit.xyz);
  let maxTraceDist = select(r.originTMax.w, max(r.originTMax.w, 480.0), sp.gridOriginC1.w > 0.5);
  let hit = sharcTraceRay(r.originTMax.xyz, r.dirMeta.xyz, maxTraceDist, maxSteps, useNaadf);
  var incoming = vec3f(0.0);
  if (hit.hit) {
    incoming = evalHitRadiance(hit, useNaadf, maxSteps, true);
  } else if (hit.covered) {
    incoming = sharcEvalSky(r.dirMeta.xyz, sunDir, sp.skyZenithMax.xyz, sp.skyHorAlpha.xyz);
  } else {
    incoming = sharcEvalSky(r.dirMeta.xyz, sunDir, sp.skyZenithMax.xyz, sp.skyHorAlpha.xyz) * 0.35;
  }
  // Reconstruct exact G-buffer surface position so SHaRC cell hashing matches cs_sharc_update/cs_sharc_query identically.
  let rawDepth = textureLoad(depthTex, px, 0);
  let uv = sharcPixelUv(vec2u(px));
  let sx = (uv.x * 2.0 - 1.0) * sp.camRightTan.w * sp.camUpAspect.w;
  let sy = (1.0 - uv.y * 2.0) * sp.camRightTan.w;
  let viewStep = sp.camFwdFar.xyz + sp.camRightTan.xyz * sx + sp.camUpAspect.xyz * sy;
  let linZ = rayLinearDepth(rawDepth, sp.camEyeNear.w, sp.camFwdFar.w);
  let surfPos = select(r.originTMax.xyz - n * 0.45, sp.camEyeNear.xyz + viewStep * linZ, rawDepth > 1e-7);
  sharcAccumulate(surfPos, n, incoming);
}

// Pass 3: Split Radiance Cascades + SHaRC Screen-Space Query.
@compute @workgroup_size(8, 8, 1)
fn cs_sharc_query(@builtin(global_invocation_id) gid: vec3u) {
  let renderSize = vec2u(sp.renderInfo.xy);
  if (gid.x >= renderSize.x || gid.y >= renderSize.y) { return; }
  let px = vec2i(gid.xy);
  let rawDepth = textureLoad(depthTex, px, 0);
  let n = rayDecodeNormal(textureLoad(normalTex, px, 0).xyz, (sp.configU.w & 2u) != 0u);
  if (rawDepth <= 1e-7 || dot(n, n) < 0.25) {
    textureStore(giOutTex, px, vec4f(0.0, 0.0, 0.0, 1.0));
    return;
  }

  let uv = sharcPixelUv(gid.xy);
  let sx = (uv.x * 2.0 - 1.0) * sp.camRightTan.w * sp.camUpAspect.w;
  let sy = (1.0 - uv.y * 2.0) * sp.camRightTan.w;
  let viewStep = sp.camFwdFar.xyz + sp.camRightTan.xyz * sx + sp.camUpAspect.xyz * sy;
  let linZ = rayLinearDepth(rawDepth, sp.camEyeNear.w, sp.camFwdFar.w);
  let worldPos = sp.camEyeNear.xyz + viewStep * linZ;

  let useNaadf = (sp.configU.w & 1u) != 0u;
  let enableSrc = (sp.configU.w & 4u) != 0u;
  let maxSteps = sp.traceU.z;
  let spp = clamp(sp.traceU.y, 1u, 2u);
  let rSplit = max(sp.sunSplit.w, 8.0);
  let maxTraceDist = select(220.0, 480.0, sp.gridOriginC1.w > 0.5);
  let frameIdx = sp.configU.x;
  let sunDir = normalize(sp.sunSplit.xyz);
  let basis = rayMakeBasis(n);

  let pxF = vec2f(gid.xy);
  let blue1 = rayIgn(pxF + vec2f(f32((frameIdx + 7u) & 63u) * 5.588238, f32(((frameIdx + 7u) >> 6u) & 63u) * 3.719283));
  let blue2 = rayIgn(pxF.yx + vec2f(31.17, 11.83));

  var sumRad = vec3f(0.0);
  var sumOpen = 0.0;
  let origin = worldPos + n * 0.45;

  for (var s = 0u; s < 2u; s++) {
    if (s >= spp) { break; }
    let sOff = f32(s) * 0.5;
    let u1 = fract(blue1 + fract(f32(frameIdx) * 0.7548776662) + sOff);
    let u2 = fract(blue2 + fract(f32(frameIdx) * 0.5698402910) + sOff * 0.75487766);
    let phi = 2.0 * RAY_PI * u1;
    let rad = sqrt(clamp(u2, 0.0, 0.9995));
    let rd = normalize(basis * vec3f(rad * cos(phi), rad * sin(phi), sqrt(max(0.0, 1.0 - u2))));

    if (enableSrc) {
      let nearHit = sharcTraceRay(origin, rd, rSplit, min(maxSteps, 64u), useNaadf);
      if (nearHit.hit) {
        sumRad += evalHitRadiance(nearHit, useNaadf, maxSteps, false);
        sumOpen += clamp(nearHit.tCells / maxTraceDist, 0.0, 0.95);
      } else {
        let farHit = sharcTraceRay(origin + rd * rSplit, rd, maxTraceDist - rSplit, maxSteps, useNaadf);
        if (farHit.hit) {
          sumRad += evalHitRadiance(farHit, useNaadf, maxSteps, false);
          sumOpen += clamp((rSplit + farHit.tCells) / maxTraceDist, 0.0, 0.98);
        } else if (nearHit.covered || farHit.covered) {
          sumRad += sharcEvalSky(rd, sunDir, sp.skyZenithMax.xyz, sp.skyHorAlpha.xyz);
          sumOpen += 1.0;
        } else {
          // Outside active cascade coverage: conservative ambient fill (never false unoccluded sky through far buildings).
          sumRad += sharcEvalSky(rd, sunDir, sp.skyZenithMax.xyz, sp.skyHorAlpha.xyz) * 0.35;
          sumOpen += 0.35;
        }
      }
    } else {
      let hit = sharcTraceRay(origin, rd, maxTraceDist, maxSteps, useNaadf);
      if (hit.hit) {
        sumRad += evalHitRadiance(hit, useNaadf, maxSteps, false);
        sumOpen += clamp(hit.tCells / maxTraceDist, 0.0, 0.98);
      } else if (hit.covered) {
        sumRad += sharcEvalSky(rd, sunDir, sp.skyZenithMax.xyz, sp.skyHorAlpha.xyz);
        sumOpen += 1.0;
      } else {
        sumRad += sharcEvalSky(rd, sunDir, sp.skyZenithMax.xyz, sp.skyHorAlpha.xyz) * 0.35;
        sumOpen += 0.35;
      }
    }
  }

  let invSpp = 1.0 / f32(spp);
  let rayIrr = sumRad * invSpp;
  let open = sumOpen * invSpp;

  let localCache = sharcLookup(worldPos, n, false);
  let cacheConf = clamp((localCache.a - 1.0) / 8.0, 0.0, 0.65);
  let finalIrr = mix(rayIrr, localCache.rgb, cacheConf);
  textureStore(giOutTex, px, vec4f(sharcCleanRgb(finalIrr, sp.skyZenithMax.w), clamp(open, 0.0, 1.0)));
}
`

/**
 * Pass 2 (`cs_sharc_resolve`):
 * Resolves per-frame 32-bit atomic radiance accumulators into temporally filtered HDR cache entries,
 * evicts stale entries with SHARC_TOMBSTONE (preserving linear-probing chains), and immediately drops
 * stale history for entries overlapping world-locked edit boxes (invariant to camera/window shifts!).
 */
export const SHARC_RESOLVE_WGSL = /* wgsl */ `
${SHARC_COMMON_WGSL}

@group(0) @binding(0) var<uniform> sp: SharcParams;
@group(0) @binding(1) var<storage, read_write> sharcTable: array<SharcEntry>;

@compute @workgroup_size(64, 1, 1)
fn cs_sharc_resolve(@builtin(global_invocation_id) gid: vec3u) {
  let cap = u32(sp.anchorMask.w) + 1u;
  let idx = gid.x;
  if (idx >= cap) { return; }

  let resetAll = (sp.configU.w & 8u) != 0u;
  if (resetAll) {
    atomicStore(&sharcTable[idx].tag, 0u);
    sharcTable[idx].posPacked = 0u;
    atomicStore(&sharcTable[idx].accR, 0u);
    atomicStore(&sharcTable[idx].accG, 0u);
    atomicStore(&sharcTable[idx].accB, 0u);
    atomicStore(&sharcTable[idx].accCount, 0u);
    sharcTable[idx].resolvedRG = 0u;
    sharcTable[idx].resolvedBA = 0u;
    return;
  }

  let curTag = atomicLoad(&sharcTable[idx].tag);
  if (curTag == 0u || curTag == SHARC_TOMBSTONE) { return; }

  // World-locked wrapped edit-box check using the exact shared sharcCellInEdit() predicate as sharcLookup().
  let inEditBox = sharcCellInEdit(sharcTable[idx].posPacked, sp);

  let rawN = atomicExchange(&sharcTable[idx].accCount, 0u);
  let n = min(rawN, SHARC_MAX_ACCUM_SAMPLES);
  let sumR = atomicExchange(&sharcTable[idx].accR, 0u);
  let sumG = atomicExchange(&sharcTable[idx].accG, 0u);
  let sumB = atomicExchange(&sharcTable[idx].accB, 0u);

  if (inEditBox && n == 0u) {
    // Write SHARC_TOMBSTONE (never 0u) so subsequent probe entries remain reachable!
    atomicStore(&sharcTable[idx].tag, SHARC_TOMBSTONE);
    sharcTable[idx].posPacked = 0u;
    sharcTable[idx].resolvedRG = 0u;
    sharcTable[idx].resolvedBA = 0u;
    return;
  }

  let prevRG = unpack2x16float(sharcTable[idx].resolvedRG);
  let prevBA = unpack2x16float(sharcTable[idx].resolvedBA);
  let prevRad = select(max(vec3f(prevRG.x, prevRG.y, prevBA.x), vec3f(0.0)), vec3f(0.0), inEditBox);
  let prevSamples = select(sharcUnpackSamples(prevBA.y), 0u, inEditBox);
  let prevAge = select(sharcUnpackAge(prevBA.y), 0u, inEditBox);

  let maxSamples = clamp(sp.configU.y, 1u, 31u);
  let maxStale = clamp(sp.configU.z, 1u, 63u);

  if (n > 0u) {
    let invN = SHARC_INV_FIXED_SCALE / f32(n);
    let curRad = sharcCleanRgb(vec3f(f32(sumR), f32(sumG), f32(sumB)) * invN, sp.skyZenithMax.w);
    let newSamples = min(prevSamples + min(n, 4u), maxSamples);
    let minAlpha = clamp(sp.skyHorAlpha.w, 0.05, 1.0);
    let alpha = select(max(f32(min(n, 4u)) / f32(max(newSamples, 1u)), minAlpha), 1.0, prevSamples == 0u);
    let resolved = sharcCleanRgb(mix(prevRad, curRad, alpha), sp.skyZenithMax.w);
    sharcTable[idx].resolvedRG = pack2x16float(resolved.rg);
    sharcTable[idx].resolvedBA = pack2x16float(vec2f(resolved.b, sharcPackSamplesAge(newSamples, 0u)));
  } else {
    let nextAge = prevAge + 1u;
    if (nextAge > maxStale) {
      atomicStore(&sharcTable[idx].tag, SHARC_TOMBSTONE);
      sharcTable[idx].posPacked = 0u;
      sharcTable[idx].resolvedRG = 0u;
      sharcTable[idx].resolvedBA = 0u;
    } else {
      sharcTable[idx].resolvedBA = pack2x16float(vec2f(prevRad.b, sharcPackSamplesAge(prevSamples, nextAge)));
    }
  }
}
`
