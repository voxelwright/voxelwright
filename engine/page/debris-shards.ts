// Phase 4C (#1778): Cosmetic 3D Instanced Chipped GPU Debris Shards (~0.2–0.5 ms GPU budget).
//
// Pre-baked chipped 3D micro-meshes (6 archetypes, 20 triangles = 60 indices each) rendered in ONE
// `drawIndexedIndirect` call, inheriting 32-bit `SurfaceAttr` (RGB565 albedo, roughness, metallic,
// emissive, translucent) from struck voxels:
//   - Per-shard vertex lighting: samples `sunMap` (`texture_2d_array<f32>`) + L2 `skySh[0..8]`
//     spherical harmonics + GGX-style HDR specular sun glints & HDR emissive glow in the vertex stage.
//   - Compute physics (`@workgroup_size(64)`): gravity, 3D quaternion spin, collision against reversed-Z
//     `depthTex` + L0 occupancy (both legacy octree and `?brickmap=paged` 4^3 brick occupancy),
//     material-specific bounce & friction, 5–10 s resting rubble lock before smooth fade/shrink,
//     6-plane frustum culling, and `< ~1 px` sub-pixel culling in compute.
//   - Continuous `taa-reactive` weight output (high for spinning/glinting shards, low for resting rubble).
//
// Baseline WebGPU only: <= 8 storage buffers per stage (7 compute, 4 render), deterministic WGSL.

import { leafKindWgsl } from './brickmap-live.ts'
import { FAR, NEAR, shader } from '../probe/gpu.ts'
import { REACTIVE_FORMAT } from './taa.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'
import type { DebrisMaterial, GpuCamera, Vec3, VoxelCollisionWorld } from './gpu-particles.ts'
import { writeFrustumPlanesFromCamera } from './gpu-particles.ts'

// ── Public Constants & Types ────────────────────────────────────────────────

/** Pre-baked 3D chipped micro-mesh archetype IDs (`0..5`, all rendered in one `drawIndexedIndirect` call). */
export const SHARD_MESH_MASONRY = 0 as const
export const SHARD_MESH_GLASS = 1 as const
export const SHARD_MESH_STEEL = 2 as const
export const SHARD_MESH_WOOD = 3 as const
export const SHARD_MESH_CONCRETE = 4 as const
export const SHARD_MESH_EMBER = 5 as const
export type ShardMeshId = 0 | 1 | 2 | 3 | 4 | 5

export const SHARD_MESH_COUNT = 6
export const SHARD_MESH_TRIS = 20
export const SHARD_INDEX_COUNT = SHARD_MESH_TRIS * 3 // 60 indices per chipped convex micro-mesh
export const DEFAULT_SHARD_CAPACITY = 8192

const SHARD_STRIDE_WORDS = 16 // 64 bytes (1 cache line per shard)
const SHARD_STRIDE_BYTES = 64
const SHARD_UNIFORM_BYTES = 400 // 25 * vec4 (16-byte aligned; includes sunDrawn0/1 tile masks)
const DRAW_INDEXED_INDIRECT_BYTES = 20 // 5 * u32: indexCount, instanceCount, firstIndex, baseVertex, firstInstance

export interface ShardSunLighting {
  /** Sun map texture array view (`march.sun.all`, `texture_2d_array<f32>`). */
  readonly sunMap: GPUTextureView
  /** Sun shadow map basis U axis (`march.sun.u`). */
  readonly sunU: Vec3
  /** Sun shadow map basis V axis (`march.sun.v`). */
  readonly sunV: Vec3
  /** Anchor offset along sun (`dot(anchor, sunDir)`). */
  readonly sunFar: number
  /** Wrapped tile origin `[baseU, baseV]` for `sunLayer` (`march.sun.tell(layer, anchor).base`). */
  readonly sunBase: readonly [number, number]
  /** Texel scale for `sunLayer` (`1 / (1 << sunLayer)`). */
  readonly sunScale: number
  /** Sun map side in texels (`512` or `1024`). */
  readonly sunSide: number
  /** Valid half-extent in texels around eye (`SUN_AROUND * SUN_TILE - 2`). */
  readonly sunAroundTexels: number
  /** Sun map array layer index (`0..levels-1`). */
  readonly sunLayer: number
  /** Linear HDR directional sun light color (default warm daylight `[2.6, 2.35, 1.95]`). */
  readonly sunColor?: Vec3
  /** Optional 256-bit (8 x u32) drawn-tile validity mask (`march.sun.tell(layer, anchor).drawn`); omitted treats all tiles as valid. */
  readonly drawn?: Uint32Array | null
}

export interface ShardBurstOptions {
  /** World-space impact/blast center in 10 cm cells. */
  readonly center: Vec3
  /** Impact/blast radius in 10 cm cells. */
  readonly radius: number
  /** Number of 3D chipped shards to emit. */
  readonly count: number
  /** Material archetype selector (default `'mixed'`). */
  readonly material?: DebrisMaterial | 'wood' | 'ember'
  /** Optional raw 32-bit `SurfaceAttr` inherited directly from the struck voxel (`brickmap.rs` layout). */
  readonly surfaceAttr?: number
  /** Optional legacy 16-bit `Kind` of the struck voxel (used to derive `SurfaceAttr` + mesh archetype). */
  readonly struckKind?: number
  /** Optional linear RGB albedo override `[r, g, b]` inherited from the struck surface. */
  readonly color?: Vec3
  /** Optional outward surface normal bias. */
  readonly normal?: Vec3
  /** Base ejection speed in cells/s. */
  readonly speed?: number
  /** Optional explicit mesh archetype override (`0..5`). */
  readonly meshId?: ShardMeshId
  /** Minimum resting lifetime in seconds (default `5.0`, clamped `5..10` unless overridden). */
  readonly minLife?: number
  /** Maximum resting lifetime in seconds (default `10.0`). */
  readonly maxLife?: number
  /** Optional linear scale multiplier for shard radii in cells (default `1.0`). */
  readonly sizeScale?: number
}

export interface DebrisShardsStepOptions {
  readonly dt: number
  readonly camera: GpuCamera
  readonly viewport: readonly [number, number]
  readonly near?: number
  readonly far?: number
  readonly gravity?: number
  readonly groundY?: number
  readonly groundBounce?: boolean
  readonly collisionDepth?: GPUTextureView
  readonly screenBounce?: boolean
  readonly voxelWorld?: (VoxelCollisionWorld & { readonly paged?: boolean }) | null
  readonly anchor?: Vec3
  readonly sun?: Vec3
  readonly day?: number
  readonly sunLighting?: ShardSunLighting | null
  readonly frustumCull?: boolean
  /** Minimum projected pixel diameter before compute sub-pixel culling (default `1.0` px). */
  readonly minPixelSize?: number
  readonly timestampWrites?: GPUComputePassTimestampWrites
}

export interface DebrisShardsDrawOptions {
  /** Scene reversed-Z `depth32float` texture view (`TEXTURE_BINDING`). */
  readonly depth: GPUTextureView
  /** True when the active render pass includes the `r8unorm` `taa-reactive` second attachment. */
  readonly withReactive?: boolean
  /** Optional `sunMap` (`texture_2d_array<f32>`) sampled in the vertex stage. */
  readonly sunMap?: GPUTextureView | null
  /** Optional L2 `skySh` (`array<vec4f, 9>` storage buffer) evaluated in the vertex stage. */
  readonly skySh?: GPUBuffer | null
}

// ── 32-bit SurfaceAttr Packing (Exact Match to engine/core/src/brickmap.rs) ─

function linearToSrgb(c: number): number {
  const x = Math.max(0, Math.min(1, c))
  return x <= 0.0031308 ? x * 12.92 : 1.055 * (x ** (1 / 2.4)) - 0.055
}

/**
 * Packs a 32-bit `SurfaceAttr` matching `engine/core/src/brickmap.rs::SurfaceAttr::pack`:
 * - `[15:0]`  sRGB RGB565 albedo
 * - `[19:16]` material class (`0..15`, `kinds.rs`)
 * - `[23:20]` roughness (`0..15` -> `0.045..1.0`)
 * - `[26:24]` metallic (`0..7` -> `0.0..1.0`)
 * - `[29:27]` emissive HDR (`0..7` -> `0.0..4.0`)
 * - `[30]`    rubble / scorch flag
 * - `[31]`    translucent / glass flag
 */
export function packShardSurfaceAttr(
  rSrgb: number,
  gSrgb: number,
  bSrgb: number,
  mat: number,
  roughness: number,
  metallic: number,
  emissive: number,
  rubble = true,
  translucent = false,
): number {
  const r5 = Math.max(0, Math.min(31, Math.round(Math.max(0, Math.min(1, rSrgb)) * 31)))
  const g6 = Math.max(0, Math.min(63, Math.round(Math.max(0, Math.min(1, gSrgb)) * 63)))
  const b5 = Math.max(0, Math.min(31, Math.round(Math.max(0, Math.min(1, bSrgb)) * 31)))
  const rgb565 = (r5 << 11) | (g6 << 5) | b5
  const m4 = mat & 15
  const r4 = Math.max(0, Math.min(15, Math.round(Math.max(0, Math.min(1, (roughness - 0.045) / 0.955)) * 15)))
  const met3 = Math.max(0, Math.min(7, Math.round(Math.max(0, Math.min(1, metallic)) * 7)))
  const emi3 = Math.max(0, Math.min(7, Math.round(Math.max(0, Math.min(1, emissive / 4.0)) * 7)))
  return (
    rgb565
    | (m4 << 16)
    | (r4 << 20)
    | (met3 << 24)
    | (emi3 << 27)
    | ((rubble ? 1 : 0) << 30)
    | ((translucent ? 1 : 0) << 31)
  ) >>> 0
}

