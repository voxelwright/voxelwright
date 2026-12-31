// Zero-dependency binary glTF 2.0 (`.glb`) reader, shared by `source-fair.ts`,
// hero module/wheel packers, and mesh helpers.
import { readPng } from './detail.ts'
import type { Floats, Picture } from './shapes.ts'

// The parts of a GLB's JSON that the readers and writers of this folder use, as glTF 2.0 names them.
export interface GltfTextureRef { index: number }
export interface GltfMaterial {
  pbrMetallicRoughness?: { baseColorTexture?: GltfTextureRef; metallicRoughnessTexture?: GltfTextureRef }
  normalTexture?: GltfTextureRef
}
/** `attributes` are accessors by name: `POSITION`, `NORMAL`, `TEXCOORD_0`. `mode` left out is 4, triangles. */
export interface GltfPrimitive { attributes: Record<string, number>; indices?: number; material?: number; mode?: number }
export interface GltfNode { name?: string; mesh?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }
/** `type` is `SCALAR` or `VEC2` to `VEC4`. A sparse accessor may have no `bufferView`; no reader here takes one. */
export interface GltfAccessor { bufferView: number; byteOffset?: number; componentType: number; count: number; type: string; normalized?: boolean; sparse?: unknown; min?: number[]; max?: number[] }
export interface GltfView { buffer?: number; byteOffset?: number; byteLength: number; byteStride?: number }
export interface GltfImage { bufferView?: number; mimeType?: string }
export interface Gltf {
  asset: { version?: string; extras?: Record<string, unknown> }
  scene?: number
  scenes?: { nodes?: number[] }[]
  nodes?: GltfNode[]
  meshes: { primitives: GltfPrimitive[] }[]
  accessors: GltfAccessor[]
  bufferViews: GltfView[]
  buffers?: { byteLength: number }[]
  materials?: GltfMaterial[]
  /** One whose picture is an extension's may have no `source`: a reader here then finds no image. */
  textures?: { source: number }[]
  images?: GltfImage[]
}

/** What `readGlb` gives: every triangle of the scene in one list, with the first material's pictures. */
export interface SceneMesh {
  verts: Floats
  uvs: Floats
  indices: Uint32Array<ArrayBuffer>
  baseTex: Picture | null
  mrTex: Picture | null
  /** With `hero`: a normal for each vertex, which triangles each primitive has, and every material. */
  hero?: {
    normals: Floats
    primitives: ScenePrimitive[]
    materials: { material: GltfMaterial; normalTex: Picture | null }[]
  }
}
export interface ScenePrimitive { firstTriangle: number; triangleCount: number; /** -1 for none. */ material: number }

function mat4Mul(a: Float64Array, b: Float64Array) {
  const o = new Float64Array(16)
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      o[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3]
    }
  }
  return o
}

function nodeMatrix(n: GltfNode) {
  if (n.matrix && n.matrix.length === 16) return Float64Array.from(n.matrix)
  const [tx, ty, tz] = n.translation ?? [0, 0, 0]
  const [qx, qy, qz, qw] = n.rotation ?? [0, 0, 0, 1]
  const [sx, sy, sz] = n.scale ?? [1, 1, 1]
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz
  const xx = qx * x2, xy = qx * y2, xz = qx * z2
  const yy = qy * y2, yz = qy * z2, zz = qz * z2
  const wx = qw * x2, wy = qw * y2, wz = qw * z2
  return Float64Array.from([
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ])
}

/**
 * Parses a binary glTF 2.0 (`.glb`) buffer with zero dependencies.
 * Applies full node hierarchy transforms (matrix/TRS, with negative-determinant winding correction)
 * and decodes embedded PNG `baseColorTexture` and `metallicRoughnessTexture` images.
 */
