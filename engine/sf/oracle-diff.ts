// Diff oracle (#696): compares a baked hero car with its raw source GLB, drawn by the same WebGPU camera.
//
// The page (engine/page/oracle-glb.ts, dev-only) renders both into its own float targets and posts the planes here;
// this module owns everything on the CPU side, so it can be tested without a GPU:
//   - `decodeCapture`: the planes the page posted (layer, albedo, normal, depth of the bake; albedo, normal, wheel and
//     depth of the source).
//   - `analyzeCapture`: three channels (normalised paint/trim albedo, normal angle, silhouette/depth) into error maps,
//     8-connected blobs ranked by area x contrast, and overlay images.
//   - `reflectionStraightness`: how much the strip-light reflections on paint wobble (reported beside smoothness);
//   - `surfaceSmoothness` / `smoothnessChannel`: crumple on paint (min-over-directions second difference of the normal,
//     crumpled where most paint around is rough), scored on the bake and on the source, which the channels cannot see.
//   - `compareWithBaseline`: new / fixed / worse / improved / unchanged against an earlier defects.json.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HERO_PART_ID, HERO_SUBROLES } from '../page/hero-limits.mjs'
import type { Motor } from '../page/living/types.ts'
import type { Blob, Bytes, Capture, CaptureHeader, CapturePlanes, Floats, GlbJson, GlbTextureInfo, HeroWheelProfile, Mask, Picture, SimpleGlb } from './shapes.ts'

/** The hero layers, in `OEM_LAYER_MATERIAL_ID` order (engine/page/hero-mesh.ts); 7 is a cut core, 255 nothing. */
export const ORACLE_LAYERS = Object.freeze(['BODY_PAINT', 'GLASS', 'TRIM_MATTE', 'CHROME_METAL', 'LAMP', 'CABIN_SHELL', 'BADGE_PLATE', 'CUT_CORE'] as const)
export type OracleLayer = typeof ORACLE_LAYERS[number]
export const LAYER = Object.freeze(Object.fromEntries(ORACLE_LAYERS.map((name, i) => [name, i])) as Record<OracleLayer, number>)
export const NO_LAYER = 255
/** The kidney and intake backing's sub-role on TRIM_MATTE (page/hero-limits.mjs `HERO_SUBROLES`). */
export const GRILLE_INTAKE_SUBROLE = HERO_SUBROLES.TRIM_MATTE.GRILLE_INTAKE
/** The debug `role` colours the hero shader writes per layer (`display`, DEBUG 1): the page decodes against these. */
export const ROLE_COLOURS = Object.freeze([[.85, .21, .24], [.08, .65, .76], [.23, .37, .71], [.54, .57, .65], [1, .67, .13], [.38, .24, .16], [.84, .18, .50], [.34, .32, .30]])

const PACK_MAGIC = 'ORC1'
const CAPTURE_MAGIC = 'ORCC'
export const PACK_VERTEX_FLOATS = 9 // position xyz, normal xyz, uv, wheel

// ── Containers: magic, u32 header length, JSON header (padded to 4), then the sections the header names. ──

/** Where each section lies after the header: its first byte and how many. */
type SectionPlaces = Record<string, [offset: number, length: number]>
/** An opened container. `section` gives a view into the bytes it was read from, not a copy, and throws when there is none of that name. */
export interface Container<Header> { header: Header & { sections?: SectionPlaces }; section: (name: string) => Bytes }

export function writeContainer(magic: string, header: object, sections: Record<string, ArrayBufferView<ArrayBuffer>>): Bytes {
  let at = 0
  const placed: SectionPlaces = {}
  for (const [name, bytes] of Object.entries(sections)) {
    placed[name] = [at, bytes.byteLength]
    at += Math.ceil(bytes.byteLength / 4) * 4
  }
  const json = Buffer.from(JSON.stringify({ ...header, sections: placed }), 'utf8')
  const headLen = Math.ceil(json.length / 4) * 4
  const out = Buffer.alloc(8 + headLen + at, 0)
  out.write(magic, 0, 'ascii')
  out.writeUInt32LE(headLen, 4)
  json.copy(out, 8)
  json.length < headLen && out.fill(0x20, 8 + json.length, 8 + headLen)
  for (const [name, bytes] of Object.entries(sections)) {
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).copy(out, 8 + headLen + placed[name][0])
  }
  return out
}

/** `Header` is what the tool that writes this magic puts there. The magic and the lengths are checked, the header's fields are not. */
export function readContainer<Header extends object = Record<string, unknown>>(buf: Bytes | ArrayBuffer, magic: string): Container<Header> {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (b.length < 8 || b.toString('ascii', 0, 4) !== magic) throw new Error(`not an ${magic} container`)
  const headLen = b.readUInt32LE(4)
  if (8 + headLen > b.length) throw new Error(`${magic} header is truncated`)
  const header: Container<Header>['header'] = JSON.parse(b.toString('utf8', 8, 8 + headLen))
  const base = 8 + headLen
  const section = (name: string) => {
    const s = header.sections?.[name]
    if (!s) throw new Error(`${magic} has no ${name} section`)
    const [off, len] = s
    if (base + off + len > b.length) throw new Error(`${magic} ${name} section is truncated`)
    return new Uint8Array(b.buffer, b.byteOffset + base + off, len)
  }
  return { header, section }
}

/** The original bytes of a GLB's first material's base-colour PNG (no decode and re-encode). */
export function glbBaseColorPng(glbBytes: Uint8Array): Bytes | null {
  const b = Buffer.from(glbBytes)
  if (b.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB')
  let off = 12, json: GlbJson | null = null, bin: Buffer<ArrayBuffer> | null = null
  while (off + 8 <= b.length) {
    const len = b.readUInt32LE(off), type = b.readUInt32LE(off + 4)
    if (type === 0x4e4f534a) json = JSON.parse(b.toString('utf8', off + 8, off + 8 + len))
    else if (type === 0x004e4942) bin = b.subarray(off + 8, off + 8 + len)
    off += 8 + len
  }
  const info = json?.materials?.[0]?.pbrMetallicRoughness?.baseColorTexture
  // What `info` came from is there. A texture without a source finds no picture, as `images[undefined]` does.
  const image = info ? json!.images?.[json!.textures?.[info.index]?.source as number] : null
  if (!image || image.bufferView === undefined || image.mimeType !== 'image/png' || !bin) return null
  const view = json!.bufferViews[image.bufferView]
  return Uint8Array.from(bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength))
}

/** The reduced game-weight copies of a source (#947), by level name: `<source dir>/../gameweight/body-<level>-2k.glb`. */
export const SOURCE_LEVELS = Object.freeze(['300k', '150k', '60k'])
export const sourceLevelPath = (sourceGlb: string, level: string) => join(dirname(dirname(sourceGlb)), 'gameweight', `body-${level}-2k.glb`)

/** A GLB's JSON, binary chunk and first primitive's attributes (POSITION, NORMAL, TEXCOORD_0, indices widened to u32). */
export function readSimpleGlb(glbBytes: Uint8Array): SimpleGlb {
  const b = Buffer.from(glbBytes)
  if (b.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB')
  let off = 12, json: GlbJson | null = null, bin: Buffer<ArrayBuffer> | null = null
  while (off + 8 <= b.length) {
    const len = b.readUInt32LE(off), type = b.readUInt32LE(off + 4)
    if (type === 0x4e4f534a) json = JSON.parse(b.toString('utf8', off + 8, off + 8 + len))
    else if (type === 0x004e4942) bin = b.subarray(off + 8, off + 8 + len)
    off += 8 + len
  }
  if (!json || !bin) throw new Error('GLB has no JSON or binary chunk')
  if ((json.meshes?.length ?? 0) !== 1 || json.meshes[0].primitives.length !== 1) throw new Error('expected one mesh with one primitive')
  if ((json.nodes ?? []).some((nd) => nd.matrix || nd.translation || nd.rotation || nd.scale)) throw new Error('expected no node transforms')
  const prim = json.meshes[0].primitives[0]
  const read = <T>(index: number, Ctor: { new (bytes: ArrayBuffer): T; readonly BYTES_PER_ELEMENT: number }, comps: number): T => {
    const acc = json.accessors[index], view = json.bufferViews[acc.bufferView]
    const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0)
    if (view.byteStride && view.byteStride !== comps * Ctor.BYTES_PER_ELEMENT) throw new Error('interleaved GLB attributes are not supported')
    return new Ctor(Uint8Array.from(bin.subarray(start, start + acc.count * comps * Ctor.BYTES_PER_ELEMENT)).buffer)
  }
  for (const a of ['POSITION', 'NORMAL', 'TEXCOORD_0']) if (prim.attributes[a] === undefined) throw new Error(`GLB has no ${a}`)
  const idxAcc = json.accessors[prim.indices]
  const IndexCtor = idxAcc.componentType === 5125 ? Uint32Array : idxAcc.componentType === 5123 ? Uint16Array : null
  if (!IndexCtor) throw new Error(`unsupported index type ${idxAcc.componentType}`)
  const image = (info: GlbTextureInfo | undefined) => {
    // A texture without a source finds no picture, as `images[undefined]` does.
    const img = info ? json.images?.[json.textures?.[info.index]?.source as number] : null
    if (!img || img.bufferView === undefined || img.mimeType !== 'image/png') return null
    const view = json.bufferViews[img.bufferView]
    return Uint8Array.from(bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength))
  }
  const mat = json.materials?.[prim.material ?? 0]
  return {
    positions: read(prim.attributes.POSITION, Float32Array, 3),
    normals: read(prim.attributes.NORMAL, Float32Array, 3),
    uvs: read(prim.attributes.TEXCOORD_0, Float32Array, 2),
    indices: Uint32Array.from(read<Uint32Array | Uint16Array>(prim.indices, IndexCtor, 1)),
    basePng: image(mat?.pbrMetallicRoughness?.baseColorTexture),
    normalPng: image(mat?.normalTexture),
  }
}

/** `A` is row-major 3x4. `rms` and `max` are how far the posed vertices lie from it. */
export interface AffineFit { A: Float64Array<ArrayBuffer>; rms: number; max: number }

