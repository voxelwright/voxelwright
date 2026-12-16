// Shared 64-byte (`16 x u32`, 16-byte aligned) Dynamic Sparse Brick Volume (SBV) GPU/host contract (#1776).
//
// Pinned identically to the parallel Rust physics output in `engine/core/src/bodies/` (#1777) so Phase 4C
// wires straight in with zero repacking:
//   Word  0: body_id: u32
//   Word  1: region_handle: u32
//   Word  2: pool_root: u32 (paged brick-pool word address, 0 = empty, bit 31 = uniform Kind)
//   Word  3: flags_lod: u32 (bits 0..3 = LOD 0..15, bits 4..31 = flags)
//   Words 4..6: pos_x, pos_y, pos_z: f32 (world position in metres)
//   Word  7: voxel_scale: f32 (cell size in metres, e.g. 0.1 for 10 cm world cells)
//   Words 8..11: quat_x, quat_y, quat_z, quat_w: f32 (unit quaternion)
//   Words 12..14: local_origin_x, local_origin_y, local_origin_z: i32 (local brick-grid origin in voxels)
//   Word 15: extents_packed: u32 (`(ext_x & 0x3ff) | ((ext_y & 0x3ff) << 10) | ((ext_z & 0x3ff) << 20)`)

import { palette } from './palette.ts'

/** Binary ABI version for `DynamicSbvDesc`. Bump on any incompatible field change. */
export const DYNAMIC_SBV_DESC_VERSION = 1
/** Exact byte size of one `DynamicSbvDesc` record (16-byte aligned). */
export const DYNAMIC_SBV_DESC_BYTES = 64
/** Exact 32-bit word count of one `DynamicSbvDesc` record. */
export const DYNAMIC_SBV_DESC_WORDS = 16

/** Exact 32-bit word offsets matching the pinned 64-byte ABI contract. */
export const SBV_WORD_BODY_ID = 0
export const SBV_WORD_REGION_HANDLE = 1
export const SBV_WORD_POOL_ROOT = 2
export const SBV_WORD_FLAGS_LOD = 3
export const SBV_WORD_POS_X = 4
export const SBV_WORD_POS_Y = 5
export const SBV_WORD_POS_Z = 6
export const SBV_WORD_VOXEL_SCALE = 7
export const SBV_WORD_QUAT_X = 8
export const SBV_WORD_QUAT_Y = 9
export const SBV_WORD_QUAT_Z = 10
export const SBV_WORD_QUAT_W = 11
export const SBV_WORD_LOCAL_ORIGIN_X = 12
export const SBV_WORD_LOCAL_ORIGIN_Y = 13
export const SBV_WORD_LOCAL_ORIGIN_Z = 14
export const SBV_WORD_EXTENTS_PACKED = 15

export const DYNAMIC_SBV_LOD_MASK = 0x0f
export const DYNAMIC_SBV_FLAGS_MASK = 0xfffffff0
export const DYNAMIC_SBV_EXTENT_MASK = 0x3ff
export const DYNAMIC_SBV_MAX_LOD = 3
export const DYNAMIC_SBV_MAX_ACTIVE = 256
export const DYNAMIC_SBV_CELLS_PER_METRE = 10

/** Flag bits packed in `flags_lod` bits 4..31. */
export const DYNAMIC_SBV_FLAGS = {
  /** Volume is active and eligible for culling and rendering. */
  ACTIVE: 1 << 4,
  /** Volume casts moving raytraced shadows into `sun.ts` sun maps (sampled by polygon cars and world). */
  CAST_SHADOW: 1 << 5,
  /** Volume was demoted to coarser brick LOD due to GPU paged brick-pool pressure. */
  COARSE_PRESSURE: 1 << 6,
  /** Volume teleported or spawned this frame; emit `(2, 2)` TAA velocity sentinel for 1 frame. */
  TELEPORTED: 1 << 7,
  /** Volume contains translucent/glass voxels. */
  TRANSLUCENT: 1 << 8,
} as const

/** High-level TypeScript input matching the 64-byte `DynamicSbvDesc` ABI. */
export interface DynamicSbvInput {
  readonly bodyId: number
  readonly regionHandle: number
  readonly poolRoot: number
  readonly lod?: number
  readonly flags?: number
  /** World position in metres (f64 preserved on CPU for anchor-relative subtraction at SF scale). */
  readonly posMetres: readonly [number, number, number]
  /** Cell size in metres (defaults to `0.1`, i.e. 10 cm world cells). */
  readonly voxelScale?: number
  /** Unit quaternion `[x, y, z, w]` rotating local brick-grid coordinates into world space. */
  readonly quat: readonly [number, number, number, number]
  /** Signed local brick-grid origin offset in local voxels relative to body COM (`posMetres`). */
  readonly localOrigin: readonly [number, number, number]
  /** Local brick-grid voxel extents `[extX, extY, extZ]`, each `1..1023` (1..64 for a single 64^3 paged directory). */
  readonly extents: readonly [number, number, number]
}

