// #1498 R&D Spike WGSL Shaders (strictly <= 7 storage buffers per compute stage for universal WebGPU baseline compatibility):
// 1. BRICKMAP_EDIT_WGSL: In-place GPU compute voxel carve/blast across sector seams + unified dirty-brick buffer.
// 2. BRICKMAP_MIP_WGSL: Incremental area-averaged brick/mid/sector mip rebuild (only dirty bricks & mids).
// 3. BRICKMAP_TRACE_WGSL: Decoupled-topology brickmap raymarcher (Full 10cm / Area-Averaged Mips / Majority-Vote most() / Split).
// 4. BRICKMAP_LEGACY_TRACE_WGSL: Faithful Legacy 64-Tree (core/src/tree.rs) raymarcher sharing identical camera, lighting & tone map.
// 5. BRICKMAP_BLIT_WGSL: Full-screen display blit with optional split-screen divider.

/** Unified dirty-tracking buffer word offsets (total 10,276 u32 = 41,104 bytes). */
export const DIRTY_META_OFF = 0 // 4 u32: brickCount, carvedCount, midCount, sectorCount
export const DIRTY_SECTOR_OFF = 4 // 32 u32: dirty flag per sector
export const DIRTY_MID_OFF = 36 // 2048 u32: dirty flag per mid (up to 32 * 64)
export const DIRTY_IDS_OFF = 2084 // 8192 u32: dirty brick IDs
export const MAX_DIRTY_BRICKS = 8192
export const DIRTY_BUF_WORDS = DIRTY_IDS_OFF + MAX_DIRTY_BRICKS

export const BRICKMAP_SHARED_WGSL = /* wgsl */ `
const INVALID_OFF: u32 = 0xffffffffu;
const ATTR_UNIFORM: u32 = 0u;
const ATTR_PAL4: u32 = 1u;
const ATTR_PAL16: u32 = 2u;
const ATTR_DIRECT: u32 = 3u;

const DIRTY_META_OFF: u32 = ${DIRTY_META_OFF}u;
const DIRTY_SECTOR_OFF: u32 = ${DIRTY_SECTOR_OFF}u;
const DIRTY_MID_OFF: u32 = ${DIRTY_MID_OFF}u;
const DIRTY_IDS_OFF: u32 = ${DIRTY_IDS_OFF}u;
const MAX_DIRTY_BRICKS: u32 = ${MAX_DIRTY_BRICKS}u;

struct UnpackedAttr {
  albedo: vec3f,
  mat: u32,
  rough: f32,
  metal: f32,
  emissive: f32,
  rubble: bool,
  translucent: bool,
}

fn srgbToLin(c: vec3f) -> vec3f {
  return pow(max(c, vec3f(0.0)), vec3f(2.2));
}

fn linToSrgb(c: vec3f) -> vec3f {
  return pow(clamp(c, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
}

fn unpackSurfaceAttr(a: u32) -> UnpackedAttr {
  let r5 = f32((a >> 11u) & 31u) / 31.0;
  let g6 = f32((a >> 5u) & 63u) / 63.0;
  let b5 = f32(a & 31u) / 31.0;
  let mat = (a >> 16u) & 15u;
  let rough = 0.045 + (f32((a >> 20u) & 15u) / 15.0) * 0.955;
  let metal = f32((a >> 24u) & 7u) / 7.0;
  let emi = (f32((a >> 27u) & 7u) / 7.0) * 4.0;
  let rub = ((a >> 30u) & 1u) != 0u;
  let tr = ((a >> 31u) & 1u) != 0u;
  return UnpackedAttr(srgbToLin(vec3f(r5, g6, b5)), mat, rough, metal, emi, rub, tr);
}

fn packSurfaceAttrLin(albedoLin: vec3f, mat: u32, rough: f32, metal: f32, emi: f32, rubble: bool, translucent: bool) -> u32 {
  let s = linToSrgb(albedoLin);
  let r5 = u32(clamp(round(s.x * 31.0), 0.0, 31.0));
  let g6 = u32(clamp(round(s.y * 63.0), 0.0, 63.0));
  let b5 = u32(clamp(round(s.z * 31.0), 0.0, 31.0));
  let r4 = u32(clamp(round(((rough - 0.045) / 0.955) * 15.0), 0.0, 15.0));
  let m3 = u32(clamp(round(metal * 7.0), 0.0, 7.0));
  let e3 = u32(clamp(round((emi / 4.0) * 7.0), 0.0, 7.0));
  return (r5 << 11u) | (g6 << 5u) | b5
    | ((mat & 15u) << 16u)
    | (r4 << 20u)
    | (m3 << 24u)
    | (e3 << 27u)
    | (u32(rubble) << 30u)
    | (u32(translucent) << 31u);
}

fn packRgba8Lin(albedoLin: vec3f, alpha: f32) -> u32 {
  let s = linToSrgb(albedoLin);
  let r = u32(clamp(round(s.x * 255.0), 0.0, 255.0));
  let g = u32(clamp(round(s.y * 255.0), 0.0, 255.0));
  let b = u32(clamp(round(s.z * 255.0), 0.0, 255.0));
  let a = u32(clamp(round(clamp(alpha, 0.0, 1.0) * 255.0), 0.0, 255.0));
  return r | (g << 8u) | (b << 16u) | (a << 24u);
}

fn unpackRgba8Lin(p: u32) -> vec4f {
  let r = f32(p & 255u) / 255.0;
  let g = f32((p >> 8u) & 255u) / 255.0;
  let b = f32((p >> 16u) & 255u) / 255.0;
  let a = f32((p >> 24u) & 255u) / 255.0;
  return vec4f(srgbToLin(vec3f(r, g, b)), a);
}

fn packMipMatU32(rough: f32, metal: f32, emi: f32, mat: u32) -> u32 {
  let r = u32(clamp(round(rough * 255.0), 0.0, 255.0));
  let m = u32(clamp(round(metal * 255.0), 0.0, 255.0));
  let e = u32(clamp(round((emi / 4.0) * 255.0), 0.0, 255.0));
  return r | (m << 8u) | (e << 16u) | ((mat & 15u) << 24u);
}

fn bitIsSet(lo: u32, hi: u32, bit: u32) -> bool {
  return ((select(lo, hi, bit >= 32u) >> (bit & 31u)) & 1u) != 0u;
}

fn matGives(mat: u32) -> f32 {
  switch mat {
    case 2u: { return 7.0; }
    case 5u: { return 24.0; }
    case 6u: { return 13.0; }
    case 7u: { return 11.0; }
    case 9u, 10u, 15u: { return 18.0; }
    case 11u: { return 44.0; }
    case 12u: { return 4.0; }
    case 13u: { return 28.0; }
    default: { return 16.0; }
  }
}

fn matCrumbles(mat: u32) -> f32 {
  switch mat {
    case 5u, 11u, 12u: { return 0.0; }
    case 10u, 15u: { return 2.0; }
    default: { return 4.0; }
  }
}

fn crumbleHash(c: vec3i, seed: u32) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u) ^ seed;
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  h = h ^ (h >> 15u);
  return f32(h & 255u) / 255.0;
}
`

/**
 * Compute Pass 1 (6 storage buffers): In-place GPU voxel carve/blast across sector boundaries.
 */
