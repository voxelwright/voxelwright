// Persistent zero-GC 2-level GPU Voxel BVH for dynamic bodies (#601).
//
// Accelerates ray queries against moving dynamic voxel bodies — vehicles, pedestrians,
// falling rubble, and contraptions — alongside the static 64-tree (`march-trace.ts`,
// reflection passes, ReSTIR shadow occlusion, and GI cascades):
//   - Level 1 (TLAS): stackless DFS pre-order binned-SAH binary BVH rebuilt each frame
//     in pre-allocated flat typed arrays (zero per-frame JS heap allocations), storing
//     anchor-relative world AABBs (subtracted in f64 on CPU for full SF-scale precision)
//     and both current + previous-frame rigid transforms per instance.
//   - Level 2 (BLAS): persistent pooled GPU storage of 4x4x4 sparse brick directories
//     pointing to 64-bit occupancy bitmasks + popcount-indexed packed 16-bit material kinds
//     (matching the 64-tree leaf encoding in `march-trace.ts`), with shared BLAS instancing
//     and solid-OBB proxy support.
//
// Units: 1 world cell = 0.1 m (10 cells = 1 m), Y-up right-handed frame, quaternions `[x, y, z, w]`.
import type { Born, Placed } from './told.ts'

export type BvhVec3 = readonly [number, number, number]
export type BvhQuat = readonly [number, number, number, number]

/** Dynamic body category flags packed into `BvhInstance.instanceInfo.z`. */
export const BVH_FLAG_CAR = 1 << 0
export const BVH_FLAG_PERSON = 1 << 1
export const BVH_FLAG_RUBBLE = 1 << 2
export const BVH_FLAG_CONTRAPTION = 1 << 3
export const BVH_FLAG_TRANSPARENT = 1 << 4
export const BVH_FLAG_CAST_SHADOW = 1 << 5
export const BVH_FLAG_ALL = 0xffffffff

/** Uniform-brick sentinel bit in `bvhBlasData` brick directory entries (matches `march-trace.ts`). */
export const BVH_UNIFORM_BIT = 0x80000000
/** BLAS header flag indicating an OBB proxy box with no brick grid data. */
export const BVH_BLAS_FLAG_PROXY_BOX = 1 << 0

export const DEFAULT_BVH_MAX_INSTANCES = 1024
export const DEFAULT_BVH_MAX_BLASES = 512
/** Default persistent BLAS storage pool capacity in u32 words (4M words = 16 MiB). */
export const DEFAULT_BVH_BLAS_DATA_WORDS = 4 * 1024 * 1024
/** Maximum single-frame displacement (cells = 20 m) before previous-frame velocity is invalidated. */
export const DEFAULT_BVH_TELEPORT_CELLS = 200
export const DEFAULT_BVH_MAX_STEPS = 192

/** Byte sizes of GPU structs (16-byte aligned). */
export const BVH_PARAMS_BYTES = 32
export const BVH_TLAS_NODE_BYTES = 32
export const BVH_INSTANCE_BYTES = 96
export const BVH_BLAS_HEADER_BYTES = 64

const TLAS_NODE_WORDS = BVH_TLAS_NODE_BYTES / 4 // 8 u32/f32
const INSTANCE_WORDS = BVH_INSTANCE_BYTES / 4 // 24 u32/f32
const BLAS_HEADER_WORDS = BVH_BLAS_HEADER_BYTES / 4 // 16 u32/f32
const SAH_BINS = 8
const LEAF_MAX_INSTANCES = 2
const BRICK_SHIFT = 2
const BRICK_DIM = 4
const BRICK_CELLS = 64
const MAX_BLAS_DIM = 256

export interface VoxelBvhOptions {
  /** Maximum dynamic instances tracked per frame (default `1024`). */
  readonly maxInstances?: number
  /** Maximum distinct BLAS grids registered simultaneously (default `512`). */
  readonly maxBlases?: number
  /** Persistent GPU storage pool size in 32-bit words for packed BLAS bricks (default `4,194,304` = 16 MiB). */
  readonly blasDataWords?: number
  /** Maximum DDA steps inside a single BLAS before early exit (default `192`). */
  readonly maxStepsPerBlas?: number
  /** Single-frame translation threshold (cells) above which previous-frame velocity is reset (default `200`). */
  readonly teleportThresholdCells?: number
}

export interface VoxelBvhStats {
  readonly activeInstances: number
  readonly tlasNodes: number
  readonly registeredBlases: number
  readonly blasDataWordsUsed: number
  readonly blasDataWordsCapacity: number
  readonly frameIndex: number
  readonly maxInstances: number
  readonly maxBlases: number
}

export interface VoxelBvh {
  readonly maxInstances: number
  readonly maxBlases: number
  readonly blasDataWordsCapacity: number
  readonly paramsBuffer: GPUBuffer
  readonly tlasNodesBuffer: GPUBuffer
  readonly instancesBuffer: GPUBuffer
  readonly blasHeadersBuffer: GPUBuffer
  readonly blasDataBuffer: GPUBuffer
  /** Bind group layout matching `voxelBvhBindings()` (0=params, 1=tlasNodes, 2=instances, 3=blasHeaders, 4=blasData). */
  readonly bindGroupLayout: GPUBindGroupLayout
  /** Persistent bind group ready for compute/fragment tracing passes (`march-trace`, reflections, ReSTIR, GI). */
  readonly bindGroup: GPUBindGroup

  /**
   * Registers a BLAS from a dense `Uint16Array` voxel grid laid out as `cells[(y * sizeZ + z) * sizeX + x]`
   * (matching `fine.ts`). Returns a handle `blasId >= 0`, or `-1` if capacity is exhausted.
   */
  registerBlasFromVoxels(cells: Uint16Array, size: readonly [number, number, number]): number
  /**
   * Registers a BLAS from a `Born` body's merged exterior face words (`told.ts` / `pieces.ts`).
   * Stamps every occupied surface voxel with its exact 16-bit material kind into sparse 4x4x4 bricks.
   * Returns a handle `blasId >= 0`, or `-1` if capacity is exhausted.
   */
  registerBlasFromBorn(born: Pick<Born, 'size' | 'faces'>): number
  /**
   * Registers a lightweight solid OBB proxy BLAS (0 brick storage words), useful for simplified
   * figures, distant debris, or box contraptions. Returns `blasId >= 0`, or `-1` if full.
   */
  registerBoxBlas(size: readonly [number, number, number], uniformKind: number): number
  /** Releases a previously registered BLAS slot and returns its brick pool range to the free list. */
  unregisterBlas(blasId: number): void

  /**
   * Begins staging dynamic instances for a new frame.
   * `anchorX/Y/Z` must match the marcher's current frame anchor (`Math.floor(eye / 64) * 64`);
   * both current and previous-frame world positions are subtracted in f64 against this anchor.
   */
  beginFrame(anchorX?: number, anchorY?: number, anchorZ?: number): void
  /**
   * Stages one moving dynamic voxel body for the current frame (zero-GC).
   * Automatically tracks previous-frame rigid transforms per `bodyId` across frames.
   * Returns the staged instance slot index, or `-1` if invalid/full.
   */
  setInstance(
    bodyId: number,
    blasId: number,
    posX: number, posY: number, posZ: number,
    qx: number, qy: number, qz: number, qw: number,
    comX: number, comY: number, comZ: number,
    cellScale?: number,
    flags?: number,
    materialOverride?: number,
  ): number
  /** Convenience zero-GC overload accepting a `Placed` record from `told.ts`. */
  setInstanceFromPlaced(
    placed: Placed,
    blasId: number,
    com: BvhVec3,
    cellScale?: number,
    flags?: number,
    materialOverride?: number,
  ): number
  /**
   * Builds the stackless pre-order binned-SAH TLAS over all staged instances and uploads
   * dirty BLAS/TLAS/instance ranges to the GPU in a single zero-GC batch.
   */
  buildAndUpload(queue?: GPUQueue): void
  /** Clears previous-frame rigid transform history (call on camera teleport, rewind cut, or realm swap). */
  resetHistory(): void
  /** Clears all registered BLASes and active instances, resetting the pool cleanly. */
  clearAll(): void
  /** Returns current frame BVH telemetry snapshot. */
  stats(): VoxelBvhStats
  /** Destroys all owned GPU buffers. */
  destroy(): void
}

/**
 * Generates standard WGSL resource bindings for `VOXEL_BVH_WGSL` in the chosen bind group.
 * Matches `VoxelBvh.bindGroupLayout` and `VoxelBvh.bindGroup`.
 */
export function voxelBvhBindings(group = 4, baseBinding = 0): string {
  return /* wgsl */ `
@group(${group}) @binding(${baseBinding}) var<uniform> bvhParams: BvhParams;
@group(${group}) @binding(${baseBinding + 1}) var<storage, read> bvhTlasNodes: array<TlasNode>;
@group(${group}) @binding(${baseBinding + 2}) var<storage, read> bvhInstances: array<BvhInstance>;
@group(${group}) @binding(${baseBinding + 3}) var<storage, read> bvhBlasHeaders: array<BlasHeader>;
@group(${group}) @binding(${baseBinding + 4}) var<storage, read> bvhBlasData: array<u32>;
`
}