/** Unpacked view of one 64-byte `DynamicSbvDesc` record. */
export interface DynamicSbvUnpacked {
  readonly bodyId: number
  readonly regionHandle: number
  readonly poolRoot: number
  readonly lod: number
  readonly flags: number
  readonly posMetres: [number, number, number]
  readonly voxelScale: number
  readonly quat: [number, number, number, number]
  readonly localOrigin: [number, number, number]
  readonly extents: [number, number, number]
}

export function packFlagsLod(flags: number, lod: number): number {
  const clampedLod = Math.max(0, Math.min(15, lod | 0))
  return ((flags & DYNAMIC_SBV_FLAGS_MASK) | (clampedLod & DYNAMIC_SBV_LOD_MASK)) >>> 0
}

export function unpackLod(flagsLod: number): number {
  return flagsLod & DYNAMIC_SBV_LOD_MASK
}

export function unpackFlags(flagsLod: number): number {
  return (flagsLod & DYNAMIC_SBV_FLAGS_MASK) >>> 0
}

export function packExtents(extX: number, extY: number, extZ: number): number {
  const x = Math.max(0, Math.min(DYNAMIC_SBV_EXTENT_MASK, extX | 0))
  const y = Math.max(0, Math.min(DYNAMIC_SBV_EXTENT_MASK, extY | 0))
  const z = Math.max(0, Math.min(DYNAMIC_SBV_EXTENT_MASK, extZ | 0))
  return ((x & 0x3ff) | ((y & 0x3ff) << 10) | ((z & 0x3ff) << 20)) >>> 0
}

export function unpackExtents(packed: number, out: [number, number, number] = [0, 0, 0]): [number, number, number] {
  out[0] = packed & 0x3ff
  out[1] = (packed >>> 10) & 0x3ff
  out[2] = (packed >>> 20) & 0x3ff
  return out
}

/**
 * Writes one `DynamicSbvInput` into a 64-byte-strided `ArrayBuffer` (through pre-allocated typed views
 * for zero steady-state GC) at descriptor index `index`.
 */
export function packDynamicSbvDesc(
  input: DynamicSbvInput,
  u32: Uint32Array,
  f32: Float32Array,
  i32: Int32Array,
  index = 0,
): void {
  const o = index * DYNAMIC_SBV_DESC_WORDS
  const qx = input.quat[0]
  const qy = input.quat[1]
  const qz = input.quat[2]
  const qw = input.quat[3]
  const qLen = Math.hypot(qx, qy, qz, qw)
  const invQ = qLen > 1e-6 ? 1 / qLen : 0
  const flags = input.flags ?? (DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW)
  const lod = input.lod ?? 0

  u32[o + SBV_WORD_BODY_ID] = input.bodyId >>> 0
  u32[o + SBV_WORD_REGION_HANDLE] = input.regionHandle >>> 0
  u32[o + SBV_WORD_POOL_ROOT] = input.poolRoot >>> 0
  u32[o + SBV_WORD_FLAGS_LOD] = packFlagsLod(flags, lod)
  f32[o + SBV_WORD_POS_X] = input.posMetres[0]
  f32[o + SBV_WORD_POS_Y] = input.posMetres[1]
  f32[o + SBV_WORD_POS_Z] = input.posMetres[2]
  f32[o + SBV_WORD_VOXEL_SCALE] = input.voxelScale ?? 0.1
  f32[o + SBV_WORD_QUAT_X] = invQ > 0 ? qx * invQ : 0
  f32[o + SBV_WORD_QUAT_Y] = invQ > 0 ? qy * invQ : 0
  f32[o + SBV_WORD_QUAT_Z] = invQ > 0 ? qz * invQ : 0
  f32[o + SBV_WORD_QUAT_W] = invQ > 0 ? qw * invQ : 1
  i32[o + SBV_WORD_LOCAL_ORIGIN_X] = input.localOrigin[0] | 0
  i32[o + SBV_WORD_LOCAL_ORIGIN_Y] = input.localOrigin[1] | 0
  i32[o + SBV_WORD_LOCAL_ORIGIN_Z] = input.localOrigin[2] | 0
  u32[o + SBV_WORD_EXTENTS_PACKED] = packExtents(input.extents[0], input.extents[1], input.extents[2])
}

