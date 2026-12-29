// Deterministic WebGPU shaders for Phase 4A (#1776):
//   1. `DYNAMIC_SBV_CULL_WGSL`  — 2-pass Reversed-Z Hi-Z occlusion + 6-plane frustum culling + OBB screen-tile projection
//   2. `DYNAMIC_SBV_BIN_WGSL`   — zero-contention tile-parallel 8x8 screen-tile binning + active-tile indirect quad list
//   3. `DYNAMIC_SBV_TRACE_WGSL` — indirect 8x8 tile-quad raytracer over unified 4^3 paged brick pool (LOD 0..3),
//                                 writing linear HDR PBR color, infinite reversed-Z frag_depth, and TAA motion vectors
//   4. `DYNAMIC_SBV_SUN_WGSL`   — incremental moving Dynamic SBV sun-shadow overlay into `sun.ts` r32float sun maps
//
// Baseline WebGPU only: <= 8 storage buffers per stage, atomic<u32> only, zero runtime-interpolated numbers.

import { DYNAMIC_SBV_DESC_WGSL } from './dynamic-sbv-desc.ts'
import { HIZ_OCCLUSION_WGSL } from './hiz-cull.ts'
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import { GLOBALS, LIGHT, SUN_PROUD } from './march/wgsl-lib.ts'
import { pagedWgsl } from './paged-bricks-wgsl.ts'

/** Shared uniform and metadata structs bound by Dynamic SBV cull, bin, and trace shaders. */
const SBV_COMMON_STRUCTS_WGSL = /* wgsl */ `
const SBV_MAX_ACTIVE: u32 = 256u;
const SBV_TILE_SIZE: u32 = 8u;
const SBV_TILE_STRIDE: u32 = 16u;
const SBV_TILE_MAX_ITEMS: u32 = 15u;
const SBV_NEAR: f32 = 1.0;

struct SbvFrameU {
  eyeTanHalf: vec4f,
  rightAspect: vec4f,
  upHasPrevCam: vec4f,
  forwardHasPrevHiZ: vec4f,
  resTiles: vec4u,
  countsPass: vec4u,
  hizJitter: vec4f,
  viewProj: mat4x4f,
  prevViewProj: mat4x4f,
  frustum: array<vec4f, 6>,
}

struct DynamicSbvMeta {
  // xyz: anchor-relative world position (cells), w: cellScale (voxel_scale * 10)
  posCellScale: vec4f,
  // xyz: previous-frame anchor-relative world position (cells), w: hasPrev (0 or 1)
  prevPosHasPrev: vec4f,
  // xyzw: previous-frame unit quaternion
  prevQuat: vec4f,
  // xyz: anchor-relative world AABB min (cells), w: bitcast<f32>(effectiveLod)
  aabbMinLod: vec4f,
  // xyz: anchor-relative world AABB max (cells), w: bitcast<f32>(effectiveFlags)
  aabbMaxFlags: vec4f,
  // xyz: anchor-relative OBB center (cells), w: bounding radius (cells)
  centerRadius: vec4f,
  // xyz: OBB half-extents (cells), w: invCellScale
  halfExtInvScale: vec4f,
  // reserved
  reserved: vec4f,
}
`

const SBV_CULL_STATE_RW_WGSL = /* wgsl */ `
struct SbvCullStateRW {
  pass1Visible: atomic<u32>,
  pass1Occluded: atomic<u32>,
  pass2Visible: atomic<u32>,
  activeVisibleCount: atomic<u32>,
  binnedEntries: atomic<u32>,
  overflowTiles: atomic<u32>,
  pad0: u32,
  pad1: u32,
  // 0 = culled/inactive, 1 = pass1 visible, 2 = pass1 occluded (pass2 candidate), 3 = pass2 visible
  status: array<u32, 256>,
  visibleIdx: array<u32, 256>,
  tileRects: array<vec4u, 256>,
  depthRange: array<vec4f, 256>,
}
`

const SBV_CULL_STATE_RO_WGSL = /* wgsl */ `
struct SbvCullStateRO {
  pass1Visible: u32,
  pass1Occluded: u32,
  pass2Visible: u32,
  activeVisibleCount: u32,
  binnedEntries: u32,
  overflowTiles: u32,
  pad0: u32,
  pad1: u32,
  status: array<u32, 256>,
  visibleIdx: array<u32, 256>,
  tileRects: array<vec4u, 256>,
  depthRange: array<vec4f, 256>,
}
`

/**
 * 2-pass Reversed-Z Hi-Z occlusion + 6-plane frustum culling + OBB 8x8 tile-rect projection compute shader.
 * Entry points:
 *   - `cs_sbv_cull_pass1`: Frustum cull + previous-frame Reversed-Z Hi-Z test; queues occluded OBBs for Pass 2.
 *   - `cs_sbv_cull_pass2`: Re-tests Pass-1-occluded OBBs against current-frame Reversed-Z Hi-Z for zero-pop disocclusion.
 */
