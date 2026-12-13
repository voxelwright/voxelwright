// GPU Compute Pass for Brickmap Smooth/Bent Normals, Incremental Crevice AO,
// and One-Shot On-Stream Procedural Block Weathering (#1560).
//
// Zero per-frame compute cost at steady state:
//   - On sector stream-in: `cs_scan_sectors` skips empty & solid-interior 4x4x4 bricks in O(1),
//     then `cs_bake_bricks` (indirect dispatch) computes 3x3x3 smooth/bent occupancy normals,
//     directional crevice AO, and deterministic weathering (rain streaks under sills/cornices,
//     sidewalk/ground base damp/moss, directional SW sun-fade) ONCE per surface brick.
//   - On blast/carve edit: only the dirty 4x4x4 bricks overlapping the edit AABB (expanded by
//     1 voxel for 3x3x3 neighbor continuity across brick & sector seams) are rebaked directly,
//     updating crevice AO and bent normals immediately while keeping freshly fractured masonry
//     free of pre-existing exterior rain streaks and moss.
//   - Stores everything in ONE single `GPUBuffer` (`brickSurf: array<u32>`) using a power-of-2
//     toroidal directory + collision-free 32-bit quotient owner keys + sparse 4x4x4 voxel pool
//     (~10.1 MiB desktop / ~3.0 MiB phone).
import { shader } from '../probe/gpu.ts'
import type { World } from './world.ts'
import {
  ARCH_DETAIL_WRAP,
  BRICK_SURF_CODEC_WGSL,
  BRICK_SURF_HEADER_WORDS,
  BRICK_SURF_PRESETS,
  BRICK_SURF_VOXELS,
  BRICK_WORK_DIRTY_EDIT,
  BRICK_WORK_STREAM,
  packBrickSurfConfig,
  type BrickSurfPresetName,
} from './brick-surface-wgsl.ts'

export {
  ARCH_DETAIL_WRAP,
  BRICK_SURF_HEADER_WORDS,
  BRICK_SURF_PRESETS,
  BRICK_SURF_TUNE,
  BRICK_SURFACE_SHADE_WGSL,
  brickSurfaceBindings,
  packBrickOctNormal,
  packBrickVoxel,
  unpackBrickOctNormal,
  unpackBrickVoxel,
  type BrickSurfPresetName,
} from './brick-surface-wgsl.ts'

/** Maximum surface bricks queued in one GPU indirect scan or direct dirty-brick dispatch. */
export const BRICK_WORK_LIST_CAP = 8192
/** Maximum L0 sectors scanned in one stream-in compute pass. */
const MAX_SCAN_SECTORS = 8
/** Uniform buffer byte sizes (16-byte aligned). */
const SCAN_UNIFORM_BYTES = 16 * 4 + MAX_SCAN_SECTORS * 16 // 64 + 128 = 192 bytes
const BAKE_UNIFORM_BYTES = 16 * 4 // 64 bytes

export interface BrickSurfaceOptions {
  /** Quality preset ('high' ~10.1 MiB desktop, 'low' ~3.0 MiB phone). Default 'high'. */
  readonly preset?: BrickSurfPresetName
  /** Initial enabled state. Default true unless `?bricksurf=0`. */
  readonly enabled?: boolean
}

export interface BrickSurfaceStats {
  readonly preset: BrickSurfPresetName
  readonly enabled: boolean
  readonly vramBytes: number
  readonly poolCap: number
  readonly pendingStreamSectors: number
  readonly pendingDirtyBricks: number
  readonly streamDispatches: number
  readonly dirtyDispatches: number
  readonly sectorsScanned: number
  readonly dirtyBricksDispatched: number
  readonly skippedIdleFrames: number
}

export interface BrickSurfacePass {
  /** Storage buffer bound at `@group(3) @binding(14)` in `march-shade.ts`. */
  readonly buffer: GPUBuffer
  /** Current quality preset. */
  readonly preset: BrickSurfPresetName
  /** Whether the brick surface cache is currently active. */
  readonly enabled: boolean
  /** Toggles lookup enable header word (`brickSurf[0]`) live without reallocating buffers. */
  setEnabled(on: boolean): void
  /** Notifies the cache that an L0 sector streamed in (`editBox == null`) or was mutated by an edit/blast. */
  notifySectorReady(
    sx: number,
    sy: number,
    sz: number,
    editBox: readonly [number, number, number, number, number, number] | null,
  ): void
  /** Enqueues all currently READY L0 sectors inside the toroidal window around `eyeCell` (idempotent). */
  seedReadySectors(world: World, eyeCell: readonly [number, number, number]): void
  /** Clears queues and resets baked sector tracking (e.g., on world reset / portal swap). */
  reset(): void
  /**
   * Encodes pending dirty-brick and/or on-stream sector compute passes into `encoder`.
   * Returns `true` if any GPU compute pass was encoded; returns `false` (0 GPU passes) when idle.
   */
  update(encoder: GPUCommandEncoder, world: World, eyeCell: readonly [number, number, number]): boolean
  /** Runtime diagnostics and VRAM footprint. */
  stats(): BrickSurfaceStats
  /** Destroys all owned GPU buffers. */
  destroy(): void
}