/** Unpacks one 64-byte `DynamicSbvDesc` record from typed views over the same `ArrayBuffer`. */
export function unpackDynamicSbvDesc(
  u32: Uint32Array,
  f32: Float32Array,
  i32: Int32Array,
  index = 0,
): DynamicSbvUnpacked {
  const o = index * DYNAMIC_SBV_DESC_WORDS
  const flagsLod = u32[o + SBV_WORD_FLAGS_LOD]
  const extents: [number, number, number] = [0, 0, 0]
  unpackExtents(u32[o + SBV_WORD_EXTENTS_PACKED], extents)
  return {
    bodyId: u32[o + SBV_WORD_BODY_ID] >>> 0,
    regionHandle: u32[o + SBV_WORD_REGION_HANDLE] >>> 0,
    poolRoot: u32[o + SBV_WORD_POOL_ROOT] >>> 0,
    lod: unpackLod(flagsLod),
    flags: unpackFlags(flagsLod),
    posMetres: [f32[o + SBV_WORD_POS_X], f32[o + SBV_WORD_POS_Y], f32[o + SBV_WORD_POS_Z]],
    voxelScale: f32[o + SBV_WORD_VOXEL_SCALE],
    quat: [f32[o + SBV_WORD_QUAT_X], f32[o + SBV_WORD_QUAT_Y], f32[o + SBV_WORD_QUAT_Z], f32[o + SBV_WORD_QUAT_W]],
    localOrigin: [i32[o + SBV_WORD_LOCAL_ORIGIN_X], i32[o + SBV_WORD_LOCAL_ORIGIN_Y], i32[o + SBV_WORD_LOCAL_ORIGIN_Z]],
    extents,
  }
}

/**
 * Exact 64-byte (`16 x u32`) WGSL struct definition matching `DynamicSbvDesc` byte-for-byte.
 * Uses scalar fields so WGSL alignment/stride is guaranteed to be exactly 64 bytes with zero padding.
 */
export const DYNAMIC_SBV_DESC_WGSL = /* wgsl */ `
const SBV_FLAG_ACTIVE: u32 = 16u;
const SBV_FLAG_CAST_SHADOW: u32 = 32u;
const SBV_FLAG_COARSE_PRESSURE: u32 = 64u;
const SBV_FLAG_TELEPORTED: u32 = 128u;
const SBV_FLAG_TRANSLUCENT: u32 = 256u;
const SBV_LOD_MASK: u32 = 15u;

struct DynamicSbvDesc {
  body_id: u32,
  region_handle: u32,
  pool_root: u32,
  flags_lod: u32,
  pos_x: f32,
  pos_y: f32,
  pos_z: f32,
  voxel_scale: f32,
  quat_x: f32,
  quat_y: f32,
  quat_z: f32,
  quat_w: f32,
  local_origin_x: i32,
  local_origin_y: i32,
  local_origin_z: i32,
  extents_packed: u32,
}

fn sbvExtents(desc: DynamicSbvDesc) -> vec3u {
  let p = desc.extents_packed;
  return vec3u(p & 0x3ffu, (p >> 10u) & 0x3ffu, (p >> 20u) & 0x3ffu);
}

fn sbvLocalOrigin(desc: DynamicSbvDesc) -> vec3i {
  return vec3i(desc.local_origin_x, desc.local_origin_y, desc.local_origin_z);
}

fn sbvQuat(desc: DynamicSbvDesc) -> vec4f {
  return vec4f(desc.quat_x, desc.quat_y, desc.quat_z, desc.quat_w);
}

fn sbvQuatRotate(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

fn sbvQuatRotateInv(q: vec4f, v: vec3f) -> vec3f {
  let qInv = vec4f(-q.xyz, q.w);
  let t = 2.0 * cross(qInv.xyz, v);
  return v + qInv.w * t + cross(qInv.xyz, t);
}
`