/** Least-squares affine `posed = M p + t` (row-major 3x4) from a subsample of matching raw and posed vertices. */
export function fitAffine(raw: ArrayLike<number>, posed: ArrayLike<number>, step = 37): AffineFit {
  const ata = new Float64Array(16), aty = new Float64Array(12)
  const n = raw.length / 3
  for (let i = 0; i < n; i += step) {
    const x = [raw[i * 3], raw[i * 3 + 1], raw[i * 3 + 2], 1]
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) ata[r * 4 + c] += x[r] * x[c]
      for (let k = 0; k < 3; k++) aty[r * 3 + k] += x[r] * posed[i * 3 + k]
    }
  }
  // Solve the 4x4 normal equations for each output axis (Gauss-Jordan with partial pivoting).
  const m = Array.from({ length: 4 }, (_, r) => [...ata.subarray(r * 4, r * 4 + 4), aty[r * 3], aty[r * 3 + 1], aty[r * 3 + 2]])
  for (let c = 0; c < 4; c++) {
    let p = c
    for (let r = c + 1; r < 4; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    [m[c], m[p]] = [m[p], m[c]]
    for (let r = 0; r < 4; r++) if (r !== c) { const f = m[r][c] / m[c][c]; for (let k = c; k < 7; k++) m[r][k] -= f * m[c][k] }
  }
  const beta = (r: number, k: number) => m[r][4 + k] / m[r][r]
  const A = new Float64Array(12)
  for (let k = 0; k < 3; k++) { A[k * 4] = beta(0, k); A[k * 4 + 1] = beta(1, k); A[k * 4 + 2] = beta(2, k); A[k * 4 + 3] = beta(3, k) }
  let sq = 0, count = 0, max = 0
  for (let i = 0; i < n; i += step) {
    for (let k = 0; k < 3; k++) {
      const y = A[k * 4] * raw[i * 3] + A[k * 4 + 1] * raw[i * 3 + 1] + A[k * 4 + 2] * raw[i * 3 + 2] + A[k * 4 + 3]
      const d = Math.abs(y - posed[i * 3 + k]); sq += d * d; max = Math.max(max, d)
    }
    count++
  }
  return { A, rms: Math.sqrt(sq / Math.max(1, count * 3)), max }
}

/** The inverse-transpose of a 3x4 affine's linear part (row-major 3x3): how normals and tangent-frame axes carry. */
function inverseTranspose3(A: ArrayLike<number>) {
  const [a, b, c, d, e, f, g, h, i] = [A[0], A[1], A[2], A[4], A[5], A[6], A[8], A[9], A[10]]
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
  // cofactor matrix / det = inverse-transpose
  return { det, m: [(e * i - f * h) / det, -(d * i - f * g) / det, (d * h - e * g) / det,
    -(b * i - c * h) / det, (a * i - c * g) / det, -(a * h - b * g) / det,
    (b * f - c * e) / det, -(a * f - c * d) / det, (a * e - b * d) / det] }
}

/**
 * Per-vertex tangent frames in the mesh's own space, for a glTF tangent-space (+Y up) normal map: T along +u,
 * B toward image-up (decreasing glTF v), both Gram-Schmidt'd against the vertex normal (MikkTSpace-like, not exact).
 */
export function vertexTangentFrames(positions: ArrayLike<number>, normals: ArrayLike<number>, uvs: ArrayLike<number>, indices: ArrayLike<number>): Floats {
  const n = positions.length / 3
  const tan = new Float64Array(n * 3), bit = new Float64Array(n * 3)
  for (let f = 0; f < indices.length; f += 3) {
    const i0 = indices[f], i1 = indices[f + 1], i2 = indices[f + 2]
    const e1 = [0, 1, 2].map((k) => positions[i1 * 3 + k] - positions[i0 * 3 + k])
    const e2 = [0, 1, 2].map((k) => positions[i2 * 3 + k] - positions[i0 * 3 + k])
    const du1 = uvs[i1 * 2] - uvs[i0 * 2], dv1 = uvs[i1 * 2 + 1] - uvs[i0 * 2 + 1]
    const du2 = uvs[i2 * 2] - uvs[i0 * 2], dv2 = uvs[i2 * 2 + 1] - uvs[i0 * 2 + 1]
    const det = du1 * dv2 - du2 * dv1
    if (Math.abs(det) < 1e-14) continue
    // Area-weighted (no division by det's magnitude beyond its sign): dP/du and dP/dv scaled by |det|.
    const s = Math.sign(det)
    for (let k = 0; k < 3; k++) {
      const t = (e1[k] * dv2 - e2[k] * dv1) * s, b = (e2[k] * du1 - e1[k] * du2) * s
      for (const v of [i0, i1, i2]) { tan[v * 3 + k] += t; bit[v * 3 + k] += b }
    }
  }
  const out = new Float32Array(n * 9) // T, B (image-up), N; unit length
  for (let v = 0; v < n; v++) {
    const N = [normals[v * 3], normals[v * 3 + 1], normals[v * 3 + 2]]
    const nl = Math.hypot(...N) || 1; for (let k = 0; k < 3; k++) N[k] /= nl
    let T = [tan[v * 3], tan[v * 3 + 1], tan[v * 3 + 2]]
    const tn = T[0] * N[0] + T[1] * N[1] + T[2] * N[2]
    T = T.map((x, k) => x - N[k] * tn)
    let tl = Math.hypot(...T)
    if (tl < 1e-12) { T = Math.abs(N[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]; const d = T[0] * N[0] + T[1] * N[1] + T[2] * N[2]; T = T.map((x, k) => x - N[k] * d); tl = Math.hypot(...T) }
    T = T.map((x) => x / tl)
    // dP/dv in glTF UVs points image-down; the sign of B against cross(N, T) gives the handedness.
    const Bv = [-bit[v * 3], -bit[v * 3 + 1], -bit[v * 3 + 2]]
    const C = [N[1] * T[2] - N[2] * T[1], N[2] * T[0] - N[0] * T[2], N[0] * T[1] - N[1] * T[0]]
    const w = C[0] * Bv[0] + C[1] * Bv[1] + C[2] * Bv[2] < 0 ? -1 : 1
    out.set([...T, C[0] * w, C[1] * w, C[2] * w, ...N], v * 9)
  }
  return out
}

/**
 * A reduced game-weight copy of a source (#947) as an ORC1 pack in the source's posed frame: positions carried by the
 * affine fitted from the source's raw vertices to the bake's `posedVerts`; normals and the tangent frame (`frame`
 * section: T, B, N per vertex, 9 floats) by that affine's inverse-transpose; base colour (`png`) and the tangent-space
 * normal map (`normalPng`, linear, glTF +Y up). No wheel flags: the copies are body only.
 */
export async function buildLevelPack(): Promise<never> {
  throw new Error('buildLevelPack (Gen 2 HMS1 bake-mesh) is retired (#1601); use sculpted HSK1 packs')
}

/** Fine cells a coarse cell (the car's frame, `motor.feet`, `heroWheels`, is coarse; a pack is fine). */
const FINE_PER_COARSE = 4

/** A drawn wheel at rest, in a pack's fine cells: its middle along, up and across. */
export interface PackWheel { centre: number[]; radius: number; width: number }

/**
 * The drawn wheels' rest centres in a pack's fine-cell frame (#947): along from the car's `motor.feet`, up and across
 * from its `heroWheels` profile, as page/wheels.ts places them before suspension and dents. Front left/right, then rear.
 */
export function packWheels(car: { motor?: Pick<Motor, 'feet'>; heroWheels?: HeroWheelProfile[] } | null | undefined): PackWheel[] {
  const feet = car?.motor?.feet ?? [], prof = car?.heroWheels ?? []
  if (feet.length !== prof.length || feet.length === 0) throw new Error(`the car lists ${feet.length} feet and ${prof.length} wheel profiles`)
  return feet.map((foot, i) => ({
    centre: [foot.at[0], prof[i].restHubY, prof[i].centerLat].map((c) => c * FINE_PER_COARSE),
    radius: prof[i].radius * FINE_PER_COARSE, width: prof[i].width * FINE_PER_COARSE,
  }))
}

export interface ArchFitOptions {
  slab?: number
  binDeg?: number
  fromDeg?: number
  cmPerCell?: number
  /** The pack's triangles. With them the edges are sampled, not only the vertices. */
  index?: ArrayLike<number>
}
/** What `wheelArchFit` finds for a wheel. Centimetres. `rimPoints` is how many sectors have a rim. */
export type ArchFit =
  | { found: false; rimPoints: number }
  | { found: true; rimPoints: number; dx: number; dy: number; archRadius: number; radius: number; clearance: number; bottom: number }

/**
 * How each wheel sits in its arch opening of a body-only pack (#947), from the pack's vertices: in the side view of the
 * wheel's own slab (its width plus `slab` fine cells either side), the nearest body vertex in each `binDeg` sector above
 * the hub (from `fromDeg` to `180 - fromDeg`) is the arch's rim. A circle fitted to the rim is the opening. Reports, in
 * cm: the hub's offset from the opening's centre (`dx` forward, `dy` up), the tightest gap between tyre and rim
 * (`clearance`, negative where the body cuts the tyre) and the tyre's bottom against the floor the pack stands on
 * (y 0, `bottom`).
 */
export function wheelArchFit(vertex: ArrayLike<number>, wheels: readonly PackWheel[], { slab = 6, binDeg = 5, fromDeg = 20, cmPerCell = 2.5, index }: ArchFitOptions = {}): ArchFit[] {
  const bins = Math.round((180 - 2 * fromDeg) / binDeg)
  return wheels.map(({ centre: [X, Y, Z], radius, width }) => {
    const best = new Float64Array(bins).fill(Infinity), bx = new Float64Array(bins), by = new Float64Array(bins)
    const half = width / 2 + slab
    function sample(x: number, y: number, z: number) {
      if (Math.abs(z - Z) > half || y <= Y) return
      const dx = x - X, dy = y - Y
      const deg = (Math.atan2(dy, dx) * 180) / Math.PI - fromDeg
      if (deg < 0 || deg >= 180 - 2 * fromDeg) return
      const b = Math.floor(deg / binDeg), d = Math.hypot(dx, dy)
      if (d < best[b]) { best[b] = d; bx[b] = dx; by[b] = dy }
    }
    if (index) {
      // A reduced arch edge can span several sectors. With vertices alone a
      // sector can pick the roof instead. Sample the actual drawn edges at
      // one third of a sector's arc length at the tyre.
      const step = radius * binDeg * Math.PI / 540
      for (let k = 0; k < index.length; k++) {
        const a = index[k] * PACK_VERTEX_FLOATS, b = index[k % 3 === 2 ? k - 2 : k + 1] * PACK_VERTEX_FLOATS
        const x = vertex[a], y = vertex[a + 1], z = vertex[a + 2]
        if (Math.max(y, vertex[b + 1]) <= Y || Math.min(z, vertex[b + 2]) > Z + half || Math.max(z, vertex[b + 2]) < Z - half) continue
        const dx = vertex[b] - x, dy = vertex[b + 1] - y, dz = vertex[b + 2] - z
        const n = Math.min(4096, Math.max(1, Math.ceil(Math.hypot(dx, dy, dz) / step)))
        for (let i = 0; i < n; i++) sample(x + dx * i / n, y + dy * i / n, z + dz * i / n)
      }
    } else {
      for (let i = 0; i < vertex.length; i += PACK_VERTEX_FLOATS) sample(vertex[i], vertex[i + 1], vertex[i + 2])
    }
    // Kasa circle fit: x² + y² + D x + E y + F = 0 by least squares over the rim points.
    const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], r = [0, 0, 0]
    let n = 0
    for (let b = 0; b < bins; b++) {
      if (!Number.isFinite(best[b])) continue
      const row = [bx[b], by[b], 1], z = -(bx[b] * bx[b] + by[b] * by[b])
      for (let a = 0; a < 3; a++) { r[a] += row[a] * z; for (let c = 0; c < 3; c++) m[a][c] += row[a] * row[c] }
      n++
    }
    if (n < bins / 2) return { rimPoints: n, found: false }
    const [D, E, F] = solve3(m, r)
    const cx = -D / 2, cy = -E / 2, archRadius = Math.sqrt(Math.max(0, cx * cx + cy * cy - F))
    const nearest = Math.min(...best.filter(Number.isFinite))
    const cm = (v: number) => +(v * cmPerCell).toFixed(1)
    return {
      found: true, rimPoints: n,
      dx: cm(-cx), dy: cm(-cy), archRadius: cm(archRadius), radius: cm(radius),
      clearance: cm(nearest - radius), bottom: cm(Y - radius),
    }
  })
}