/**
 * Reusable 2-level GPU Voxel BVH traversal WGSL library ready for drop-in inclusion in
 * `march-trace.ts`, reflection passes, ReSTIR occlusion, and GI cascades.
 *
 * Expects bindings `bvhParams`, `bvhTlasNodes`, `bvhInstances`, `bvhBlasHeaders`, and `bvhBlasData`
 * (see `voxelBvhBindings()`).
 *
 * Provides:
 *  - `traceDynamicBvh(ro, rd, tMax) -> DynamicBvhHit`
 *  - `traceDynamicBvhMask(ro, rd, tMax, flagMask) -> DynamicBvhHit`
 *  - `traceDynamicBvhAnyHit(ro, rd, tMax) -> bool`
 *  - `dynamicBvhScreenVelocity(hit, curClip, prevViewProj, hasPrevCam) -> vec2f`
 */
export const VOXEL_BVH_WGSL = /* wgsl */ `
const BVH_UNIFORM_BIT: u32 = 0x80000000u;
const BVH_BLAS_PROXY_BOX: u32 = 1u;
const BVH_FLAG_ALL_MASK: u32 = 0xffffffffu;

struct BvhParams {
  // x: tlasNodeCount, y: instanceCount, z: blasCount, w: maxStepsPerBlas
  counts: vec4u,
  // xyz: current world anchor (informational; instance pos/prevPos are already anchor-relative), w: enabled (> 0.5)
  anchorEnabled: vec4f,
}

struct TlasNode {
  // Anchor-relative world AABB min (cells)
  bmin: vec3f,
  // Next pre-order node index when ray misses this node's AABB (or finishes leaf)
  missNext: u32,
  // Anchor-relative world AABB max (cells)
  bmax: vec3f,
  // 0u = internal node (hit steps to idx + 1u); nonzero = leaf: firstInst = w & 0x00ffffffu, count = w >> 24u
  leafWord: u32,
}

struct BvhInstance {
  // xyz: current anchor-relative center of mass (cells), w: cellScale (world cells per local voxel)
  posScale: vec4f,
  // Current unit quaternion [x, y, z, w] rotating local -> world
  rot: vec4f,
  // xyz: previous-frame center of mass relative to CURRENT anchor (cells), w: hasPrev (1.0 valid, 0.0 reset/new)
  prevPosHas: vec4f,
  // Previous-frame unit quaternion [x, y, z, w] rotating local -> world
  prevRot: vec4f,
  // xyz: body-local center of mass (local voxel units), w: invCellScale (1.0 / cellScale)
  comInvScale: vec4f,
  // x: bodyId, y: blasId, z: category/flags, w: optional uniform kind override (0u = use BLAS voxel kind)
  instanceInfo: vec4u,
}

struct BlasHeader {
  // Voxel grid dimensions (sizeX, sizeY, sizeZ)
  dims: vec3u,
  // Word offset of 4x4x4 brick directory inside bvhBlasData
  dirOffset: u32,
  // Brick grid dimensions (ceil(size / 4))
  bricks: vec3u,
  // Bit 0: solid OBB proxy box (no brick lookup)
  flags: u32,
  // Tight local-space occupied minimum voxel corner
  localMin: vec3f,
  // Uniform material kind used for OBB proxy BLASes
  uniformKind: u32,
  // Tight local-space occupied maximum voxel corner
  localMax: vec3f,
  pad: u32,
}

struct DynamicBvhHit {
  // Distance along ray in world cells, or -1.0 on miss.
  t: f32,
  // Packed 16-bit Voxelwright kind (material = kind & 15u, palette = (kind >> 8u) & 255u).
  kind: u32,
  // Unique moving body identifier (0u on miss).
  bodyId: u32,
  // Instance category/flags bitmask.
  flags: u32,
  // Unit outward surface normal in world space.
  n: vec3f,
  // 1.0 when previous-frame rigid transform is valid, 0.0 for newly spawned/teleported bodies.
  hasPrev: f32,
  // Hit voxel coordinate in body-local integer grid space.
  localCell: vec3i,
  // World cells per local voxel of the hit body.
  cellScale: f32,
  // Exact previous-frame anchor-relative world position of the hit point (for prevViewProj reprojection).
  prevWorldPos: vec3f,
  // Registered BLAS identifier of the hit body.
  blasId: u32,
  // Exact per-frame world displacement velocity (curWorldPos - prevWorldPos) in cells/frame.
  velocity: vec3f,
  // Ray distance (world cells) where the ray exits the hit voxel.
  tOut: f32,
}

fn bvhEmptyHit() -> DynamicBvhHit {
  var h: DynamicBvhHit;
  h.t = -1.0;
  h.kind = 0u;
  h.bodyId = 0u;
  h.flags = 0u;
  h.n = vec3f(0.0);
  h.hasPrev = 0.0;
  h.localCell = vec3i(0);
  h.cellScale = 1.0;
  h.prevWorldPos = vec3f(0.0);
  h.blasId = 0u;
  h.velocity = vec3f(0.0);
  h.tOut = -1.0;
  return h;
}

fn bvhSafeInv(d: vec3f) -> vec3f {
  let sx = select(-1.0, 1.0, d.x >= 0.0);
  let sy = select(-1.0, 1.0, d.y >= 0.0);
  let sz = select(-1.0, 1.0, d.z >= 0.0);
  let safe = vec3f(
    select(d.x, sx * 1e-8, abs(d.x) < 1e-8),
    select(d.y, sy * 1e-8, abs(d.y) < 1e-8),
    select(d.z, sz * 1e-8, abs(d.z) < 1e-8),
  );
  return 1.0 / safe;
}

// Forward quaternion rotation (local -> world), matching pieces.ts Hamilton layout [x, y, z, w].
fn bvhRotate(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

// Inverse quaternion rotation (world -> local) via unit conjugate [-x, -y, -z, w].
fn bvhRotateInv(q: vec4f, v: vec3f) -> vec3f {
  let cq = -q.xyz;
  let t = 2.0 * cross(cq, v);
  return v + q.w * t + cross(cq, t);
}

fn bvhHasBit(lo: u32, hi: u32, bit: u32) -> bool {
  return ((select(lo, hi, bit >= 32u) >> (bit & 31u)) & 1u) != 0u;
}

fn bvhPopBefore(lo: u32, hi: u32, bit: u32) -> u32 {
  var c = 0u;
  if (bit >= 32u) {
    let shift = bit - 32u;
    let mask = select(0u, (1u << shift) - 1u, shift > 0u);
    c = countOneBits(lo) + countOneBits(hi & mask);
  } else {
    let mask = select(0u, (1u << bit) - 1u, bit > 0u);
    c = countOneBits(lo & mask);
  }
  return c;
}

// Fast ray-vs-AABB overlap test returning tNear (or -1.0 on miss).
fn bvhSlabNear(ro: vec3f, invRd: vec3f, bmin: vec3f, bmax: vec3f, tMax: f32) -> f32 {
  let t0 = (bmin - ro) * invRd;
  let t1 = (bmax - ro) * invRd;
  let tLo = min(t0, t1);
  let tHi = max(t0, t1);
  let tEnter = max(max(tLo.x, tLo.y), max(tLo.z, 0.0));
  let tExit = min(min(tHi.x, tHi.y), min(tHi.z, tMax));
  return select(-1.0, tEnter, tEnter <= tExit && tExit > 0.0 && tEnter < tMax);
}

// Computes entering slab outward normal in local space (or dominant opposite axis if starting inside).
fn bvhEntryNormal(tLo: vec3f, tEnter: f32, toward: vec3i, rdL: vec3f) -> vec3f {
  var n = vec3f(0.0, 1.0, 0.0);
  if (tEnter > 0.0) {
    if (tLo.x >= tLo.y && tLo.x >= tLo.z) {
      n = vec3f(-f32(toward.x), 0.0, 0.0);
    } else if (tLo.y >= tLo.z) {
      n = vec3f(0.0, -f32(toward.y), 0.0);
    } else {
      n = vec3f(0.0, 0.0, -f32(toward.z));
    }
  } else {
    let a = abs(rdL);
    if (a.x >= a.y && a.x >= a.z) {
      n = vec3f(-f32(toward.x), 0.0, 0.0);
    } else if (a.y >= a.z) {
      n = vec3f(0.0, -f32(toward.y), 0.0);
    } else {
      n = vec3f(0.0, 0.0, -f32(toward.z));
    }
  }
  return n;
}

struct BvhBlasResult {
  hit: bool,
  tLocal: f32,
  tOutLocal: f32,
  kind: u32,
  nLocal: vec3f,
  localCell: vec3i,
}

// Traces one dynamic body's BLAS in body-local voxel space (2-level 4x4x4 brick DDA + 64-bit occupancy).
fn bvhTraceBlas(
  inst: BvhInstance,
  hdr: BlasHeader,
  roL: vec3f,
  rdL: vec3f,
  tMaxL: f32,
  maxSteps: u32,
  anyHit: bool,
) -> BvhBlasResult {
  var res: BvhBlasResult;
  res.hit = false;
  res.tLocal = -1.0;
  res.tOutLocal = -1.0;
  res.kind = 0u;
  res.nLocal = vec3f(0.0, 1.0, 0.0);
  res.localCell = vec3i(0);

  let invL = bvhSafeInv(rdL);
  let t0 = (hdr.localMin - roL) * invL;
  let t1 = (hdr.localMax - roL) * invL;
  let tLo = min(t0, t1);
  let tHi = max(t0, t1);
  let tEnter = max(max(tLo.x, tLo.y), max(tLo.z, 0.0));
  let tExit = min(min(tHi.x, tHi.y), min(tHi.z, tMaxL));

  if (tEnter < tExit && tExit > 0.0 && tEnter < tMaxL) {
    let toward = vec3i(
      select(-1, 1, rdL.x >= 0.0),
      select(-1, 1, rdL.y >= 0.0),
      select(-1, 1, rdL.z >= 0.0),
    );
    let ahead = vec3f(
      select(0.0, 1.0, rdL.x >= 0.0),
      select(0.0, 1.0, rdL.y >= 0.0),
      select(0.0, 1.0, rdL.z >= 0.0),
    );
    let dimsI = vec3i(hdr.dims);
    let bricksI = vec3i(hdr.bricks);
    let entryNorm = bvhEntryNormal(tLo, tEnter, toward, rdL);

    if ((hdr.flags & BVH_BLAS_PROXY_BOX) != 0u) {
      res.hit = true;
      res.tLocal = tEnter;
      res.tOutLocal = tExit;
      res.kind = select(hdr.uniformKind, inst.instanceInfo.w, inst.instanceInfo.w != 0u);
      res.nLocal = entryNorm;
      res.localCell = clamp(vec3i(floor(roL + rdL * (tEnter + 1e-4))), vec3i(0), max(dimsI - vec3i(1), vec3i(0)));
    } else if (all(hdr.bricks > vec3u(0u))) {
      let eps = 1e-4;
      let startP = roL + rdL * (tEnter + eps);
      var bc = clamp(vec3i(floor(startP * 0.25)), vec3i(0), bricksI - vec3i(1));
      var bNext = ((vec3f(bc) + ahead) * 4.0 - roL) * invL;
      let bEach = abs(invL) * 4.0;
      let sEach = abs(invL);
      var tB = tEnter;
      var bNorm = entryNorm;
      var steps = 0u;

      for (var bi = 0u; bi < maxSteps; bi++) {
        if (steps >= maxSteps || tB >= tExit) { break; }
        steps += 1u;
        let bExit = min(min(bNext.x, bNext.y), min(bNext.z, tExit));
        let bIdx = u32(bc.x) + hdr.bricks.x * (u32(bc.z) + hdr.bricks.z * u32(bc.y));
        let entry = bvhBlasData[hdr.dirOffset + bIdx];

        if (entry != 0u) {
          if ((entry & BVH_UNIFORM_BIT) != 0u) {
            res.hit = true;
            res.tLocal = tB;
            res.tOutLocal = bExit;
            res.kind = select(entry & 0xffffu, inst.instanceInfo.w, inst.instanceInfo.w != 0u);
            res.nLocal = bNorm;
            res.localCell = clamp(vec3i(floor(roL + rdL * (tB + eps))), bc * 4, min(bc * 4 + vec3i(3), dimsI - vec3i(1)));
            break;
          }

          let occLo = bvhBlasData[entry];
          let occHi = bvhBlasData[entry + 1u];
          let bBase = bc * 4;
          var sub = clamp(vec3i(floor(roL + rdL * (tB + eps))) - bBase, vec3i(0), vec3i(3));
          var sNext = (vec3f(bBase + sub) + ahead - roL) * invL;
          var tSub = tB;
          var sNorm = bNorm;

          for (var si = 0u; si < 12u; si++) {
            let bit = u32(sub.x) + 4u * u32(sub.z) + 16u * u32(sub.y);
            if (bvhHasBit(occLo, occHi, bit)) {
              res.hit = true;
              res.tLocal = tSub;
              res.tOutLocal = min(min(sNext.x, sNext.y), min(sNext.z, bExit));
              res.nLocal = sNorm;
              res.localCell = bBase + sub;
              if (anyHit) {
                res.kind = select(1u, inst.instanceInfo.w, inst.instanceInfo.w != 0u);
              } else if (inst.instanceInfo.w != 0u) {
                res.kind = inst.instanceInfo.w;
              } else {
                let nth = bvhPopBefore(occLo, occHi, bit);
                res.kind = (bvhBlasData[entry + 2u + (nth >> 1u)] >> (16u * (nth & 1u))) & 0xffffu;
              }
              break;
            }
            if (sNext.x <= sNext.y && sNext.x <= sNext.z) {
              tSub = sNext.x;
              sNext.x += sEach.x;
              sub.x += toward.x;
              sNorm = vec3f(-f32(toward.x), 0.0, 0.0);
            } else if (sNext.y <= sNext.z) {
              tSub = sNext.y;
              sNext.y += sEach.y;
              sub.y += toward.y;
              sNorm = vec3f(0.0, -f32(toward.y), 0.0);
            } else {
              tSub = sNext.z;
              sNext.z += sEach.z;
              sub.z += toward.z;
              sNorm = vec3f(0.0, 0.0, -f32(toward.z));
            }
            if (any(sub < vec3i(0)) || any(sub >= vec3i(4)) || tSub >= bExit) { break; }
          }
          if (res.hit) { break; }
        }

        if (bNext.x <= bNext.y && bNext.x <= bNext.z) {
          tB = bNext.x;
          bNext.x += bEach.x;
          bc.x += toward.x;
          bNorm = vec3f(-f32(toward.x), 0.0, 0.0);
        } else if (bNext.y <= bNext.z) {
          tB = bNext.y;
          bNext.y += bEach.y;
          bc.y += toward.y;
          bNorm = vec3f(0.0, -f32(toward.y), 0.0);
        } else {
          tB = bNext.z;
          bNext.z += bEach.z;
          bc.z += toward.z;
          bNorm = vec3f(0.0, 0.0, -f32(toward.z));
        }
        if (any(bc < vec3i(0)) || any(bc >= bricksI)) { break; }
      }
    }
  }
  return res;
}

// Traces all moving dynamic voxel bodies matching flagMask against anchor-relative ray (ro, rd) up to tMax (world cells).
// Returns hit distance, world normal, local cell, packed material kind, bodyId, and exact previous-frame rigid velocity.
fn traceDynamicBvhMask(ro: vec3f, rd: vec3f, tMax: f32, flagMask: u32) -> DynamicBvhHit {
  var best = bvhEmptyHit();
  let nodeCount = bvhParams.counts.x;
  if (bvhParams.anchorEnabled.w < 0.5 || nodeCount == 0u || tMax <= 0.0) {
    return best;
  }

  let invRd = bvhSafeInv(rd);
  let maxSteps = max(bvhParams.counts.w, 16u);
  let instTotal = bvhParams.counts.y;
  let blasTotal = bvhParams.counts.z;
  var bestT = tMax;
  var bestInstIdx = 0xffffffffu;
  var bestLocalHitP = vec3f(0.0);

  var nodeIdx = 0u;
  for (var guard = 0u; guard < 1024u; guard++) {
    if (nodeIdx >= nodeCount) { break; }
    let node = bvhTlasNodes[nodeIdx];
    let nearT = bvhSlabNear(ro, invRd, node.bmin, node.bmax, bestT);
    if (nearT < 0.0) {
      nodeIdx = node.missNext;
      continue;
    }

    if (node.leafWord == 0u) {
      nodeIdx += 1u;
      continue;
    }

    let firstInst = node.leafWord & 0x00ffffffu;
    let instCount = node.leafWord >> 24u;
    let endInst = min(firstInst + instCount, instTotal);
    for (var ii = firstInst; ii < endInst; ii++) {
      let inst = bvhInstances[ii];
      if ((inst.instanceInfo.z & flagMask) == 0u) { continue; }
      let blasId = inst.instanceInfo.y;
      if (blasId >= blasTotal) { continue; }
      let hdr = bvhBlasHeaders[blasId];

      let invScale = inst.comInvScale.w;
      let roL = inst.comInvScale.xyz + bvhRotateInv(inst.rot, ro - inst.posScale.xyz) * invScale;
      let rdL = bvhRotateInv(inst.rot, rd);
      let tMaxL = bestT * invScale;
      let r = bvhTraceBlas(inst, hdr, roL, rdL, tMaxL, maxSteps, false);
      if (r.hit) {
        let cellScale = inst.posScale.w;
        let tWorld = r.tLocal * cellScale;
        if (tWorld >= 0.0 && tWorld < bestT) {
          bestT = tWorld;
          bestInstIdx = ii;
          bestLocalHitP = roL + rdL * r.tLocal;
          best.t = tWorld;
          best.tOut = r.tOutLocal * cellScale;
          best.kind = r.kind;
          best.bodyId = inst.instanceInfo.x;
          best.blasId = blasId;
          best.flags = inst.instanceInfo.z;
          best.n = normalize(bvhRotate(inst.rot, r.nLocal));
          best.localCell = r.localCell;
          best.cellScale = cellScale;
          best.hasPrev = inst.prevPosHas.w;
        }
      }
    }
    nodeIdx = node.missNext;
  }

  // Compute exact previous-frame rigid-body world position and frame displacement velocity once for the winning hit.
  if (bestInstIdx != 0xffffffffu) {
    let inst = bvhInstances[bestInstIdx];
    let curWorldP = ro + rd * best.t;
    if (inst.prevPosHas.w > 0.5) {
      let localRel = (bestLocalHitP - inst.comInvScale.xyz) * inst.posScale.w;
      let prevWorldP = inst.prevPosHas.xyz + bvhRotate(inst.prevRot, localRel);
      best.prevWorldPos = prevWorldP;
      best.velocity = curWorldP - prevWorldP;
    } else {
      best.prevWorldPos = curWorldP;
      best.velocity = vec3f(0.0);
    }
  }
  return best;
}

// Primary entry point for march-trace.ts, reflection passes, and GI bounce tracing.
fn traceDynamicBvh(ro: vec3f, rd: vec3f, tMax: f32) -> DynamicBvhHit {
  return traceDynamicBvhMask(ro, rd, tMax, BVH_FLAG_ALL_MASK);
}

// Fast early-out shadow / occlusion query for ReSTIR-DI, sun shadows, and GI visibility.
fn traceDynamicBvhAnyHit(ro: vec3f, rd: vec3f, tMax: f32) -> bool {
  let nodeCount = bvhParams.counts.x;
  if (bvhParams.anchorEnabled.w < 0.5 || nodeCount == 0u || tMax <= 0.0) {
    return false;
  }

  let invRd = bvhSafeInv(rd);
  let maxSteps = max(bvhParams.counts.w, 16u);
  let instTotal = bvhParams.counts.y;
  let blasTotal = bvhParams.counts.z;
  var occluded = false;

  var nodeIdx = 0u;
  for (var guard = 0u; guard < 1024u; guard++) {
    if (nodeIdx >= nodeCount || occluded) { break; }
    let node = bvhTlasNodes[nodeIdx];
    if (bvhSlabNear(ro, invRd, node.bmin, node.bmax, tMax) < 0.0) {
      nodeIdx = node.missNext;
      continue;
    }
    if (node.leafWord == 0u) {
      nodeIdx += 1u;
      continue;
    }
    let firstInst = node.leafWord & 0x00ffffffu;
    let instCount = node.leafWord >> 24u;
    let endInst = min(firstInst + instCount, instTotal);
    for (var ii = firstInst; ii < endInst; ii++) {
      let inst = bvhInstances[ii];
      if ((inst.instanceInfo.z & ${BVH_FLAG_CAST_SHADOW}u) == 0u) { continue; }
      let blasId = inst.instanceInfo.y;
      if (blasId >= blasTotal) { continue; }
      let hdr = bvhBlasHeaders[blasId];
      let invScale = inst.comInvScale.w;
      let roL = inst.comInvScale.xyz + bvhRotateInv(inst.rot, ro - inst.posScale.xyz) * invScale;
      let rdL = bvhRotateInv(inst.rot, rd);
      let r = bvhTraceBlas(inst, hdr, roL, rdL, tMax * invScale, maxSteps, true);
      if (r.hit) {
        occluded = true;
        break;
      }
    }
    nodeIdx = node.missNext;
  }
  return occluded;
}

// Converts a DynamicBvhHit's exact previous-frame world position into a TAA/TSR UV velocity (prevUV - curUV),
// returning sentinel (2.0, 2.0) when the body has no valid previous-frame transform or clipped behind camera.
fn dynamicBvhScreenVelocity(
  hit: DynamicBvhHit,
  curClip: vec4f,
  prevViewProj: mat4x4f,
  hasPrevCam: bool,
) -> vec2f {
  if (!hasPrevCam) { return vec2f(0.0); }
  if (hit.hasPrev < 0.5 || curClip.w <= 1e-4) { return vec2f(2.0, 2.0); }
  let prevClip = prevViewProj * vec4f(hit.prevWorldPos, 1.0);
  if (prevClip.w <= 1e-4) { return vec2f(2.0, 2.0); }
  let curNdc = curClip.xy / curClip.w;
  let prevNdc = prevClip.xy / prevClip.w;
  let curUv = vec2f(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
  let prevUv = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
  return prevUv - curUv;
}
`

