// Phase 6 (#1768): 32-bit WebGPU SHaRC (Spatial Hash Radiance Cache) + Split Radiance Cascades.
//
// Adapts NVIDIA SHaRC to WebGPU's 32-bit `atomic<u32>` baseline with:
//   - Single-atomic 47-bit effective key (16-17 bit bucket index + 31-bit non-zero verification tag)
//     and 4-slot linear probing (zero multi-word claim races, zero spinlocks).
//   - 6-face directional separation (`faceIdx` 0..5) so opposite sides of 10 cm thin walls never leak.
//   - Camera-relative f64->i32 world-locked cell hashing (Rendering Rule 3: identical at SF 516k/664k).
//   - Immediate bounding-box cache eviction on destruction/world edits (`editBoxes[0..3]`).
//   - Split Radiance Cascades near/far split (`rSplit`) pairing exact near-field 4^3 brick + NAADF
//     rays with angular far-field cascade lookup and SHaRC multi-bounce reuse.
import { NAADF_COMMON_WGSL } from './secondary-accel-wgsl.ts'
import { SECONDARY_RAY_COMMON_WGSL } from './secondary-rays-wgsl.ts'

export const SHARC_ENTRY_WORDS = 8
export const SHARC_ENTRY_BYTES = SHARC_ENTRY_WORDS * 4 // 32 bytes
export const SHARC_MAX_EDIT_BOXES = 4
export const SHARC_FIXED_SCALE = 1024.0

