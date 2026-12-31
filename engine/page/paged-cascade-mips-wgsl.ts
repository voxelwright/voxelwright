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
 * Single-owner WGSL constants, slot hashing, logical tags, and RGB565 decoding shared by both
 * `directionalMipLookupWgsl` (Pass 2 reader) and `PAGED_CASCADE_MIPS_WGSL` (compute writer) (#1883).
 */
export const DIRECTIONAL_MIP_COMMON_WGSL = /* wgsl */ `
const DIR_MIP_STRIDE: u32 = 12u;
const DIR_MIP_VALID: u32 = 0x80000000u;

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
`

/**
 * Shared WGSL lookup helper embedded in Pass 2 (`march-shade.ts`) to sample the Plane 3
 * directional cascade mip cache inside `pool` (`@group(0) @binding(1)` — 0 extra bindings).
 */
export function directionalMipLookupWgsl(pool: string): string {
  return /* wgsl */ `
${DIRECTIONAL_MIP_COMMON_WGSL}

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
${DIRECTIONAL_MIP_COMMON_WGSL}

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

fn packRgb565Linear(lin: vec3f) -> u32 {
  let s = pow(clamp(lin, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
  let r5 = u32(clamp(round(s.r * 31.0), 0.0, 31.0));
  let g6 = u32(clamp(round(s.g * 63.0), 0.0, 63.0));
  let b5 = u32(clamp(round(s.b * 31.0), 0.0, 31.0));
  return (r5 << 11u) | (g6 << 5u) | b5;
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

// Shared staging for 8 bricks x 8 child octants per 64-thread workgroup (10,752 B < 16 KiB WebGPU minimum).
// Eliminates per-thread array<BrickMipData, 8> local-memory spills (3,856 B -> 0 B) and runs child octants in parallel (#2855).
var<workgroup> shFaceColOp: array<vec4f, 384>;
var<workgroup> shFaceEmi: array<f32, 384>;
// shMeta0: (baseRough, solidWeight, recessContrast, emissiveEnergy)
var<workgroup> shMeta0: array<vec4f, 64>;
// shMeta1: (axisArea.xyz, validFlag)
var<workgroup> shMeta1: array<vec4f, 64>;
// shMeta2: (emissiveTint.xyz, 0.0)
var<workgroup> shMeta2: array<vec4f, 64>;

fn mipOpenIn12(a: u32, b: u32, c: u32, d: u32, e: u32, f: u32) -> u32 {
  let x0 = a ^ b; let y0 = a & b;
  let x1 = c ^ d; let y1 = c & d;
  let x2 = e ^ f; let y2 = e & f;
  let b0 = x0 ^ x1 ^ x2;
  let k1 = (x0 & x1) | (x2 & (x0 ^ x1));
  let p01 = y0 | y1; let q01 = y0 & y1;
  let p23 = y2 | k1; let q23 = y2 & k1;
  let any1 = p01 | p23;
  let ge2 = q01 | q23 | (p01 & p23);
  let eq1 = any1 & ~ge2;
  return (b0 & ~any1) | (~b0 & eq1);
}

fn mipBrickGeometry(occLo: u32, occHi: u32) -> vec4f {
  let pxLo = (occLo & 0x77777777u) & ~(occLo >> 1u);
  let pxHi = (occHi & 0x77777777u) & ~(occHi >> 1u);
  let nxLo = (occLo & 0xeeeeeeeeu) & ~(occLo << 1u);
  let nxHi = (occHi & 0xeeeeeeeeu) & ~(occHi << 1u);
  let pzLo = (occLo & 0x0fff0fffu) & ~(occLo >> 4u);
  let pzHi = (occHi & 0x0fff0fffu) & ~(occHi >> 4u);
  let nzLo = (occLo & 0xfff0fff0u) & ~(occLo << 4u);
  let nzHi = (occHi & 0xfff0fff0u) & ~(occHi << 4u);
  let pyLo = occLo & ~((occLo >> 16u) | (occHi << 16u));
  let pyHi = (occHi & 0x0000ffffu) & ~(occHi >> 16u);
  let nyLo = (occLo & 0xffff0000u) & ~(occLo << 16u);
  let nyHi = occHi & ~((occLo >> 16u) | (occHi << 16u));
  let ax = f32(countOneBits(pxLo) + countOneBits(pxHi) + countOneBits(nxLo) + countOneBits(nxHi));
  let ay = f32(countOneBits(pyLo) + countOneBits(pyHi) + countOneBits(nyLo) + countOneBits(nyHi));
  let az = f32(countOneBits(pzLo) + countOneBits(pzHi) + countOneBits(nzLo) + countOneBits(nzHi));
  let rLo = mipOpenIn12(pxLo, nxLo, pyLo, nyLo, pzLo, nzLo) & 0x6ff66ff6u;
  let rHi = mipOpenIn12(pxHi, nxHi, pyHi, nyHi, pzHi, nzHi) & 0x6ff66ff6u;
  let recessCount = f32(countOneBits(rLo) + countOneBits(rHi));
  return vec4f(ax, ay, az, recessCount);
}

fn shStoreUniformKind(s: u32, rawRoot: u32) {
  let kind = rawRoot & 65535u;
  if ((kind & 15u) == 0u) {
    shMeta1[s] = vec4f(0.0);
    return;
  }
  let attr = pagedUniform(kind);
  let cLin = dirMipDecodeRgb565(attr & 65535u);
  let r = pagedRoughness(attr);
  let eVal = f32((attr >> 27u) & 7u) * (4.0 / 7.0);
  let a = voxelAlpha(attr);
  let op = 1.0 - pow(1.0 - a, 4.0);
  let fBase = s * 6u;
  for (var f = 0u; f < 6u; f++) {
    shFaceColOp[fBase + f] = vec4f(cLin, op);
    shFaceEmi[fBase + f] = eVal;
  }
  shMeta0[s] = vec4f(r, 64.0, 0.0, eVal);
  shMeta1[s] = vec4f(0.0, 0.0, 0.0, 1.0);
  shMeta2[s] = vec4f(select(vec3f(0.0), cLin, eVal > 0.01), 0.0);
}

fn shLoadCachedBrickMip(s: u32, sx: i32, sy: i32, sz: i32, brickId: u32, level: u32) -> bool {
  if (params.slotCount < 16u || level == 0u || level > 5u || !dirMipInCoordRange(sx, sy, sz)) {
    shMeta1[s] = vec4f(0.0);
    return false;
  }
  let slot = dirMipSlot(sx, sy, sz, brickId, level, params.slotCount);
  let base = params.mipBase + slot * DIR_MIP_STRIDE;
  if (pool[base] != dirMipTag0(sx, sy, level) || pool[base + 1u] != dirMipTag1(sz, brickId, params.stageEpoch)) {
    shMeta1[s] = vec4f(0.0);
    return false;
  }
  let fBase = s * 6u;
  var maxE = 0.0;
  for (var f = 0u; f < 6u; f++) {
    let w = pool[base + 2u + f];
    let fCol = dirMipDecodeRgb565(w & 65535u);
    let fOp = f32((w >> 16u) & 255u) * (1.0 / 255.0);
    let fEmi = f32((w >> 24u) & 255u) * (4.0 / 255.0);
    shFaceColOp[fBase + f] = vec4f(fCol, fOp);
    shFaceEmi[fBase + f] = fEmi;
    maxE = max(maxE, fEmi);
  }
  let w8 = pool[base + 8u];
  let emiTint = dirMipDecodeRgb565(w8 & 65535u);
  let recess = f32((w8 >> 28u) & 15u) * (1.0 / 15.0);
  let w9 = pool[base + 9u];
  let baseRough = clamp(0.045 + f32(w9 & 255u) * (0.955 / 255.0), 0.045, 1.0);
  let totalAxis = max(bitcast<f32>(pool[base + 10u]), 0.0);
  let axFrac = vec3f(
    f32((w9 >> 8u) & 255u) * (1.0 / 255.0),
    f32((w9 >> 16u) & 255u) * (1.0 / 255.0),
    f32((w9 >> 24u) & 255u) * (1.0 / 255.0),
  );
  let solidWeight = max(bitcast<f32>(pool[base + 11u]), 1.0);
  shMeta0[s] = vec4f(baseRough, solidWeight, recess, maxE);
  shMeta1[s] = vec4f(axFrac * totalAxis, 1.0);
  shMeta2[s] = vec4f(emiTint, 0.0);
  return true;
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

fn shStoreUniformAxisFaces(fBase: u32, f0: u32, cLin: vec3f, cols: f32, eVal: f32) {
  let op = clamp(cols * (1.0 / 16.0), 0.0, 1.0);
  let col = select(vec3f(0.0), cLin, cols > 0.0);
  let frac = cols * (1.0 / 16.0);
  let emi = select(0.0, clamp(mix(eVal * frac, eVal * sqrt(frac), 0.72), 0.0, 4.0), eVal > 0.01 && cols > 0.0);
  shFaceColOp[fBase + f0] = vec4f(col, op);
  shFaceEmi[fBase + f0] = emi;
  shFaceColOp[fBase + f0 + 1u] = vec4f(col, op);
  shFaceEmi[fBase + f0 + 1u] = emi;
}

// Integrates one 4x4x4 brick directly into workgroup shared slot \`s\` (zero local-memory struct arrays).
fn shIntegrateBrick4x4x4(s: u32, brickAddr: u32) {
  let occLo = pool[brickAddr + 0u];
  let occHi = pool[brickAddr + 1u];
  if ((occLo | occHi) == 0u) {
    shMeta1[s] = vec4f(0.0);
    return;
  }
  let fBase = s * 6u;
  let geom = mipBrickGeometry(occLo, occHi);
  let solidCount = f32(countOneBits(occLo) + countOneBits(occHi));
  let fillFrac = solidCount * (1.0 / 64.0);
  let recess = clamp((geom.w / max(solidCount, 1.0)) * (1.0 - fillFrac * 0.65) * 1.6, 0.0, 1.0);

  let mode = pool[brickAddr + 2u] >> 28u;
  if (mode == 0u) {
    // Fast path for single-attribute bricks (majority of L0 bricks): 1 decode, bitwise face coverage.
    let attr = pool[brickAddr + 4u];
    let cLin = dirMipDecodeRgb565(attr & 65535u);
    let a = voxelAlpha(attr);
    let eVal = f32((attr >> 27u) & 7u) * (4.0 / 7.0);
    let rough = pagedRoughness(attr);
    if (a >= 0.999) {
      let xMaskLo = (occLo | (occLo >> 1u) | (occLo >> 2u) | (occLo >> 3u)) & 0x11111111u;
      let xMaskHi = (occHi | (occHi >> 1u) | (occHi >> 2u) | (occHi >> 3u)) & 0x11111111u;
      let xCols = f32(countOneBits(xMaskLo) + countOneBits(xMaskHi));
      let yMask = (occLo | (occLo >> 16u) | occHi | (occHi >> 16u)) & 0xffffu;
      let yCols = f32(countOneBits(yMask));
      let zMaskLo = (occLo | (occLo >> 4u) | (occLo >> 8u) | (occLo >> 12u)) & 0x000f000fu;
      let zMaskHi = (occHi | (occHi >> 4u) | (occHi >> 8u) | (occHi >> 12u)) & 0x000f000fu;
      let zCols = f32(countOneBits(zMaskLo) + countOneBits(zMaskHi));
      shStoreUniformAxisFaces(fBase, 0u, cLin, xCols, eVal);
      shStoreUniformAxisFaces(fBase, 2u, cLin, yCols, eVal);
      shStoreUniformAxisFaces(fBase, 4u, cLin, zCols, eVal);
    } else {
      let omA = 1.0 - a;
      let invA = 1.0 / a;
      for (var axis = 0u; axis < 3u; axis++) {
        var sumOp = 0.0;
        var sumEmi = 0.0;
        var maxEmi = 0.0;
        var emiCols = 0.0;
        for (var v = 0u; v < 4u; v++) {
          for (var u = 0u; u < 4u; u++) {
            var cnt = 0u;
            if (axis == 0u) {
              let word = select(occLo, occHi, v >= 2u);
              cnt = countOneBits((word >> ((u * 4u) + (v & 1u) * 16u)) & 15u);
            } else if (axis == 1u) {
              let sh = u + v * 4u;
              cnt = ((occLo >> sh) & 1u) + ((occLo >> (sh + 16u)) & 1u) + ((occHi >> sh) & 1u) + ((occHi >> (sh + 16u)) & 1u);
            } else {
              let word = select(occLo, occHi, v >= 2u);
              let sh = u + (v & 1u) * 16u;
              cnt = ((word >> sh) & 1u) + ((word >> (sh + 4u)) & 1u) + ((word >> (sh + 8u)) & 1u) + ((word >> (sh + 12u)) & 1u);
            }
            if (cnt != 0u) {
              let opAcc = 1.0 - pow(omA, f32(cnt));
              let emiAcc = eVal * opAcc * invA;
              sumOp += opAcc;
              sumEmi += emiAcc;
              if (emiAcc > 0.01) {
                maxEmi = max(maxEmi, emiAcc);
                emiCols += 1.0;
              }
            }
          }
        }
        let avgOp = clamp(sumOp * (1.0 / 16.0), 0.0, 1.0);
        let col = select(vec3f(0.0), cLin, sumOp > 1e-5);
        let meanEmi = sumEmi * (1.0 / 16.0);
        let fracEmi = emiCols * (1.0 / 16.0);
        let fEmi = select(0.0, clamp(mix(meanEmi, maxEmi * sqrt(fracEmi), 0.72), 0.0, 4.0), emiCols > 0.0);
        let f0 = axis * 2u;
        shFaceColOp[fBase + f0] = vec4f(col, avgOp);
        shFaceEmi[fBase + f0] = fEmi;
        shFaceColOp[fBase + f0 + 1u] = vec4f(col, avgOp);
        shFaceEmi[fBase + f0 + 1u] = fEmi;
      }
    }
    shMeta0[s] = vec4f(rough, max(solidCount, 1.0), recess, select(0.0, eVal, eVal > 0.01));
    shMeta1[s] = vec4f(geom.xyz, 1.0);
    shMeta2[s] = vec4f(select(vec3f(0.0), cLin, eVal > 0.01), 0.0);
    return;
  }

  // 1. Directional 6-face front-to-back column integration (16 columns per face, Crassin 2011).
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
          let cLin = dirMipDecodeRgb565(attr & 65535u);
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
    let fCol = select(vec3f(0.0), sumCol / max(sumOp, 1e-5), sumOp > 1e-5);
    let meanEmi = sumEmi * (1.0 / 16.0);
    let fracEmi = emiCols * (1.0 / 16.0);
    let fEmi = select(0.0, clamp(mix(meanEmi, maxEmi * sqrt(fracEmi), 0.72), 0.0, 4.0), emiCols > 0.0);
    shFaceColOp[fBase + f] = vec4f(fCol, clamp(avgOp, 0.0, 1.0));
    shFaceEmi[fBase + f] = fEmi;
  }

  // 2. Base roughness and undiluted emissive chromaticity/energy across occupied voxels.
  var roughSum = 0.0;
  var emiColorSum = vec3f(0.0);
  var emiWeightSum = 0.0;
  for (var half = 0u; half < 2u; half++) {
    var rem = select(occLo, occHi, half == 1u);
    while (rem != 0u) {
      let b32 = countTrailingZeros(rem);
      rem &= rem - 1u;
      let bit = b32 + half * 32u;
      let attr = pagedAttr(brickAddr, bit);
      roughSum += pagedRoughness(attr);
      let eVal = f32((attr >> 27u) & 7u) * (4.0 / 7.0);
      if (eVal > 0.01) {
        let eCol = dirMipDecodeRgb565(attr & 65535u);
        emiColorSum += eCol * eVal;
        emiWeightSum += eVal;
      }
    }
  }
  let baseRough = roughSum / max(solidCount, 1.0);
  let emiTint = select(vec3f(0.0), emiColorSum / max(emiWeightSum, 1e-5), emiWeightSum > 1e-5);
  shMeta0[s] = vec4f(baseRough, max(solidCount, 1.0), recess, emiWeightSum / max(solidCount, 1.0));
  shMeta1[s] = vec4f(geom.xyz, 1.0);
  shMeta2[s] = vec4f(emiTint, 0.0);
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

fn writeMipMeta(base: u32, sx: i32, sy: i32, sz: i32, brickId: u32, level: u32, baseRough: f32, axisArea: vec3f, solidWeight: f32, recessContrast: f32, emiTint: vec3f) {
  let conc = sggxConcFromAxisArea(axisArea);
  let sggxRough = sggxBroadenRoughness(baseRough, conc);
  let emiRgb = packRgb565Linear(emiTint);
  let r8 = u32(clamp(round(((sggxRough - 0.045) / 0.955) * 255.0), 0.0, 255.0));
  let c4 = u32(clamp(round(conc * 15.0), 0.0, 15.0));
  let rc4 = u32(clamp(round(recessContrast * 15.0), 0.0, 15.0));
  pool[base + 8u] = emiRgb | (r8 << 16u) | (c4 << 24u) | (rc4 << 28u);

  let br8 = u32(clamp(round(((baseRough - 0.045) / 0.955) * 255.0), 0.0, 255.0));
  let totalAxis = axisArea.x + axisArea.y + axisArea.z;
  let invAxis = select(0.0, 1.0 / totalAxis, totalAxis > 1e-5);
  let px8 = u32(clamp(round(axisArea.x * invAxis * 255.0), 0.0, 255.0));
  let py8 = u32(clamp(round(axisArea.y * invAxis * 255.0), 0.0, 255.0));
  let pz8 = u32(clamp(round(axisArea.z * invAxis * 255.0), 0.0, 255.0));
  pool[base + 9u] = br8 | (px8 << 8u) | (py8 << 16u) | (pz8 << 24u);
  pool[base + 10u] = bitcast<u32>(totalAxis);
  pool[base + 11u] = bitcast<u32>(max(solidWeight, 1.0));
  pool[base + 1u] = dirMipTag1(sz, brickId, params.stageEpoch);
  pool[base + 0u] = dirMipTag0(sx, sy, level);
}

fn writeBrickMipFromSh(slot: u32, sx: i32, sy: i32, sz: i32, brickId: u32, level: u32, s: u32) {
  let base = params.mipBase + slot * DIR_MIP_STRIDE;
  let fBase = s * 6u;
  for (var f = 0u; f < 6u; f++) {
    let co = shFaceColOp[fBase + f];
    pool[base + 2u + f] = mipPackFace(co.rgb, co.a, shFaceEmi[fBase + f]);
  }
  let m0 = shMeta0[s];
  let m1 = shMeta1[s];
  let m2 = shMeta2[s];
  writeMipMeta(base, sx, sy, sz, brickId, level, m0.x, m1.xyz, m0.y, m0.z, m2.xyz);
}

fn combineAndWriteOctants(slot: u32, sx: i32, sy: i32, sz: i32, brickId: u32, level: u32, brickBase: u32) {
  var validCount = 0.0;
  var baseRoughSum = 0.0;
  var solidSum = 0.0;
  var axisAreaSum = vec3f(0.0);
  var recessSum = 0.0;
  var emiTintSum = vec3f(0.0);
  var emiWeightSum = 0.0;

  for (var i = 0u; i < 8u; i++) {
    let si = brickBase + i;
    let m1 = shMeta1[si];
    if (m1.w < 0.5) {
      continue;
    }
    let m0 = shMeta0[si];
    validCount += 1.0;
    let sw = max(m0.y, 1.0);
    baseRoughSum += m0.x * sw;
    solidSum += sw;
    axisAreaSum += m1.xyz;
    recessSum += m0.z;
    if (m0.w > 0.005) {
      emiTintSum += shMeta2[si].xyz * m0.w;
      emiWeightSum += m0.w;
    }
  }
  if (validCount < 0.5) {
    return;
  }

  let base = params.mipBase + slot * DIR_MIP_STRIDE;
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
      let sf = brickBase + frontIdx;
      let sb = brickBase + backIdx;
      let fValid = shMeta1[sf].w > 0.5;
      let bValid = shMeta1[sb].w > 0.5;
      let cfCO = shFaceColOp[sf * 6u + f];
      let cbCO = shFaceColOp[sb * 6u + f];
      let opF = select(0.0, cfCO.a, fValid);
      let opB = select(0.0, cbCO.a, bValid);
      let cF = select(vec3f(0.0), cfCO.rgb, fValid);
      let cB = select(vec3f(0.0), cbCO.rgb, bValid);
      let eF = select(0.0, shFaceEmi[sf * 6u + f], fValid);
      let eB = select(0.0, shFaceEmi[sb * 6u + f], bValid);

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
    let outCol = select(vec3f(0.0), colSum / max(opSum, 1e-5), opSum > 1e-5);
    let outOp = clamp(opSum * 0.25, 0.0, 1.0);
    let meanE = emiSum * 0.25;
    let fracE = emiCols * 0.25;
    let outEmi = select(0.0, clamp(mix(meanE, emiMax * sqrt(fracE), 0.72), 0.0, 4.0), emiCols > 0.0);
    pool[base + 2u + f] = mipPackFace(outCol, outOp, outEmi);
  }

  let avgBaseRough = baseRoughSum / max(solidSum, 1.0);
  let recess = clamp(recessSum / validCount, 0.0, 1.0);
  let emiTint = select(vec3f(0.0), emiTintSum / max(emiWeightSum, 1e-5), emiWeightSum > 1e-5);
  writeMipMeta(base, sx, sy, sz, brickId, level, avgBaseRough, axisAreaSum, solidSum, recess, emiTint);
}

// Pass A: invalidate any cached slots in this level's slice belonging to evicted/air/uniform/rebuilt sectors,
// and clear the level's atomic claim slots before Pass B.
@compute @workgroup_size(64, 1, 1)
fn cs_invalidate_mip_slots(@builtin(global_invocation_id) gid: vec3u) {
  let lvCount = dirMipLevelCount(params.slotCount, params.level);
  if (gid.x >= lvCount) {
    return;
  }
  let slot = dirMipLevelBase(params.slotCount, params.level) + gid.x;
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
    if (t0 == dirMipTag0(inv.sx, inv.sy, inv.level) && slotSz == (bitcast<u32>(inv.sz) & 0x3ffffu)) {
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
  if (!dirMipInCoordRange(job.sx, job.sy, job.sz)) {
    return;
  }
  let brickAddr = resolveBrickAddr(job.root, mid, loc);
  if (brickAddr == 0u) {
    return;
  }
  let brickId = (mid << 6u) | loc;
  let slot = dirMipSlot(job.sx, job.sy, job.sz, brickId, job.level, params.slotCount);
  let token = ((jobLocal << 12u) | brickId) + 1u;
  atomicMax(&claims[slot], token);
}

// Pass C: 8 threads per coarse brick evaluate child octants in parallel into workgroup memory (zero lmem spills),
// then lane 0 of each 8-thread group reduces the octants (or integrates brickAddr fallback) and publishes 12 words.
@compute @workgroup_size(64, 1, 1)
fn cs_write_mip_slots(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let lidx = lid.x;
  let octO = lidx & 7u;
  let brickBase = lidx & 56u;
  let jobLocal = wid.x >> 3u;
  let loc = ((wid.x & 7u) << 3u) | (lidx >> 3u);
  let mid = wid.y;

  shMeta1[lidx] = vec4f(0.0);

  var isOwner = false;
  var brickAddr = 0u;
  var brickId = 0u;
  var slot = 0u;
  var job: CascadeSectorJob;

  if (jobLocal < params.buildCount && mid < 64u) {
    job = jobs[params.buildOffset + jobLocal];
    if (dirMipInCoordRange(job.sx, job.sy, job.sz)) {
      brickAddr = resolveBrickAddr(job.root, mid, loc);
      if (brickAddr != 0u) {
        brickId = (mid << 6u) | loc;
        slot = dirMipSlot(job.sx, job.sy, job.sz, brickId, job.level, params.slotCount);
        let token = ((jobLocal << 12u) | brickId) + 1u;
        isOwner = atomicLoad(&claims[slot]) == token;
      }
    }
  }

  if (isOwner) {
    let mPos = mipXyzOf(mid);
    let lPos = mipXyzOf(loc);
    let bPos = mPos * 4u + lPos;
    let oct = bPos >> vec3u(3u);
    let octIdx = oct.x + 2u * oct.z + 4u * oct.y;
    let cRoot = childRootOf(job, octIdx);
    if (cRoot != 0u) {
      if ((cRoot & UNIFORM) != 0u) {
        shStoreUniformKind(lidx, cRoot);
      } else {
        let childBase = (bPos & vec3u(7u)) * 2u;
        let csx = (job.sx << 1u) + i32(oct.x);
        let csy = (job.sy << 1u) + i32(oct.y);
        let csz = (job.sz << 1u) + i32(oct.z);
        let cbPos = childBase + vec3u(octO & 1u, (octO >> 2u) & 1u, (octO >> 1u) & 1u);
        let cMid = mipBitOf(cbPos.x >> 2u, cbPos.y >> 2u, cbPos.z >> 2u);
        let cLoc = mipBitOf(cbPos.x & 3u, cbPos.y & 3u, cbPos.z & 3u);
        let cBrickId = (cMid << 6u) | cLoc;
        let cAddr = resolveBrickAddr(cRoot, cMid, cLoc);
        if (cAddr != 0u) {
          if (job.level == 1u) {
            shIntegrateBrick4x4x4(lidx, cAddr);
          } else if (!shLoadCachedBrickMip(lidx, csx, csy, csz, cBrickId, job.level - 1u)) {
            shIntegrateBrick4x4x4(lidx, cAddr);
          }
        }
      }
    }
  }

  workgroupBarrier();

  if (isOwner && octO == 0u) {
    var anyChild = false;
    for (var i = 0u; i < 8u; i++) {
      if (shMeta1[brickBase + i].w > 0.5) {
        anyChild = true;
        break;
      }
    }
    if (anyChild) {
      combineAndWriteOctants(slot, job.sx, job.sy, job.sz, brickId, job.level, brickBase);
    } else {
      shIntegrateBrick4x4x4(lidx, brickAddr);
      if (shMeta1[lidx].w > 0.5) {
        writeBrickMipFromSh(slot, job.sx, job.sy, job.sz, brickId, job.level, lidx);
      }
    }
  }
}
`
