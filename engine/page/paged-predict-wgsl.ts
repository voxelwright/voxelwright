// #1765: Deterministic WGSL compute shaders for resident-L0 subtractive GPU blast prediction,
// confirmed-brick snapshot overlay recording, L0 -> L1 -> L2 conservative dirty propagation,
// and atomic fail-closed topBuffer publication.
//
// Zero runtime-interpolated numbers so WebKit/Dawn cache keys remain 100% deterministic (#1610).
// Pure brick-relative i32/u32 blast arithmetic matches `engine/core/src/scratch.rs::blast_hits_i32`
// bit-for-bit across all 16 material classes and all 5 AttrPool encoding tiers.

export const PAGED_PREDICT_WGSL = /* wgsl */ `
const UNIFORM: u32 = 0x80000000u;
const UNREADY: u32 = 0x80000000u;
const PAGED: u32 = 0x40000000u;
const TRANSLUCENT: u32 = 0x10000000u;
const INDIRECT: u32 = 0x00080000u;
const TABLES_OFF: u32 = 260u;
const ROOT_WORDS: u32 = 324u;
const BLAST_I32_MAX_RADIUS: i32 = 8192;

struct PredictParams {
  centre: vec3i,
  radius: i32,
  seed: u32,
  intentSeq: u32,
  confirmedRev: u32,
  sectorCount: u32,
  scratchBase: u32,
  scratchLimit: u32,
  overlayLimit: u32,
  workOffset: u32,
  parentCount: u32,
  totalCommitCount: u32,
  pad0: u32,
  pad1: u32,
}

struct SectorWork {
  sx: i32,
  sy: i32,
  sz: i32,
  level: u32,
  slotWordOff: u32,
  supWordOff: u32,
  supBit: u32,
  confirmedRoot: u32,
  currentRoot: u32,
  changed: u32,
  pad0: u32,
  pad1: u32,
  childIdx0: vec4i,
  childIdx1: vec4i,
  // 4096-bit dirty-brick bitmask (64 mids x 64 bricks) matching Rust cascade.rs:61-66 (#1765).
  dirtyBricks: array<u32, 128>,
}

struct OverlayEntry {
  sx: i32,
  sy: i32,
  sz: i32,
  brickId: u32,
  confirmedOccLo: u32,
  confirmedOccHi: u32,
  confirmedAddr: u32,
  confirmedRev: u32,
}

struct OverlayBuffer {
  cursor: atomic<u32>,
  overlayCount: atomic<u32>,
  overflow: atomic<u32>,
  touchedBricks: atomic<u32>,
  entries: array<OverlayEntry>,
}

@group(0) @binding(0) var<uniform> params: PredictParams;
@group(0) @binding(1) var<storage, read_write> pool: array<u32>;
@group(0) @binding(2) var<storage, read_write> work: array<SectorWork>;
@group(0) @binding(3) var<storage, read_write> overlay: OverlayBuffer;
@group(0) @binding(4) var<storage, read_write> top: array<atomic<u32>>;

var<workgroup> wgMidOccLo: array<u32, 64>;
var<workgroup> wgMidOccHi: array<u32, 64>;
var<workgroup> wgMidChild: array<u32, 64>;
var<workgroup> wgMidInfo: array<u32, 64>;
var<workgroup> wgMidTable: array<u32, 64>;
var<workgroup> wgAnyChanged: atomic<u32>;
var<workgroup> wgUniBrick: u32;
var<workgroup> wgUniTable: u32;
var<workgroup> wgUniMeta: u32;

fn hasBit(lo: u32, hi: u32, bit: u32) -> bool {
  return ((select(lo, hi, bit >= 32u) >> (bit & 31u)) & 1u) != 0u;
}

fn bitRank(lo: u32, hi: u32, bit: u32) -> u32 {
  let mask = (1u << (bit & 31u)) - 1u;
  if (bit >= 32u) {
    return countOneBits(lo) + countOneBits(hi & mask);
  }
  return countOneBits(lo & mask);
}

fn xyzOf(i: u32) -> vec3u {
  return vec3u(i & 3u, (i >> 4u) & 3u, (i >> 2u) & 3u);
}

fn allocScratch(count: u32) -> u32 {
  // Always align scratch allocations to 4 words (16 bytes) so (sideAddr >> 2u) never loses bits (#1765).
  let aligned = (count + 3u) & ~3u;
  let off = atomicAdd(&overlay.cursor, aligned);
  if (off + aligned > params.scratchLimit) {
    atomicStore(&overlay.overflow, 1u);
    return 0u;
  }
  return params.scratchBase + off;
}

fn recordSnapshot(sx: i32, sy: i32, sz: i32, brickId: u32, occLo: u32, occHi: u32, confirmedAddr: u32) {
  atomicAdd(&overlay.touchedBricks, 1u);
  if (confirmedAddr >= params.scratchBase) { return; }
  let idx = atomicAdd(&overlay.overlayCount, 1u);
  if (idx < params.overlayLimit) {
    overlay.entries[idx] = OverlayEntry(sx, sy, sz, brickId, occLo, occHi, confirmedAddr, params.confirmedRev);
  } else {
    atomicStore(&overlay.overflow, 1u);
  }
}

fn pagedUniformAttr(kind: u32) -> u32 {
  let idx = (kind & 15u) | ((kind >> 4u) & 0xff0u) | ((kind & 128u) << 5u);
  return pool[16384u + idx] | ((kind & 16u) << 26u);
}

fn pagedSpecial(kind: u32) -> u32 {
  let mat = kind & 15u;
  let col = (kind >> 8u) & 255u;
  let win = select(0u, col, mat == 11u && col >= 242u);
  let chg = select(0u, 1u << 29u, (kind & 32u) != 0u);
  let pol = select(0u, 1u << 28u, (kind & 128u) != 0u);
  return win | chg | pol;
}

fn pagedBrickFlags(kind: u32) -> u32 {
  let mat = kind & 15u;
  let trans = mat == 11u || mat == 5u || mat == 15u || mat == 13u;
  return PAGED | select(0u, TRANSLUCENT, trans);
}

// Resolves the exact 4-bit physical material class (0..15) per voxel across all 5 AttrPool tiers.
fn pagedVoxelMat(node: u32, bit: u32) -> u32 {
  let refWord = pool[node + 2u];
  let mode = refWord >> 28u;
  let base = refWord & 0x0fffffffu;
  var attr: u32;
  switch (mode) {
    case 0u: {
      attr = pool[node + 4u];
    }
    case 1u: {
      let indices = pool[base + 4u + (bit >> 4u)];
      attr = pool[base + ((indices >> ((bit & 15u) * 2u)) & 3u)];
    }
    case 2u: {
      let indices = pool[base + 16u + (bit >> 3u)];
      attr = pool[base + ((indices >> ((bit & 7u) * 4u)) & 15u)];
    }
    case 4u: {
      // Endpoint blocks store common upper 16 bits (including 4-bit material class) in base + 1.
      attr = pool[base + 1u];
    }
    default: {
      attr = pool[base + bit];
    }
  }
  return (attr >> 16u) & 15u;
}

// Exact bit-for-bit mirror of engine/core/src/hash.rs::hash + hash3.
fn blastHash(x: i32, z: i32, seed: u32) -> u32 {
  var h = (bitcast<u32>(x) * 73856093u) ^ (bitcast<u32>(z) * 83492791u) ^ (seed * 2654435761u);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  return h ^ (h >> 15u);
}

fn blastHash3(x: i32, y: i32, z: i32, seed: u32) -> u32 {
  let yu = bitcast<u32>(y);
  let ymul = bitcast<i32>(yu * 19349663u);
  let yrot = (yu << 13u) | (yu >> 19u);
  return blastHash(x ^ ymul, z, seed ^ yrot);
}

// Exact bit-for-bit mirror of engine/core/src/kinds.rs::gives + crumbles.
fn blastGives(m: u32) -> i32 {
  switch (m & 15u) {
    case 11u: { return 44; }
    case 13u: { return 28; }
    case 5u: { return 24; }
    case 9u, 10u, 15u: { return 18; }
    case 6u: { return 13; }
    case 7u: { return 11; }
    case 2u: { return 7; }
    case 12u: { return 4; }
    default: { return 16; }
  }
}

fn blastCrumbles(m: u32) -> i32 {
  switch (m & 15u) {
    case 5u, 11u, 12u: { return 0; }
    case 10u, 15u: { return 2; }
    default: { return 4; }
  }
}

fn blastMaxReachI32(r: i32) -> i32 {
  return select(0, (r * 44) / 16 + 1, r > 0);
}

// Exact bit-for-bit mirror of engine/core/src/scratch.rs::blast_hits_i32.
fn blastHitsI32(brickOrigin: vec3i, local: vec3i, mat: u32, rel: vec3i, r: i32, seed: u32) -> bool {
  if (r <= 0 || r > BLAST_I32_MAX_RADIUS) { return false; }
  let g = blastGives(mat);
  if (g <= 0) { return false; }
  let d = rel + local;
  let maxReach = blastMaxReachI32(r);
  if (any(d < vec3i(-maxReach)) || any(d > vec3i(maxReach))) { return false; }
  let d2 = d.x * d.x + d.y * d.y + d.z * d.z;
  let h = (brickOrigin >> vec3u(1u)) + (local >> vec3u(1u));
  let lump = i32(blastHash3(h.x, h.y, h.z, seed) & 15u) - 8;
  let factor = g * 8 + blastCrumbles(mat) * lump;
  if (factor <= 0) { return false; }
  let outR = (r * factor) >> 7u;
  return outR > 0 && d2 <= outR * outR;
}

// Returns vec2u(packedBounds12, faceMask6) matching tree::bounds_from_mask + sector.rs.
fn boundsAndFaces(occLo: u32, occHi: u32) -> vec2u {
  let y0 = (occLo & 0xffffu) != 0u;
  let y1 = (occLo >> 16u) != 0u;
  let y2 = (occHi & 0xffffu) != 0u;
  let y3 = (occHi >> 16u) != 0u;
  let loY = select(select(select(3u, 2u, y2), 1u, y1), 0u, y0);
  let hiY = select(select(select(0u, 1u, y1), 2u, y2), 3u, y3);

  let mz = (occLo | (occLo >> 16u) | occHi | (occHi >> 16u)) & 0xffffu;
  let z0 = (mz & 0x000fu) != 0u;
  let z1 = (mz & 0x00f0u) != 0u;
  let z2 = (mz & 0x0f00u) != 0u;
  let z3 = (mz & 0xf000u) != 0u;
  let loZ = select(select(select(3u, 2u, z2), 1u, z1), 0u, z0);
  let hiZ = select(select(select(0u, 1u, z1), 2u, z2), 3u, z3);

  let mx = (mz | (mz >> 4u) | (mz >> 8u) | (mz >> 12u)) & 0xfu;
  let x0 = (mx & 1u) != 0u;
  let x1 = (mx & 2u) != 0u;
  let x2 = (mx & 4u) != 0u;
  let x3 = (mx & 8u) != 0u;
  let loX = select(select(select(3u, 2u, x2), 1u, x1), 0u, x0);
  let hiX = select(select(select(0u, 1u, x1), 2u, x2), 3u, x3);

  let bounds = loX | (loY << 2u) | (loZ << 4u) | (hiX << 6u) | (hiY << 8u) | (hiZ << 10u);
  let faces = u32(loX == 0u) | (u32(hiX == 3u) << 1u)
    | (u32(loY == 0u) << 2u) | (u32(hiY == 3u) << 3u)
    | (u32(loZ == 0u) << 4u) | (u32(hiZ == 3u) << 5u);
  return vec2u(bounds, faces);
}

fn brickCarveMask(brickOrigin: vec3i, node: u32, occLo: u32, occHi: u32, isUniformSec: bool, uniMat: u32) -> vec2u {
  let maxReach = blastMaxReachI32(params.radius);
  let rel = brickOrigin - params.centre;
  if (any(rel < vec3i(-maxReach - 3)) || any(rel > vec3i(maxReach))) {
    return vec2u(0u, 0u);
  }
  var cLo = 0u;
  var cHi = 0u;
  var remLo = occLo;
  while (remLo != 0u) {
    let bit = countTrailingZeros(remLo);
    remLo &= remLo - 1u;
    let local = vec3i(i32(bit & 3u), i32((bit >> 4u) & 3u), i32((bit >> 2u) & 3u));
    let mat = select(pagedVoxelMat(node, bit), uniMat, isUniformSec);
    if (blastHitsI32(brickOrigin, local, mat, rel, params.radius, params.seed)) {
      cLo |= 1u << bit;
    }
  }
  var remHi = occHi;
  while (remHi != 0u) {
    let b32 = countTrailingZeros(remHi);
    remHi &= remHi - 1u;
    let bit = b32 + 32u;
    let local = vec3i(i32(bit & 3u), i32((bit >> 4u) & 3u), i32((bit >> 2u) & 3u));
    let mat = select(pagedVoxelMat(node, bit), uniMat, isUniformSec);
    if (blastHitsI32(brickOrigin, local, mat, rel, params.radius, params.seed)) {
      cHi |= 1u << b32;
    }
  }
  return vec2u(cLo, cHi);
}

fn writeClonedBrick(
  srcAddr: u32,
  newOccLo: u32,
  newOccHi: u32,
  isUniformSec: bool,
  uniMeta: u32,
  uniAttr: u32,
  uniSideFaces: u32,
) -> u32 {
  let dst = allocScratch(6u);
  if (dst == 0u) { return 0u; }
  let bf = boundsAndFaces(newOccLo, newOccHi);
  let oldMeta = select(pool[srcAddr + 3u], uniMeta, isUniformSec);
  let oldAttrRef = select(pool[srcAddr + 2u], 0u, isUniformSec);
  let oldMip = select(pool[srcAddr + 4u], uniAttr, isUniformSec);
  let oldSideFaces = select(pool[srcAddr + 5u], uniSideFaces, isUniformSec);
  let keepUni = (newOccLo == 0xffffffffu && newOccHi == 0xffffffffu);
  let flags = select(oldMeta & 0x7000ffffu, oldMeta & 0xf000ffffu, keepUni);
  let newMeta = flags | (bf.x << 16u);
  let newSideFaces = (oldSideFaces & 0x03ffffffu) | (bf.y << 26u);
  pool[dst + 0u] = newOccLo;
  pool[dst + 1u] = newOccHi;
  pool[dst + 2u] = oldAttrRef;
  pool[dst + 3u] = newMeta;
  pool[dst + 4u] = oldMip;
  pool[dst + 5u] = newSideFaces;
  return dst;
}

fn compactRootDirectory(secIdx: u32) {
  if (atomicLoad(&overlay.overflow) != 0u) { return; }
  var rootLo = 0u;
  var rootHi = 0u;
  var rLo = vec3u(15u);
  var rHi = vec3u(0u);
  var rootKind = 0u;
  var rootSame = true;
  var firstKind = 0u;
  var midCount = 0u;

  for (var mm = 0u; mm < 64u; mm++) {
    let mLo = wgMidOccLo[mm];
    let mHi = wgMidOccHi[mm];
    if ((mLo | mHi) == 0u) { continue; }
    if (mm < 32u) { rootLo |= 1u << mm; } else { rootHi |= 1u << (mm - 32u); }
    let info = wgMidInfo[mm];
    let child = wgMidChild[mm];
    let k = info & 0xffffu;
    if (midCount == 0u) { firstKind = k; rootKind = k; }
    rootSame = rootSame && (k == firstKind) && ((info & UNIFORM) != 0u);
    let orig = xyzOf(mm) * 4u;
    let mBoundsLo = vec3u((info >> 18u) & 3u, (info >> 22u) & 3u, (info >> 26u) & 3u);
    let mBoundsHi = vec3u((child >> 22u) & 3u, (child >> 26u) & 3u, (child >> 30u) & 3u);
    rLo = min(rLo, orig + mBoundsLo);
    rHi = max(rHi, orig + mBoundsHi);
    midCount++;
  }

  if ((rootLo | rootHi) == 0u) {
    work[secIdx].currentRoot = 0u;
    work[secIdx].changed = 1u;
    return;
  }

  let newDir = allocScratch(ROOT_WORDS);
  if (newDir == 0u) { return; }

  let packLo = rLo.x | (rLo.y << 4u) | (rLo.z << 8u);
  let packHi = rHi.x | (rHi.y << 4u) | (rHi.z << 8u);
  let isRootUni = rootSame && rootLo == 0xffffffffu && rootHi == 0xffffffffu;
  pool[newDir + 0u] = rootLo;
  pool[newDir + 1u] = rootHi;
  pool[newDir + 2u] = 4u | (packHi << 20u);
  pool[newDir + 3u] = rootKind | (packLo << 16u) | select(0u, UNIFORM, isRootUni);

  var dstMid = newDir + 4u;
  for (var mm = 0u; mm < 64u; mm++) {
    pool[newDir + TABLES_OFF + mm] = wgMidTable[mm];
    let mLo = wgMidOccLo[mm];
    let mHi = wgMidOccHi[mm];
    if ((mLo | mHi) == 0u) { continue; }
    pool[dstMid + 0u] = mLo;
    pool[dstMid + 1u] = mHi;
    pool[dstMid + 2u] = (wgMidChild[mm] & 0xfff00000u) | INDIRECT | (TABLES_OFF + mm);
    pool[dstMid + 3u] = wgMidInfo[mm];
    dstMid += 4u;
  }
  work[secIdx].currentRoot = newDir;
  work[secIdx].changed = 1u;
}

// Pass 1: Resident-L0 subtractive blast carve (1 workgroup per touched L0 sector, 64 threads = 64 mids).
// All workgroupBarrier() calls sit at top-level uniform control flow (Tint/Dawn/WebKit uniformity safe).
@compute @workgroup_size(64)
fn cs_predict_blast(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let secIdx = params.workOffset + wg.x;
  let m = lid.x;
  let inRange = secIdx < params.workOffset + params.sectorCount;
  var curRoot = 0u;
  var secSx = 0;
  var secSy = 0;
  var secSz = 0;
  if (inRange) {
    curRoot = work[secIdx].currentRoot;
    secSx = work[secIdx].sx;
    secSy = work[secIdx].sy;
    secSz = work[secIdx].sz;
  }
  let skip = !inRange || (curRoot == 0u) || (curRoot == UNREADY) || (atomicLoad(&overlay.overflow) != 0u);
  let isUniformSec = !skip && ((curRoot & UNIFORM) != 0u);
  let uniKind = curRoot & 0xffffu;

  if (m == 0u) {
    atomicStore(&wgAnyChanged, 0u);
    wgUniBrick = 0u;
    wgUniTable = 0u;
    wgUniMeta = 0u;
    if (isUniformSec) {
      let uniAttr = pagedUniformAttr(uniKind);
      let sp = pagedSpecial(uniKind);
      var sideAddr = 0u;
      if (sp != 0u) {
        sideAddr = allocScratch(66u);
        if (sideAddr != 0u) {
          pool[sideAddr + 0u] = 0xffffffffu;
          pool[sideAddr + 1u] = 0xffffffffu;
          for (var i = 0u; i < 64u; i++) {
            pool[sideAddr + 2u + i] = sp;
          }
        }
      }
      let bMeta = uniKind | (0xfc0u << 16u) | pagedBrickFlags(uniKind) | UNIFORM;
      let bAddr = allocScratch(6u);
      let tAddr = allocScratch(64u);
      if (bAddr != 0u && tAddr != 0u) {
        pool[bAddr + 0u] = 0xffffffffu;
        pool[bAddr + 1u] = 0xffffffffu;
        pool[bAddr + 2u] = 0u;
        pool[bAddr + 3u] = bMeta;
        pool[bAddr + 4u] = uniAttr;
        pool[bAddr + 5u] = ((sideAddr >> 2u) & 0x03ffffffu) | (63u << 26u);
        wgUniBrick = bAddr;
        wgUniTable = tAddr;
        wgUniMeta = bMeta;
      }
    }
  }
  storageBarrier();
  workgroupBarrier();

  let isActive = !skip && (atomicLoad(&overlay.overflow) == 0u) && (!isUniformSec || wgUniTable != 0u);
  if (isActive && isUniformSec) {
    pool[wgUniTable + m] = wgUniBrick;
  }
  storageBarrier();
  workgroupBarrier();

  wgMidOccLo[m] = 0u;
  wgMidOccHi[m] = 0u;
  wgMidChild[m] = 0u;
  wgMidInfo[m] = 0u;
  wgMidTable[m] = 0u;

  if (isActive) {
    let secOrigin = vec3i(secSx * 64, secSy * 64, secSz * 64);
    let mXyz = xyzOf(m);
    let midOrigin = secOrigin + vec3i(mXyz) * 16;
    let maxReach = blastMaxReachI32(params.radius);

    var midPresent = isUniformSec;
    var oldMidLo = 0xffffffffu;
    var oldMidHi = 0xffffffffu;
    var oldMidChild = (0xfffu << 20u) | INDIRECT | (TABLES_OFF + m);
    var oldMidInfo = uniKind | UNIFORM;
    var oldTable = wgUniTable;

    if (!isUniformSec) {
      let rootLo = pool[curRoot + 0u];
      let rootHi = pool[curRoot + 1u];
      midPresent = hasBit(rootLo, rootHi, m);
      if (midPresent) {
        let midNode = curRoot + (pool[curRoot + 2u] & 0xfffffu) + 4u * bitRank(rootLo, rootHi, m);
        oldMidLo = pool[midNode + 0u];
        oldMidHi = pool[midNode + 1u];
        oldMidChild = pool[midNode + 2u];
        oldMidInfo = pool[midNode + 3u];
        oldTable = pool[curRoot + TABLES_OFF + m];
      }
    }

    if (midPresent) {
      let mRel = midOrigin - params.centre;
      let overlapsMid = all(mRel <= vec3i(maxReach)) && all(mRel >= vec3i(-maxReach - 15));
      if (!overlapsMid) {
        wgMidOccLo[m] = oldMidLo;
        wgMidOccHi[m] = oldMidHi;
        wgMidChild[m] = oldMidChild;
        wgMidInfo[m] = oldMidInfo;
        wgMidTable[m] = oldTable;
      } else {
        let uniAttr = select(0u, pagedUniformAttr(uniKind), isUniformSec);
        let uniSideFaces = select(0u, pool[wgUniBrick + 5u], isUniformSec);
        var newMidLo = 0u;
        var newMidHi = 0u;
        var mLo = vec3u(15u);
        var mHi = vec3u(0u);
        var midKind = 0u;
        var midFirst = 0u;
        var midSame = true;
        var midChanged = false;
        var midDirtyLo = 0u;
        var midDirtyHi = 0u;
        var newTable = 0u;
        var newCount = 0u;
        var oldRank = 0u;

        for (var b = 0u; b < 64u; b++) {
          if (!hasBit(oldMidLo, oldMidHi, b)) { continue; }
          let srcAddr = select(pool[oldTable + oldRank], wgUniBrick, isUniformSec);
          oldRank++;
          let bXyz = xyzOf(b);
          let brickOrigin = midOrigin + vec3i(bXyz) * 4;
          let occLo = select(pool[srcAddr + 0u], 0xffffffffu, isUniformSec);
          let occHi = select(pool[srcAddr + 1u], 0xffffffffu, isUniformSec);
          let carved = brickCarveMask(brickOrigin, srcAddr, occLo, occHi, isUniformSec, uniKind & 15u);

          var finalAddr = srcAddr;
          if ((carved.x | carved.y) != 0u) {
            if (b < 32u) { midDirtyLo |= 1u << b; } else { midDirtyHi |= 1u << (b - 32u); }
            if (!midChanged) {
              midChanged = true;
              newTable = allocScratch(64u);
              if (newTable != 0u) {
                var prevRank = 0u;
                var copyIdx = 0u;
                for (var pb = 0u; pb < b; pb++) {
                  if (hasBit(oldMidLo, oldMidHi, pb)) {
                    pool[newTable + copyIdx] = select(pool[oldTable + prevRank], wgUniBrick, isUniformSec);
                    prevRank++;
                    copyIdx++;
                  }
                }
              }
            }
            let snapAddr = select(srcAddr, 0u, isUniformSec);
            recordSnapshot(secSx, secSy, secSz, m * 64u + b, occLo, occHi, snapAddr);
            let remLo = occLo & ~carved.x;
            let remHi = occHi & ~carved.y;
            if ((remLo | remHi) == 0u) {
              finalAddr = 0u;
            } else {
              finalAddr = writeClonedBrick(srcAddr, remLo, remHi, isUniformSec, wgUniMeta, uniAttr, uniSideFaces);
            }
          }

          if (finalAddr != 0u) {
            if (midChanged && newTable != 0u) {
              pool[newTable + newCount] = finalAddr;
            }
            if (b < 32u) { newMidLo |= 1u << b; } else { newMidHi |= 1u << (b - 32u); }
            let bMeta = pool[finalAddr + 3u];
            let bk = bMeta & 0xffffu;
            if (newCount == 0u) { midFirst = bk; midKind = bk; }
            midSame = midSame && (bk == midFirst) && ((bMeta & UNIFORM) != 0u);
            let orig4 = bXyz * 4u;
            let bLo = vec3u((bMeta >> 16u) & 3u, (bMeta >> 18u) & 3u, (bMeta >> 20u) & 3u);
            let bHi = vec3u((bMeta >> 22u) & 3u, (bMeta >> 24u) & 3u, (bMeta >> 26u) & 3u);
            mLo = min(mLo, orig4 + bLo);
            mHi = max(mHi, orig4 + bHi);
            newCount++;
          }
        }

        if (!midChanged) {
          wgMidOccLo[m] = oldMidLo;
          wgMidOccHi[m] = oldMidHi;
          wgMidChild[m] = oldMidChild;
          wgMidInfo[m] = oldMidInfo;
          wgMidTable[m] = oldTable;
        } else {
          work[secIdx].dirtyBricks[m * 2u + 0u] |= midDirtyLo;
          work[secIdx].dirtyBricks[m * 2u + 1u] |= midDirtyHi;
          atomicStore(&wgAnyChanged, 1u);
          if (newCount > 0u && newTable != 0u) {
            let packLo = mLo.x | (mLo.y << 4u) | (mLo.z << 8u);
            let packHi = mHi.x | (mHi.y << 4u) | (mHi.z << 8u);
            let isMidUni = midSame && newMidLo == 0xffffffffu && newMidHi == 0xffffffffu;
            wgMidOccLo[m] = newMidLo;
            wgMidOccHi[m] = newMidHi;
            wgMidChild[m] = (packHi << 20u) | INDIRECT | (TABLES_OFF + m);
            wgMidInfo[m] = midKind | (packLo << 16u) | select(0u, UNIFORM, isMidUni);
            wgMidTable[m] = newTable;
          }
        }
      }
    }
  }

  storageBarrier();
  workgroupBarrier();
  if (isActive && m == 0u && atomicLoad(&wgAnyChanged) != 0u) {
    compactRootDirectory(secIdx);
  }
}

fn getChildIdx(c0: vec4i, c1: vec4i, octant: u32) -> i32 {
  switch (octant) {
    case 0u: { return c0.x; }
    case 1u: { return c0.y; }
    case 2u: { return c0.z; }
    case 3u: { return c0.w; }
    case 4u: { return c1.x; }
    case 5u: { return c1.y; }
    case 6u: { return c1.z; }
    default: { return c1.w; }
  }
}

// Conservative 2x2x2 occupancy query at even local coordinates c0 in [0..62] of a child sector.
fn childHas2x2x2(childRoot: u32, c0: vec3u) -> bool {
  if (childRoot == 0u) { return false; }
  if (childRoot == UNREADY) { return true; }
  if ((childRoot & UNIFORM) != 0u) { return (childRoot & 0xffffu) != 0u; }
  let rootLo = pool[childRoot + 0u];
  let rootHi = pool[childRoot + 1u];
  let cm = c0 >> vec3u(4u);
  let rbit = cm.x + 4u * cm.z + 16u * cm.y;
  if (!hasBit(rootLo, rootHi, rbit)) { return false; }
  let midNode = childRoot + (pool[childRoot + 2u] & 0xfffffu) + 4u * bitRank(rootLo, rootHi, rbit);
  let midInfo = pool[midNode + 3u];
  if ((midInfo & UNIFORM) != 0u) { return (midInfo & 0xffffu) != 0u; }
  let midLo = pool[midNode + 0u];
  let midHi = pool[midNode + 1u];
  let cb = (c0 >> vec3u(2u)) & vec3u(3u);
  let mbit = cb.x + 4u * cb.z + 16u * cb.y;
  if (!hasBit(midLo, midHi, mbit)) { return false; }
  let tbl = pool[childRoot + TABLES_OFF + rbit];
  let leaf = pool[tbl + bitRank(midLo, midHi, mbit)];
  if ((pool[leaf + 3u] & UNIFORM) != 0u) { return (pool[leaf + 3u] & 0xffffu) != 0u; }
  let cc = c0 & vec3u(3u);
  let first = cc.x + 4u * cc.z + 16u * cc.y;
  let occWord = select(pool[leaf + 0u], pool[leaf + 1u], first >= 32u);
  return (occWord & (0x00330033u << (first & 31u))) != 0u;
}

// Pass 2: Same-frame conservative 2x2x2 dirty mask propagation (L0 -> L1 and L1 -> L2).
@compute @workgroup_size(64)
fn cs_propagate_cascade(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let secIdx = params.workOffset + wg.x;
  let m = lid.x;
  let inRange = secIdx < params.workOffset + params.parentCount;
  var curRoot = 0u;
  var childIdx0 = vec4i(-1);
  var childIdx1 = vec4i(-1);
  if (inRange) {
    curRoot = work[secIdx].currentRoot;
    childIdx0 = work[secIdx].childIdx0;
    childIdx1 = work[secIdx].childIdx1;
  }
  let skip = !inRange || (curRoot == 0u) || (curRoot == UNREADY) || (atomicLoad(&overlay.overflow) != 0u);
  let isUniformSec = !skip && ((curRoot & UNIFORM) != 0u);
  let uniKind = curRoot & 0xffffu;

  if (m == 0u) {
    atomicStore(&wgAnyChanged, 0u);
    wgUniBrick = 0u;
    wgUniTable = 0u;
    wgUniMeta = 0u;
    if (isUniformSec) {
      let uniAttr = pagedUniformAttr(uniKind);
      let sp = pagedSpecial(uniKind);
      var sideAddr = 0u;
      if (sp != 0u) {
        sideAddr = allocScratch(66u);
        if (sideAddr != 0u) {
          pool[sideAddr + 0u] = 0xffffffffu;
          pool[sideAddr + 1u] = 0xffffffffu;
          for (var i = 0u; i < 64u; i++) {
            pool[sideAddr + 2u + i] = sp;
          }
        }
      }
      let bMeta = uniKind | (0xfc0u << 16u) | pagedBrickFlags(uniKind) | UNIFORM;
      let bAddr = allocScratch(6u);
      let tAddr = allocScratch(64u);
      if (bAddr != 0u && tAddr != 0u) {
        pool[bAddr + 0u] = 0xffffffffu;
        pool[bAddr + 1u] = 0xffffffffu;
        pool[bAddr + 2u] = 0u;
        pool[bAddr + 3u] = bMeta;
        pool[bAddr + 4u] = uniAttr;
        pool[bAddr + 5u] = ((sideAddr >> 2u) & 0x03ffffffu) | (63u << 26u);
        wgUniBrick = bAddr;
        wgUniTable = tAddr;
        wgUniMeta = bMeta;
      }
    }
  }
  storageBarrier();
  workgroupBarrier();

  let isActive = !skip && (atomicLoad(&overlay.overflow) == 0u) && (!isUniformSec || wgUniTable != 0u);
  if (isActive && isUniformSec) {
    pool[wgUniTable + m] = wgUniBrick;
  }
  storageBarrier();
  workgroupBarrier();

  wgMidOccLo[m] = 0u;
  wgMidOccHi[m] = 0u;
  wgMidChild[m] = 0u;
  wgMidInfo[m] = 0u;
  wgMidTable[m] = 0u;

  if (isActive) {
    var midPresent = isUniformSec;
    var oldMidLo = 0xffffffffu;
    var oldMidHi = 0xffffffffu;
    var oldMidChild = (0xfffu << 20u) | INDIRECT | (TABLES_OFF + m);
    var oldMidInfo = uniKind | UNIFORM;
    var oldTable = wgUniTable;

    if (!isUniformSec) {
      let rootLo = pool[curRoot + 0u];
      let rootHi = pool[curRoot + 1u];
      midPresent = hasBit(rootLo, rootHi, m);
      if (midPresent) {
        let midNode = curRoot + (pool[curRoot + 2u] & 0xfffffu) + 4u * bitRank(rootLo, rootHi, m);
        oldMidLo = pool[midNode + 0u];
        oldMidHi = pool[midNode + 1u];
        oldMidChild = pool[midNode + 2u];
        oldMidInfo = pool[midNode + 3u];
        oldTable = pool[curRoot + TABLES_OFF + m];
      }
    }

    if (midPresent) {
      let mXyz = xyzOf(m);
      let octant = (mXyz.x >> 1u) + 2u * (mXyz.z >> 1u) + 4u * (mXyz.y >> 1u);
      let childWorkIdx = getChildIdx(childIdx0, childIdx1, octant);
      if (childWorkIdx < 0 || work[u32(childWorkIdx)].changed == 0u) {
        wgMidOccLo[m] = oldMidLo;
        wgMidOccHi[m] = oldMidHi;
        wgMidChild[m] = oldMidChild;
        wgMidInfo[m] = oldMidInfo;
        wgMidTable[m] = oldTable;
      } else {
        let childIdxU = u32(childWorkIdx);
        let childRoot = work[childIdxU].currentRoot;
        let uniAttr = select(0u, pagedUniformAttr(uniKind), isUniformSec);
        let uniSideFaces = select(0u, pool[wgUniBrick + 5u], isUniformSec);
        var newMidLo = 0u;
        var newMidHi = 0u;
        var mLo = vec3u(15u);
        var mHi = vec3u(0u);
        var midKind = 0u;
        var midFirst = 0u;
        var midSame = true;
        var midChanged = false;
        var midDirtyLo = 0u;
        var midDirtyHi = 0u;
        var newTable = 0u;
        var newCount = 0u;
        var oldRank = 0u;

        for (var b = 0u; b < 64u; b++) {
          if (!hasBit(oldMidLo, oldMidHi, b)) { continue; }
          let srcAddr = select(pool[oldTable + oldRank], wgUniBrick, isUniformSec);
          oldRank++;
          let bXyz = xyzOf(b);
          let pBrick = (mXyz & vec3u(1u)) * 4u + bXyz;
          // Project ONLY parent bricks whose 2x2x2 child bricks were actually dirtied (matching Rust cascade.rs).
          let cMid = (pBrick.x >> 1u) + 4u * (pBrick.z >> 1u) + 16u * (pBrick.y >> 1u);
          let cb0 = (pBrick & vec3u(1u)) * 2u;
          let cFirst = cb0.x + 4u * cb0.z + 16u * cb0.y;
          let cDirtyWord = work[childIdxU].dirtyBricks[cMid * 2u + select(0u, 1u, cFirst >= 32u)];
          let brickDirty = (cDirtyWord & (0x00330033u << (cFirst & 31u))) != 0u;

          var finalAddr = srcAddr;
          if (brickDirty) {
            let occLo = select(pool[srcAddr + 0u], 0xffffffffu, isUniformSec);
            let occHi = select(pool[srcAddr + 1u], 0xffffffffu, isUniformSec);
            var remLo = 0u;
            var remHi = 0u;

            var scanLo = occLo;
            while (scanLo != 0u) {
              let bit = countTrailingZeros(scanLo);
              scanLo &= scanLo - 1u;
              let c0 = pBrick * 8u + xyzOf(bit) * 2u;
              if (childHas2x2x2(childRoot, c0)) {
                remLo |= 1u << bit;
              }
            }
            var scanHi = occHi;
            while (scanHi != 0u) {
              let b32 = countTrailingZeros(scanHi);
              scanHi &= scanHi - 1u;
              let bit = b32 + 32u;
              let c0 = pBrick * 8u + xyzOf(bit) * 2u;
              if (childHas2x2x2(childRoot, c0)) {
                remHi |= 1u << b32;
              }
            }

            if (remLo != occLo || remHi != occHi) {
              if (b < 32u) { midDirtyLo |= 1u << b; } else { midDirtyHi |= 1u << (b - 32u); }
              if (!midChanged) {
                midChanged = true;
                newTable = allocScratch(64u);
                if (newTable != 0u) {
                  var prevRank = 0u;
                  var copyIdx = 0u;
                  for (var pb = 0u; pb < b; pb++) {
                    if (hasBit(oldMidLo, oldMidHi, pb)) {
                      pool[newTable + copyIdx] = select(pool[oldTable + prevRank], wgUniBrick, isUniformSec);
                      prevRank++;
                      copyIdx++;
                    }
                  }
                }
              }
              if ((remLo | remHi) == 0u) {
                finalAddr = 0u;
              } else {
                finalAddr = writeClonedBrick(srcAddr, remLo, remHi, isUniformSec, wgUniMeta, uniAttr, uniSideFaces);
              }
            }
          }

          if (finalAddr != 0u) {
            if (midChanged && newTable != 0u) {
              pool[newTable + newCount] = finalAddr;
            }
            if (b < 32u) { newMidLo |= 1u << b; } else { newMidHi |= 1u << (b - 32u); }
            let bMeta = pool[finalAddr + 3u];
            let bk = bMeta & 0xffffu;
            if (newCount == 0u) { midFirst = bk; midKind = bk; }
            midSame = midSame && (bk == midFirst) && ((bMeta & UNIFORM) != 0u);
            let orig4 = bXyz * 4u;
            let bLo = vec3u((bMeta >> 16u) & 3u, (bMeta >> 18u) & 3u, (bMeta >> 20u) & 3u);
            let bHi = vec3u((bMeta >> 22u) & 3u, (bMeta >> 24u) & 3u, (bMeta >> 26u) & 3u);
            mLo = min(mLo, orig4 + bLo);
            mHi = max(mHi, orig4 + bHi);
            newCount++;
          }
        }

        if (!midChanged) {
          wgMidOccLo[m] = oldMidLo;
          wgMidOccHi[m] = oldMidHi;
          wgMidChild[m] = oldMidChild;
          wgMidInfo[m] = oldMidInfo;
          wgMidTable[m] = oldTable;
        } else {
          work[secIdx].dirtyBricks[m * 2u + 0u] |= midDirtyLo;
          work[secIdx].dirtyBricks[m * 2u + 1u] |= midDirtyHi;
          atomicStore(&wgAnyChanged, 1u);
          if (newCount > 0u && newTable != 0u) {
            let packLo = mLo.x | (mLo.y << 4u) | (mLo.z << 8u);
            let packHi = mHi.x | (mHi.y << 4u) | (mHi.z << 8u);
            let isMidUni = midSame && newMidLo == 0xffffffffu && newMidHi == 0xffffffffu;
            wgMidOccLo[m] = newMidLo;
            wgMidOccHi[m] = newMidHi;
            wgMidChild[m] = (packHi << 20u) | INDIRECT | (TABLES_OFF + m);
            wgMidInfo[m] = midKind | (packLo << 16u) | select(0u, UNIFORM, isMidUni);
            wgMidTable[m] = newTable;
          }
        }
      }
    }
  }

  storageBarrier();
  workgroupBarrier();
  if (isActive && m == 0u && atomicLoad(&wgAnyChanged) != 0u) {
    compactRootDirectory(secIdx);
  }
}

// Pass 3: Atomic fail-closed publication to topBuffer. If scratch/overlay overflowed, touches nothing.
@compute @workgroup_size(64)
fn cs_commit_top(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= params.totalCommitCount) { return; }
  if (atomicLoad(&overlay.overflow) != 0u) { return; }
  let changed = work[idx].changed;
  if (changed == 0u) { return; }
  let newRoot = work[idx].currentRoot;
  atomicStore(&top[work[idx].slotWordOff], newRoot);
  if (newRoot == 0u) {
    atomicAnd(&top[work[idx].supWordOff], ~(1u << work[idx].supBit));
  }
}
`