export const BRICKMAP_EDIT_WGSL = BRICKMAP_SHARED_WGSL + /* wgsl */ `
struct EditUniform {
  centerRadius: vec4f, // xyz = center in block cells, w = radius
  brickMin: vec4u,     // xyz = min brick coord, w = seed
  brickSpan: vec4u,    // xyz = brick AABB span (bx, by, bz), w = mode
  sectors: vec4u,      // xyz = (SX, SY, SZ), w = maxDirtyBricks
}

struct SectorHeaderRW {
  rootMaskLo: atomic<u32>,
  rootMaskHi: atomic<u32>,
  midBase: u32,
  flags: u32,
  mipRgba: u32,
  mipMat: u32,
  mostAttr: u32,
  solidCount: u32,
  legacyRootOff: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

struct MidNodeRW {
  maskLo: atomic<u32>,
  maskHi: atomic<u32>,
  brickTableOff: u32,
  solidCount: u32,
  mipRgba: u32,
  mipMat: u32,
  mostAttr: u32,
  flags: u32,
}

struct BrickTopoRW {
  occLo: u32,
  occHi: u32,
  attrRef: u32,
  mipAttr: u32,
}

@group(0) @binding(0) var<uniform> editU: EditUniform;
@group(0) @binding(1) var<storage, read_write> sectors: array<SectorHeaderRW>;
@group(0) @binding(2) var<storage, read_write> mids: array<MidNodeRW>;
@group(0) @binding(3) var<storage, read> brickTable: array<u32>;
@group(0) @binding(4) var<storage, read_write> bricks: array<BrickTopoRW>;
@group(0) @binding(5) var<storage, read> attrPool: array<u32>;
@group(0) @binding(6) var<storage, read_write> dirtyBuf: array<atomic<u32>>;

var<workgroup> wgOccLo: atomic<u32>;
var<workgroup> wgOccHi: atomic<u32>;
var<workgroup> wgCarved: atomic<u32>;
var<workgroup> wgBrickId: u32;
var<workgroup> wgSectorId: u32;
var<workgroup> wgMidIdx: u32;
var<workgroup> wgBrickBit: u32;
var<workgroup> wgOldLo: u32;
var<workgroup> wgOldHi: u32;
var<workgroup> wgAttrRef: u32;
var<workgroup> wgMipAttr: u32;

fn fetchVoxelAttrEdit(attrRef: u32, mipAttr: u32, bit: u32) -> u32 {
  let mode = attrRef >> 30u;
  if (mode == ATTR_UNIFORM) { return mipAttr; }
  let base = attrRef & 0x3fffffffu;
  if (mode == ATTR_PAL4) {
    let idx = (attrPool[base + 4u + (bit >> 4u)] >> ((bit & 15u) * 2u)) & 3u;
    return attrPool[base + idx];
  }
  if (mode == ATTR_PAL16) {
    let idx = (attrPool[base + 16u + (bit >> 3u)] >> ((bit & 7u) * 4u)) & 15u;
    return attrPool[base + idx];
  }
  return attrPool[base + bit];
}

@compute @workgroup_size(64)
fn cs_edit_bricks(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_index) lane: u32,
) {
  let linearWg = wgId.x;
  let spanX = editU.brickSpan.x;
  let spanZ = editU.brickSpan.z;
  let totalWg = spanX * editU.brickSpan.y * spanZ;
  if (linearWg >= totalWg) { return; }

  let relX = linearWg % spanX;
  let tmp = linearWg / spanX;
  let relZ = tmp % spanZ;
  let relY = tmp / spanZ;
  let bCoord = editU.brickMin.xyz + vec3u(relX, relY, relZ);

  if (lane == 0u) {
    atomicStore(&wgOccLo, 0u);
    atomicStore(&wgOccHi, 0u);
    atomicStore(&wgCarved, 0u);
    wgBrickId = INVALID_OFF;

    let sCoord = bCoord >> vec3u(4u);
    if (all(sCoord < editU.sectors.xyz)) {
      let sid = sCoord.x + editU.sectors.x * (sCoord.z + editU.sectors.z * sCoord.y);
      let midBase = sectors[sid].midBase;
      if (midBase != INVALID_OFF) {
        let mLocal = (bCoord >> vec3u(2u)) & vec3u(3u);
        let midBit = mLocal.x + 4u * mLocal.z + 16u * mLocal.y;
        let midIdx = midBase + midBit;
        let tableOff = mids[midIdx].brickTableOff;
        if (tableOff != INVALID_OFF) {
          let bLocal = bCoord & vec3u(3u);
          let bBit = bLocal.x + 4u * bLocal.z + 16u * bLocal.y;
          let bId = brickTable[tableOff + bBit];
          if (bId != INVALID_OFF) {
            let oldLo = bricks[bId].occLo;
            let oldHi = bricks[bId].occHi;
            if ((oldLo | oldHi) != 0u) {
              wgBrickId = bId;
              wgSectorId = sid;
              wgMidIdx = midIdx;
              wgBrickBit = bBit;
              wgOldLo = oldLo;
              wgOldHi = oldHi;
              wgAttrRef = bricks[bId].attrRef;
              wgMipAttr = bricks[bId].mipAttr;
            }
          }
        }
      }
    }
  }
  workgroupBarrier();

  let bId = wgBrickId;
  if (bId != INVALID_OFF) {
    let wasSolid = bitIsSet(wgOldLo, wgOldHi, lane);
    if (wasSolid) {
      let lx = lane & 3u;
      let lz = (lane >> 2u) & 3u;
      let ly = lane >> 4u;
      let wCell = vec3i(bCoord * 4u + vec3u(lx, ly, lz));
      let vAttr = fetchVoxelAttrEdit(wgAttrRef, wgMipAttr, lane);
      let mat = (vAttr >> 16u) & 15u;
      let radius = editU.centerRadius.w;
      let gives = matGives(mat);
      let crumb = matCrumbles(mat);
      let h = crumbleHash(wCell, editU.brickMin.w);
      let effR = radius * (gives / 16.0) + radius * (crumb / 16.0) * (h - 0.5);
      let d = vec3f(wCell) + vec3f(0.5) - editU.centerRadius.xyz;
      let carved = dot(d, d) <= effR * effR;
      if (carved) {
        atomicAdd(&wgCarved, 1u);
      } else {
        if (lane < 32u) {
          atomicOr(&wgOccLo, 1u << lane);
        } else {
          atomicOr(&wgOccHi, 1u << (lane - 32u));
        }
      }
    }
  }
  workgroupBarrier();

  if (lane == 0u && bId != INVALID_OFF) {
    let carvedN = atomicLoad(&wgCarved);
    if (carvedN > 0u) {
      let newLo = atomicLoad(&wgOccLo);
      let newHi = atomicLoad(&wgOccHi);
      bricks[bId].occLo = newLo;
      bricks[bId].occHi = newHi;
      atomicAdd(&dirtyBuf[DIRTY_META_OFF + 1u], carvedN);

      if ((newLo | newHi) == 0u) {
        let bBit = wgBrickBit;
        if (bBit < 32u) {
          atomicAnd(&mids[wgMidIdx].maskLo, ~(1u << bBit));
        } else {
          atomicAnd(&mids[wgMidIdx].maskHi, ~(1u << (bBit - 32u)));
        }
      }

      let slot = atomicAdd(&dirtyBuf[DIRTY_META_OFF], 1u);
      if (slot < editU.sectors.w) {
        atomicStore(&dirtyBuf[DIRTY_IDS_OFF + slot], bId);
      }
      if (atomicExchange(&dirtyBuf[DIRTY_MID_OFF + wgMidIdx], 1u) == 0u) {
        atomicAdd(&dirtyBuf[DIRTY_META_OFF + 2u], 1u);
      }
      if (atomicExchange(&dirtyBuf[DIRTY_SECTOR_OFF + wgSectorId], 1u) == 0u) {
        atomicAdd(&dirtyBuf[DIRTY_META_OFF + 3u], 1u);
      }
    }
  }
}
`

/**
 * Compute Pass 2 (7 storage buffers): Incremental Area-Averaged Mip Rebuild for dirty bricks, mids, and sectors.
 */