export const DYNAMIC_SBV_CULL_WGSL = /* wgsl */ `
${DYNAMIC_SBV_DESC_WGSL}
${SBV_COMMON_STRUCTS_WGSL}
${SBV_CULL_STATE_RW_WGSL}
${HIZ_OCCLUSION_WGSL}

@group(0) @binding(0) var<uniform> frameU: SbvFrameU;
@group(0) @binding(1) var<storage, read> descs: array<DynamicSbvDesc>;
@group(0) @binding(2) var<storage, read> metas: array<DynamicSbvMeta>;
@group(0) @binding(3) var<storage, read_write> cullState: SbvCullStateRW;
@group(0) @binding(4) var<storage, read_write> binIndirect: array<atomic<u32>>;
@group(0) @binding(5) var hizTex: texture_2d<f32>;

struct ObbProj {
  valid: bool,
  tileRect: vec4u,
  maxZ: f32,
  minZ: f32,
  uvMin: vec2f,
  uvMax: vec2f,
  nearClip: bool,
}

fn projectObb(desc: DynamicSbvDesc, sbvInfo: DynamicSbvMeta, vp: mat4x4f) -> ObbProj {
  var out: ObbProj;
  out.valid = false;
  out.tileRect = vec4u(0u, 0u, 0u, 0u);
  out.maxZ = 0.0;
  out.minZ = 1.0;
  out.uvMin = vec2f(1e9, 1e9);
  out.uvMax = vec2f(-1e9, -1e9);
  out.nearClip = false;

  let ext = sbvExtents(desc);
  if (ext.x == 0u || ext.y == 0u || ext.z == 0u) {
    return out;
  }
  let scale = sbvInfo.posCellScale.w;
  let posRel = sbvInfo.posCellScale.xyz;
  let q = sbvQuat(desc);
  let locMin = vec3f(sbvLocalOrigin(desc)) * scale;
  let locMax = vec3f(sbvLocalOrigin(desc) + vec3i(ext)) * scale;

  var anyFront = false;
  for (var i = 0u; i < 8u; i++) {
    let lx = select(locMin.x, locMax.x, (i & 1u) != 0u);
    let ly = select(locMin.y, locMax.y, (i & 2u) != 0u);
    let lz = select(locMin.z, locMax.z, (i & 4u) != 0u);
    let wp = posRel + sbvQuatRotate(q, vec3f(lx, ly, lz));
    let clip = vp * vec4f(wp, 1.0);
    if (clip.w < SBV_NEAR) {
      // Clip each crossing edge once, from its hidden endpoint. A single corner
      // behind the eye must not turn a peripheral box into a full-screen bin.
      out.nearClip = true;
      for (var axis = 0u; axis < 3u; axis++) {
        var edge = vec3f(0.0);
        edge[axis] = select(1.0, -1.0, (i & (1u << axis)) != 0u) * (locMax[axis] - locMin[axis]);
        let delta = vp * vec4f(sbvQuatRotate(q, edge), 0.0);
        if (delta.w <= 0.0 || clip.w + delta.w < SBV_NEAR) { continue; }
        let xy = (clip.xy + delta.xy * ((SBV_NEAR - clip.w) / delta.w)) / SBV_NEAR;
        let uv = xy * vec2f(0.5, -0.5) + vec2f(0.5);
        out.uvMin = min(out.uvMin, uv);
        out.uvMax = max(out.uvMax, uv);
        out.maxZ = 1.0;
      }
    } else {
      anyFront = true;
      let invW = 1.0 / clip.w;
      let ndc = clip.xyz * invW;
      let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
      out.uvMin = min(out.uvMin, uv);
      out.uvMax = max(out.uvMax, uv);
      out.maxZ = max(out.maxZ, ndc.z);
      out.minZ = min(out.minZ, ndc.z);
    }
  }
  if (!anyFront || any(out.uvMax < vec2f(0.0)) || any(out.uvMin > vec2f(1.0))) {
    return out;
  }

  let cMin = clamp(out.uvMin, vec2f(0.0), vec2f(1.0));
  let cMax = clamp(out.uvMax, vec2f(0.0), vec2f(1.0));
  if (cMax.x < cMin.x || cMax.y < cMin.y) {
    return out;
  }

  let resF = vec2f(f32(frameU.resTiles.x), f32(frameU.resTiles.y));
  let maxPx = vec2i(i32(frameU.resTiles.x) - 1, i32(frameU.resTiles.y) - 1);
  // Pad by 1 render pixel on all sides so Halton sub-pixel jitter never clips an edge tile.
  let p0 = clamp(vec2i(floor(cMin * resF)) - vec2i(1), vec2i(0), maxPx);
  let p1 = clamp(vec2i(ceil(cMax * resF)) + vec2i(1), vec2i(0), maxPx);
  let maxTile = vec2u(frameU.resTiles.z - 1u, frameU.resTiles.w - 1u);
  let t0 = min(vec2u(p0) >> vec2u(3u), maxTile);
  let t1 = min(vec2u(p1) >> vec2u(3u), maxTile);
  out.tileRect = vec4u(t0.x, t0.y, t1.x, t1.y);
  out.valid = true;
  return out;
}

fn hizTestObbProj(proj: ObbProj) -> bool {
  if (!proj.valid || proj.nearClip) {
    return true;
  }
  let hizW = frameU.countsPass.z;
  let hizH = frameU.countsPass.w;
  if (hizW == 0u || hizH == 0u) {
    return true;
  }
  let cMin = clamp(proj.uvMin, vec2f(0.0), vec2f(1.0));
  let cMax = clamp(proj.uvMax, vec2f(0.0), vec2f(1.0));
  if (cMax.x < cMin.x || cMax.y < cMin.y) {
    return true;
  }
  let dimsF = vec2f(f32(hizW), f32(hizH));
  let maxCoord0 = vec2i(i32(hizW) - 1, i32(hizH) - 1);
  let t0 = clamp(vec2i(floor(cMin * dimsF)) - vec2i(1), vec2i(0), maxCoord0);
  let t1 = clamp(vec2i(floor(cMax * dimsF)) + vec2i(1), vec2i(0), maxCoord0);
  let span = max(t1.x - t0.x + 1, t1.y - t0.y + 1);
  let maxMip = u32(max(0.0, frameU.hizJitter.x));
  var mip = 0u;
  if (span > 1) {
    mip = min(maxMip, u32(ceil(log2(f32(span)))));
  }
  let mipDim = vec2i(i32(max(1u, hizW >> mip)), i32(max(1u, hizH >> mip)));
  let p0 = clamp(t0 >> vec2u(mip), vec2i(0), mipDim - vec2i(1));
  let p1 = clamp(t1 >> vec2u(mip), vec2i(0), mipDim - vec2i(1));
  let z00 = textureLoad(hizTex, vec2i(p0.x, p0.y), i32(mip)).r;
  let z10 = textureLoad(hizTex, vec2i(p1.x, p0.y), i32(mip)).r;
  let z01 = textureLoad(hizTex, vec2i(p0.x, p1.y), i32(mip)).r;
  let z11 = textureLoad(hizTex, vec2i(p1.x, p1.y), i32(mip)).r;
  let occMinZ = min(min(z00, z10), min(z01, z11));
  // Conservative reversed-Z test: larger Z is closer, sky is 0.0 (never occludes).
  return (proj.maxZ * 1.005 + 1e-5) >= occMinZ;
}

@compute @workgroup_size(64, 1, 1)
fn cs_sbv_cull_pass1(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  let count = min(frameU.countsPass.x, SBV_MAX_ACTIVE);
  if (idx >= count) {
    return;
  }
  let desc = descs[idx];
  let sbvInfo = metas[idx];
  let effFlags = bitcast<u32>(sbvInfo.aabbMaxFlags.w);
  if ((effFlags & SBV_FLAG_ACTIVE) == 0u || desc.pool_root == 0u) {
    cullState.status[idx] = 0u;
    return;
  }
  if (!hizTestFrustum6(
    sbvInfo.centerRadius.xyz,
    sbvInfo.centerRadius.w,
    sbvInfo.aabbMinLod.xyz,
    sbvInfo.aabbMaxFlags.xyz,
    frameU.frustum,
  )) {
    cullState.status[idx] = 0u;
    return;
  }
  let curProj = projectObb(desc, sbvInfo, frameU.viewProj);
  if (!curProj.valid) {
    cullState.status[idx] = 0u;
    return;
  }
  cullState.tileRects[idx] = curProj.tileRect;
  cullState.depthRange[idx] = vec4f(curProj.maxZ, curProj.minZ, 0.0, 0.0);

  var visible = true;
  if (frameU.forwardHasPrevHiZ.w > 0.5) {
    var testProj = curProj;
    if (frameU.upHasPrevCam.w > 0.5) {
      testProj = projectObb(desc, sbvInfo, frameU.prevViewProj);
    }
    if (testProj.valid && !hizTestObbProj(testProj)) {
      visible = false;
    }
  }

  if (visible) {
    cullState.status[idx] = 1u;
    let slot = atomicAdd(&cullState.activeVisibleCount, 1u);
    atomicAdd(&cullState.pass1Visible, 1u);
    if (slot < SBV_MAX_ACTIVE) {
      cullState.visibleIdx[slot] = idx;
    }
    atomicStore(&binIndirect[0], (frameU.resTiles.z + 7u) >> 3u);
    atomicStore(&binIndirect[1], (frameU.resTiles.w + 7u) >> 3u);
    atomicStore(&binIndirect[2], 1u);
  } else {
    cullState.status[idx] = 2u;
    atomicAdd(&cullState.pass1Occluded, 1u);
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_sbv_cull_pass2(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  let count = min(frameU.countsPass.x, SBV_MAX_ACTIVE);
  if (idx >= count) {
    return;
  }
  if (cullState.status[idx] != 2u) {
    return;
  }
  let desc = descs[idx];
  let sbvInfo = metas[idx];
  let curProj = projectObb(desc, sbvInfo, frameU.viewProj);
  if (!curProj.valid) {
    cullState.status[idx] = 0u;
    return;
  }
  if (hizTestObbProj(curProj)) {
    cullState.status[idx] = 3u;
    cullState.tileRects[idx] = curProj.tileRect;
    cullState.depthRange[idx] = vec4f(curProj.maxZ, curProj.minZ, 0.0, 0.0);
    let slot = atomicAdd(&cullState.activeVisibleCount, 1u);
    atomicAdd(&cullState.pass2Visible, 1u);
    if (slot < SBV_MAX_ACTIVE) {
      cullState.visibleIdx[slot] = idx;
    }
    atomicStore(&binIndirect[0], (frameU.resTiles.z + 7u) >> 3u);
    atomicStore(&binIndirect[1], (frameU.resTiles.w + 7u) >> 3u);
    atomicStore(&binIndirect[2], 1u);
  } else {
    cullState.status[idx] = 0u;
  }
}
`