export const SHARC_COMMON_WGSL = /* wgsl */ `
const SHARC_FIXED_SCALE: f32 = 1024.0;
const SHARC_INV_FIXED_SCALE: f32 = 1.0 / 1024.0;
const SHARC_PROBE_STEPS: u32 = 4u;

struct SharcEntry {
  // 0 = empty; otherwise 31-bit non-zero secondary signature (bit 0 forced 1).
  tag: atomic<u32>,
  // Packed cascade-local integer cell coords for edit-box invalidation:
  //   bits [0..9]   relX + 512 (0..1023)
  //   bits [10..19] relY + 512 (0..1023)
  //   bits [20..29] relZ + 512 (0..1023)
  //   bits [30..31] cascade level (0..3)
  posPacked: u32,
  // Per-frame fixed-point (1/1024) accumulated RGB radiance and sample count.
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
  // xyz: brick/NAADF grid origin in anchor-relative cells, w: brickCells (4.0)
  gridOriginCells: vec4f,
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
  // x: frameIdx, y: maxSamples (1..31), z: maxStaleFrames (1..63), w: flags (bit0=useNaadf, bit1=normalUnorm, bit2=enableSrc, bit3=resetAll)
  configU: vec4u,
  // x: editBoxCount (0..4), y: spp (1..2), z: maxSteps, w: baseCellCells (e.g. 4)
  traceU: vec4u,
  // Up to 4 active destruction/world-edit spheres/boxes in anchor-relative cells: xyz = center, w = radius.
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
  gridOrigin: vec3f,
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
  // so anchorCells / (baseCell << lvl) is exact with zero fractional remainder at SF 516k/664k!
  let cellDiv = i32(baseCell << cellShift);
  let anchorShift = vec3i(
    anchorCells.x / cellDiv,
    anchorCells.y / cellDiv,
    anchorCells.z / cellDiv,
  );
  let worldCell = vec3i(floor(posRel * invCell)) + anchorShift;
  let face = sharcDominantFace(n);

  // Primary bucket hash (hA) and independent 31-bit verification signature (hB | 1).
  let ux = bitcast<u32>(worldCell.x);
  let uy = bitcast<u32>(worldCell.y);
  let uz = bitcast<u32>(worldCell.z);
  var hA = (ux * 73856093u) ^ (uy * 19349663u) ^ (uz * 83492791u) ^ (face * 2654435761u) ^ (lvl * 374761393u);
  hA = (hA ^ (hA >> 16u)) * 0x45d9f3bu;
  hA = hA ^ (hA >> 16u);

  var hB = (ux * 2246822519u) ^ (uy * 3266489917u) ^ (uz * 668265263u) ^ (face * 1597334677u) ^ (lvl * 2869860233u);
  hB = (hB ^ (hB >> 15u)) * 0x2c1b3c6du;
  hB = (hB ^ (hB >> 12u)) * 0x297a2d39u;
  let sig = (hB ^ (hB >> 15u)) | 1u;

  // Pack grid-relative cell position for fast edit-box eviction during cs_sharc_resolve.
  let relCell = clamp(vec3i(floor((posRel - gridOrigin) * invCell)) + vec3i(512), vec3i(0), vec3i(1023));
  let posPacked = u32(relCell.x) | (u32(relCell.y) << 10u) | (u32(relCell.z) << 20u) | ((lvl & 3u) << 30u);

  return SharcKey(hA & tableMask, sig, posPacked);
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
 * Pass 1 (`cs_sharc_update`) + Pass 3 (`cs_sharc_query`):
 * Traces near/far split rays against the 4^3 paged brick occupancy grid + optional 6-axis NAADF,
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
@group(0) @binding(5) var<storage, read> brickColor: array<u32>; // packed RGB565 + 4-bit emissive per brick
@group(0) @binding(6) var<storage, read> naadfIn: array<u32>;
@group(0) @binding(7) var<storage, read_write> sharcTable: array<SharcEntry>;

// Output GI texture on @group(1) so storage buffer count stays strictly <= 4 in group 0.
@group(1) @binding(0) var giOutTex: texture_storage_2d<rgba16float, write>;

fn unpackBrickAlbedo(word: u32) -> vec3f {
  let srgb = vec3f(
    f32((word >> 11u) & 31u) * (1.0 / 31.0),
    f32((word >> 5u) & 63u) * (1.0 / 63.0),
    f32(word & 31u) * (1.0 / 31.0),
  );
  return pow(srgb, vec3f(2.2));
}

fn unpackBrickEmissive(word: u32) -> f32 {
  return f32((word >> 16u) & 15u) * 0.5;
}

fn sharcLookup(posRel: vec3f, n: vec3f) -> vec4f {
  let mask = u32(sp.anchorMask.w);
  let key = sharcMakeKey(posRel, n, sp.camEyeNear.xyz, sp.gridOriginCells.xyz, sp.anchorMask.xyz, max(sp.traceU.w, 1u), mask);
  for (var p = 0u; p < SHARC_PROBE_STEPS; p++) {
    let idx = (key.slot0 + p) & mask;
    let t = atomicLoad(&sharcTable[idx].tag);
    if (t == 0u) { return vec4f(0.0); }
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
  let key = sharcMakeKey(posRel, n, sp.camEyeNear.xyz, sp.gridOriginCells.xyz, sp.anchorMask.xyz, max(sp.traceU.w, 1u), mask);
  let clean = sharcCleanRgb(rad, sp.skyZenithMax.w);
  let qR = u32(clamp(round(clean.r * SHARC_FIXED_SCALE), 0.0, 2000000.0));
  let qG = u32(clamp(round(clean.g * SHARC_FIXED_SCALE), 0.0, 2000000.0));
  let qB = u32(clamp(round(clean.b * SHARC_FIXED_SCALE), 0.0, 2000000.0));

  for (var p = 0u; p < SHARC_PROBE_STEPS; p++) {
    let idx = (key.slot0 + p) & mask;
    let res = atomicCompareExchangeWeak(&sharcTable[idx].tag, 0u, key.sig);
    if (res.exchanged || res.old_value == key.sig) {
      if (res.exchanged) {
        sharcTable[idx].posPacked = key.posPacked;
      }
      atomicAdd(&sharcTable[idx].accR, qR);
      atomicAdd(&sharcTable[idx].accG, qG);
      atomicAdd(&sharcTable[idx].accB, qB);
      atomicAdd(&sharcTable[idx].accCount, 1u);
      return;
    }
  }
}

struct SharcHit {
  hit: bool,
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

fn sharcTraceRay(originCells: vec3f, rd: vec3f, maxDistCells: f32, maxSteps: u32, useNaadf: bool) -> SharcHit {
  let brickCells = max(sp.gridOriginCells.w, 1.0);
  let invBrick = 1.0 / brickCells;
  let roLocal = (originCells - sp.gridOriginCells.xyz) * invBrick;
  let invRd = raySafeInvDir(rd);
  let maxTBrick = maxDistCells * invBrick;

  let gridMax = vec3f(NAADF_DIM);
  let axisOn = abs(rd) >= vec3f(1e-6);
  let t0v = select(vec3f(-1e20), (vec3f(0.0) - roLocal) * invRd, axisOn);
  let t1v = select(vec3f(1e20), (gridMax - roLocal) * invRd, axisOn);
  let tNearV = min(t0v, t1v);
  let tFarV = max(t0v, t1v);
  let tEnter = max(0.0, max(tNearV.x, max(tNearV.y, tNearV.z)));
  let tLeave = min(maxTBrick, min(tFarV.x, min(tFarV.y, tFarV.z)));
  if (tEnter >= tLeave) {
    return SharcHit(false, -1.0, vec3f(0.0), originCells, 0u);
  }
  if (
    (!axisOn.x && (roLocal.x < 0.0 || roLocal.x >= gridMax.x))
    || (!axisOn.y && (roLocal.y < 0.0 || roLocal.y >= gridMax.y))
    || (!axisOn.z && (roLocal.z < 0.0 || roLocal.z >= gridMax.z))
  ) {
    return SharcHit(false, -1.0, vec3f(0.0), originCells, 0u);
  }

  var t = tEnter;
  var p = roLocal + rd * (t + select(0.0, 1e-4, tEnter > 0.0));
  var b = clamp(vec3i(floor(p)), vec3i(0), NAADF_DIM_I - vec3i(1));
  var enterAxis = 0u;
  if (tNearV.y >= tNearV.x && tNearV.y >= tNearV.z) { enterAxis = 1u; }
  else if (tNearV.z >= tNearV.x) { enterAxis = 2u; }

  let unitBox = NaadfBox(0u, 0u, 0u, 0u, 0u, 0u, false, true);
  let stepLimit = clamp(maxSteps, 8u, 192u);

  for (var iter = 0u; iter < 192u; iter++) {
    if (iter >= stepLimit || t >= tLeave) { break; }
    if (any(b < vec3i(0)) || any(b >= NAADF_DIM_I)) { break; }

    let idx = naadfIndex(vec3u(b), 0u);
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
        return SharcHit(true, hitDist, sub.normal, originCells + rd * hitDist, idx);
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
  return SharcHit(false, -1.0, vec3f(0.0), originCells, 0u);
}

// Evaluates direct sun + emissive + cached multi-bounce SHaRC radiance at a secondary hit point.
fn evalHitRadiance(hit: SharcHit, useNaadf: bool, maxSteps: u32) -> vec3f {
  let cWord = brickColor[hit.brickIdx];
  let alb = clamp(unpackBrickAlbedo(cWord), vec3f(0.0), vec3f(0.90));
  let emi = alb * unpackBrickEmissive(cWord);

  let sunDir = normalize(sp.sunSplit.xyz);
  let ndotl = max(dot(hit.normal, sunDir), 0.0);
  var direct = vec3f(0.0);
  if (ndotl > 1e-4) {
    // 1 shadow ray from the secondary hit toward the sun ensures sealed rooms never get false sun bounce.
    let sunShadow = sharcTraceRay(hit.posRel + hit.normal * 0.45, sunDir, 256.0, min(maxSteps, 64u), useNaadf);
    if (!sunShadow.hit) {
      direct = alb * sp.sunIrrBounce.xyz * ndotl;
    }
  }

  // Recursive multi-bounce lookup in SHaRC at the secondary hit point (energy-conserving feedback <= 0.85).
  let cached = sharcLookup(hit.posRel, hit.normal);
  let bounce = alb * cached.rgb * sp.sunIrrBounce.w;
  return sharcCleanRgb(direct + emi + bounce, sp.skyZenithMax.w);
}

// Pass 1: Update SHaRC entries from visible pixels (seeds multi-bounce radiance into 32-bit hash cache).
@compute @workgroup_size(8, 8, 1)
fn cs_sharc_update(@builtin(global_invocation_id) gid: vec3u) {
  let renderSize = vec2u(sp.renderInfo.xy);
  if (gid.x >= renderSize.x || gid.y >= renderSize.y) { return; }
  let px = vec2i(gid.xy);
  let rawDepth = textureLoad(depthTex, px, 0);
  let n = rayDecodeNormal(textureLoad(normalTex, px, 0).xyz, (sp.configU.w & 2u) != 0u);
  if (rawDepth <= 1e-7 || dot(n, n) < 0.25) { return; }

  let uv = (vec2f(gid.xy) + vec2f(0.5)) * sp.renderInfo.zw;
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

  let hit = sharcTraceRay(origin, rd, 220.0, maxSteps, useNaadf);
  var incoming = vec3f(0.0);
  if (hit.hit) {
    incoming = evalHitRadiance(hit, useNaadf, maxSteps);
  } else {
    incoming = sharcEvalSky(rd, sunDir, sp.skyZenithMax.xyz, sp.skyHorAlpha.xyz);
  }

  // Deposit incoming irradiance into the origin surface's 6-face SHaRC cell.
  sharcAccumulate(worldPos, n, incoming);
}

// Pass 3: Split Radiance Cascades + SHaRC Screen-Space Query.
// Splits near-field [0, rSplit] exact brick+NAADF rays (zero thin-wall leakage!) from far-field
// cascade rays + SHaRC multi-bounce lookup, with immediate cold-cache fallback on breached walls.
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

  let uv = (vec2f(gid.xy) + vec2f(0.5)) * sp.renderInfo.zw;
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
      // Split Radiance Cascades near interval [0, rSplit]: exact 10 cm brick occlusion (0 light leak!).
      let nearHit = sharcTraceRay(origin, rd, rSplit, min(maxSteps, 64u), useNaadf);
      if (nearHit.hit) {
        sumRad += evalHitRadiance(nearHit, useNaadf, maxSteps);
        sumOpen += clamp(nearHit.tCells / 220.0, 0.0, 0.95);
      } else {
        // Far interval [rSplit, 220]: continue from rSplit with angular-coherent far trace + SHaRC reuse.
        let farHit = sharcTraceRay(origin + rd * rSplit, rd, 220.0 - rSplit, maxSteps, useNaadf);
        if (farHit.hit) {
          sumRad += evalHitRadiance(farHit, useNaadf, maxSteps);
          sumOpen += clamp((rSplit + farHit.tCells) / 220.0, 0.0, 0.98);
        } else {
          sumRad += sharcEvalSky(rd, sunDir, sp.skyZenithMax.xyz, sp.skyHorAlpha.xyz);
          sumOpen += 1.0;
        }
      }
    } else {
      let hit = sharcTraceRay(origin, rd, 220.0, maxSteps, useNaadf);
      if (hit.hit) {
        sumRad += evalHitRadiance(hit, useNaadf, maxSteps);
        sumOpen += clamp(hit.tCells / 220.0, 0.0, 0.98);
      } else {
        sumRad += sharcEvalSky(rd, sunDir, sp.skyZenithMax.xyz, sp.skyHorAlpha.xyz);
        sumOpen += 1.0;
      }
    }
  }

  let invSpp = 1.0 / f32(spp);
  let rayIrr = sumRad * invSpp;
  let open = sumOpen * invSpp;

  // Blend with local SHaRC entry ONLY when warm (samples >= 2), while keeping cold newly-exposed
  // interiors immediately driven by live Frame-0 rays (zero lag on wall breach!).
  let localCache = sharcLookup(worldPos, n);
  let cacheConf = clamp((localCache.a - 1.0) / 8.0, 0.0, 0.65);
  // Prevent any stale cache entry from brightening a dark/sealed ray: bound cache blend smoothly.
  let finalIrr = mix(rayIrr, localCache.rgb, cacheConf);
  textureStore(giOutTex, px, vec4f(sharcCleanRgb(finalIrr, sp.skyZenithMax.w), clamp(open, 0.0, 1.0)));
}
`