interface FreeBlock {
  offset: number
  words: number
}

interface BlasRecord {
  alive: boolean
  dimsX: number
  dimsY: number
  dimsZ: number
  bricksX: number
  bricksY: number
  bricksZ: number
  dirOffset: number
  totalWords: number
  flags: number
  uniformKind: number
  minX: number
  minY: number
  minZ: number
  maxX: number
  maxY: number
  maxZ: number
}

/** Creates a persistent zero-GC 2-level GPU Voxel BVH (`TLAS` -> packed `4x4x4` brick `BLAS`). */
export function createVoxelBvh(
  device: GPUDevice,
  options: VoxelBvhOptions = {},
): VoxelBvh {
  const maxInstances = Math.max(1, Math.min(16_384, Math.floor(options.maxInstances ?? DEFAULT_BVH_MAX_INSTANCES)))
  const maxBlases = Math.max(1, Math.min(8_192, Math.floor(options.maxBlases ?? DEFAULT_BVH_MAX_BLASES)))
  const blasDataWordsCapacity = Math.max(4096, Math.floor(options.blasDataWords ?? DEFAULT_BVH_BLAS_DATA_WORDS))
  const maxStepsPerBlas = Math.max(16, Math.min(1024, Math.floor(options.maxStepsPerBlas ?? DEFAULT_BVH_MAX_STEPS)))
  const teleportThreshold = Math.max(1, options.teleportThresholdCells ?? DEFAULT_BVH_TELEPORT_CELLS)
  const teleportSq = teleportThreshold * teleportThreshold
  const maxTlasNodes = maxInstances * 2

  const paramsBuffer = device.createBuffer({
    label: 'voxel-bvh-params',
    size: BVH_PARAMS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const tlasNodesBuffer = device.createBuffer({
    label: 'voxel-bvh-tlas-nodes',
    size: maxTlasNodes * BVH_TLAS_NODE_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const instancesBuffer = device.createBuffer({
    label: 'voxel-bvh-instances',
    size: maxInstances * BVH_INSTANCE_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const blasHeadersBuffer = device.createBuffer({
    label: 'voxel-bvh-blas-headers',
    size: maxBlases * BVH_BLAS_HEADER_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const blasDataBuffer = device.createBuffer({
    label: 'voxel-bvh-blas-data',
    size: blasDataWordsCapacity * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })

  const vis = GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT
  const bindGroupLayout = device.createBindGroupLayout({
    label: 'voxel-bvh-bgl',
    entries: [
      { binding: 0, visibility: vis, buffer: { type: 'uniform' } },
      { binding: 1, visibility: vis, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: vis, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: vis, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: vis, buffer: { type: 'read-only-storage' } },
    ],
  })
  const bindGroup = device.createBindGroup({
    label: 'voxel-bvh-bg',
    layout: bindGroupLayout,
    entries: [
      { binding: 0, resource: { buffer: paramsBuffer } },
      { binding: 1, resource: { buffer: tlasNodesBuffer } },
      { binding: 2, resource: { buffer: instancesBuffer } },
      { binding: 3, resource: { buffer: blasHeadersBuffer } },
      { binding: 4, resource: { buffer: blasDataBuffer } },
    ],
  })

  // Persistent CPU staging buffers (zero per-frame heap allocations).
  const paramsRaw = new ArrayBuffer(BVH_PARAMS_BYTES)
  const paramsU32 = new Uint32Array(paramsRaw)
  const paramsF32 = new Float32Array(paramsRaw)

  const tlasRaw = new ArrayBuffer(maxTlasNodes * BVH_TLAS_NODE_BYTES)
  const tlasF32 = new Float32Array(tlasRaw)
  const tlasU32 = new Uint32Array(tlasRaw)

  // Staged instances (before SAH leaf reorder) + reordered upload buffer.
  const stagedRaw = new ArrayBuffer(maxInstances * BVH_INSTANCE_BYTES)
  const stagedF32 = new Float32Array(stagedRaw)
  const stagedU32 = new Uint32Array(stagedRaw)

  const orderedRaw = new ArrayBuffer(maxInstances * BVH_INSTANCE_BYTES)
  const orderedU32 = new Uint32Array(orderedRaw)

  const blasHeadersRaw = new ArrayBuffer(maxBlases * BVH_BLAS_HEADER_BYTES)
  const blasHeadersU32 = new Uint32Array(blasHeadersRaw)
  const blasHeadersF32 = new Float32Array(blasHeadersRaw)

  // Per-instance anchor-relative world AABB & centroid arrays for fast binned-SAH TLAS build.
  const instMinX = new Float32Array(maxInstances)
  const instMinY = new Float32Array(maxInstances)
  const instMinZ = new Float32Array(maxInstances)
  const instMaxX = new Float32Array(maxInstances)
  const instMaxY = new Float32Array(maxInstances)
  const instMaxZ = new Float32Array(maxInstances)
  const instCenX = new Float32Array(maxInstances)
  const instCenY = new Float32Array(maxInstances)
  const instCenZ = new Float32Array(maxInstances)
  const instOrder = new Int32Array(maxInstances)

  // Iterative SAH build scratch (zero recursion, zero allocations).
  const stackStart = new Int32Array(maxTlasNodes)
  const stackEnd = new Int32Array(maxTlasNodes)
  const stackParent = new Int32Array(maxTlasNodes)
  const stackIsRight = new Uint8Array(maxTlasNodes)
  const nodeEndOut = new Int32Array(maxTlasNodes)
  const binCount = new Int32Array(SAH_BINS)
  const binMinX = new Float32Array(SAH_BINS)
  const binMinY = new Float32Array(SAH_BINS)
  const binMinZ = new Float32Array(SAH_BINS)
  const binMaxX = new Float32Array(SAH_BINS)
  const binMaxY = new Float32Array(SAH_BINS)
  const binMaxZ = new Float32Array(SAH_BINS)
  const rightArea = new Float32Array(SAH_BINS)
  const rightCount = new Int32Array(SAH_BINS)

  // Previous-frame world-space rigid transform history per bodyId (stored in f64 for SF precision!).
  // Fixed-size slot pool indexed by bodyId -> slot, evicted cleanly when unseen.
  const histCap = Math.max(maxInstances * 2, 2048)
  const histPosF64 = new Float64Array(histCap * 3)
  const histRotF32 = new Float32Array(histCap * 4)
  const histFrameU32 = new Uint32Array(histCap)
  const histBodyIdI32 = new Int32Array(histCap).fill(-1)
  const bodyToHistSlot = new Map<number, number>()
  const freeHistSlots: number[] = []
  let nextHistSlot = 0

  // Staged current-frame world f64 positions + quaternions so history updates cleanly after upload.
  const curBodyIds = new Int32Array(maxInstances)
  const curWorldPosF64 = new Float64Array(maxInstances * 3)
  const curWorldRotF32 = new Float32Array(maxInstances * 4)

  // BLAS table & pool allocator (bump + free-list).
  const blasRecords: BlasRecord[] = Array.from({ length: maxBlases }, () => ({
    alive: false,
    dimsX: 0, dimsY: 0, dimsZ: 0,
    bricksX: 0, bricksY: 0, bricksZ: 0,
    dirOffset: 0, totalWords: 0,
    flags: 0, uniformKind: 0,
    minX: 0, minY: 0, minZ: 0,
    maxX: 0, maxY: 0, maxZ: 0,
  }))
  const freeBlasIds: number[] = []
  const freeBlocks: FreeBlock[] = []
  let nextBlasId = 0
  let registeredBlasCount = 0
  let blasHeadersDirtyMin = maxBlases
  let blasHeadersDirtyMax = -1
  // Word 0 of blasDataBuffer is reserved as empty sentinel (0u = empty brick).
  let blasDataBump = 1
  let blasDataUsedWords = 1
  const pendingBlasUploads: { offset: number; data: Uint32Array<ArrayBuffer> }[] = []

  // Reusable scratch buffers for BLAS brick packing (grown only when a larger BLAS arrives).
  let scratchBrickKinds = new Uint16Array(BRICK_CELLS)
  let scratchBrickDir = new Uint32Array(4096)
  let scratchPackBuf = new Uint32Array(16_384)
  let scratchDenseCells = new Uint16Array(0)

  let anchorX = 0
  let anchorY = 0
  let anchorZ = 0
  let stagedCount = 0
  let tlasNodeCount = 0
  let frameIndex = 0
  let destroyed = false

  function allocBlasWords(wordCount: number): number {
    if (wordCount <= 0) return 0
    // First-fit from free list.
    for (let i = 0; i < freeBlocks.length; i++) {
      const blk = freeBlocks[i]
      if (blk.words >= wordCount) {
        const off = blk.offset
        if (blk.words === wordCount) {
          freeBlocks.splice(i, 1)
        } else {
          blk.offset += wordCount
          blk.words -= wordCount
        }
        blasDataUsedWords += wordCount
        return off
      }
    }
    if (blasDataBump + wordCount > blasDataWordsCapacity) return -1
    const off = blasDataBump
    blasDataBump += wordCount
    blasDataUsedWords += wordCount
    return off
  }

  function freeBlasWords(offset: number, wordCount: number): void {
    if (offset <= 0 || wordCount <= 0) return
    blasDataUsedWords = Math.max(1, blasDataUsedWords - wordCount)
    // Insert sorted and coalesce adjacent blocks.
    let idx = 0
    while (idx < freeBlocks.length && freeBlocks[idx].offset < offset) idx++
    freeBlocks.splice(idx, 0, { offset, words: wordCount })
    if (idx + 1 < freeBlocks.length && freeBlocks[idx].offset + freeBlocks[idx].words === freeBlocks[idx + 1].offset) {
      freeBlocks[idx].words += freeBlocks[idx + 1].words
      freeBlocks.splice(idx + 1, 1)
    }
    if (idx > 0 && freeBlocks[idx - 1].offset + freeBlocks[idx - 1].words === freeBlocks[idx].offset) {
      freeBlocks[idx - 1].words += freeBlocks[idx].words
      freeBlocks.splice(idx, 1)
    }
    // Reclaim trailing tail against bump pointer.
    while (freeBlocks.length > 0) {
      const last = freeBlocks[freeBlocks.length - 1]
      if (last.offset + last.words === blasDataBump) {
        blasDataBump = last.offset
        freeBlocks.pop()
      } else {
        break
      }
    }
  }

  function allocBlasId(): number {
    if (freeBlasIds.length > 0) return freeBlasIds.pop()!
    if (nextBlasId >= maxBlases) return -1
    return nextBlasId++
  }

  function writeBlasHeader(id: number): void {
    const rec = blasRecords[id]
    const o = id * BLAS_HEADER_WORDS
    blasHeadersU32[o + 0] = rec.dimsX
    blasHeadersU32[o + 1] = rec.dimsY
    blasHeadersU32[o + 2] = rec.dimsZ
    blasHeadersU32[o + 3] = rec.dirOffset
    blasHeadersU32[o + 4] = rec.bricksX
    blasHeadersU32[o + 5] = rec.bricksY
    blasHeadersU32[o + 6] = rec.bricksZ
    blasHeadersU32[o + 7] = rec.flags
    blasHeadersF32[o + 8] = rec.minX
    blasHeadersF32[o + 9] = rec.minY
    blasHeadersF32[o + 10] = rec.minZ
    blasHeadersU32[o + 11] = rec.uniformKind
    blasHeadersF32[o + 12] = rec.maxX
    blasHeadersF32[o + 13] = rec.maxY
    blasHeadersF32[o + 14] = rec.maxZ
    blasHeadersU32[o + 15] = 0
    if (id < blasHeadersDirtyMin) blasHeadersDirtyMin = id
    if (id > blasHeadersDirtyMax) blasHeadersDirtyMax = id
  }

  function ensurePackCapacity(words: number): void {
    if (scratchPackBuf.length >= words) return
    let nextCap = scratchPackBuf.length
    while (nextCap < words) nextCap *= 2
    const grown = new Uint32Array(nextCap)
    grown.set(scratchPackBuf)
    scratchPackBuf = grown
  }

  /**
   * Packs a dense `Uint16Array` (`cells[(y * sz + z) * sx + x]`) into a 2-level 4x4x4 brick BLAS.
   */
  function registerBlasFromVoxels(cells: Uint16Array, size: readonly [number, number, number]): number {
    if (destroyed) return -1
    const sx = Math.max(0, Math.min(MAX_BLAS_DIM, Math.floor(size[0])))
    const sy = Math.max(0, Math.min(MAX_BLAS_DIM, Math.floor(size[1])))
    const sz = Math.max(0, Math.min(MAX_BLAS_DIM, Math.floor(size[2])))
    if (sx <= 0 || sy <= 0 || sz <= 0 || cells.length < sx * sy * sz) return -1

    const bx = (sx + BRICK_DIM - 1) >>> BRICK_SHIFT
    const by = (sy + BRICK_DIM - 1) >>> BRICK_SHIFT
    const bz = (sz + BRICK_DIM - 1) >>> BRICK_SHIFT
    const brickCount = bx * by * bz
    if (scratchBrickDir.length < brickCount) {
      scratchBrickDir = new Uint32Array(brickCount)
    }

    let minX = sx, minY = sy, minZ = sz
    let maxX = -1, maxY = -1, maxZ = -1
    // Temporary brick payload offset (relative to start of payload section after brick directory).
    let payloadWords = 0
    const rowStride = sx
    const sliceStride = sx * sz

    for (let bzy = 0; bzy < by; bzy++) {
      const y0 = bzy << BRICK_SHIFT
      const yLim = Math.min(BRICK_DIM, sy - y0)
      for (let bzz = 0; bzz < bz; bzz++) {
        const z0 = bzz << BRICK_SHIFT
        const zLim = Math.min(BRICK_DIM, sz - z0)
        for (let bzx = 0; bzx < bx; bzx++) {
          const x0 = bzx << BRICK_SHIFT
          const xLim = Math.min(BRICK_DIM, sx - x0)
          const bIdx = bzx + bx * (bzz + bz * bzy)

          let occLo = 0
          let occHi = 0
          let count = 0
          let firstKind = 0
          let uniform = true

          for (let ly = 0; ly < yLim; ly++) {
            const gy = y0 + ly
            const yOff = gy * sliceStride
            for (let lz = 0; lz < zLim; lz++) {
              const gz = z0 + lz
              const yzOff = yOff + gz * rowStride + x0
              for (let lx = 0; lx < xLim; lx++) {
                const k = cells[yzOff + lx]
                if (k === 0) continue
                const gx = x0 + lx
                if (gx < minX) minX = gx
                if (gy < minY) minY = gy
                if (gz < minZ) minZ = gz
                if (gx > maxX) maxX = gx
                if (gy > maxY) maxY = gy
                if (gz > maxZ) maxZ = gz

                const bit = lx + (lz << 2) + (ly << 4)
                if (bit < 32) occLo |= (1 << bit)
                else occHi |= (1 << (bit - 32))

                if (count === 0) firstKind = k
                else if (k !== firstKind) uniform = false
                scratchBrickKinds[count++] = k
              }
            }
          }

          if (count === 0) {
            scratchBrickDir[bIdx] = 0
          } else if (count === BRICK_CELLS && uniform) {
            scratchBrickDir[bIdx] = (BVH_UNIFORM_BIT | (firstKind & 0xffff)) >>> 0
          } else {
            // Store 1-based relative payload offset temporarily (patched with final dirOffset below).
            const relPayload = payloadWords
            const kindWords = (count + 1) >>> 1
            const need = payloadWords + 2 + kindWords
            ensurePackCapacity(need)
            scratchPackBuf[relPayload] = occLo >>> 0
            scratchPackBuf[relPayload + 1] = occHi >>> 0
            for (let wi = 0; wi < kindWords; wi++) {
              const k0 = scratchBrickKinds[wi * 2] & 0xffff
              const k1 = wi * 2 + 1 < count ? (scratchBrickKinds[wi * 2 + 1] & 0xffff) : 0
              scratchPackBuf[relPayload + 2 + wi] = (k0 | (k1 << 16)) >>> 0
            }
            payloadWords = need
            // Mark as relative offset (+1 so 0 stays empty).
            scratchBrickDir[bIdx] = (relPayload + 1) >>> 0
          }
        }
      }
    }

    if (maxX < minX) return -1

    const blasId = allocBlasId()
    if (blasId < 0) return -1

    const totalWords = brickCount + payloadWords
    const dirOffset = allocBlasWords(totalWords)
    if (dirOffset < 0) {
      freeBlasIds.push(blasId)
      return -1
    }

    // Build contiguous upload chunk: [brick directory (with absolute word offsets), brick payloads].
    const upload = new Uint32Array(new ArrayBuffer(totalWords * 4))
    const payloadBase = dirOffset + brickCount
    for (let i = 0; i < brickCount; i++) {
      const e = scratchBrickDir[i]
      if (e === 0 || (e & BVH_UNIFORM_BIT) !== 0) {
        upload[i] = e
      } else {
        upload[i] = (payloadBase + (e - 1)) >>> 0
      }
    }
    if (payloadWords > 0) {
      upload.set(scratchPackBuf.subarray(0, payloadWords), brickCount)
    }
    pendingBlasUploads.push({ offset: dirOffset, data: upload })

    const rec = blasRecords[blasId]
    rec.alive = true
    rec.dimsX = sx; rec.dimsY = sy; rec.dimsZ = sz
    rec.bricksX = bx; rec.bricksY = by; rec.bricksZ = bz
    rec.dirOffset = dirOffset
    rec.totalWords = totalWords
    rec.flags = 0
    rec.uniformKind = 0
    rec.minX = minX; rec.minY = minY; rec.minZ = minZ
    rec.maxX = maxX + 1; rec.maxY = maxY + 1; rec.maxZ = maxZ + 1
    registeredBlasCount++
    writeBlasHeader(blasId)
    return blasId
  }

  /**
   * Decodes a `Born`'s merged exterior face words (`told.ts`/`pieces.ts`) into occupied surface
   * voxels and packs them into a sparse 4x4x4 brick BLAS.
   */
  function registerBlasFromBorn(born: Pick<Born, 'size' | 'faces'>): number {
    const sx = Math.max(0, Math.min(MAX_BLAS_DIM, Math.floor(born.size[0])))
    const sy = Math.max(0, Math.min(MAX_BLAS_DIM, Math.floor(born.size[1])))
    const sz = Math.max(0, Math.min(MAX_BLAS_DIM, Math.floor(born.size[2])))
    const vol = sx * sy * sz
    if (vol <= 0 || born.faces.length < 2) return -1

    if (scratchDenseCells.length < vol) {
      scratchDenseCells = new Uint16Array(vol)
    } else {
      scratchDenseCells.fill(0, 0, vol)
    }

    const faces = born.faces
    const faceCount = faces.length >>> 1
    const sliceStride = sx * sz
    for (let i = 0; i < faceCount; i++) {
      const a = faces[i * 2]
      const b = faces[i * 2 + 1]
      const kind = (b >>> 16) & 0xffff
      if (kind === 0) continue
      const x = a & 1023
      const y = (a >>> 10) & 1023
      const z = (a >>> 20) & 1023
      const len = (b & 255) || 1
      const axis = (b >>> 8) & 3
      if (y >= sy) continue
      const yOff = y * sliceStride
      if (axis === 0) {
        if (x >= sx) continue
        const zEnd = Math.min(sz, z + len)
        for (let gz = z; gz < zEnd; gz++) {
          scratchDenseCells[yOff + gz * sx + x] = kind
        }
      } else {
        if (z >= sz) continue
        const rowOff = yOff + z * sx
        const xEnd = Math.min(sx, x + len)
        for (let gx = x; gx < xEnd; gx++) {
          scratchDenseCells[rowOff + gx] = kind
        }
      }
    }

    return registerBlasFromVoxels(scratchDenseCells.subarray(0, vol), [sx, sy, sz])
  }

  function registerBoxBlas(size: readonly [number, number, number], uniformKind: number): number {
    if (destroyed) return -1
    const sx = Math.max(1, Math.min(MAX_BLAS_DIM, Math.floor(size[0])))
    const sy = Math.max(1, Math.min(MAX_BLAS_DIM, Math.floor(size[1])))
    const sz = Math.max(1, Math.min(MAX_BLAS_DIM, Math.floor(size[2])))
    const blasId = allocBlasId()
    if (blasId < 0) return -1
    const rec = blasRecords[blasId]
    rec.alive = true
    rec.dimsX = sx; rec.dimsY = sy; rec.dimsZ = sz
    rec.bricksX = 0; rec.bricksY = 0; rec.bricksZ = 0
    rec.dirOffset = 0
    rec.totalWords = 0
    rec.flags = BVH_BLAS_FLAG_PROXY_BOX
    rec.uniformKind = (uniformKind & 0xffff) || 1
    rec.minX = 0; rec.minY = 0; rec.minZ = 0
    rec.maxX = sx; rec.maxY = sy; rec.maxZ = sz
    registeredBlasCount++
    writeBlasHeader(blasId)
    return blasId
  }

  function unregisterBlas(blasId: number): void {
    if (destroyed || blasId < 0 || blasId >= nextBlasId) return
    const rec = blasRecords[blasId]
    if (!rec.alive) return
    rec.alive = false
    if (rec.totalWords > 0 && rec.dirOffset > 0) {
      freeBlasWords(rec.dirOffset, rec.totalWords)
    }
    rec.dirOffset = 0
    rec.totalWords = 0
    rec.dimsX = 0; rec.dimsY = 0; rec.dimsZ = 0
    rec.bricksX = 0; rec.bricksY = 0; rec.bricksZ = 0
    rec.flags = 0; rec.uniformKind = 0
    rec.minX = 0; rec.minY = 0; rec.minZ = 0
    rec.maxX = 0; rec.maxY = 0; rec.maxZ = 0
    registeredBlasCount = Math.max(0, registeredBlasCount - 1)
    writeBlasHeader(blasId)
    freeBlasIds.push(blasId)
  }

  function flushPendingBlas(queue: GPUQueue): void {
    if (blasHeadersDirtyMax >= blasHeadersDirtyMin) {
      const byteOff = blasHeadersDirtyMin * BVH_BLAS_HEADER_BYTES
      const byteLen = (blasHeadersDirtyMax - blasHeadersDirtyMin + 1) * BVH_BLAS_HEADER_BYTES
      queue.writeBuffer(blasHeadersBuffer, byteOff, blasHeadersRaw, byteOff, byteLen)
      blasHeadersDirtyMin = maxBlases
      blasHeadersDirtyMax = -1
    }
    if (pendingBlasUploads.length > 0) {
      for (let i = 0; i < pendingBlasUploads.length; i++) {
        const up = pendingBlasUploads[i]
        queue.writeBuffer(blasDataBuffer, up.offset * 4, up.data)
      }
      pendingBlasUploads.length = 0
    }
  }

  function surfaceArea(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): number {
    const dx = Math.max(0, maxX - minX)
    const dy = Math.max(0, maxY - minY)
    const dz = Math.max(0, maxZ - minZ)
    return 2 * (dx * dy + dy * dz + dz * dx)
  }

  /**
   * Builds a stackless DFS pre-order binned-SAH binary BVH over `[0, stagedCount)` with zero allocations.
   * Each node stores `missNext` = end index of its subtree in pre-order traversal.
   */
  function buildTlas(): void {
    tlasNodeCount = 0
    if (stagedCount <= 0) return

    for (let i = 0; i < stagedCount; i++) instOrder[i] = i

    let sp = 0
    stackStart[0] = 0
    stackEnd[0] = stagedCount
    stackParent[0] = -1
    stackIsRight[0] = 0
    sp = 1

    while (sp > 0) {
      sp--
      const start = stackStart[sp]
      const end = stackEnd[sp]
      const parent = stackParent[sp]
      const count = end - start

      const nodeIdx = tlasNodeCount++
      nodeEndOut[nodeIdx] = -1

      // Compute exact world AABB and centroid bounds for this node's instance slice.
      let bMinX = Infinity, bMinY = Infinity, bMinZ = Infinity
      let bMaxX = -Infinity, bMaxY = -Infinity, bMaxZ = -Infinity
      let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity
      let cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity

      for (let i = start; i < end; i++) {
        const idx = instOrder[i]
        const nx = instMinX[idx], ny = instMinY[idx], nz = instMinZ[idx]
        const xx = instMaxX[idx], xy = instMaxY[idx], xz = instMaxZ[idx]
        if (nx < bMinX) bMinX = nx
        if (ny < bMinY) bMinY = ny
        if (nz < bMinZ) bMinZ = nz
        if (xx > bMaxX) bMaxX = xx
        if (xy > bMaxY) bMaxY = xy
        if (xz > bMaxZ) bMaxZ = xz
        const cx = instCenX[idx], cy = instCenY[idx], cz = instCenZ[idx]
        if (cx < cMinX) cMinX = cx
        if (cy < cMinY) cMinY = cy
        if (cz < cMinZ) cMinZ = cz
        if (cx > cMaxX) cMaxX = cx
        if (cy > cMaxY) cMaxY = cy
        if (cz > cMaxZ) cMaxZ = cz
      }

      const nOff = nodeIdx * TLAS_NODE_WORDS
      tlasF32[nOff + 0] = bMinX
      tlasF32[nOff + 1] = bMinY
      tlasF32[nOff + 2] = bMinZ
      tlasU32[nOff + 3] = 0 // missNext patched after pre-order finishes
      tlasF32[nOff + 4] = bMaxX
      tlasF32[nOff + 5] = bMaxY
      tlasF32[nOff + 6] = bMaxZ

      // Store parent index temporarily in nodeEndOut for bottom-up subtree-end patching.
      nodeEndOut[nodeIdx] = parent

      if (count <= LEAF_MAX_INSTANCES || tlasNodeCount + 2 > maxTlasNodes) {
        tlasU32[nOff + 7] = (((Math.min(count, 255) & 255) << 24) | (start & 0x00ffffff)) >>> 0
        continue
      }

      // Evaluate 8-bin SAH across all 3 axes.
      let bestCost = Infinity
      let bestAxis = -1
      let bestSplit = -1
      let bestOrigin = 0
      let bestScale = 0

      for (let axis = 0; axis < 3; axis++) {
        const cMin = axis === 0 ? cMinX : axis === 1 ? cMinY : cMinZ
        const cMax = axis === 0 ? cMaxX : axis === 1 ? cMaxY : cMaxZ
        const extent = cMax - cMin
        if (extent <= 1e-4) continue

        for (let b = 0; b < SAH_BINS; b++) {
          binCount[b] = 0
          binMinX[b] = Infinity; binMinY[b] = Infinity; binMinZ[b] = Infinity
          binMaxX[b] = -Infinity; binMaxY[b] = -Infinity; binMaxZ[b] = -Infinity
        }
        const scale = SAH_BINS / extent
        for (let i = start; i < end; i++) {
          const idx = instOrder[i]
          const c = axis === 0 ? instCenX[idx] : axis === 1 ? instCenY[idx] : instCenZ[idx]
          let b = Math.floor((c - cMin) * scale)
          if (b < 0) b = 0
          else if (b >= SAH_BINS) b = SAH_BINS - 1
          binCount[b]++
          if (instMinX[idx] < binMinX[b]) binMinX[b] = instMinX[idx]
          if (instMinY[idx] < binMinY[b]) binMinY[b] = instMinY[idx]
          if (instMinZ[idx] < binMinZ[b]) binMinZ[b] = instMinZ[idx]
          if (instMaxX[idx] > binMaxX[b]) binMaxX[b] = instMaxX[idx]
          if (instMaxY[idx] > binMaxY[b]) binMaxY[b] = instMaxY[idx]
          if (instMaxZ[idx] > binMaxZ[b]) binMaxZ[b] = instMaxZ[idx]
        }

        // Suffix sweep from right to left.
        let rMinX = Infinity, rMinY = Infinity, rMinZ = Infinity
        let rMaxX = -Infinity, rMaxY = -Infinity, rMaxZ = -Infinity
        let rCnt = 0
        for (let b = SAH_BINS - 1; b > 0; b--) {
          if (binCount[b] > 0) {
            if (binMinX[b] < rMinX) rMinX = binMinX[b]
            if (binMinY[b] < rMinY) rMinY = binMinY[b]
            if (binMinZ[b] < rMinZ) rMinZ = binMinZ[b]
            if (binMaxX[b] > rMaxX) rMaxX = binMaxX[b]
            if (binMaxY[b] > rMaxY) rMaxY = binMaxY[b]
            if (binMaxZ[b] > rMaxZ) rMaxZ = binMaxZ[b]
            rCnt += binCount[b]
          }
          rightCount[b] = rCnt
          rightArea[b] = rCnt > 0 ? surfaceArea(rMinX, rMinY, rMinZ, rMaxX, rMaxY, rMaxZ) : 0
        }

        // Prefix sweep from left to right.
        let lMinX = Infinity, lMinY = Infinity, lMinZ = Infinity
        let lMaxX = -Infinity, lMaxY = -Infinity, lMaxZ = -Infinity
        let lCnt = 0
        for (let b = 0; b < SAH_BINS - 1; b++) {
          if (binCount[b] > 0) {
            if (binMinX[b] < lMinX) lMinX = binMinX[b]
            if (binMinY[b] < lMinY) lMinY = binMinY[b]
            if (binMinZ[b] < lMinZ) lMinZ = binMinZ[b]
            if (binMaxX[b] > lMaxX) lMaxX = binMaxX[b]
            if (binMaxY[b] > lMaxY) lMaxY = binMaxY[b]
            if (binMaxZ[b] > lMaxZ) lMaxZ = binMaxZ[b]
            lCnt += binCount[b]
          }
          const rc = rightCount[b + 1]
          if (lCnt > 0 && rc > 0) {
            const cost = lCnt * surfaceArea(lMinX, lMinY, lMinZ, lMaxX, lMaxY, lMaxZ) + rc * rightArea[b + 1]
            if (cost < bestCost) {
              bestCost = cost
              bestAxis = axis
              bestSplit = b + 1
              bestOrigin = cMin
              bestScale = scale
            }
          }
        }
      }

      let mid = start
      if (bestAxis >= 0) {
        let i = start
        let j = end - 1
        while (i <= j) {
          const idx = instOrder[i]
          const c = bestAxis === 0 ? instCenX[idx] : bestAxis === 1 ? instCenY[idx] : instCenZ[idx]
          let b = Math.floor((c - bestOrigin) * bestScale)
          if (b < 0) b = 0
          else if (b >= SAH_BINS) b = SAH_BINS - 1
          if (b < bestSplit) {
            i++
          } else {
            const tmp = instOrder[i]
            instOrder[i] = instOrder[j]
            instOrder[j] = tmp
            j--
          }
        }
        mid = i
      }

      // Fallback median split when centroids coincide.
      if (mid <= start || mid >= end) {
        mid = (start + end) >>> 1
      }

      // Internal node (`leafWord = 0`); push right first so left is popped immediately at `nodeIdx + 1`.
      tlasU32[nOff + 7] = 0
      stackStart[sp] = mid
      stackEnd[sp] = end
      stackParent[sp] = nodeIdx
      stackIsRight[sp] = 1
      sp++
      stackStart[sp] = start
      stackEnd[sp] = mid
      stackParent[sp] = nodeIdx
      stackIsRight[sp] = 0
      sp++
    }

    // Bottom-up pass computes exact DFS pre-order subtree end (`missNext`) for every node in O(N).
    for (let i = 0; i < tlasNodeCount; i++) {
      tlasU32[i * TLAS_NODE_WORDS + 3] = i + 1
    }
    for (let i = tlasNodeCount - 1; i > 0; i--) {
      const parent = nodeEndOut[i]
      if (parent >= 0) {
        const subEnd = tlasU32[i * TLAS_NODE_WORDS + 3]
        const pOff = parent * TLAS_NODE_WORDS + 3
        if (subEnd > tlasU32[pOff]) tlasU32[pOff] = subEnd
      }
    }

    // Pack instances in contiguous leaf order so every leaf reads `[firstInst .. firstInst + count)`.
    for (let i = 0; i < stagedCount; i++) {
      const srcBase = instOrder[i] * INSTANCE_WORDS
      const dstBase = i * INSTANCE_WORDS
      for (let w = 0; w < INSTANCE_WORDS; w++) {
        orderedU32[dstBase + w] = stagedU32[srcBase + w]
      }
    }
  }

  function setInstance(
    bodyId: number,
    blasId: number,
    posX: number, posY: number, posZ: number,
    qx: number, qy: number, qz: number, qw: number,
    comX: number, comY: number, comZ: number,
    cellScale = 1.0,
    flags = BVH_FLAG_RUBBLE | BVH_FLAG_CAST_SHADOW,
    materialOverride = 0,
  ): number {
    if (destroyed || stagedCount >= maxInstances) return -1
    if (blasId < 0 || blasId >= nextBlasId) return -1
    const rec = blasRecords[blasId]
    if (!rec.alive || !(cellScale > 0)) return -1

    // Normalize quaternion defensively so inverse conjugate is exact.
    const qLen = Math.hypot(qx, qy, qz, qw)
    const invQ = qLen > 1e-6 ? 1 / qLen : 1
    const nqx = qLen > 1e-6 ? qx * invQ : 0
    const nqy = qLen > 1e-6 ? qy * invQ : 0
    const nqz = qLen > 1e-6 ? qz * invQ : 0
    const nqw = qLen > 1e-6 ? qw * invQ : 1

    // Look up previous-frame rigid transform (stored in f64 world space) for exact motion velocity.
    let prevPosX = posX
    let prevPosY = posY
    let prevPosZ = posZ
    let prevQx = nqx
    let prevQy = nqy
    let prevQz = nqz
    let prevQw = nqw
    let hasPrev = 0

    const histSlot = bodyToHistSlot.get(bodyId)
    if (histSlot !== undefined && histFrameU32[histSlot] === frameIndex - 1) {
      const hp = histSlot * 3
      const px = histPosF64[hp]
      const py = histPosF64[hp + 1]
      const pz = histPosF64[hp + 2]
      const dx = posX - px
      const dy = posY - py
      const dz = posZ - pz
      if (dx * dx + dy * dy + dz * dz <= teleportSq) {
        prevPosX = px
        prevPosY = py
        prevPosZ = pz
        const hr = histSlot * 4
        prevQx = histRotF32[hr]
        prevQy = histRotF32[hr + 1]
        prevQz = histRotF32[hr + 2]
        prevQw = histRotF32[hr + 3]
        hasPrev = 1
      }
    }

    // Subtract current anchor in f64 BEFORE converting to f32 (Rendering Rule 3: SF precision).
    const relX = posX - anchorX
    const relY = posY - anchorY
    const relZ = posZ - anchorZ
    const prevRelX = prevPosX - anchorX
    const prevRelY = prevPosY - anchorY
    const prevRelZ = prevPosZ - anchorZ

    // Compute exact world-space AABB from rotated OBB tight bounds `(localMin..localMax - com) * cellScale`.
    const halfX = (rec.maxX - rec.minX) * 0.5 * cellScale
    const halfY = (rec.maxY - rec.minY) * 0.5 * cellScale
    const halfZ = (rec.maxZ - rec.minZ) * 0.5 * cellScale
    const midLX = ((rec.minX + rec.maxX) * 0.5 - comX) * cellScale
    const midLY = ((rec.minY + rec.maxY) * 0.5 - comY) * cellScale
    const midLZ = ((rec.minZ + rec.maxZ) * 0.5 - comZ) * cellScale

    // Rotation matrix columns matching pieces.ts & bvhRotate().
    const m00 = 1 - 2 * (nqy * nqy + nqz * nqz)
    const m10 = 2 * (nqx * nqy + nqz * nqw)
    const m20 = 2 * (nqx * nqz - nqy * nqw)
    const m01 = 2 * (nqx * nqy - nqz * nqw)
    const m11 = 1 - 2 * (nqx * nqx + nqz * nqz)
    const m21 = 2 * (nqy * nqz + nqx * nqw)
    const m02 = 2 * (nqx * nqz + nqy * nqw)
    const m12 = 2 * (nqy * nqz - nqx * nqw)
    const m22 = 1 - 2 * (nqx * nqx + nqy * nqy)

    const cx = relX + m00 * midLX + m01 * midLY + m02 * midLZ
    const cy = relY + m10 * midLX + m11 * midLY + m12 * midLZ
    const cz = relZ + m20 * midLX + m21 * midLY + m22 * midLZ

    const ex = Math.abs(m00) * halfX + Math.abs(m01) * halfY + Math.abs(m02) * halfZ + 1e-3
    const ey = Math.abs(m10) * halfX + Math.abs(m11) * halfY + Math.abs(m12) * halfZ + 1e-3
    const ez = Math.abs(m20) * halfX + Math.abs(m21) * halfY + Math.abs(m22) * halfZ + 1e-3

    const slot = stagedCount++
    instMinX[slot] = cx - ex
    instMinY[slot] = cy - ey
    instMinZ[slot] = cz - ez
    instMaxX[slot] = cx + ex
    instMaxY[slot] = cy + ey
    instMaxZ[slot] = cz + ez
    instCenX[slot] = cx
    instCenY[slot] = cy
    instCenZ[slot] = cz

    const o = slot * INSTANCE_WORDS
    stagedF32[o + 0] = relX
    stagedF32[o + 1] = relY
    stagedF32[o + 2] = relZ
    stagedF32[o + 3] = cellScale
    stagedF32[o + 4] = nqx
    stagedF32[o + 5] = nqy
    stagedF32[o + 6] = nqz
    stagedF32[o + 7] = nqw
    stagedF32[o + 8] = prevRelX
    stagedF32[o + 9] = prevRelY
    stagedF32[o + 10] = prevRelZ
    stagedF32[o + 11] = hasPrev
    stagedF32[o + 12] = prevQx
    stagedF32[o + 13] = prevQy
    stagedF32[o + 14] = prevQz
    stagedF32[o + 15] = prevQw
    stagedF32[o + 16] = comX
    stagedF32[o + 17] = comY
    stagedF32[o + 18] = comZ
    stagedF32[o + 19] = 1 / cellScale
    stagedU32[o + 20] = bodyId >>> 0
    stagedU32[o + 21] = blasId >>> 0
    stagedU32[o + 22] = flags >>> 0
    stagedU32[o + 23] = materialOverride & 0xffff

    curBodyIds[slot] = bodyId
    const wp = slot * 3
    curWorldPosF64[wp] = posX
    curWorldPosF64[wp + 1] = posY
    curWorldPosF64[wp + 2] = posZ
    const wr = slot * 4
    curWorldRotF32[wr] = nqx
    curWorldRotF32[wr + 1] = nqy
    curWorldRotF32[wr + 2] = nqz
    curWorldRotF32[wr + 3] = nqw

    return slot
  }

  function commitHistory(): void {
    // Store all active bodies for next frame's velocity calculation.
    for (let i = 0; i < stagedCount; i++) {
      const bodyId = curBodyIds[i]
      let slot = bodyToHistSlot.get(bodyId)
      if (slot === undefined) {
        if (freeHistSlots.length > 0) {
          slot = freeHistSlots.pop()!
        } else if (nextHistSlot < histCap) {
          slot = nextHistSlot++
        } else {
          continue
        }
        bodyToHistSlot.set(bodyId, slot)
        histBodyIdI32[slot] = bodyId
      }
      const sp3 = i * 3
      const dp3 = slot * 3
      histPosF64[dp3] = curWorldPosF64[sp3]
      histPosF64[dp3 + 1] = curWorldPosF64[sp3 + 1]
      histPosF64[dp3 + 2] = curWorldPosF64[sp3 + 2]
      const sr4 = i * 4
      const dr4 = slot * 4
      histRotF32[dr4] = curWorldRotF32[sr4]
      histRotF32[dr4 + 1] = curWorldRotF32[sr4 + 1]
      histRotF32[dr4 + 2] = curWorldRotF32[sr4 + 2]
      histRotF32[dr4 + 3] = curWorldRotF32[sr4 + 3]
      histFrameU32[slot] = frameIndex
    }

    // Periodically sweep stale history slots (every 32 frames) so destroyed debris IDs never exhaust histCap.
    if ((frameIndex & 31) === 0 && bodyToHistSlot.size > stagedCount) {
      for (let s = 0; s < nextHistSlot; s++) {
        const bid = histBodyIdI32[s]
        if (bid >= 0 && histFrameU32[s] + 4 < frameIndex) {
          bodyToHistSlot.delete(bid)
          histBodyIdI32[s] = -1
          freeHistSlots.push(s)
        }
      }
    }
  }

  return {
    maxInstances,
    maxBlases,
    blasDataWordsCapacity,
    paramsBuffer,
    tlasNodesBuffer,
    instancesBuffer,
    blasHeadersBuffer,
    blasDataBuffer,
    bindGroupLayout,
    bindGroup,

    registerBlasFromVoxels,
    registerBlasFromBorn,
    registerBoxBlas,
    unregisterBlas,

    beginFrame(ax = 0, ay = 0, az = 0) {
      anchorX = ax
      anchorY = ay
      anchorZ = az
      stagedCount = 0
      frameIndex++
    },

    setInstance,

    setInstanceFromPlaced(placed, blasId, com, cellScale = 1.0, flags = BVH_FLAG_RUBBLE | BVH_FLAG_CAST_SHADOW, materialOverride = 0) {
      return setInstance(
        placed.id,
        blasId,
        placed.pos[0], placed.pos[1], placed.pos[2],
        placed.rot[0], placed.rot[1], placed.rot[2], placed.rot[3],
        com[0], com[1], com[2],
        cellScale,
        flags,
        materialOverride,
      )
    },

    buildAndUpload(queue: GPUQueue = device.queue) {
      if (destroyed) return
      flushPendingBlas(queue)
      buildTlas()

      paramsU32[0] = tlasNodeCount
      paramsU32[1] = stagedCount
      paramsU32[2] = nextBlasId
      paramsU32[3] = maxStepsPerBlas
      paramsF32[4] = anchorX
      paramsF32[5] = anchorY
      paramsF32[6] = anchorZ
      paramsF32[7] = tlasNodeCount > 0 ? 1 : 0

      queue.writeBuffer(paramsBuffer, 0, paramsRaw)
      if (tlasNodeCount > 0) {
        queue.writeBuffer(tlasNodesBuffer, 0, tlasRaw, 0, tlasNodeCount * BVH_TLAS_NODE_BYTES)
        queue.writeBuffer(instancesBuffer, 0, orderedRaw, 0, stagedCount * BVH_INSTANCE_BYTES)
      }
      commitHistory()
    },

    resetHistory() {
      bodyToHistSlot.clear()
      freeHistSlots.length = 0
      histBodyIdI32.fill(-1)
      histFrameU32.fill(0)
      nextHistSlot = 0
    },

    clearAll() {
      if (destroyed) return
      for (let i = 0; i < nextBlasId; i++) {
        blasRecords[i].alive = false
        blasRecords[i].dirOffset = 0
        blasRecords[i].totalWords = 0
      }
      freeBlasIds.length = 0
      freeBlocks.length = 0
      pendingBlasUploads.length = 0
      nextBlasId = 0
      registeredBlasCount = 0
      blasDataBump = 1
      blasDataUsedWords = 1
      blasHeadersDirtyMin = maxBlases
      blasHeadersDirtyMax = -1
      stagedCount = 0
      tlasNodeCount = 0
      bodyToHistSlot.clear()
      freeHistSlots.length = 0
      histBodyIdI32.fill(-1)
      nextHistSlot = 0
    },

    stats() {
      return {
        activeInstances: stagedCount,
        tlasNodes: tlasNodeCount,
        registeredBlases: registeredBlasCount,
        blasDataWordsUsed: blasDataUsedWords,
        blasDataWordsCapacity,
        frameIndex,
        maxInstances,
        maxBlases,
      }
    },

    destroy() {
      if (destroyed) return
      destroyed = true
      paramsBuffer.destroy()
      tlasNodesBuffer.destroy()
      instancesBuffer.destroy()
      blasHeadersBuffer.destroy()
      blasDataBuffer.destroy()
    },
  }
}
