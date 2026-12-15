// Plane 3 GPU-downsampled 6-face anisotropic + SGGX + emissive-preserving cascade mips (#1767).
//
// Zero-race, disjoint-level, logical-location-keyed cache layout inside `world.poolBuffer`:
//   - Each cascade level L1..L5 owns a disjoint power-of-two slice of slots:
//     L1: 50%, L2: 25%, L3: 12.5%, L4: 6.25%, L5: 6.25% (higher levels can NEVER overwrite children).
//   - Cache identity is exact logical `(sx, sy, sz, brickId, level, stageEpoch)` (immune to Share::Brick
//     deduplication aliasing and pool-address recycling).
//   - Per-level 3-pass compute pipeline in one command encoder:
//     Pass A (`cs_invalidate_mip_slots`): clears obsolete slots for evicted/air/uniform/rebuilt sectors
//       and resets the level's atomic claim array.
//     Pass B (`cs_claim_mip_slots`): deterministic `atomicMax` winner selection per hashed slot.
//     Pass C (`cs_write_mip_slots`): sole winning invocation writes all 12 words with zero data race.
//   - Exact SGGX 2nd-moment orientation distribution (`px, py, pz`, `totalAxis`) + raw `baseRough`
//     are preserved separately across L1..L5 so planar glass stays crisp while mullions broaden cleanly.
//
// 12-word (48-byte) slot layout (`DIR_MIP_STRIDE = 12`):
//   word 0 (tag0): VALID(31) | level(28..30) | sy_s10(18..27) | sx_s18(0..17)
//   word 1 (tag1): epoch2(30..31) | brickId(18..29) | sz_s18(0..17)
//   word 2..7:     6 faces (+X, -X, +Y, -Y, +Z, -Z): rgb565(0..15) | op8(16..23) | emi8(24..31)
//   word 8:        emissiveTint565(0..15) | sggxRough8(16..23) | sggxConc4(24..27) | recess4(28..31)
//   word 9:        baseRough8(0..7) | axFrac8(8..15) | ayFrac8(16..23) | azFrac8(24..31)
//   word 10:       bitcast<u32>(totalAxisWeight)
//   word 11:       bitcast<u32>(solidMassWeight)

import { pagedWgsl } from './paged-bricks-wgsl.ts'

/**
 * Shared WGSL lookup helper embedded in Pass 2 (`march-shade.ts`) to sample the Plane 3
 * directional cascade mip cache inside `pool` (`@group(0) @binding(1)` — 0 extra bindings).
 */