export const BRICKMAP_MIP_WGSL = BRICKMAP_SHARED_WGSL + /* wgsl */ `
struct SectorHeaderMip {
  rootMaskLo: atomic<u32>,
  rootMaskHi: atomic<u32>,
  midBase: u32,
  flags: u32,
  mipRgba: u32,
  mipMat: u32,
  mostAttr: u32,
  solidCount: u32,
  legacyRootOff: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

struct MidNodeMip {
  maskLo: u32,
  maskHi: u32,
  brickTableOff: u32,
  solidCount: u32,
  mipRgba: u32,
  mipMat: u32,
  mostAttr: u32,
  flags: u32,
}

struct BrickTopoMip {
  occLo: u32,
  occHi: u32,
  attrRef: u32,
  mipAttr: u32,
}

@group(0) @binding(0) var<storage, read_write> sectors: array<SectorHeaderMip>;
@group(0) @binding(1) var<storage, read_write> mids: array<MidNodeMip>;
@group(0) @binding(2) var<storage, read> brickTable: array<u32>;
@group(0) @binding(3) var<storage, read_write> bricks: array<BrickTopoMip>;
@group(0) @binding(4) var<storage, read_write> brickMost: array<u32>;
@group(0) @binding(5) var<storage, read> attrPool: array<u32>;
@group(0) @binding(6) var<storage, read_write> dirtyBuf: array<u32>;

var<workgroup> shRgb: array<vec4f, 64>;
var<workgroup> shPbr: array<vec4f, 64>;
var<workgroup> shAttr: array<u32, 64>;
var<workgroup> shValid: array<u32, 64>;

fn fetchVoxelAttrMip(attrRef: u32, mipAttr: u32, bit: u32) -> u32 {
  let mode = attrRef >> 30u;
  if (mode == ATTR_UNIFORM) { return mipAttr; }
  let base = attrRef & 0x3fffffffu;
  if (mode == ATTR_PAL4) {
    let idx = (attrPool[base + 4u + (bit >> 4u)] >> ((bit & 15u) * 2u)) & 3u;
    return attrPool[base + idx];
  }
  if (mode == ATTR_PAL16) {
    let idx = (attrPool[base + 16u + (bit >> 3u)] >> ((bit & 7u) * 4u)) & 15u;
    return attrPool[base + idx];
  }
  return attrPool[base + bit];
}

@compute @workgroup_size(64)
fn cs_rebuild_brick_mips(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_index) lane: u32,
) {
  let dirtyN = min(dirtyBuf[DIRTY_META_OFF], MAX_DIRTY_BRICKS);
  let inRange = wgId.x < dirtyN;
  var bId = 0u;
  var needsReduce = false;
  shRgb[lane] = vec4f(0.0);
  shPbr[lane] = vec4f(0.0);
  shAttr[lane] = 0u;
  shValid[lane] = 0u;

  if (inRange) {
    bId = dirtyBuf[DIRTY_IDS_OFF + wgId.x];
    let b = bricks[bId];
    let mode = b.attrRef >> 30u;
    if (mode == ATTR_UNIFORM) {
      if (lane == 0u && (b.occLo | b.occHi) == 0u) {
        brickMost[bId] = 0u;
      }
    } else {
      needsReduce = true;
      let solid = bitIsSet(b.occLo, b.occHi, lane);
      if (solid) {
        let raw = fetchVoxelAttrMip(b.attrRef, b.mipAttr, lane);
        let u = unpackSurfaceAttr(raw);
        shRgb[lane] = vec4f(u.albedo, 1.0);
        shPbr[lane] = vec4f(u.rough, u.metal, u.emissive, select(0.0, 1.0, u.translucent));
        shAttr[lane] = raw;
        shValid[lane] = 1u;
      }
    }
  }
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lane < stride) {
      shRgb[lane] += shRgb[lane + stride];
      shPbr[lane] += shPbr[lane + stride];
    }
    workgroupBarrier();
  }

  if (lane == 0u && needsReduce) {
    let cnt = shRgb[0].w;
    if (cnt <= 0.5) {
      bricks[bId].mipAttr = 0u;
      brickMost[bId] = 0u;
      return;
    }
    let inv = 1.0 / cnt;
    var bestAttr = 0u;
    var bestCount = 0u;
    var domMat = 1u;
    var domMatCount = 0u;
    for (var i = 0u; i < 64u; i++) {
      if (shValid[i] == 0u) { continue; }
      let cand = shAttr[i];
      var cA = 0u;
      var cM = 0u;
      let matI = (cand >> 16u) & 15u;
      for (var j = i; j < 64u; j++) {
        if (shValid[j] != 0u) {
          if (shAttr[j] == cand) { cA++; }
          if (((shAttr[j] >> 16u) & 15u) == matI) { cM++; }
        }
      }
      if (cA > bestCount) { bestCount = cA; bestAttr = cand; }
      if (cM > domMatCount) { domMatCount = cM; domMat = matI; }
    }
    bricks[bId].mipAttr = packSurfaceAttrLin(
      shRgb[0].xyz * inv,
      domMat,
      shPbr[0].x * inv,
      shPbr[0].y * inv,
      shPbr[0].z * inv,
      false,
      shPbr[0].w * 2.0 >= cnt,
    );
    brickMost[bId] = bestAttr;
  }
}

@compute @workgroup_size(64)
fn cs_rebuild_mid_mips(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_index) lane: u32,
) {
  let midIdx = wgId.x;
  let isDirty = midIdx < 2048u && dirtyBuf[DIRTY_MID_OFF + midIdx] != 0u;
  var w = 0.0;
  var rgb = vec3f(0.0);
  var pbr = vec4f(0.0);
  var attrVal = 0u;
  var ownerFlags = 0u;

  if (isDirty) {
    let m = mids[midIdx];
    ownerFlags = m.flags;
    if (m.brickTableOff != INVALID_OFF) {
      let bId = brickTable[m.brickTableOff + lane];
      if (bId != INVALID_OFF) {
        let b = bricks[bId];
        let cnt = countOneBits(b.occLo) + countOneBits(b.occHi);
        if (cnt > 0u) {
          w = f32(cnt);
          let u = unpackSurfaceAttr(b.mipAttr);
          rgb = u.albedo * w;
          pbr = vec4f(u.rough * w, u.metal * w, u.emissive * w, f32(u.mat));
          attrVal = brickMost[bId];
        }
      }
    }
  }

  shRgb[lane] = vec4f(rgb, w);
  shPbr[lane] = vec4f(pbr.xyz, 0.0);
  shAttr[lane] = attrVal;
  shValid[lane] = u32(w);
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lane < stride) {
      shRgb[lane] += shRgb[lane + stride];
      shPbr[lane] += shPbr[lane + stride];
    }
    workgroupBarrier();
  }

  if (lane == 0u && isDirty) {
    let totalW = shRgb[0].w;
    mids[midIdx].solidCount = u32(round(totalW));
    if (totalW <= 0.5) {
      mids[midIdx].mipRgba = 0u;
      mids[midIdx].mipMat = 0u;
      mids[midIdx].mostAttr = 0u;
      let sectorIdx = ownerFlags & 0xffffu;
      let midBit = (ownerFlags >> 16u) & 63u;
      if (sectorIdx < arrayLength(&sectors)) {
        if (midBit < 32u) {
          atomicAnd(&sectors[sectorIdx].rootMaskLo, ~(1u << midBit));
        } else {
          atomicAnd(&sectors[sectorIdx].rootMaskHi, ~(1u << (midBit - 32u)));
        }
      }
    } else {
      let inv = 1.0 / totalW;
      var bestAttr = 0u;
      var bestW = 0u;
      for (var i = 0u; i < 64u; i++) {
        if (shValid[i] > bestW) {
          bestW = shValid[i];
          bestAttr = shAttr[i];
        }
      }
      let domMat = (bestAttr >> 16u) & 15u;
      mids[midIdx].mipRgba = packRgba8Lin(shRgb[0].xyz * inv, totalW / 4096.0);
      mids[midIdx].mipMat = packMipMatU32(shPbr[0].x * inv, shPbr[0].y * inv, shPbr[0].z * inv, domMat);
      mids[midIdx].mostAttr = bestAttr;
    }
    dirtyBuf[DIRTY_MID_OFF + midIdx] = 0u;
  }
}

@compute @workgroup_size(64)
fn cs_rebuild_sector_mips(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_index) lane: u32,
) {
  let sid = wgId.x;
  let dirty = sid < 32u && dirtyBuf[DIRTY_SECTOR_OFF + sid] != 0u;
  var hasMids = false;
  shRgb[lane] = vec4f(0.0);
  shPbr[lane] = vec4f(0.0);
  shAttr[lane] = 0u;
  shValid[lane] = 0u;

  if (dirty) {
    let midBase = sectors[sid].midBase;
    if (midBase != INVALID_OFF) {
      hasMids = true;
      let m = mids[midBase + lane];
      let w = f32(m.solidCount);
      if (w > 0.5) {
        let c = unpackRgba8Lin(m.mipRgba);
        let r = f32(m.mipMat & 255u) / 255.0;
        let met = f32((m.mipMat >> 8u) & 255u) / 255.0;
        let emi = (f32((m.mipMat >> 16u) & 255u) / 255.0) * 4.0;
        shRgb[lane] = vec4f(c.xyz * w, w);
        shPbr[lane] = vec4f(r * w, met * w, emi * w, 0.0);
        shAttr[lane] = m.mostAttr;
        shValid[lane] = m.solidCount;
      }
    }
  }
  workgroupBarrier();

  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lane < stride) {
      shRgb[lane] += shRgb[lane + stride];
      shPbr[lane] += shPbr[lane + stride];
    }
    workgroupBarrier();
  }

  if (lane == 0u && dirty) {
    if (hasMids) {
      let totalW = shRgb[0].w;
      sectors[sid].solidCount = u32(round(totalW));
      if (totalW <= 0.5) {
        sectors[sid].mipRgba = 0u;
        sectors[sid].mipMat = 0u;
        sectors[sid].mostAttr = 0u;
      } else {
        let inv = 1.0 / totalW;
        var bestAttr = 0u;
        var bestW = 0u;
        for (var i = 0u; i < 64u; i++) {
          if (shValid[i] > bestW) {
            bestW = shValid[i];
            bestAttr = shAttr[i];
          }
        }
        let domMat = (bestAttr >> 16u) & 15u;
        sectors[sid].mipRgba = packRgba8Lin(shRgb[0].xyz * inv, totalW / 262144.0);
        sectors[sid].mipMat = packMipMatU32(shPbr[0].x * inv, shPbr[0].y * inv, shPbr[0].z * inv, domMat);
        sectors[sid].mostAttr = bestAttr;
      }
    }
    dirtyBuf[DIRTY_SECTOR_OFF + sid] = 0u;
  }
}
`