function solve3(m: number[][], r: number[]) {
  const a = m.map((row, i) => [...row, r[i]])
  for (let c = 0; c < 3; c++) {
    let p = c
    for (let k = c + 1; k < 3; k++) if (Math.abs(a[k][c]) > Math.abs(a[p][c])) p = k
    ;[a[c], a[p]] = [a[p], a[c]]
    for (let k = 0; k < 3; k++) {
      if (k === c) continue
      const f = a[k][c] / a[c][c]
      for (let j = c; j < 4; j++) a[k][j] -= f * a[c][j]
    }
  }
  return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]]
}

/** A source model as the workbench packed it (ORC1). The packer is retired (#1601): these are kept files. */
export interface SourcePack {
  /** `size` is the car's box in fine cells. `level` names a reduced copy (`SOURCE_LEVELS`). */
  header: { size?: number[]; level?: string; wheelTriangles?: number; [more: string]: unknown }
  /** `PACK_VERTEX_FLOATS` for each vertex. */
  vertex: Floats
  index: Uint32Array<ArrayBuffer>
  /** The colour picture, a PNG file. */
  png: Bytes
}

export function decodePack(buf: Bytes | ArrayBuffer): SourcePack {
  const { header, section } = readContainer<SourcePack['header']>(buf, PACK_MAGIC)
  const v = section('vertex'), ix = section('index')
  return {
    header,
    vertex: new Float32Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)),
    index: new Uint32Array(ix.buffer.slice(ix.byteOffset, ix.byteOffset + ix.byteLength)),
    png: section('png'),
  }
}

// ── Capture planes (what the page posts) ──

/** Plane layouts in a capture: name -> [typed array, components]. */
export const CAPTURE_PLANES: Readonly<Record<keyof CapturePlanes, readonly [type: 'u8' | 'i8' | 'f32', components: number]>> = Object.freeze({
  bakedLayer: ['u8', 1], bakedAlbedo: ['u8', 3], bakedNormal: ['i8', 3], bakedDepth: ['f32', 1],
  rawAlbedo: ['u8', 3], rawNormal: ['i8', 3], rawWheel: ['u8', 1], rawDepth: ['f32', 1],
  /** The exterior HMS1's own tags per pixel (layer, flags, subrole, part); 255 layer where it drew nothing. */
  bakedTags: ['u8', 4],
})

export function encodeCapture(header: CaptureHeader, planes: CapturePlanes): Bytes {
  return writeContainer(CAPTURE_MAGIC, header, planes)
}

export function decodeCapture(buf: Bytes | ArrayBuffer): Capture {
  const { header, section } = readContainer<CaptureHeader>(buf, CAPTURE_MAGIC)
  const { width, height } = header
  const planes: Record<string, Bytes | Floats | Int8Array<ArrayBuffer>> = {}
  for (const [name, [type, comps]] of Object.entries(CAPTURE_PLANES)) {
    const s = section(name)
    const copy = s.buffer.slice(s.byteOffset, s.byteOffset + s.byteLength)
    const arr = type === 'f32' ? new Float32Array(copy) : type === 'i8' ? new Int8Array(copy) : new Uint8Array(copy)
    if (arr.length !== width * height * comps) throw new Error(`capture plane ${name} has ${arr.length} values, expected ${width * height * comps}`)
    planes[name] = arr
  }
  // The loop put every plane of CAPTURE_PLANES there, each in its own type.
  return { header, ...planes as CapturePlanes }
}

// ── Analysis ──

/** Tunables, in output (canvas) pixels unless named otherwise. A test or a CLI can override any of them. */
export const ORACLE_DEFAULTS = Object.freeze({
  /** Misregistration forgiven: an error must hold against every pixel of the other image this close. */
  tolerancePx: 1,
  /** Raw wheel pixels grown by this much leave every channel (the source wheels are 140-triangle placeholders). */
  wheelGrowPx: 1,
  /** Normalised paint/trim difference that counts (0 paint .. 1 trim). */
  albedoThreshold: 0.4,
  /** Angle between the baked and the source normal on paint that counts (degrees). */
  normalThresholdDeg: 18,
  /** Depth disagreement on paint that counts (fine cells), and the one that saturates contrast. */
  depthThresholdCells: 1.5,
  depthSaturateCells: 6,
  /** Within this of a baked lamp, chrome or badge (the procedural optics, grille and emblems), the albedo channel reads
   * only spurious trim (baked darker than the source): the source's own lamp and grille outlines reach past the bake's
   * procedural ones by design. Glass keeps no zone, so a window surround is read both ways. */
  upgradeGrowPx: 8,
  /** Paint and trim enclosed by lamps, chrome and badges (a closing of radius this) is the procedural part's own: the
   * grille's backing between its slats, a roundel's ring. Out of the albedo channel. */
  enclosePx: 6,
  /** Error pixels this close join one blob (a streaked arch reads as one defect; at 3 a hood seam merged into the
   * kidney-top line 6 px below it). */
  joinPx: 2,
  /** Blobs smaller than this (output pixels) are noise. */
  minAreaPx: 6,
})
/** `ORACLE_DEFAULTS` says what each one is. */
export type OracleOptions = Record<keyof typeof ORACLE_DEFAULTS, number>

export const CHANNELS = Object.freeze(['albedo', 'normal', 'silhouette'] as const)
export type Channel = typeof CHANNELS[number]

const srgbToLinear = (() => {
  const t = new Float32Array(256)
  for (let i = 0; i < 256; i++) { const c = i / 255; t[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }
  return t
})()

/** Linear distance along the view (world cells) from a 0..1 depth-buffer value (`reversedZ = true`: infinite reversed-Z `near / d`; `false`: legacy standard-Z). */
export function linearDepth(depth: number, near: number, far: number, reversedZ = true): number {
  if (reversedZ) return depth > 0 ? Math.min(near / depth, far) : far
  return (near * far) / (far - depth * (far - near))
}

/** Luminance (0..1, of sRGB-encoded bytes) of an RGB plane. */
export function lumaPlane(rgb: ArrayLike<number>, n: number): Floats {
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = (0.2126 * rgb[i * 3] + 0.7152 * rgb[i * 3 + 1] + 0.0722 * rgb[i * 3 + 2]) / 255
  return out
}

/** The two levels, where they part (all 0 to 1), and how many pixels were read. */
export interface PaintTrimLevels { lo: number; hi: number; split: number; count: number }

/** Otsu split of the values under `mask`, then the median below and above it: the trim and paint levels. */
export function paintTrimLevels(values: ArrayLike<number>, mask: ArrayLike<number>): PaintTrimLevels {
  const bins = 256, hist = new Float64Array(bins)
  let count = 0
  for (let i = 0; i < values.length; i++) if (mask[i]) { hist[Math.max(0, Math.min(bins - 1, Math.floor(values[i] * bins)))]++; count++ }
  if (count < 2) return { lo: 0, hi: 1, split: 0.5, count }
  let sum = 0
  for (let b = 0; b < bins; b++) sum += b * hist[b]
  let wB = 0, sumB = 0, best = -1, split = bins / 2
  for (let b = 0; b < bins; b++) {
    wB += hist[b]
    if (!wB) continue
    const wF = count - wB
    if (!wF) break
    sumB += b * hist[b]
    const mB = sumB / wB, mF = (sum - sumB) / wF, between = wB * wF * (mB - mF) ** 2
    if (between > best) { best = between; split = b + 1 }
  }
  const median = (from: number, to: number) => {
    let total = 0
    for (let b = from; b < to; b++) total += hist[b]
    let acc = 0
    for (let b = from; b < to; b++) { acc += hist[b]; if (acc >= total / 2) return (b + 0.5) / bins }
    return (from + to) / 2 / bins
  }
  return { lo: median(0, split), hi: median(split, bins), split: split / bins, count }
}

/** 0 at the paint level, 1 at the trim level (clamped): the source's baked shading tint drops out. */
export function normalizePaintTrim(values: ArrayLike<number>, { lo, hi }: Pick<PaintTrimLevels, 'lo' | 'hi'>): Floats {
  const out = new Float32Array(values.length), span = Math.max(1e-3, hi - lo)
  for (let i = 0; i < values.length; i++) out[i] = Math.max(0, Math.min(1, (hi - values[i]) / span))
  return out
}

/** Grows a 0/1 mask by a square of radius r. */
export function dilate(mask: ArrayLike<number>, W: number, H: number, r: number): Mask {
  if (r <= 0) return Uint8Array.from(mask)
  const tmp = new Uint8Array(W * H), out = new Uint8Array(W * H)
  for (let y = 0; y < H; y++) {
    let run = -1
    for (let x = 0; x < W; x++) if (mask[y * W + x]) run = x; else if (run >= 0 && x - run <= r) tmp[y * W + x] = 1
    run = -1
    for (let x = W - 1; x >= 0; x--) { if (mask[y * W + x]) { run = x; tmp[y * W + x] = 1 } else if (run >= 0 && run - x <= r) tmp[y * W + x] = 1 }
  }
  for (let x = 0; x < W; x++) {
    let run = -1
    for (let y = 0; y < H; y++) if (tmp[y * W + x]) run = y; else if (run >= 0 && y - run <= r) out[y * W + x] = 1
    run = -1
    for (let y = H - 1; y >= 0; y--) { if (tmp[y * W + x]) { run = y; out[y * W + x] = 1 } else if (run >= 0 && run - y <= r) out[y * W + x] = 1 }
  }
  return out
}

/** Shrinks a 0/1 mask by a square of radius r (the image border counts as outside). */
export function erode(mask: ArrayLike<number>, W: number, H: number, r: number): Mask {
  if (r <= 0) return Uint8Array.from(mask)
  const inv = new Uint8Array(W * H)
  for (let p = 0; p < W * H; p++) inv[p] = mask[p] ? 0 : 1
  const grown = dilate(inv, W, H, r), out = new Uint8Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x
    out[p] = !grown[p] && x >= r && y >= r && x < W - r && y < H - r ? 1 : 0
  }
  return out
}