/** Derives a 32-bit `SurfaceAttr` and recommended 3D chipped micro-mesh from a voxel `Kind` + optional linear albedo. */
export function surfaceAttrFromVoxel(
  kind: number,
  linearColor?: Vec3,
): { attr: number; meshId: ShardMeshId } {
  const mat = kind & 15
  const polished = (kind & 128) !== 0
  let r = linearColor ? linearToSrgb(linearColor[0]) : 0.56
  let g = linearColor ? linearToSrgb(linearColor[1]) : 0.53
  let b = linearColor ? linearToSrgb(linearColor[2]) : 0.49
  let rough = 0.85
  let metal = 0.0
  let emissive = 0.0
  let translucent = false
  let meshId: ShardMeshId = SHARD_MESH_CONCRETE

  switch (mat) {
    case 8: // BRICK
      if (!linearColor) { r = 0.72; g = 0.36; b = 0.25 }
      rough = 0.88; meshId = SHARD_MESH_MASONRY; break
    case 9: // PLASTER
    case 14: // ROOFING
      if (!linearColor) { r = 0.82; g = 0.78; b = 0.71 }
      rough = 0.86; meshId = SHARD_MESH_MASONRY; break
    case 11: // GLASS
      if (!linearColor) { r = 0.74; g = 0.88; b = 0.94 }
      rough = 0.06; metal = 0.12; translucent = true; meshId = SHARD_MESH_GLASS; break
    case 12: // STEEL
      if (!linearColor) { r = 0.68; g = 0.72; b = 0.76 }
      rough = 0.28; metal = 0.92; meshId = SHARD_MESH_STEEL; break
    case 10: // WOOD
      if (!linearColor) { r = 0.58; g = 0.40; b = 0.24 }
      rough = 0.74; meshId = SHARD_MESH_WOOD; break
    case 15: // LAMP / NEON
      if (!linearColor) { r = 1.0; g = 0.84; b = 0.46 }
      rough = 0.22; emissive = 3.6; meshId = SHARD_MESH_EMBER; break
    case 6: // ROCK
    case 7: // CONCRETE
    case 3: // ASPHALT
    default:
      if (!linearColor) { r = 0.58; g = 0.56; b = 0.53 }
      rough = 0.84; meshId = SHARD_MESH_CONCRETE; break
  }
  if (polished) rough = Math.min(rough, 0.20)
  return {
    attr: packShardSurfaceAttr(r, g, b, mat || 7, rough, metal, emissive, true, translucent),
    meshId,
  }
}

// ── Pre-Baked Chipped 3D Micro-Mesh Generator (6 Archetypes x 20 Tris) ──────

const PHI = (1 + Math.sqrt(5)) * 0.5
const ICO_VERTS: readonly [number, number, number][] = [
  [-1,  PHI, 0], [ 1,  PHI, 0], [-1, -PHI, 0], [ 1, -PHI, 0],
  [ 0, -1,  PHI], [ 0,  1,  PHI], [ 0, -1, -PHI], [ 0,  1, -PHI],
  [ PHI, 0, -1], [ PHI, 0,  1], [-PHI, 0, -1], [-PHI, 0,  1],
].map(([x, y, z]) => {
  const inv = 1 / Math.hypot(x, y, z)
  return [x * inv, y * inv, z * inv]
})