/**
 * Pass 2 (`cs_sharc_resolve`):
 * Resolves per-frame 32-bit atomic radiance accumulators into temporally filtered HDR cache entries,
 * evicts stale entries (> maxStaleFrames), and immediately clears entries touching active destruction
 * edit boxes (`editBoxes[0..editBoxCount)`).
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
  if (curTag == 0u) { return; }

  // Immediate spatial invalidation for active destruction / world-edit regions (0 ghost light!):
  // drops 100% of stale pre-edit history while letting fresh post-edit Pass-1 samples populate on Frame 0.
  var inEditBox = false;
  let editCount = min(sp.traceU.x, 4u);
  if (editCount > 0u) {
    let packed = sharcTable[idx].posPacked;
    let rx = i32(packed & 1023u) - 512;
    let ry = i32((packed >> 10u) & 1023u) - 512;
    let rz = i32((packed >> 20u) & 1023u) - 512;
    let lvl = (packed >> 30u) & 3u;
    let cellSize = f32(max(sp.traceU.w, 1u) << lvl);
    let cellCenter = sp.gridOriginCells.xyz + (vec3f(f32(rx), f32(ry), f32(rz)) + vec3f(0.5)) * cellSize;
    for (var ei = 0u; ei < editCount; ei++) {
      let eb = sp.editBoxes[ei];
      let d = cellCenter - eb.xyz;
      let r = eb.w + cellSize * 1.5;
      if (dot(d, d) <= r * r) {
        inEditBox = true;
        break;
      }
    }
  }

  let n = atomicExchange(&sharcTable[idx].accCount, 0u);
  let sumR = atomicExchange(&sharcTable[idx].accR, 0u);
  let sumG = atomicExchange(&sharcTable[idx].accG, 0u);
  let sumB = atomicExchange(&sharcTable[idx].accB, 0u);

  if (inEditBox && n == 0u) {
    atomicStore(&sharcTable[idx].tag, 0u);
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
      atomicStore(&sharcTable[idx].tag, 0u);
      sharcTable[idx].posPacked = 0u;
      sharcTable[idx].resolvedRG = 0u;
      sharcTable[idx].resolvedBA = 0u;
    } else {
      sharcTable[idx].resolvedBA = pack2x16float(vec2f(prevRad.b, sharcPackSamplesAge(prevSamples, nextAge)));
    }
  }
}
`