/**
 * The difference of two scalar maps that survives misregistration: at each pixel the smallest |a(p) - b(q)| over
 * valid q within r, and the same with a and b swapped; the larger of the two. Pixels where `valid` is 0 give 0.
 */
export function tolerantDifference(a: ArrayLike<number>, b: ArrayLike<number>, valid: ArrayLike<number>, W: number, H: number, r: number, dist = (x: ArrayLike<number>, p: number, y: ArrayLike<number>, q: number) => Math.abs(x[p] - y[q])): Floats {
  const out = new Float32Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x
    if (!valid[p]) continue
    let ab = Infinity, ba = Infinity
    for (let dy = -r; dy <= r; dy++) {
      const yy = y + dy
      if (yy < 0 || yy >= H) continue
      for (let dx = -r; dx <= r; dx++) {
        const xx = x + dx
        if (xx < 0 || xx >= W) continue
        const q = yy * W + xx
        if (!valid[q]) continue
        const d1 = dist(a, p, b, q), d2 = dist(b, p, a, q)
        if (d1 < ab) ab = d1
        if (d2 < ba) ba = d2
      }
    }
    out[p] = Math.max(ab, ba)
  }
  return out
}

/**
 * 8-connected components of `err >= threshold` (where `err` is a per-pixel error in 0..1), at least `minArea` pixels,
 * ranked by area x mean error. With `join` > 0, error pixels up to `join` pixels apart join one blob (a streaked
 * liner or a broken dash is one defect, not twenty slivers); area and contrast still count error pixels only. Each
 * blob carries its bounding box, centroid, and the in-blob pixel nearest the centroid (a ring's centroid can lie
 * outside it). `label` has the blob's `id` for each pixel, -1 where there is none.
 */
export function extractBlobs(err: ArrayLike<number>, W: number, H: number, { threshold = 1e-6, minArea = 1, join = 0 }: { minArea?: number; join?: number; threshold?: number } = {}): { blobs: Blob[]; label: Int32Array<ArrayBuffer> } {
  const hot = new Uint8Array(W * H)
  for (let p = 0; p < W * H; p++) if (err[p] >= threshold) hot[p] = 1
  const linked = join > 0 ? dilate(hot, W, H, join) : hot
  const label = new Int32Array(W * H).fill(-1), queue = new Int32Array(W * H), blobs: Blob[] = []
  for (let s = 0; s < W * H; s++) {
    if (label[s] >= 0 || !hot[s]) continue
    const id = blobs.length
    let head = 0, tail = 0, area = 0, sum = 0, sx = 0, sy = 0, x0 = W, y0 = H, x1 = -1, y1 = -1, peak = 0
    const members: number[] = []
    label[s] = id; queue[tail++] = s
    while (head < tail) {
      const p = queue[head++], x = p % W, y = (p - x) / W
      if (hot[p]) {
        members.push(p)
        area++; sum += err[p]; sx += x; sy += y
        if (err[p] > peak) peak = err[p]
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y
      }
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy
        if ((dx || dy) && xx >= 0 && xx < W && yy >= 0 && yy < H) {
          const q = yy * W + xx
          if (label[q] < 0 && linked[q]) { label[q] = id; queue[tail++] = q }
        }
      }
    }
    const cx = sx / area, cy = sy / area
    let pickPx = members[0], best = Infinity
    for (const p of members) {
      const x = p % W, y = (p - x) / W, d = (x - cx) ** 2 + (y - cy) ** 2
      if (d < best) { best = d; pickPx = p }
    }
    blobs.push({ id, area, meanError: sum / area, peak, score: area * (sum / area), bbox: [x0, y0, x1 - x0 + 1, y1 - y0 + 1],
      centroid: [cx, cy], pickPx: [pickPx % W, Math.floor(pickPx / W)] })
  }
  return { blobs: blobs.filter((b) => b.area >= minArea).sort((a, b) => b.score - a.score || a.id - b.id), label }
}

/** What the channels read of a capture: `W` by `H` is `N` pixels, and each list has a value for every one. */
export interface CaptureFields {
  W: number
  H: number
  N: number
  ss: number
  /** `tolerancePx` in pixels of the capture. */
  tol: number
  o: OracleOptions
  /** Where the baked car and the source are drawn. */
  bCov: Mask
  rCov: Mask
  wheel: Mask
  wheelGrown: Mask
  /** How far off each is, in fine cells: 0 where nothing is drawn. */
  bDist: Floats
  rDist: Floats
  /** Both are there, and no wheel. */
  shell: Mask
  paint: Mask
  paintTrim: Mask
  /** The capture's own planes. */
  layer: Bytes
  tags: Bytes
  nearUpgrade: Mask
  enclosed: Mask
}

/** Every derived per-pixel quantity the channels read, in one pass over the capture. */
export function captureFields(capture: Capture, opts: Partial<OracleOptions> = {}): CaptureFields {
  const o = { ...ORACLE_DEFAULTS, ...opts }
  const { width: W, height: H, ss = 1, near, far, cellScale = 1 } = capture.header
  const N = W * H, tol = Math.max(0, Math.round(o.tolerancePx * ss))
  const bCov = new Uint8Array(N), rCov = new Uint8Array(N), wheel = new Uint8Array(N)
  const bDist = new Float32Array(N), rDist = new Float32Array(N)
  const revZ = capture.header.reversedZ === true
  for (let p = 0; p < N; p++) {
    bCov[p] = (revZ ? capture.bakedDepth[p] > 0 : capture.bakedDepth[p] < 1) && capture.bakedLayer[p] !== NO_LAYER ? 1 : 0
    rCov[p] = (revZ ? capture.rawDepth[p] > 0 : capture.rawDepth[p] < 1) ? 1 : 0
    wheel[p] = rCov[p] && capture.rawWheel[p] ? 1 : 0
    if (bCov[p]) bDist[p] = linearDepth(capture.bakedDepth[p], near, far, revZ) / cellScale
    if (rCov[p]) rDist[p] = linearDepth(capture.rawDepth[p], near, far, revZ) / cellScale
  }
  const wheelGrown = dilate(wheel, W, H, Math.round(o.wheelGrowPx * ss))
  const layer = capture.bakedLayer, tags = capture.bakedTags
  const upgrade = new Uint8Array(N)
  // The closing also seeds from the grille's own backing (trim tagged GRILLE_INTAKE), so a slat's side between the
  // backing and its chrome face counts as enclosed.
  const grilleSeed = new Uint8Array(N)
  for (let p = 0; p < N; p++) {
    if (layer[p] === LAYER.LAMP || layer[p] === LAYER.CHROME_METAL || layer[p] === LAYER.BADGE_PLATE) upgrade[p] = grilleSeed[p] = 1
    else if (layer[p] === LAYER.TRIM_MATTE && tags[p * 4] === layer[p] && tags[p * 4 + 2] === GRILLE_INTAKE_SUBROLE) grilleSeed[p] = 1
  }
  const nearUpgrade = dilate(upgrade, W, H, Math.round(o.upgradeGrowPx * ss))
  const enclosed = erode(dilate(grilleSeed, W, H, Math.round(o.enclosePx * ss)), W, H, Math.round(o.enclosePx * ss))
  const shell = new Uint8Array(N), paint = new Uint8Array(N), paintTrim = new Uint8Array(N)
  for (let p = 0; p < N; p++) {
    if (!bCov[p] || !rCov[p] || wheelGrown[p]) continue
    shell[p] = 1
    // The exterior's own tags, where they agree with the drawn layer: a subrole is a procedural part (grille intake,
    // plate, frit, shut-line strip), and the engine bay is the bake's own.
    const own = tags[p * 4] === layer[p], sub = own ? tags[p * 4 + 2] : 0, part = own ? tags[p * 4 + 3] : 0
    if (sub !== 0 || part === HERO_PART_ID.ENGINE_BAY) continue
    // Normals near a procedural lamp, grille or badge are its own shape (a kidney lip, an emblem's ring), not the
    // source's surface.
    if (layer[p] === LAYER.BODY_PAINT && !nearUpgrade[p]) paint[p] = 1
    if ((layer[p] === LAYER.BODY_PAINT || layer[p] === LAYER.TRIM_MATTE) && !enclosed[p]) paintTrim[p] = 1
  }
  return { W, H, N, ss, tol, o, bCov, rCov, wheel, wheelGrown, bDist, rDist, shell, paint, paintTrim, layer, tags, nearUpgrade, enclosed }
}

/** Distances are fine cells, null without a pixel of paint. */
export interface AlignmentStats { paintPixels: number; depthP50: number | null; depthP95: number | null; depthMeanSigned: number | null; bakedCover: number; rawCover: number }

/** Where the frames agree in depth: residual of baked vs source distance over paint, in fine cells. */
export function alignmentStats(f: Pick<CaptureFields, 'N' | 'paint' | 'bDist' | 'rDist' | 'bCov' | 'rCov'>): AlignmentStats {
  const res: number[] = []
  let signed = 0
  for (let p = 0; p < f.N; p++) if (f.paint[p]) { const d = f.bDist[p] - f.rDist[p]; res.push(Math.abs(d)); signed += d }
  res.sort((a, b) => a - b)
  const q = (t: number) => (res.length ? +res[Math.min(res.length - 1, Math.floor(t * res.length))].toFixed(3) : null)
  return { paintPixels: res.length, depthP50: q(0.5), depthP95: q(0.95), depthMeanSigned: res.length ? +(signed / res.length).toFixed(3) : null,
    bakedCover: f.bCov.reduce((s, v) => s + v, 0), rawCover: f.rCov.reduce((s, v) => s + v, 0) }
}

/** The error is 0 where there is none. `tb` and `tr` are the baked and the source albedo, from 0 (paint) to 1 (trim). */
export interface AlbedoError { err: Floats; levels: { baked: PaintTrimLevels; raw: PaintTrimLevels }; tb: Floats; tr: Floats }
/** `nb` and `nr` are the baked and the source normals, as unit vectors. */
export interface NormalError { err: Floats; nb: Floats; nr: Floats }

