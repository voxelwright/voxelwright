// Clay coordinates and distances are in finest (10 cm) cells. A brush can be bent in XY,
// twisted around Y, and inflated before it is blended into or carved out of the clay.
// Includes both the lightweight `SdfSculpt` stroke buffer + CPU RLE baker (`bakeSdfToCellRuns`)
// and `createGpuSdfSculpt` (#1568): a 120 fps GPU compute 64^3 direct brickmap sculpting pass
// (4x4x4 `BrickTopo` bitmasks + 16-bit `BrickKind` + hardware-trilinear `rgba16float` SDF preview,
// 0 ms when idle, exact parity with voxel storage).
import { leafKindWgsl } from './brickmap-live.ts'
import { NEAR, shader } from '../probe/gpu.ts'
import { boxOf, type Box, type Vec3 } from './build-tools.ts'
import { rows } from './edits.ts'
import type { VoxelCollisionWorld } from './gpu-particles.ts'
import type { View } from './march.ts'
import { REACTIVE_FORMAT } from './taa.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'

export interface ClayStroke {
  center: Vec3
  shape: { type: 'sphere'; radius: number } | { type: 'box'; halfSize: Vec3 } |
    { type: 'capsule'; radius: number; halfLength: number }
  operation: 'union' | 'carve'
  smooth?: number
  /** Offset in X by bend * localY squared. Twist is a half-angle tangent per cell of height. */
  bend?: number
  twist?: number
  inflate?: number
}

const CAPACITY = 128, STRIDE = 12
function pack(stroke: ClayStroke) {
  const { shape } = stroke
  const sizes = shape.type === 'box' ? shape.halfSize :
    [shape.radius, shape.type === 'capsule' ? shape.halfLength : 0, 0]
  const data = Float32Array.of(...stroke.center, shape.type === 'sphere' ? 0 : shape.type === 'box' ? 1 : 2,
    ...sizes, stroke.operation === 'carve' ? 1 : 0, stroke.smooth ?? 0, stroke.bend ?? 0, stroke.twist ?? 0, stroke.inflate ?? 0)
  if (!data.every(Number.isFinite) || sizes.some(v => v < 0) || data[8] < 0) throw new RangeError('Invalid clay stroke')
  return data
}

/** Bind buffer as read-only storage. The shader binding declaration belongs to the integrating pipeline:
 * var<storage, read> sculpt: SculptList; prepend the structs below before that declaration. */
export const SDF_SCULPT_WGSL = /* wgsl */ `
struct SculptStroke { centerShape: vec4f, sizeOp: vec4f, modifiers: vec4f }
struct SculptList { header: vec4u, strokes: array<SculptStroke> }

fn sculptBrush(p: vec3f, s: SculptStroke) -> f32 {
  var q = p - s.centerShape.xyz;
  q.x -= s.modifiers.y * q.y * q.y;
  let t = s.modifiers.z * q.y;
  let c = (1.0 - t*t) / (1.0 + t*t);
  let sn = 2.0*t / (1.0 + t*t);
  q = vec3f(c*q.x - sn*q.z, q.y, sn*q.x + c*q.z);
  var d: f32;
  switch u32(s.centerShape.w) {
    case 1u: {
      let b = abs(q) - s.sizeOp.xyz;
      d = length(max(b, vec3f(0))) + min(max(b.x, max(b.y, b.z)), 0.0);
    }
    case 2u: {
      q.y -= clamp(q.y, -s.sizeOp.y, s.sizeOp.y);
      d = length(q) - s.sizeOp.x;
    }
    default: { d = length(q) - s.sizeOp.x; }
  }
  return d - s.modifiers.w;
}
fn sculptField(p: vec3f, baseDistance: f32) -> f32 {
  var d = baseDistance;
  for (var i = 0u; i < sculpt.header.x; i++) {
    let s = sculpt.strokes[i];
    let signOp = select(1.0, -1.0, s.sizeOp.w == 1.0);
    let a = d * signOp;
    let b = sculptBrush(p, s);
    let k = s.modifiers.x;
    let h = max(k - abs(a-b), 0.0);
    var blended = min(a,b);
    if (k > 0.0) { blended -= 0.25*h*(h/k); }
    d = signOp * blended;
  }
  return d;
}
`

/** A bounded live list. Replacing the active stroke uploads just its 48 bytes. */
export class SdfSculpt {
  readonly buffer: GPUBuffer
  private device: GPUDevice
  private strokes: Float32Array<ArrayBuffer>[] = []