/**
 * Tile-parallel binner. A workgroup shares a compact list of SBVs overlapping its 64x64 pixel block
 * from the active cull pass, writes per-tile lists (`tileBins`), and appends
 * non-empty tiles to `activeTiles` + increments `drawIndirect.instanceCount` so empty tiles execute 0 fragments.
 */
export const DYNAMIC_SBV_BIN_WGSL = /* wgsl */ `
${SBV_COMMON_STRUCTS_WGSL}
${SBV_CULL_STATE_RO_WGSL}

@group(0) @binding(0) var<uniform> frameU: SbvFrameU;
@group(0) @binding(1) var<storage, read> cullState: SbvCullStateRO;
@group(0) @binding(2) var<storage, read_write> tileBins: array<u32>;
@group(0) @binding(3) var<storage, read_write> activeTiles: array<u32>;
@group(0) @binding(4) var<storage, read_write> drawIndirect: array<atomic<u32>>;

var<workgroup> blockCount: atomic<u32>;
var<workgroup> blockIds: array<u32, SBV_MAX_ACTIVE>;

@compute @workgroup_size(8, 8, 1)
fn cs_sbv_bin_tiles(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_index) lane: u32) {
  let block = gid.xy & vec2u(~7u);
  let visCount = min(cullState.activeVisibleCount, SBV_MAX_ACTIVE);
  for (var i = lane; i < visCount; i += 64u) {
    let id = cullState.visibleIdx[i];
    let r = cullState.tileRects[id];
    if (all(block <= r.zw) && all(block + vec2u(7u) >= r.xy)) {
      blockIds[atomicAdd(&blockCount, 1u)] = id;
    }
  }
  workgroupBarrier();
  if (any(gid.xy >= frameU.resTiles.zw)) { return; }

  let base = (gid.y * frameU.resTiles.z + gid.x) * SBV_TILE_STRIDE;
  let count = atomicLoad(&blockCount);
  var n = 0u;
  for (var i = 0u; i < count; i++) {
    let id = blockIds[i];
    let r = cullState.tileRects[id];
    if (any(gid.xy < r.xy) || any(gid.xy > r.zw)) { continue; }
    if (n == SBV_TILE_MAX_ITEMS) {
      // The same slot holds an exact 256-bit set for dense tiles. Revisit
      // this block once here instead of scanning the scene in every fragment.
      for (var k = 0u; k < 8u; k++) { tileBins[base + 1u + k] = 0u; }
      for (var j = 0u; j < count; j++) {
        let idx = blockIds[j];
        let rect = cullState.tileRects[idx];
        if (all(gid.xy >= rect.xy) && all(gid.xy <= rect.zw)) {
          tileBins[base + 1u + (idx >> 5u)] |= 1u << (idx & 31u);
        }
      }
      n = SBV_TILE_STRIDE;
      break;
    }
    tileBins[base + 1u + n] = id;
    n++;
  }
  tileBins[base] = n;
  if (n > 0u) {
    let activeSlot = atomicAdd(&drawIndirect[1], 1u);
    activeTiles[activeSlot] = (gid.x & 0xffffu) | ((gid.y & 0xffffu) << 16u);
  }
}
`

/**
 * Shared 4^3 unified paged brick-pool raytracer supporting LOD 0..3 (`1^3` voxel HDDA, `2^3` octant bitmask,
 * `4^3` brick tight-AABB, `16^3` mid-node proxy) plus UNIFORM root shortcut. Shared verbatim by primary
 * camera raytracing (`DYNAMIC_SBV_TRACE_WGSL`) and sun-shadow compositing (`DYNAMIC_SBV_SUN_WGSL`).
 */