/** Normalised paint/trim albedo error on exterior BODY_PAINT + TRIM_MATTE (wheels, glass, lamps, chrome, badges out). */
export function albedoChannel(capture: Pick<Capture, 'bakedAlbedo' | 'rawAlbedo'>, f: CaptureFields): AlbedoError {
  const lb = lumaPlane(capture.bakedAlbedo, f.N), lr = lumaPlane(capture.rawAlbedo, f.N)
  const levelsB = paintTrimLevels(lb, f.paintTrim), levelsR = paintTrimLevels(lr, f.paintTrim)
  // When a frame has only bright paint in f.paintTrim (e.g. all exterior trim is GRILLE_INTAKE),
  // keep the floor at 0 so normal shaded paint is not stretched into false errors while dark leaks still hit >= 0.3.
  const floorSpan = (lv: PaintTrimLevels) => (lv.lo > 0.5 && lv.hi - lv.lo < 0.3
    ? { ...lv, lo: 0 }
    : lv)
  const tb = normalizePaintTrim(lb, floorSpan(levelsB))
  const tr = normalizePaintTrim(lr, floorSpan(levelsR))
  const err = tolerantDifference(tb, tr, f.paintTrim, f.W, f.H, f.tol, (a, p, b, q) => Math.abs(a[p] - b[q]))
  for (let p = 0; p < f.N; p++) err[p] = err[p] >= f.o.albedoThreshold && (!f.nearUpgrade[p] || tb[p] > tr[p]) ? err[p] : 0
  return { err, levels: { baked: levelsB, raw: levelsR }, tb, tr }
}

function unpackNormals(plane: ArrayLike<number>, n: number) {
  const out = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    const x = plane[i * 3] / 127, y = plane[i * 3 + 1] / 127, z = plane[i * 3 + 2] / 127, l = Math.hypot(x, y, z) || 1
    out[i * 3] = x / l; out[i * 3 + 1] = y / l; out[i * 3 + 2] = z / l
  }
  return out
}

/** Angle between baked and source normals on exterior BODY_PAINT, as a fraction of 90 degrees. */
export function normalChannel(capture: Pick<Capture, 'bakedNormal' | 'rawNormal'>, f: CaptureFields): NormalError {
  const nb = unpackNormals(capture.bakedNormal, f.N), nr = unpackNormals(capture.rawNormal, f.N)
  const angle = (a: ArrayLike<number>, p: number, b: ArrayLike<number>, q: number) => Math.acos(Math.max(-1, Math.min(1, a[p * 3] * b[q * 3] + a[p * 3 + 1] * b[q * 3 + 1] + a[p * 3 + 2] * b[q * 3 + 2])))
  const rad = tolerantDifference(nb, nr, f.paint, f.W, f.H, f.tol, angle)
  const err = new Float32Array(f.N), thr = f.o.normalThresholdDeg * Math.PI / 180
  for (let p = 0; p < f.N; p++) err[p] = rad[p] >= thr ? Math.min(1, rad[p] / (Math.PI / 2)) : 0
  return { err, nb, nr }
}

/**
 * Silhouette and depth: coverage in one image farther than the tolerance from any coverage in the other (wheels and
 * the baked car's intentional chrome, lamp and badge upgrades out), plus depth disagreement on paint.
 */
export function silhouetteChannel(capture: Capture, f: CaptureFields): { err: Floats } {
  const rGrown = dilate(f.rCov, f.W, f.H, f.tol), bGrown = dilate(f.bCov, f.W, f.H, f.tol)
  const err = new Float32Array(f.N)
  const upgrade = new Set([LAYER.CHROME_METAL, LAYER.LAMP, LAYER.BADGE_PLATE])
  for (let p = 0; p < f.N; p++) {
    if (f.wheelGrown[p]) continue
    if (f.bCov[p] && !rGrown[p] && !upgrade.has(f.layer[p])) err[p] = 1
    else if (f.rCov[p] && !bGrown[p]) err[p] = 1
    else if (f.paint[p]) {
      const d = Math.abs(f.bDist[p] - f.rDist[p])
      if (d >= f.o.depthThresholdCells) err[p] = Math.min(1, d / f.o.depthSaturateCells)
    }
  }
  return { err }
}

/** What a click on a blob found there: the material, and which part of the car. */
export interface OraclePick { layer?: string; subrole?: number | string; part?: number | string }
export type BaselineStatus = 'new' | 'fixed' | 'worse' | 'improved' | 'unchanged'

/** A ranked blob as defects.json keeps it. Pixels of the canvas, not of the capture. */
export interface OracleBlob {
  /** `<shot>:<channel>:<rank>` */
  id: string
  shot: string
  channel: Channel
  rank: number
  /** Whether it is reported. A blob of an older file does not say, and is. */
  listed?: boolean
  score: number
  areaPx: number
  meanError: number
  peak: number
  /** Left, top, width, height. */
  bbox: number[]
  centroid: number[]
  /** Left, top, right, bottom, and a pixel to click: shares of the picture. */
  bboxUv: number[]
  pickUv: number[]
  pick?: OraclePick
  /** Against the baseline (`compareWithBaseline`). */
  status?: BaselineStatus
  /** The status that put it on the list (`promoteChanged`). */
  promoted?: BaselineStatus
}
export interface ChannelSummary { errorPx: number; blobs: number; /** Only the albedo channel has them. */ levels?: AlbedoError['levels'] }

export interface CaptureAnalysis {
  shot: string
  width: number
  height: number
  ss: number
  alignment: AlignmentStats
  channels: Record<Channel, ChannelSummary>
  smoothness: Record<CaptureSide, SideScores>
  blobs: OracleBlob[]
  maps: { albedo: AlbedoError; normal: NormalError; silhouette: { err: Floats }; smoothness: Record<CaptureSide, SideSmoothness> }
  fields: CaptureFields
}
/** `top` blobs of a channel are listed and `keep` are returned. The rest are the tunables of both tables of defaults. */
export type AnalyzeOptions = { shot?: string; top?: number; keep?: number } & Partial<OracleOptions> & Partial<SmoothnessOptions>

/**
 * Runs the three channels and ranks each one's blobs. Every blob up to `keep` per channel is returned (a baseline
 * compares them all, so a small new defect below the big persistent ones still shows); `top` marks the listed ones.
 */
export function analyzeCapture(capture: Capture, { shot = 'shot', top = 8, keep = 64, ...opts }: AnalyzeOptions = {}): CaptureAnalysis {
  const f = captureFields(capture, opts)
  const { W, H, ss } = f
  const channels = { albedo: albedoChannel(capture, f), normal: normalChannel(capture, f), silhouette: silhouetteChannel(capture, f) }
  // The loop fills in each channel.
  const blobs: OracleBlob[] = [], summary = {} as Record<Channel, ChannelSummary>
  for (const name of CHANNELS) {
    const { err } = channels[name]
    const { blobs: found } = extractBlobs(err, W, H, { minArea: Math.max(1, Math.round(f.o.minAreaPx * ss * ss)), join: Math.round(f.o.joinPx * ss) })
    let errPx = 0
    for (let p = 0; p < f.N; p++) if (err[p] > 0) errPx++
    summary[name] = { errorPx: +(errPx / (ss * ss)).toFixed(1), blobs: found.length, ...(name === 'albedo' ? { levels: channels.albedo.levels } : {}) }
    for (const [rank, b] of found.slice(0, Math.max(top, keep)).entries()) {
      blobs.push({
        id: `${shot}:${name}:${rank + 1}`, shot, channel: name, rank: rank + 1, listed: rank < top,
        score: +(b.score / (ss * ss)).toFixed(2), areaPx: +(b.area / (ss * ss)).toFixed(1), meanError: +b.meanError.toFixed(3), peak: +b.peak.toFixed(3),
        bbox: b.bbox.map((v) => +(v / ss).toFixed(1)), centroid: b.centroid.map((v) => +(v / ss).toFixed(1)),
        bboxUv: [+(b.bbox[0] / W).toFixed(4), +(b.bbox[1] / H).toFixed(4), +((b.bbox[0] + b.bbox[2]) / W).toFixed(4), +((b.bbox[1] + b.bbox[3]) / H).toFixed(4)],
        pickUv: [+((b.pickPx[0] + 0.5) / W).toFixed(5), +((b.pickPx[1] + 0.5) / H).toFixed(5)],
      })
    }
  }
  // Crumple on paint, scored on both planes (B2 of #584 was in the source, which the three channels cannot see).
  const smooth = smoothnessChannel(capture, f, opts)
  // The same two sides, without their maps.
  const smoothness = Object.fromEntries(Object.entries(smooth).map(([side, { map, ...v }]) => [side, v])) as Record<CaptureSide, SideScores>
  return { shot, width: W, height: H, ss, alignment: alignmentStats(f), channels: summary, smoothness, blobs, maps: { ...channels, smoothness: smooth }, fields: f }
}

// ── Surface smoothness (#584): crumple on paint, which a dark gloss shows as zig-zag reflections ──

/**
 * Tunables, in output (canvas) pixels unless named otherwise; scaled by the capture's `ss`. Calibrated on archived
 * oracle captures (podium-white 3q / front / rear, ss 2, i8 normals): the patrol's Tripo source scores .40 / .41 / .18
 * fine, the Richter K3's .15 / .17 / .08 (its creases and shut lines are the rest), the patrol's faired source
 * .02 / - / .04.
 */
export const SMOOTHNESS_DEFAULTS = Object.freeze({
  /** Box mean of this radius before differencing: the capture's 8-bit normals step about .45 degrees. */
  blurPx: 0.5,
  /** Paint shrunk by this much, so silhouettes and paint borders never count. */
  erodePx: 1.5,
  /**
   * Second difference of the normal at `stepPx` either side, the smallest over eight directions: a crease or a shut
   * line is smooth along itself, so it scores near 0 there; a crumpled surface is rough every way. A pixel is rough
   * past `thresholdDeg`.
   */
  scales: Object.freeze([
    Object.freeze({ name: 'fine', stepPx: 3, thresholdDeg: 0.35 }),
    Object.freeze({ name: 'mid', stepPx: 8, thresholdDeg: 0.8 }),
  ]),
  /** A paint pixel is crumpled when over `share` of the paint within `windowPx` is rough (a line covers far less). */
  windowPx: 6,
  share: 0.5,
  /** The fine scale gates: crumpled share of paint at most this. The mid scale is reported, not gated (see below). */
  maxCrumple: 0.2,
  /** A line pixel: the largest directional second difference over this while the smallest stays rough-free. */
  creaseDeg: 4,
})
/** `SMOOTHNESS_DEFAULTS` says what each one is. */
export type SmoothnessOptions = Record<Exclude<keyof typeof SMOOTHNESS_DEFAULTS, 'scales'>, number> & { scales: readonly { name: 'fine' | 'mid'; stepPx: number; thresholdDeg: number }[] }
/** Shares of the paint, 0 to 1: crumpled at each scale, and on a line. All null without paint. */
export interface SmoothnessScores { paintPx: number; fine: number | null; mid: number | null; lines: number | null }
/** How straight reflections run: the mean angle off, in degrees (null where nothing could be read), and how many pixels say so. */
export interface Straightness { wobbleDeg: number | null; weight: number }
/** The baked car, or its source. */
export type CaptureSide = 'baked' | 'raw'
export interface SideScores extends SmoothnessScores { straightness: Straightness; pass: boolean }
export interface SideSmoothness extends SideScores { /** Crumpled at the fine scale. */ map: Mask | null }