const BRICK_TREE_L0_WGSL = /* wgsl */ `
const UNIFORM_BIT: u32 = 0x80000000u;

fn hasBit64(lo: u32, hi: u32, i: u32) -> bool {
  return ((select(lo, hi, i >= 32u) >> (i & 31u)) & 1u) != 0u;
}
fn beforeBit64(lo: u32, hi: u32, i: u32) -> u32 {
  if (i >= 32u) { return countOneBits(lo) + countOneBits(hi & ((1u << (i - 32u)) - 1u)); }
  return countOneBits(lo & ((1u << i) - 1u));
}

fn l0SectorEntry(c: vec3i, boxSize: vec3u, wrap: vec3u, grid: vec3u, slots: u32) -> u32 {
  if (any(c < vec3i(0)) || any(c >= vec3i(boxSize))) { return 0u; }
  let w = (vec3u(c >> vec3u(6u)) + wrap) & (grid - vec3u(1u));
  let sup = w >> vec3u(2u);
  let at = slots + 2u * (sup.x + (grid.x >> 2u) * (sup.z + (grid.z >> 2u) * sup.y));
  if (!hasBit64(top[at], top[at + 1u], (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) { return 0u; }
  return top[w.x + grid.x * (w.z + grid.z * w.y)];
}

// Returns the exact 16-bit voxel kind at L0 box-local cell coordinate \`c\`, or 0 for air/out-of-box.
fn l0KindExact(c: vec3i, boxSize: vec3u, wrap: vec3u, grid: vec3u, slots: u32) -> u32 {
  let entry = l0SectorEntry(c, boxSize, wrap, grid, slots);
  if (entry == 0u) { return 0u; }
  if ((entry & UNIFORM_BIT) != 0u) { return entry & 0xffffu; }
  let rootLo = pool[entry];
  let rootHi = pool[entry + 1u];
  let cm = vec3u(c >> vec3u(4u)) & vec3u(3u);
  let rbit = cm.x + 4u * cm.z + 16u * cm.y;
  if (!hasBit64(rootLo, rootHi, rbit)) { return 0u; }
  let mid = entry + (pool[entry + 2u] & 0xfffffu) + 4u * beforeBit64(rootLo, rootHi, rbit);
  let mInfo = pool[mid + 3u];
  if ((mInfo & UNIFORM_BIT) != 0u) { return mInfo & 0xffffu; }
  let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
  let midLo = pool[mid];
  let midHi = pool[mid + 1u];
  let mbit = cl.x + 4u * cl.z + 16u * cl.y;
  if (!hasBit64(midLo, midHi, mbit)) { return 0u; }
  let leaf = entry + (pool[mid + 2u] & 0xfffffu) + 4u * beforeBit64(midLo, midHi, mbit);
  let lInfo = pool[leaf + 3u];
  if ((lInfo & UNIFORM_BIT) != 0u) { return lInfo & 0xffffu; }
  let leafLo = pool[leaf];
  let leafHi = pool[leaf + 1u];
  let cc = vec3u(c) & vec3u(3u);
  let cell = cc.x + 4u * cc.z + 16u * cc.y;
  if (!hasBit64(leafLo, leafHi, cell)) { return 0u; }
  let nth = beforeBit64(leafLo, leafHi, cell);
  return (pool[entry + pool[leaf + 2u] + (nth >> 1u)] >> (16u * (nth & 1u))) & 0xffffu;
}

// Fast leaf summary for sector scanning:
//   0u = empty leaf
//   1u = mixed/non-uniform leaf (definitely contains surface transitions)
//   2u + kind = uniform solid leaf of \`kind\`
fn l0LeafSummary(cBrickCorner: vec3i, boxSize: vec3u, wrap: vec3u, grid: vec3u, slots: u32) -> u32 {
  let entry = l0SectorEntry(cBrickCorner, boxSize, wrap, grid, slots);
  if (entry == 0u) { return 0u; }
  if ((entry & UNIFORM_BIT) != 0u) {
    let k = entry & 0xffffu;
    return select(0u, 2u + k, k != 0u);
  }
  let rootLo = pool[entry];
  let rootHi = pool[entry + 1u];
  let cm = vec3u(cBrickCorner >> vec3u(4u)) & vec3u(3u);
  let rbit = cm.x + 4u * cm.z + 16u * cm.y;
  if (!hasBit64(rootLo, rootHi, rbit)) { return 0u; }
  let mid = entry + (pool[entry + 2u] & 0xfffffu) + 4u * beforeBit64(rootLo, rootHi, rbit);
  let mInfo = pool[mid + 3u];
  if ((mInfo & UNIFORM_BIT) != 0u) {
    let k = mInfo & 0xffffu;
    return select(0u, 2u + k, k != 0u);
  }
  let cl = vec3u(cBrickCorner >> vec3u(2u)) & vec3u(3u);
  let midLo = pool[mid];
  let midHi = pool[mid + 1u];
  let mbit = cl.x + 4u * cl.z + 16u * cl.y;
  if (!hasBit64(midLo, midHi, mbit)) { return 0u; }
  let leaf = entry + (pool[mid + 2u] & 0xfffffu) + 4u * beforeBit64(midLo, midHi, mbit);
  let lInfo = pool[leaf + 3u];
  if ((lInfo & UNIFORM_BIT) != 0u) {
    let k = lInfo & 0xffffu;
    return select(0u, 2u + k, k != 0u);
  }
  if ((pool[leaf] | pool[leaf + 1u]) == 0u) { return 0u; }
  return 1u;
}
`

const BRICK_SCAN_WGSL = /* wgsl */ `
struct ScanParams {
  cells: vec4i,       // xyz = level0 origin cells, w = sectorCount
  boxSize: vec4u,     // xyz = level0 boxSize, w = slots
  wrapGrid: vec4u,    // xyz = level0 wrap, w = workCap
  gridInfo: vec4u,    // xyz = level0 grid, w = flags
  sectors: array<vec4i, ${MAX_SCAN_SECTORS}>, // xyz = sector (sx, sy, sz), w = pad
}

@group(0) @binding(0) var<uniform> sp: ScanParams;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;
@group(0) @binding(3) var<storage, read_write> workList: array<vec4i>;
@group(0) @binding(4) var<storage, read_write> indirectArgs: array<atomic<u32>, 4>;

${BRICK_SURF_CODEC_WGSL}
${BRICK_TREE_L0_WGSL}

@compute @workgroup_size(4, 4, 4)
fn cs_scan_sectors(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  // wid.z encodes sector index * 4 + midY, wid.x = midX (0..3), wid.y = midZ (0..3).
  let sectorIdx = wid.z >> 2u;
  if (sectorIdx >= u32(sp.cells.w)) { return; }
  let midY = wid.z & 3u;
  let localBrick = vec3i(
    i32((wid.x << 2u) | lid.x),
    i32((midY << 2u) | lid.y),
    i32((wid.y << 2u) | lid.z),
  );
  let sec = sp.sectors[sectorIdx].xyz;
  let worldBrick = sec * 16 + localBrick;
  let cLocal = worldBrick * 4 - sp.cells.xyz;
  let summary = l0LeafSummary(cLocal, sp.boxSize.xyz, sp.wrapGrid.xyz, sp.gridInfo.xyz, sp.boxSize.w);
  if (summary == 0u) { return; }

  var keep = summary == 1u;
  if (!keep) {
    // Uniform leaf: only keep if it is an architectural material (excluding sidewalk paving) AND has a non-uniform-solid neighbor brick.
    let k = summary - 2u;
    if (isArchKind(k)) {
      let nPx = l0LeafSummary(cLocal + vec3i(4, 0, 0), sp.boxSize.xyz, sp.wrapGrid.xyz, sp.gridInfo.xyz, sp.boxSize.w);
      let nNx = l0LeafSummary(cLocal + vec3i(-4, 0, 0), sp.boxSize.xyz, sp.wrapGrid.xyz, sp.gridInfo.xyz, sp.boxSize.w);
      let nPy = l0LeafSummary(cLocal + vec3i(0, 4, 0), sp.boxSize.xyz, sp.wrapGrid.xyz, sp.gridInfo.xyz, sp.boxSize.w);
      let nNy = l0LeafSummary(cLocal + vec3i(0, -4, 0), sp.boxSize.xyz, sp.wrapGrid.xyz, sp.gridInfo.xyz, sp.boxSize.w);
      let nPz = l0LeafSummary(cLocal + vec3i(0, 0, 4), sp.boxSize.xyz, sp.wrapGrid.xyz, sp.gridInfo.xyz, sp.boxSize.w);
      let nNz = l0LeafSummary(cLocal + vec3i(0, 0, -4), sp.boxSize.xyz, sp.wrapGrid.xyz, sp.gridInfo.xyz, sp.boxSize.w);
      // Exposed if any neighboring brick is empty, mixed, glass (11), or water (5).
      let solidPx = nPx >= 2u && ((nPx - 2u) & 15u) != 11u && ((nPx - 2u) & 15u) != 5u;
      let solidNx = nNx >= 2u && ((nNx - 2u) & 15u) != 11u && ((nNx - 2u) & 15u) != 5u;
      let solidPy = nPy >= 2u && ((nPy - 2u) & 15u) != 11u && ((nPy - 2u) & 15u) != 5u;
      let solidNy = nNy >= 2u && ((nNy - 2u) & 15u) != 11u && ((nNy - 2u) & 15u) != 5u;
      let solidPz = nPz >= 2u && ((nPz - 2u) & 15u) != 11u && ((nPz - 2u) & 15u) != 5u;
      let solidNz = nNz >= 2u && ((nNz - 2u) & 15u) != 11u && ((nNz - 2u) & 15u) != 5u;
      keep = !(solidPx && solidNx && solidPy && solidNy && solidPz && solidNz);
    }
  }
  if (!keep) { return; }

  let idx = atomicAdd(&indirectArgs[0], 1u);
  if (idx < sp.wrapGrid.w) {
    workList[idx] = vec4i(worldBrick, i32(sp.gridInfo.w));
  } else {
    // Clamp dispatch count to capacity so indirect dispatch never overruns workList.
    atomicMin(&indirectArgs[0], sp.wrapGrid.w);
  }
}
`