const TRACE_LIGHT_COMMON_WGSL = BRICKMAP_SHARED_WGSL + /* wgsl */ `
struct TraceUniform {
  eye: vec4f,         // xyz = camera pos in cells, w = tanHalfY
  fwd: vec4f,         // xyz = forward, w = aspect
  right: vec4f,       // xyz = right, w = mipScale
  up: vec4f,          // xyz = up, w = ssaa (1 or 2)
  sunDir: vec4f,      // xyz = sun dir, w = exposure
  viewport: vec4u,    // x = width, y = height, z = lodMode, w = attrMode
  sectors: vec4u,     // x = SX, y = SY, z = SZ, w = forceMipLevel
}

@group(0) @binding(0) var<uniform> u: TraceUniform;

fn safeInvDir(rd: vec3f) -> vec3f {
  let sx = select(select(-1e-6, 1e-6, rd.x >= 0.0), rd.x, abs(rd.x) >= 1e-6);
  let sy = select(select(-1e-6, 1e-6, rd.y >= 0.0), rd.y, abs(rd.y) >= 1e-6);
  let sz = select(select(-1e-6, 1e-6, rd.z >= 0.0), rd.z, abs(rd.z) >= 1e-6);
  return vec3f(1.0 / sx, 1.0 / sy, 1.0 / sz);
}

fn intersectAabb(ro: vec3f, invRd: vec3f, bMin: vec3f, bMax: vec3f) -> vec2f {
  let t0 = (bMin - ro) * invRd;
  let t1 = (bMax - ro) * invRd;
  let tMin = min(t0, t1);
  let tMax = max(t0, t1);
  let tEnter = max(max(tMin.x, tMin.y), max(tMin.z, 0.0));
  let tExit = min(min(tMax.x, tMax.y), tMax.z);
  return vec2f(tEnter, tExit);
}

fn faceNormalFromT(tSide: vec3f, stepDir: vec3f) -> vec3f {
  if (tSide.x <= tSide.y && tSide.x <= tSide.z) { return vec3f(-stepDir.x, 0.0, 0.0); }
  if (tSide.y <= tSide.z) { return vec3f(0.0, -stepDir.y, 0.0); }
  return vec3f(0.0, 0.0, -stepDir.z);
}

fn skyColor(rd: vec3f) -> vec3f {
  let horizon = vec3f(0.68, 0.78, 0.90);
  let zenith = vec3f(0.14, 0.34, 0.68);
  var col = mix(horizon, zenith, pow(clamp(rd.y, 0.0, 1.0), 0.55));
  col = mix(vec3f(0.24, 0.28, 0.34), col, smoothstep(-0.15, 0.05, rd.y));
  let sunCos = max(dot(rd, normalize(u.sunDir.xyz)), 0.0);
  col += vec3f(1.0, 0.86, 0.62) * pow(sunCos, 96.0) * 1.4;
  return col;
}

fn shadePbr(albedo: vec3f, n: vec3f, rd: vec3f, rough: f32, metal: f32, emi: f32, shadow: f32) -> vec3f {
  let l = normalize(u.sunDir.xyz);
  let v = -rd;
  let h = normalize(l + v);
  let ndl = max(dot(n, l), 0.0);
  let ndv = max(dot(n, v), 0.001);
  let ndh = max(dot(n, h), 0.0);
  let vdh = max(dot(v, h), 0.0);

  let f0 = mix(vec3f(0.04), albedo, metal);
  let fresnel = f0 + (vec3f(1.0) - f0) * pow(1.0 - vdh, 5.0);
  let a = max(rough * rough, 0.002);
  let a2 = a * a;
  let dDen = ndh * ndh * (a2 - 1.0) + 1.0;
  let dTerm = a2 / max(3.14159265 * dDen * dDen, 1e-5);
  let k = (rough + 1.0) * (rough + 1.0) * 0.125;
  let g1v = ndv / (ndv * (1.0 - k) + k);
  let g1l = ndl / (ndl * (1.0 - k) + k);
  let spec = min((dTerm * g1v * g1l) / max(4.0 * ndv * ndl, 0.001), 16.0) * fresnel;

  let kd = (vec3f(1.0) - fresnel) * (1.0 - metal);
  let sunCol = vec3f(3.2, 2.95, 2.55);
  let direct = (kd * albedo / 3.14159265 + spec) * sunCol * ndl * shadow;

  let skyFill = mix(vec3f(0.18, 0.17, 0.16), vec3f(0.36, 0.48, 0.68), n.y * 0.5 + 0.5);
  let reflDir = reflect(rd, n);
  let envSpec = skyColor(reflDir) * fresnel * mix(0.65, 0.08, rough);
  let ambient = kd * albedo * skyFill + envSpec;

  return direct + ambient + albedo * emi;
}

fn toneMap(hdr: vec3f) -> vec3f {
  let x = hdr * u.sunDir.w;
  let mapped = (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);
  return linToSrgb(clamp(mapped, vec3f(0.0), vec3f(1.0)));
}
`

/**
 * Compute Pass 3A (6 storage buffers): Decoupled-topology Brickmap raymarcher.
 */