/** Computes tight world-space AABB `[minX, minY, minZ, maxX, maxY, maxZ]` in 10 cm world cells (f64 precision). */
export function sbvWorldBoundsCells(
  posMetres: readonly [number, number, number],
  voxelScale: number,
  quat: readonly [number, number, number, number],
  localOrigin: readonly [number, number, number],
  extents: readonly [number, number, number],
  out: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0],
): [number, number, number, number, number, number] {
  const cellScale = voxelScale * DYNAMIC_SBV_CELLS_PER_METRE
  const qx = quat[0], qy = quat[1], qz = quat[2], qw = quat[3]
  const qLen = Math.hypot(qx, qy, qz, qw)
  const inv = qLen > 1e-6 ? 1 / qLen : 0
  const x = inv > 0 ? qx * inv : 0
  const y = inv > 0 ? qy * inv : 0
  const z = inv > 0 ? qz * inv : 0
  const w = inv > 0 ? qw * inv : 1

  // Rotation matrix columns from unit quaternion (x, y, z, w).
  const xx = x * x, yy = y * y, zz = z * z
  const xy = x * y, xz = x * z, yz = y * z
  const wx = w * x, wy = w * y, wz = w * z
  const m00 = 1 - 2 * (yy + zz), m01 = 2 * (xy - wz), m02 = 2 * (xz + wy)
  const m10 = 2 * (xy + wz), m11 = 1 - 2 * (xx + zz), m12 = 2 * (yz - wx)
  const m20 = 2 * (xz - wy), m21 = 2 * (yz + wx), m22 = 1 - 2 * (xx + yy)

  // Local OBB center & half-extents in world cells.
  const hx = extents[0] * 0.5 * cellScale
  const hy = extents[1] * 0.5 * cellScale
  const hz = extents[2] * 0.5 * cellScale
  const lcx = (localOrigin[0] + extents[0] * 0.5) * cellScale
  const lcy = (localOrigin[1] + extents[1] * 0.5) * cellScale
  const lcz = (localOrigin[2] + extents[2] * 0.5) * cellScale

  const wcx = posMetres[0] * DYNAMIC_SBV_CELLS_PER_METRE + m00 * lcx + m01 * lcy + m02 * lcz
  const wcy = posMetres[1] * DYNAMIC_SBV_CELLS_PER_METRE + m10 * lcx + m11 * lcy + m12 * lcz
  const wcz = posMetres[2] * DYNAMIC_SBV_CELLS_PER_METRE + m20 * lcx + m21 * lcy + m22 * lcz

  const rx = Math.abs(m00) * hx + Math.abs(m01) * hy + Math.abs(m02) * hz
  const ry = Math.abs(m10) * hx + Math.abs(m11) * hy + Math.abs(m12) * hz
  const rz = Math.abs(m20) * hx + Math.abs(m21) * hy + Math.abs(m22) * hz

  out[0] = wcx - rx
  out[1] = wcy - ry
  out[2] = wcz - rz
  out[3] = wcx + rx
  out[4] = wcy + ry
  out[5] = wcz + rz
  return out
}

/** GPU brick-pool pressure tier driving coarse Dynamic SBV LOD fallback on constrained/phone tiers. */
export type DynamicSbvPressureLevel = 'normal' | 'elevated' | 'critical'

export interface DynamicSbvPressurePolicy {
  readonly poolUsageRatio: number
  readonly constrained: boolean
  readonly activeCount: number
  readonly distanceCells: number
  readonly baseLod: number
}

export interface DynamicSbvLodDecision {
  readonly effectiveLod: number
  readonly pressureLevel: DynamicSbvPressureLevel
  readonly demotedByPressure: boolean
}

/**
 * Computes effective brick LOD (`0` = 1x1x1 voxel HDDA, `1` = 2x2x2 sub-brick, `2` = 4x4x4 brick,
 * `3` = 16x16x16 mid proxy) under GPU paged brick-pool pressure without allocating or OOMing.
 */
export function evaluateDynamicSbvLod(
  policy: DynamicSbvPressurePolicy,
  out: { -readonly [K in keyof DynamicSbvLodDecision]: DynamicSbvLodDecision[K] } =
    { effectiveLod: 0, pressureLevel: 'normal', demotedByPressure: false },
): DynamicSbvLodDecision {
  const usage = Math.max(0, Math.min(1, Number.isFinite(policy.poolUsageRatio) ? policy.poolUsageRatio : 0))
  const warnAt = policy.constrained ? 0.72 : 0.85
  const critAt = policy.constrained ? 0.88 : 0.94
  const countCap = policy.constrained ? 24 : 96

  let pressureLevel: DynamicSbvPressureLevel = 'normal'
  if (usage >= critAt || policy.activeCount > countCap * 2) pressureLevel = 'critical'
  else if (usage >= warnAt || policy.activeCount > countCap) pressureLevel = 'elevated'

  // Baseline distance-driven LOD (in 10 cm world cells: 45 m -> LOD 1, 110 m -> LOD 2, 240 m -> LOD 3).
  const dist = Math.max(0, policy.distanceCells)
  let distLod = 0
  if (dist > 2400) distLod = 3
  else if (dist > 1100) distLod = 2
  else if (dist > 450) distLod = 1

  let pressureMinLod = 0
  if (pressureLevel === 'elevated') {
    pressureMinLod = policy.constrained ? (dist > 200 ? 2 : 1) : 1
  } else if (pressureLevel === 'critical') {
    pressureMinLod = policy.constrained ? (dist > 120 ? 3 : 2) : (dist > 300 ? 3 : 2)
  }

  const requested = Math.max(0, Math.min(DYNAMIC_SBV_MAX_LOD, policy.baseLod | 0))
  const unpressured = Math.max(requested, distLod)
  const effectiveLod = Math.max(unpressured, pressureMinLod)
  out.effectiveLod = Math.min(DYNAMIC_SBV_MAX_LOD, effectiveLod)
  out.pressureLevel = pressureLevel
  out.demotedByPressure = effectiveLod > unpressured
  return out
}