/** Box sum of radius r over a W x H plane. */
export function boxSum(v: ArrayLike<number>, W: number, H: number, r: number): Floats {
  const t = new Float32Array(W * H), out = new Float32Array(W * H)
  for (let y = 0; y < H; y++) {
    let s = 0
    for (let x = -r; x < W; x++) {
      if (x + r < W) s += v[y * W + x + r]
      if (x - r - 1 >= 0) s -= v[y * W + x - r - 1]
      if (x >= 0) t[y * W + x] = s
    }
  }
  for (let x = 0; x < W; x++) {
    let s = 0
    for (let y = -r; y < H; y++) {
      if (y + r < H) s += t[(y + r) * W + x]
      if (y - r - 1 >= 0) s -= t[(y - r - 1) * W + x]
      if (y >= 0) out[y * W + x] = s
    }
  }
  return out
}

/** Unit normals averaged over a box of radius r within `valid`. */
export function blurNormals(normals: Floats, valid: ArrayLike<number>, W: number, H: number, r: number): Floats {
  if (r <= 0) return normals
  const N = W * H, out = new Float32Array(N * 3), c = new Float32Array(N)
  for (let k = 0; k < 3; k++) {
    for (let p = 0; p < N; p++) c[p] = valid[p] ? normals[p * 3 + k] : 0
    const s = boxSum(c, W, H, r)
    for (let p = 0; p < N; p++) out[p * 3 + k] = s[p]
  }
  for (let p = 0; p < N; p++) {
    const l = Math.hypot(out[p * 3], out[p * 3 + 1], out[p * 3 + 2]) || 1
    out[p * 3] /= l; out[p * 3 + 1] /= l; out[p * 3 + 2] /= l
  }
  return out
}

/**
 * Per `valid` pixel, the angle (degrees) between its normal and the mean of the normals `step` pixels either side,
 * smallest and largest over eight directions. The angle is atan2(|n x m|, n . m): acos loses about .4 degrees near 1
 * in float.
 */
export function normalSecondDifference(normals: ArrayLike<number>, valid: ArrayLike<number>, W: number, H: number, step: number): { min: Floats; max: Floats } {
  const min = new Float32Array(W * H), max = new Float32Array(W * H)
  const dirs = Array.from({ length: 8 }, (_, k) => [Math.round(step * Math.cos(k * Math.PI / 8)), Math.round(step * Math.sin(k * Math.PI / 8))])
  for (let y = step; y < H - step; y++) for (let x = step; x < W - step; x++) {
    const p = y * W + x
    if (!valid[p]) continue
    const nx = normals[p * 3], ny = normals[p * 3 + 1], nz = normals[p * 3 + 2]
    let lo = Infinity, hi = 0
    for (const [dx, dy] of dirs) {
      const a = (y - dy) * W + x - dx, b = (y + dy) * W + x + dx
      if (!valid[a] || !valid[b]) continue
      const mx = normals[a * 3] + normals[b * 3], my = normals[a * 3 + 1] + normals[b * 3 + 1], mz = normals[a * 3 + 2] + normals[b * 3 + 2]
      const cx = ny * mz - nz * my, cy = nz * mx - nx * mz, cz = nx * my - ny * mx
      const angle = Math.atan2(Math.hypot(cx, cy, cz), nx * mx + ny * my + nz * mz) * 180 / Math.PI
      if (angle < lo) lo = angle
      if (angle > hi) hi = angle
    }
    if (lo !== Infinity) { min[p] = lo; max[p] = hi }
  }
  return { min, max }
}

/**
 * Crumple of a normal plane over `paint` (0/1 per pixel): per scale, the share of (eroded) paint where most of the
 * paint around is rough; `lines`, the share of paint on a line (a crease or a gap: rough across, smooth along), which
 * a fix that melts creases drives down. Returns the scores and the fine scale's crumpled map.
 */
export function surfaceSmoothness(normals: Floats, paint: ArrayLike<number>, W: number, H: number, ss = 1, opts: Partial<SmoothnessOptions> = {}): SmoothnessScores & { map: Mask | null } {
  const o = { ...SMOOTHNESS_DEFAULTS, ...opts }
  const N = W * H
  const valid = erode(paint, W, H, Math.round(o.erodePx * ss))
  let paintPx = 0
  for (let p = 0; p < N; p++) paintPx += valid[p]
  // Each scale of `o.scales` puts its own score in below, and the fine one the lines.
  const out = { paintPx: +(paintPx / (ss * ss)).toFixed(0) } as SmoothnessScores
  if (!paintPx) return { ...out, fine: null, mid: null, lines: null, map: new Uint8Array(N) }
  const n = blurNormals(normals, valid, W, H, Math.round(o.blurPx * ss))
  const area = boxSum(Float32Array.from(valid), W, H, Math.round(o.windowPx * ss))
  let map: Mask | null = null
  for (const scale of o.scales) {
    const { min, max } = normalSecondDifference(n, valid, W, H, Math.max(1, Math.round(scale.stepPx * ss)))
    const rough = new Float32Array(N)
    for (let p = 0; p < N; p++) if (valid[p] && min[p] > scale.thresholdDeg) rough[p] = 1
    const near = boxSum(rough, W, H, Math.round(o.windowPx * ss)), crumpled = new Uint8Array(N)
    let count = 0
    for (let p = 0; p < N; p++) if (valid[p] && near[p] > o.share * area[p]) { crumpled[p] = 1; count++ }
    out[scale.name] = +(count / paintPx).toFixed(4)
    if (scale.name === 'fine') {
      map = crumpled
      let lines = 0
      for (let p = 0; p < N; p++) if (valid[p] && max[p] > o.creaseDeg && min[p] <= scale.thresholdDeg) lines++
      out.lines = +(lines / paintPx).toFixed(4)
    }
  }
  return { ...out, map }
}

/** Smoothness of the bake and of the source over the shot's paint (`f.paint`), and whether each passes. */
export function smoothnessChannel(capture: Pick<Capture, 'bakedNormal' | 'rawNormal'>, f: Pick<CaptureFields, 'W' | 'H' | 'N' | 'ss' | 'paint'>, opts: Partial<SmoothnessOptions> = {}): Record<CaptureSide, SideSmoothness> {
  const o = { ...SMOOTHNESS_DEFAULTS, ...opts }
  // The loop fills in both sides.
  const result = {} as Record<CaptureSide, SideSmoothness>
  for (const [side, plane] of [['baked', capture.bakedNormal], ['raw', capture.rawNormal]] as const) {
    const normals = unpackNormals(plane, f.N)
    const { map, ...scores } = surfaceSmoothness(normals, f.paint, f.W, f.H, f.ss, o)
    // Reported, not gated: how straight the strip-light reflections run (`reflectionStraightness`).
    const straightness = reflectionStraightness(normals, f.paint, f.W, f.H, f.ss)
    result[side] = { ...scores, straightness, pass: scores.fine === null || scores.fine <= o.maxCrumple, map }
  }
  return result
}

// ── Reflection-line straightness (#584) ──

/**
 * Scales (px at 1280 wide) and gradient knee, calibrated on the patrol bake-off frames (Blender, side / 3q): raw 14.7 /
 * 18.7, positions Laplacian 150 13.2 / -, normal-only fair 11.6 / 15.3, positions Laplacian 600 11.1 / 15.3 degrees.
 */
export const STRAIGHTNESS_DEFAULTS = Object.freeze({ erodePx: 3, smallPx: 6, largePx: 60, minGrad: 0.004, up: 1 })
export type StraightnessOptions = Record<keyof typeof STRAIGHTNESS_DEFAULTS, number>

/** Masked Gaussian (three box passes each way) of a scalar plane: sum(mask f) / sum(mask). */
function maskedBlur(src: ArrayLike<number>, mask: ArrayLike<number>, W: number, H: number, sigma: number) {
  const r = Math.max(1, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2))
  const pass = (f: Floats, horiz: boolean) => {
    const out = new Float32Array(W * H), n = horiz ? W : H, lines = horiz ? H : W
    for (let line = 0; line < lines; line++) {
      const at = (k: number) => (horiz ? line * W + k : k * W + line)
      let s = 0
      for (let k = 0; k <= Math.min(r, n - 1); k++) s += f[at(k)]
      for (let k = 0; k < n; k++) {
        out[at(k)] = s
        if (k + r + 1 < n) s += f[at(k + r + 1)]
        if (k - r >= 0) s -= f[at(k - r)]
      }
    }
    return out
  }
  let a = new Float32Array(W * H), b = new Float32Array(W * H)
  for (let p = 0; p < W * H; p++) if (mask[p]) { a[p] = src[p]; b[p] = 1 }
  for (let k = 0; k < 3; k++) for (const horiz of [true, false]) { a = pass(a, horiz); b = pass(b, horiz) }
  for (let p = 0; p < W * H; p++) a[p] = b[p] > 1e-6 ? a[p] / b[p] : 0
  return a
}

/**
 * How much the reflection lines on paint wobble: the isophotes of the normal's `up` component (the lines a long
 * horizontal strip light draws on gloss paint), read as a doubled-angle orientation at `smallPx` and compared with
 * their own direction at `largePx`. `wobbleDeg` is the weighted mean angle between the two over eroded paint
 * (straight, parallel highlights score low however the panel curves; 10-20 cm waves score high).
 * `surfaceSmoothness` scores fine crumple and does not separate a position-faired panel from a normal-faired one.
 */