const SBV_CORE_TRACE_WGSL = /* wgsl */ `
const SBV_UNIFORM_BIT: u32 = 0x80000000u;
const SBV_MAX_LOCAL_STEPS: u32 = 160u;

struct SbvHit {
  hit: bool,
  t: f32,
  localPos: vec3f,
  localNormal: vec3f,
  attr: u32,
  kind: u32,
  steps: u32,
}

fn sbvHasBit(lo: u32, hi: u32, bit: u32) -> bool {
  return ((select(lo, hi, bit >= 32u) >> (bit & 31u)) & 1u) != 0u;
}

fn sbvBefore(lo: u32, hi: u32, bit: u32) -> u32 {
  if (bit >= 32u) {
    return countOneBits(lo) + countOneBits(hi & ((1u << (bit - 32u)) - 1u));
  }
  return countOneBits(lo & ((1u << bit) - 1u));
}

fn sbvMeetBox(bLo: vec3f, bHi: vec3f, ro: vec3f, invRd: vec3f) -> vec4f {
  let a = (bLo - ro) * invRd;
  let b = (bHi - ro) * invRd;
  let nearV = min(a, b);
  let farV = max(a, b);
  let tEnter = max(nearV.x, max(nearV.y, nearV.z));
  let tExit = min(farV.x, min(farV.y, farV.z));
  return vec4f(nearV, tExit);
}

fn sbvEntryNormal(nearV: vec3f, enterT: f32, negSign: vec3f, localRd: vec3f) -> vec3f {
  let maxNear = max(nearV.x, max(nearV.y, nearV.z));
  if (enterT > maxNear + 1e-4) {
    return normalize(-localRd);
  }
  if (nearV.x >= enterT - 1e-5) { return vec3f(negSign.x, 0.0, 0.0); }
  if (nearV.y >= enterT - 1e-5) { return vec3f(0.0, negSign.y, 0.0); }
  return vec3f(0.0, 0.0, negSign.z);
}

// Matches march-trace/core.ts shadow material rules for overlay levels 0..1:
// air (0), GLASS (mat == 11), and FINE WATER ((kind & 79) == 76) do not cast opaque sun shadows.
fn sbvCastsShadow(kind: u32) -> bool {
  let mat = kind & 15u;
  return mat != 0u && mat != 11u && (kind & 79u) != 76u;
}

// Traces a ray in anchor-relative world cells (ro, rd) against one Dynamic SBV in pool.
// Starts at minWorldT (e.g. NEAR / dot(rd, forward) for primary rays) and stops at maxWorldT.
// Returns hit distance t in world cells, local voxel position, local face normal,
// and decoded 32-bit SurfaceAttr / 16-bit Kind. Single-exit inner traversal for fast Metal compile.
fn traceDynamicSbv(
  desc: DynamicSbvDesc,
  sbvInfo: DynamicSbvMeta,
  ro: vec3f,
  rd: vec3f,
  minWorldT: f32,
  maxWorldT: f32,
  lodOverride: u32,
  shadowOnly: bool,
) -> SbvHit {
  var res: SbvHit;
  res.hit = false;
  res.t = maxWorldT;
  res.localPos = vec3f(0.0);
  res.localNormal = vec3f(0.0, 1.0, 0.0);
  res.attr = 0u;
  res.kind = 0u;
  res.steps = 0u;

  let root = desc.pool_root;
  let ext = sbvExtents(desc);
  if (root == 0u || ext.x == 0u || ext.y == 0u || ext.z == 0u) {
    return res;
  }

  let cellScale = sbvInfo.posCellScale.w;
  let invCellScale = sbvInfo.halfExtInvScale.w;
  let q = sbvQuat(desc);
  let locOrig = vec3f(sbvLocalOrigin(desc));
  let localRo = sbvQuatRotateInv(q, ro - sbvInfo.posCellScale.xyz) * invCellScale - locOrig;
  var localRd = sbvQuatRotateInv(q, rd);
  localRd = select(localRd, vec3f(1e-5), abs(localRd) < vec3f(1e-5));
  let invRd = 1.0 / localRd;
  let negSign = -sign(localRd);
  let ahead = max(sign(localRd), vec3f(0.0));
  let toward = vec3i(sign(localRd));

  let minLocalT = max(0.0, minWorldT) * invCellScale;
  let maxLocalT = maxWorldT * invCellScale;
  let boxMax = vec3f(min(ext, vec3u(64u)));
  let outerM = sbvMeetBox(vec3f(0.0), boxMax, localRo, invRd);
  let outerEnter = max(max(outerM.x, max(outerM.y, outerM.z)), minLocalT);
  let outerExit = min(outerM.w, maxLocalT);
  if (outerEnter >= outerExit) {
    return res;
  }

  // Uniform whole-volume shortcut (bit 31 set, low 16 bits = Kind).
  if ((root & SBV_UNIFORM_BIT) != 0u) {
    let k = root & 0xffffu;
    if (k != 0u && (!shadowOnly || sbvCastsShadow(k))) {
      res.hit = true;
      res.t = outerEnter * cellScale;
      res.localPos = localRo + localRd * outerEnter;
      res.localNormal = sbvEntryNormal(outerM.xyz, outerEnter, negSign, localRd);
      res.kind = k;
      res.attr = select(pagedUniform(k), 0u, shadowOnly);
      res.steps = 1u;
    }
    return res;
  }

  // Paged 64^3 directory at root. Intersect tight root content bounds first.
  let rootInfo = pool[root + 3u];
  let rootChild = pool[root + 2u];
  let rLo = vec3f(vec3i((vec3u(rootInfo) >> vec3u(16u, 20u, 24u)) & vec3u(15u)) * 4);
  let rHi = min(boxMax, vec3f(vec3i(((vec3u(rootChild) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u) * 4));
  let rM = sbvMeetBox(rLo, rHi, localRo, invRd);
  let rEnter = max(max(rM.x, max(rM.y, rM.z)), outerEnter);
  let rExit = min(rM.w, outerExit);
  if (rEnter >= rExit) {
    return res;
  }

  let rootLo = pool[root];
  let rootHi = pool[root + 1u];
  let rootMidBase = root + (rootChild & 0xfffffu);
  let rLoI = vec3i(rLo);
  let rHiI = max(rLoI, vec3i(rHi) - vec3i(1));
  let eps = 0.002;
  var t = rEnter;
  var n = sbvEntryNormal(rM.xyz, rEnter, negSign, localRd);
  var found = false;
  var hitAttr = 0u;
  var hitKind = 0u;
  var steps = 0u;

  for (var iter = 0u; iter < SBV_MAX_LOCAL_STEPS; iter++) {
    steps = iter + 1u;
    if (t >= rExit || found) {
      break;
    }
    let p = localRo + localRd * (t + eps);
    let c = clamp(vec3i(floor(p)), rLoI, rHiI);
    let kMid = c >> vec3u(4u);
    let mc = vec3u(kMid) & vec3u(3u);
    let mBit = mc.x + 4u * mc.z + 16u * mc.y;

    var stepSize = 16;
    var stepLow = kMid * 16;
    var advanced = false;

    if (sbvHasBit(rootLo, rootHi, mBit)) {
      let midNode = rootMidBase + 4u * sbvBefore(rootLo, rootHi, mBit);
      let midInfo = pool[midNode + 3u];
      let midChild = pool[midNode + 2u];
      let mLo = vec3f(kMid * 16 + vec3i((vec3u(midInfo) >> vec3u(16u, 20u, 24u)) & vec3u(15u)));
      let mHi = vec3f(kMid * 16 + vec3i(((vec3u(midChild) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u));
      let mMeet = sbvMeetBox(mLo, mHi, localRo, invRd);
      let mEnter = max(mMeet.x, max(mMeet.y, mMeet.z));
      if (mMeet.w > max(mEnter, t)) {
        if (mEnter > t) {
          n = sbvEntryNormal(mMeet.xyz, mEnter, negSign, localRd);
          t = mEnter;
        }
        if ((!shadowOnly && lodOverride >= 3u) || (midInfo & SBV_UNIFORM_BIT) != 0u) {
          let mk = midInfo & 0xffffu;
          if (mk != 0u && (!shadowOnly || sbvCastsShadow(mk))) {
            found = true;
            hitKind = mk;
            hitAttr = select(pagedUniform(mk), 0u, shadowOnly);
          }
        } else {
          let midLo = pool[midNode];
          let midHi = pool[midNode + 1u];
          let tableAddr = pool[root + (midChild & 0x7ffffu)];
          let pc = clamp(vec3i(floor(localRo + localRd * (t + eps))), kMid * 16, kMid * 16 + vec3i(15));
          let kBrick = pc >> vec3u(2u);
          let bc = vec3u(kBrick) & vec3u(3u);
          let bBit = bc.x + 4u * bc.z + 16u * bc.y;
          stepSize = 4;
          stepLow = kBrick * 4;

          if (sbvHasBit(midLo, midHi, bBit)) {
            let brickAddr = pool[tableAddr + sbvBefore(midLo, midHi, bBit)];
            let bInfo = pool[brickAddr + 3u];
            let bLo = vec3f(kBrick * 4 + vec3i((vec3u(bInfo) >> vec3u(16u, 18u, 20u)) & vec3u(3u)));
            let bHi = vec3f(kBrick * 4 + vec3i(((vec3u(bInfo) >> vec3u(22u, 24u, 26u)) & vec3u(3u)) + 1u));
            let bMeet = sbvMeetBox(bLo, bHi, localRo, invRd);
            let bEnter = max(bMeet.x, max(bMeet.y, bMeet.z));
            if (bMeet.w > max(bEnter, t)) {
              if (bEnter > t) {
                n = sbvEntryNormal(bMeet.xyz, bEnter, negSign, localRd);
                t = bEnter;
              }
              let brickOpaque = (bInfo & 0x30000000u) == 0u;
              let brickRepKind = bInfo & 0xffffu;
              let brickUniform = (bInfo & SBV_UNIFORM_BIT) != 0u;
              if ((!shadowOnly && lodOverride == 2u) || (shadowOnly && lodOverride >= 2u && brickOpaque) || brickUniform) {
                if (!shadowOnly || brickOpaque || sbvCastsShadow(brickRepKind)) {
                  found = true;
                  hitAttr = select(pool[brickAddr + 4u], 0u, shadowOnly);
                  hitKind = brickRepKind;
                }
              } else if (lodOverride == 1u && (!shadowOnly || brickOpaque)) {
                // LOD 1: 2x2x2 sub-brick octant stepping (single bitmask op per octant, zero AttrPool reads).
                let occLo = pool[brickAddr];
                let occHi = pool[brickAddr + 1u];
                var oct = clamp(vec3i(floor((localRo + localRd * (t + eps) - vec3f(kBrick * 4)) * 0.5)), vec3i(0), vec3i(1));
                let brickBase = vec3f(kBrick * 4);
                var side = ((brickBase + (vec3f(oct) + ahead) * 2.0) - localRo) * invRd;
                let each = abs(invRd) * 2.0;
                for (var oi = 0u; oi < 8u; oi++) {
                  let octMask = 0x00330033u << (u32(oct.x) * 2u + u32(oct.z) * 8u);
                  let octWord = select(occLo, occHi, oct.y != 0);
                  if ((octWord & octMask) != 0u) {
                    found = true;
                    hitAttr = select(pool[brickAddr + 4u], 0u, shadowOnly);
                    hitKind = brickRepKind;
                    break;
                  }
                  if (side.x <= side.y && side.x <= side.z) {
                    t = side.x; side.x += each.x; oct.x += toward.x; n = vec3f(negSign.x, 0.0, 0.0);
                  } else if (side.y <= side.z) {
                    t = side.y; side.y += each.y; oct.y += toward.y; n = vec3f(0.0, negSign.y, 0.0);
                  } else {
                    t = side.z; side.z += each.z; oct.z += toward.z; n = vec3f(0.0, 0.0, negSign.z);
                  }
                  if (any(oct < vec3i(0)) || any(oct > vec3i(1)) || t >= rExit) {
                    break;
                  }
                }
                if (!found) {
                  t = min(max(t, bMeet.w), rExit) + eps;
                  advanced = true;
                }
              } else {
                // LOD 0 (and shadow rays through translucent/mixed bricks): Exact 1x1x1 voxel 64-bit bitmask HDDA.
                let occLo = pool[brickAddr];
                let occHi = pool[brickAddr + 1u];
                var vc = clamp(vec3i(floor(localRo + localRd * (t + eps))), kBrick * 4, kBrick * 4 + vec3i(3));
                var side = ((vec3f(vc) + ahead) - localRo) * invRd;
                let each = abs(invRd);
                for (var vi = 0u; vi < 16u; vi++) {
                  let lcc = vec3u(vc) & vec3u(3u);
                  let vBit = lcc.x + 4u * lcc.z + 16u * lcc.y;
                  if (sbvHasBit(occLo, occHi, vBit)) {
                    if (!shadowOnly) {
                      found = true;
                      hitAttr = pagedAttr(brickAddr, vBit);
                      hitKind = pagedKind(brickAddr, vBit);
                      break;
                    } else if (brickOpaque) {
                      found = true;
                      hitKind = brickRepKind;
                      break;
                    } else {
                      let kv = pagedKind(brickAddr, vBit);
                      if (sbvCastsShadow(kv)) {
                        found = true;
                        hitKind = kv;
                        break;
                      }
                    }
                  }
                  if (side.x <= side.y && side.x <= side.z) {
                    t = side.x; side.x += each.x; vc.x += toward.x; n = vec3f(negSign.x, 0.0, 0.0);
                  } else if (side.y <= side.z) {
                    t = side.y; side.y += each.y; vc.y += toward.y; n = vec3f(0.0, negSign.y, 0.0);
                  } else {
                    t = side.z; side.z += each.z; vc.z += toward.z; n = vec3f(0.0, 0.0, negSign.z);
                  }
                  if (any((vc >> vec3u(2u)) != kBrick) || t >= rExit) {
                    break;
                  }
                }
                if (!found) {
                  t = min(max(t, bMeet.w), rExit) + eps;
                  advanced = true;
                }
              }
            }
          }
        }
      }
    }

    if (!found && !advanced) {
      let exitV = ((vec3f(stepLow) + ahead * f32(stepSize)) - localRo) * invRd;
      let nextT = min(exitV.x, min(exitV.y, exitV.z));
      n = select(negSign * vec3f(exitV <= vec3f(nextT + 1e-5)), n, nextT <= t);
      t = max(nextT, t) + eps;
    }
  }

  if (found && t <= rExit + 0.01) {
    res.hit = true;
    res.t = t * cellScale;
    res.localPos = localRo + localRd * t;
    res.localNormal = n;
    res.attr = hitAttr;
    res.kind = hitKind;
  }
  res.steps = steps;
  return res;
}
`