/** Verifies the 64-byte `DynamicSbvDesc` binary ABI contract in-process (for tests and startup guards). */
export function validateDynamicSbvDescLayout(): { readonly ok: boolean; readonly error?: string } {
  const buf = new ArrayBuffer(DYNAMIC_SBV_DESC_BYTES)
  const u32 = new Uint32Array(buf)
  const f32 = new Float32Array(buf)
  const i32 = new Int32Array(buf)
  const sample: DynamicSbvInput = {
    bodyId: 0x12345678,
    regionHandle: 0x9abcdef0,
    poolRoot: 0x00024680,
    lod: 2,
    flags: DYNAMIC_SBV_FLAGS.ACTIVE | DYNAMIC_SBV_FLAGS.CAST_SHADOW | DYNAMIC_SBV_FLAGS.COARSE_PRESSURE,
    posMetres: [51642.25, 18.5, 66412.75],
    voxelScale: 0.1,
    quat: [0, 0.70710678, 0, 0.70710678],
    localOrigin: [-16, -8, -12],
    extents: [32, 16, 24],
  }
  packDynamicSbvDesc(sample, u32, f32, i32, 0)
  if (u32.byteLength !== 64 || u32.length !== 16) return { ok: false, error: 'descriptor byteLength != 64' }
  const out = unpackDynamicSbvDesc(u32, f32, i32, 0)
  if (out.bodyId !== sample.bodyId) return { ok: false, error: 'body_id mismatch' }
  if (out.regionHandle !== sample.regionHandle) return { ok: false, error: 'region_handle mismatch' }
  if (out.poolRoot !== sample.poolRoot) return { ok: false, error: 'pool_root mismatch' }
  if (out.lod !== 2 || out.flags !== sample.flags) return { ok: false, error: 'flags_lod mismatch' }
  if (Math.abs(out.posMetres[0] - sample.posMetres[0]) > 1e-2 || Math.abs(out.voxelScale - 0.1) > 1e-6) {
    return { ok: false, error: 'pos/voxel_scale mismatch' }
  }
  if (out.localOrigin[0] !== -16 || out.localOrigin[1] !== -8 || out.localOrigin[2] !== -12) {
    return { ok: false, error: 'local_origin signed i32 mismatch' }
  }
  if (out.extents[0] !== 32 || out.extents[1] !== 16 || out.extents[2] !== 24) {
    return { ok: false, error: 'extents_packed mismatch' }
  }
  return { ok: true }
}

// ── Unified 4^3 Paged Brick-Pool Synthetic Encoder (matches engine/core/src/paged/sector.rs & surface.rs) ──

const PAGED_PALETTE_WORDS = 16384 + 8192
const PAGED_ROOT_WORDS = 324
const PAGED_TABLES_OFF = 260
const PAGED_INDIRECT = 1 << 19
const PAGED_TAG = 0x40000000
const PAGED_UNIFORM = 0x80000000
const PAGED_TRANSLUCENT = 0x10000000

const MAT_ROUGHNESS = [
  1.0, 0.90, 0.88, 0.95, 0.85, 0.06, 0.92, 0.92,
  0.90, 0.78, 0.82, 0.05, 0.35, 0.88, 0.85, 0.10,
]
const MAT_METALLIC = [
  0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0.24, 0, 0, 0,
]

function linearToSrgb8(c: number): number {
  const clamped = Math.max(0, Math.min(1, c))
  const s = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055
  return Math.max(0, Math.min(255, Math.round(s * 255)))
}

function rgb565FromLinear(r: number, g: number, b: number): number {
  const r5 = (linearToSrgb8(r) >> 3) & 31
  const g6 = (linearToSrgb8(g) >> 2) & 63
  const b5 = (linearToSrgb8(b) >> 3) & 31
  return (r5 << 11) | (g6 << 5) | b5
}

/**
 * Builds the paged pool header palette inverse + uniform surface table (`pool[0..24576)`) matching
 * `engine/core/src/paged/surface.rs` so standalone synthetic Dynamic SBV pools decode identically to SF's live pool.
 */
