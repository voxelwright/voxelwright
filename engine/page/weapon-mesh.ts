// Real 3D `.glb` weapon assets (`engine/sf/weapons/*.glb`) and zero-dependency glTF 2.0 parser (#1084).
//
// Each shipped `.glb` is normalized by `engine/sf/sketchfab-fetch.ts` into canonical glTF 2.0 weapon space:
//   - Origin (0, 0, 0) = right-hand grip center
//   - +X = right, +Y = up (sights), -Z = forward (barrel / emitter), units in meters
// `parseWeaponGlb()` evaluates the rest-pose scene graph and converts positions & normals directly into
// Voxelwright's `handR` 10 cm cell frame (+X right, -Y forward, -Z up; determinant +1, winding preserved).
import type { FirearmId } from './sound/combat.ts'

type V3 = readonly [number, number, number]
export type ActiveWeaponToolName = 'saber' | 'rifle' | FirearmId | 'rocket' | 'laser'
export type WeaponToolName = ActiveWeaponToolName | 'grapple' | 'tennis'

/** Legacy flat-shaded vertex stride (10 floats: pos3, norm3, rgba/rough4), retained for custom meshes. */
export const WEAPON_VERTEX_FLOATS = 10
/** Textured PBR GLB vertex stride (8 floats: pos3, norm3, uv2) in `handR` 10 cm cell coordinates. */
export const WEAPON_GLB_VERTEX_FLOATS = 8

export interface WeaponGlbImage {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly mimeType: string
}

export interface WeaponGlbMaterial {
  readonly baseColorFactor: readonly [number, number, number, number]
  readonly metallicFactor: number
  readonly roughnessFactor: number
  readonly emissiveFactor: readonly [number, number, number]
  readonly alphaMode: 'OPAQUE' | 'MASK' | 'BLEND'
  readonly alphaCutoff: number
  readonly baseColorImage: number
  readonly metallicRoughnessImage: number
  readonly doubleSided: boolean
}

export interface WeaponGlbPrimitive {
  /** Interleaved `[px, py, pz, nx, ny, nz, u, v]` vertices in `handR` 10 cm cells. */
  readonly vertices: Float32Array<ArrayBuffer>
  /** Triangle list indices. */
  readonly indices: Uint32Array<ArrayBuffer>
  readonly material: WeaponGlbMaterial
  /** The name of the scene's own node it hangs from, for a thing drawn in parts that move (`WeaponMesh.part`). */
  readonly part: string
}

export interface WeaponGlbAsset {
  readonly primitives: readonly WeaponGlbPrimitive[]
  readonly images: readonly WeaponGlbImage[]
  /** Muzzle / emitter anchor in `handR` 10 cm cells (from the `.glb`'s `Muzzle` node when present). */
  readonly muzzle: V3 | null
  readonly triangles: number
}

export interface WeaponMesh {
  readonly id: WeaponToolName | 'jetpack'
  /** Only what hangs from this one of the `.glb`'s top nodes is drawn, or all of it. */
  readonly part?: string
  /** How brightly what glows in it glows, over what its materials say (1 with none). Changed in place. */
  glow?: number
  /** URL of the normalized `.glb` served at `/weapons/<id>.glb`, or `null` for retired/procedural entries. */
  readonly glbUrl: string | null
  /** Muzzle / emitter anchor in `handR`-local 10 cm cells (updated in place if a local `.glb` override supplies a different `Muzzle` node). */
  readonly muzzle: [number, number, number]
  /** Optional legacy vertex-colored fallback buffer (empty for `.glb`-backed weapons). */
  readonly vertices: Float32Array<ArrayBuffer>
  /** Drawn in another metal than its own: the same model, its painted detail read as light and dark of that metal. */
  readonly finish?: 'gold'
}