const BRICK_BAKE_WGSL = /* wgsl */ `
struct BakeParams {
  cells: vec4i,    // xyz = level0 origin cells, w = workCap
  boxSize: vec4u,  // xyz = level0 boxSize, w = slots
  wrapGrid: vec4u, // xyz = level0 wrap, w = directCount (0 => indirect)
  gridInfo: vec4u, // xyz = level0 grid, w = pad
}

@group(0) @binding(0) var<uniform> bp: BakeParams;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;
@group(0) @binding(3) var<storage, read> workList: array<vec4i>;
@group(0) @binding(4) var<storage, read_write> brickSurf: array<u32>;
@group(0) @binding(5) var<storage, read_write> brickAlloc: array<atomic<u32>, 4>;

${BRICK_SURF_CODEC_WGSL}
${BRICK_TREE_L0_WGSL}

// 6x6x6 shared-memory neighborhood tile around the 4x4x4 brick (offset +1 on each axis).
var<workgroup> tileKind: array<u32, 216>;
var<workgroup> wgSurfaceFlag: atomic<u32>;
var<workgroup> wgPoolSlot: u32;

fn tileAt(x: u32, y: u32, z: u32) -> u32 {
  return tileKind[x + 6u * (z + 6u * y)];
}

// Solid occlusion weight for 3x3x3 occupancy normals & crevice AO:
// Opaque solids = 1.0, glass panes = 0.20 (preserves window sill/jamb readability), air/water = 0.0.
fn occWeight(kind: u32) -> f32 {
  if (kind == 0u) { return 0.0; }
  let s = kind & 15u;
  if (s == 5u) { return 0.0; }
  if (s == 11u) { return 0.20; }
  return 1.0;
}

fn isOpenAirOrGlass(kind: u32) -> bool {
  if (kind == 0u) { return true; }
  let s = kind & 15u;
  return s == 5u || s == 11u;
}

fn isGroundOrSidewalk(kind: u32) -> bool {
  if (kind == 0u) { return false; }
  let s = kind & 15u;
  return s == 1u || s == 3u || s == 4u || s == 6u || s == 7u;
}

// Wrapped integer hash (f32-safe at SF coordinates ~516k, 664k).
fn bakeHash2(c: vec2i, seed: u32) -> f32 {
  var h = (bitcast<u32>(c.x & ${ARCH_DETAIL_WRAP}) * 0x8da6b343u)
        ^ (bitcast<u32>(c.y & ${ARCH_DETAIL_WRAP}) * 0xd8163841u)
        ^ (seed * 0xcb1ab31fu);
  h = (h ^ (h >> 15u)) * 0x2c1b3c6du;
  h = (h ^ (h >> 12u)) * 0x297a2d39u;
  h = h ^ (h >> 15u);
  return f32(h >> 8u) * (1.0 / 16777215.0);
}

fn bakeSmooth2(c: vec2i, shift: u32, seed: u32) -> f32 {
  let mask = ${ARCH_DETAIL_WRAP} >> shift;
  let step = i32(1u << shift);
  let i0 = (c >> vec2u(shift)) & vec2i(mask);
  let i1 = (i0 + vec2i(1)) & vec2i(mask);
  let f = vec2f(c & vec2i(step - 1)) / f32(step);
  let u = f * f * (3.0 - 2.0 * f);
  let a = bakeHash2(i0, seed);
  let b = bakeHash2(vec2i(i1.x, i0.y), seed);
  let e = bakeHash2(vec2i(i0.x, i1.y), seed);
  let d = bakeHash2(i1, seed);
  return mix(mix(a, b, u.x), mix(e, d, u.x), u.y);
}

@compute @workgroup_size(4, 4, 4)
fn cs_bake_bricks(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lidx: u32,
) {
  let itemIdx = wid.x;
  if (itemIdx >= u32(bp.cells.w)) { return; }
  if (bp.wrapGrid.w > 0u && itemIdx >= bp.wrapGrid.w) { return; }

  let item = workList[itemIdx];
  let b = item.xyz;
  let flags = u32(item.w);
  let isDirtyEdit = (flags & ${BRICK_WORK_DIRTY_EDIT}u) != 0u;
  let baseWorld = b * 4;
  let baseLocal = baseWorld - bp.cells.xyz;

  if (lidx == 0u) {
    atomicStore(&wgSurfaceFlag, 0u);
    wgPoolSlot = 0u;
  }
  workgroupBarrier();

  // Cooperatively populate the 6x6x6 neighborhood tile (216 cells / 64 threads = 3..4 reads/thread).
  for (var i = lidx; i < 216u; i += 64u) {
    let tx = i % 6u;
    let rem = i / 6u;
    let tz = rem % 6u;
    let ty = rem / 6u;
    let c = baseLocal + vec3i(i32(tx) - 1, i32(ty) - 1, i32(tz) - 1);
    tileKind[i] = l0KindExact(c, bp.boxSize.xyz, bp.wrapGrid.xyz, bp.gridInfo.xyz, bp.boxSize.w);
  }
  workgroupBarrier();

  let lx = lid.x + 1u;
  let ly = lid.y + 1u;
  let lz = lid.z + 1u;
  let myKind = tileAt(lx, ly, lz);
  let isArch = isArchKind(myKind);
  var exposed = false;
  if (isArch) {
    exposed =
      isOpenAirOrGlass(tileAt(lx + 1u, ly, lz)) ||
      isOpenAirOrGlass(tileAt(lx - 1u, ly, lz)) ||
      isOpenAirOrGlass(tileAt(lx, ly + 1u, lz)) ||
      isOpenAirOrGlass(tileAt(lx, ly - 1u, lz)) ||
      isOpenAirOrGlass(tileAt(lx, ly, lz + 1u)) ||
      isOpenAirOrGlass(tileAt(lx, ly, lz - 1u));
  }
  if (exposed) {
    atomicOr(&wgSurfaceFlag, 1u);
  }
  workgroupBarrier();

  let hasSurface = atomicLoad(&wgSurfaceFlag) != 0u;
  let gridX = brickSurf[1];
  let gridY = brickSurf[2];
  let gridZ = brickSurf[3];
  let shiftX = brickSurf[4];
  let shiftY = brickSurf[5];
  let shiftZ = brickSurf[6];
  let poolCap = brickSurf[7];
  let dirOff = brickSurf[8];
  let ownerOff = brickSurf[9];
  let poolOff = brickSurf[10];
  let dIdx = brickDirIndex(b, gridX, gridY, gridZ, shiftX, shiftZ);
  let ownerKey = brickOwnerKey(b, shiftX, shiftY, shiftZ);
  let tag16 = brickTag16(b, shiftX, shiftY, shiftZ);

  if (lidx == 0u) {
    let curEntry = brickSurf[dirOff + dIdx];
    let curSlot = curEntry & 0xffffu;
    let curMatches = curSlot != 0u && curSlot <= poolCap
                  && (curEntry >> 16u) == tag16
                  && brickSurf[ownerOff + (curSlot - 1u)] == ownerKey;
    if (!hasSurface) {
      // Brick was blasted completely empty or buried solid: detach directory entry if it belonged to this brick.
      if (curMatches) {
        brickSurf[dirOff + dIdx] = 0u;
      }
      wgPoolSlot = 0u;
    } else if (curMatches) {
      // Reuse existing pool slot in-place for incremental blast/carve updates.
      wgPoolSlot = curSlot;
      atomicAdd(&brickAlloc[select(1u, 2u, isDirtyEdit)], 1u);
    } else {
      let nextSlot = (atomicAdd(&brickAlloc[0], 1u) % poolCap) + 1u;
      brickSurf[ownerOff + (nextSlot - 1u)] = ownerKey;
      brickSurf[dirOff + dIdx] = (nextSlot & 0xffffu) | (tag16 << 16u);
      wgPoolSlot = nextSlot;
      atomicAdd(&brickAlloc[select(1u, 2u, isDirtyEdit)], 1u);
    }
  }
  workgroupBarrier();

  let slot = wgPoolSlot;
  if (slot == 0u) { return; }

  let vIdx = lid.x | (lid.z << 2u) | (lid.y << 4u);
  let outAddr = poolOff + (slot - 1u) * 64u + vIdx;

  if (!exposed) {
    brickSurf[outAddr] = 0u;
    return;
  }

  // ── 1. 3x3x3 Smooth Occupancy & Bent Normal + Directional Crevice AO (pure shared memory) ──
  var bentVec = vec3f(0.0);
  for (var dy = -1; dy <= 1; dy++) {
    for (var dz = -1; dz <= 1; dz++) {
      for (var dx = -1; dx <= 1; dx++) {
        if (dx == 0 && dy == 0 && dz == 0) { continue; }
        let k = tileAt(u32(i32(lx) + dx), u32(i32(ly) + dy), u32(i32(lz) + dz));
        let open = 1.0 - occWeight(k);
        let manhattan = abs(dx) + abs(dy) + abs(dz);
        let w = select(select(0.25, 0.5, manhattan == 2), 1.0, manhattan == 1);
        bentVec += vec3f(f32(dx), f32(dy), f32(dz)) * (open * w);
      }
    }
  }
  let bentLen2 = dot(bentVec, bentVec);
  let bentN = select(vec3f(0.0, 1.0, 0.0), bentVec * inverseSqrt(bentLen2), bentLen2 > 1e-6);

  var hemiTotal = 0.0;
  var hemiOpen = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dz = -1; dz <= 1; dz++) {
      for (var dx = -1; dx <= 1; dx++) {
        if (dx == 0 && dy == 0 && dz == 0) { continue; }
        let dVec = vec3f(f32(dx), f32(dy), f32(dz));
        let dNorm = normalize(dVec);
        let nd = dot(dNorm, bentN);
        if (nd <= 0.05) { continue; }
        let manhattan = abs(dx) + abs(dy) + abs(dz);
        let w = select(select(0.25, 0.5, manhattan == 2), 1.0, manhattan == 1);
        let k = tileAt(u32(i32(lx) + dx), u32(i32(ly) + dy), u32(i32(lz) + dz));
        let open = 1.0 - occWeight(k);
        let wt = w * nd;
        hemiTotal += wt;
        hemiOpen += wt * open;
      }
    }
  }
  let rawAo = clamp(hemiOpen / max(hemiTotal, 1e-4), 0.0, 1.0);
  // Subtle curve keeps flat walls = 1.00, 90-deg inside corners ~0.70, deep pockets ~0.35.
  let creviceAo = clamp(pow(rawAo, 1.35), 0.25, 1.0);

  // ── 2. On-Stream Procedural Block Weathering (zero per-frame cost; skipped on fresh blast fractures) ──
  var rainStreak = 0.0;
  var baseDamp = 0.0;
  var sunFade = 0.0;

  let isWallFace = abs(bentN.y) < 0.65;
  if (!isDirtyEdit && isWallFace) {
    let worldCell = baseWorld + vec3i(lid);
    let myLocal = baseLocal + vec3i(lid);
    let outStep = vec3i(
      select(0, select(-1, 1, bentN.x > 0.0), abs(bentN.x) >= abs(bentN.z)),
      0,
      select(0, select(-1, 1, bentN.z > 0.0), abs(bentN.z) > abs(bentN.x)),
    );
    let frontLocal = myLocal + outStep;
    let dripCol = bakeSmooth2(worldCell.xz, 1u, 307u);
    let dripFine = bakeHash2(worldCell.xz, 311u);
    let streakRibbon = smoothstep(0.22, 0.85, dripCol * 0.65 + dripFine * 0.35);

    // Channel A: Rain-streak darkening beneath window sills (glass above) and overhanging cornices/ledges.
    for (var dy = 1; dy <= 10; dy++) {
      let aboveWall = l0KindExact(myLocal + vec3i(0, dy, 0), bp.boxSize.xyz, bp.wrapGrid.xyz, bp.gridInfo.xyz, bp.boxSize.w);
      let aboveFront = l0KindExact(frontLocal + vec3i(0, dy, 0), bp.boxSize.xyz, bp.wrapGrid.xyz, bp.gridInfo.xyz, bp.boxSize.w);
      let isSill = (aboveWall & 15u) == 11u;
      let isOverhang = aboveFront != 0u && (aboveFront & 15u) != 11u && (aboveFront & 15u) != 5u;
      if (isSill || isOverhang) {
        let reach = select(5.5, 4.2, isSill) * (0.65 + 0.70 * dripCol);
        let decay = exp(-f32(dy - 1) / max(reach, 1.0));
        let strength = select(0.90, 0.75, isSill);
        rainStreak = max(rainStreak, decay * streakRibbon * strength);
        break;
      }
      if (aboveWall == 0u) {
        // Parapet / roofline coping drip right below open sky edge.
        let decay = exp(-f32(dy - 1) / (3.2 + 2.8 * dripCol));
        rainStreak = max(rainStreak, decay * streakRibbon * 0.55);
        break;
      }
    }

    // Channel B: Subtle damp/moss near sidewalk & terrain bases (lowest 80 cm).
    for (var dy = 1; dy <= 8; dy++) {
      let belowFront = l0KindExact(frontLocal - vec3i(0, dy, 0), bp.boxSize.xyz, bp.wrapGrid.xyz, bp.gridInfo.xyz, bp.boxSize.w);
      if (isGroundOrSidewalk(belowFront)) {
        let gStuff = belowFront & 15u;
        let organicBoost = select(0.72, 1.0, gStuff == 1u || gStuff == 3u || gStuff == 4u);
        let dampNoise = 0.50 + 0.50 * bakeSmooth2(worldCell.xz, 2u, 317u);
        baseDamp = exp(-f32(dy - 1) * 0.42) * dampNoise * organicBoost;
        break;
      }
    }

    // Channel C: Directional SF south-west afternoon sun-fade (x east, z south -> SW = (-0.55, 0.83)).
    let swFacing = max(dot(normalize(bentN.xz + vec2f(1e-5)), vec2f(-0.553, 0.833)), 0.0);
    if (swFacing > 0.15) {
      // Attenuate under deep overhangs or low shaded street bases.
      let upperMask = (1.0 - baseDamp * 0.85) * (1.0 - rainStreak * 0.45);
      let fadePatch = 0.55 + 0.45 * bakeSmooth2(worldCell.xz + vec2i(worldCell.y >> 2u, 0), 3u, 331u);
      sunFade = smoothstep(0.15, 0.88, swFacing) * upperMask * fadePatch * creviceAo;
    }
  }

  let octBits = brickOctEncode(bentN);
  let ao6 = u32(clamp(round(creviceAo * 63.0), 0.0, 63.0));
  let r4 = u32(clamp(round(rainStreak * 15.0), 0.0, 15.0));
  let d4 = u32(clamp(round(baseDamp * 15.0), 0.0, 15.0));
  let s4 = u32(clamp(round(sunFade * 15.0), 0.0, 15.0));
  // Ensure any written surface record is non-zero (word == 0u means no surface data).
  let packed = octBits | (ao6 << 14u) | (r4 << 20u) | (d4 << 24u) | (s4 << 28u);
  brickSurf[outAddr] = select(packed, packed | (1u << 14u), packed == 0u);
}
`