export function initSyntheticPagedPoolHeader(pool: Uint32Array): number {
  if (pool.length < PAGED_PALETTE_WORDS + PAGED_ROOT_WORDS) {
    throw new Error('Synthetic paged pool buffer too small')
  }
  const pal = palette()
  // Map each palette index to its RGB565 entry in the 65536-byte inverse table (pool[0..16384)).
  pool.fill(0, 0, PAGED_PALETTE_WORDS)
  const pal565 = new Uint16Array(256)
  for (let i = 0; i < 256; i++) {
    const rgb = rgb565FromLinear(pal[i * 4], pal[i * 4 + 1], pal[i * 4 + 2])
    pal565[i] = rgb
    const w = rgb >> 2
    const shift = (rgb & 3) * 8
    pool[w] = (pool[w] & ~(0xff << shift)) | ((i & 0xff) << shift)
  }
  // Fill uniform surface lookup table at pool[16384..24576).
  for (let idx = 0; idx < 8192; idx++) {
    const mat = idx & 15
    const ci = (idx >> 4) & 255
    const polished = (idx >> 12) & 1
    const rgb = ci > 0 ? pal565[ci] : rgb565FromLinear(0.55, 0.52, 0.48)
    const rough = polished ? Math.min(MAT_ROUGHNESS[mat], 0.18) : MAT_ROUGHNESS[mat]
    const roughCode = Math.max(0, Math.min(15, Math.round(15 * Math.sqrt(rough))))
    const metCode = Math.max(0, Math.min(7, Math.round(7 * MAT_METALLIC[mat])))
    const emitCode = mat === 15 ? 7 : 0
    const translucent = mat === 11 || mat === 5 ? 1 : 0
    pool[16384 + idx] = (
      rgb
      | (mat << 16)
      | (roughCode << 20)
      | (metCode << 24)
      | (emitCode << 27)
      | (translucent << 31)
    ) >>> 0
  }
  return PAGED_PALETTE_WORDS
}

/** Encodes a single `Kind` into a 32-bit paged `SurfaceAttr` matching `paged-bricks-wgsl.ts`. */
export function encodePagedSurfaceAttr(kind: number, pool: Uint32Array): number {
  const i = (kind & 15) | ((kind >> 4) & 0xff0) | ((kind & 128) << 5)
  return (pool[16384 + i] | ((kind & 16) << 26)) >>> 0
}

/**
 * Encodes a dense voxel block `(extX, extY, extZ)` (each `1..64`) into the exact `4^3` unified paged
 * brick directory layout (`ROOT = 324` + 6-word brick records + tiered `AttrPool`: UNIFORM/PALETTE4/
 * PALETTE16/DIRECT/ENDPOINT) inside `pool` starting at `cursor`. Returns `{ poolRoot, nextCursor, brickCount }`.
 */