/** Synchronizes a descriptor's live `muzzle` anchor with the loaded `.glb`'s `Muzzle` node so local overrides stay aligned with combat. */
export function syncWeaponMuzzle(mesh: WeaponMesh, parsedMuzzle: V3 | null): void {
  if (!parsedMuzzle) return
  if (
    !Number.isFinite(parsedMuzzle[0]) ||
    !Number.isFinite(parsedMuzzle[1]) ||
    !Number.isFinite(parsedMuzzle[2])
  ) return
  mesh.muzzle[0] = parsedMuzzle[0]
  mesh.muzzle[1] = parsedMuzzle[1]
  mesh.muzzle[2] = parsedMuzzle[2]
}

/** What a loaded weapon fills, by its url (`handR`-local cells): a middle and three half sizes for each of `SLICES` lengths along it. Near-eye.ts asks it. */
export const weaponBoxes = new Map<string, Float32Array>()
const SLICES = 6
/** Takes the boxes of a parsed weapon. An edge is cut where it goes from one length into the next: a barrel has corners at its ends only. */
export function learnWeaponBoxes(url: string, { primitives }: Pick<WeaponGlbAsset, 'primitives'>): void {
  const F = WEAPON_GLB_VERTEX_FLOATS
  let low = Infinity, high = -Infinity
  for (const { vertices } of primitives) for (let i = 1; i < vertices.length; i += F) { low = Math.min(low, vertices[i]); high = Math.max(high, vertices[i]) }
  if (!(high > low)) return
  const least = new Float32Array(SLICES * 3).fill(Infinity), most = new Float32Array(SLICES * 3).fill(-Infinity), long = (high - low) / SLICES
  for (const { vertices: V, indices } of primitives) for (let t = 0; t < indices.length; t++) {
    const a = indices[t] * F, b = indices[t % 3 === 2 ? t - 2 : t + 1] * F, from = V[a + 1], by = V[b + 1] - from
    for (let s = 0; s < SLICES; s++) {
      const y0 = low + long * s, y1 = y0 + long
      if (Math.max(from, from + by) < y0 || Math.min(from, from + by) > y1) continue
      const u0 = by ? (y0 - from) / by : 0, u1 = by ? (y1 - from) / by : 1
      for (const u of [Math.max(0, Math.min(u0, u1)), Math.min(1, Math.max(u0, u1))]) for (let k = 0; k < 3; k++) {
        const x = V[a + k] + (V[b + k] - V[a + k]) * u, o = s * 3 + k
        if (x < least[o]) least[o] = x
        if (x > most[o]) most[o] = x
      }
    }
  }
  const out = new Float32Array(SLICES * 6)
  for (let s = 0; s < SLICES; s++) for (let k = 0; k < 3; k++) {
    const a = least[s * 3 + k], b = most[s * 3 + k]
    out[s * 6 + k] = a <= b ? (a + b) / 2 : 0
    out[s * 6 + 3 + k] = a <= b ? (b - a) / 2 : -1
  }
  weaponBoxes.set(url, out)
}

export interface WeaponMount {
  weaponMesh: WeaponMesh
  handR: Float64Array
  /** As `Person.ghost` (people.ts). */
  ghost?: number
  /** How much of whoever carries it is drawn (`NearEye.fade`), where that is not all. */
  fade?: number
}

/** Active 8-weapon roster with normalized `.glb` assets (`rifle` aliases `ak47`). */
export const ACTIVE_WEAPONS: readonly ActiveWeaponToolName[] = [
  'sixSeven',
  'deagle',
  'mac10',
  'ak47',
  'awp',
  'rocket',
  'laser',
  'saber',
]

const EMPTY_VERTS = new Float32Array(0)

const glbWeapon = (id: ActiveWeaponToolName, file: string, muzzle: V3): WeaponMesh => ({
  id,
  glbUrl: `/weapons/${file}`,
  muzzle: [muzzle[0], muzzle[1], muzzle[2]],
  vertices: EMPTY_VERTS,
})

const retiredWeapon = (id: 'grapple' | 'tennis', muzzle: V3): WeaponMesh => ({
  id,
  glbUrl: null,
  muzzle: [muzzle[0], muzzle[1], muzzle[2]],
  vertices: EMPTY_VERTS,
})