export function reflectionStraightness(normals: ArrayLike<number>, paint: ArrayLike<number>, W: number, H: number, ss = 1, opts: Partial<StraightnessOptions> = {}): Straightness {
  const o = { ...STRAIGHTNESS_DEFAULTS, ...opts }, N = W * H
  const valid = erode(paint, W, H, Math.round(o.erodePx * ss))
  const up = new Float32Array(N)
  for (let p = 0; p < N; p++) up[p] = normals[p * 3 + o.up]
  const s = maskedBlur(up, paint, W, H, o.smallPx * ss)
  // Each pixel weighs by how clear its isophote's direction is: full past `minGrad` of `up` per 1280-wide pixel,
  // fading below it (a hard floor let the measured population shrink as fairing flattened a panel).
  const cx = new Float32Array(N), cy = new Float32Array(N), wt = new Float32Array(N)
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const p = y * W + x
    if (!valid[p]) continue
    const gx = (s[p + 1] - s[p - 1]) / 2, gy = (s[p + W] - s[p - W]) / 2, g2 = gx * gx + gy * gy
    if (!(g2 > 1e-14)) continue
    wt[p] = Math.min(1, Math.sqrt(g2) * ss / o.minGrad)
    cx[p] = (gx * gx - gy * gy) / g2; cy[p] = 2 * gx * gy / g2
  }
  const lx = maskedBlur(cx.map((v, p) => v * wt[p]), valid, W, H, o.largePx * ss)
  const ly = maskedBlur(cy.map((v, p) => v * wt[p]), valid, W, H, o.largePx * ss)
  let sum = 0, weight = 0
  for (let p = 0; p < N; p++) {
    if (!wt[p]) continue
    const l = Math.hypot(lx[p], ly[p])
    if (l < 1e-6) continue
    sum += wt[p] * Math.acos(Math.max(-1, Math.min(1, (cx[p] * lx[p] + cy[p] * ly[p]) / l))) * 90 / Math.PI
    weight += wt[p]
  }
  return weight ? { wobbleDeg: +(sum / weight).toFixed(2), weight: +(weight / (ss * ss)).toFixed(0) } : { wobbleDeg: null, weight: 0 }
}

// ── Overlays ──

const CHANNEL_COLOUR: Record<Channel, number[]> = { albedo: [255, 70, 200], normal: [60, 200, 255], silhouette: [255, 190, 40] }

function strokeRect(img: Picture, x: number, y: number, w: number, h: number, colour: readonly number[], t = 2) {
  const { width: W, height: H, data } = img
  const put = (px: number, py: number) => {
    if (px < 0 || py < 0 || px >= W || py >= H) return
    const o = (py * W + px) * 4
    data[o] = colour[0]; data[o + 1] = colour[1]; data[o + 2] = colour[2]; data[o + 3] = 255
  }
  for (let k = 0; k < t; k++) {
    for (let i = x - k; i <= x + w + k; i++) { put(i, y - k); put(i, y + h + k) }
    for (let j = y - k; j <= y + h + k; j++) { put(x - k, j); put(x + w + k, j) }
  }
}

/** Max-pools a capture-resolution map to the beauty shot's size, amplified 4x, tinted by the channel. */
export function errorMapImage(err: ArrayLike<number>, W: number, H: number, ss: number, colour: readonly number[], amplify = 4): Picture {
  const w = Math.round(W / ss), h = Math.round(H / ss), data = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 0
    for (let dy = 0; dy < ss; dy++) for (let dx = 0; dx < ss; dx++) {
      const yy = y * ss + dy, xx = x * ss + dx
      if (yy < H && xx < W) m = Math.max(m, err[yy * W + xx])
    }
    const a = Math.min(1, m * amplify), o = (y * w + x) * 4
    data[o] = 18 + a * (colour[0] - 18); data[o + 1] = 20 + a * (colour[1] - 20); data[o + 2] = 26 + a * (colour[2] - 26); data[o + 3] = 255
  }
  return { width: w, height: h, data }
}

/** A capture's header that has its camera, which the zebra needs. */
export type CameraHeader = CaptureHeader & { vp: number[] }

/** Mirror-zebra stripes of a normal plane (world space), seen from the capture's camera. */
export function zebraImage(normals: ArrayLike<number>, cover: ArrayLike<number>, header: Pick<CameraHeader, 'width' | 'height' | 'ss' | 'vp' | 'reversedZ'>, stripes = 9): Picture {
  const { width: W, height: H, ss = 1, vp } = header
  const inv = invert4(vp)
  const revZ = header.reversedZ === true
  const zNear = revZ ? 1 : 0, zFar = revZ ? 0.5 : 1
  const w = Math.round(W / ss), h = Math.round(H / ss), data = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = (y * ss + (ss >> 1)) * W + x * ss + (ss >> 1), o = (y * w + x) * 4
    if (!cover[p]) { data[o] = 14; data[o + 1] = 16; data[o + 2] = 22; data[o + 3] = 255; continue }
    const ndcX = ((x + 0.5) / w) * 2 - 1, ndcY = 1 - ((y + 0.5) / h) * 2
    const a = mulPoint(inv, [ndcX, ndcY, zNear, 1]), b = mulPoint(inv, [ndcX, ndcY, zFar, 1])
    let d = [b[0] / b[3] - a[0] / a[3], b[1] / b[3] - a[1] / a[3], b[2] / b[3] - a[2] / a[3]]
    const l = Math.hypot(...d) || 1
    d = d.map((v) => v / l)
    const n = [normals[p * 3], normals[p * 3 + 1], normals[p * 3 + 2]]
    const k = 2 * (d[0] * n[0] + d[1] * n[1] + d[2] * n[2])
    const ry = d[1] - k * n[1]
    const v = Math.floor((ry * 0.5 + 0.5) * stripes * 2) & 1 ? 235 : 30
    data[o] = v; data[o + 1] = v; data[o + 2] = v; data[o + 3] = 255
  }
  return { width: w, height: h, data }
}

function mulPoint(m: number[], v: number[]) {
  return [0, 1, 2, 3].map((r) => m[r] * v[0] + m[4 + r] * v[1] + m[8 + r] * v[2] + m[12 + r] * v[3])
}

/** Inverse of a column-major 4x4. */
export function invert4(m: ArrayLike<number>): number[] {
  const a = Array.from(m), inv = new Array<number>(16)
  inv[0] = a[5] * a[10] * a[15] - a[5] * a[11] * a[14] - a[9] * a[6] * a[15] + a[9] * a[7] * a[14] + a[13] * a[6] * a[11] - a[13] * a[7] * a[10]
  inv[4] = -a[4] * a[10] * a[15] + a[4] * a[11] * a[14] + a[8] * a[6] * a[15] - a[8] * a[7] * a[14] - a[12] * a[6] * a[11] + a[12] * a[7] * a[10]
  inv[8] = a[4] * a[9] * a[15] - a[4] * a[11] * a[13] - a[8] * a[5] * a[15] + a[8] * a[7] * a[13] + a[12] * a[5] * a[11] - a[12] * a[7] * a[9]
  inv[12] = -a[4] * a[9] * a[14] + a[4] * a[10] * a[13] + a[8] * a[5] * a[14] - a[8] * a[6] * a[13] - a[12] * a[5] * a[10] + a[12] * a[6] * a[9]
  inv[1] = -a[1] * a[10] * a[15] + a[1] * a[11] * a[14] + a[9] * a[2] * a[15] - a[9] * a[3] * a[14] - a[13] * a[2] * a[11] + a[13] * a[3] * a[10]
  inv[5] = a[0] * a[10] * a[15] - a[0] * a[11] * a[14] - a[8] * a[2] * a[15] + a[8] * a[3] * a[14] + a[12] * a[2] * a[11] - a[12] * a[3] * a[10]
  inv[9] = -a[0] * a[9] * a[15] + a[0] * a[11] * a[13] + a[8] * a[1] * a[15] - a[8] * a[3] * a[13] - a[12] * a[1] * a[11] + a[12] * a[3] * a[9]
  inv[13] = a[0] * a[9] * a[14] - a[0] * a[10] * a[13] - a[8] * a[1] * a[14] + a[8] * a[2] * a[13] + a[12] * a[1] * a[10] - a[12] * a[2] * a[9]
  inv[2] = a[1] * a[6] * a[15] - a[1] * a[7] * a[14] - a[5] * a[2] * a[15] + a[5] * a[3] * a[14] + a[13] * a[2] * a[7] - a[13] * a[3] * a[6]
  inv[6] = -a[0] * a[6] * a[15] + a[0] * a[7] * a[14] + a[4] * a[2] * a[15] - a[4] * a[3] * a[14] - a[12] * a[2] * a[7] + a[12] * a[3] * a[6]
  inv[10] = a[0] * a[5] * a[15] - a[0] * a[7] * a[13] - a[4] * a[1] * a[15] + a[4] * a[3] * a[13] + a[12] * a[1] * a[7] - a[12] * a[3] * a[5]
  inv[14] = -a[0] * a[5] * a[14] + a[0] * a[6] * a[13] + a[4] * a[1] * a[14] - a[4] * a[2] * a[13] - a[12] * a[1] * a[6] + a[12] * a[2] * a[5]
  inv[3] = -a[1] * a[6] * a[11] + a[1] * a[7] * a[10] + a[5] * a[2] * a[11] - a[5] * a[3] * a[10] - a[9] * a[2] * a[7] + a[9] * a[3] * a[6]
  inv[7] = a[0] * a[6] * a[11] - a[0] * a[7] * a[10] - a[4] * a[2] * a[11] + a[4] * a[3] * a[10] + a[8] * a[2] * a[7] - a[8] * a[3] * a[6]
  inv[11] = -a[0] * a[5] * a[11] + a[0] * a[7] * a[9] + a[4] * a[1] * a[11] - a[4] * a[3] * a[9] - a[8] * a[1] * a[7] + a[8] * a[3] * a[5]
  inv[15] = a[0] * a[5] * a[10] - a[0] * a[6] * a[9] - a[4] * a[1] * a[10] + a[4] * a[2] * a[9] + a[8] * a[1] * a[6] - a[8] * a[2] * a[5]
  const det = a[0] * inv[0] + a[1] * inv[4] + a[2] * inv[8] + a[3] * inv[12]
  return inv.map((v) => v / det)
}

function sideBySide(left: Picture, right: Picture, gap = 12): Picture {
  const W = left.width + gap + right.width, H = Math.max(left.height, right.height), data = new Uint8Array(W * H * 4)
  for (let i = 0; i < W * H; i++) { data[i * 4] = 12; data[i * 4 + 1] = 14; data[i * 4 + 2] = 20; data[i * 4 + 3] = 255 }
  for (const [img, x0] of [[left, 0], [right, left.width + gap]] as const) {
    for (let y = 0; y < img.height; y++) data.set(img.data.subarray(y * img.width * 4, (y + 1) * img.width * 4), (y * W + x0) * 4)
  }
  return { width: W, height: H, data }
}

/** The files `writeOverlays` wrote. */
export type OverlayPaths = Record<Channel | 'zebra', string>

/**
 * Per channel: the beauty shot with every ranked blob boxed and numbered | the 4x amplified error map (boxed too).
 * Plus `<shot>.zebra.png`: baked | source mirror-zebra over their own coverage.
 */
