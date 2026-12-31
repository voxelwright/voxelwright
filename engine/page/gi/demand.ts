// Demand-driven injection: marking, compacting and finalising the cells a frame needs (compute WGSL) (#1603: split from gi.ts).
import { COMMON_GI_WGSL } from './sample.ts'

// ── Demand activation: cs_demand_mark, cs_demand_compact, cs_demand_finalize ─

// Screen tiles -> a bit per visible cascade voxel (and its 26 neighbours).
export const DEMAND_MARK_WGSL = /* wgsl */ `
${COMMON_GI_WGSL}

struct MarkParams {
  // xy: active renderSize, z: pixel stride between tiles, w: frameIndex
  renderInfo: vec4f,
  // xyz: camera eye (cells), w: nearDist (cells)
  camEyeNear: vec4f,
  // xyz: camera forward, w: farDist (cells)
  camFwdFar: vec4f,
  // xyz: camera right, w: tanHalf
  camRightTan: vec4f,
  // xyz: camera up, w: aspect
  camUpAspect: vec4f,
  // xyz: cascadeDim
  cascadeDim: vec4u,
  // xyz: cascade origin
  cascadeOrigins: array<vec4i, 3>,
  // x: vox0, y: vox1, z: vox2
  cascadeVoxels: vec4f,
}

@group(0) @binding(0) var depthTex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> demandMarks: array<atomic<u32>>;
@group(0) @binding(2) var<uniform> params: MarkParams;

@compute @workgroup_size(8, 8)
fn cs_demand_mark(@builtin(global_invocation_id) gid: vec3u) {
  let renderSizeI = vec2i(params.renderInfo.xy);
  let tileStride = max(u32(params.renderInfo.z), 1u);
  let frameIdx = u32(params.renderInfo.w);
  // One pixel per tile, moved inside the tile every frame so all of it is seen over time.
  let jit = vec2u(vec2f(
    hash31(vec3u(gid.xy, frameIdx)),
    hash31(vec3u(gid.yx, frameIdx + 977u)),
  ) * f32(tileStride));
  let px = vec2i(gid.xy * tileStride + min(jit, vec2u(tileStride - 1u)));
  if (px.x >= renderSizeI.x || px.y >= renderSizeI.y) {
    return;
  }
  let depth = textureLoad(depthTex, px, 0).x;
  if (depth <= 1e-7) {
    return;
  }

  // Same unprojection as cs_trace_gi.
  let uv = (vec2f(px) + 0.5) / params.renderInfo.xy;
  let sx = (uv.x * 2.0 - 1.0) * params.camRightTan.w * params.camUpAspect.w;
  let sy = (1.0 - uv.y * 2.0) * params.camRightTan.w;
  let rayStep = params.camFwdFar.xyz + params.camRightTan.xyz * sx + params.camUpAspect.xyz * sy;
  let linZ = linearDepth(depth, params.camEyeNear.w, params.camFwdFar.w);
  let worldPos = params.camEyeNear.xyz + rayStep * linZ;

  let dimU = params.cascadeDim.xyz;
  let dimI = vec3i(dimU);
  let voxSizes = array<f32, 3>(params.cascadeVoxels.x, params.cascadeVoxels.y, params.cascadeVoxels.z);
  for (var c = 0u; c < 3u; c++) {
    let origin = params.cascadeOrigins[c].xyz;
    let v = vec3i(floor(worldPos / voxSizes[c]));
    let rel = v - origin;
    if (any(rel < vec3i(-1)) || any(rel > dimI)) {
      continue;
    }
    for (var dz = -1; dz <= 1; dz++) {
      for (var dy = -1; dy <= 1; dy++) {
        for (var dx = -1; dx <= 1; dx++) {
          let nRel = rel + vec3i(dx, dy, dz);
          if (any(nRel < vec3i(0)) || any(nRel >= dimI)) {
            continue;
          }
          let idx = voxelLinearIndex(c, toroidalCoord(origin + nRel, dimU), dimU);
          let bit = 1u << (idx & 31u);
          if ((atomicLoad(&demandMarks[idx >> 5u]) & bit) == 0u) {
            atomicOr(&demandMarks[idx >> 5u], bit);
          }
        }
      }
    }
  }
}
`
// Counter slots of the demand state buffer.
export const DEMAND_STATE_WORDS = 16
export const DEMAND_STATE_WGSL = /* wgsl */ `
// 0..2: granted per cascade, 3: grant slots asked for, 4: visible cells, 5: cells a full update
// would gather, 6: background cells granted, 7: cells wanting rays, 8: last frame's 7.
const DS_SLOTS: u32 = 3u;
const DS_VISIBLE: u32 = 4u;
const DS_FULL: u32 = 5u;
const DS_BACKGROUND: u32 = 6u;
const DS_WANTED: u32 = 7u;
const DS_PREV_WANTED: u32 = 8u;
`
// Marked + exposed + solid voxels -> a compact per-cascade worklist, under the per-frame budget.
export const DEMAND_COMPACT_WGSL = /* wgsl */ `
override GI_DEMAND_CAP: u32 = 8192u;
override GI_DEMAND_BUDGET: u32 = 8192u;
override GI_DEMAND_BACKGROUND: f32 = 0.125;
${COMMON_GI_WGSL}
${DEMAND_STATE_WGSL}

// Only the head of InjectParams (the same uniform buffer cs_inject_radiance reads).
struct CompactParams {
  cascadeDims: vec4u,
  curOriginFrame: vec4i,
  prevOriginFlags: vec4i,
}

@group(0) @binding(0) var curCascade: texture_3d<f32>;
@group(0) @binding(1) var<storage, read> demandMarks: array<u32>;
@group(0) @binding(2) var<storage, read_write> demandState: array<atomic<u32>, ${DEMAND_STATE_WORDS}>;
@group(0) @binding(3) var<storage, read_write> demandList: array<u32>;
@group(0) @binding(4) var<uniform> params: CompactParams;

@compute @workgroup_size(4, 4, 4)
fn cs_demand_compact(@builtin(global_invocation_id) gid: vec3u) {
  let cascadeIdx = params.cascadeDims.x;
  let dimU = params.cascadeDims.yzw;
  if (any(gid >= dimU)) {
    return;
  }
  let dimI = vec3i(dimU);
  let curOrigin = params.curOriginFrame.xyz;
  let frameIdx = u32(max(params.curOriginFrame.w, 0));
  let prevOrigin = params.prevOriginFlags.xyz;
  let amortizeStride = max((u32(params.prevOriginFlags.w) >> 8u) & 0xffu, 1u);

  let w = curOrigin + vec3i(gid);
  // A voxel that just entered the window has no history to gather against.
  if (any(w < prevOrigin) || any(w >= prevOrigin + dimI)) {
    return;
  }
  // The same slice rule as cs_inject_radiance, so demand never gathers a cell the full update would not.
  if (amortizeStride > 1u && (u32(bitcast<u32>(w.z) + frameIdx) % amortizeStride) != 0u) {
    return;
  }
  let tc = toroidalCoord(w, dimU);
  if (textureLoad(curCascade, vec3i(tc), 0).a <= 0.001) {
    return;
  }
  var exposed = false;
  for (var f = 0u; f < 6u; f++) {
    let nw = w + faceDir(f);
    let nRel = nw - curOrigin;
    if (any(nRel < vec3i(0)) || any(nRel >= dimI)) {
      exposed = true;
    } else if (textureLoad(curCascade, vec3i(toroidalCoord(nw, dimU)), 0).a < 0.5) {
      exposed = true;
    }
  }
  if (!exposed) {
    return;
  }
  atomicAdd(&demandState[DS_FULL], 1u);

  let idx = voxelLinearIndex(cascadeIdx, tc, dimU);
  let visible = ((demandMarks[idx >> 5u] >> (idx & 31u)) & 1u) != 0u;
  let wU = bitcast<vec3u>(w);
  if (visible) {
    atomicAdd(&demandState[DS_VISIBLE], 1u);
  } else if (hash31(wU ^ vec3u(frameIdx * 2246822519u + cascadeIdx)) >= GI_DEMAND_BACKGROUND) {
    // Unseen cells get a slow refresh, so what a visible ray lands on behind the camera is not stale for ever.
    return;
  }
  atomicAdd(&demandState[DS_WANTED], 1u);

  // Over budget last frame: thin every cell alike, a different set each frame, so none starves.
  let prevWanted = atomicLoad(&demandState[DS_PREV_WANTED]);
  if (prevWanted > GI_DEMAND_BUDGET) {
    let keep = f32(GI_DEMAND_BUDGET) / f32(prevWanted);
    if (hash31(wU ^ vec3u(frameIdx * 3266489917u + 7u + cascadeIdx)) >= keep) {
      return;
    }
  }
  if (atomicAdd(&demandState[DS_SLOTS], 1u) >= GI_DEMAND_BUDGET) {
    return;
  }
  let at = atomicAdd(&demandState[cascadeIdx], 1u);
  demandList[cascadeIdx * GI_DEMAND_CAP + at] = tc.x | (tc.y << 10u) | (tc.z << 20u);
  if (!visible) {
    atomicAdd(&demandState[DS_BACKGROUND], 1u);
  }
}
`
// Turns the counters into per-cascade worklist counts (at the list's tail) and keeps the stats.
export const DEMAND_FINALIZE_WGSL = /* wgsl */ `
override GI_DEMAND_CAP: u32 = 8192u;
${DEMAND_STATE_WGSL}

@group(0) @binding(0) var<storage, read_write> demandState: array<atomic<u32>, ${DEMAND_STATE_WORDS}>;
@group(0) @binding(1) var<storage, read_write> demandList: array<u32>;
// 0..2: active per cascade, 3: active, 4: visible, 5: full-update cells, 6: background, 7: wanted.
@group(0) @binding(2) var<storage, read_write> demandStats: array<u32, 8>;
// Indirect dispatch arguments (wgX, wgY, wgZ) per cascade (3 * 3 u32 = 36 bytes).
@group(0) @binding(3) var<storage, read_write> demandIndirect: array<u32, 9>;

@compute @workgroup_size(1)
fn cs_demand_finalize() {
  var total = 0u;
  for (var c = 0u; c < 3u; c++) {
    let n = min(atomicExchange(&demandState[c], 0u), GI_DEMAND_CAP);
    demandList[3u * GI_DEMAND_CAP + c] = n;
    demandStats[c] = n;
    demandIndirect[c * 3u + 0u] = (n + 63u) / 64u;
    demandIndirect[c * 3u + 1u] = 1u;
    demandIndirect[c * 3u + 2u] = 1u;
    total += n;
  }
  atomicStore(&demandState[DS_SLOTS], 0u);
  demandStats[3] = total;
  demandStats[4] = atomicExchange(&demandState[DS_VISIBLE], 0u);
  demandStats[5] = atomicExchange(&demandState[DS_FULL], 0u);
  demandStats[6] = atomicExchange(&demandState[DS_BACKGROUND], 0u);
  let wanted = atomicExchange(&demandState[DS_WANTED], 0u);
  demandStats[7] = wanted;
  atomicStore(&demandState[DS_PREV_WANTED], wanted);
}
`
// Wipes the visibility bits before each mark: one word per thread, in its own pass.
export const DEMAND_CLEAR_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> demandMarks: array<u32>;

@compute @workgroup_size(64)
fn cs_demand_clear(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let i = gid.y * groups.x * 64u + gid.x;
  if (i < arrayLength(&demandMarks)) {
    demandMarks[i] = 0u;
  }
}
`