const ak47Mesh = glbWeapon('ak47', 'ak47.glb', [0, -6.624, -0.9677])

export const WEAPON_MESHES: Readonly<Record<WeaponToolName, WeaponMesh>> = {
  saber: glbWeapon('saber', 'saber.glb', [0, -1.45, -0.0039]),
  sixSeven: glbWeapon('sixSeven', 'sixSeven.glb', [0, -2.184, -1.0511]),
  deagle: glbWeapon('deagle', 'deagle.glb', [0, -2.73, -1.1148]),
  mac10: glbWeapon('mac10', 'mac10.glb', [0, -2.538, -0.8528]),
  ak47: ak47Mesh,
  rifle: ak47Mesh,
  awp: glbWeapon('awp', 'awp.glb', [0, -8.804, -0.8416]),
  rocket: glbWeapon('rocket', 'rocket.glb', [0, -4.944, -1.0263]),
  laser: glbWeapon('laser', 'laser.glb', [0, -4.2, -0.925]),
  // Retired from the player-facing roster for now; kept as empty descriptors for low-level combat tests.
  grapple: retiredWeapon('grapple', [0, -3.95, -0.35]),
  tennis: retiredWeapon('tennis', [0, -4.9, 0]),
}

/** The golden RPG (#2450): the launcher as it is, plated. It shares the launcher's muzzle, which its loaded model may move. */
export const GOLDEN_ROCKET_MESH: WeaponMesh = { ...WEAPON_MESHES.rocket, finish: 'gold' }

// ── Zero-dependency glTF 2.0 `.glb` parser (runs in browser and Node) ────────

interface GltfNode {
  name?: string
  mesh?: number
  skin?: number
  children?: number[]
  matrix?: number[]
  translation?: number[]
  rotation?: number[]
  scale?: number[]
}

interface GltfAccessor {
  bufferView?: number
  byteOffset?: number
  componentType: number
  count: number
  type: string
  normalized?: boolean
}

interface GltfBufferView {
  buffer: number
  byteOffset?: number
  byteLength: number
  byteStride?: number
}

interface GltfMaterial {
  doubleSided?: boolean
  alphaMode?: 'OPAQUE' | 'MASK' | 'BLEND'
  alphaCutoff?: number
  emissiveFactor?: number[]
  extensions?: {
    KHR_materials_emissive_strength?: { emissiveStrength?: number }
  }
  pbrMetallicRoughness?: {
    baseColorFactor?: number[]
    baseColorTexture?: { index: number }
    metallicFactor?: number
    roughnessFactor?: number
    metallicRoughnessTexture?: { index: number }
  }
}

interface GltfJson {
  scenes?: { nodes?: number[] }[]
  scene?: number
  nodes?: GltfNode[]
  meshes?: {
    name?: string
    primitives: {
      attributes: Record<string, number>
      indices?: number
      material?: number
      mode?: number
    }[]
  }[]
  accessors?: GltfAccessor[]
  bufferViews?: GltfBufferView[]
  materials?: GltfMaterial[]
  textures?: { source?: number }[]
  images?: { bufferView?: number; mimeType?: string }[]
}

const ACCESSOR_COMPS: Readonly<Record<string, number>> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
}

const COMP_BYTES: Readonly<Record<number, number>> = {
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
}

function identity4(): Float64Array {
  const m = new Float64Array(16)
  m[0] = m[5] = m[10] = m[15] = 1
  return m
}