export const BRICKMAP_TRACE_WGSL = TRACE_LIGHT_COMMON_WGSL + /* wgsl */ `
struct SectorHeaderRO {
  rootMaskLo: u32,
  rootMaskHi: u32,
  midBase: u32,
  flags: u32,
  mipRgba: u32,
  mipMat: u32,
  mostAttr: u32,
  solidCount: u32,
  legacyRootOff: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

struct MidNodeRO {
  maskLo: u32,
  maskHi: u32,
  brickTableOff: u32,
  solidCount: u32,
  mipRgba: u32,
  mipMat: u32,
  mostAttr: u32,
  flags: u32,
}

struct BrickTopoRO {
  occLo: u32,
  occHi: u32,
  attrRef: u32,
  mipAttr: u32,
}

@group(0) @binding(1) var<storage, read> sectors: array<SectorHeaderRO>;
@group(0) @binding(2) var<storage, read> mids: array<MidNodeRO>;
@group(0) @binding(3) var<storage, read> brickTable: array<u32>;
@group(0) @binding(4) var<storage, read> bricks: array<BrickTopoRO>;
@group(0) @binding(5) var<storage, read> brickMost: array<u32>;
@group(0) @binding(6) var<storage, read> attrPool: array<u32>;
@group(0) @binding(7) var outTex: texture_storage_2d<rgba8unorm, write>;

fn fetchBrickAttrRO(b: BrickTopoRO, bit: u32) -> u32 {
  let mode = b.attrRef >> 30u;
  if (mode == ATTR_UNIFORM) { return b.mipAttr; }
  let base = b.attrRef & 0x3fffffffu;
  if (mode == ATTR_PAL4) {
    let idx = (attrPool[base + 4u + (bit >> 4u)] >> ((bit & 15u) * 2u)) & 3u;
    return attrPool[base + idx];
  }
  if (mode == ATTR_PAL16) {
    let idx = (attrPool[base + 16u + (bit >> 3u)] >> ((bit & 7u) * 4u)) & 15u;
    return attrPool[base + idx];
  }
  return attrPool[base + bit];
}

// Decoupled-topology shadow ray: touches ONLY occupancy masks (never reads attrPool!).
fn shadowBrickmap(origin: vec3f, lDir: vec3f) -> f32 {
  let invRd = safeInvDir(lDir);
  let worldMax = vec3f(f32(u.sectors.x * 64u), f32(u.sectors.y * 64u), f32(u.sectors.z * 64u));
  let hitBox = intersectAabb(origin, invRd, vec3f(0.0), worldMax);
  if (hitBox.x >= hitBox.y) { return 1.0; }

  var t = hitBox.x + 0.02;
  let tEnd = min(hitBox.y, 180.0);

  for (var iter = 0u; iter < 64u; iter++) {
    if (t >= tEnd) { break; }
    let p = origin + lDir * t;
    let c = vec3i(floor(p));
    if (any(c < vec3i(0)) || any(c >= vec3i(worldMax))) { break; }
    let uc = vec3u(c);
    let sCoord = uc >> vec3u(6u);
    let sid = sCoord.x + u.sectors.x * (sCoord.z + u.sectors.z * sCoord.y);
    let sh = sectors[sid];
    if ((sh.rootMaskLo | sh.rootMaskHi) == 0u || sh.midBase == INVALID_OFF) {
      let sMin = vec3f(sCoord * 64u);
      t = max(t + 0.05, intersectAabb(origin, invRd, sMin, sMin + vec3f(64.0)).y + 0.02);
      continue;
    }
    let mLocal = (uc >> vec3u(4u)) & vec3u(3u);
    let mBit = mLocal.x + 4u * mLocal.z + 16u * mLocal.y;
    if (!bitIsSet(sh.rootMaskLo, sh.rootMaskHi, mBit)) {
      let mMin = vec3f((uc >> vec3u(4u)) * 16u);
      t = max(t + 0.05, intersectAabb(origin, invRd, mMin, mMin + vec3f(16.0)).y + 0.02);
      continue;
    }
    let mn = mids[sh.midBase + mBit];
    let bLocal = (uc >> vec3u(2u)) & vec3u(3u);
    let bBit = bLocal.x + 4u * bLocal.z + 16u * bLocal.y;
    if (!bitIsSet(mn.maskLo, mn.maskHi, bBit) || mn.brickTableOff == INVALID_OFF) {
      let bMin = vec3f((uc >> vec3u(2u)) * 4u);
      t = max(t + 0.05, intersectAabb(origin, invRd, bMin, bMin + vec3f(4.0)).y + 0.02);
      continue;
    }
    let bId = brickTable[mn.brickTableOff + bBit];
    if (bId != INVALID_OFF) {
      let b = bricks[bId];
      let bOrigin = vec3u(uc & vec3u(~3u));
      let bMin = vec3f(bOrigin);
      let bExit = min(tEnd, intersectAabb(origin, invRd, bMin, bMin + vec3f(4.0)).y);
      var bt = t;
      for (var bi = 0u; bi < 12u; bi++) {
        if (bt >= bExit) { break; }
        let bp = origin + lDir * bt;
        let lc = vec3u(clamp(vec3i(floor(bp)) - vec3i(bOrigin), vec3i(0), vec3i(3)));
        let vBit = lc.x + 4u * lc.z + 16u * lc.y;
        if (bitIsSet(b.occLo, b.occHi, vBit)) { return 0.12; }
        let vMin = vec3f(bOrigin + lc);
        bt = max(bt + 0.02, intersectAabb(origin, invRd, vMin, vMin + vec3f(1.0)).y + 0.01);
      }
      t = max(t + 0.05, bExit + 0.02);
    } else {
      t += 4.0;
    }
  }
  return 1.0;
}

fn simulate256Quant(albedoLin: vec3f) -> vec3f {
  let s = linToSrgb(albedoLin);
  return srgbToLin(round(s * 6.0) / 6.0);
}

fn traceBrickmapRay(ro: vec3f, rd: vec3f, pixelAngle: f32, effLodMode: u32) -> vec3f {
  let invRd = safeInvDir(rd);
  let worldMax = vec3f(f32(u.sectors.x * 64u), f32(u.sectors.y * 64u), f32(u.sectors.z * 64u));
  let hitBox = intersectAabb(ro, invRd, vec3f(0.0), worldMax);
  if (hitBox.x >= hitBox.y) { return skyColor(rd); }

  let lDir = normalize(u.sunDir.xyz);
  let stepSign = select(vec3f(-1.0), vec3f(1.0), rd >= vec3f(0.0));
  let useAreaMip = effLodMode == 1u;
  let useMostMip = effLodMode == 2u;
  let forceMip = u.sectors.w;

  var t = hitBox.x + 0.002;
  let tEnd = hitBox.y;
  var accumRgb = vec3f(0.0);
  var transmittance = 1.0;

  for (var iter = 0u; iter < 160u; iter++) {
    if (t >= tEnd || transmittance < 0.02) { break; }
    let p = ro + rd * t;
    let c = vec3i(floor(p));
    if (any(c < vec3i(0)) || any(c >= vec3i(worldMax))) { break; }
    let uc = vec3u(c);

    // Level 0: Sector (64^3)
    let sCoord = uc >> vec3u(6u);
    let sid = sCoord.x + u.sectors.x * (sCoord.z + u.sectors.z * sCoord.y);
    let sh = sectors[sid];
    if ((sh.rootMaskLo | sh.rootMaskHi) == 0u || sh.midBase == INVALID_OFF) {
      let sMin = vec3f(sCoord * 64u);
      t = max(t + 0.01, intersectAabb(ro, invRd, sMin, sMin + vec3f(64.0)).y + 0.004);
      continue;
    }

    // Level 1: MidNode (16^3 cells = 4x4x4 bricks)
    let mOrigin = (uc >> vec3u(4u)) * 16u;
    let mLocal = (uc >> vec3u(4u)) & vec3u(3u);
    let mBit = mLocal.x + 4u * mLocal.z + 16u * mLocal.y;
    let mMin = vec3f(mOrigin);
    let mBox = intersectAabb(ro, invRd, mMin, mMin + vec3f(16.0));
    if (!bitIsSet(sh.rootMaskLo, sh.rootMaskHi, mBit)) {
      t = max(t + 0.01, mBox.y + 0.004);
      continue;
    }
    let mn = mids[sh.midBase + mBit];
    if ((mn.maskLo | mn.maskHi) == 0u || mn.brickTableOff == INVALID_OFF) {
      t = max(t + 0.01, mBox.y + 0.004);
      continue;
    }

    let footprint = t * pixelAngle * u.right.w;

    // Mid-level LOD (16^3): Area-Averaged Mip vs Discrete Majority-Vote most().
    if ((useAreaMip || useMostMip) && (forceMip == 2u || (forceMip == 0u && footprint >= 10.0))) {
      let tEnterVec = min((mMin - ro) * invRd, (mMin + vec3f(16.0) - ro) * invRd);
      let n = faceNormalFromT(vec3f(abs(t - tEnterVec.x), abs(t - tEnterVec.y), abs(t - tEnterVec.z)), stepSign);
      let hitPos = ro + rd * t;
      let shd = shadowBrickmap(hitPos + n * 0.6, lDir);
      if (useAreaMip) {
        let rgba = unpackRgba8Lin(mn.mipRgba);
        let rough = f32(mn.mipMat & 255u) / 255.0;
        let metal = f32((mn.mipMat >> 8u) & 255u) / 255.0;
        let emi = (f32((mn.mipMat >> 16u) & 255u) / 255.0) * 4.0;
        let col = shadePbr(rgba.xyz, n, rd, rough, metal, emi, shd);
        let alpha = clamp(rgba.w * 2.2, 0.0, 1.0);
        accumRgb += transmittance * alpha * col;
        transmittance *= (1.0 - alpha);
      } else {
        let ua = unpackSurfaceAttr(mn.mostAttr);
        let col = shadePbr(ua.albedo, n, rd, ua.rough, ua.metal, ua.emissive, shd);
        accumRgb += transmittance * col;
        transmittance = 0.0;
      }
      t = max(t + 0.02, mBox.y + 0.004);
      continue;
    }

    // Level 2: Brick (4^3 cells)
    let bOrigin = (uc >> vec3u(2u)) * 4u;
    let bLocal = (uc >> vec3u(2u)) & vec3u(3u);
    let bBit = bLocal.x + 4u * bLocal.z + 16u * bLocal.y;
    let bMin = vec3f(bOrigin);
    let bBox = intersectAabb(ro, invRd, bMin, bMin + vec3f(4.0));
    if (!bitIsSet(mn.maskLo, mn.maskHi, bBit)) {
      t = max(t + 0.01, bBox.y + 0.004);
      continue;
    }
    let bId = brickTable[mn.brickTableOff + bBit];
    if (bId == INVALID_OFF) {
      t = max(t + 0.01, bBox.y + 0.004);
      continue;
    }
    let b = bricks[bId];
    if ((b.occLo | b.occHi) == 0u) {
      t = max(t + 0.01, bBox.y + 0.004);
      continue;
    }

    // Brick-level LOD (4^3): Area-Averaged Mip vs Discrete Majority-Vote most().
    if ((useAreaMip || useMostMip) && (forceMip == 1u || (forceMip == 0u && footprint >= 2.2))) {
      let tEnterVec = min((bMin - ro) * invRd, (bMin + vec3f(4.0) - ro) * invRd);
      let n = faceNormalFromT(vec3f(abs(t - tEnterVec.x), abs(t - tEnterVec.y), abs(t - tEnterVec.z)), stepSign);
      let occ = f32(countOneBits(b.occLo) + countOneBits(b.occHi)) / 64.0;
      let hitPos = ro + rd * t;
      let shd = shadowBrickmap(hitPos + n * 0.4, lDir);
      if (useAreaMip) {
        let ua = unpackSurfaceAttr(b.mipAttr);
        let alb = select(ua.albedo, simulate256Quant(ua.albedo), u.viewport.w == 1u);
        let col = shadePbr(alb, n, rd, ua.rough, ua.metal, ua.emissive, shd);
        let alpha = clamp(occ * 1.85, 0.0, 1.0);
        accumRgb += transmittance * alpha * col;
        transmittance *= (1.0 - alpha);
      } else {
        let ua = unpackSurfaceAttr(brickMost[bId]);
        let alb = select(ua.albedo, simulate256Quant(ua.albedo), u.viewport.w == 1u);
        let col = shadePbr(alb, n, rd, ua.rough, ua.metal, ua.emissive, shd);
        accumRgb += transmittance * col;
        transmittance = 0.0;
      }
      t = max(t + 0.01, bBox.y + 0.004);
      continue;
    }

    // O(1) fast hit for full uniform bricks (56% of bricks in showcase block: skips inner 4x4x4 DDA loop!).
    if ((b.occLo & b.occHi) == 0xffffffffu && (b.attrRef >> 30u) == ATTR_UNIFORM) {
      let ua = unpackSurfaceAttr(b.mipAttr);
      let tEnterVec = min((bMin - ro) * invRd, (bMin + vec3f(4.0) - ro) * invRd);
      let n = faceNormalFromT(vec3f(abs(t - tEnterVec.x), abs(t - tEnterVec.y), abs(t - tEnterVec.z)), stepSign);
      let hitPos = ro + rd * t;
      let shd = shadowBrickmap(hitPos + n * 0.25, lDir);
      let alb = select(ua.albedo, simulate256Quant(ua.albedo), u.viewport.w == 1u);
      let col = shadePbr(alb, n, rd, ua.rough, ua.metal, ua.emissive, shd);
      if (ua.translucent) {
        let refl = skyColor(reflect(rd, n)) * 0.45;
        let glassCol = mix(col, refl, 0.35);
        accumRgb += transmittance * 0.65 * glassCol;
        transmittance *= 0.35;
        t = max(t + 0.01, bBox.y + 0.004);
        continue;
      }
      accumRgb += transmittance * col;
      transmittance = 0.0;
      break;
    }

    // Level 3: Exact 4x4x4 Voxel Bitmask DDA (ONLY touches BrickTopo.occLo/occHi until hit!).
    let bExit = min(tEnd, bBox.y);
    var bt = t;
    for (var bi = 0u; bi < 14u; bi++) {
      if (bt >= bExit || transmittance < 0.02) { break; }
      let bp = ro + rd * bt;
      let lc = vec3u(clamp(vec3i(floor(bp)) - vec3i(bOrigin), vec3i(0), vec3i(3)));
      let vBit = lc.x + 4u * lc.z + 16u * lc.y;
      let vMin = vec3f(bOrigin + lc);
      let vBox = intersectAabb(ro, invRd, vMin, vMin + vec3f(1.0));
      if (bitIsSet(b.occLo, b.occHi, vBit)) {
        let rawAttr = fetchBrickAttrRO(b, vBit);
        let ua = unpackSurfaceAttr(rawAttr);
        let tEnterVec = min((vMin - ro) * invRd, (vMin + vec3f(1.0) - ro) * invRd);
        let n = faceNormalFromT(vec3f(abs(bt - tEnterVec.x), abs(bt - tEnterVec.y), abs(bt - tEnterVec.z)), stepSign);
        let hitPos = ro + rd * bt;
        let shd = shadowBrickmap(hitPos + n * 0.2, lDir);
        let alb = select(ua.albedo, simulate256Quant(ua.albedo), u.viewport.w == 1u);
        let col = shadePbr(alb, n, rd, ua.rough, ua.metal, ua.emissive, shd);
        if (ua.translucent) {
          let refl = skyColor(reflect(rd, n)) * 0.45;
          let glassCol = mix(col, refl, 0.35);
          accumRgb += transmittance * 0.65 * glassCol;
          transmittance *= 0.35;
        } else {
          accumRgb += transmittance * col;
          transmittance = 0.0;
          break;
        }
      }
      bt = max(bt + 0.005, vBox.y + 0.002);
    }
    t = max(t + 0.01, bExit + 0.004);
  }

  accumRgb += transmittance * skyColor(rd);
  return accumRgb;
}

@compute @workgroup_size(8, 8)
fn cs_trace_brickmap(@builtin(global_invocation_id) gid: vec3u) {
  let w = u.viewport.x;
  let h = u.viewport.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let ssaa = u32(max(1.0, round(u.up.w)));
  let pixelAngle = (2.0 * u.eye.w) / f32(h);
  var effLod = u.viewport.z;
  if (effLod == 3u) {
    effLod = select(2u, 1u, gid.x < (w >> 1u));
  }

  var hdr = vec3f(0.0);
  let invN = 1.0 / f32(ssaa * ssaa);
  for (var sy = 0u; sy < ssaa; sy++) {
    for (var sx = 0u; sx < ssaa; sx++) {
      let fx = (f32(gid.x) + (f32(sx) + 0.5) / f32(ssaa)) / f32(w);
      let fy = (f32(gid.y) + (f32(sy) + 0.5) / f32(ssaa)) / f32(h);
      let ndc = vec2f(fx * 2.0 - 1.0, 1.0 - fy * 2.0);
      let rd = normalize(u.fwd.xyz + u.right.xyz * (ndc.x * u.eye.w * u.fwd.w) + u.up.xyz * (ndc.y * u.eye.w));
      hdr += traceBrickmapRay(u.eye.xyz, rd, pixelAngle, effLod) * invN;
    }
  }

  textureStore(outTex, vec2i(gid.xy), vec4f(toneMap(hdr), 1.0));
}
`

