// 32-bit SurfaceAttr packing and pre-baked 3D chipped micro-mesh generator for GPU debris shards (#1778, #1883).
import type { Vec3 } from './gpu-particles.ts'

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

// ── 32-bit SurfaceAttr Packing (engine/core/src/paged/surface.rs) ─

function linearToSrgb(c: number): number {
  const x = Math.max(0, Math.min(1, c))
  return x <= 0.0031308 ? x * 12.92 : 1.055 * (x ** (1 / 2.4)) - 0.055
}

/**
 * Packs a 32-bit `SurfaceAttr` matching `engine/core/src/paged/surface.rs::pack_surface`:
 * - `[15:0]`  sRGB RGB565 albedo
 * - `[19:16]` material class (`0..15`, `kinds.rs`)
 * - `[23:20]` roughness (`round(15 * sqrt(r))`)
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
  const r4 = Math.round(Math.sqrt(Math.max(0, Math.min(1, roughness))) * 15)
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