export function encodeSyntheticPagedSbv(
  pool: Uint32Array,
  cursor: number,
  extents: readonly [number, number, number],
  voxelAt: (x: number, y: number, z: number) => number,
  forceAttrMode?: 0 | 1 | 2 | 3 | 4,
): { readonly poolRoot: number; readonly nextCursor: number; readonly brickCount: number } {
  const ex = Math.max(1, Math.min(64, extents[0] | 0))
  const ey = Math.max(1, Math.min(64, extents[1] | 0))
  const ez = Math.max(1, Math.min(64, extents[2] | 0))

  // Align directory allocation to 4 words (16 bytes).
  const rootAddr = (cursor + 3) & ~3
  let next = rootAddr + PAGED_ROOT_WORDS
  if (next > pool.length) throw new Error('Synthetic paged pool overflow on directory')
  pool.fill(0, rootAddr, next)

  let rootLo = 0
  let rootHi = 0
  let rLoX = 15, rLoY = 15, rLoZ = 15
  let rHiX = 0, rHiY = 0, rHiZ = 0
  let rootRepKind = 0
  let midCount = 0
  let brickCount = 0

  const midWords = new Uint32Array(64 * 4)
  const midTables = new Uint32Array(64)

  for (let my = 0; my < 4; my++) {
    for (let mz = 0; mz < 4; mz++) {
      for (let mx = 0; mx < 4; mx++) {
        const mBit = mx + 4 * mz + 16 * my
        let midLo = 0
        let midHi = 0
        let mLoX = 15, mLoY = 15, mLoZ = 15
        let mHiX = 0, mHiY = 0, mHiZ = 0
        let midRepKind = 0
        const brickAddrs: number[] = []

        for (let by = 0; by < 4; by++) {
          for (let bz = 0; bz < 4; bz++) {
            for (let bx = 0; bx < 4; bx++) {
              const bBit = bx + 4 * bz + 16 * by
              let occLo = 0
              let occHi = 0
              let bLoX = 3, bLoY = 3, bLoZ = 3
              let bHiX = 0, bHiY = 0, bHiZ = 0
              let firstKind = 0
              let hasTrans = false
              const kinds = new Uint32Array(64)
              const attrs = new Uint32Array(64)
              const uniq = new Map<number, number>()
              const palList: number[] = []

              for (let cy = 0; cy < 4; cy++) {
                const wy = my * 16 + by * 4 + cy
                if (wy >= ey) continue
                for (let cz = 0; cz < 4; cz++) {
                  const wz = mz * 16 + bz * 4 + cz
                  if (wz >= ez) continue
                  for (let cx = 0; cx < 4; cx++) {
                    const wx = mx * 16 + bx * 4 + cx
                    if (wx >= ex) continue
                    const k = voxelAt(wx, wy, wz) & 0xffff
                    if (k === 0) continue
                    const bit = cx + 4 * cz + 16 * cy
                    if (bit < 32) occLo |= 1 << bit
                    else occHi |= 1 << (bit - 32)
                    if (cx < bLoX) bLoX = cx
                    if (cy < bLoY) bLoY = cy
                    if (cz < bLoZ) bLoZ = cz
                    if (cx > bHiX) bHiX = cx
                    if (cy > bHiY) bHiY = cy
                    if (cz > bHiZ) bHiZ = cz
                    if (firstKind === 0) firstKind = k
                    // Match paged/codec.rs flags: water, glass, leaves and lamps.
                    const mat = k & 15
                    if (mat === 5 || mat === 11 || mat === 13 || mat === 15) hasTrans = true
                    kinds[bit] = k
                    const attr = encodePagedSurfaceAttr(k, pool)
                    attrs[bit] = attr
                    if (!uniq.has(attr)) {
                      uniq.set(attr, palList.length)
                      palList.push(attr)
                    }
                  }
                }
              }

              if ((occLo | occHi) === 0) continue

              // Choose AttrPool tier (UNIFORM=0, PALETTE4=1, PALETTE16=2, DIRECT=3, ENDPOINT=4).
              let mode: number
              if (forceAttrMode !== undefined) {
                mode = forceAttrMode
              } else if (palList.length <= 1) {
                mode = 0
              } else if (palList.length <= 4) {
                mode = 1
              } else if (palList.length <= 16) {
                mode = 2
              } else {
                mode = 3
              }

              let attrBase = 0
              const mipAttr = palList[0] ?? 0
              if (mode === 1) {
                attrBase = (next + 3) & ~3
                next = attrBase + 8
                if (next > pool.length) throw new Error('Synthetic paged pool overflow on PALETTE4')
                pool.fill(0, attrBase, next)
                for (let p = 0; p < Math.min(4, palList.length); p++) pool[attrBase + p] = palList[p]
                for (let bit = 0; bit < 64; bit++) {
                  if (kinds[bit] === 0) continue
                  const idx = (uniq.get(attrs[bit]) ?? 0) & 3
                  pool[attrBase + 4 + (bit >> 4)] |= idx << ((bit & 15) * 2)
                }
              } else if (mode === 2) {
                attrBase = (next + 3) & ~3
                next = attrBase + 24
                if (next > pool.length) throw new Error('Synthetic paged pool overflow on PALETTE16')
                pool.fill(0, attrBase, next)
                for (let p = 0; p < Math.min(16, palList.length); p++) pool[attrBase + p] = palList[p]
                for (let bit = 0; bit < 64; bit++) {
                  if (kinds[bit] === 0) continue
                  const idx = (uniq.get(attrs[bit]) ?? 0) & 15
                  pool[attrBase + 16 + (bit >> 3)] |= idx << ((bit & 7) * 4)
                }
              } else if (mode === 3) {
                attrBase = (next + 3) & ~3
                next = attrBase + 64
                if (next > pool.length) throw new Error('Synthetic paged pool overflow on DIRECT')
                for (let bit = 0; bit < 64; bit++) pool[attrBase + bit] = attrs[bit]
              } else if (mode === 4) {
                attrBase = (next + 3) & ~3
                next = attrBase + 6
                if (next > pool.length) throw new Error('Synthetic paged pool overflow on ENDPOINT')
                pool.fill(0, attrBase, next)
                const aAttr = palList[0] ?? 0
                const bAttr = palList[palList.length - 1] ?? aAttr
                pool[attrBase + 0] = ((aAttr & 0xffff) | ((bAttr & 0xffff) << 16)) >>> 0
                pool[attrBase + 1] = (aAttr & 0xffff0000) >>> 0
                for (let bit = 0; bit < 64; bit++) {
                  if (kinds[bit] === 0) continue
                  const slot = uniq.get(attrs[bit]) ?? 0
                  const t = palList.length <= 1 ? 0 : Math.min(3, Math.round((slot * 3) / (palList.length - 1)))
                  pool[attrBase + 2 + (bit >> 4)] |= t << ((bit & 15) * 2)
                }
              }

              const brickAddr = (next + 3) & ~3
              next = brickAddr + 6
              if (next > pool.length) throw new Error('Synthetic paged pool overflow on BrickRecord')
              const bounds = (bLoX | (bLoY << 2) | (bLoZ << 4) | (bHiX << 6) | (bHiY << 8) | (bHiZ << 10)) << 16
              const isFullUniform = mode === 0 && occLo === -1 && occHi === -1
              const meta = (
                (firstKind & 0xffff)
                | bounds
                | PAGED_TAG
                | (isFullUniform ? PAGED_UNIFORM : 0)
                | (hasTrans ? PAGED_TRANSLUCENT : 0)
              ) >>> 0
              const faces = (
                (bLoX === 0 ? 1 : 0) | (bHiX === 3 ? 2 : 0)
                | (bLoY === 0 ? 4 : 0) | (bHiY === 3 ? 8 : 0)
                | (bLoZ === 0 ? 16 : 0) | (bHiZ === 3 ? 32 : 0)
              )
              pool[brickAddr + 0] = occLo >>> 0
              pool[brickAddr + 1] = occHi >>> 0
              pool[brickAddr + 2] = ((mode << 28) | (attrBase & 0x0fffffff)) >>> 0
              pool[brickAddr + 3] = meta
              pool[brickAddr + 4] = mipAttr >>> 0
              pool[brickAddr + 5] = (faces << 26) >>> 0

              brickAddrs.push(brickAddr)
              brickCount++
              if (bBit < 32) midLo |= 1 << bBit
              else midHi |= 1 << (bBit - 32)
              if (midRepKind === 0) midRepKind = firstKind
              mLoX = Math.min(mLoX, bx * 4 + bLoX)
              mLoY = Math.min(mLoY, by * 4 + bLoY)
              mLoZ = Math.min(mLoZ, bz * 4 + bLoZ)
              mHiX = Math.max(mHiX, bx * 4 + bHiX)
              mHiY = Math.max(mHiY, by * 4 + bHiY)
              mHiZ = Math.max(mHiZ, bz * 4 + bHiZ)
            }
          }
        }

        if (brickAddrs.length === 0) continue

        // Allocate brick pointer table for this mid.
        const tableAddr = (next + 3) & ~3
        next = tableAddr + brickAddrs.length
        if (next > pool.length) throw new Error('Synthetic paged pool overflow on brick table')
        for (let i = 0; i < brickAddrs.length; i++) pool[tableAddr + i] = brickAddrs[i] >>> 0
        midTables[mBit] = tableAddr >>> 0

        const packMid = (x: number, y: number, z: number) => (x & 15) | ((y & 15) << 4) | ((z & 15) << 8)
        const mo = midCount * 4
        midWords[mo + 0] = midLo >>> 0
        midWords[mo + 1] = midHi >>> 0
        midWords[mo + 2] = ((PAGED_INDIRECT | (PAGED_TABLES_OFF + mBit)) | (packMid(mHiX, mHiY, mHiZ) << 20)) >>> 0
        midWords[mo + 3] = ((midRepKind & 0xffff) | (packMid(mLoX, mLoY, mLoZ) << 16)) >>> 0
        midCount++

        if (mBit < 32) rootLo |= 1 << mBit
        else rootHi |= 1 << (mBit - 32)
        if (rootRepKind === 0) rootRepKind = midRepKind
        rLoX = Math.min(rLoX, mx * 4 + (mLoX >> 2))
        rLoY = Math.min(rLoY, my * 4 + (mLoY >> 2))
        rLoZ = Math.min(rLoZ, mz * 4 + (mLoZ >> 2))
        rHiX = Math.max(rHiX, mx * 4 + (mHiX >> 2))
        rHiY = Math.max(rHiY, my * 4 + (mHiY >> 2))
        rHiZ = Math.max(rHiZ, mz * 4 + (mHiZ >> 2))
      }
    }
  }

  if (midCount === 0) {
    return { poolRoot: 0, nextCursor: cursor, brickCount: 0 }
  }

  const packRoot = (x: number, y: number, z: number) => (x & 15) | ((y & 15) << 4) | ((z & 15) << 8)
  pool[rootAddr + 0] = rootLo >>> 0
  pool[rootAddr + 1] = rootHi >>> 0
  pool[rootAddr + 2] = (4 | (packRoot(rHiX, rHiY, rHiZ) << 20)) >>> 0
  pool[rootAddr + 3] = ((rootRepKind & 0xffff) | (packRoot(rLoX, rLoY, rLoZ) << 16)) >>> 0
  for (let i = 0; i < midCount * 4; i++) pool[rootAddr + 4 + i] = midWords[i]
  for (let m = 0; m < 64; m++) pool[rootAddr + PAGED_TABLES_OFF + m] = midTables[m]

  return { poolRoot: rootAddr >>> 0, nextCursor: (next + 3) & ~3, brickCount }
}