function mul4(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(16)
  for (let c = 0; c < 4; c++) {
    const b0 = b[c * 4], b1 = b[c * 4 + 1], b2 = b[c * 4 + 2], b3 = b[c * 4 + 3]
    out[c * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3
    out[c * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3
    out[c * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3
    out[c * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3
  }
  return out
}

function nodeLocalMatrix(n: GltfNode): Float64Array {
  if (n.matrix && n.matrix.length === 16) return Float64Array.from(n.matrix)
  const m = identity4()
  const [tx, ty, tz] = n.translation ?? [0, 0, 0]
  const [qx, qy, qz, qw] = n.rotation ?? [0, 0, 0, 1]
  const [sx, sy, sz] = n.scale ?? [1, 1, 1]
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz
  const xx = qx * x2, xy = qx * y2, xz = qx * z2
  const yy = qy * y2, yz = qy * z2, zz = qz * z2
  const wx = qw * x2, wy = qw * y2, wz = qw * z2
  m[0] = (1 - (yy + zz)) * sx
  m[1] = (xy + wz) * sx
  m[2] = (xz - wy) * sx
  m[4] = (xy - wz) * sy
  m[5] = (1 - (xx + zz)) * sy
  m[6] = (yz + wx) * sy
  m[8] = (xz + wy) * sz
  m[9] = (yz - wx) * sz
  m[10] = (1 - (xx + yy)) * sz
  m[12] = tx
  m[13] = ty
  m[14] = tz
  return m
}

function det3(m: Float64Array): number {
  return (
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[4] * (m[1] * m[10] - m[2] * m[9]) +
    m[8] * (m[1] * m[6] - m[2] * m[5])
  )
}

/** Upper-3x3 cofactor matrix (proportional to inverse-transpose; safe for non-uniform scale). */
function normalMat3(m: Float64Array): Float64Array {
  const c = new Float64Array(9)
  c[0] = m[5] * m[10] - m[6] * m[9]
  c[1] = -(m[4] * m[10] - m[6] * m[8])
  c[2] = m[4] * m[9] - m[5] * m[8]
  c[3] = -(m[1] * m[10] - m[2] * m[9])
  c[4] = m[0] * m[10] - m[2] * m[8]
  c[5] = -(m[0] * m[9] - m[1] * m[8])
  c[6] = m[1] * m[6] - m[2] * m[5]
  c[7] = -(m[0] * m[6] - m[2] * m[4])
  c[8] = m[0] * m[5] - m[1] * m[4]
  if (det3(m) < 0) for (let i = 0; i < 9; i++) c[i] = -c[i]
  return c
}

function readScalar(dv: DataView, byteOffset: number, componentType: number, normalized: boolean): number {
  switch (componentType) {
    case 5126: return dv.getFloat32(byteOffset, true)
    case 5125: return dv.getUint32(byteOffset, true)
    case 5123: {
      const v = dv.getUint16(byteOffset, true)
      return normalized ? v / 65535 : v
    }
    case 5122: {
      const v = dv.getInt16(byteOffset, true)
      return normalized ? Math.max(-1, v / 32767) : v
    }
    case 5121: {
      const v = dv.getUint8(byteOffset)
      return normalized ? v / 255 : v
    }
    case 5120: {
      const v = dv.getInt8(byteOffset)
      return normalized ? Math.max(-1, v / 127) : v
    }
    default:
      throw new Error(`Unsupported glTF accessor componentType ${componentType}`)
  }
}

function readAccessorFloats(gltf: GltfJson, bin: DataView, accIdx: number): Float32Array {
  const acc = gltf.accessors?.[accIdx]
  if (!acc || acc.bufferView === undefined) throw new Error(`Missing glTF accessor ${accIdx}`)
  const bv = gltf.bufferViews?.[acc.bufferView]
  if (!bv) throw new Error(`Missing glTF bufferView ${acc.bufferView}`)
  const comps = ACCESSOR_COMPS[acc.type]
  const compBytes = COMP_BYTES[acc.componentType]
  if (!comps || !compBytes) throw new Error(`Unsupported glTF accessor ${acc.type}/${acc.componentType}`)
  const stride = bv.byteStride ?? comps * compBytes
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  const norm = Boolean(acc.normalized)
  const out = new Float32Array(acc.count * comps)
  for (let i = 0; i < acc.count; i++) {
    const row = base + i * stride
    for (let k = 0; k < comps; k++) {
      out[i * comps + k] = readScalar(bin, row + k * compBytes, acc.componentType, norm)
    }
  }
  return out
}

function readIndices(gltf: GltfJson, bin: DataView, accIdx: number): Uint32Array<ArrayBuffer> {
  const acc = gltf.accessors?.[accIdx]
  if (!acc || acc.bufferView === undefined) throw new Error(`Missing glTF index accessor ${accIdx}`)
  const bv = gltf.bufferViews?.[acc.bufferView]
  if (!bv) throw new Error(`Missing glTF index bufferView ${acc.bufferView}`)
  const compBytes = COMP_BYTES[acc.componentType]
  if (!compBytes) throw new Error(`Unsupported glTF index componentType ${acc.componentType}`)
  const stride = bv.byteStride ?? compBytes
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  const out = new Uint32Array(acc.count)
  for (let i = 0; i < acc.count; i++) {
    out[i] = readScalar(bin, base + i * stride, acc.componentType, false) >>> 0
  }
  return out
}

/** Parses a normalized `.glb` weapon asset into `handR`-local 10 cm cell primitives + embedded PBR images. */
export function parseWeaponGlb(buffer: ArrayBuffer | Uint8Array): WeaponGlbAsset {
  const u8 = buffer instanceof Uint8Array
    ? buffer
    : new Uint8Array(buffer)
  if (u8.byteLength < 20) throw new Error('Weapon GLB too short')
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('Weapon GLB invalid magic')
  if (dv.getUint32(4, true) !== 2) throw new Error('Weapon GLB unsupported version')

  let gltf: GltfJson | null = null
  let binSlice: Uint8Array | null = null
  let offset = 12
  while (offset + 8 <= u8.byteLength) {
    const chunkLen = dv.getUint32(offset, true)
    const chunkType = dv.getUint32(offset + 4, true)
    const start = offset + 8
    const end = start + chunkLen
    if (end > u8.byteLength) throw new Error('Weapon GLB truncated chunk')
    if (chunkType === 0x4e4f534a) {
      gltf = JSON.parse(new TextDecoder().decode(u8.subarray(start, end))) as GltfJson
    } else if (chunkType === 0x004e4942) {
      binSlice = u8.subarray(start, end)
    }
    offset = end
  }
  if (!gltf || !binSlice) throw new Error('Weapon GLB missing JSON or BIN chunk')

  const binDv = new DataView(binSlice.buffer, binSlice.byteOffset, binSlice.byteLength)
  const nodes = gltf.nodes ?? []
  const worldMats: Float64Array[] = new Array(nodes.length), partOf: string[] = new Array(nodes.length)
  const visit = (idx: number, parentMat: Float64Array, part?: string) => {
    const n = nodes[idx]
    if (!n) return
    const w = mul4(parentMat, nodeLocalMatrix(n))
    worldMats[idx] = w
    partOf[idx] = part ?? n.name ?? ''
    if (n.children) {
      for (const c of n.children) visit(c, w, partOf[idx])
    }
  }
  const scene = gltf.scenes?.[gltf.scene ?? 0] ?? gltf.scenes?.[0]
  const roots = scene?.nodes ?? nodes.map((_, i) => i)
  const idMat = identity4()
  for (const r of roots) visit(r, idMat)

  // Extract embedded images into standalone ArrayBuffer-backed slices for Blob/createImageBitmap.
  const images: WeaponGlbImage[] = (gltf.images ?? []).map((img) => {
    if (img.bufferView === undefined) {
      return { bytes: new Uint8Array(new ArrayBuffer(0)), mimeType: img.mimeType || 'image/png' }
    }
    const bv = gltf.bufferViews?.[img.bufferView]
    if (!bv) throw new Error(`Weapon GLB missing image bufferView ${img.bufferView}`)
    const start = bv.byteOffset ?? 0
    const copy = new Uint8Array(new ArrayBuffer(bv.byteLength))
    copy.set(binSlice!.subarray(start, start + bv.byteLength))
    return { bytes: copy, mimeType: img.mimeType || 'image/png' }
  })

  let muzzle: V3 | null = null
  const primitives: WeaponGlbPrimitive[] = []
  let triangles = 0

  for (let ni = 0; ni < nodes.length; ni++) {
    const node = nodes[ni]
    const wm = worldMats[ni]
    if (!node || !wm) continue
    if (node.name === 'Muzzle') {
      // glTF meters (+X right, +Y up, -Z fwd) -> handR 10 cm cells (+X right, -Y fwd, -Z up)
      muzzle = [wm[12] * 10, wm[14] * 10, -wm[13] * 10]
    }
    if (node.mesh === undefined) continue
    const mesh = gltf.meshes?.[node.mesh]
    if (!mesh) continue
    // Per glTF 2.0 §3.7.3.1, a skinned mesh ignores its own node transform; in rest bind pose
    // `world(joint) * inverseBindMatrix == I`, so vertex positions are already in scene-root space.
    const meshMat = node.skin !== undefined ? idMat : wm
    const nm = normalMat3(meshMat)
    const mirrored = det3(meshMat) < 0

    for (const prim of mesh.primitives) {
      if (prim.mode !== undefined && prim.mode !== 4) continue // triangle list only
      const posIdx = prim.attributes.POSITION
      if (posIdx === undefined) continue
      const pos = readAccessorFloats(gltf, binDv, posIdx)
      const vCount = pos.length / 3
      const norm = prim.attributes.NORMAL !== undefined ? readAccessorFloats(gltf, binDv, prim.attributes.NORMAL) : null
      const uv = prim.attributes.TEXCOORD_0 !== undefined ? readAccessorFloats(gltf, binDv, prim.attributes.TEXCOORD_0) : null

      let indices: Uint32Array<ArrayBuffer>
      if (prim.indices !== undefined) {
        indices = readIndices(gltf, binDv, prim.indices)
      } else {
        indices = new Uint32Array(vCount)
        for (let i = 0; i < vCount; i++) indices[i] = i
      }
      if (indices.length < 3) continue
      for (let i = 0; i < indices.length; i++) {
        if (indices[i] >= vCount) {
          throw new Error(`Weapon GLB primitive index[${i}]=${indices[i]} out of bounds (vertexCount=${vCount})`)
        }
      }
      if (mirrored) {
        for (let i = 0; i + 2 < indices.length; i += 3) {
          const tmp = indices[i + 1]
          indices[i + 1] = indices[i + 2]
          indices[i + 2] = tmp
        }
      }

      const verts = new Float32Array(vCount * WEAPON_GLB_VERTEX_FLOATS)
      for (let i = 0; i < vCount; i++) {
        const px = pos[i * 3], py = pos[i * 3 + 1], pz = pos[i * 3 + 2]
        const gx = meshMat[0] * px + meshMat[4] * py + meshMat[8] * pz + meshMat[12]
        const gy = meshMat[1] * px + meshMat[5] * py + meshMat[9] * pz + meshMat[13]
        const gz = meshMat[2] * px + meshMat[6] * py + meshMat[10] * pz + meshMat[14]

        const dst = i * WEAPON_GLB_VERTEX_FLOATS
        // Convert glTF meters -> handR 10 cm cells: [gx*10, gz*10, -gy*10]
        verts[dst] = gx * 10
        verts[dst + 1] = gz * 10
        verts[dst + 2] = -gy * 10

        if (norm) {
          const nx = norm[i * 3], ny = norm[i * 3 + 1], nz = norm[i * 3 + 2]
          const gnx = nm[0] * nx + nm[3] * ny + nm[6] * nz
          const gny = nm[1] * nx + nm[4] * ny + nm[7] * nz
          const gnz = nm[2] * nx + nm[5] * ny + nm[8] * nz
          const inv = 1 / Math.max(1e-8, Math.hypot(gnx, gny, gnz))
          verts[dst + 3] = gnx * inv
          verts[dst + 4] = gnz * inv
          verts[dst + 5] = -gny * inv
        } else {
          verts[dst + 3] = 0
          verts[dst + 4] = 0
          verts[dst + 5] = -1
        }
        verts[dst + 6] = uv ? uv[i * 2] : 0
        verts[dst + 7] = uv ? uv[i * 2 + 1] : 0
      }

      // If source omitted normals, accumulate area-weighted triangle normals cleanly in handR space.
      if (!norm) {
        for (let i = 0; i < vCount; i++) {
          const d = i * WEAPON_GLB_VERTEX_FLOATS
          verts[d + 3] = 0; verts[d + 4] = 0; verts[d + 5] = 0
        }
        for (let i = 0; i + 2 < indices.length; i += 3) {
          const ia = indices[i] * WEAPON_GLB_VERTEX_FLOATS
          const ib = indices[i + 1] * WEAPON_GLB_VERTEX_FLOATS
          const ic = indices[i + 2] * WEAPON_GLB_VERTEX_FLOATS
          const ux = verts[ib] - verts[ia], uy = verts[ib + 1] - verts[ia + 1], uz = verts[ib + 2] - verts[ia + 2]
          const vx = verts[ic] - verts[ia], vy = verts[ic + 1] - verts[ia + 1], vz = verts[ic + 2] - verts[ia + 2]
          const fnx = uy * vz - uz * vy, fny = uz * vx - ux * vz, fnz = ux * vy - uy * vx
          for (const k of [ia, ib, ic]) {
            verts[k + 3] += fnx; verts[k + 4] += fny; verts[k + 5] += fnz
          }
        }
        for (let i = 0; i < vCount; i++) {
          const d = i * WEAPON_GLB_VERTEX_FLOATS
          const l = Math.hypot(verts[d + 3], verts[d + 4], verts[d + 5])
          if (l > 1e-8) {
            verts[d + 3] /= l; verts[d + 4] /= l; verts[d + 5] /= l
          } else {
            verts[d + 5] = -1
          }
        }
      }

      const mat = prim.material !== undefined ? gltf.materials?.[prim.material] : undefined
      const pbr = mat?.pbrMetallicRoughness
      const bcf = pbr?.baseColorFactor ?? [1, 1, 1, 1]
      const ef = mat?.emissiveFactor ?? [0, 0, 0]
      const emissiveStrengthRaw = mat?.extensions?.KHR_materials_emissive_strength?.emissiveStrength
      const emissiveStrength =
        typeof emissiveStrengthRaw === 'number' && Number.isFinite(emissiveStrengthRaw) && emissiveStrengthRaw >= 0
          ? emissiveStrengthRaw
          : 1
      const rawAlphaMode = mat?.alphaMode
      const alphaMode: 'OPAQUE' | 'MASK' | 'BLEND' =
        rawAlphaMode === 'BLEND' || rawAlphaMode === 'MASK' ? rawAlphaMode : 'OPAQUE'
      const alphaCutoff = alphaMode === 'MASK' ? (mat?.alphaCutoff ?? 0.5) : 0
      const texSrc = (texIdx?: number) => {
        if (texIdx === undefined) return -1
        const src = gltf!.textures?.[texIdx]?.source
        return src !== undefined && src >= 0 && src < images.length ? src : -1
      }
      const material: WeaponGlbMaterial = {
        baseColorFactor: [bcf[0] ?? 1, bcf[1] ?? 1, bcf[2] ?? 1, bcf[3] ?? 1],
        metallicFactor: pbr?.metallicFactor ?? 1,
        roughnessFactor: pbr?.roughnessFactor ?? 1,
        emissiveFactor: [
          (ef[0] ?? 0) * emissiveStrength,
          (ef[1] ?? 0) * emissiveStrength,
          (ef[2] ?? 0) * emissiveStrength,
        ],
        alphaMode,
        alphaCutoff,
        baseColorImage: texSrc(pbr?.baseColorTexture?.index),
        metallicRoughnessImage: texSrc(pbr?.metallicRoughnessTexture?.index),
        doubleSided: Boolean(mat?.doubleSided),
      }
      primitives.push({ vertices: verts, indices, material, part: partOf[ni] })
      triangles += Math.floor(indices.length / 3)
    }
  }

  if (primitives.length === 0) throw new Error('Weapon GLB contains no triangle meshes')
  return { primitives, images, muzzle, triangles }
}