/**
 * Indirect 8x8 tile-quad raytracer for Dynamic SBVs reading from the unified 4^3 paged brick pool.
 * Vertex shader emits 1 quad per non-empty 8x8 tile in `activeTiles[instance_index]`.
 * Fragment shader tests only the SBVs binned to that tile, shades with `SUNLIT` + `LIGHT` + `localLightsEval`,
 * writes exact infinite reversed-Z `@builtin(frag_depth)`, and (in `fs_sbv_trace_vel`) analytic TAA motion vectors.
 */
export const DYNAMIC_SBV_TRACE_WGSL = /* wgsl */ `
${DYNAMIC_SBV_DESC_WGSL}
${SBV_COMMON_STRUCTS_WGSL}
${SBV_CULL_STATE_RO_WGSL}
${GLOBALS}
${LOCAL_LIGHTS_STRUCT}

struct SbvMaterial { colour: vec3f, wander: f32, rough: f32, mirror: f32, glow: f32, metallic: f32 }
struct SbvLooks { palette: array<vec4f, 256>, material: array<SbvMaterial, 16> }

@group(0) @binding(0) var<uniform> frameU: SbvFrameU;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> descs: array<DynamicSbvDesc>;
@group(0) @binding(3) var<storage, read> metas: array<DynamicSbvMeta>;
@group(0) @binding(4) var<storage, read> tileBins: array<u32>;
@group(0) @binding(5) var<storage, read> activeTiles: array<u32>;
@group(0) @binding(6) var<storage, read> cullState: SbvCullStateRO;

@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var<uniform> looks: SbvLooks;
@group(1) @binding(2) var sunMap: texture_2d_array<f32>;
@group(1) @binding(3) var<uniform> localLights: LocalLights;

${pagedWgsl('pool')}
${SBV_CORE_TRACE_WGSL}

// Runtime-dimensioned sun shadow sampler matching wgsl-lib.ts sunlitText(false) without baking
// module-load SUN_SIDE, so setSunSide(512) / setSunSide(1024) always use the bound sunMap dimensions.
${SUN_PROUD}
fn sunlitSbv(p: vec3f, n: vec3f, level: u32) -> f32 {
  let sunSide = i32(textureDimensions(sunMap).x);
  let wrap = vec2i(sunSide - 1);
  let tilesSide = u32(sunSide >> 6);
  let aroundLimit = f32(((sunSide >> 6) >> 1) - 1) * 64.0 - 2.0;
  let pU = dot(p, g.sunU);
  let pV = dot(p, g.sunV);
  let pS = dot(p, g.sun) + g.sunFar;
  let nU = dot(n, g.sunU);
  let nV = dot(n, g.sunV);
  let nS = dot(n, g.sun);
  let eU = dot(g.eye, g.sunU);
  let eV = dot(g.eye, g.sunV);
  for (var L = level; L < g.levels; L++) {
    let scale = g.level[L].scale;
    let proud = sunProud(n, scale / g.level[level].scale);
    let off = select(0.6, 0.0, proud > 0.0);
    let uv = vec2f(pU * scale + off * nU, pV * scale + off * nV);
    let eye = vec2f(eU * scale, eV * scale);
    if (any(abs(uv - eye) > vec2f(aroundLimit))) { continue; }
    let sl = g.sunLevel[L];
    let at = (vec2i(floor(uv + sl.base)) + sunSide) & wrap;
    let tile = u32(at.x >> 6) + tilesSide * u32(at.y >> 6);
    let word = select(sl.drawn0, sl.drawn1, (tile >> 5u) >= 4u)[(tile >> 5u) & 3u];
    if (((word >> (tile & 31u)) & 1u) == 0u) { continue; }
    let d = pS + select(0.6 * nS + 0.35, proud / max(nS, 0.05), proud > 0.0) / scale;
    let slope = select(vec2f(0.0), vec2f(nU, nV) / (-max(nS, 0.05) * scale), proud > 0.0 || n.y > 0.5);
    let between = uv + sl.base - 0.5;
    let low = vec2i(floor(between)) + sunSide;
    let f = fract(between);
    let d00 = d - dot(slope, f);
    let d10 = d00 + slope.x;
    let d01 = d00 + slope.y;
    let d11 = d10 + slope.y;
    let s00 = step(textureLoad(sunMap, low & wrap, L, 0).r, d00);
    let s10 = step(textureLoad(sunMap, (low + vec2i(1, 0)) & wrap, L, 0).r, d10);
    let s01 = step(textureLoad(sunMap, (low + vec2i(0, 1)) & wrap, L, 0).r, d01);
    let s11 = step(textureLoad(sunMap, (low + vec2i(1, 1)) & wrap, L, 0).r, d11);
    return mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
  }
  return -1.0;
}

${LIGHT}
${localLightsEval()}

struct TileVertOut {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) tileIdx: u32,
}

@vertex
fn vs_sbv_tile(@builtin(vertex_index) vIdx: u32, @builtin(instance_index) instIdx: u32) -> TileVertOut {
  let packed = activeTiles[instIdx];
  let tx = packed & 0xffffu;
  let ty = packed >> 16u;
  let resW = f32(frameU.resTiles.x);
  let resH = f32(frameU.resTiles.y);
  let x0 = f32(tx * SBV_TILE_SIZE);
  let y0 = f32(ty * SBV_TILE_SIZE);
  let x1 = min(x0 + f32(SBV_TILE_SIZE), resW);
  let y1 = min(y0 + f32(SBV_TILE_SIZE), resH);

  let cx = select(x0, x1, (vIdx & 1u) != 0u);
  let cy = select(y0, y1, (vIdx & 2u) != 0u);
  let ndcX = (cx / resW) * 2.0 - 1.0;
  let ndcY = 1.0 - (cy / resH) * 2.0;

  var out: TileVertOut;
  out.pos = vec4f(ndcX, ndcY, 0.5, 1.0);
  out.tileIdx = ty * frameU.resTiles.z + tx;
  return out;
}

fn decodeRgb565Linear(rgb565: u32) -> vec3f {
  let r = f32((rgb565 >> 11u) & 31u) * (1.0 / 31.0);
  let gr = f32((rgb565 >> 5u) & 63u) * (1.0 / 63.0);
  let b = f32(rgb565 & 31u) * (1.0 / 31.0);
  return pow(vec3f(r, gr, b), vec3f(2.2));
}

struct SbvPixelResult {
  hit: bool,
  color: vec4f,
  velocity: vec2f,
  depth: f32,
}

fn evalSbvTilePixel(fragPos: vec2f, tileIdx: u32) -> SbvPixelResult {
  var res: SbvPixelResult;
  res.hit = false;
  res.color = vec4f(0.0);
  res.velocity = vec2f(0.0);
  res.depth = 0.0;

  let binBase = tileIdx * SBV_TILE_STRIDE;
  let binCount = tileBins[binBase];
  if (binCount == 0u) {
    return res;
  }

  let resF = vec2f(f32(frameU.resTiles.x), f32(frameU.resTiles.y));
  let at = floor(fragPos) + vec2f(0.5) + frameU.hizJitter.yz;
  let jitUV = at / resF;
  let ndc = jitUV * 2.0 - 1.0;
  let eye = frameU.eyeTanHalf.xyz;
  let tanHalf = frameU.eyeTanHalf.w;
  let right = frameU.rightAspect.xyz;
  let aspect = frameU.rightAspect.w;
  let up = frameU.upHasPrevCam.xyz;
  let forward = frameU.forwardHasPrevHiZ.xyz;
  var rd = normalize(forward + right * (ndc.x * tanHalf * aspect) - up * (ndc.y * tanHalf));
  rd = select(rd, vec3f(1e-5), abs(rd) < vec3f(1e-5));

  let cosView = max(dot(rd, forward), 1e-4);
  let minWorldT = (SBV_NEAR + 1e-3) / cosView;

  var bestT = 1e20;
  var bestIdx = 0u;
  var bestHit: SbvHit;
  bestHit.hit = false;

  let isOverflow = binCount >= SBV_TILE_STRIDE;
  var word = 0u;
  var bits = 0u;
  let loopLimit = select(binCount, SBV_MAX_ACTIVE, isOverflow);
  for (var i = 0u; i < loopLimit; i++) {
    var sbvIdx = 0u;
    if (isOverflow) {
      while (bits == 0u && word < 8u) {
        word++;
        bits = tileBins[binBase + word];
      }
      if (bits == 0u) { break; }
      sbvIdx = (word - 1u) * 32u + firstTrailingBit(bits);
      bits &= bits - 1u;
    } else {
      sbvIdx = tileBins[binBase + 1u + i];
    }
    let desc = descs[sbvIdx];
    let sbvInfo = metas[sbvIdx];
    let effLod = bitcast<u32>(sbvInfo.aabbMinLod.w) & SBV_LOD_MASK;
    let h = traceDynamicSbv(desc, sbvInfo, eye, rd, minWorldT, bestT, effLod, false);
    if (h.hit && h.t < bestT) {
      bestT = h.t;
      bestIdx = sbvIdx;
      bestHit = h;
    }
  }

  if (!bestHit.hit) {
    return res;
  }

  let worldHit = eye + rd * bestT;
  let viewZ = dot(worldHit - eye, forward);
  if (viewZ <= SBV_NEAR) {
    return res;
  }

  let desc = descs[bestIdx];
  let sbvInfo = metas[bestIdx];
  let q = sbvQuat(desc);
  let worldN = normalize(sbvQuatRotate(q, bestHit.localNormal));

  // Unpack full PBR material properties from paged 32-bit SurfaceAttr via shared pagedUnpackSurface (#1767).
  let ps = pagedUnpackSurface(bestHit.attr);
  let matIdx = select(bestHit.kind & 15u, ps.materialClass, ps.valid);
  let m = looks.material[matIdx];
  var albedo = ps.albedo;
  if (!ps.valid) {
    let ci = (bestHit.kind >> 8u) & 255u;
    albedo = select(m.colour, looks.palette[ci].rgb, ci != 0u);
  }
  let rough = select(m.rough, ps.roughness, ps.valid);
  let metallic = select(m.metallic, ps.metallic, ps.valid);
  let glow = select(m.glow, ps.emissive, ps.valid);

  var direct = max(dot(worldN, g.sun), 0.0);
  if (direct > 0.0) {
    let sunny = sunlitSbv(worldHit, worldN, 0u);
    if (sunny >= 0.0) {
      direct *= sunny;
    }
  }
  var col = shadePbrAo(albedo, worldN, rd, g.sun, direct, 1.0, vec3f(1.0), 1.0, rough, glow, metallic);
  if (localLights.info.x > 0u) {
    col += evalLocalLights(worldHit, worldN, rd, albedo, rough, 0.0, 0.0);
  }

  // Exact analytic TAA motion vector (prevUV - jitUV), or (2, 2) sentinel on cut / spawn / teleport.
  var vel = vec2f(2.0, 2.0);
  let effFlags = bitcast<u32>(sbvInfo.aabbMaxFlags.w);
  let hasHistory = frameU.upHasPrevCam.w > 0.5 && sbvInfo.prevPosHasPrev.w > 0.5 && (effFlags & SBV_FLAG_TELEPORTED) == 0u;
  if (hasHistory) {
    let localOffsetCells = (vec3f(sbvLocalOrigin(desc)) + bestHit.localPos) * sbvInfo.posCellScale.w;
    let prevWorld = sbvInfo.prevPosHasPrev.xyz + sbvQuatRotate(sbvInfo.prevQuat, localOffsetCells);
    let prevClip = frameU.prevViewProj * vec4f(prevWorld, 1.0);
    if (prevClip.w > 1e-3) {
      let prevNdc = prevClip.xy / prevClip.w;
      let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      let v = prevUV - jitUV;
      if (abs(v.x) < 1.45 && abs(v.y) < 1.45) {
        vel = v;
      }
    }
  }

  res.hit = true;
  res.color = vec4f(max(col, vec3f(0.0)), 1.0);
  res.velocity = vel;
  res.depth = clamp(SBV_NEAR / viewZ, 0.0, 0.999999);
  return res;
}

struct SbvFragOut {
  @location(0) color: vec4f,
  @builtin(frag_depth) depth: f32,
}

struct SbvFragVelOut {
  @location(0) color: vec4f,
  @location(1) velocity: vec2f,
  @builtin(frag_depth) depth: f32,
}

@fragment
fn fs_sbv_trace(in: TileVertOut) -> SbvFragOut {
  let r = evalSbvTilePixel(in.pos.xy, in.tileIdx);
  if (!r.hit) { discard; }
  return SbvFragOut(r.color, r.depth);
}

@fragment
fn fs_sbv_trace_vel(in: TileVertOut) -> SbvFragVelOut {
  let r = evalSbvTilePixel(in.pos.xy, in.tileIdx);
  if (!r.hit) { discard; }
  return SbvFragVelOut(r.color, r.velocity, r.depth);
}
`