export function writeOverlays(outDir: string, shot: string, beauty: Picture, capture: { header: CameraHeader }, analysis: CaptureAnalysis): OverlayPaths {
  const { writePngSync, drawText } = overlayIo()
  const { width: W, height: H, ss } = analysis
  // Each channel's file and the zebra's are put in below.
  const paths = {} as OverlayPaths
  for (const name of CHANNELS) {
    const left = { width: beauty.width, height: beauty.height, data: Uint8Array.from(beauty.data) }
    const right = errorMapImage(analysis.maps[name].err, W, H, ss, CHANNEL_COLOUR[name])
    for (const b of analysis.blobs.filter((x) => x.channel === name && isListed(x))) {
      const [x, y, w, h] = b.bbox.map(Math.round)
      for (const img of [left, right]) {
        strokeRect(img, x - 2, y - 2, w + 3, h + 3, CHANNEL_COLOUR[name])
        drawText(img.data, img.width, img.height, x, Math.max(0, y - 18), String(b.rank), CHANNEL_COLOUR[name], 2)
      }
    }
    drawText(left.data, left.width, left.height, 10, 10, `${shot} ${name}`, [242, 246, 255], 2)
    drawText(right.data, right.width, right.height, 10, 10, `${name} error x4`, [242, 246, 255], 2)
    const img = sideBySide(left, right)
    paths[name] = join(outDir, `${shot}.${name}.png`)
    writePngSync(paths[name], img)
  }
  const z = sideBySide(zebraImage(analysis.maps.normal.nb, analysis.fields.bCov, capture.header), zebraImage(analysis.maps.normal.nr, analysis.fields.rCov.map((c, p) => c && !analysis.fields.wheel[p] ? 1 : 0), capture.header))
  drawText(z.data, z.width, z.height, 10, 10, 'baked zebra', [255, 120, 80], 2)
  drawText(z.data, z.width, z.height, z.width / 2 + 16, 10, 'source zebra', [255, 120, 80], 2)
  paths.zebra = join(outDir, `${shot}.zebra.png`)
  writePngSync(paths.zebra, z)
  return paths
}

/** Writes text into a picture's pixels (workbench.ts `drawBitmapText`). */
export type DrawText = (pixels: Bytes, width: number, height: number, x: number, y: number, text: string, colour?: number[], scale?: number) => void

let overlayIoCache: { writePngSync: (path: string, img: Picture) => void; drawText: DrawText } | null = null
function overlayIo() {
  if (!overlayIoCache) throw new Error('call await prepareOverlays() before writing overlays')
  return overlayIoCache
}
/** Loads the PNG writer; the caller hands in the workbench's bitmap font (`drawBitmapText`), so this module never
 * imports the CLI entry (a dynamic import of it from inside its own top-level await never settles). */
export async function prepareOverlays({ drawText }: { drawText: DrawText }): Promise<void> {
  const { writePng } = await import('./detail.ts')
  overlayIoCache = { writePngSync: (path, img) => writeFileSync(path, writePng(img.width, img.height, img.data)), drawText }
}

// ── Baseline ──

const iou = (a: number[], b: number[]) => {
  const x0 = Math.max(a[0], b[0]), y0 = Math.max(a[1], b[1]), x1 = Math.min(a[0] + a[2], b[0] + b[2]), y1 = Math.min(a[1] + a[3], b[1] + b[3])
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0)
  return inter / Math.max(1e-9, a[2] * a[3] + b[2] * b[3] - inter)
}

/** What tells one blob from another between two runs. */
type BlobPlace = Pick<OracleBlob, 'shot' | 'channel' | 'bbox' | 'centroid'>
/** Two runs compared: one entry for each blob of a shot that both have. */
export type BaselineEntry =
  | { status: 'worse' | 'improved' | 'unchanged'; id: string; baselineId: string; score: number; baselineScore: number }
  | { status: 'new'; id: string; score: number }
  | FixedEntry
export interface FixedEntry { status: 'fixed'; id?: undefined; baselineId: string; baselineScore: number; bbox: number[]; centroid: number[]; pick?: OraclePick }
export interface BaselineComparison { counts: Record<BaselineStatus, number>; entries: BaselineEntry[] }

/** One shot of a defects.json. */
export interface OracleShotReport extends Pick<CaptureAnalysis, 'shot' | 'alignment' | 'blobs'> {
  /** Left out by a run from before it was measured. */
  smoothness?: CaptureAnalysis['smoothness']
  overlays?: Partial<OverlayPaths>
  /** The plain picture's file. */
  beauty?: string
}
/** What an oracle run writes as defects.json. */
export interface OracleReport {
  ok: boolean
  outDir: string
  totalMs: number
  /** How many blobs of a channel the run listed. */
  top?: number
  baseline?: BaselineComparison | null
  shots: OracleShotReport[]
}
/** What of a report the comparison reads. An older file may lack any of it. */
export interface ComparedReport { shots?: (Pick<OracleShotReport, 'shot'> & Partial<Pick<OracleShotReport, 'blobs'>>)[] }

/** Whether two blobs are the same defect: same shot and channel, boxes overlapping or centroids near. */
export function blobMatchScore(a: BlobPlace, b: BlobPlace): number {
  if (a.shot !== b.shot || a.channel !== b.channel) return 0
  const overlap = iou(a.bbox, b.bbox)
  const reach = Math.max(16, 0.5 * Math.hypot(a.bbox[2], a.bbox[3]), 0.5 * Math.hypot(b.bbox[2], b.bbox[3]))
  const dist = Math.hypot(a.centroid[0] - b.centroid[0], a.centroid[1] - b.centroid[1])
  if (overlap < 0.05 && dist > reach) return 0
  return overlap + Math.max(0, 1 - dist / reach)
}

/**
 * Classifies blobs against an earlier defects.json: `new` (no earlier match), `fixed` (an earlier blob with none now),
 * and for matched pairs `worse` / `improved` when the score moved past `ratio`, else `unchanged`. Only shots and
 * channels present in both runs are compared. Writes the status on the blobs of `current` too.
 */
export function compareWithBaseline(baseline: ComparedReport, current: ComparedReport, { ratio = 1.25 }: { ratio?: number } = {}): BaselineComparison {
  const flat = (r: ComparedReport) => (r.shots ?? []).flatMap((s) => s.blobs ?? [])
  const before = flat(baseline), after = flat(current)
  const shotsBoth = new Set((current.shots ?? []).map((s) => s.shot).filter((s) => (baseline.shots ?? []).some((b) => b.shot === s)))
  const pairs: [score: number, after: OracleBlob, before: OracleBlob][] = []
  for (const a of after) for (const b of before) { const s = blobMatchScore(a, b); if (s > 0) pairs.push([s, a, b]) }
  pairs.sort((x, y) => y[0] - x[0])
  const usedA = new Set<string>(), usedB = new Set<string>(), entries: BaselineEntry[] = []
  for (const [, a, b] of pairs) {
    if (usedA.has(a.id) || usedB.has(b.id)) continue
    usedA.add(a.id); usedB.add(b.id)
    const r = a.score / Math.max(1e-9, b.score)
    entries.push({ status: r > ratio ? 'worse' : r < 1 / ratio ? 'improved' : 'unchanged', id: a.id, baselineId: b.id, score: a.score, baselineScore: b.score })
  }
  for (const a of after) if (!usedA.has(a.id) && shotsBoth.has(a.shot)) entries.push({ status: 'new', id: a.id, score: a.score })
  for (const b of before) if (!usedB.has(b.id) && shotsBoth.has(b.shot)) {
    entries.push({ status: 'fixed', baselineId: b.id, baselineScore: b.score, bbox: b.bbox, centroid: b.centroid, ...(b.pick ? { pick: b.pick } : {}) })
  }
  const counts = { new: 0, fixed: 0, worse: 0, improved: 0, unchanged: 0 }
  for (const e of entries) counts[e.status]++
  const byId = new Map(entries.filter((e) => e.id).map((e) => [e.id, e.status]))
  for (const a of after) { const st = byId.get(a.id); if (st) a.status = st }
  return { counts, entries }
}

/** A changed blob below the top N is listed only from this score up (about a 20-px mark at full contrast). */
export const PROMOTE_MIN_SCORE = 20

/**
 * After a baseline comparison, lists up to `top` more blobs per shot and channel from below the top N: `new` ones
 * first, then `worse`, each by score, from `minScore` up. A small new defect under big persistent ones (a one-pixel
 * hood seam beside the kidney surrounds) is reported; slivers are not. Marks them `listed` and `promoted`.
 */
export function promoteChanged(blobs: OracleBlob[], { top = 8, minScore = PROMOTE_MIN_SCORE }: { top?: number; minScore?: number } = {}): OracleBlob[] {
  const groups = new Map<string, OracleBlob[]>()
  for (const b of blobs) {
    if (b.listed !== false || (b.status !== 'new' && b.status !== 'worse') || b.score < minScore) continue
    const key = `${b.shot}:${b.channel}`
    groups.set(key, [...(groups.get(key) ?? []), b])
  }
  for (const group of groups.values()) {
    group.sort((a, b) => (a.status === 'new' ? 0 : 1) - (b.status === 'new' ? 0 : 1) || b.score - a.score || a.rank - b.rank)
    for (const b of group.slice(0, top)) { b.listed = true; b.promoted = b.status }
  }
  return blobs
}

/** Whether a blob is reported (picked, drawn, printed). */
export function isListed(blob: Pick<OracleBlob, 'listed'>): boolean {
  return blob.listed !== false
}

export interface ReportSummary extends Pick<OracleReport, 'ok' | 'outDir' | 'totalMs'> {
  baseline?: BaselineComparison['counts']
  /** `top` and `fixed` are lines to print. */
  shots: (Pick<OracleShotReport, 'shot' | 'alignment' | 'smoothness' | 'overlays'> & { top: string[]; fixed?: string[] })[]
}

/** The short console summary: per shot, alignment and each channel's top blobs with their blame. */
export function summarizeReport(report: OracleReport): ReportSummary {
  return {
    ok: report.ok, outDir: report.outDir, totalMs: report.totalMs,
    ...(report.baseline ? { baseline: report.baseline.counts } : {}),
    shots: report.shots.map((s) => ({
      shot: s.shot, alignment: s.alignment, ...(s.smoothness ? { smoothness: s.smoothness } : {}), overlays: s.overlays,
      top: s.blobs.filter((b) => b.rank <= 3 || b.promoted === 'new')
        .map((b) => `${b.channel}#${b.rank} score ${b.score} area ${b.areaPx} at ${b.centroid.join(',')}`
          + (b.pick?.layer !== undefined ? ` ${b.pick.layer}/sub ${b.pick.subrole}/part ${b.pick.part}` : '') + (b.status ? ` [${b.status}]` : '')),
      ...(report.baseline ? { fixed: report.baseline.entries.filter((e): e is FixedEntry => e.status === 'fixed' && e.baselineId.startsWith(`${s.shot}:`) && e.baselineScore >= PROMOTE_MIN_SCORE)
        .map((e) => `${e.baselineId} score ${e.baselineScore} at ${e.centroid?.join(',')}`) } : {}),
    })),
  }
}