const modPos = (a: number, n: number) => ((a % n) + n) % n

/** Numeric key for a sector `(sx, sy, sz)` (safe across SF coordinates without string allocations). */
function sectorHashKey(sx: number, sy: number, sz: number): number {
  return ((sx & 0x3ffff) * 0x100000000) + ((sz & 0x3ffff) * 0x4000) + (sy & 0x3fff)
}

/** Numeric key for a world brick `(bx, by, bz)` inside a ~100 km range without string allocations. */
function brickHashKey(bx: number, by: number, bz: number): number {
  return ((bx & 0x7ffff) * 0x80000000) + ((bz & 0x7ffff) * 0x1000) + (by & 0xfff)
}

export async function createBrickSurface(
  device: GPUDevice,
  options: BrickSurfaceOptions = {},
): Promise<BrickSurfacePass> {
  const presetName: BrickSurfPresetName = options.preset ?? 'high'
  const cfg = BRICK_SURF_PRESETS[presetName]
  const dirWords = cfg.gridX * cfg.gridY * cfg.gridZ
  const ownerWords = cfg.poolCap
  const poolWords = cfg.poolCap * BRICK_SURF_VOXELS
  const dirOffset = BRICK_SURF_HEADER_WORDS
  const ownerOffset = dirOffset + dirWords
  const poolOffset = ownerOffset + ownerWords
  const totalWords = poolOffset + poolWords
  const vramBytes = totalWords * 4

  const brickSurfBuf = device.createBuffer({
    label: `brick-surface-${presetName}`,
    size: vramBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const headerInit = new Uint32Array(BRICK_SURF_HEADER_WORDS)
  let enabled = options.enabled ?? (new URLSearchParams(globalThis.location?.search ?? '').get('bricksurf') !== '0')
  headerInit[0] = packBrickSurfConfig(enabled, cfg.shiftX, cfg.shiftY, cfg.shiftZ, cfg.poolCap)
  headerInit[1] = cfg.gridX
  headerInit[2] = cfg.gridY
  headerInit[3] = cfg.gridZ
  headerInit[4] = cfg.shiftX
  headerInit[5] = cfg.shiftY
  headerInit[6] = cfg.shiftZ
  headerInit[7] = cfg.poolCap
  headerInit[8] = dirOffset
  headerInit[9] = ownerOffset
  headerInit[10] = poolOffset
  device.queue.writeBuffer(brickSurfBuf, 0, headerInit)

  const allocBuf = device.createBuffer({
    label: 'brick-surface-alloc',
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const workListBuf = device.createBuffer({
    label: 'brick-surface-worklist',
    size: BRICK_WORK_LIST_CAP * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const indirectArgsBuf = device.createBuffer({
    label: 'brick-surface-indirect',
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
  })
  const indirectReset = new Uint32Array([0, 1, 1, 0])
  const scanUniformBuf = device.createBuffer({
    label: 'brick-surface-scan-u',
    size: SCAN_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const bakeUniformBuf = device.createBuffer({
    label: 'brick-surface-bake-u',
    size: BAKE_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const scanUniformRaw = new ArrayBuffer(SCAN_UNIFORM_BYTES)
  const scanI32 = new Int32Array(scanUniformRaw)
  const scanU32 = new Uint32Array(scanUniformRaw)
  const bakeUniformRaw = new ArrayBuffer(BAKE_UNIFORM_BYTES)
  const bakeI32 = new Int32Array(bakeUniformRaw)
  const bakeU32 = new Uint32Array(bakeUniformRaw)
  const dirtyUploadScratch = new Int32Array(cfg.maxDirtyBricksPerFrame * 4)
  const enableScratch = new Uint32Array(1)

  const scanBgl = device.createBindGroupLayout({
    label: 'brick-surface-scan-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const bakeBgl = device.createBindGroupLayout({
    label: 'brick-surface-bake-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const [scanMod, bakeMod] = await Promise.all([
    shader(device, 'brick-surface-scan', BRICK_SCAN_WGSL),
    shader(device, 'brick-surface-bake', BRICK_BAKE_WGSL),
  ])
  const [scanPipe, bakePipe] = await Promise.all([
    device.createComputePipelineAsync({
      label: 'brick-surface-scan-pipe',
      layout: device.createPipelineLayout({ bindGroupLayouts: [scanBgl] }),
      compute: { module: scanMod, entryPoint: 'cs_scan_sectors' },
    }),
    device.createComputePipelineAsync({
      label: 'brick-surface-bake-pipe',
      layout: device.createPipelineLayout({ bindGroupLayouts: [bakeBgl] }),
      compute: { module: bakeMod, entryPoint: 'cs_bake_bricks' },
    }),
  ])

  let boundPool: GPUBuffer | null = null
  let boundTop: GPUBuffer | null = null
  let scanBg: GPUBindGroup | null = null
  let bakeBg: GPUBindGroup | null = null

  const ensureBindGroups = (world: World) => {
    if (boundPool === world.poolBuffer && boundTop === world.topBuffer && scanBg && bakeBg) return
    boundPool = world.poolBuffer
    boundTop = world.topBuffer
    scanBg = device.createBindGroup({
      label: 'brick-surface-scan-bg',
      layout: scanBgl,
      entries: [
        { binding: 0, resource: { buffer: scanUniformBuf } },
        { binding: 1, resource: { buffer: world.poolBuffer } },
        { binding: 2, resource: { buffer: world.topBuffer } },
        { binding: 3, resource: { buffer: workListBuf } },
        { binding: 4, resource: { buffer: indirectArgsBuf } },
      ],
    })
    bakeBg = device.createBindGroup({
      label: 'brick-surface-bake-bg',
      layout: bakeBgl,
      entries: [
        { binding: 0, resource: { buffer: bakeUniformBuf } },
        { binding: 1, resource: { buffer: world.poolBuffer } },
        { binding: 2, resource: { buffer: world.topBuffer } },
        { binding: 3, resource: { buffer: workListBuf } },
        { binding: 4, resource: { buffer: brickSurfBuf } },
        { binding: 5, resource: { buffer: allocBuf } },
      ],
    })
  }

  // Pre-allocated ring queues (zero per-frame JS allocations).
  const STREAM_CAP = 512
  const streamX = new Int32Array(STREAM_CAP)
  const streamY = new Int32Array(STREAM_CAP)
  const streamZ = new Int32Array(STREAM_CAP)
  let streamHead = 0
  let streamTail = 0
  let streamCount = 0
  const streamQueued = new Set<number>()
  const bakedSectors = new Set<number>()

  const DIRTY_CAP = 4096
  const dirtyX = new Int32Array(DIRTY_CAP)
  const dirtyY = new Int32Array(DIRTY_CAP)
  const dirtyZ = new Int32Array(DIRTY_CAP)
  let dirtyHead = 0
  let dirtyTail = 0
  let dirtyCount = 0
  const dirtyQueued = new Set<number>()

  let lastCamSecX = 0x7fffffff
  let lastCamSecY = 0x7fffffff
  let lastCamSecZ = 0x7fffffff
  let streamDispatches = 0
  let dirtyDispatches = 0
  let sectorsScanned = 0
  let dirtyBricksDispatched = 0
  let skippedIdleFrames = 0
  let dead = false

  const enqueueStreamSector = (sx: number, sy: number, sz: number) => {
    const key = sectorHashKey(sx, sy, sz)
    if (streamQueued.has(key)) return
    if (streamCount >= STREAM_CAP) {
      // Drop oldest queued sector so queue stays strictly bounded.
      const ox = streamX[streamHead], oy = streamY[streamHead], oz = streamZ[streamHead]
      streamQueued.delete(sectorHashKey(ox, oy, oz))
      streamHead = (streamHead + 1) & (STREAM_CAP - 1)
      streamCount--
    }
    streamX[streamTail] = sx
    streamY[streamTail] = sy
    streamZ[streamTail] = sz
    streamTail = (streamTail + 1) & (STREAM_CAP - 1)
    streamCount++
    streamQueued.add(key)
  }

  const enqueueDirtyBrick = (bx: number, by: number, bz: number) => {
    const key = brickHashKey(bx, by, bz)
    if (dirtyQueued.has(key)) return
    if (dirtyCount >= DIRTY_CAP) {
      const ox = dirtyX[dirtyHead], oy = dirtyY[dirtyHead], oz = dirtyZ[dirtyHead]
      dirtyQueued.delete(brickHashKey(ox, oy, oz))
      dirtyHead = (dirtyHead + 1) & (DIRTY_CAP - 1)
      dirtyCount--
    }
    dirtyX[dirtyTail] = bx
    dirtyY[dirtyTail] = by
    dirtyZ[dirtyTail] = bz
    dirtyTail = (dirtyTail + 1) & (DIRTY_CAP - 1)
    dirtyCount++
    dirtyQueued.add(key)
  }

  const halfSecX = cfg.gridX >> 5 // gridX / 16 / 2 (in sectors)
  const secSpanY = cfg.gridY >> 4 // gridY / 16 (in sectors, e.g. 4 = 25.6 m)
  const secBelowY = Math.min(1, secSpanY >> 1) // Bias vertical window upward so street-level views cover 6+ storeys
  const halfSecZ = cfg.gridZ >> 5

  const seedReadySectors = (world: World, eyeCell: readonly [number, number, number]) => {
    const lv0 = world.levels[0]
    if (!lv0) return
    const cx = Math.floor(eyeCell[0] / 64)
    const cy = Math.floor(eyeCell[1] / 64)
    const cz = Math.floor(eyeCell[2] / 64)
    const minX = Math.max(lv0.origin[0], cx - halfSecX)
    const maxX = Math.min(lv0.origin[0] + lv0.grid[0] - 1, cx + halfSecX - 1)
    const minY = Math.max(lv0.origin[1], cy - secBelowY)
    const maxY = Math.min(lv0.origin[1] + lv0.grid[1] - 1, cy + (secSpanY - secBelowY) - 1)
    const minZ = Math.max(lv0.origin[2], cz - halfSecZ)
    const maxZ = Math.min(lv0.origin[2] + lv0.grid[2] - 1, cz + halfSecZ - 1)
    // Trim bakedSectors if it grew beyond 4x window so memory stays O(1) across long drives.
    if (bakedSectors.size > 4096) bakedSectors.clear()
    for (let sy = minY; sy <= maxY; sy++) {
      for (let sz = minZ; sz <= maxZ; sz++) {
        for (let sx = minX; sx <= maxX; sx++) {
          const slot = lv0.slot(sx, sy, sz)
          // Level READY state = 3 and non-empty (`top[slot] !== 0`).
          if (lv0.state[slot] !== 3 || lv0.top[slot] === 0) continue
          const key = sectorHashKey(sx, sy, sz)
          if (bakedSectors.has(key)) continue
          enqueueStreamSector(sx, sy, sz)
        }
      }
    }
  }

  const notifySectorReady = (
    sx: number,
    sy: number,
    sz: number,
    editBox: readonly [number, number, number, number, number, number] | null,
  ) => {
    if (dead) return
    if (editBox) {
      // Expand edit AABB by 1 voxel on all 6 sides so 3x3x3 occupancy neighbors across brick/sector seams update too.
      const bx0 = Math.floor((editBox[0] - 1) / 4)
      const by0 = Math.floor((editBox[1] - 1) / 4)
      const bz0 = Math.floor((editBox[2] - 1) / 4)
      const bx1 = Math.floor(editBox[3] / 4)
      const by1 = Math.floor(editBox[4] / 4)
      const bz1 = Math.floor(editBox[5] / 4)
      // Cap single-edit expansion to avoid blowing the queue on a huge world-wide edit; fall back to sector scan.
      const count = (bx1 - bx0 + 1) * (by1 - by0 + 1) * (bz1 - bz0 + 1)
      if (count > 0 && count <= 2048) {
        for (let by = by0; by <= by1; by++) {
          for (let bz = bz0; bz <= bz1; bz++) {
            for (let bx = bx0; bx <= bx1; bx++) {
              enqueueDirtyBrick(bx, by, bz)
            }
          }
        }
        return
      }
    }
    bakedSectors.delete(sectorHashKey(sx, sy, sz))
    enqueueStreamSector(sx, sy, sz)
  }

  const setEnabled = (on: boolean) => {
    if (dead || enabled === on) return
    enabled = on
    enableScratch[0] = packBrickSurfConfig(on, cfg.shiftX, cfg.shiftY, cfg.shiftZ, cfg.poolCap)
    device.queue.writeBuffer(brickSurfBuf, 0, enableScratch)
  }

  const reset = () => {
    streamHead = 0; streamTail = 0; streamCount = 0; streamQueued.clear()
    dirtyHead = 0; dirtyTail = 0; dirtyCount = 0; dirtyQueued.clear()
    bakedSectors.clear()
    lastCamSecX = 0x7fffffff; lastCamSecY = 0x7fffffff; lastCamSecZ = 0x7fffffff
  }

  const update = (
    encoder: GPUCommandEncoder,
    world: World,
    eyeCell: readonly [number, number, number],
  ): boolean => {
    if (dead || !enabled) {
      skippedIdleFrames++
      return false
    }
    const lv0 = world.levels[0]
    if (!lv0) {
      skippedIdleFrames++
      return false
    }
    const camSecX = Math.floor(eyeCell[0] / 64)
    const camSecY = Math.floor(eyeCell[1] / 64)
    const camSecZ = Math.floor(eyeCell[2] / 64)
    if (camSecX !== lastCamSecX || camSecY !== lastCamSecY || camSecZ !== lastCamSecZ) {
      lastCamSecX = camSecX
      lastCamSecY = camSecY
      lastCamSecZ = camSecZ
      seedReadySectors(world, eyeCell)
    }

    if (dirtyCount === 0 && streamCount === 0) {
      skippedIdleFrames++
      return false
    }

    // Ensure topBuffer matches any recent poolBuffer uploads before GPU compute reads the 64-tree.
    world.flush()
    ensureBindGroups(world)
    if (!scanBg || !bakeBg) return false

    const gx = lv0.grid[0], gy = lv0.grid[1], gz = lv0.grid[2]
    const slots = gx * gy * gz
    const ox = lv0.origin[0], oy = lv0.origin[1], oz = lv0.origin[2]
    const wrapX = modPos(ox, gx), wrapY = modPos(oy, gy), wrapZ = modPos(oz, gz)
    const camBrickX = Math.floor(eyeCell[0] / 4)
    const camBrickY = Math.floor(eyeCell[1] / 4)
    const camBrickZ = Math.floor(eyeCell[2] / 4)
    const halfBX = cfg.gridX >> 1
    const brickBelowY = secBelowY * 16
    const brickAboveY = cfg.gridY - brickBelowY
    const halfBZ = cfg.gridZ >> 1

    let encoded = false

    // ── Priority 1: Incremental dirty bricks from blasts/carves (direct dispatch, zero scan) ──
    if (dirtyCount > 0) {
      let nDirty = 0
      while (dirtyCount > 0 && nDirty < cfg.maxDirtyBricksPerFrame) {
        const bx = dirtyX[dirtyHead]
        const by = dirtyY[dirtyHead]
        const bz = dirtyZ[dirtyHead]
        dirtyHead = (dirtyHead + 1) & (DIRTY_CAP - 1)
        dirtyCount--
        dirtyQueued.delete(brickHashKey(bx, by, bz))
        // Keep strictly inside the active toroidal window to guarantee injective dirIdx mapping.
        if (
          bx < camBrickX - halfBX || bx >= camBrickX + halfBX ||
          by < camBrickY - brickBelowY || by >= camBrickY + brickAboveY ||
          bz < camBrickZ - halfBZ || bz >= camBrickZ + halfBZ
        ) continue
        // Must also lie inside L0's loaded box.
        const lx = bx * 4 - ox * 64
        const ly = by * 4 - oy * 64
        const lz = bz * 4 - oz * 64
        if (lx < 0 || ly < 0 || lz < 0 || lx >= gx * 64 || ly >= gy * 64 || lz >= gz * 64) continue
        const o = nDirty * 4
        dirtyUploadScratch[o] = bx
        dirtyUploadScratch[o + 1] = by
        dirtyUploadScratch[o + 2] = bz
        dirtyUploadScratch[o + 3] = BRICK_WORK_DIRTY_EDIT
        nDirty++
      }
      if (nDirty > 0) {
        device.queue.writeBuffer(workListBuf, 0, dirtyUploadScratch, 0, nDirty * 4)
        bakeI32[0] = ox * 64; bakeI32[1] = oy * 64; bakeI32[2] = oz * 64; bakeI32[3] = BRICK_WORK_LIST_CAP
        bakeU32[4] = gx * 64; bakeU32[5] = gy * 64; bakeU32[6] = gz * 64; bakeU32[7] = slots
        bakeU32[8] = wrapX; bakeU32[9] = wrapY; bakeU32[10] = wrapZ; bakeU32[11] = nDirty
        bakeU32[12] = gx; bakeU32[13] = gy; bakeU32[14] = gz; bakeU32[15] = 0
        device.queue.writeBuffer(bakeUniformBuf, 0, bakeUniformRaw)

        const pass = encoder.beginComputePass({ label: 'brick-surface-dirty-bake' })
        pass.setPipeline(bakePipe)
        pass.setBindGroup(0, bakeBg)
        pass.dispatchWorkgroups(nDirty, 1, 1)
        pass.end()
        dirtyDispatches++
        dirtyBricksDispatched += nDirty
        encoded = true
        // Defer stream-in scanning to the next frame if dirty bricks used workListBuf this submit
        // (avoids writeBuffer aliasing on workListBuf / bakeUniformBuf within one submit).
        return encoded
      }
    }

    // ── Priority 2: One-shot on-stream sector scan + indirect surface-brick bake ──
    if (streamCount > 0) {
      let nSec = 0
      const maxSectors = Math.min(cfg.maxStreamSectorsPerFrame, MAX_SCAN_SECTORS)
      while (streamCount > 0 && nSec < maxSectors) {
        const sx = streamX[streamHead]
        const sy = streamY[streamHead]
        const sz = streamZ[streamHead]
        streamHead = (streamHead + 1) & (STREAM_CAP - 1)
        streamCount--
        const key = sectorHashKey(sx, sy, sz)
        streamQueued.delete(key)
        if (!lv0.holds(sx, sy, sz)) continue
        const slot = lv0.slot(sx, sy, sz)
        if (lv0.state[slot] !== 3 || lv0.top[slot] === 0) continue
        // Keep strictly inside the toroidal window so no two sectors wrap to the same dirIdx.
        if (
          sx < camSecX - halfSecX || sx >= camSecX + halfSecX ||
          sy < camSecY - secBelowY || sy >= camSecY + (secSpanY - secBelowY) ||
          sz < camSecZ - halfSecZ || sz >= camSecZ + halfSecZ
        ) continue
        bakedSectors.add(key)
        const off = 16 + nSec * 4
        scanI32[off] = sx
        scanI32[off + 1] = sy
        scanI32[off + 2] = sz
        scanI32[off + 3] = 0
        nSec++
      }
      if (nSec > 0) {
        device.queue.writeBuffer(indirectArgsBuf, 0, indirectReset)
        scanI32[0] = ox * 64; scanI32[1] = oy * 64; scanI32[2] = oz * 64; scanI32[3] = nSec
        scanU32[4] = gx * 64; scanU32[5] = gy * 64; scanU32[6] = gz * 64; scanU32[7] = slots
        scanU32[8] = wrapX; scanU32[9] = wrapY; scanU32[10] = wrapZ; scanU32[11] = BRICK_WORK_LIST_CAP
        scanU32[12] = gx; scanU32[13] = gy; scanU32[14] = gz; scanU32[15] = BRICK_WORK_STREAM
        device.queue.writeBuffer(scanUniformBuf, 0, scanUniformRaw)

        bakeI32[0] = ox * 64; bakeI32[1] = oy * 64; bakeI32[2] = oz * 64; bakeI32[3] = BRICK_WORK_LIST_CAP
        bakeU32[4] = gx * 64; bakeU32[5] = gy * 64; bakeU32[6] = gz * 64; bakeU32[7] = slots
        bakeU32[8] = wrapX; bakeU32[9] = wrapY; bakeU32[10] = wrapZ; bakeU32[11] = 0
        bakeU32[12] = gx; bakeU32[13] = gy; bakeU32[14] = gz; bakeU32[15] = 0
        device.queue.writeBuffer(bakeUniformBuf, 0, bakeUniformRaw)

        const scanPass = encoder.beginComputePass({ label: 'brick-surface-stream-scan' })
        scanPass.setPipeline(scanPipe)
        scanPass.setBindGroup(0, scanBg)
        scanPass.dispatchWorkgroups(4, 4, nSec * 4)
        scanPass.end()

        const bakePass = encoder.beginComputePass({ label: 'brick-surface-stream-bake' })
        bakePass.setPipeline(bakePipe)
        bakePass.setBindGroup(0, bakeBg)
        bakePass.dispatchWorkgroupsIndirect(indirectArgsBuf, 0)
        bakePass.end()

        streamDispatches++
        sectorsScanned += nSec
        encoded = true
      }
    }

    if (!encoded) skippedIdleFrames++
    return encoded
  }

  return {
    buffer: brickSurfBuf,
    preset: presetName,
    get enabled() { return enabled },
    setEnabled,
    notifySectorReady,
    seedReadySectors,
    reset,
    update,
    stats: () => ({
      preset: presetName,
      enabled,
      vramBytes,
      poolCap: cfg.poolCap,
      pendingStreamSectors: streamCount,
      pendingDirtyBricks: dirtyCount,
      streamDispatches,
      dirtyDispatches,
      sectorsScanned,
      dirtyBricksDispatched,
      skippedIdleFrames,
    }),
    destroy() {
      if (dead) return
      dead = true
      reset()
      for (const b of [brickSurfBuf, allocBuf, workListBuf, indirectArgsBuf, scanUniformBuf, bakeUniformBuf]) {
        try { b.destroy() } catch { /* ignore */ }
      }
    },
  }
}