const ICO_FACES: readonly [number, number, number][] = [
  [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
  [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
  [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
  [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
]

function chipHash(archetype: number, vertIdx: number, salt: number): number {
  let h = Math.imul((archetype + 1) * 73856093 ^ (vertIdx + 1) * 19349663 ^ salt * 83492791, 0x27d4eb2d)
  h = (h ^ (h >>> 15)) >>> 0
  return (h & 0xffff) / 65535
}

/**
 * Generates deterministic pre-baked flat-faceted 3D chipped micro-meshes for all 6 archetypes.
 * Layout: `6 * 60 = 360` vertices, each 8 floats (`pos.xyz, 0, nrm.xyz, 0`), plus a shared
 * 60-index `Uint32Array` `[0..59]` so all 6 archetypes render in ONE `drawIndexedIndirect` call.
 */
export function buildShardMicroMeshes(): { vertices: Float32Array<ArrayBuffer>; indices: Uint32Array<ArrayBuffer> } {
  // 6 archetypes * 60 vertices * 8 floats (pos: vec4f, nrm: vec4f)
  const vertices = new Float32Array(new ArrayBuffer(SHARD_MESH_COUNT * SHARD_INDEX_COUNT * 8 * 4))
  const indices = new Uint32Array(new ArrayBuffer(SHARD_INDEX_COUNT * 4))
  for (let i = 0; i < SHARD_INDEX_COUNT; i++) indices[i] = i

  // Per-archetype anisotropic proportions & angular chipping parameters.
  const specs: readonly { sx: number; sy: number; sz: number; jitter: number; twist: number; taper: number }[] = [
    { sx: 1.32, sy: 0.70, sz: 0.84, jitter: 0.24, twist: 0.00, taper: 0.08 }, // 0: masonry chunk
    { sx: 1.48, sy: 0.92, sz: 0.14, jitter: 0.30, twist: 0.08, taper: 0.32 }, // 1: sharp glass shard
    { sx: 1.88, sy: 0.46, sz: 0.15, jitter: 0.18, twist: 0.42, taper: 0.12 }, // 2: twisted steel strip
    { sx: 2.15, sy: 0.32, sz: 0.24, jitter: 0.22, twist: 0.12, taper: 0.48 }, // 3: jagged wood splinter
    { sx: 1.08, sy: 0.94, sz: 1.02, jitter: 0.34, twist: 0.00, taper: 0.04 }, // 4: concrete rubble lump
    { sx: 1.18, sy: 0.80, sz: 0.56, jitter: 0.38, twist: 0.16, taper: 0.25 }, // 5: crystalline ember/neon shard
  ]

  let cursor = 0
  for (let a = 0; a < SHARD_MESH_COUNT; a++) {
    const sp = specs[a]
    const pts: [number, number, number][] = []
    for (let vi = 0; vi < ICO_VERTS.length; vi++) {
      const [bx, by, bz] = ICO_VERTS[vi]
      const j = 1.0 + (chipHash(a, vi, 1) - 0.5) * 2.0 * sp.jitter
      let x = bx * sp.sx * j
      let y = by * sp.sy * j
      let z = bz * sp.sz * j
      // Taper Y/Z toward the +X/-X tips for wood splinters & glass daggers.
      const tipFade = 1.0 - sp.taper * Math.min(1, Math.abs(bx))
      y *= tipFade
      z *= tipFade
      // Apply mild twist around X for bent steel strips.
      if (sp.twist > 0) {
        const ang = bx * sp.twist
        const ca = Math.cos(ang), sa = Math.sin(ang)
        const ny = y * ca - z * sa
        const nz = y * sa + z * ca
        y = ny; z = nz
      }
      pts.push([x, y, z])
    }
    // Re-center around origin and normalize max radius to ~1.0 so `scale` is exact in cells.
    let cx = 0, cy = 0, cz = 0
    for (const p of pts) { cx += p[0]; cy += p[1]; cz += p[2] }
    cx /= pts.length; cy /= pts.length; cz /= pts.length
    let maxR = 1e-4
    for (const p of pts) {
      p[0] -= cx; p[1] -= cy; p[2] -= cz
      const r = Math.hypot(p[0], p[1], p[2])
      if (r > maxR) maxR = r
    }
    const invR = 1 / maxR
    for (const p of pts) { p[0] *= invR; p[1] *= invR; p[2] *= invR }

    for (let fi = 0; fi < ICO_FACES.length; fi++) {
      const [i0, i1, i2] = ICO_FACES[fi]
      const v0 = pts[i0]
      let v1 = pts[i1]
      let v2 = pts[i2]
      const e1x = v1[0] - v0[0], e1y = v1[1] - v0[1], e1z = v1[2] - v0[2]
      const e2x = v2[0] - v0[0], e2y = v2[1] - v0[1], e2z = v2[2] - v0[2]
      let nx = e1y * e2z - e1z * e2y
      let ny = e1z * e2x - e1x * e2z
      let nz = e1x * e2y - e1y * e2x
      const mx = (v0[0] + v1[0] + v2[0]) / 3
      const my = (v0[1] + v1[1] + v2[1]) / 3
      const mz = (v0[2] + v1[2] + v2[2]) / 3
      // Guarantee strict outward CCW winding for back-face culling.
      if (nx * mx + ny * my + nz * mz < 0) {
        const tmp = v1; v1 = v2; v2 = tmp
        nx = -nx; ny = -ny; nz = -nz
      }
      const nInv = 1 / (Math.hypot(nx, ny, nz) || 1)
      nx *= nInv; ny *= nInv; nz *= nInv
      for (const v of [v0, v1, v2]) {
        vertices[cursor + 0] = v[0]
        vertices[cursor + 1] = v[1]
        vertices[cursor + 2] = v[2]
        vertices[cursor + 3] = 0
        vertices[cursor + 4] = nx
        vertices[cursor + 5] = ny
        vertices[cursor + 6] = nz
        vertices[cursor + 7] = 0
        cursor += 8
      }
    }
  }
  return { vertices, indices }
}

// ── Deterministic WGSL Shaders ──────────────────────────────────────────────

const SHARD_SHARED_WGSL = /* wgsl */ `
struct DebrisShard {
  posAge: vec4f,   // xyz = anchor-relative world pos (cells), w = age (s; < 0 fresh)
  velLife: vec4f,  // xyz = velocity (cells/s), w = total lifetime (s; <= 0 dead)
  quat: vec4f,     // xyzw = unit orientation quaternion
  packed: vec4u,   // x = SurfaceAttr (32-bit), y = pack2x16f(scale, restAge), z = pack4x8snorm(omega/20, 0), w = meshId(3b) | seed(8b<<8) | restFlag(1b<<16) | fadeTenths(8b<<20)
}

struct ShardUniforms {
  eyeDt: vec4f,        // xyz = anchor-rel eye, w = dt
  rightAspect: vec4f,  // xyz = right, w = aspect
  upTanHalf: vec4f,    // xyz = up, w = tanHalfY
  forwardNear: vec4f,  // xyz = forward, w = clipNear
  sunDay: vec4f,       // xyz = sunDir, w = day
  sunUAndFar: vec4f,   // xyz = sunU, w = sunFar
  sunVAndScale: vec4f, // xyz = sunV, w = sunScale
  sunMapParams: vec4f, // x = baseU, y = baseV, z = sunSide, w = sunAroundTexels
  sunLightCol: vec4f,  // rgb = linear HDR sun color, w = sunLayer + (sunEnabled * 256.0)
  simParams: vec4f,    // x = gravity, y = groundY (anchor-rel), z = restSpeedThresh, w = time
  renderParams: vec4f, // x = viewportW, y = viewportH, z = clipFar, w = minPixelSize
  counts: vec4u,       // x = capacity, y = capacityMask, z = spawnCount, w = flags (1:ground,2:screen,4:frustum,8:voxel,16:pagedVoxel,32:subpixelCull)
  planes: array<vec4f, 6>,
  anchorShift: vec4f,  // xyz = prevAnchor - curAnchor, w = 0
  voxelOrigin: vec4i,  // xyz = l0Origin - curAnchor, w = slots
  voxelBox: vec4u,     // xyz = grid * 64, w = 0
  voxelWrap: vec4u,    // xyz = l0Wrap, w = 0
  voxelGrid: vec4u,    // xyz = l0Grid, w = 0
  sunDrawn0: vec4u,    // low 128-bit drawn-tile validity mask for sunMap
  sunDrawn1: vec4u,    // high 128-bit drawn-tile validity mask for sunMap
}

fn linearizeShardDepth(rawD: f32, nearZ: f32, farZ: f32) -> f32 {
  if (rawD <= 0.0) { return farZ; }
  return min(nearZ / rawD, farZ);
}

fn shardQuatMul(a: vec4f, b: vec4f) -> vec4f {
  return vec4f(
    a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  );
}

fn shardQuatRotate(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
`

function buildShardComputeWgsl(useSubgroups: boolean): string {
  const header = useSubgroups ? 'enable subgroups;\n' : ''
  const sharedDecl = useSubgroups
    ? ''
    : `
var<workgroup> wgVisibleCount: atomic<u32>;
var<workgroup> wgBaseSlot: u32;
`
  const compactBlock = useSubgroups
    ? /* wgsl */ `
  let ballot = subgroupBallot(visible);
  let sgCount = subgroupAdd(select(0u, 1u, visible));
  let sgOffset = subgroupExclusiveAdd(select(0u, 1u, visible));
  let isLeader = subgroupElect();
  var sgBase = 0u;
  if (isLeader && any(ballot != vec4u(0u))) {
    sgBase = atomicAdd(&drawArgs.instanceCount, sgCount);
  }
  let baseSlot = subgroupBroadcastFirst(sgBase);
  if (visible) {
    visibleShards[baseSlot + sgOffset] = idx;
  }
`
    : /* wgsl */ `
  if (lid.x == 0u) {
    atomicStore(&wgVisibleCount, 0u);
  }
  workgroupBarrier();

  var localOffset = 0u;
  if (visible) {
    localOffset = atomicAdd(&wgVisibleCount, 1u);
  }
  workgroupBarrier();

  if (lid.x == 0u) {
    let total = atomicLoad(&wgVisibleCount);
    if (total > 0u) {
      wgBaseSlot = atomicAdd(&drawArgs.instanceCount, total);
    }
  }
  workgroupBarrier();

  if (visible) {
    visibleShards[wgBaseSlot + localOffset] = idx;
  }
`

  return /* wgsl */ `${header}
${SHARD_SHARED_WGSL}

struct ShardSimState {
  spawnCursor: atomic<u32>,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

struct DrawIndexedIndirectArgs {
  indexCount: u32,
  instanceCount: atomic<u32>,
  firstIndex: u32,
  baseVertex: i32,
  firstInstance: u32,
}

@group(0) @binding(0) var<uniform> u: ShardUniforms;
@group(0) @binding(1) var<storage, read_write> shards: array<DebrisShard>;
@group(0) @binding(2) var<storage, read> shardSpawns: array<DebrisShard>;
@group(0) @binding(3) var<storage, read_write> simState: ShardSimState;
@group(0) @binding(4) var<storage, read_write> visibleShards: array<u32>;
@group(0) @binding(5) var<storage, read_write> drawArgs: DrawIndexedIndirectArgs;
@group(0) @binding(6) var depthTex: texture_depth_2d;
@group(0) @binding(7) var<storage, read> voxelPool: array<u32>;
@group(0) @binding(8) var<storage, read> voxelTop: array<u32>;
${sharedDecl}

const VOX_UNIFORM_BIT: u32 = 0x80000000u;

fn voxHasBit64(lo: u32, hi: u32, i: u32) -> bool {
  return ((select(lo, hi, i >= 32u) >> (i & 31u)) & 1u) != 0u;
}

${leafKindWgsl('voxelPool', true)}

fn voxBeforeBit64(lo: u32, hi: u32, i: u32) -> u32 {
  if (i >= 32u) { return countOneBits(lo) + countOneBits(hi & ((1u << (i - 32u)) - 1u)); }
  return countOneBits(lo & ((1u << i) - 1u));
}

// Unified L0 occupancy query supporting both legacy octree ((flags & 16) == 0) and
// Phase 4 paged 4^3 brick occupancy ((flags & 16) != 0).
fn shardVoxIsSolid(relPos: vec3f, paged: bool) -> bool {
  let c = vec3i(floor(relPos)) - u.voxelOrigin.xyz;
  let boxSize = u.voxelBox.xyz;
  if (any(c < vec3i(0)) || any(c >= vec3i(boxSize))) { return false; }
  let grid = u.voxelGrid.xyz;
  let wrap = u.voxelWrap.xyz;
  let slots = u32(u.voxelOrigin.w);
  let w = (vec3u(c >> vec3u(6u)) + wrap) % max(grid, vec3u(1u));
  if (!paged) {
    let sup = w >> vec3u(2u);
    let at = slots + 2u * (sup.x + (grid.x >> 2u) * (sup.z + (grid.z >> 2u) * sup.y));
    if (!voxHasBit64(voxelTop[at], voxelTop[at + 1u], (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) { return false; }
  }
  let entry = voxelTop[w.x + grid.x * (w.z + grid.z * w.y)];
  if (entry == 0u || entry == 0x80000000u) { return false; }
  var kind = 0u;
  if ((entry & VOX_UNIFORM_BIT) != 0u) {
    kind = entry & 0xffffu;
  } else {
    let rootLo = voxelPool[entry];
    let rootHi = voxelPool[entry + 1u];
    let cm = vec3u(c >> vec3u(4u)) & vec3u(3u);
    let rbit = cm.x + 4u * cm.z + 16u * cm.y;
    if (!voxHasBit64(rootLo, rootHi, rbit)) { return false; }
    let mid = entry + (voxelPool[entry + 2u] & 0xfffffu) + 4u * voxBeforeBit64(rootLo, rootHi, rbit);
    let mInfo = voxelPool[mid + 3u];
    if ((mInfo & VOX_UNIFORM_BIT) != 0u) {
      kind = mInfo & 0xffffu;
    } else {
      let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
      let midLo = voxelPool[mid];
      let midHi = voxelPool[mid + 1u];
      let mbit = cl.x + 4u * cl.z + 16u * cl.y;
      if (!voxHasBit64(midLo, midHi, mbit)) { return false; }
      let cc = vec3u(c) & vec3u(3u);
      let cell = cc.x + 4u * cc.z + 16u * cc.y;
      if (paged) {
        let tableAddr = voxelPool[entry + (voxelPool[mid + 2u] & 0x7ffffu)];
        let brickAddr = voxelPool[tableAddr + voxBeforeBit64(midLo, midHi, mbit)];
        let bInfo = voxelPool[brickAddr + 3u];
        if ((bInfo & VOX_UNIFORM_BIT) != 0u) {
          kind = bInfo & 0xffffu;
        } else {
          if (!voxHasBit64(voxelPool[brickAddr], voxelPool[brickAddr + 1u], cell)) { return false; }
          // Decode the exact occupied cell's Kind via shared pagedKind() so mixed water+solid bricks collide accurately (#1778).
          kind = pagedKind(brickAddr, cell);
        }
      } else {
        let leaf = leafNode(entry, entry + (voxelPool[mid + 2u] & 0xfffffu), voxBeforeBit64(midLo, midHi, mbit));
        let lInfo = voxelPool[leaf + 3u];
        if ((lInfo & VOX_UNIFORM_BIT) != 0u) {
          kind = lInfo & 0xffffu;
        } else {
          let leafLo = voxelPool[leaf];
          let leafHi = voxelPool[leaf + 1u];
          if (!voxHasBit64(leafLo, leafHi, cell)) { return false; }
          let nth = voxBeforeBit64(leafLo, leafHi, cell);
          kind = leafKind(leafPayload(entry, leaf), cell, nth);
        }
      }
    }
  }
  let mat = kind & 15u;
  return kind != 0u && mat != 5u;
}

fn shardMaterialBounceFriction(mat: u32) -> vec2f {
  // Returns (restitution, tangentialKeep) per voxel material class.
  if (mat == 11u) { return vec2f(0.42, 0.78); } // GLASS: lively bounce, slick slide
  if (mat == 12u) { return vec2f(0.48, 0.72); } // STEEL: metallic clatter
  if (mat == 10u) { return vec2f(0.34, 0.62); } // WOOD: splinter skip
  if (mat == 15u) { return vec2f(0.38, 0.70); } // LAMP / EMBER
  return vec2f(0.24, 0.48);                     // BRICK / CONCRETE / ROCK: heavy rubble thud
}

fn shardInFrustumSphere(center: vec3f, radius: f32) -> bool {
  for (var i = 0u; i < 6u; i++) {
    let pl = u.planes[i];
    if (dot(pl.xyz, center) + pl.w < -radius) {
      return false;
    }
  }
  return true;
}

@compute @workgroup_size(64, 1, 1)
fn cs_shard_spawn(@builtin(global_invocation_id) gid: vec3u) {
  let sIdx = gid.x;
  if (sIdx >= u.counts.z) { return; }
  let slot = atomicAdd(&simState.spawnCursor, 1u) & u.counts.y;
  shards[slot] = shardSpawns[sIdx];
}

@compute @workgroup_size(64, 1, 1)
fn cs_shard_step(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let idx = gid.x;
  var visible = false;

  if (idx < u.counts.x) {
    var s = shards[idx];
    let life = s.velLife.w;
    if (life > 0.0) {
      let dt = max(u.eyeDt.w, 0.0);
      let isFresh = s.posAge.w < 0.0;
      let curAge = max(s.posAge.w, 0.0);
      let newAge = curAge + dt;
      if (newAge >= life) {
        s.posAge.w = life;
        s.velLife.w = 0.0;
        shards[idx] = s;
      } else {
        let oldPos = s.posAge.xyz + select(u.anchorShift.xyz, vec3f(0.0), isFresh);
        var pos = oldPos;
        var vel = s.velLife.xyz;
        var q = s.quat;
        let sr = unpack2x16float(s.packed.y);
        let scale = max(sr.x, 0.05);
        var restAge = sr.y;
        var omega = unpack4x8snorm(s.packed.z).xyz * 20.0;
        var restFlag = (s.packed.w >> 16u) & 1u;
        let mat = (s.packed.x >> 16u) & 15u;
        let bf = shardMaterialBounceFriction(mat);
        let restThresh = u.simParams.z;

        if (restFlag == 0u) {
          // Airborne / tumbling integration.
          let slow = exp(-0.18 * dt);
          vel *= slow;
          vel.y += u.simParams.x * dt;
          pos += vel * dt;

          // Quaternion angular integration (first-order exact + renormalize).
          let dq = shardQuatMul(vec4f(omega, 0.0), q) * (0.5 * dt);
          q = normalize(q + dq);

          var hitSurface = false;
          var hitNormal = vec3f(0.0, 1.0, 0.0);

          // 1. Ground plane collision.
          if ((u.counts.w & 1u) != 0u) {
            let floorY = u.simParams.y + scale * 0.45;
            if (pos.y < floorY) {
              pos.y = floorY;
              if (vel.y < 0.0) {
                vel.y = -vel.y * bf.x;
                vel.x *= bf.y;
                vel.z *= bf.y;
                omega = omega * 0.52 + vec3f(vel.z * 0.14, 0.0, -vel.x * 0.14);
                hitSurface = true;
                hitNormal = vec3f(0.0, 1.0, 0.0);
              }
            }
          }

          // 2. L0 voxel occupancy collision (legacy octree or ?brickmap=paged 4^3 bricks).
          if ((u.counts.w & 8u) != 0u) {
            let paged = (u.counts.w & 16u) != 0u;
            if (shardVoxIsSolid(pos, paged)) {
              let sx = shardVoxIsSolid(vec3f(pos.x, oldPos.y, oldPos.z), paged);
              let sy = shardVoxIsSolid(vec3f(oldPos.x, pos.y, oldPos.z), paged);
              let sz = shardVoxIsSolid(vec3f(oldPos.x, oldPos.y, pos.z), paged);
              var nrm = vec3f(0.0);
              if (sx) { nrm.x = select(1.0, -1.0, vel.x > 0.0); }
              if (sy) { nrm.y = select(1.0, -1.0, vel.y > 0.0); }
              if (sz) { nrm.z = select(1.0, -1.0, vel.z > 0.0); }
              if (dot(nrm, nrm) < 0.25) {
                let d = oldPos - pos;
                let ad = abs(d);
                if (ad.y >= ad.x && ad.y >= ad.z) { nrm = vec3f(0.0, select(1.0, -1.0, d.y < 0.0), 0.0); }
                else if (ad.x >= ad.z) { nrm = vec3f(select(1.0, -1.0, d.x < 0.0), 0.0, 0.0); }
                else { nrm = vec3f(0.0, 0.0, select(1.0, -1.0, d.z < 0.0)); }
              }
              nrm = normalize(nrm);
              pos = oldPos + nrm * 0.18;
              let vn = dot(vel, nrm);
              if (vn < 0.0) {
                let vNorm = nrm * vn;
                let vTang = vel - vNorm;
                vel = vTang * bf.y - vNorm * bf.x;
                omega = omega * 0.50 + cross(nrm, vTang) * 0.12;
              }
              hitSurface = true;
              hitNormal = nrm;
            }
          }

          // 3. Reversed-Z scene depth buffer collision.
          if ((u.counts.w & 2u) != 0u) {
            let rel = pos - u.eyeDt.xyz;
            let zCam = dot(rel, u.forwardNear.xyz);
            let nearZ = u.forwardNear.w;
            let farZ = u.renderParams.z;
            if (zCam > nearZ && zCam < farZ * 0.5) {
              let xCam = dot(rel, u.rightAspect.xyz);
              let yCam = dot(rel, u.upTanHalf.xyz);
              let tanH = u.upTanHalf.w;
              let ndcX = xCam / max(zCam * tanH * u.rightAspect.w, 1e-4);
              let ndcY = yCam / max(zCam * tanH, 1e-4);
              if (abs(ndcX) < 0.99 && abs(ndcY) < 0.99) {
                let texDims = vec2i(textureDimensions(depthTex));
                let pix = clamp(
                  vec2i(i32((ndcX * 0.5 + 0.5) * f32(texDims.x)), i32((0.5 - ndcY * 0.5) * f32(texDims.y))),
                  vec2i(0),
                  max(texDims - vec2i(1), vec2i(0)),
                );
                let rawD = textureLoad(depthTex, pix, 0);
                if (rawD > 0.0) {
                  let sceneZ = linearizeShardDepth(rawD, nearZ, farZ);
                  let prevZ = dot(oldPos - u.eyeDt.xyz, u.forwardNear.xyz);
                  let thick = max(scale * 2.5, 4.0);
                  if (prevZ <= sceneZ + scale && zCam >= sceneZ - scale * 0.4 && (zCam - sceneZ) < thick) {
                    // Estimate screen-space surface normal from neighbor depth samples.
                    let pixR = min(pix + vec2i(1, 0), texDims - vec2i(1));
                    let pixD = min(pix + vec2i(0, 1), texDims - vec2i(1));
                    let zR = linearizeShardDepth(textureLoad(depthTex, pixR, 0), nearZ, farZ);
                    let zD = linearizeShardDepth(textureLoad(depthTex, pixD, 0), nearZ, farZ);
                    let dzX = clamp((zR - sceneZ) / max(sceneZ * 0.015, 0.5), -2.5, 2.5);
                    let dzY = clamp((zD - sceneZ) / max(sceneZ * 0.015, 0.5), -2.5, 2.5);
                    let nrm = normalize(-u.forwardNear.xyz + u.rightAspect.xyz * dzX - u.upTanHalf.xyz * dzY + vec3f(0.0, 0.25, 0.0));
                    pos = oldPos + nrm * 0.25;
                    let vn = dot(vel, nrm);
                    if (vn < 0.0) {
                      let vNorm = nrm * vn;
                      let vTang = vel - vNorm;
                      vel = vTang * bf.y - vNorm * bf.x;
                      omega = omega * 0.52 + cross(nrm, vTang) * 0.10;
                    }
                    hitSurface = true;
                    hitNormal = nrm;
                  }
                }
              }
            }
          }

          // Settle into resting rubble when resting on a support surface with low speed (5-10 s rest life).
          if (hitSurface && hitNormal.y > 0.45) {
            let horizSpeed = length(vel.xz);
            if (abs(vel.y) < restThresh && horizSpeed < restThresh * 1.45) {
              restFlag = 1u;
              vel = vec3f(0.0);
              omega = vec3f(0.0);
              restAge = max(restAge, 0.001);
            }
          }
        } else {
          // Resting rubble: rock-solid pose until smooth end-of-life fade.
          vel = vec3f(0.0);
          omega = vec3f(0.0);
          restAge += dt;
        }

        // Write updated 64-byte DebrisShard back to storage.
        s.posAge = vec4f(pos, newAge);
        s.velLife = vec4f(vel, life);
        s.quat = q;
        s.packed.y = pack2x16float(vec2f(scale, min(restAge, 60.0)));
        let clOmega = clamp(omega * 0.05, vec3f(-1.0), vec3f(1.0));
        s.packed.z = pack4x8snorm(vec4f(clOmega, 0.0));
        s.packed.w = (s.packed.w & ~(1u << 16u)) | (restFlag << 16u);
        shards[idx] = s;

        // Frustum cull + sub-pixel (< ~1 px) compute cull.
        let rel = pos - u.eyeDt.xyz;
        let zCam = dot(rel, u.forwardNear.xyz);
        if (zCam > u.forwardNear.w * 0.5 && zCam < u.renderParams.z) {
          var passVis = true;
          if ((u.counts.w & 4u) != 0u) {
            passVis = shardInFrustumSphere(pos, scale * 1.6);
          }
          if (passVis && (u.counts.w & 32u) != 0u) {
            let pxDiam = (scale * 2.0 * u.renderParams.y) / max(zCam * 2.0 * u.upTanHalf.w, 1e-3);
            if (pxDiam < u.renderParams.w) {
              passVis = false;
            }
          }
          visible = passVis;
        }
      }
    }
  }

${compactBlock}
}
`
}

const SHARD_COMPUTE_WGSL = buildShardComputeWgsl(false)
const SHARD_COMPUTE_SUBGROUPS_WGSL = buildShardComputeWgsl(true)

const SHARD_RENDER_COMMON_WGSL = /* wgsl */ `
${SHARD_SHARED_WGSL}

struct ShardMeshVert {
  pos: vec4f,
  nrm: vec4f,
}

@group(0) @binding(0) var<uniform> u: ShardUniforms;
@group(0) @binding(1) var<storage, read> shards: array<DebrisShard>;
@group(0) @binding(2) var<storage, read> visibleShards: array<u32>;
@group(0) @binding(3) var<storage, read> shardMeshes: array<ShardMeshVert>;
@group(0) @binding(4) var<storage, read> skySh: array<vec4f, 9>;
@group(0) @binding(5) var depthTex: texture_depth_2d;
@group(0) @binding(6) var sunMap: texture_2d_array<f32>;

struct ShardVOut {
  @builtin(position) pos: vec4f,
  @location(0) litColor: vec3f,
  @location(1) alphaReact: vec2f, // x = alpha, y = continuous TAA reactive weight
  @location(2) linearZ: f32,
}

fn unpackRgb565Linear(attr: u32) -> vec3f {
  let r = f32((attr >> 11u) & 31u) / 31.0;
  let g = f32((attr >> 5u) & 63u) / 63.0;
  let b = f32(attr & 31u) / 31.0;
  let srgb = vec3f(r, g, b);
  return srgb * srgb;
}

// L2 Spherical Harmonics sky irradiance matching engine/page/march-shade-wgsl.ts.
fn evalShardSkySh(n: vec3f) -> vec3f {
  let x = n.x;
  let y = n.y;
  let z = n.z;
  var irr = skySh[0].rgb * 0.28209479;
  irr += skySh[1].rgb * (0.48860251 * y);
  irr += skySh[2].rgb * (0.48860251 * z);
  irr += skySh[3].rgb * (0.48860251 * x);
  irr += skySh[4].rgb * (1.09254843 * x * y);
  irr += skySh[5].rgb * (1.09254843 * y * z);
  irr += skySh[6].rgb * (0.31539157 * (3.0 * z * z - 1.0));
  irr += skySh[7].rgb * (1.09254843 * x * z);
  irr += skySh[8].rgb * (0.54627422 * (x * x - y * y));
  return max(irr, vec3f(0.02));
}

// Single-tap per-shard sun shadow lookup from sunMap (texture_2d_array<f32>).
fn sampleShardSunShadow(pRel: vec3f, nW: vec3f) -> f32 {
  let sunMeta = u32(max(u.sunLightCol.w, 0.0));
  let enabled = (sunMeta >> 8u) & 1u;
  if (enabled == 0u) { return 1.0; }
  let layer = sunMeta & 255u;
  let sunScale = u.sunVAndScale.w;
  let sunSide = i32(max(u.sunMapParams.z, 1.0));
  let around = u.sunMapParams.w;
  let pU = dot(pRel, u.sunUAndFar.xyz);
  let pV = dot(pRel, u.sunVAndScale.xyz);
  let eU = dot(u.eyeDt.xyz, u.sunUAndFar.xyz);
  let eV = dot(u.eyeDt.xyz, u.sunVAndScale.xyz);
  let uv = vec2f(pU * sunScale, pV * sunScale);
  let eyeUv = vec2f(eU * sunScale, eV * sunScale);
  if (any(abs(uv - eyeUv) > vec2f(around))) { return 1.0; }
  let wrap = vec2i(sunSide - 1);
  let texel = vec2i(floor(uv + u.sunMapParams.xy)) & wrap;
  // Verify the target 64x64 sun-map tile is currently drawn/valid before sampling depth (Finding #16).
  let tilesPerRow = max(u32(sunSide) >> 6u, 1u);
  let tileIdx = u32(texel.x >> 6) + tilesPerRow * u32(texel.y >> 6);
  if (tileIdx < 256u) {
    let wordIdx = tileIdx >> 5u;
    let maskWord = select(u.sunDrawn0[wordIdx & 3u], u.sunDrawn1[wordIdx & 3u], wordIdx >= 4u);
    if (((maskWord >> (tileIdx & 31u)) & 1u) == 0u) { return 1.0; }
  }
  let dims = vec2i(textureDimensions(sunMap));
  let safeTexel = clamp(texel, vec2i(0), max(dims - vec2i(1), vec2i(0)));
  let mapDepth = textureLoad(sunMap, safeTexel, i32(layer), 0).r;
  let pS = dot(pRel, u.sunDay.xyz) + u.sunUAndFar.w + (0.65 * max(dot(nW, u.sunDay.xyz), 0.0) + 0.45) / max(sunScale, 1e-4);
  return step(mapDepth, pS);
}

@vertex
fn vs_shard(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) inst: u32,
) -> ShardVOut {
  var out: ShardVOut;
  let sIdx = visibleShards[inst];
  let s = shards[sIdx];
  let life = s.velLife.w;
  let age = max(s.posAge.w, 0.0);
  let sr = unpack2x16float(s.packed.y);
  let baseScale = sr.x;
  let meshId = min(s.packed.w & 7u, 5u);
  let restFlag = (s.packed.w >> 16u) & 1u;
  let fadeTenths = f32((s.packed.w >> 20u) & 255u) * 0.1;
  let fadeDur = max(fadeTenths, 0.8);
  let rem = max(life - age, 0.0);
  let fade = clamp(rem / fadeDur, 0.0, 1.0);
  let scale = baseScale * (0.35 + 0.65 * fade);

  let mv = shardMeshes[meshId * 60u + vid];
  let localP = shardQuatRotate(s.quat, mv.pos.xyz * scale);
  let worldPos = s.posAge.xyz + localP;
  let rel = worldPos - u.eyeDt.xyz;
  let d = dot(rel, u.forwardNear.xyz);
  let clipNear = u.forwardNear.w;

  if (life <= 0.0 || fade <= 0.002 || d <= clipNear * 0.35) {
    out.pos = vec4f(0.0, 0.0, 2.0, 1.0);
    out.litColor = vec3f(0.0);
    out.alphaReact = vec2f(0.0);
    out.linearZ = u.renderParams.z;
    return out;
  }

  out.pos = vec4f(
    dot(rel, u.rightAspect.xyz) / (u.upTanHalf.w * u.rightAspect.w),
    dot(rel, u.upTanHalf.xyz) / u.upTanHalf.w,
    clipNear,
    d,
  );
  out.linearZ = d;

  // Unpack inherited 32-bit SurfaceAttr (RGB565 albedo, roughness, metallic, emissive, translucent).
  let attr = s.packed.x;
  let albedo = unpackRgb565Linear(attr);
  let roughness = 0.045 + f32((attr >> 20u) & 15u) * (0.955 / 15.0);
  let metallic = f32((attr >> 24u) & 7u) / 7.0;
  let emissive = f32((attr >> 27u) & 7u) * (4.0 / 7.0);
  let translucent = (attr & 0x80000000u) != 0u;

  let nW = normalize(shardQuatRotate(s.quat, mv.nrm.xyz));
  let viewDir = normalize(-rel);
  let sunDir = u.sunDay.xyz;
  let day = u.sunDay.w;
  let shadow = sampleShardSunShadow(s.posAge.xyz, nW);

  let ndl = max(dot(nW, sunDir), 0.0);
  let halfVec = normalize(sunDir + viewDir);
  let ndh = max(dot(nW, halfVec), 0.0);
  let ndv = max(dot(nW, viewDir), 0.0);

  // Per-shard diffuse + L2 sky SH irradiance + crisp HDR sun glints on glossy/glass/metal facets.
  let skyIrr = evalShardSkySh(nW);
  let diffTint = albedo * (1.0 - metallic * 0.85);
  let sunRad = u.sunLightCol.rgb * (0.15 + 0.85 * day);
  let directDiff = diffTint * sunRad * (ndl * shadow * 0.34);
  let ambient = diffTint * skyIrr * (0.42 + 0.25 * (nW.y * 0.5 + 0.5));

  let f0 = mix(vec3f(0.04), albedo, metallic);
  let fresnel = f0 + (vec3f(1.0) - f0) * pow(1.0 - ndv, 4.0);
  let smoothFactor = 1.0 - roughness;
  let specExp = mix(10.0, 140.0, smoothFactor * smoothFactor);
  let glintGain = mix(0.25, 3.8, smoothFactor * smoothFactor) * select(1.0, 1.85, translucent || metallic > 0.45);
  let sunGlint = fresnel * sunRad * (pow(ndh, specExp) * glintGain * shadow * (0.25 + 0.75 * ndl));
  let skyRefl = fresnel * skyIrr * (0.22 + 0.55 * smoothFactor);
  let emitCol = albedo * (emissive * 1.45);

  out.litColor = directDiff + ambient + sunGlint + skyRefl + emitCol;

  let alpha = fade * select(1.0, 0.72, translucent);
  // Continuous TAA reactive weight: high for fast/spinning/glinting shards, low for quiet resting rubble.
  let spd = length(s.velLife.xyz);
  let speedNorm = clamp(spd / 45.0, 0.0, 1.0);
  let glintLuma = max(sunGlint.r, max(sunGlint.g, sunGlint.b)) + emissive * 0.35;
  let glintNorm = clamp(glintLuma * 0.45, 0.0, 1.0);
  let baseReact = select(0.18, 0.06, restFlag == 1u);
  let react = clamp(baseReact + speedNorm * 0.56 + glintNorm * 0.32, 0.04, 0.95);
  out.alphaReact = vec2f(alpha, react);
  return out;
}

fn evalShardDepthPass(in: ShardVOut) -> bool {
  let dims = vec2i(textureDimensions(depthTex));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), max(dims - vec2i(1), vec2i(0)));
  let rawSceneDepth = textureLoad(depthTex, px, 0);
  let sceneLinearZ = linearizeShardDepth(rawSceneDepth, u.forwardNear.w, u.renderParams.z);
  return in.linearZ < sceneLinearZ + 0.15;
}
`

export const SHARD_RENDER_WGSL = /* wgsl */ `
${SHARD_RENDER_COMMON_WGSL}

@fragment
fn fs_shard(in: ShardVOut) -> @location(0) vec4f {
  if (!evalShardDepthPass(in)) { discard; }
  return vec4f(in.litColor, in.alphaReact.x);
}
`

export const SHARD_RENDER_REACTIVE_WGSL = /* wgsl */ `
${SHARD_RENDER_COMMON_WGSL}

struct ShardReactOut {
  @location(0) color: vec4f,
  @location(1) reactive: vec4f,
}

@fragment
fn fs_shard(in: ShardVOut) -> ShardReactOut {
  if (!evalShardDepthPass(in)) { discard; }
  let a = in.alphaReact.x;
  return ShardReactOut(vec4f(in.litColor, a), vec4f(in.alphaReact.y * a, 0.0, 0.0, 1.0));
}
`

export { SHARD_COMPUTE_WGSL, SHARD_COMPUTE_SUBGROUPS_WGSL }

// ── Runtime Controller ──────────────────────────────────────────────────────

export interface DebrisShardsSystem {
  readonly capacity: number
  readonly maxSpawnsPerFrame: number
  readonly shardBuffer: GPUBuffer
  readonly visibleShardsBuffer: GPUBuffer
  readonly indirectBuffer: GPUBuffer
  readonly meshBuffer: GPUBuffer
  readonly indexBuffer: GPUBuffer
  readonly active: boolean
  readonly dispatches: number
  setAnchor(anchor: Vec3): void
  emitShardRaw(
    px: number, py: number, pz: number,
    vx: number, vy: number, vz: number,
    life: number,
    scale: number,
    surfaceAttr: number,
    meshId: ShardMeshId,
    ox: number, oy: number, oz: number,
    seed: number,
    fadeSeconds?: number,
  ): boolean
  emitShardBurst(opts: ShardBurstOptions): number
  step(encoder: GPUCommandEncoder, opts: DebrisShardsStepOptions): void
  draw(renderPass: GPURenderPassEncoder, opts: DebrisShardsDrawOptions): void
  clear(encoder: GPUCommandEncoder): void
  destroy(): void
}

function nextPow2(n: number, minVal: number, maxVal: number): number {
  const clamped = Math.max(minVal, Math.min(maxVal, Math.floor(n)))
  let p = 1
  while (p < clamped) p <<= 1
  return p
}

export async function createDebrisShards(
  device: GPUDevice,
  options: {
    capacity?: number
    maxSpawnsPerFrame?: number
    colorFormat?: GPUTextureFormat
    depthAttachmentFormat?: GPUTextureFormat
    reactiveTarget?: boolean
    useSubgroups?: boolean
  } = {},
): Promise<DebrisShardsSystem> {
  const capacity = nextPow2(options.capacity ?? DEFAULT_SHARD_CAPACITY, 64, 65536)
  const capacityMask = capacity - 1
  const maxSpawnsPerFrame = Math.max(64, Math.min(capacity, Math.floor(options.maxSpawnsPerFrame ?? Math.min(capacity, 4096))))
  const colorFormat = options.colorFormat ?? 'rgba16float'
  const depthFormat = options.depthAttachmentFormat
  const useSubgroups = Boolean(options.useSubgroups)

  const uniformBuffer = device.createBuffer({
    label: 'debris-shards-uniforms',
    size: SHARD_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const shardBuffer = device.createBuffer({
    label: 'debris-shards-storage',
    size: capacity * SHARD_STRIDE_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  })
  const spawnBuffer = device.createBuffer({
    label: 'debris-shards-spawns',
    size: maxSpawnsPerFrame * SHARD_STRIDE_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const simStateBuffer = device.createBuffer({
    label: 'debris-shards-sim-state',
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const visibleShardsBuffer = device.createBuffer({
    label: 'debris-shards-visible-indices',
    size: capacity * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  })
  const indirectBuffer = device.createBuffer({
    label: 'debris-shards-indirect-args',
    size: DRAW_INDEXED_INDIRECT_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const indirectReset = new Uint32Array([SHARD_INDEX_COUNT, 0, 0, 0, 0])
  device.queue.writeBuffer(indirectBuffer, 0, indirectReset)

  // Upload pre-baked chipped 3D micro-meshes (6 archetypes x 20 triangles) once.
  const built = buildShardMicroMeshes()
  const meshBuffer = device.createBuffer({
    label: 'debris-shards-micro-meshes',
    size: built.vertices.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(meshBuffer, 0, built.vertices)

  const indexBuffer = device.createBuffer({
    label: 'debris-shards-indices',
    size: built.indices.byteLength,
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(indexBuffer, 0, built.indices)

  // Fallbacks so callers without a full Marcher / voxel world / sunMap / skySh still bind cleanly.
  const dummyDepthTex = device.createTexture({
    label: 'debris-shards-dummy-depth',
    size: [1, 1],
    format: 'depth32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  const dummyDepthView = dummyDepthTex.createView()

  const dummyVoxelPool = device.createBuffer({
    label: 'debris-shards-dummy-vpool',
    size: 16,
    usage: GPUBufferUsage.STORAGE,
  })
  const dummyVoxelTop = device.createBuffer({
    label: 'debris-shards-dummy-vtop',
    size: 16,
    usage: GPUBufferUsage.STORAGE,
  })

  // Fallback 1x1x1 r32float sunMap (depth = -1e9 => always sunlit).
  const dummySunTex = device.createTexture({
    label: 'debris-shards-dummy-sunmap',
    size: [1, 1, 1],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture(
    { texture: dummySunTex },
    new Float32Array([-1e9]),
    { bytesPerRow: 4 },
    [1, 1, 1],
  )
  const dummySunView = dummySunTex.createView({ dimension: '2d-array', baseArrayLayer: 0, arrayLayerCount: 1 })

  // Fallback L2 Sky SH irradiance (bright open daylight sky dome).
  const dummySkySh = device.createBuffer({
    label: 'debris-shards-dummy-skysh',
    size: 9 * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const defaultSh = new Float32Array(9 * 4)
  defaultSh[0] = 1.15; defaultSh[1] = 1.35; defaultSh[2] = 1.72 // L00 ambient sky
  defaultSh[4] = 0.28; defaultSh[5] = 0.36; defaultSh[6] = 0.52 // L1-1 (+Y zenith bias)
  device.queue.writeBuffer(dummySkySh, 0, defaultSh)

  const computeBGL = device.createBindGroupLayout({
    label: 'debris-shards-compute-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    ],
  })
  const renderBGL = device.createBindGroupLayout({
    label: 'debris-shards-render-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      { binding: 6, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
    ],
  })

  const computeLayout = device.createPipelineLayout({ label: 'debris-shards-compute-pl', bindGroupLayouts: [computeBGL] })
  const renderLayout = device.createPipelineLayout({ label: 'debris-shards-render-pl', bindGroupLayouts: [renderBGL] })

  const [computeMod, renderMod, reactiveMod] = await Promise.all([
    shader(device, useSubgroups ? 'debris-shards-compute-sg' : 'debris-shards-compute-wg', useSubgroups ? SHARD_COMPUTE_SUBGROUPS_WGSL : SHARD_COMPUTE_WGSL),
    shader(device, 'debris-shards-render', SHARD_RENDER_WGSL),
    options.reactiveTarget ? shader(device, 'debris-shards-render-reactive', SHARD_RENDER_REACTIVE_WGSL) : Promise.resolve(null),
  ])

  const blend: GPUBlendState = {
    color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  }
  const reactiveBlend: GPUBlendState = {
    color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
    alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
  }
  const depthStencil = depthFormat ? { format: depthFormat, depthWriteEnabled: false, depthCompare: 'always' as const } : undefined

  const [spawnPipe, stepPipe, renderPipe, renderReactivePipe] = await Promise.all([
    createComputePipelineAsync(device, { label: 'debris-shards-spawn', layout: computeLayout, compute: { module: computeMod, entryPoint: 'cs_shard_spawn' } }, { warmPhase: 'first5m' }),
    createComputePipelineAsync(device, { label: 'debris-shards-step', layout: computeLayout, compute: { module: computeMod, entryPoint: 'cs_shard_step' } }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'debris-shards-render',
      layout: renderLayout,
      vertex: { module: renderMod, entryPoint: 'vs_shard' },
      fragment: { module: renderMod, entryPoint: 'fs_shard', targets: [{ format: colorFormat, blend }] },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      ...(depthStencil ? { depthStencil } : {}),
    }, { warmPhase: 'first5m' }),
    reactiveMod
      ? createRenderPipelineAsync(device, {
          label: 'debris-shards-render-reactive',
          layout: renderLayout,
          vertex: { module: reactiveMod, entryPoint: 'vs_shard' },
          fragment: {
            module: reactiveMod,
            entryPoint: 'fs_shard',
            targets: [
              { format: colorFormat, blend },
              { format: REACTIVE_FORMAT, blend: reactiveBlend },
            ],
          },
          primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
          ...(depthStencil ? { depthStencil } : {}),
        }, { warmPhase: 'first5m' })
      : Promise.resolve(null),
  ])

  const uniformAb = new ArrayBuffer(SHARD_UNIFORM_BYTES)
  const uniformF32 = new Float32Array(uniformAb)
  const uniformU32 = new Uint32Array(uniformAb)
  const uniformI32 = new Int32Array(uniformAb)

  const spawnAb = new ArrayBuffer(maxSpawnsPerFrame * SHARD_STRIDE_BYTES)
  const spawnF32 = new Float32Array(spawnAb)
  const spawnU32 = new Uint32Array(spawnAb)

  // Float16 packer for `meta.y = pack2x16float(scale, restAge)` on CPU spawn.
  const f32Tmp = new Float32Array(1)
  const u32Tmp = new Uint32Array(f32Tmp.buffer)
  function floatToF16Bits(val: number): number {
    f32Tmp[0] = val
    const x = u32Tmp[0]
    const sign = (x >>> 16) & 0x8000
    let exp = ((x >>> 23) & 0xff) - 112
    const mant = x & 0x7fffff
    if (exp <= 0) return sign
    if (exp >= 31) return sign | 0x7c00
    return sign | (exp << 10) | (mant >>> 13)
  }
  function packSnorm8(v: number): number {
    const q = Math.max(-127, Math.min(127, Math.round(Math.max(-1, Math.min(1, v)) * 127)))
    return q & 0xff
  }

  let pendingSpawns = 0
  let simTime = 0
  let liveUntil = 0
  let dispatches = 0
  let seedState = 0x4c177829
  let anchorX = 0, anchorY = 0, anchorZ = 0
  let prevAnchorX = 0, prevAnchorY = 0, prevAnchorZ = 0
  let anchorInitialized = false

  let cachedComputeDepth: GPUTextureView | null = null
  let cachedVoxelPool: GPUBuffer | null = null
  let cachedVoxelTop: GPUBuffer | null = null
  let cachedComputeBG: GPUBindGroup | null = null
  let cachedRenderDepth: GPUTextureView | null = null
  let cachedSunView: GPUTextureView | null = null
  let cachedSkySh: GPUBuffer | null = null
  let cachedRenderBG: GPUBindGroup | null = null

  const relCamScratch = {
    eye: [0, 0, 0] as [number, number, number],
    forward: [0, 0, -1] as Vec3,
    right: [1, 0, 0] as Vec3,
    up: [0, 1, 0] as Vec3,
    tanHalf: 1,
  }

  function getComputeBG(depthView: GPUTextureView, vPool: GPUBuffer, vTop: GPUBuffer): GPUBindGroup {
    if (cachedComputeBG && cachedComputeDepth === depthView && cachedVoxelPool === vPool && cachedVoxelTop === vTop) {
      return cachedComputeBG
    }
    cachedComputeDepth = depthView
    cachedVoxelPool = vPool
    cachedVoxelTop = vTop
    cachedComputeBG = device.createBindGroup({
      label: 'debris-shards-compute-bg',
      layout: computeBGL,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: { buffer: shardBuffer } },
        { binding: 2, resource: { buffer: spawnBuffer } },
        { binding: 3, resource: { buffer: simStateBuffer } },
        { binding: 4, resource: { buffer: visibleShardsBuffer } },
        { binding: 5, resource: { buffer: indirectBuffer } },
        { binding: 6, resource: depthView },
        { binding: 7, resource: { buffer: vPool } },
        { binding: 8, resource: { buffer: vTop } },
      ],
    })
    return cachedComputeBG
  }

  function getRenderBG(depthView: GPUTextureView, sunView: GPUTextureView, skyShBuf: GPUBuffer): GPUBindGroup {
    if (cachedRenderBG && cachedRenderDepth === depthView && cachedSunView === sunView && cachedSkySh === skyShBuf) {
      return cachedRenderBG
    }
    cachedRenderDepth = depthView
    cachedSunView = sunView
    cachedSkySh = skyShBuf
    cachedRenderBG = device.createBindGroup({
      label: 'debris-shards-render-bg',
      layout: renderBGL,
      entries: [
        { binding: 0, resource: { buffer: uniformBuffer } },
        { binding: 1, resource: { buffer: shardBuffer } },
        { binding: 2, resource: { buffer: visibleShardsBuffer } },
        { binding: 3, resource: { buffer: meshBuffer } },
        { binding: 4, resource: { buffer: skyShBuf } },
        { binding: 5, resource: depthView },
        { binding: 6, resource: sunView },
      ],
    })
    return cachedRenderBG
  }

  function setAnchor(anchor: Vec3): void {
    const dx = anchorX - anchor[0]
    const dy = anchorY - anchor[1]
    const dz = anchorZ - anchor[2]
    if (pendingSpawns > 0 && (dx !== 0 || dy !== 0 || dz !== 0)) {
      for (let i = 0; i < pendingSpawns; i++) {
        const o = i * SHARD_STRIDE_WORDS
        spawnF32[o + 0] += dx
        spawnF32[o + 1] += dy
        spawnF32[o + 2] += dz
      }
    }
    anchorX = anchor[0]; anchorY = anchor[1]; anchorZ = anchor[2]
    if (!anchorInitialized) {
      prevAnchorX = anchorX; prevAnchorY = anchorY; prevAnchorZ = anchorZ
      anchorInitialized = true
    }
  }

  function emitShardRaw(
    px: number, py: number, pz: number,
    vx: number, vy: number, vz: number,
    life: number,
    scale: number,
    surfaceAttr: number,
    meshId: ShardMeshId,
    ox: number, oy: number, oz: number,
    seed: number,
    fadeSeconds = 1.2,
  ): boolean {
    if (pendingSpawns >= maxSpawnsPerFrame || life <= 0) return false
    const o = pendingSpawns * SHARD_STRIDE_WORDS
    // Deterministic initial unit quaternion from seed.
    const a1 = ((seed & 63) / 63) * Math.PI * 2
    const a2 = (((seed >>> 6) & 63) / 63) * Math.PI
    const a3 = (((seed >>> 12) & 63) / 63) * Math.PI * 2
    const c1 = Math.cos(a1 * 0.5), s1 = Math.sin(a1 * 0.5)
    const c2 = Math.cos(a2 * 0.5), s2 = Math.sin(a2 * 0.5)
    const c3 = Math.cos(a3 * 0.5), s3 = Math.sin(a3 * 0.5)
    const qx = s1 * c2 * c3 - c1 * s2 * s3
    const qy = c1 * s2 * c3 + s1 * c2 * s3
    const qz = c1 * c2 * s3 - s1 * s2 * c3
    const qw = c1 * c2 * c3 + s1 * s2 * s3
    const qInv = 1 / (Math.hypot(qx, qy, qz, qw) || 1)

    spawnF32[o + 0] = px - anchorX
    spawnF32[o + 1] = py - anchorY
    spawnF32[o + 2] = pz - anchorZ
    spawnF32[o + 3] = -1 // fresh marker
    spawnF32[o + 4] = vx
    spawnF32[o + 5] = vy
    spawnF32[o + 6] = vz
    spawnF32[o + 7] = life
    spawnF32[o + 8] = qx * qInv
    spawnF32[o + 9] = qy * qInv
    spawnF32[o + 10] = qz * qInv
    spawnF32[o + 11] = qw * qInv
    spawnU32[o + 12] = surfaceAttr >>> 0
    spawnU32[o + 13] = (floatToF16Bits(Math.max(0.08, scale)) | (floatToF16Bits(0.0) << 16)) >>> 0
    spawnU32[o + 14] = (
      packSnorm8(ox * 0.05)
      | (packSnorm8(oy * 0.05) << 8)
      | (packSnorm8(oz * 0.05) << 16)
    ) >>> 0
    const fadeTenths = Math.max(4, Math.min(40, Math.round(fadeSeconds * 10)))
    spawnU32[o + 15] = ((meshId & 7) | ((seed & 255) << 8) | (fadeTenths << 20)) >>> 0
    pendingSpawns++
    if (simTime + life > liveUntil) liveUntil = simTime + life
    return true
  }

  function emitShardBurst(opts: ShardBurstOptions): number {
    const count = Math.max(0, Math.min(opts.count | 0, maxSpawnsPerFrame - pendingSpawns))
    if (count <= 0) return 0
    const rad = Math.max(1.5, opts.radius)
    const baseSpeed = opts.speed ?? (44 + Math.min(rad * 3.8, 155))
    const mat = opts.material ?? 'mixed'
    const minLife = Math.max(0.5, opts.minLife ?? 5.0)
    const maxLife = Math.max(minLife, opts.maxLife ?? 10.0)
    const sizeMul = Math.max(0.25, opts.sizeScale ?? 1.0)
    const hasNormal = Boolean(opts.normal)
    const nx = opts.normal ? opts.normal[0] : 0
    const ny = opts.normal ? opts.normal[1] : 0.45
    const nz = opts.normal ? opts.normal[2] : 0
    const baseFromKind = opts.struckKind !== undefined ? surfaceAttrFromVoxel(opts.struckKind, opts.color) : null

    let emitted = 0
    for (let i = 0; i < count; i++) {
      seedState = (Math.imul(seedState, 1664525) + 1013904223) >>> 0
      const u0 = (seedState & 0xffff) / 65535
      const u1 = ((seedState >>> 16) & 0xffff) / 65535
      seedState = (Math.imul(seedState, 1664525) + 1013904223) >>> 0
      const u2 = (seedState & 0xffff) / 65535
      const u3 = ((seedState >>> 16) & 0xffff) / 65535

      const theta = u0 * Math.PI * 2
      const zSphere = u1 * 2 - 1
      const rPlane = Math.sqrt(Math.max(0, 1 - zSphere * zSphere))
      let dx = Math.cos(theta) * rPlane
      let dy = zSphere
      let dz = Math.sin(theta) * rPlane
      if (hasNormal) {
        dx = dx * 0.65 + nx * 0.95
        dy = dy * 0.65 + ny * 0.95
        dz = dz * 0.65 + nz * 0.95
      } else {
        dy = dy * 0.72 + 0.50
      }
      const dLen = Math.hypot(dx, dy, dz) || 1
      dx /= dLen; dy /= dLen; dz /= dLen

      const spawnR = rad * (0.12 + 0.65 * Math.cbrt(u2))
      const px = opts.center[0] + dx * spawnR
      const py = opts.center[1] + dy * spawnR
      const pz = opts.center[2] + dz * spawnR

      let meshId: ShardMeshId = opts.meshId ?? SHARD_MESH_CONCRETE
      let attr: number
      let scaleBase = 0.85

      if (opts.surfaceAttr !== undefined) {
        attr = opts.surfaceAttr >>> 0
        if (opts.meshId === undefined) {
          const mClass = (attr >>> 16) & 15
          meshId = mClass === 11 ? SHARD_MESH_GLASS
            : mClass === 12 ? SHARD_MESH_STEEL
            : mClass === 10 ? SHARD_MESH_WOOD
            : mClass === 8 || mClass === 9 ? SHARD_MESH_MASONRY
            : mClass === 15 ? SHARD_MESH_EMBER
            : SHARD_MESH_CONCRETE
        }
        scaleBase = meshId === SHARD_MESH_GLASS ? 0.65 : meshId === SHARD_MESH_WOOD ? 0.95 : 0.85
      } else if (baseFromKind && mat === 'mixed' && u3 >= 0.25) {
        attr = baseFromKind.attr
        meshId = opts.meshId ?? baseFromKind.meshId
        scaleBase = meshId === SHARD_MESH_GLASS ? 0.68 : 0.88
      } else {
        let pick = mat
        if (mat === 'mixed') {
          if (u3 < 0.26) pick = 'brick'
          else if (u3 < 0.50) pick = 'concrete'
          else if (u3 < 0.70) pick = 'glass'
          else if (u3 < 0.84) pick = 'metal'
          else if (u3 < 0.94) pick = 'wood'
          else pick = 'ember'
        }
        const shade = 0.82 + 0.30 * u0
        if (pick === 'glass') {
          meshId = opts.meshId ?? SHARD_MESH_GLASS
          scaleBase = 0.66
          attr = packShardSurfaceAttr(0.72 * shade, 0.86 * shade, 0.94 * shade, 11, 0.06, 0.14, 0.0, true, true)
        } else if (pick === 'metal') {
          meshId = opts.meshId ?? SHARD_MESH_STEEL
          scaleBase = 0.82
          attr = packShardSurfaceAttr(0.66 * shade, 0.70 * shade, 0.75 * shade, 12, 0.24, 0.92, 0.0, true, false)
        } else if (pick === 'wood') {
          meshId = opts.meshId ?? SHARD_MESH_WOOD
          scaleBase = 0.96
          attr = packShardSurfaceAttr(0.56 * shade, 0.38 * shade, 0.22 * shade, 10, 0.72, 0.0, 0.0, true, false)
        } else if (pick === 'brick') {
          meshId = opts.meshId ?? SHARD_MESH_MASONRY
          scaleBase = 0.86
          attr = packShardSurfaceAttr(0.72 * shade, 0.34 * shade, 0.23 * shade, 8, 0.88, 0.0, 0.0, true, false)
        } else if (pick === 'ember' || pick === 'spark') {
          meshId = opts.meshId ?? SHARD_MESH_EMBER
          scaleBase = 0.54
          attr = packShardSurfaceAttr(1.0, 0.68, 0.24, 15, 0.22, 0.15, 3.6, true, false)
        } else {
          meshId = opts.meshId ?? SHARD_MESH_CONCRETE
          scaleBase = 0.90
          attr = packShardSurfaceAttr(0.56 * shade, 0.54 * shade, 0.51 * shade, 7, 0.84, 0.0, 0.0, true, false)
        }
      }

      const spd = baseSpeed * (0.42 + 1.05 * u2)
      const life = minLife + (maxLife - minLife) * u1
      const scale = (scaleBase + 0.65 * u2) * sizeMul
      const ox = (u0 - 0.5) * 26.0
      const oy = (u1 - 0.5) * 26.0
      const oz = (u2 - 0.5) * 26.0
      if (emitShardRaw(px, py, pz, dx * spd, dy * spd + 12, dz * spd, life, scale, attr, meshId, ox, oy, oz, seedState, 1.2)) {
        emitted++
      }
    }
    return emitted
  }

  function step(encoder: GPUCommandEncoder, opts: DebrisShardsStepOptions): void {
    const dt = Math.max(0, opts.dt)
    simTime += dt

    const emitAnchorX = anchorX, emitAnchorY = anchorY, emitAnchorZ = anchorZ
    if (opts.anchor) setAnchor(opts.anchor)
    const shiftX = prevAnchorX - anchorX
    const shiftY = prevAnchorY - anchorY
    const shiftZ = prevAnchorZ - anchorZ
    prevAnchorX = anchorX; prevAnchorY = anchorY; prevAnchorZ = anchorZ
    const sdx = emitAnchorX - anchorX, sdy = emitAnchorY - anchorY, sdz = emitAnchorZ - anchorZ
    if (pendingSpawns > 0 && (sdx !== 0 || sdy !== 0 || sdz !== 0)) {
      for (let i = 0; i < pendingSpawns; i++) {
        const o = i * SHARD_STRIDE_WORDS
        spawnF32[o + 0] += sdx
        spawnF32[o + 1] += sdy
        spawnF32[o + 2] += sdz
      }
    }

    const spawnCount = pendingSpawns
    if (spawnCount > 0) {
      device.queue.writeBuffer(spawnBuffer, 0, spawnU32, 0, spawnCount * SHARD_STRIDE_WORDS)
      pendingSpawns = 0
    }

    const vw = Math.max(1, opts.viewport[0])
    const vh = Math.max(1, opts.viewport[1])
    const aspect = vw / vh
    const near = opts.near ?? NEAR
    const far = opts.far ?? FAR
    const cam = opts.camera
    const sun = opts.sun ?? [0.5088, 0.7632, 0.3976]
    const sunLen = Math.hypot(sun[0], sun[1], sun[2]) || 1
    const vox = opts.voxelWorld ?? null
    const minPx = opts.minPixelSize ?? 1.0
    const flags =
      (opts.groundBounce !== false ? 1 : 0)
      | (opts.screenBounce && opts.collisionDepth ? 2 : 0)
      | (opts.frustumCull !== false ? 4 : 0)
      | (vox ? 8 : 0)
      | (vox?.paged ? 16 : 0)
      | (minPx > 0 ? 32 : 0)

    const relEyeX = cam.eye[0] - anchorX
    const relEyeY = cam.eye[1] - anchorY
    const relEyeZ = cam.eye[2] - anchorZ

    const sl = opts.sunLighting ?? null
    const sunCol = sl?.sunColor ?? [2.6, 2.35, 1.95]

    // Pack 368-byte ShardUniforms (23 * vec4).
    uniformF32[0] = relEyeX; uniformF32[1] = relEyeY; uniformF32[2] = relEyeZ; uniformF32[3] = dt
    uniformF32[4] = cam.right[0]; uniformF32[5] = cam.right[1]; uniformF32[6] = cam.right[2]; uniformF32[7] = aspect
    uniformF32[8] = cam.up[0]; uniformF32[9] = cam.up[1]; uniformF32[10] = cam.up[2]; uniformF32[11] = cam.tanHalf
    uniformF32[12] = cam.forward[0]; uniformF32[13] = cam.forward[1]; uniformF32[14] = cam.forward[2]; uniformF32[15] = near
    uniformF32[16] = sun[0] / sunLen; uniformF32[17] = sun[1] / sunLen; uniformF32[18] = sun[2] / sunLen; uniformF32[19] = opts.day ?? 1
    uniformF32[20] = sl ? sl.sunU[0] : 1; uniformF32[21] = sl ? sl.sunU[1] : 0; uniformF32[22] = sl ? sl.sunU[2] : 0; uniformF32[23] = sl ? sl.sunFar : 0
    uniformF32[24] = sl ? sl.sunV[0] : 0; uniformF32[25] = sl ? sl.sunV[1] : 0; uniformF32[26] = sl ? sl.sunV[2] : 1; uniformF32[27] = sl ? sl.sunScale : 1
    uniformF32[28] = sl ? sl.sunBase[0] : 0; uniformF32[29] = sl ? sl.sunBase[1] : 0; uniformF32[30] = sl ? sl.sunSide : 1; uniformF32[31] = sl ? sl.sunAroundTexels : 1e6
    uniformF32[32] = sunCol[0]; uniformF32[33] = sunCol[1]; uniformF32[34] = sunCol[2]; uniformF32[35] = sl ? (sl.sunLayer & 255) + 256 : 0
    uniformF32[36] = opts.gravity ?? -98
    uniformF32[37] = (opts.groundY ?? 0) - anchorY
    uniformF32[38] = 12.0 // resting speed threshold (cells/s = 1.2 m/s)
    uniformF32[39] = simTime
    uniformF32[40] = vw; uniformF32[41] = vh; uniformF32[42] = far; uniformF32[43] = minPx
    uniformU32[44] = capacity; uniformU32[45] = capacityMask; uniformU32[46] = spawnCount; uniformU32[47] = flags

    relCamScratch.eye[0] = relEyeX; relCamScratch.eye[1] = relEyeY; relCamScratch.eye[2] = relEyeZ
    relCamScratch.forward = cam.forward; relCamScratch.right = cam.right; relCamScratch.up = cam.up; relCamScratch.tanHalf = cam.tanHalf
    writeFrustumPlanesFromCamera(uniformF32, 48, relCamScratch, aspect, near, far)

    uniformF32[72] = shiftX; uniformF32[73] = shiftY; uniformF32[74] = shiftZ; uniformF32[75] = 0
    if (vox) {
      uniformI32[76] = Math.round(vox.origin[0] - anchorX)
      uniformI32[77] = Math.round(vox.origin[1] - anchorY)
      uniformI32[78] = Math.round(vox.origin[2] - anchorZ)
      uniformI32[79] = vox.slots
      uniformU32[80] = vox.grid[0] * 64; uniformU32[81] = vox.grid[1] * 64; uniformU32[82] = vox.grid[2] * 64; uniformU32[83] = 0
      uniformU32[84] = vox.wrap[0]; uniformU32[85] = vox.wrap[1]; uniformU32[86] = vox.wrap[2]; uniformU32[87] = 0
      uniformU32[88] = vox.grid[0]; uniformU32[89] = vox.grid[1]; uniformU32[90] = vox.grid[2]; uniformU32[91] = 0
    } else {
      for (let i = 76; i < 92; i++) uniformU32[i] = 0
    }
    const drawn = sl?.drawn
    if (drawn && drawn.length >= 8) {
      for (let i = 0; i < 8; i++) uniformU32[92 + i] = drawn[i] >>> 0
    } else {
      for (let i = 0; i < 8; i++) uniformU32[92 + i] = 0xffffffff
    }

    device.queue.writeBuffer(uniformBuffer, 0, uniformU32)
    device.queue.writeBuffer(indirectBuffer, 0, indirectReset)

    const bg = getComputeBG(opts.collisionDepth ?? dummyDepthView, vox?.poolBuffer ?? dummyVoxelPool, vox?.topBuffer ?? dummyVoxelTop)
    const pass = encoder.beginComputePass({
      label: 'debris-shards-compute',
      ...(opts.timestampWrites ? { timestampWrites: opts.timestampWrites } : {}),
    })
    pass.setBindGroup(0, bg)
    if (spawnCount > 0) {
      pass.setPipeline(spawnPipe)
      pass.dispatchWorkgroups(Math.ceil(spawnCount / 64))
    }
    pass.setPipeline(stepPipe)
    pass.dispatchWorkgroups(Math.ceil(capacity / 64))
    pass.end()
    dispatches++
  }

  function draw(renderPass: GPURenderPassEncoder, opts: DebrisShardsDrawOptions): void {
    const pipe = opts.withReactive && renderReactivePipe ? renderReactivePipe : renderPipe
    renderPass.setPipeline(pipe)
    renderPass.setBindGroup(0, getRenderBG(opts.depth, opts.sunMap ?? dummySunView, opts.skySh ?? dummySkySh))
    renderPass.setIndexBuffer(indexBuffer, 'uint32')
    renderPass.drawIndexedIndirect(indirectBuffer, 0)
  }

  function clear(encoder: GPUCommandEncoder): void {
    pendingSpawns = 0
    liveUntil = simTime
    encoder.clearBuffer(shardBuffer)
    encoder.clearBuffer(simStateBuffer)
    device.queue.writeBuffer(indirectBuffer, 0, indirectReset)
  }

  function destroy(): void {
    uniformBuffer.destroy()
    shardBuffer.destroy()
    spawnBuffer.destroy()
    simStateBuffer.destroy()
    visibleShardsBuffer.destroy()
    indirectBuffer.destroy()
    meshBuffer.destroy()
    indexBuffer.destroy()
    dummyDepthTex.destroy()
    dummyVoxelPool.destroy()
    dummyVoxelTop.destroy()
    dummySunTex.destroy()
    dummySkySh.destroy()
  }

  return {
    capacity,
    maxSpawnsPerFrame,
    shardBuffer,
    visibleShardsBuffer,
    indirectBuffer,
    meshBuffer,
    indexBuffer,
    get active() { return pendingSpawns > 0 || simTime < liveUntil + 0.1 },
    get dispatches() { return dispatches },
    setAnchor,
    emitShardRaw,
    emitShardBurst,
    step,
    draw,
    clear,
    destroy,
  }
}