export function readGlb(bytes: Uint8Array<ArrayBuffer> | ArrayBuffer, { hero = false }: { hero?: boolean } = {}): SceneMesh {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (buf.length < 20) throw new Error('GLB file is too short')
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a valid GLB (bad magic)')
  const version = dv.getUint32(4, true)
  if (version !== 2) throw new Error(`unsupported GLB version ${version} (expected 2)`)

  // The JSON is taken to be glTF 2.0: an index in it that names nothing fails where it is followed.
  let off = 12, json: Gltf | null = null, bin: Uint8Array<ArrayBuffer> | null = null
  while (off + 8 <= buf.length) {
    const len = dv.getUint32(off, true)
    const type = dv.getUint32(off + 4, true)
    const chunk = buf.subarray(off + 8, off + 8 + len)
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk))
    else if (type === 0x004e4942) bin = chunk
    off += 8 + len
  }
  if (!json || !bin) throw new Error('GLB is missing JSON or BIN chunk')

  const dvBin = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const getViewBytes = (bvIdx: number) => {
    const bv = json.bufferViews[bvIdx]
    const start = bv.byteOffset ?? 0
    return bin.subarray(start, start + bv.byteLength)
  }
  const readAccessor = (accIdx: number, wantFloat = false) => {
    const acc = json.accessors[accIdx]
    const bv = json.bufferViews[acc.bufferView]
    const nComp = ({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 } as Record<string, number | undefined>)[acc.type]
    const compBytes = ({ 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 } as Record<number, number | undefined>)[acc.componentType]
    if (!nComp || !compBytes) throw new Error(`unsupported accessor type ${acc.type}/${acc.componentType}`)
    const stride = bv.byteStride || (nComp * compBytes)
    const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
    const norm = !!acc.normalized
    const out = wantFloat || acc.componentType === 5126
      ? new Float32Array(acc.count * nComp)
      : new Uint32Array(acc.count * nComp)
    for (let i = 0; i < acc.count; i++) {
      const p = base + i * stride
      for (let c = 0; c < nComp; c++) {
        const q = p + c * compBytes
        let v = 0
        switch (acc.componentType) {
          case 5126: v = dvBin.getFloat32(q, true); break
          case 5125: v = dvBin.getUint32(q, true); break
          case 5123: v = dvBin.getUint16(q, true); if (norm) v /= 65535; break
          case 5122: v = dvBin.getInt16(q, true); if (norm) v = Math.max(-1, v / 32767); break
          case 5121: v = dvBin.getUint8(q); if (norm) v /= 255; break
          case 5120: v = dvBin.getInt8(q); if (norm) v = Math.max(-1, v / 127); break
        }
        out[i * nComp + c] = v
      }
    }
    return out
  }

  const ID = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
  const verts: number[] = [], uvs: number[] = [], indices: number[] = []
  let vBase = 0, primMatIdx = -1
  const normals: number[] = [], primitives: ScenePrimitive[] = []

  const visit = (nodeIdx: number, parentM: Float64Array) => {
    const n = json.nodes![nodeIdx] // a scene or a parent named it
    const m = mat4Mul(parentM, nodeMatrix(n))
    const det =
      m[0] * (m[5] * m[10] - m[9] * m[6]) -
      m[4] * (m[1] * m[10] - m[9] * m[2]) +
      m[8] * (m[1] * m[6] - m[5] * m[2])
    if (n.mesh !== undefined) {
      for (const prim of json.meshes[n.mesh].primitives) {
        if ((prim.mode ?? 4) !== 4) continue
        if (prim.attributes?.POSITION === undefined) continue
        if (primMatIdx < 0 && prim.material !== undefined) primMatIdx = prim.material
        const pos = readAccessor(prim.attributes.POSITION, true)
        const uv = prim.attributes.TEXCOORD_0 !== undefined ? readAccessor(prim.attributes.TEXCOORD_0, true) : null
        const idx = prim.indices !== undefined ? readAccessor(prim.indices, false) : null
        const vc = pos.length / 3
        if (hero) {
          const normal = prim.attributes.NORMAL === undefined ? null : readAccessor(prim.attributes.NORMAL, true)
          if (det === 0 || !Number.isFinite(det) || (normal && normal.length !== pos.length)) {
            throw new Error('invalid GLB hero normal transform')
          }
          const inverseDet = 1 / det
          // Columns of the cofactor matrix apply inverse-transpose, including mirrored nodes.
          const transform = [
            m[5] * m[10] - m[6] * m[9], m[6] * m[8] - m[4] * m[10], m[4] * m[9] - m[5] * m[8],
            m[9] * m[2] - m[10] * m[1], m[10] * m[0] - m[8] * m[2], m[8] * m[1] - m[9] * m[0],
            m[1] * m[6] - m[2] * m[5], m[2] * m[4] - m[0] * m[6], m[0] * m[5] - m[1] * m[4],
          ].map((x) => x * inverseDet)
          for (let i = 0; i < pos.length; i += 3) {
            const [x, y, z] = normal ? normal.subarray(i, i + 3) : [0, 0, 0]
            const nx = transform[0] * x + transform[3] * y + transform[6] * z
            const ny = transform[1] * x + transform[4] * y + transform[7] * z
            const nz = transform[2] * x + transform[5] * y + transform[8] * z
            const length = Math.hypot(nx, ny, nz)
            if (normal && (!Number.isFinite(length) || length <= 0)) throw new Error('invalid GLB hero normal')
            normals.push(...(normal ? [nx / length, ny / length, nz / length] : [0, 0, 0]))
          }
          const corners = idx?.length ?? vc
          if (corners % 3 || (uv && uv.length !== vc * 2) || idx?.some((index) => index >= vc)) {
            throw new Error('invalid GLB hero primitive')
          }
          primitives.push({
            firstTriangle: indices.length / 3,
            triangleCount: corners / 3,
            material: prim.material ?? -1,
          })
        }
        for (let i = 0; i < vc; i++) {
          const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2]
          verts.push(
            m[0] * x + m[4] * y + m[8] * z + m[12],
            m[1] * x + m[5] * y + m[9] * z + m[13],
            m[2] * x + m[6] * y + m[10] * z + m[14],
          )
        }
        if (uv) for (let i = 0; i < vc * 2; i++) uvs.push(uv[i])
        else for (let i = 0; i < vc * 2; i++) uvs.push(0)
        if (idx) {
          for (let i = 0; i + 2 < idx.length; i += 3) {
            if (det < 0) indices.push(idx[i] + vBase, idx[i + 2] + vBase, idx[i + 1] + vBase)
            else indices.push(idx[i] + vBase, idx[i + 1] + vBase, idx[i + 2] + vBase)
          }
        } else {
          for (let i = 0; i + 2 < vc; i += 3) {
            if (det < 0) indices.push(i + vBase, i + 2 + vBase, i + 1 + vBase)
            else indices.push(i + vBase, i + 1 + vBase, i + 2 + vBase)
          }
        }
        vBase += vc
      }
    }
    for (const ch of n.children ?? []) visit(ch, m)
  }

  const scene = json.scenes?.[json.scene ?? 0]
  if (scene?.nodes?.length) {
    for (const r of scene.nodes) visit(r, ID)
  } else if (json.nodes?.length) {
    for (let i = 0; i < json.nodes.length; i++) visit(i, ID)
  }

  const loadTex = (texInfo: GltfTextureRef | undefined) => {
    if (!texInfo) return null
    const tex = json.textures?.[texInfo.index]
    const img = tex ? json.images?.[tex.source] : null
    if (!img || img.bufferView === undefined) return null
    if (img.mimeType === 'image/png') return readPng(getViewBytes(img.bufferView))
    return null
  }
  const mat = json.materials?.[primMatIdx >= 0 ? primMatIdx : 0]?.pbrMetallicRoughness
  return {
    verts: Float32Array.from(verts),
    uvs: Float32Array.from(uvs),
    indices: Uint32Array.from(indices),
    baseTex: loadTex(mat?.baseColorTexture),
    mrTex: loadTex(mat?.metallicRoughnessTexture),
    ...(hero ? {
      hero: {
        normals: Float32Array.from(normals),
        primitives,
        materials: (json.materials ?? []).map((material) => ({
          material,
          normalTex: loadTex(material.normalTexture),
        })),
      },
    } : {}),
  }
}