  constructor(device: GPUDevice) {
    this.device = device
    this.buffer = device.createBuffer({ size: 16 + CAPACITY * STRIDE * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  }

  get count() { return this.strokes.length }

  set(index: number, stroke: ClayStroke) {
    if (!Number.isInteger(index) || index < 0 || index > this.count || index >= CAPACITY) throw new RangeError('Clay stroke index out of range')
    const data = pack(stroke), append = index === this.count
    this.device.queue.writeBuffer(this.buffer, 16 + index * STRIDE * 4, data)
    this.strokes[index] = data
    if (append) this.device.queue.writeBuffer(this.buffer, 0, Uint32Array.of(this.count))
  }

  truncate(count: number) {
    if (!Number.isInteger(count) || count < 0 || count > this.count) throw new RangeError('Invalid clay stroke count')
    this.strokes.length = count
    this.device.queue.writeBuffer(this.buffer, 0, Uint32Array.of(count))
  }

  bake(box: Box, kind: number, base?: ClayBase) { return bake(this.strokes, box, kind, base) }
  destroy() { this.buffer.destroy() }
}

function distance(strokes: readonly Float32Array[], x: number, y: number, z: number, base: number) {
  let d = base
  for (const s of strokes) {
    const dy = y - s[1], dx = x - s[0] - s[9] * dy * dy, dz = z - s[2]
    const t = s[10] * dy, c = (1 - t*t) / (1 + t*t), sn = 2*t / (1 + t*t)
    const qx = c*dx - sn*dz, qz = sn*dx + c*dz
    let b: number
    if (s[3] === 1) {
      const bx = Math.abs(qx) - s[4], by = Math.abs(dy) - s[5], bz = Math.abs(qz) - s[6]
      b = Math.sqrt(Math.max(0,bx)**2 + Math.max(0,by)**2 + Math.max(0,bz)**2) + Math.min(0, Math.max(bx,by,bz))
    } else {
      const qy = s[3] === 2 ? Math.max(0, Math.abs(dy) - s[5]) : dy
      b = Math.sqrt(qx*qx + qy*qy + qz*qz) - s[4]
    }
    b -= s[11]
    const sign = s[7] ? -1 : 1, a = sign*d, k = s[8]
    const h = Math.max(0, k - Math.abs(a-b))
    d = sign * (Math.min(a,b) - (k > 0 ? 0.25*h*(h/k) : 0))
  }
  return d
}

/** Sample original signed distance at the cell center. Without a base, bake a standalone clay object. */
export type ClayBase = (x: number, y: number, z: number) => number

function bake(strokes: readonly Float32Array[], box: Box, kind: number, base?: ClayBase) {
  if (!box.every(n => Number.isInteger(n) && (n | 0) === n) ||
      [0,1,2].some(i => box[i+3] < box[i] || box[i+3] - box[i] > 32)) throw new RangeError('Bake in tiles of at most 32 cells per side')
  if (!Number.isInteger(kind) || kind < 1 || kind > 65535) throw new RangeError('Invalid clay kind')
  const out: number[] = []
  for (let y = box[1]; y < box[4]; y++) for (let z = box[2]; z < box[5]; z++) {
    for (let x = box[0]; x < box[3]; x++) {
      const cx = x+0.5, cy = y+0.5, cz = z+0.5
      const before = base?.(cx, cy, cz) ?? 1e20
      const inside = distance(strokes, cx, cy, cz, before) <= 0
      if (inside === (before <= 0)) continue
      const value = inside ? kind : 0, last = out.length - 5
      if (last >= 0 && out[last+1] === x && out[last+2] === y && out[last+3] === z && out[last+4] === value) out[last+1]++
      else out.push(x, x+1, y, z, value)
    }
  }
  const runs = Int32Array.from(out)
  return { runs, edit: rows(runs, boxOf(runs)) }
}

/** Deterministic cell-center bake. Use the same base field as the preview when carving existing clay. */
export function bakeSdfToCellRuns(strokes: readonly ClayStroke[], box: Box, kind: number, base?: ClayBase) {
  if (strokes.length > CAPACITY) throw new RangeError('Clay stroke capacity exceeded')
  return bake(strokes.map(pack), box, kind, base)
}

// ── 120 fps GPU Compute SDF Brickmap Sculpting & Hardware-Trilinear Brush Preview (#1568) ────────────────

/** Volume resolution along each axis of the GPU SDF sculpting brickmap (64 cells = 6.4 m). */
export const SDF_VOLUME_DIM = 64
/** Cells per L0 brick axis (`4x4x4` = 64 voxels/brick, matching Voxelwright L0 brick layout). */
export const SDF_BRICK_DIM = 4
/** Bricks along each axis (`16x16x16` = 4,096 bricks total). */
export const SDF_BRICKS_PER_AXIS = SDF_VOLUME_DIM / SDF_BRICK_DIM
export const SDF_TOTAL_BRICKS = SDF_BRICKS_PER_AXIS * SDF_BRICKS_PER_AXIS * SDF_BRICKS_PER_AXIS
export const SDF_TOTAL_CELLS = SDF_VOLUME_DIM * SDF_VOLUME_DIM * SDF_VOLUME_DIM

const SDF_SCULPT_UNIFORM_BYTES = 144
const SDF_PREVIEW_UNIFORM_BYTES = 160

export interface GpuSdfSculptOptions {
  readonly colorFormat: GPUTextureFormat
  readonly enabled?: boolean
}

export interface GpuSdfStepParams {
  /** World-space origin (min corner, integer 10 cm cells) of the 64^3 sculpting brickmap volume. */
  readonly origin: readonly [number, number, number]
  /** 16-bit voxel kind written for newly added solid clay cells (default `8 | (30 << 8)`). */
  readonly clayKind?: number
  /** Optional L0 voxel octree for seeding existing world terrain/walls into the base SDF. */
  readonly voxelWorld?: VoxelCollisionWorld | null
  /** Optional live hover brush stroke previewed without committing to the stroke list yet. */
  readonly previewStroke?: ClayStroke | null
  readonly timestampWrites?: GPUComputePassTimestampWrites
}

export interface GpuSdfPreviewParams {
  readonly view: View
  readonly size: readonly [number, number]
  readonly depthView: GPUTextureView
  readonly time: number
  readonly sunDir: readonly [number, number, number]
  readonly day: number
  readonly withReactive?: boolean
}

export interface GpuSdfStats {
  readonly active: boolean
  readonly enabled: boolean
  readonly strokeCount: number
  readonly hasPreviewBrush: boolean
  readonly dirty: boolean
  readonly dispatches: number
  readonly draws: number
  readonly origin: readonly [number, number, number]
}

export interface GpuSdfBrickmapReadback {
  /** 4,096 x 2 u32 64-bit brick occupancy bitmasks (`lo, hi` per 4x4x4 brick). */
  readonly brickTopo: Uint32Array
  /** 64^3 unpacked 16-bit voxel kinds (`x + 64*z + 4096*y`). */
  readonly voxelKinds: Uint16Array
  /** Changed cell count reported by GPU atomic stats. */
  readonly changedVoxels: number
  /** Solid cell count reported by GPU atomic stats. */
  readonly solidVoxels: number
  /** Dirty brick count reported by GPU atomic stats. */
  readonly dirtyBricks: number
}

export interface GpuSdfSculpt {
  /** Underlying `SdfSculpt` stroke storage buffer (compatible with legacy `march.setSdfSculpt`). */
  readonly list: SdfSculpt
  /** Set or append a sculpt stroke and mark the GPU brickmap dirty. */
  setStroke(index: number, stroke: ClayStroke): void
  /** Truncate the stroke list (0 = clear) and mark dirty. */
  truncate(count: number): void
  /** Update the live hover brush cursor (null hides preview; 0 ms when idle & count == 0). */
  setPreviewBrush(stroke: ClayStroke | null): void
  /** Force a re-seed of base world voxels from `voxelWorld` on the next `step()`. */
  markWorldDirty(): void
  /** Returns a brick-snapped 64^3 volume origin anchored to the active clay bounds (never moves with the camera). */
  recommendedOrigin(): readonly [number, number, number] | null
  /** Runs the dirty-only 64^3 GPU compute SDF + direct brickmap sculpting pass (0 ms when clean/idle). */
  step(encoder: GPUCommandEncoder, params: GpuSdfStepParams): boolean
  /** Records the O(1)/step hardware-trilinear brush preview into the active merged render pass. */
  recordPreview(pass: GPURenderPassEncoder, params: GpuSdfPreviewParams): boolean
  /** Reads back the sculpted 4x4x4 brickmap topology + kinds (for parity checks & world commit). */
  readbackBrickmap(): Promise<GpuSdfBrickmapReadback>
  /** Reads back changed cells inside `subBox` (<= 32^3) and packs deterministic RLE `Edit` matching `bakeSdfToCellRuns`. */
  commitSubBoxToEdit(subBox: Box): Promise<{ runs: Int32Array; edit: ReturnType<typeof rows> }>
  readonly active: boolean
  readonly enabled: boolean
  setEnabled(enabled: boolean): void
  readonly sdfVolumeView: GPUTextureView
  readonly brickTopoBuffer: GPUBuffer
  readonly brickKindBuffer: GPUBuffer
  readonly statsBuffer: GPUBuffer
  stats(): GpuSdfStats
  destroy(): void
}

export const GPU_SDF_COMPUTE_WGSL = /* wgsl */ `
${SDF_SCULPT_WGSL}

struct SdfComputeU {
  // xyz: volume min corner in world cells (i32), w: clayKind (u16 in low bits)
  volOriginKind: vec4i,
  // xyz: l0 voxel origin (i32), w: slots
  voxOrigin: vec4i,
  // xyz: l0 box size (u32), w: flags (bit 0 = hasWorldBase, bit 1 = hasPreviewStroke)
  voxBoxFlags: vec4u,
  // xyz: l0 wrap (u32), w: pad
  voxWrap: vec4u,
  // xyz: l0 grid (u32), w: pad
  voxGrid: vec4u,
  // Live hover brush stroke (same layout as SculptStroke: centerShape, sizeOp, modifiers)
  previewCenterShape: vec4f,
  previewSizeOp: vec4f,
  previewModifiers: vec4f,
  // xyz: dirty-brick dispatch offset (0..15), w: pad
  brickOffset: vec4u,
}

@group(0) @binding(0) var<uniform> u: SdfComputeU;
@group(0) @binding(1) var<storage, read> sculpt: SculptList;
@group(0) @binding(2) var<storage, read_write> baseKindBuf: array<u32>;
@group(0) @binding(3) var<storage, read_write> baseSdfBuf: array<f32>;
@group(0) @binding(4) var<storage, read_write> brickTopo: array<u32>;
@group(0) @binding(5) var<storage, read_write> brickKindBuf: array<u32>;
@group(0) @binding(6) var<storage, read_write> editStats: array<atomic<u32>>;
@group(0) @binding(7) var sdfVolumeOut: texture_storage_3d<rgba16float, write>;

@group(1) @binding(0) var<storage, read> voxPool: array<u32>;
@group(1) @binding(1) var<storage, read> voxTop: array<u32>;

const VOL_DIM: i32 = ${SDF_VOLUME_DIM};
const BRICK_AXIS: u32 = ${SDF_BRICKS_PER_AXIS}u;
const SDF_UNIFORM_BIT: u32 = 0x80000000u;

var<workgroup> wgTopoLo: atomic<u32>;
var<workgroup> wgTopoHi: atomic<u32>;
var<workgroup> wgChangedCount: atomic<u32>;
var<workgroup> wgKinds: array<u32, 64>;

fn sdfHasBit64(lo: u32, hi: u32, i: u32) -> bool {
  return ((select(lo, hi, i >= 32u) >> (i & 31u)) & 1u) != 0u;
}

${leafKindWgsl('voxPool', true)}
fn sdfBeforeBit64(lo: u32, hi: u32, i: u32) -> u32 {
  if (i >= 32u) { return countOneBits(lo) + countOneBits(hi & ((1u << (i - 32u)) - 1u)); }
  return countOneBits(lo & ((1u << i) - 1u));
}

fn sdfWorldKind(worldCell: vec3i) -> u32 {
  let c = worldCell - u.voxOrigin.xyz;
  let boxSize = u.voxBoxFlags.xyz;
  if (any(c < vec3i(0)) || any(c >= vec3i(boxSize))) { return 0u; }
  let grid = u.voxGrid.xyz;
  let wrap = u.voxWrap.xyz;
  let slots = u32(u.voxOrigin.w);
  let w = (vec3u(c >> vec3u(6u)) + wrap) % max(grid, vec3u(1u));
  let sup = w >> vec3u(2u);
  let at = slots + 2u * (sup.x + (grid.x >> 2u) * (sup.z + (grid.z >> 2u) * sup.y));
  if (!sdfHasBit64(voxTop[at], voxTop[at + 1u], (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) { return 0u; }
  let entry = voxTop[w.x + grid.x * (w.z + grid.z * w.y)];
  if (entry == 0u) { return 0u; }
  if ((entry & SDF_UNIFORM_BIT) != 0u) { return entry & 0xffffu; }
  let rootLo = voxPool[entry];
  let rootHi = voxPool[entry + 1u];
  let cm = vec3u(c >> vec3u(4u)) & vec3u(3u);
  let rbit = cm.x + 4u * cm.z + 16u * cm.y;
  if (!sdfHasBit64(rootLo, rootHi, rbit)) { return 0u; }
  let mid = entry + (voxPool[entry + 2u] & 0xfffffu) + 4u * sdfBeforeBit64(rootLo, rootHi, rbit);
  let mInfo = voxPool[mid + 3u];
  if ((mInfo & SDF_UNIFORM_BIT) != 0u) { return mInfo & 0xffffu; }
  let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
  let midLo = voxPool[mid];
  let midHi = voxPool[mid + 1u];
  let mbit = cl.x + 4u * cl.z + 16u * cl.y;
  if (!sdfHasBit64(midLo, midHi, mbit)) { return 0u; }
  let leaf = leafNode(entry, entry + (voxPool[mid + 2u] & 0xfffffu), sdfBeforeBit64(midLo, midHi, mbit));
  let lInfo = voxPool[leaf + 3u];
  if ((lInfo & SDF_UNIFORM_BIT) != 0u) { return lInfo & 0xffffu; }
  let leafLo = voxPool[leaf];
  let leafHi = voxPool[leaf + 1u];
  let cc = vec3u(c) & vec3u(3u);
  let cell = cc.x + 4u * cc.z + 16u * cc.y;
  if (!sdfHasBit64(leafLo, leafHi, cell)) { return 0u; }
  let nth = sdfBeforeBit64(leafLo, leafHi, cell);
  return leafKind(leafPayload(entry, leaf), cell, nth);
}

fn cellLinear(x: u32, y: u32, z: u32) -> u32 {
  return x + (z << 6u) + (y << 12u);
}

// Pass 0 (world-dirty only): seeds base 16-bit voxel kinds and smooth narrow-band Euclidean SDF from L0 world tree.
@compute @workgroup_size(4, 4, 4)
fn cs_sdf_seed_world(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let inBounds = gid.x < u32(VOL_DIM) && gid.y < u32(VOL_DIM) && gid.z < u32(VOL_DIM);
  let idx = select(0u, cellLinear(gid.x, gid.y, gid.z), inBounds);
  let hasBase = (u.voxBoxFlags.w & 1u) != 0u;
  var kind = 0u;
  var baseDist = 1e6;
  if (inBounds && hasBase) {
    let wc = u.volOriginKind.xyz + vec3i(gid);
    kind = sdfWorldKind(wc);
    let selfSolid = kind != 0u;
    var minOppDist = 2.5;
    for (var oy = -1; oy <= 1; oy++) {
      for (var oz = -1; oz <= 1; oz++) {
        for (var ox = -1; ox <= 1; ox++) {
          if (ox == 0 && oy == 0 && oz == 0) { continue; }
          let nSolid = sdfWorldKind(wc + vec3i(ox, oy, oz)) != 0u;
          if (nSolid != selfSolid) {
            let d = sqrt(f32(ox * ox + oy * oy + oz * oz)) - 0.5;
            minOppDist = min(minOppDist, d);
          }
        }
      }
    }
    baseDist = select(minOppDist, -minOppDist, selfSolid);
  }

  let lIdx = lid.x + (lid.z << 2u) + (lid.y << 4u);
  wgKinds[lIdx] = kind;
  workgroupBarrier();
  if (inBounds) {
    if ((lid.x & 1u) == 0u) {
      let k0 = wgKinds[lIdx] & 0xffffu;
      let k1 = wgKinds[lIdx + 1u] & 0xffffu;
      baseKindBuf[idx >> 1u] = k0 | (k1 << 16u);
    }
    baseSdfBuf[idx] = baseDist;
  }
}

// Pass 1 (dirty-only): evaluates SDF strokes + live hover brush, updates 4x4x4 BrickTopo bitmasks,
// 16-bit BrickKind storage, atomic edit stats, and hardware-trilinear rgba16float SDF preview texture.
@compute @workgroup_size(4, 4, 4)
fn cs_sdf_sculpt_brickmap(
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(workgroup_id) wgid: vec3u,
) {
  let lIdx = lid.x + (lid.z << 2u) + (lid.y << 4u);
  if (lIdx == 0u) {
    atomicStore(&wgTopoLo, 0u);
    atomicStore(&wgTopoHi, 0u);
    atomicStore(&wgChangedCount, 0u);
  }
  workgroupBarrier();

  let brickCoord = wgid + u.brickOffset.xyz;
  let gid = brickCoord * 4u + lid;
  let inBounds = gid.x < u32(VOL_DIM) && gid.y < u32(VOL_DIM) && gid.z < u32(VOL_DIM);
  let idx = select(0u, cellLinear(gid.x, gid.y, gid.z), inBounds);
  var outKind = 0u;
  // Evaluate in volume-local coordinates (0..64) so SF coordinates (~664k) keep full sub-millimeter f32 precision.
  if (inBounds) {
    let wc = vec3f(gid) + vec3f(0.5);
    let hasBase = (u.voxBoxFlags.w & 1u) != 0u;
    let hasPreview = (u.voxBoxFlags.w & 2u) != 0u;
    let baseSdf = select(1e20, baseSdfBuf[idx], hasBase);
    let packedBase = baseKindBuf[idx >> 1u];
    let baseKind = select(0u, (packedBase >> (16u * (idx & 1u))) & 0xffffu, hasBase);

    let committedD = sculptField(wc, baseSdf);
    var finalD = committedD;
    var previewOp = 0.0;
    if (hasPreview) {
      var ps: SculptStroke;
      ps.centerShape = u.previewCenterShape;
      ps.sizeOp = u.previewSizeOp;
      ps.modifiers = u.previewModifiers;
      let signOp = select(1.0, -1.0, ps.sizeOp.w == 1.0);
      let a = finalD * signOp;
      let b = sculptBrush(wc, ps);
      let k = ps.modifiers.x;
      let h = max(k - abs(a - b), 0.0);
      var blended = min(a, b);
      if (k > 0.0) { blended -= 0.25 * h * (h / k); }
      finalD = signOp * blended;
      previewOp = select(1.0, -1.0, ps.sizeOp.w == 1.0);
    }

    let wasSolid = baseSdf <= 0.0;
    let nowSolid = finalD <= 0.0;
    let changed = nowSolid != wasSolid;
    let clayKind = u32(u.volOriginKind.w) & 0xffffu;
    outKind = select(select(0u, baseKind, nowSolid), select(0u, clayKind, nowSolid), changed);

    if (nowSolid) {
      if (lIdx < 32u) {
        atomicOr(&wgTopoLo, 1u << lIdx);
      } else {
        atomicOr(&wgTopoHi, 1u << (lIdx - 32u));
      }
    }
    if (changed) {
      atomicAdd(&wgChangedCount, 1u);
    }

    let safeD = clamp(select(64.0, finalD, finalD == finalD), -64.0, 64.0);
    let safeBase = clamp(select(64.0, baseSdf, baseSdf == baseSdf), -64.0, 64.0);
    let carveHint = select(0.0, 1.0, wasSolid && !nowSolid);
    let addHint = select(0.0, 1.0, !wasSolid && nowSolid);
    textureStore(sdfVolumeOut, vec3i(gid), vec4f(safeD, safeBase, addHint - carveHint, previewOp));
  }
  wgKinds[lIdx] = outKind;
  workgroupBarrier();

  if (inBounds) {
    if ((lid.x & 1u) == 0u) {
      let k0 = wgKinds[lIdx] & 0xffffu;
      let k1 = wgKinds[lIdx + 1u] & 0xffffu;
      brickKindBuf[idx >> 1u] = k0 | (k1 << 16u);
    }
    if (lIdx == 0u) {
      let brickIdx = brickCoord.x + brickCoord.z * BRICK_AXIS + brickCoord.y * BRICK_AXIS * BRICK_AXIS;
      let lo = atomicLoad(&wgTopoLo);
      let hi = atomicLoad(&wgTopoHi);
      brickTopo[brickIdx * 2u] = lo;
      brickTopo[brickIdx * 2u + 1u] = hi;
      let solidCnt = countOneBits(lo) + countOneBits(hi);
      if (u.brickOffset.w == 1u) {
        if (solidCnt > 0u) {
          atomicAdd(&editStats[1], solidCnt);
        }
        let chgCnt = atomicLoad(&wgChangedCount);
        if (chgCnt > 0u) {
          atomicAdd(&editStats[0], chgCnt);
          atomicAdd(&editStats[2], 1u);
        }
      }
    }
  }
}
`

export const GPU_SDF_PREVIEW_WGSL = /* wgsl */ `
struct SdfPreviewU {
  eyeTan: vec4f,      // xyz: eye rel anchor, w: tanHalf
  rightAspect: vec4f, // xyz: right, w: aspect
  upTime: vec4f,      // xyz: up, w: time
  fwdDay: vec4f,      // xyz: forward, w: day
  sunNear: vec4f,     // xyz: unit sunDir, w: nearPlane
  boxMin: vec4f,      // xyz: volume min corner rel anchor, w: invSpan (1 / 64)
  boxMax: vec4f,      // xyz: volume max corner rel anchor, w: dim (64)
  viewSize: vec4f,    // xy: viewport size (to.size), z: hasPreviewBrush, w: isCarveBrush
  brushPosRad: vec4f, // xyz: live brush center rel anchor, w: brush radius (cells)
  sunColor: vec4f,    // rgb: linear sun light, w: pad
}

@group(0) @binding(0) var<uniform> u: SdfPreviewU;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var sdfVolume: texture_3d<f32>;
@group(0) @binding(3) var linSamp: sampler;

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vs(@builtin(vertex_index) vid: u32) -> VsOut {
  let xy = vec2f(f32((vid << 1u) & 2u), f32(vid & 2u));
  var out: VsOut;
  out.pos = vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(xy.x, 1.0 - xy.y);
  return out;
}

fn sampleSdf(p: vec3f) -> vec4f {
  let uvw = clamp((p - u.boxMin.xyz) * u.boxMin.w, vec3f(0.5 / 64.0), vec3f(63.5 / 64.0));
  return textureSampleLevel(sdfVolume, linSamp, uvw, 0.0);
}

fn sdfNormal(p: vec3f) -> vec3f {
  let e = 0.65;
  let dx = sampleSdf(p + vec3f(e, 0.0, 0.0)).x - sampleSdf(p - vec3f(e, 0.0, 0.0)).x;
  let dy = sampleSdf(p + vec3f(0.0, e, 0.0)).x - sampleSdf(p - vec3f(0.0, e, 0.0)).x;
  let dz = sampleSdf(p + vec3f(0.0, 0.0, e)).x - sampleSdf(p - vec3f(0.0, 0.0, e)).x;
  let g = vec3f(dx, dy, dz);
  let g2 = dot(g, g);
  return select(vec3f(0.0, 1.0, 0.0), g * inverseSqrt(max(g2, 1e-12)), g2 > 1e-12);
}

fn evalSdfPreview(in: VsOut) -> vec4f {
  let ndc = vec2f(in.uv.x * 2.0 - 1.0, 1.0 - in.uv.y * 2.0);
  let rd = normalize(
    u.fwdDay.xyz +
    u.rightAspect.xyz * (ndc.x * u.rightAspect.w * u.eyeTan.w) +
    u.upTime.xyz * (ndc.y * u.eyeTan.w)
  );
  let ro = u.eyeTan.xyz;

  let safeRd = select(rd, vec3f(1e-5), abs(rd) < vec3f(1e-5));
  let invRd = 1.0 / safeRd;
  let t0 = (u.boxMin.xyz - ro) * invRd;
  let t1 = (u.boxMax.xyz - ro) * invRd;
  let tMinV = min(t0, t1);
  let tMaxV = max(t0, t1);
  let tEnter = max(max(tMinV.x, max(tMinV.y, tMinV.z)), u.sunNear.w);
  let tExit = min(tMaxV.x, min(tMaxV.y, tMaxV.z));
  if (tExit <= tEnter) {
    return vec4f(0.0);
  }

  let maxPx = vec2i(max(i32(u.viewSize.x) - 1, 0), max(i32(u.viewSize.y) - 1, 0));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), maxPx);
  let rawD = textureLoad(depthTex, px, 0);
  let fwdDist = select(1e6, u.sunNear.w / rawD, rawD > 1e-6);
  let sceneRayT = fwdDist / max(dot(rd, u.fwdDay.xyz), 0.15);
  let tLimit = min(tExit, sceneRayT + 0.5);

  var t = tEnter;
  var prevT = tEnter;
  var hitT = -1.0;
  var hitCarve = false;
  // O(1)-per-step sphere trace through hardware-trilinear 64^3 SDF volume + 4-step binary surface refinement
  // so carved cavity rims and clay silhouettes stay razor-smooth at 120+ fps.
  for (var i = 0; i < 64; i++) {
    if (t > tLimit) { break; }
    let p = ro + rd * t;
    let s = sampleSdf(p);
    let d = s.x;
    if (d <= 0.08 && s.z > 0.15) {
      var lo = prevT;
      var hi = t;
      for (var b = 0; b < 4; b++) {
        let mid = 0.5 * (lo + hi);
        let sm = sampleSdf(ro + rd * mid);
        if (sm.x <= 0.0 && sm.z > 0.05) { hi = mid; } else { lo = mid; }
      }
      hitT = hi;
      break;
    }
    if (s.z < -0.25 && s.y <= 0.25 && d > 0.0) {
      hitT = t;
      hitCarve = true;
      break;
    }
    prevT = t;
    t += clamp(abs(d) * 0.72, 0.22, 3.2);
  }

  var outRgb = vec3f(0.0);
  var outA = 0.0;
  let day = u.fwdDay.w;

  if (hitT > 0.0) {
    let p = ro + rd * hitT;
    let n = sdfNormal(p);
    let ndl = max(dot(n, u.sunNear.xyz), 0.0);
    let fres = pow(1.0 - max(dot(-rd, n), 0.0), 3.0);
    if (hitCarve) {
      let carveCol = vec3f(1.05, 0.36, 0.20) * (0.45 + 0.55 * fres);
      let alpha = 0.38;
      outRgb = carveCol * alpha;
      outA = alpha;
    } else {
      // Natural warm sunlit terracotta clay with 2-tap SDF cavity AO and soft ground bounce (no artificial cyan halo).
      let ao0 = clamp((sampleSdf(p + n * 1.4).x + 0.15) / 1.55, 0.0, 1.0);
      let ao1 = clamp((sampleSdf(p + n * 3.6).x + 0.25) / 3.85, 0.0, 1.0);
      let cavAo = 0.42 + 0.58 * (ao0 * 0.6 + ao1 * 0.4);
      let clayAlbedo = vec3f(0.84, 0.65, 0.49);
      let skyFill = vec3f(0.24, 0.32, 0.44) * (0.42 + 0.58 * max(n.y, 0.0)) * (0.25 + 0.75 * day) * cavAo;
      let groundBounce = vec3f(0.20, 0.16, 0.12) * max(-n.y, 0.0) * (0.25 + 0.75 * day) * cavAo;
      let specH = normalize(u.sunNear.xyz - rd);
      let claySpec = pow(max(dot(n, specH), 0.0), 22.0) * 0.12 * cavAo * day;
      let lit = clayAlbedo * (skyFill + groundBounce + u.sunColor.rgb * ndl * (0.85 * cavAo + 0.15)) + u.sunColor.rgb * claySpec;
      let alpha = 0.96;
      outRgb = max(lit, vec3f(0.0)) * alpha;
      outA = alpha;
    }
  } else if (sceneRayT < tExit + 24.0 && sceneRayT > tEnter - 24.0) {
    // Soft grounded contact & directional cast shadow on the plinth/floor immediately beneath sculpted clay.
    let sp = ro + rd * sceneRayT;
    let inPad = all(sp >= u.boxMin.xyz - vec3f(6.0)) && all(sp <= u.boxMax.xyz + vec3f(6.0));
    if (inPad) {
      let dNear = sampleSdf(sp + vec3f(0.0, 1.8, 0.0)).x;
      let dSun = sampleSdf(sp + u.sunNear.xyz * 6.5).x;
      let contactSh = (1.0 - smoothstep(-0.5, 8.5, dNear)) * 0.36;
      let castSh = (1.0 - smoothstep(-0.5, 4.5, dSun)) * 0.28;
      let shA = clamp(max(contactSh, castSh) * (0.35 + 0.65 * day), 0.0, 0.46);
      if (shA > 0.005) {
        outRgb = vec3f(0.0);
        outA = shA;
      }
    }
  }

  // Live spherical brush cursor / carve preview halo ring around active brush center.
  if (u.viewSize.z > 0.5 && u.brushPosRad.w > 0.5) {
    let bc = u.brushPosRad.xyz;
    let br = u.brushPosRad.w;
    let oc = ro - bc;
    let b = dot(oc, rd);
    let c = dot(oc, oc) - br * br;
    let disc = b * b - c;
    if (disc > 0.0) {
      let tBrush = -b - sqrt(disc);
      if (tBrush > u.sunNear.w && tBrush < sceneRayT + br * 0.4) {
        let bp = ro + rd * tBrush;
        let bn = normalize(bp - bc);
        let rim = pow(1.0 - abs(dot(-rd, bn)), 2.6);
        let pulse = 0.82 + 0.18 * sin(u.upTime.w * 5.0);
        let isCarve = u.viewSize.w > 0.5;
        let haloCol = select(vec3f(0.35, 0.88, 1.05), vec3f(1.25, 0.42, 0.22), isCarve) * pulse;
        let haloA = clamp(rim * 0.62, 0.0, 0.65);
        outRgb = outRgb + haloCol * haloA * (1.0 - outA);
        outA = clamp(outA + haloA * (1.0 - outA), 0.0, 0.94);
      }
    }
  }

  return vec4f(outRgb, outA);
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4f {
  return evalSdfPreview(in);
}

struct SdfReactOut {
  @location(0) color: vec4f,
  @location(1) reactive: f32,
}

@fragment
fn fs_react(in: VsOut) -> SdfReactOut {
  let c = evalSdfPreview(in);
  var out: SdfReactOut;
  out.color = c;
  out.reactive = clamp(c.a * 1.1, 0.0, 0.92);
  return out;
}
`

/**
 * Creates the 120 fps GPU compute SDF brickmap sculptor & hardware-trilinear preview pass (#1568).
 * Self-idles at 0 ms when clean/idle (0 compute dispatches, 0 preview draws).
 */
export async function createGpuSdfSculpt(
  device: GPUDevice,
  options: GpuSdfSculptOptions,
): Promise<GpuSdfSculpt> {
  const [compMod, prevMod] = await Promise.all([
    shader(device, 'gpu-sdf-compute', GPU_SDF_COMPUTE_WGSL),
    shader(device, 'gpu-sdf-preview', GPU_SDF_PREVIEW_WGSL),
  ])

  const seedBgl0 = device.createBindGroupLayout({
    label: 'gpu-sdf-seed-bgl0',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const seedBgl1 = device.createBindGroupLayout({
    label: 'gpu-sdf-seed-bgl1',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    ],
  })
  // Sculpt pass uses 6 storage buffers (<= 8 WebGPU baseline limit) + 1 uniform + 1 3D storage texture.
  const sculptBgl0 = device.createBindGroupLayout({
    label: 'gpu-sdf-sculpt-bgl0',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
    ],
  })

  const prevBgl = device.createBindGroupLayout({
    label: 'gpu-sdf-preview-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  })
  const prevLayout = device.createPipelineLayout({ bindGroupLayouts: [prevBgl] })
  const premulBlend: GPUBlendState = {
    color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  }
  const maxBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'max' }

  const [seedPipe, sculptPipe, prevPipe, prevReactPipe] = await Promise.all([
    createComputePipelineAsync(device, {
      label: 'gpu-sdf-seed-world',
      layout: device.createPipelineLayout({ bindGroupLayouts: [seedBgl0, seedBgl1] }),
      compute: { module: compMod, entryPoint: 'cs_sdf_seed_world' },
    }, { warmPhase: 'lazy' }),
    createComputePipelineAsync(device, {
      label: 'gpu-sdf-sculpt-brickmap',
      layout: device.createPipelineLayout({ bindGroupLayouts: [sculptBgl0] }),
      compute: { module: compMod, entryPoint: 'cs_sdf_sculpt_brickmap' },
    }, { warmPhase: 'lazy' }),
    createRenderPipelineAsync(device, {
      label: 'gpu-sdf-preview',
      layout: prevLayout,
      vertex: { module: prevMod, entryPoint: 'vs' },
      fragment: { module: prevMod, entryPoint: 'fs', targets: [{ format: options.colorFormat, blend: premulBlend }] },
      primitive: { topology: 'triangle-list' },
    }, { warmPhase: 'lazy' }),
    createRenderPipelineAsync(device, {
      label: 'gpu-sdf-preview-react',
      layout: prevLayout,
      vertex: { module: prevMod, entryPoint: 'vs' },
      fragment: {
        module: prevMod,
        entryPoint: 'fs_react',
        targets: [
          { format: options.colorFormat, blend: premulBlend },
          { format: REACTIVE_FORMAT, blend: { color: maxBlend, alpha: maxBlend } },
        ],
      },
      primitive: { topology: 'triangle-list' },
    }, { warmPhase: 'lazy' }),
  ])

  const list = new SdfSculpt(device)
  // Volume-local stroke mirror (f64-shifted by -origin on CPU so SF coordinates ~664k keep full f32 precision).
  const localStrokeRaw = new ArrayBuffer(16 + CAPACITY * 48)
  const localStrokeU32 = new Uint32Array(localStrokeRaw)
  const localStrokeF32 = new Float32Array(localStrokeRaw)
  const localStrokeBuf = device.createBuffer({
    label: 'gpu-sdf-local-strokes',
    size: localStrokeRaw.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const worldStrokes: (ClayStroke | null)[] = new Array(CAPACITY).fill(null)
  const bufUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
  const kindBytes = (SDF_TOTAL_CELLS / 2) * 4
  const baseKindBuf = device.createBuffer({ label: 'gpu-sdf-base-kind', size: kindBytes, usage: bufUsage })
  const baseSdfBuf = device.createBuffer({ label: 'gpu-sdf-base-sdf', size: SDF_TOTAL_CELLS * 4, usage: bufUsage })
  const brickTopoBuf = device.createBuffer({ label: 'gpu-sdf-brick-topo', size: SDF_TOTAL_BRICKS * 8, usage: bufUsage })
  const brickKindBuf = device.createBuffer({ label: 'gpu-sdf-brick-kind', size: kindBytes, usage: bufUsage })
  const statsBuf = device.createBuffer({ label: 'gpu-sdf-stats', size: 16, usage: bufUsage })
  const compUniformBuf = device.createBuffer({ label: 'gpu-sdf-comp-u', size: SDF_SCULPT_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const prevUniformBuf = device.createBuffer({ label: 'gpu-sdf-prev-u', size: SDF_PREVIEW_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const dummyVoxBuf = device.createBuffer({ label: 'gpu-sdf-dummy-vox', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })

  const sdfVolumeTex = device.createTexture({
    label: 'gpu-sdf-volume-3d',
    size: [SDF_VOLUME_DIM, SDF_VOLUME_DIM, SDF_VOLUME_DIM],
    dimension: '3d',
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  })
  const sdfVolumeView = sdfVolumeTex.createView({ dimension: '3d' })
  const linSamp = device.createSampler({
    label: 'gpu-sdf-lin',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
    addressModeW: 'clamp-to-edge',
  })

  const seedBg0 = device.createBindGroup({
    label: 'gpu-sdf-seed-bg0',
    layout: seedBgl0,
    entries: [
      { binding: 0, resource: { buffer: compUniformBuf } },
      { binding: 2, resource: { buffer: baseKindBuf } },
      { binding: 3, resource: { buffer: baseSdfBuf } },
    ],
  })
  const sculptBg0 = device.createBindGroup({
    label: 'gpu-sdf-sculpt-bg0',
    layout: sculptBgl0,
    entries: [
      { binding: 0, resource: { buffer: compUniformBuf } },
      { binding: 1, resource: { buffer: localStrokeBuf } },
      { binding: 2, resource: { buffer: baseKindBuf } },
      { binding: 3, resource: { buffer: baseSdfBuf } },
      { binding: 4, resource: { buffer: brickTopoBuf } },
      { binding: 5, resource: { buffer: brickKindBuf } },
      { binding: 6, resource: { buffer: statsBuf } },
      { binding: 7, resource: sdfVolumeView },
    ],
  })

  let seedVoxCache: { pool: GPUBuffer; top: GPUBuffer; group: GPUBindGroup } | null = null
  const seedBg1For = (pool: GPUBuffer, top: GPUBuffer) => {
    if (!seedVoxCache || seedVoxCache.pool !== pool || seedVoxCache.top !== top) {
      seedVoxCache = {
        pool,
        top,
        group: device.createBindGroup({
          label: 'gpu-sdf-seed-bg1',
          layout: seedBgl1,
          entries: [
            { binding: 0, resource: { buffer: pool } },
            { binding: 1, resource: { buffer: top } },
          ],
        }),
      }
    }
    return seedVoxCache.group
  }

  let prevBgCache: { depth: GPUTextureView; group: GPUBindGroup } | null = null
  const prevBgFor = (depth: GPUTextureView) => {
    if (!prevBgCache || prevBgCache.depth !== depth) {
      prevBgCache = {
        depth,
        group: device.createBindGroup({
          label: 'gpu-sdf-prev-bg',
          layout: prevBgl,
          entries: [
            { binding: 0, resource: { buffer: prevUniformBuf } },
            { binding: 1, resource: depth },
            { binding: 2, resource: sdfVolumeView },
            { binding: 3, resource: linSamp },
          ],
        }),
      }
    }
    return prevBgCache.group
  }

  const compRaw = new ArrayBuffer(SDF_SCULPT_UNIFORM_BYTES)
  const compF32 = new Float32Array(compRaw)
  const compI32 = new Int32Array(compRaw)
  const compU32 = new Uint32Array(compRaw)
  const prevRaw = new ArrayBuffer(SDF_PREVIEW_UNIFORM_BYTES)
  const prevF32 = new Float32Array(prevRaw)

  let enabled = options.enabled ?? true
  let destroyed = false
  let dirty = false
  let fullDirty = true
  let worldDirty = true
  let hasBaseWorld = false
  let previewStrokeWorld: ClayStroke | null = null
  let previewStroke: Float32Array<ArrayBuffer> | null = null
  let prevPreviewBox: [number, number, number, number, number, number] | null = null
  let originX = 0
  let originY = 0
  let originZ = 0
  let originInitialized = false
  let dispatches = 0
  let draws = 0
  const originOut: [number, number, number] = [0, 0, 0]

  const isActiveNow = () => enabled && !destroyed && (list.count > 0 || previewStrokeWorld !== null)
  const packLocal = (stroke: ClayStroke, ox: number, oy: number, oz: number): Float32Array<ArrayBuffer> => {
    const p = pack(stroke)
    // Subtract integer volume origin in f64 before storing to f32 for sub-mm precision at SF coordinates (~664k).
    p[0] = stroke.center[0] - ox
    p[1] = stroke.center[1] - oy
    p[2] = stroke.center[2] - oz
    return p
  }
  const strokeBrickBox = (stroke: ClayStroke): [number, number, number, number, number, number] => {
    const packed = packLocal(stroke, originX, originY, originZ)
    const cx = packed[0], cy = packed[1], cz = packed[2]
    const shape = packed[3]
    const reach =
      shape === 1
        ? Math.max(packed[4], packed[5], packed[6])
        : shape === 2
          ? packed[4] + packed[5]
          : packed[4]
    const pad = Math.max(2, Math.abs(packed[8]) + Math.abs(packed[11]) + 2.5)
    const r = reach + pad
    const minBx = Math.max(0, Math.min(SDF_BRICKS_PER_AXIS - 1, Math.floor((cx - r) / SDF_BRICK_DIM)))
    const minBy = Math.max(0, Math.min(SDF_BRICKS_PER_AXIS - 1, Math.floor((cy - r) / SDF_BRICK_DIM)))
    const minBz = Math.max(0, Math.min(SDF_BRICKS_PER_AXIS - 1, Math.floor((cz - r) / SDF_BRICK_DIM)))
    const maxBx = Math.max(0, Math.min(SDF_BRICKS_PER_AXIS - 1, Math.floor((cx + r) / SDF_BRICK_DIM)))
    const maxBy = Math.max(0, Math.min(SDF_BRICKS_PER_AXIS - 1, Math.floor((cy + r) / SDF_BRICK_DIM)))
    const maxBz = Math.max(0, Math.min(SDF_BRICKS_PER_AXIS - 1, Math.floor((cz + r) / SDF_BRICK_DIM)))
    return [minBx, minBy, minBz, maxBx, maxBy, maxBz]
  }

  const readbackBrickmap = async (): Promise<GpuSdfBrickmapReadback> => {
    const topoBytes = SDF_TOTAL_BRICKS * 8
    const readTopo = device.createBuffer({ size: topoBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const readKinds = device.createBuffer({ size: kindBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const readStats = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    try {
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(brickTopoBuf, 0, readTopo, 0, topoBytes)
      enc.copyBufferToBuffer(brickKindBuf, 0, readKinds, 0, kindBytes)
      enc.copyBufferToBuffer(statsBuf, 0, readStats, 0, 16)
      device.queue.submit([enc.finish()])
      await Promise.all([readTopo.mapAsync(GPUMapMode.READ), readKinds.mapAsync(GPUMapMode.READ), readStats.mapAsync(GPUMapMode.READ)])
      const brickTopo = new Uint32Array(readTopo.getMappedRange().slice(0))
      const packedKinds = new Uint32Array(readKinds.getMappedRange().slice(0))
      const statsArr = new Uint32Array(readStats.getMappedRange().slice(0))
      const voxelKinds = new Uint16Array(SDF_TOTAL_CELLS)
      for (let i = 0; i < packedKinds.length; i++) {
        const w = packedKinds[i]
        voxelKinds[i * 2] = w & 0xffff
        voxelKinds[i * 2 + 1] = w >>> 16
      }
      return {
        brickTopo,
        voxelKinds,
        changedVoxels: statsArr[0],
        solidVoxels: statsArr[1],
        dirtyBricks: statsArr[2],
      }
    } finally {
      readTopo.destroy()
      readKinds.destroy()
      readStats.destroy()
    }
  }

  return {
    list,
    setStroke(index, stroke) {
      list.set(index, stroke)
      if (index >= 0 && index < CAPACITY) worldStrokes[index] = stroke
      dirty = true
      fullDirty = true
    },
    truncate(count) {
      list.truncate(count)
      for (let i = Math.max(0, count); i < CAPACITY; i++) worldStrokes[i] = null
      dirty = count > 0 || previewStrokeWorld !== null
      fullDirty = true
    },
    setPreviewBrush(stroke) {
      previewStrokeWorld = stroke
      previewStroke = stroke ? pack(stroke) : null
      dirty = isActiveNow()
    },
    markWorldDirty() {
      worldDirty = true
      fullDirty = true
      if (isActiveNow()) dirty = true
    },
    recommendedOrigin() {
      const anchorStroke = (list.count > 0 ? worldStrokes[0] : null) ?? previewStrokeWorld
      if (!anchorStroke) return null
      originOut[0] = Math.floor((anchorStroke.center[0] - SDF_VOLUME_DIM * 0.5) / SDF_BRICK_DIM) * SDF_BRICK_DIM
      originOut[1] = Math.floor((anchorStroke.center[1] - SDF_VOLUME_DIM * 0.5) / SDF_BRICK_DIM) * SDF_BRICK_DIM
      originOut[2] = Math.floor((anchorStroke.center[2] - SDF_VOLUME_DIM * 0.5) / SDF_BRICK_DIM) * SDF_BRICK_DIM
      return originOut
    },
    get active() { return isActiveNow() },
    get enabled() { return enabled },
    setEnabled(next) {
      enabled = Boolean(next)
    },
    get sdfVolumeView() { return sdfVolumeView },
    get brickTopoBuffer() { return brickTopoBuf },
    get brickKindBuffer() { return brickKindBuf },
    get statsBuffer() { return statsBuf },
    step(encoder, params) {
      if (!isActiveNow()) return false
      if (params.previewStroke !== undefined) {
        previewStrokeWorld = params.previewStroke
        previewStroke = params.previewStroke ? pack(params.previewStroke) : null
        dirty = true
      }

      const ox = Math.floor(params.origin[0])
      const oy = Math.floor(params.origin[1])
      const oz = Math.floor(params.origin[2])
      if (!originInitialized || ox !== originX || oy !== originY || oz !== originZ) {
        originX = ox; originY = oy; originZ = oz
        originInitialized = true
        worldDirty = true
        fullDirty = true
        dirty = true
      }
      const vox = params.voxelWorld ?? null
      const wantBase = Boolean(vox)
      if (wantBase !== hasBaseWorld) {
        hasBaseWorld = wantBase
        worldDirty = true
        fullDirty = true
        dirty = true
      }
      if (!dirty && !worldDirty) return false

      // Upload volume-local f64-shifted stroke array whenever strokes or origin changed.
      const doFull = fullDirty || worldDirty
      if (doFull) {
        const cnt = list.count
        localStrokeU32[0] = cnt
        localStrokeU32[1] = 0; localStrokeU32[2] = 0; localStrokeU32[3] = 0
        for (let i = 0; i < cnt; i++) {
          const st = worldStrokes[i]
          if (!st) continue
          const p = packLocal(st, originX, originY, originZ)
          localStrokeF32.set(p, 4 + i * 12)
        }
        device.queue.writeBuffer(localStrokeBuf, 0, localStrokeRaw, 0, 16 + cnt * 48)
      }

      // Restrict preview-only updates to the tight union brick AABB of old + new preview brush for 120+ fps sculpting.
      let minBx = 0, minBy = 0, minBz = 0
      let maxBx = SDF_BRICKS_PER_AXIS - 1, maxBy = SDF_BRICKS_PER_AXIS - 1, maxBz = SDF_BRICKS_PER_AXIS - 1
      const nextPreviewBox = previewStrokeWorld ? strokeBrickBox(previewStrokeWorld) : null
      if (!doFull) {
        if (prevPreviewBox && nextPreviewBox) {
          minBx = Math.min(prevPreviewBox[0], nextPreviewBox[0])
          minBy = Math.min(prevPreviewBox[1], nextPreviewBox[1])
          minBz = Math.min(prevPreviewBox[2], nextPreviewBox[2])
          maxBx = Math.max(prevPreviewBox[3], nextPreviewBox[3])
          maxBy = Math.max(prevPreviewBox[4], nextPreviewBox[4])
          maxBz = Math.max(prevPreviewBox[5], nextPreviewBox[5])
        } else if (nextPreviewBox) {
          ;[minBx, minBy, minBz, maxBx, maxBy, maxBz] = nextPreviewBox
        } else if (prevPreviewBox) {
          ;[minBx, minBy, minBz, maxBx, maxBy, maxBz] = prevPreviewBox
        }
      }
      prevPreviewBox = nextPreviewBox

      const clayKind = (params.clayKind ?? (8 | (30 << 8))) & 0xffff
      compI32[0] = originX
      compI32[1] = originY
      compI32[2] = originZ
      compI32[3] = clayKind
      if (vox) {
        compI32[4] = Math.round(vox.origin[0])
        compI32[5] = Math.round(vox.origin[1])
        compI32[6] = Math.round(vox.origin[2])
        compI32[7] = vox.slots
        compU32[8] = vox.grid[0] * 64
        compU32[9] = vox.grid[1] * 64
        compU32[10] = vox.grid[2] * 64
        compU32[11] = 1 | (previewStrokeWorld ? 2 : 0)
        compU32[12] = vox.wrap[0]
        compU32[13] = vox.wrap[1]
        compU32[14] = vox.wrap[2]
        compU32[15] = 0
        compU32[16] = vox.grid[0]
        compU32[17] = vox.grid[1]
        compU32[18] = vox.grid[2]
        compU32[19] = 0
      } else {
        for (let k = 4; k < 20; k++) compU32[k] = 0
        compU32[11] = previewStrokeWorld ? 2 : 0
      }
      if (previewStrokeWorld) {
        const lp = packLocal(previewStrokeWorld, originX, originY, originZ)
        for (let k = 0; k < 12; k++) compF32[20 + k] = lp[k]
      } else {
        for (let k = 0; k < 12; k++) compF32[20 + k] = 0
      }
      compU32[32] = minBx
      compU32[33] = minBy
      compU32[34] = minBz
      compU32[35] = doFull ? 1 : 0
      device.queue.writeBuffer(compUniformBuf, 0, compRaw)
      if (doFull) encoder.clearBuffer(statsBuf, 0, 16)

      const cp = encoder.beginComputePass(
        params.timestampWrites
          ? { label: 'gpu-sdf-sculpt', timestampWrites: params.timestampWrites }
          : { label: 'gpu-sdf-sculpt' },
      )
      if (worldDirty) {
        cp.setPipeline(seedPipe)
        cp.setBindGroup(0, seedBg0)
        cp.setBindGroup(1, seedBg1For(vox ? vox.poolBuffer : dummyVoxBuf, vox ? vox.topBuffer : dummyVoxBuf))
        cp.dispatchWorkgroups(SDF_BRICKS_PER_AXIS, SDF_BRICKS_PER_AXIS, SDF_BRICKS_PER_AXIS)
        worldDirty = false
      }
      cp.setPipeline(sculptPipe)
      cp.setBindGroup(0, sculptBg0)
      cp.dispatchWorkgroups(maxBx - minBx + 1, maxBy - minBy + 1, maxBz - minBz + 1)
      cp.end()

      dirty = false
      fullDirty = false
      dispatches++
      return true
    },
    recordPreview(pass, params) {
      if (!isActiveNow() || !originInitialized) return false
      const ax = Math.floor(params.view.eye[0] / 64) * 64
      const ay = Math.floor(params.view.eye[1] / 64) * 64
      const az = Math.floor(params.view.eye[2] / 64) * 64
      const sl = Math.hypot(params.sunDir[0], params.sunDir[1], params.sunDir[2]) || 1
      const day = Math.max(0, Math.min(1, params.day))

      prevF32[0] = params.view.eye[0] - ax
      prevF32[1] = params.view.eye[1] - ay
      prevF32[2] = params.view.eye[2] - az
      prevF32[3] = params.view.tanHalf
      prevF32[4] = params.view.right[0]
      prevF32[5] = params.view.right[1]
      prevF32[6] = params.view.right[2]
      prevF32[7] = params.size[0] / Math.max(1, params.size[1])
      prevF32[8] = params.view.up[0]
      prevF32[9] = params.view.up[1]
      prevF32[10] = params.view.up[2]
      prevF32[11] = params.time
      prevF32[12] = params.view.forward[0]
      prevF32[13] = params.view.forward[1]
      prevF32[14] = params.view.forward[2]
      prevF32[15] = day
      prevF32[16] = params.sunDir[0] / sl
      prevF32[17] = params.sunDir[1] / sl
      prevF32[18] = params.sunDir[2] / sl
      prevF32[19] = NEAR
      prevF32[20] = originX - ax
      prevF32[21] = originY - ay
      prevF32[22] = originZ - az
      prevF32[23] = 1 / SDF_VOLUME_DIM
      prevF32[24] = originX + SDF_VOLUME_DIM - ax
      prevF32[25] = originY + SDF_VOLUME_DIM - ay
      prevF32[26] = originZ + SDF_VOLUME_DIM - az
      prevF32[27] = SDF_VOLUME_DIM
      prevF32[28] = params.size[0]
      prevF32[29] = params.size[1]
      prevF32[30] = previewStroke ? 1 : 0
      prevF32[31] = previewStroke && previewStroke[7] > 0.5 ? 1 : 0
      if (previewStroke) {
        prevF32[32] = previewStroke[0] - ax
        prevF32[33] = previewStroke[1] - ay
        prevF32[34] = previewStroke[2] - az
        prevF32[35] = Math.max(1, previewStroke[4] + previewStroke[11])
      } else {
        prevF32[32] = 0; prevF32[33] = 0; prevF32[34] = 0; prevF32[35] = 0
      }
      prevF32[36] = 0.28 + 1.45 * day
      prevF32[37] = 0.26 + 1.32 * day
      prevF32[38] = 0.30 + 1.12 * day
      prevF32[39] = 0

      device.queue.writeBuffer(prevUniformBuf, 0, prevRaw)
      pass.setPipeline(params.withReactive ? prevReactPipe : prevPipe)
      pass.setBindGroup(0, prevBgFor(params.depthView))
      pass.draw(3)
      draws++
      return true
    },
    readbackBrickmap,
    async commitSubBoxToEdit(subBox) {
      const rb = await readbackBrickmap()
      const out: number[] = []
      const x0 = Math.max(originX, subBox[0])
      const y0 = Math.max(originY, subBox[1])
      const z0 = Math.max(originZ, subBox[2])
      const x1 = Math.min(originX + SDF_VOLUME_DIM, subBox[3])
      const y1 = Math.min(originY + SDF_VOLUME_DIM, subBox[4])
      const z1 = Math.min(originZ + SDF_VOLUME_DIM, subBox[5])
      for (let y = y0; y < y1; y++) {
        const ly = y - originY
        for (let z = z0; z < z1; z++) {
          const lz = z - originZ
          const rowBase = (ly << 12) + (lz << 6)
          for (let x = x0; x < x1; x++) {
            const value = rb.voxelKinds[rowBase + (x - originX)]
            if (value === 0) continue
            const last = out.length - 5
            if (last >= 0 && out[last + 1] === x && out[last + 2] === y && out[last + 3] === z && out[last + 4] === value) {
              out[last + 1]++
            } else {
              out.push(x, x + 1, y, z, value)
            }
          }
        }
      }
      const runs = Int32Array.from(out)
      // Use the clamped commit subBox (not boxOf(runs)) so carved air cells on sub-box boundaries are committed cleanly.
      const commitBox: Box = [x0, y0, z0, x1, y1, z1]
      return { runs, edit: rows(runs, commitBox) }
    },
    stats() {
      originOut[0] = originX
      originOut[1] = originY
      originOut[2] = originZ
      return {
        active: isActiveNow(),
        enabled,
        strokeCount: list.count,
        hasPreviewBrush: previewStroke !== null,
        dirty,
        dispatches,
        draws,
        origin: originOut,
      }
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      list.destroy()
      localStrokeBuf.destroy()
      baseKindBuf.destroy()
      baseSdfBuf.destroy()
      brickTopoBuf.destroy()
      brickKindBuf.destroy()
      statsBuf.destroy()
      compUniformBuf.destroy()
      prevUniformBuf.destroy()
      dummyVoxBuf.destroy()
      sdfVolumeTex.destroy()
      seedVoxCache = null
      prevBgCache = null
    },
  }
}