export function directionalMipLookupWgsl(pool: string): string {
  return /* wgsl */ `
const DIR_MIP_STRIDE: u32 = 12u;
const DIR_MIP_VALID: u32 = 0x80000000u;

struct DirectionalMipSample {
  valid: bool,
  albedo: vec3f,
  opacity: f32,
  emissive: f32,
  emissiveTint: vec3f,
  sggxRough: f32,
  sggxConc: f32,
  recessContrast: f32,
}

fn dirMipLevelBase(slotCount: u32, level: u32) -> u32 {
  switch (level) {
    case 1u: { return 0u; }
    case 2u: { return slotCount >> 1u; }
    case 3u: { return (slotCount * 3u) >> 2u; }
    case 4u: { return (slotCount * 7u) >> 3u; }
    default: { return (slotCount * 15u) >> 4u; }
  }
}

fn dirMipLevelCount(slotCount: u32, level: u32) -> u32 {
  switch (level) {
    case 1u: { return slotCount >> 1u; }
    case 2u: { return slotCount >> 2u; }
    case 3u: { return slotCount >> 3u; }
    default: { return slotCount >> 4u; }
  }
}

fn dirMipSlot(sx: i32, sy: i32, sz: i32, brickId: u32, level: u32, slotCount: u32) -> u32 {
  var h = (bitcast<u32>(sx) * 73856093u)
    ^ (bitcast<u32>(sy) * 19349663u)
    ^ (bitcast<u32>(sz) * 83492791u)
    ^ (brickId * 2654435761u);
  h = (h ^ (h >> 16u)) * 0x45d9f3bu;
  h = h ^ (h >> 16u);
  let base = dirMipLevelBase(slotCount, level);
  let mask = dirMipLevelCount(slotCount, level) - 1u;
  return base + (h & mask);
}

fn dirMipInCoordRange(sx: i32, sy: i32, sz: i32) -> bool {
  return sx >= -131072 && sx <= 131071 && sy >= -512 && sy <= 511 && sz >= -131072 && sz <= 131071;
}

fn dirMipTag0(sx: i32, sy: i32, level: u32) -> u32 {
  return DIR_MIP_VALID
    | ((level & 7u) << 28u)
    | ((bitcast<u32>(sy) & 0x3ffu) << 18u)
    | (bitcast<u32>(sx) & 0x3ffffu);
}

fn dirMipTag1(sz: i32, brickId: u32, stageEpoch: u32) -> u32 {
  return ((stageEpoch & 3u) << 30u)
    | ((brickId & 4095u) << 18u)
    | (bitcast<u32>(sz) & 0x3ffffu);
}

fn dirMipBrickIdFromCell(worldCell: vec3i) -> u32 {
  let bx = u32((worldCell.x >> 2u) & 15);
  let by = u32((worldCell.y >> 2u) & 15);
  let bz = u32((worldCell.z >> 2u) & 15);
  let mid = (bx >> 2u) + 4u * (bz >> 2u) + 16u * (by >> 2u);
  let loc = (bx & 3u) + 4u * (bz & 3u) + 16u * (by & 3u);
  return (mid << 6u) | loc;
}

fn dirMipDecodeRgb565(rgb: u32) -> vec3f {
  let s = vec3f(
    f32((rgb >> 11u) & 31u) * (1.0 / 31.0),
    f32((rgb >> 5u) & 63u) * (1.0 / 63.0),
    f32(rgb & 31u) * (1.0 / 31.0),
  );
  return pow(s, vec3f(2.2));
}

fn sampleDirectionalMip(
  worldCell: vec3i,
  level: u32,
  n: vec3f,
  mipBase: u32,
  slotCount: u32,
  stageEpoch: u32,
) -> DirectionalMipSample {
  var out = DirectionalMipSample(false, vec3f(0.0), 1.0, 0.0, vec3f(0.0), 0.045, 1.0, 0.0);
  if (slotCount < 16u || level == 0u || level > 5u) {
    return out;
  }
  let sx = worldCell.x >> 6u;
  let sy = worldCell.y >> 6u;
  let sz = worldCell.z >> 6u;
  if (!dirMipInCoordRange(sx, sy, sz)) {
    return out;
  }
  let brickId = dirMipBrickIdFromCell(worldCell);
  let slot = dirMipSlot(sx, sy, sz, brickId, level, slotCount);
  let base = mipBase + slot * DIR_MIP_STRIDE;
  if (${pool}[base] != dirMipTag0(sx, sy, level) || ${pool}[base + 1u] != dirMipTag1(sz, brickId, stageEpoch)) {
    return out;
  }
  // Anisotropic 6-face blend weighted by squared normal projections (Crassin 2011).
  // Skip zero-weight axes (~95% of SF voxel faces are axis-aligned) to cut random pool loads 3x and pow() calls 4x (#1797).
  let n2 = n * n;
  let wSum = max(n2.x + n2.y + n2.z, 1e-5);
  let wx = n2.x / wSum;
  let wy = n2.y / wSum;
  let wz = n2.z / wSum;

  var colAcc = vec3f(0.0);
  var colOpAcc = vec3f(0.0);
  var cwSum = 0.0;
  var opAcc = 0.0;
  var emiAcc = 0.0;

  if (wx > 1e-4) {
    let fx = ${pool}[base + 2u + select(1u, 0u, n.x >= 0.0)];
    let ox = f32((fx >> 16u) & 255u) * (1.0 / 255.0);
    let cx = dirMipDecodeRgb565(fx & 65535u);
    let ex = f32((fx >> 24u) & 255u) * (4.0 / 255.0);
    let cwx = wx * ox;
    colAcc += cx * wx;
    colOpAcc += cx * cwx;
    cwSum += cwx;
    opAcc += ox * wx;
    emiAcc += ex * wx;
  }
  if (wy > 1e-4) {
    let fy = ${pool}[base + 2u + select(3u, 2u, n.y >= 0.0)];
    let oy = f32((fy >> 16u) & 255u) * (1.0 / 255.0);
    let cy = dirMipDecodeRgb565(fy & 65535u);
    let ey = f32((fy >> 24u) & 255u) * (4.0 / 255.0);
    let cwy = wy * oy;
    colAcc += cy * wy;
    colOpAcc += cy * cwy;
    cwSum += cwy;
    opAcc += oy * wy;
    emiAcc += ey * wy;
  }
  if (wz > 1e-4) {
    let fz = ${pool}[base + 2u + select(5u, 4u, n.z >= 0.0)];
    let oz = f32((fz >> 16u) & 255u) * (1.0 / 255.0);
    let cz = dirMipDecodeRgb565(fz & 65535u);
    let ez = f32((fz >> 24u) & 255u) * (4.0 / 255.0);
    let cwz = wz * oz;
    colAcc += cz * wz;
    colOpAcc += cz * cwz;
    cwSum += cwz;
    opAcc += oz * wz;
    emiAcc += ez * wz;
  }

  // Opacity-weighted face color prevents zero-opacity empty faces from causing dark-edge bleed.
  let faceAlb = select(colAcc, colOpAcc / max(cwSum, 1e-5), cwSum > 1e-4);

  let w8 = ${pool}[base + 8u];
  out.valid = true;
  out.albedo = faceAlb;
  out.opacity = clamp(opAcc, 0.0, 1.0);
  out.emissive = emiAcc;
  if (emiAcc > 0.005) {
    out.emissiveTint = dirMipDecodeRgb565(w8 & 65535u);
  }
  out.sggxRough = clamp(0.045 + f32((w8 >> 16u) & 255u) * (0.955 / 255.0), 0.045, 1.0);
  out.sggxConc = f32((w8 >> 24u) & 15u) * (1.0 / 15.0);
  out.recessContrast = f32((w8 >> 28u) & 15u) * (1.0 / 15.0);
  return out;
}
`
}

/**
 * Compute shader module for Plane 3 GPU directional cascade mips:
 *   - `cs_invalidate_mip_slots`: clears obsolete slots for evicted/air/uniform/rebuilt sectors & resets claims.
 *   - `cs_claim_mip_slots`: deterministic atomicMax slot ownership selection per level (zero races).
 *   - `cs_write_mip_slots`: sole winner computes Crassin 6-face + SGGX + emissive mip and publishes 12 words.
 */