/**
 * Compute sun-shadow overlay shader (`cs_sbv_sun_overlay`).
 * Runs only over the 64x64 `sun.ts` tiles overlapped by active `CAST_SHADOW` Dynamic SBVs.
 * Reads static sun-map depth from `sunStaticScratch` (copied from `sunMaps.texture`), traces active
 * Dynamic SBVs along `-sunDir` (closest hit toward the sun -> max `dot(hit, sunDir) + sunFar`),
 * and writes `max(staticDist, sbvDist)` (clearing fineSun bit 0 on SBV hits) back into `sunOut`.
 */
export const DYNAMIC_SBV_SUN_WGSL = /* wgsl */ `
${DYNAMIC_SBV_DESC_WGSL}
${SBV_COMMON_STRUCTS_WGSL}

const SBV_SUN_TILE_SIZE: u32 = 64u;
const SBV_SUN_MAX_TILES: u32 = 16u;

struct SbvSunTileDesc {
  corner: vec2f,
  texel: f32,
  level: u32,
  slotX: u32,
  slotY: u32,
  fineSunMask: u32,
  cacheLayer: u32,
}

struct SbvSunUniforms {
  // xyz: unit sunDir (pointing toward sun), w: sunFar
  sunDirFar: vec4f,
  // xyz: sunU, w: shadowCasterCount
  sunUCount: vec4f,
  // xyz: sunV, w: eyeSunDot (dot(eyeRel, sunDir))
  sunVEyeDot: vec4f,
  // x: rayStartDist (positive cells toward sun), y: raySpan (total cells), z: tileCount, w: pad
  raySpanCount: vec4f,
  tiles: array<SbvSunTileDesc, 16>,
}

@group(0) @binding(0) var<uniform> sunU: SbvSunUniforms;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> descs: array<DynamicSbvDesc>;
@group(0) @binding(3) var<storage, read> metas: array<DynamicSbvMeta>;
@group(0) @binding(4) var<storage, read> casterIndices: array<u32>;
@group(0) @binding(5) var sunStaticScratch: texture_2d_array<f32>;
@group(0) @binding(6) var sunOut: texture_storage_2d_array<r32float, write>;

${pagedWgsl('pool')}
${SBV_CORE_TRACE_WGSL}

@compute @workgroup_size(8, 8, 1)
fn cs_sbv_sun_overlay(@builtin(global_invocation_id) gid: vec3u) {
  let tileCount = u32(sunU.raySpanCount.z);
  if (gid.z >= tileCount || gid.z >= SBV_SUN_MAX_TILES || gid.x >= SBV_SUN_TILE_SIZE || gid.y >= SBV_SUN_TILE_SIZE) {
    return;
  }
  let tile = sunU.tiles[gid.z];
  let staticDist = textureLoad(sunStaticScratch, vec2i(i32(gid.x), i32(gid.y)), i32(tile.cacheLayer), 0).r;

  let sunDir = sunU.sunDirFar.xyz;
  let sunFar = sunU.sunDirFar.w;
  let sunUAxis = sunU.sunUCount.xyz;
  let sunVAxis = sunU.sunVEyeDot.xyz;
  let uv = fma(vec2f(f32(gid.x), f32(gid.y)), vec2f(tile.texel), tile.corner);
  let rayStart = sunU.raySpanCount.x;
  let raySpan = sunU.raySpanCount.y;

  // Start far up-sun along +sunDir and trace downward along -sunDir so the FIRST solid voxel hit
  // is the sun-closest occluder (matching march-trace through = true maximum dot(hit, sunDir)).
  let baseO = fma(sunVAxis, vec3f(uv.y), sunUAxis * uv.x);
  let ro = baseO + sunDir * (sunU.sunVEyeDot.w + rayStart);
  let rd = -sunDir;

  let casterCount = min(u32(sunU.sunUCount.w), SBV_MAX_ACTIVE);
  var bestT = raySpan;
  var anyHit = false;
  for (var i = 0u; i < casterCount; i++) {
    let idx = casterIndices[i];
    let desc = descs[idx];
    let sbvInfo = metas[idx];
    let effLod = bitcast<u32>(sbvInfo.aabbMinLod.w) & SBV_LOD_MASK;
    let h = traceDynamicSbv(desc, sbvInfo, ro, rd, 0.0, bestT, effLod, true);
    if (h.hit && h.t < bestT) {
      bestT = h.t;
      anyHit = true;
    }
  }

  var finalDist = staticDist;
  if (anyHit) {
    let hitPos = ro + rd * bestT;
    var sbvDist = dot(hitPos, sunDir) + sunFar;
    // Clear bit 0 when fineSun bit-0 tagging is active so dynamic SBV shadows never trigger fine-cell fallback.
    if (tile.fineSunMask != 0u) {
      sbvDist = bitcast<f32>(bitcast<u32>(sbvDist) & 0xfffffffeu);
    }
    if (sbvDist > finalDist) {
      finalDist = sbvDist;
    }
  }

  let dst = vec2u(tile.slotX * SBV_SUN_TILE_SIZE + gid.x, tile.slotY * SBV_SUN_TILE_SIZE + gid.y);
  textureStore(sunOut, dst, tile.level, vec4f(finalDist, 0.0, 0.0, 0.0));
}
`