/**
 * Compute Pass 3B (3 storage buffers): Faithful Legacy 64-Tree (core/src/tree.rs) traversal for A/B benchmark.
 */
export const BRICKMAP_LEGACY_TRACE_WGSL = TRACE_LIGHT_COMMON_WGSL + /* wgsl */ `
const LEGACY_UNIFORM: u32 = 0x80000000u;

@group(0) @binding(1) var<storage, read> legacyRoots: array<u32>;
@group(0) @binding(2) var<storage, read> legacyPool: array<u32>;
@group(0) @binding(3) var<storage, read> legacyPalette: array<vec4f>;
@group(0) @binding(4) var outTex: texture_storage_2d<rgba8unorm, write>;

fn popBefore(lo: u32, hi: u32, i: u32) -> u32 {
  if (i >= 32u) { return countOneBits(lo) + countOneBits(hi & ((1u << (i - 32u)) - 1u)); }
  return countOneBits(lo & ((1u << i) - 1u));
}

fn legacyMatRough(mat: u32) -> f32 {
  switch mat {
    case 11u: { return 0.08; }
    case 12u: { return 0.30; }
    case 15u: { return 0.15; }
    case 8u: { return 0.68; }
    case 10u: { return 0.55; }
    default: { return 0.82; }
  }
}

fn legacyMatMetal(mat: u32) -> f32 {
  return select(0.0, 0.85, mat == 12u);
}

fn shadowLegacy(origin: vec3f, lDir: vec3f) -> f32 {
  let invRd = safeInvDir(lDir);
  let worldMax = vec3f(f32(u.sectors.x * 64u), f32(u.sectors.y * 64u), f32(u.sectors.z * 64u));
  let hitBox = intersectAabb(origin, invRd, vec3f(0.0), worldMax);
  if (hitBox.x >= hitBox.y) { return 1.0; }
  var t = hitBox.x + 0.02;
  let tEnd = min(hitBox.y, 180.0);

  for (var iter = 0u; iter < 64u; iter++) {
    if (t >= tEnd) { break; }
    let p = origin + lDir * t;
    let c = vec3i(floor(p));
    if (any(c < vec3i(0)) || any(c >= vec3i(worldMax))) { break; }
    let uc = vec3u(c);
    let sCoord = uc >> vec3u(6u);
    let sid = sCoord.x + u.sectors.x * (sCoord.z + u.sectors.z * sCoord.y);
    let entry = legacyRoots[sid];
    if (entry == 0u) {
      let sMin = vec3f(sCoord * 64u);
      t = max(t + 0.05, intersectAabb(origin, invRd, sMin, sMin + vec3f(64.0)).y + 0.02);
      continue;
    }
    if ((legacyPool[entry + 3u] & LEGACY_UNIFORM) != 0u) { return 0.12; }
    let rLo = legacyPool[entry];
    let rHi = legacyPool[entry + 1u];
    let mLocal = (uc >> vec3u(4u)) & vec3u(3u);
    let mBit = mLocal.x + 4u * mLocal.z + 16u * mLocal.y;
    if (!bitIsSet(rLo, rHi, mBit)) {
      let mMin = vec3f((uc >> vec3u(4u)) * 16u);
      t = max(t + 0.05, intersectAabb(origin, invRd, mMin, mMin + vec3f(16.0)).y + 0.02);
      continue;
    }
    let midOff = entry + legacyPool[entry + 2u] + 4u * popBefore(rLo, rHi, mBit);
    if ((legacyPool[midOff + 3u] & LEGACY_UNIFORM) != 0u) { return 0.12; }
    let mLo = legacyPool[midOff];
    let mHi = legacyPool[midOff + 1u];
    let lLocal = (uc >> vec3u(2u)) & vec3u(3u);
    let lBit = lLocal.x + 4u * lLocal.z + 16u * lLocal.y;
    if (!bitIsSet(mLo, mHi, lBit)) {
      let lMin = vec3f((uc >> vec3u(2u)) * 4u);
      t = max(t + 0.05, intersectAabb(origin, invRd, lMin, lMin + vec3f(4.0)).y + 0.02);
      continue;
    }
    let leafOff = entry + legacyPool[midOff + 2u] + 4u * popBefore(mLo, mHi, lBit);
    if ((legacyPool[leafOff + 3u] & LEGACY_UNIFORM) != 0u) { return 0.12; }
    let lfLo = legacyPool[leafOff];
    let lfHi = legacyPool[leafOff + 1u];
    let bOrigin = (uc >> vec3u(2u)) * 4u;
    let bMin = vec3f(bOrigin);
    let bExit = min(tEnd, intersectAabb(origin, invRd, bMin, bMin + vec3f(4.0)).y);
    var bt = t;
    for (var bi = 0u; bi < 12u; bi++) {
      if (bt >= bExit) { break; }
      let bp = origin + lDir * bt;
      let lc = vec3u(clamp(vec3i(floor(bp)) - vec3i(bOrigin), vec3i(0), vec3i(3)));
      let vBit = lc.x + 4u * lc.z + 16u * lc.y;
      if (bitIsSet(lfLo, lfHi, vBit)) { return 0.12; }
      let vMin = vec3f(bOrigin + lc);
      bt = max(bt + 0.02, intersectAabb(origin, invRd, vMin, vMin + vec3f(1.0)).y + 0.01);
    }
    t = max(t + 0.05, bExit + 0.02);
  }
  return 1.0;
}

@compute @workgroup_size(8, 8)
fn cs_trace_legacy(@builtin(global_invocation_id) gid: vec3u) {
  let w = u.viewport.x;
  let h = u.viewport.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let fx = (f32(gid.x) + 0.5) / f32(w);
  let fy = (f32(gid.y) + 0.5) / f32(h);
  let ndc = vec2f(fx * 2.0 - 1.0, 1.0 - fy * 2.0);
  let ro = u.eye.xyz;
  let rd = normalize(u.fwd.xyz + u.right.xyz * (ndc.x * u.eye.w * u.fwd.w) + u.up.xyz * (ndc.y * u.eye.w));
  let invRd = safeInvDir(rd);
  let worldMax = vec3f(f32(u.sectors.x * 64u), f32(u.sectors.y * 64u), f32(u.sectors.z * 64u));
  let hitBox = intersectAabb(ro, invRd, vec3f(0.0), worldMax);
  if (hitBox.x >= hitBox.y) {
    textureStore(outTex, vec2i(gid.xy), vec4f(toneMap(skyColor(rd)), 1.0));
    return;
  }

  let lDir = normalize(u.sunDir.xyz);
  let stepSign = select(vec3f(-1.0), vec3f(1.0), rd >= vec3f(0.0));
  var t = hitBox.x + 0.002;
  let tEnd = hitBox.y;
  var accumRgb = vec3f(0.0);
  var transmittance = 1.0;

  for (var iter = 0u; iter < 160u; iter++) {
    if (t >= tEnd || transmittance < 0.02) { break; }
    let p = ro + rd * t;
    let c = vec3i(floor(p));
    if (any(c < vec3i(0)) || any(c >= vec3i(worldMax))) { break; }
    let uc = vec3u(c);
    let sCoord = uc >> vec3u(6u);
    let sid = sCoord.x + u.sectors.x * (sCoord.z + u.sectors.z * sCoord.y);
    let entry = legacyRoots[sid];
    if (entry == 0u) {
      let sMin = vec3f(sCoord * 64u);
      t = max(t + 0.01, intersectAabb(ro, invRd, sMin, sMin + vec3f(64.0)).y + 0.004);
      continue;
    }
    let rLo = legacyPool[entry];
    let rHi = legacyPool[entry + 1u];
    let mLocal = (uc >> vec3u(4u)) & vec3u(3u);
    let mBit = mLocal.x + 4u * mLocal.z + 16u * mLocal.y;
    if (!bitIsSet(rLo, rHi, mBit)) {
      let mMin = vec3f((uc >> vec3u(4u)) * 16u);
      t = max(t + 0.01, intersectAabb(ro, invRd, mMin, mMin + vec3f(16.0)).y + 0.004);
      continue;
    }
    let midOff = entry + legacyPool[entry + 2u] + 4u * popBefore(rLo, rHi, mBit);
    let mInfo = legacyPool[midOff + 3u];
    if ((mInfo & LEGACY_UNIFORM) != 0u) {
      let mMin = vec3f((uc >> vec3u(4u)) * 16u);
      let tE = min((mMin - ro) * invRd, (mMin + vec3f(16.0) - ro) * invRd);
      let n = faceNormalFromT(vec3f(abs(t - tE.x), abs(t - tE.y), abs(t - tE.z)), stepSign);
      let kind = mInfo & 0xffffu;
      let mat = kind & 15u;
      let alb = legacyPalette[(kind >> 8u) & 255u].xyz;
      let col = shadePbr(alb, n, rd, legacyMatRough(mat), legacyMatMetal(mat), select(0.0, 2.5, mat == 15u), shadowLegacy(ro + rd * t + n * 0.25, lDir));
      accumRgb += transmittance * col;
      transmittance = 0.0;
      break;
    }
    let mLo = legacyPool[midOff];
    let mHi = legacyPool[midOff + 1u];
    let lLocal = (uc >> vec3u(2u)) & vec3u(3u);
    let lBit = lLocal.x + 4u * lLocal.z + 16u * lLocal.y;
    if (!bitIsSet(mLo, mHi, lBit)) {
      let lMin = vec3f((uc >> vec3u(2u)) * 4u);
      t = max(t + 0.01, intersectAabb(ro, invRd, lMin, lMin + vec3f(4.0)).y + 0.004);
      continue;
    }
    let leafOff = entry + legacyPool[midOff + 2u] + 4u * popBefore(mLo, mHi, lBit);
    let lfInfo = legacyPool[leafOff + 3u];
    let bOrigin = (uc >> vec3u(2u)) * 4u;
    let bMin = vec3f(bOrigin);
    let bBox = intersectAabb(ro, invRd, bMin, bMin + vec3f(4.0));
    if ((lfInfo & LEGACY_UNIFORM) != 0u) {
      let tE = min((bMin - ro) * invRd, (bMin + vec3f(4.0) - ro) * invRd);
      let n = faceNormalFromT(vec3f(abs(t - tE.x), abs(t - tE.y), abs(t - tE.z)), stepSign);
      let kind = lfInfo & 0xffffu;
      let mat = kind & 15u;
      let alb = legacyPalette[(kind >> 8u) & 255u].xyz;
      let col = shadePbr(alb, n, rd, legacyMatRough(mat), legacyMatMetal(mat), select(0.0, 2.5, mat == 15u), shadowLegacy(ro + rd * t + n * 0.25, lDir));
      if (mat == 11u) {
        let refl = skyColor(reflect(rd, n)) * 0.45;
        let glassCol = mix(col, refl, 0.35);
        accumRgb += transmittance * 0.65 * glassCol;
        transmittance *= 0.35;
        t = max(t + 0.01, bBox.y + 0.004);
        continue;
      }
      accumRgb += transmittance * col;
      transmittance = 0.0;
      break;
    }
    let lfLo = legacyPool[leafOff];
    let lfHi = legacyPool[leafOff + 1u];
    let kindsBase = entry + legacyPool[leafOff + 2u];
    let bExit = min(tEnd, bBox.y);
    var bt = t;
    for (var bi = 0u; bi < 14u; bi++) {
      if (bt >= bExit || transmittance < 0.02) { break; }
      let bp = ro + rd * bt;
      let lc = vec3u(clamp(vec3i(floor(bp)) - vec3i(bOrigin), vec3i(0), vec3i(3)));
      let vBit = lc.x + 4u * lc.z + 16u * lc.y;
      let vMin = vec3f(bOrigin + lc);
      let vBox = intersectAabb(ro, invRd, vMin, vMin + vec3f(1.0));
      if (bitIsSet(lfLo, lfHi, vBit)) {
        let ord = popBefore(lfLo, lfHi, vBit);
        let packed = legacyPool[kindsBase + (ord >> 1u)];
        let kind = (packed >> ((ord & 1u) * 16u)) & 0xffffu;
        let mat = kind & 15u;
        let alb = legacyPalette[(kind >> 8u) & 255u].xyz;
        let tE = min((vMin - ro) * invRd, (vMin + vec3f(1.0) - ro) * invRd);
        let n = faceNormalFromT(vec3f(abs(bt - tE.x), abs(bt - tE.y), abs(bt - tE.z)), stepSign);
        let col = shadePbr(alb, n, rd, legacyMatRough(mat), legacyMatMetal(mat), select(0.0, 2.5, mat == 15u), shadowLegacy(ro + rd * bt + n * 0.2, lDir));
        if (mat == 11u) {
          let refl = skyColor(reflect(rd, n)) * 0.45;
          let glassCol = mix(col, refl, 0.35);
          accumRgb += transmittance * 0.65 * glassCol;
          transmittance *= 0.35;
        } else {
          accumRgb += transmittance * col;
          transmittance = 0.0;
          break;
        }
      }
      bt = max(bt + 0.005, vBox.y + 0.002);
    }
    t = max(t + 0.01, bExit + 0.004);
  }

  accumRgb += transmittance * skyColor(rd);
  textureStore(outTex, vec2i(gid.xy), vec4f(toneMap(accumRgb), 1.0));
}
`

export const BRICKMAP_BLIT_WGSL = /* wgsl */ `
struct BlitParams {
  splitFlag: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var srcSamp: sampler;
@group(0) @binding(2) var<uniform> bp: BlitParams;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vs_blit(@builtin(vertex_index) vid: u32) -> VsOut {
  let xy = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0))[vid];
  return VsOut(vec4f(xy, 0.0, 1.0), vec2f(xy.x * 0.5 + 0.5, 0.5 - xy.y * 0.5));
}

@fragment
fn fs_blit(v: VsOut) -> @location(0) vec4f {
  var c = textureSampleLevel(srcTex, srcSamp, v.uv, 0.0);
  if (bp.splitFlag == 1u && abs(v.uv.x - 0.5) < 0.0018) {
    c = vec4f(1.0, 0.78, 0.30, 1.0);
  }
  return c;
}
`