export const PAGED_CASCADE_MIPS_WGSL = /* wgsl */ `
const UNIFORM: u32 = 0x80000000u;
const UNREADY: u32 = 0x80000000u;
const TABLES_OFF: u32 = 260u;
const DIR_MIP_STRIDE: u32 = 12u;
const DIR_MIP_VALID: u32 = 0x80000000u;

struct CascadeMipParams {
  buildCount: u32,
  mipBase: u32,
  slotCount: u32,
  buildOffset: u32,
  level: u32,
  stageEpoch: u32,
  invalOffset: u32,
  invalCount: u32,
}

// 16 u32 words (64 bytes, 16-byte aligned) per build job.
struct CascadeSectorJob {
  root: u32,
  level: u32,
  sx: i32,
  sy: i32,
  sz: i32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
  childRoots0: vec4u,
  childRoots1: vec4u,
}

// 4 u32 words (16 bytes) per invalidation entry.
struct CascadeInvalJob {
  sx: i32,
  sy: i32,
  sz: i32,
  level: u32,
}

@group(0) @binding(0) var<uniform> params: CascadeMipParams;
@group(0) @binding(1) var<storage, read_write> pool: array<u32>;
@group(0) @binding(2) var<storage, read> jobs: array<CascadeSectorJob>;
@group(0) @binding(3) var<storage, read> invalJobs: array<CascadeInvalJob>;
@group(0) @binding(4) var<storage, read_write> claims: array<atomic<u32>>;

${pagedWgsl('pool')}

fn mipHasBit(lo: u32, hi: u32, bit: u32) -> bool {
  return ((select(lo, hi, bit >= 32u) >> (bit & 31u)) & 1u) != 0u;
}

fn mipBitRank(lo: u32, hi: u32, bit: u32) -> u32 {
  let mask = (1u << (bit & 31u)) - 1u;
  if (bit >= 32u) {
    return countOneBits(lo) + countOneBits(hi & mask);
  }
  return countOneBits(lo & mask);
}

fn mipXyzOf(i: u32) -> vec3u {
  return vec3u(i & 3u, (i >> 4u) & 3u, (i >> 2u) & 3u);
}

fn mipBitOf(x: u32, y: u32, z: u32) -> u32 {
  return (x & 3u) + 4u * (z & 3u) + 16u * (y & 3u);
}

fn mipLevelBase(slotCount: u32, level: u32) -> u32 {
  switch (level) {
    case 1u: { return 0u; }
    case 2u: { return slotCount >> 1u; }
    case 3u: { return (slotCount * 3u) >> 2u; }
    case 4u: { return (slotCount * 7u) >> 3u; }
    default: { return (slotCount * 15u) >> 4u; }
  }
}

fn mipLevelCount(slotCount: u32, level: u32) -> u32 {
  switch (level) {
    case 1u: { return slotCount >> 1u; }
    case 2u: { return slotCount >> 2u; }
    case 3u: { return slotCount >> 3u; }
    default: { return slotCount >> 4u; }
  }
}

fn mipSlot(sx: i32, sy: i32, sz: i32, brickId: u32, level: u32, slotCount: u32) -> u32 {
  var h = (bitcast<u32>(sx) * 73856093u)
    ^ (bitcast<u32>(sy) * 19349663u)
    ^ (bitcast<u32>(sz) * 83492791u)
    ^ (brickId * 2654435761u);
  h = (h ^ (h >> 16u)) * 0x45d9f3bu;
  h = h ^ (h >> 16u);
  let base = mipLevelBase(slotCount, level);
  let mask = mipLevelCount(slotCount, level) - 1u;
  return base + (h & mask);
}

fn mipInCoordRange(sx: i32, sy: i32, sz: i32) -> bool {
  return sx >= -131072 && sx <= 131071 && sy >= -512 && sy <= 511 && sz >= -131072 && sz <= 131071;
}

fn mipTag0(sx: i32, sy: i32, level: u32) -> u32 {
  return DIR_MIP_VALID
    | ((level & 7u) << 28u)
    | ((bitcast<u32>(sy) & 0x3ffu) << 18u)
    | (bitcast<u32>(sx) & 0x3ffffu);
}

fn mipTag1(sz: i32, brickId: u32, stageEpoch: u32) -> u32 {
  return ((stageEpoch & 3u) << 30u)
    | ((brickId & 4095u) << 18u)
    | (bitcast<u32>(sz) & 0x3ffffu);
}

fn packRgb565Linear(lin: vec3f) -> u32 {
  let s = pow(clamp(lin, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
  let r5 = u32(clamp(round(s.r * 31.0), 0.0, 31.0));
  let g6 = u32(clamp(round(s.g * 63.0), 0.0, 63.0));
  let b5 = u32(clamp(round(s.b * 31.0), 0.0, 31.0));
  return (r5 << 11u) | (g6 << 5u) | b5;
}

fn decodeRgb565LinearMip(rgb: u32) -> vec3f {
  let s = vec3f(
    f32((rgb >> 11u) & 31u) * (1.0 / 31.0),
    f32((rgb >> 5u) & 63u) * (1.0 / 63.0),
    f32(rgb & 31u) * (1.0 / 31.0),
  );
  return pow(s, vec3f(2.2));
}

fn mipPackFace(albedoLin: vec3f, opacity: f32, emissive: f32) -> u32 {
  let rgb = packRgb565Linear(albedoLin);
  let op8 = u32(clamp(round(opacity * 255.0), 0.0, 255.0));
  let em8 = u32(clamp(round((emissive / 4.0) * 255.0), 0.0, 255.0));
  return rgb | (op8 << 16u) | (em8 << 24u);
}

fn sggxBroadenRoughness(baseRough: f32, normalConc: f32) -> f32 {
  let r = clamp(baseRough, 0.045, 1.0);
  let r2 = r * r;
  let r4 = r2 * r2;
  let conc = clamp(normalConc, 0.0, 1.0);
  let variance = max(0.0, 1.0 - conc * conc);
  // SGGX / Toksvig slope-variance broadening in GGX alpha^2 = r^4 space:
  // flat glass (conc = 1) keeps exact r; stepped cornices/foliage broaden smoothly, killing shimmer.
  let eff4 = clamp(r4 + 0.35 * variance, 0.045 * 0.045 * 0.045 * 0.045, 1.0);
  return clamp(pow(eff4, 0.25), 0.045, 1.0);
}

fn sggxConcFromAxisArea(axisArea: vec3f) -> f32 {
  let totalAxis = axisArea.x + axisArea.y + axisArea.z;
  if (totalAxis <= 1e-5) {
    return 1.0;
  }
  let domFrac = max(axisArea.x, max(axisArea.y, axisArea.z)) / totalAxis;
  // 1.0 when all exposed surface lies on one axis (planar wall/roof/glass),
  // 0.0 when equally distributed across X/Y/Z (isotropic mullions/checkerboard/foliage).
  return clamp((3.0 * domFrac - 1.0) * 0.5, 0.0, 1.0);
}

struct BrickMipData {
  valid: bool,
  faceCol: array<vec3f, 6>,
  faceOp: array<f32, 6>,
  faceEmi: array<f32, 6>,
  emissiveTint: vec3f,
  emissiveEnergy: f32,
  baseRough: f32,
  sggxRough: f32,
  sggxConc: f32,
  axisArea: vec3f,
  solidWeight: f32,
  recessContrast: f32,
}

fn emptyBrickMip() -> BrickMipData {
  var d: BrickMipData;
  d.valid = false;
  for (var f = 0u; f < 6u; f++) {
    d.faceCol[f] = vec3f(0.0);
    d.faceOp[f] = 0.0;
    d.faceEmi[f] = 0.0;
  }
  d.emissiveTint = vec3f(0.0);
  d.emissiveEnergy = 0.0;
  d.baseRough = 0.85;
  d.sggxRough = 0.85;
  d.sggxConc = 1.0;
  d.axisArea = vec3f(0.0);
  d.solidWeight = 0.0;
  d.recessContrast = 0.0;
  return d;
}

fn uniformKindBrickMip(rawRoot: u32) -> BrickMipData {
  var d = emptyBrickMip();
  let kind = rawRoot & 65535u;
  if ((kind & 15u) == 0u) {
    return d;
  }
  let attr = pagedUniform(kind);
  let cLin = decodeRgb565LinearMip(attr & 65535u);
  let r = pagedRoughness(attr);
  let eVal = f32((attr >> 27u) & 7u) * (4.0 / 7.0);
  let a = voxelAlpha(attr);
  let op = 1.0 - pow(1.0 - a, 4.0);
  d.valid = true;
  for (var f = 0u; f < 6u; f++) {
    d.faceCol[f] = cLin;
    d.faceOp[f] = op;
    d.faceEmi[f] = eVal;
  }
  d.emissiveTint = select(vec3f(0.0), cLin, eVal > 0.01);
  d.emissiveEnergy = eVal;
  d.baseRough = r;
  d.sggxRough = r;
  d.sggxConc = 1.0;
  d.axisArea = vec3f(0.0);
  d.solidWeight = 64.0;
  d.recessContrast = 0.0;
  return d;
}

fn loadCachedBrickMip(sx: i32, sy: i32, sz: i32, brickId: u32, level: u32) -> BrickMipData {
  var d = emptyBrickMip();
  if (params.slotCount < 16u || level == 0u || level > 5u || !mipInCoordRange(sx, sy, sz)) {
    return d;
  }
  let slot = mipSlot(sx, sy, sz, brickId, level, params.slotCount);
  let base = params.mipBase + slot * DIR_MIP_STRIDE;
  if (pool[base] != mipTag0(sx, sy, level) || pool[base + 1u] != mipTag1(sz, brickId, params.stageEpoch)) {
    return d;
  }
  d.valid = true;
  var maxE = 0.0;
  for (var f = 0u; f < 6u; f++) {
    let w = pool[base + 2u + f];
    d.faceCol[f] = decodeRgb565LinearMip(w & 65535u);
    d.faceOp[f] = f32((w >> 16u) & 255u) * (1.0 / 255.0);
    d.faceEmi[f] = f32((w >> 24u) & 255u) * (4.0 / 255.0);
    maxE = max(maxE, d.faceEmi[f]);
  }
  let w8 = pool[base + 8u];
  d.emissiveTint = decodeRgb565LinearMip(w8 & 65535u);
  d.emissiveEnergy = maxE;
  d.sggxRough = clamp(0.045 + f32((w8 >> 16u) & 255u) * (0.955 / 255.0), 0.045, 1.0);
  d.sggxConc = f32((w8 >> 24u) & 15u) * (1.0 / 15.0);
  d.recessContrast = f32((w8 >> 28u) & 15u) * (1.0 / 15.0);

  let w9 = pool[base + 9u];
  d.baseRough = clamp(0.045 + f32(w9 & 255u) * (0.955 / 255.0), 0.045, 1.0);
  let totalAxis = max(bitcast<f32>(pool[base + 10u]), 0.0);
  let axFrac = vec3f(
    f32((w9 >> 8u) & 255u) * (1.0 / 255.0),
    f32((w9 >> 16u) & 255u) * (1.0 / 255.0),
    f32((w9 >> 24u) & 255u) * (1.0 / 255.0),
  );
  d.axisArea = axFrac * totalAxis;
  d.solidWeight = max(bitcast<f32>(pool[base + 11u]), 1.0);
  return d;
}

fn voxelAlpha(attr: u32) -> f32 {
  let trans = ((attr >> 31u) & 1u) != 0u;
  let mat = (attr >> 16u) & 15u;
  if (trans || mat == 11u || mat == 5u) {
    return 0.45;
  }
  if (mat == 13u) {
    return 0.80;
  }
  return 1.0;
}

// Integrates one 4x4x4 brick directly into 6-face anisotropic color/opacity, SGGX orientation moments,
// raw base roughness, emissive chromaticity/energy preservation, and correlated recess contrast.
fn integrateBrick4x4x4(brickAddr: u32) -> BrickMipData {
  var d = emptyBrickMip();
  let occLo = pool[brickAddr + 0u];
  let occHi = pool[brickAddr + 1u];
  if ((occLo | occHi) == 0u) {
    return d;
  }
  d.valid = true;

  // 1. Directional 6-face front-to-back column integration (16 columns per face, Crassin 2011).
  // Face order: 0=+X (march x=3->0), 1=-X (x=0->3), 2=+Y (y=3->0), 3=-Y (y=0->3), 4=+Z (z=3->0), 5=-Z (z=0->3).
  for (var f = 0u; f < 6u; f++) {
    var sumCol = vec3f(0.0);
    var sumOp = 0.0;
    var sumEmi = 0.0;
    var maxEmi = 0.0;
    var emiCols = 0.0;
    for (var v = 0u; v < 4u; v++) {
      for (var u = 0u; u < 4u; u++) {
        var colAcc = vec3f(0.0);
        var opAcc = 0.0;
        var emiAcc = 0.0;
        for (var step = 0u; step < 4u; step++) {
          var vx = 0u;
          var vy = 0u;
          var vz = 0u;
          switch (f) {
            case 0u: { vx = 3u - step; vy = v; vz = u; }
            case 1u: { vx = step;      vy = v; vz = u; }
            case 2u: { vx = u; vy = 3u - step; vz = v; }
            case 3u: { vx = u; vy = step;      vz = v; }
            case 4u: { vx = u; vy = v; vz = 3u - step; }
            default: { vx = u; vy = v; vz = step;      }
          }
          let bit = mipBitOf(vx, vy, vz);
          if (!mipHasBit(occLo, occHi, bit)) {
            continue;
          }
          let attr = pagedAttr(brickAddr, bit);
          let a = voxelAlpha(attr);
          let rem = 1.0 - opAcc;
          let w = rem * a;
          let cLin = decodeRgb565LinearMip(attr & 65535u);
          let eVal = f32((attr >> 27u) & 7u) * (4.0 / 7.0);
          colAcc += cLin * w;
          opAcc += w;
          emiAcc += eVal * rem;
          if (opAcc >= 0.999) {
            break;
          }
        }
        sumCol += colAcc;
        sumOp += opAcc;
        sumEmi += emiAcc;
        if (emiAcc > 0.01) {
          maxEmi = max(maxEmi, emiAcc);
          emiCols += 1.0;
        }
      }
    }
    let avgOp = sumOp * (1.0 / 16.0);
    // Normalize by sumOp (premultiplied-alpha recovery) so air columns never cause dark-edge bleed.
    d.faceCol[f] = select(vec3f(0.0), sumCol / max(sumOp, 1e-5), sumOp > 1e-5);
    d.faceOp[f] = clamp(avgOp, 0.0, 1.0);
    let meanEmi = sumEmi * (1.0 / 16.0);
    let fracEmi = emiCols * (1.0 / 16.0);
    // Sub-pixel emissive energy preservation: keeps distant windows & neon signs vivid without diluting to grey.
    d.faceEmi[f] = select(0.0, clamp(mix(meanEmi, maxEmi * sqrt(fracEmi), 0.72), 0.0, 4.0), emiCols > 0.0);
  }

  // 2. SGGX diagonal microflake covariance (Heitz 2015), base roughness, undiluted emissive chromaticity & recess contrast.
  var axisArea = vec3f(0.0);
  var roughSum = 0.0;
  var solidCount = 0.0;
  var recessCount = 0.0;
  var emiColorSum = vec3f(0.0);
  var emiWeightSum = 0.0;

  for (var half = 0u; half < 2u; half++) {
    var rem = select(occLo, occHi, half == 1u);
    while (rem != 0u) {
      let b32 = countTrailingZeros(rem);
      rem &= rem - 1u;
      let bit = b32 + half * 32u;
      let p = mipXyzOf(bit);
      let attr = pagedAttr(brickAddr, bit);
      solidCount += 1.0;
      roughSum += pagedRoughness(attr);

      let eVal = f32((attr >> 27u) & 7u) * (4.0 / 7.0);
      if (eVal > 0.01) {
        let eCol = decodeRgb565LinearMip(attr & 65535u);
        emiColorSum += eCol * eVal;
        emiWeightSum += eVal;
      }

      // Check 6 intra-brick transitions (zero extra memory reads; clamp at brick edges so continuous walls
      // don't hallucinate border caps, and sum symmetric axis exposure so 1-voxel-thin glass stays planar).
      let openPX = (p.x < 3u) && !mipHasBit(occLo, occHi, mipBitOf(p.x + 1u, p.y, p.z));
      let openNX = (p.x > 0u) && !mipHasBit(occLo, occHi, mipBitOf(p.x - 1u, p.y, p.z));
      let openPY = (p.y < 3u) && !mipHasBit(occLo, occHi, mipBitOf(p.x, p.y + 1u, p.z));
      let openNY = (p.y > 0u) && !mipHasBit(occLo, occHi, mipBitOf(p.x, p.y - 1u, p.z));
      let openPZ = (p.z < 3u) && !mipHasBit(occLo, occHi, mipBitOf(p.x, p.y, p.z + 1u));
      let openNZ = (p.z > 0u) && !mipHasBit(occLo, occHi, mipBitOf(p.x, p.y, p.z - 1u));

      axisArea += vec3f(
        f32(openPX) + f32(openNX),
        f32(openPY) + f32(openNY),
        f32(openPZ) + f32(openNZ),
      );
      let openCount = u32(openPX) + u32(openNX) + u32(openPY) + u32(openNY) + u32(openPZ) + u32(openNZ);
      if (openCount >= 1u && openCount <= 2u && (p.x == 1u || p.x == 2u || p.z == 1u || p.z == 2u)) {
        recessCount += 1.0;
      }
    }
  }

  let baseRough = roughSum / max(solidCount, 1.0);
  let conc = sggxConcFromAxisArea(axisArea);
  d.baseRough = baseRough;
  d.axisArea = axisArea;
  d.solidWeight = max(solidCount, 1.0);
  d.sggxConc = conc;
  d.sggxRough = sggxBroadenRoughness(baseRough, conc);
  d.emissiveTint = select(vec3f(0.0), emiColorSum / max(emiWeightSum, 1e-5), emiWeightSum > 1e-5);
  d.emissiveEnergy = emiWeightSum / max(solidCount, 1.0);
  let fillFrac = solidCount * (1.0 / 64.0);
  // Correlated recess contrast peaks on partially hollow architectural facades (window bays/reveals), 0 on solid walls.
  d.recessContrast = clamp((recessCount / max(solidCount, 1.0)) * (1.0 - fillFrac * 0.65) * 1.6, 0.0, 1.0);
  return d;
}

// Crassin et al. (2011) hierarchical 2x2x2 directional mip combiner + exact SGGX moment aggregation.
// Preserves planar concentration across empty octants (flat glass stays crisp L1 -> L5) and never
// double-broadens already-broadened roughness.
// Child indexing: cIdx = cx + 2*cz + 4*cy, where cx, cy, cz in {0, 1}.
fn combineOctantMips(children: array<BrickMipData, 8>) -> BrickMipData {
  var out = emptyBrickMip();
  var validCount = 0.0;
  var baseRoughSum = 0.0;
  var solidSum = 0.0;
  var axisAreaSum = vec3f(0.0);
  var recessSum = 0.0;
  var emiTintSum = vec3f(0.0);
  var emiWeightSum = 0.0;

  for (var i = 0u; i < 8u; i++) {
    let ch = children[i];
    if (!ch.valid) {
      continue;
    }
    validCount += 1.0;
    let sw = max(ch.solidWeight, 1.0);
    baseRoughSum += ch.baseRough * sw;
    solidSum += sw;
    axisAreaSum += ch.axisArea;
    recessSum += ch.recessContrast;
    if (ch.emissiveEnergy > 0.005) {
      emiTintSum += ch.emissiveTint * ch.emissiveEnergy;
      emiWeightSum += ch.emissiveEnergy;
    }
  }
  if (validCount < 0.5) {
    return out;
  }
  out.valid = true;

  for (var f = 0u; f < 6u; f++) {
    var colSum = vec3f(0.0);
    var opSum = 0.0;
    var emiSum = 0.0;
    var emiMax = 0.0;
    var emiCols = 0.0;

    for (var p = 0u; p < 4u; p++) {
      let a = p & 1u;
      let b = (p >> 1u) & 1u;
      var frontIdx = 0u;
      var backIdx = 0u;
      switch (f) {
        case 0u: { frontIdx = 1u + 2u * a + 4u * b; backIdx = 0u + 2u * a + 4u * b; }
        case 1u: { frontIdx = 0u + 2u * a + 4u * b; backIdx = 1u + 2u * a + 4u * b; }
        case 2u: { frontIdx = a + 2u * b + 4u;      backIdx = a + 2u * b;           }
        case 3u: { frontIdx = a + 2u * b;           backIdx = a + 2u * b + 4u;      }
        case 4u: { frontIdx = a + 2u + 4u * b;      backIdx = a + 4u * b;           }
        default: { frontIdx = a + 4u * b;           backIdx = a + 2u + 4u * b;      }
      }
      let cf = children[frontIdx];
      let cb = children[backIdx];
      let opF = select(0.0, cf.faceOp[f], cf.valid);
      let opB = select(0.0, cb.faceOp[f], cb.valid);
      let cF = select(vec3f(0.0), cf.faceCol[f], cf.valid);
      let cB = select(vec3f(0.0), cb.faceCol[f], cb.valid);
      let eF = select(0.0, cf.faceEmi[f], cf.valid);
      let eB = select(0.0, cb.faceEmi[f], cb.valid);

      let op = opF + (1.0 - opF) * opB;
      let col = cF * opF + (1.0 - opF) * cB * opB;
      let emi = eF + (1.0 - opF) * eB;

      colSum += col;
      opSum += op;
      emiSum += emi;
      if (emi > 0.01) {
        emiMax = max(emiMax, emi);
        emiCols += 1.0;
      }
    }
    out.faceCol[f] = select(vec3f(0.0), colSum / max(opSum, 1e-5), opSum > 1e-5);
    out.faceOp[f] = clamp(opSum * 0.25, 0.0, 1.0);
    let meanE = emiSum * 0.25;
    let fracE = emiCols * 0.25;
    out.faceEmi[f] = select(0.0, clamp(mix(meanE, emiMax * sqrt(fracE), 0.72), 0.0, 4.0), emiCols > 0.0);
  }

  let avgBaseRough = baseRoughSum / max(solidSum, 1.0);
  // Aggregate orientation moments directly: planar sheets occupying 4 coplanar octants keep conc == 1.0
  // across L1 -> L5 regardless of empty air octants behind them; multi-axis geometry broadens once from baseRough.
  let conc = sggxConcFromAxisArea(axisAreaSum);
  out.baseRough = avgBaseRough;
  out.axisArea = axisAreaSum;
  out.solidWeight = solidSum;
  out.sggxConc = conc;
  out.sggxRough = sggxBroadenRoughness(avgBaseRough, conc);
  out.recessContrast = clamp(recessSum / validCount, 0.0, 1.0);
  out.emissiveTint = select(vec3f(0.0), emiTintSum / max(emiWeightSum, 1e-5), emiWeightSum > 1e-5);
  out.emissiveEnergy = emiWeightSum / validCount;
  return out;
}

fn resolveBrickAddr(sectorRoot: u32, mid: u32, loc: u32) -> u32 {
  if (sectorRoot == 0u || (sectorRoot & UNIFORM) != 0u) {
    return 0u;
  }
  let rootLo = pool[sectorRoot + 0u];
  let rootHi = pool[sectorRoot + 1u];
  if (!mipHasBit(rootLo, rootHi, mid)) {
    return 0u;
  }
  let table = pool[sectorRoot + TABLES_OFF + mid];
  if (table == 0u) {
    return 0u;
  }
  let mOff = sectorRoot + 4u + 4u * mipBitRank(rootLo, rootHi, mid);
  let lo = pool[mOff];
  let hi = pool[mOff + 1u];
  if (!mipHasBit(lo, hi, loc)) {
    return 0u;
  }
  return pool[table + mipBitRank(lo, hi, loc)];
}

fn childRootOf(job: CascadeSectorJob, o: u32) -> u32 {
  switch (o) {
    case 0u: { return job.childRoots0.x; }
    case 1u: { return job.childRoots0.y; }
    case 2u: { return job.childRoots0.z; }
    case 3u: { return job.childRoots0.w; }
    case 4u: { return job.childRoots1.x; }
    case 5u: { return job.childRoots1.y; }
    case 6u: { return job.childRoots1.z; }
    default: { return job.childRoots1.w; }
  }
}

fn writeBrickMip(slot: u32, sx: i32, sy: i32, sz: i32, brickId: u32, level: u32, d: BrickMipData) {
  let base = params.mipBase + slot * DIR_MIP_STRIDE;
  pool[base + 2u] = mipPackFace(d.faceCol[0], d.faceOp[0], d.faceEmi[0]);
  pool[base + 3u] = mipPackFace(d.faceCol[1], d.faceOp[1], d.faceEmi[1]);
  pool[base + 4u] = mipPackFace(d.faceCol[2], d.faceOp[2], d.faceEmi[2]);
  pool[base + 5u] = mipPackFace(d.faceCol[3], d.faceOp[3], d.faceEmi[3]);
  pool[base + 6u] = mipPackFace(d.faceCol[4], d.faceOp[4], d.faceEmi[4]);
  pool[base + 7u] = mipPackFace(d.faceCol[5], d.faceOp[5], d.faceEmi[5]);

  let emiRgb = packRgb565Linear(d.emissiveTint);
  let r8 = u32(clamp(round(((d.sggxRough - 0.045) / 0.955) * 255.0), 0.0, 255.0));
  let c4 = u32(clamp(round(d.sggxConc * 15.0), 0.0, 15.0));
  let rc4 = u32(clamp(round(d.recessContrast * 15.0), 0.0, 15.0));
  pool[base + 8u] = emiRgb | (r8 << 16u) | (c4 << 24u) | (rc4 << 28u);

  let br8 = u32(clamp(round(((d.baseRough - 0.045) / 0.955) * 255.0), 0.0, 255.0));
  let totalAxis = d.axisArea.x + d.axisArea.y + d.axisArea.z;
  let invAxis = select(0.0, 1.0 / totalAxis, totalAxis > 1e-5);
  let px8 = u32(clamp(round(d.axisArea.x * invAxis * 255.0), 0.0, 255.0));
  let py8 = u32(clamp(round(d.axisArea.y * invAxis * 255.0), 0.0, 255.0));
  let pz8 = u32(clamp(round(d.axisArea.z * invAxis * 255.0), 0.0, 255.0));
  pool[base + 9u] = br8 | (px8 << 8u) | (py8 << 16u) | (pz8 << 24u);
  pool[base + 10u] = bitcast<u32>(totalAxis);
  pool[base + 11u] = bitcast<u32>(max(d.solidWeight, 1.0));
  pool[base + 1u] = mipTag1(sz, brickId, params.stageEpoch);
  pool[base + 0u] = mipTag0(sx, sy, level);
}

// Pass A: invalidate any cached slots in this level's slice belonging to evicted/air/uniform/rebuilt sectors,
// and clear the level's atomic claim slots before Pass B.
@compute @workgroup_size(64, 1, 1)
fn cs_invalidate_mip_slots(@builtin(global_invocation_id) gid: vec3u) {
  let lvCount = mipLevelCount(params.slotCount, params.level);
  if (gid.x >= lvCount) {
    return;
  }
  let slot = mipLevelBase(params.slotCount, params.level) + gid.x;
  atomicStore(&claims[slot], 0u);

  if (params.invalCount == 0u) {
    return;
  }
  let base = params.mipBase + slot * DIR_MIP_STRIDE;
  let t0 = pool[base];
  if ((t0 & DIR_MIP_VALID) == 0u) {
    return;
  }
  let t1 = pool[base + 1u];
  let slotSz = t1 & 0x3ffffu;
  for (var i = 0u; i < params.invalCount; i++) {
    let inv = invalJobs[params.invalOffset + i];
    if (t0 == mipTag0(inv.sx, inv.sy, inv.level) && slotSz == (bitcast<u32>(inv.sz) & 0x3ffffu)) {
      pool[base] = 0u;
      return;
    }
  }
}

// Pass B: deterministic atomic slot claim so concurrent bricks mapping to the same slot never interleave writes.
@compute @workgroup_size(64, 1, 1)
fn cs_claim_mip_slots(@builtin(global_invocation_id) gid: vec3u) {
  let jobLocal = gid.x >> 6u;
  let loc = gid.x & 63u;
  let mid = gid.y;
  if (jobLocal >= params.buildCount || mid >= 64u) {
    return;
  }
  let job = jobs[params.buildOffset + jobLocal];
  if (!mipInCoordRange(job.sx, job.sy, job.sz)) {
    return;
  }
  let brickAddr = resolveBrickAddr(job.root, mid, loc);
  if (brickAddr == 0u) {
    return;
  }
  let brickId = (mid << 6u) | loc;
  let slot = mipSlot(job.sx, job.sy, job.sz, brickId, job.level, params.slotCount);
  let token = ((jobLocal << 12u) | brickId) + 1u;
  atomicMax(&claims[slot], token);
}

// Pass C: sole winning invocation per slot computes the directional mip and publishes all 12 words race-free.
@compute @workgroup_size(64, 1, 1)
fn cs_write_mip_slots(@builtin(global_invocation_id) gid: vec3u) {
  let jobLocal = gid.x >> 6u;
  let loc = gid.x & 63u;
  let mid = gid.y;
  if (jobLocal >= params.buildCount || mid >= 64u) {
    return;
  }
  let job = jobs[params.buildOffset + jobLocal];
  if (!mipInCoordRange(job.sx, job.sy, job.sz)) {
    return;
  }
  let brickAddr = resolveBrickAddr(job.root, mid, loc);
  if (brickAddr == 0u) {
    return;
  }
  let brickId = (mid << 6u) | loc;
  let slot = mipSlot(job.sx, job.sy, job.sz, brickId, job.level, params.slotCount);
  let token = ((jobLocal << 12u) | brickId) + 1u;
  if (atomicLoad(&claims[slot]) != token) {
    return;
  }

  // Decode (bx, by, bz) in [0..15] for this coarse brick.
  let mPos = mipXyzOf(mid);
  let lPos = mipXyzOf(loc);
  let bPos = mPos * 4u + lPos;

  // Map to the 2x2x2 child brick coordinates inside the corresponding child sector octant (ox, oy, oz).
  let oct = bPos >> vec3u(3u);
  let octIdx = oct.x + 2u * oct.z + 4u * oct.y;
  let cRoot = childRootOf(job, octIdx);
  let childBase = (bPos & vec3u(7u)) * 2u;
  let csx = (job.sx << 1u) + i32(oct.x);
  let csy = (job.sy << 1u) + i32(oct.y);
  let csz = (job.sz << 1u) + i32(oct.z);

  var children: array<BrickMipData, 8>;
  var anyChild = false;

  if (cRoot != 0u) {
    if ((cRoot & UNIFORM) != 0u) {
      let uMip = uniformKindBrickMip(cRoot);
      if (uMip.valid) {
        for (var o = 0u; o < 8u; o++) {
          children[o] = uMip;
        }
        anyChild = true;
      }
    } else {
      for (var o = 0u; o < 8u; o++) {
        let cbPos = childBase + vec3u(o & 1u, (o >> 2u) & 1u, (o >> 1u) & 1u);
        let cMid = mipBitOf(cbPos.x >> 2u, cbPos.y >> 2u, cbPos.z >> 2u);
        let cLoc = mipBitOf(cbPos.x & 3u, cbPos.y & 3u, cbPos.z & 3u);
        let cBrickId = (cMid << 6u) | cLoc;
        let cAddr = resolveBrickAddr(cRoot, cMid, cLoc);
        if (cAddr == 0u) {
          children[o] = emptyBrickMip();
          continue;
        }
        if (job.level == 1u) {
          children[o] = integrateBrick4x4x4(cAddr);
        } else {
          let cached = loadCachedBrickMip(csx, csy, csz, cBrickId, job.level - 1u);
          if (cached.valid) {
            children[o] = cached;
          } else {
            children[o] = integrateBrick4x4x4(cAddr);
          }
        }
        if (children[o].valid) {
          anyChild = true;
        }
      }
    }
  }

  var result: BrickMipData;
  if (anyChild) {
    result = combineOctantMips(children);
  } else {
    result = integrateBrick4x4x4(brickAddr);
  }
  if (result.valid) {
    writeBrickMip(slot, job.sx, job.sy, job.sz, brickId, job.level, result);
  }
}
`
