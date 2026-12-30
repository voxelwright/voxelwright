// Source fairing (#584): a repeatable clean-up of a generated car GLB before it is baked as a hero.
//
// Image-to-3D generators (Tripo H3.5 for the patrol and the six cars after it) leave two faults the bake cannot see,
// because it treats the source as the truth:
//   - crumple: the body's vertex normals carry millimetre noise and centimetre-scale lumps, which dark gloss paint
//     reflects as zig-zag "lightning" on every panel (`surfaceSmoothness` in oracle-diff.ts measures it);
//   - stray details the generator invents, such as a second door handle under the mirror.
//
// `fairSourceGlb` rewrites the body's NORMAL accessor (and, inside declared erase boxes, its POSITION accessor and
// the base-colour and metallic-roughness texels under them) in place. Vertex and index order never change, so a
// reviewed mask's `components` and `componentSha256` still hold; only `sourceSha256` is re-bound to the new bytes.
//
// Registry sources fair only vertices above the Otsu split. The factory runs
// both classes together, each reading its own neighbours. Two filters:
//   1. graph diffusion over each vertex's one-ring with a bilateral weight on the normal angle (`graph`): removes the
//      per-vertex noise while a crease's few-degree-per-edge turn stops it;
//   2. a joint-bilateral ball filter (`ball`): every paint vertex averages paint-cluster normals within R cells that
//      lie near its tangent plane and within the angle sigma of its own, which takes out lumps a few cm across that
//      graph diffusion would need thousands of rounds to reach.
//
// Usage:
//   node engine/sf/source-fair.ts --id patrol                       (input, output and options from the registry)
//   node engine/sf/source-fair.ts <in.glb> --out <out.glb> [--long 191 --fit-tall .282 --fit-wide .397]
//        [--erase x0,x1,y0,y1,z0,z1[,mirror]]... [--no-fair]
import { scanPanels, checkMovement, rejectPanels } from './fair-shape.ts'
import { filterSource } from './fair-native.ts'
import { createHash, type BinaryLike } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PosedMeshResult } from '../page/fine-core.ts'
import type { FairFilter, FilteredSource } from './fair-native.ts'
import type { PanelScan } from './fair-shape.ts'
import type { Gltf, GltfPrimitive, GltfTextureRef, GltfView } from './glb-read.ts'
import type { HeroTopology } from './hero-mesh.ts'
import type { Bytes, EraseBox, Floats, HeroPose, Indices, Picture, ThickenSpec, Vec3 } from './shapes.ts'

/** What `fairSourceGlb` was asked for, kept in the file it writes. `digest` covers the file with the rest of the mark in it. */
export interface FairMark {
  version: number
  lengthMm: number
  fair: FairFilter
  shape?: boolean
  continuous?: boolean
  unified?: boolean
  vertices?: number
  darkVertices?: number
  lumaSplit?: number
  digest?: string
}
/** A GLB's JSON to write. A view may leave out its length when `writeGlb` is given its bytes. */
export interface GltfDraft extends Omit<Gltf, 'asset' | 'bufferViews'> {
  asset: { version?: string; extras?: { voxelwrightFair?: FairMark; [more: string]: unknown } }
  bufferViews: (Omit<GltfView, 'byteLength'> & { byteLength?: number })[]
}
/** A GLB's JSON as `parseGlb` passes it: each view says how long it is and lies inside the buffer. */
export interface ParsedGltf extends GltfDraft { bufferViews: GltfView[] }
/** A generated car's GLB: its pictures are in the file. */
export interface SourceGltf extends ParsedGltf {
  textures: { source: number }[]
  images: { bufferView: number; mimeType?: string }[]
}
type MarkedGltf = GltfDraft & { asset: { extras: { voxelwrightFair: FairMark } } }

/** What an accessor holds: floats, or whole numbers of one, two or four bytes. */
export type AccessorValues = Floats | Indices
/** RGBA texels to read: a `Picture`, or the same from a list. */
export interface Texels { width: number; height: number; data: ArrayLike<number> }

/** Defaults the patrol was checked with. */
export const SOURCE_FAIR_DEFAULTS: FairFilter = Object.freeze({
  graph: Object.freeze({ iterations: 60, sigmaDeg: 5 }),
  ball: Object.freeze({ cell: 0.5, radius: 3, sigmaDeg: 12, passes: 2, tangentShare: 0.35 }),
})

/** Non-terracing single-class fairing preset for local meshes (#1970): removes the Otsu class wall
 * and replaces 60-round sigma 5° self-guided diffusion (which shock-filters curved panels into
 * saw-tooth contours) with 10-round sigma 10° graph diffusion plus the same 2-pass ball filter. */
export const SOURCE_FAIR_UNIFIED: FairFilter = Object.freeze({
  graph: Object.freeze({ iterations: 10, sigmaDeg: 10 }),
  ball: Object.freeze({ cell: 0.5, radius: 3, sigmaDeg: 12, passes: 2, tangentShare: 0.35 }),
})

// ── GLB container ──

/**
 * The JSON and the binary chunk of a GLB, with the chunks, the buffer views and the images' views checked. The rest of
 * the JSON is not: it is taken to be glTF 2.0, or `J` where the caller knows more about its file.
 */
export function parseGlb<J extends GltfDraft = ParsedGltf>(bytes: Uint8Array): { json: J; bin: Buffer<ArrayBuffer> } {
  // Bytes of a file, never memory that threads share.
  const b = Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength)
  if (b.length < 20 || b.readUInt32LE(0) !== 0x46546c67 || b.readUInt32LE(4) !== 2 || b.readUInt32LE(8) !== b.length) throw new Error('not a GLB')
  let off = 12, json: (J & ParsedGltf) | null = null, bin: Buffer<ArrayBuffer> | null = null
  while (off + 8 <= b.length) {
    const len = b.readUInt32LE(off), type = b.readUInt32LE(off + 4)
    if (len % 4 || off + 8 + len > b.length) throw new Error('invalid GLB chunk length')
    if ((type === 0x4e4f534a && json) || (type === 0x004e4942 && bin)) throw new Error('duplicate GLB chunk')
    if (type === 0x4e4f534a) json = JSON.parse(b.toString('utf8', off + 8, off + 8 + len))
    else if (type === 0x004e4942) bin = b.subarray(off + 8, off + 8 + len)
    off += 8 + len
  }
  if (!json || !bin) throw new Error('GLB has no JSON or BIN chunk')
  const size = json.buffers?.[0]?.byteLength as number // the next line refuses a missing one: it is no integer
  if (off !== b.length || json.buffers?.length !== 1 || !Number.isSafeInteger(size) || size <= 0 || size > bin.length || bin.length - size > 3) throw new Error('invalid GLB buffer')
  for (const v of json.bufferViews) {
    const at = v.byteOffset ?? 0
    if ((v.buffer ?? 0) !== 0 || !Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(v.byteLength) ||
        v.byteLength <= 0 || at + v.byteLength > json.buffers[0].byteLength) throw new Error('invalid GLB buffer view')
  }
  for (const image of json.images ?? []) {
    if (image.bufferView !== undefined && (!json.bufferViews[image.bufferView] ||
        json.accessors.some((acc) => acc.bufferView === image.bufferView))) throw new Error('invalid or shared image buffer view')
  }
  return { json, bin }
}

/** Rebuilds a GLB with some bufferViews' bytes replaced (any length); every other view is copied as it was. `bin` may be null when `replace` has them all. */
export function writeGlb(json: GltfDraft, bin: Uint8Array | null, replace: ReadonlyMap<number, ArrayBufferView> = new Map(), mark: FairMark | null = null): Buffer<ArrayBuffer> {
  const out = structuredClone(json)
  const parts: Uint8Array[] = []
  let at = 0
  for (const [i, view] of out.bufferViews.entries()) {
    // A view with no new bytes is one of the file that `bin` came from, so it has a length.
    const bytes = replace.get(i) ?? bin!.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength!)
    const pad = (4 - (at % 4)) % 4
    if (pad) { parts.push(Buffer.alloc(pad)); at += pad }
    view.byteOffset = at
    view.byteLength = bytes.byteLength
    parts.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    at += bytes.byteLength
  }
  const binChunk = Buffer.concat([...parts, Buffer.alloc((4 - (at % 4)) % 4)])
  out.buffers = [{ byteLength: binChunk.length }]
  if (mark) {
    out.asset.extras ??= {}
    if (typeof out.asset.extras !== 'object' || Array.isArray(out.asset.extras)) throw new Error('expected object for GLB asset extras')
    out.asset.extras.voxelwrightFair = mark
    mark.digest = signature(out, binChunk)
  }
  let text = Buffer.from(JSON.stringify(out), 'utf8')
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)])
  const head = Buffer.alloc(12)
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + text.length + 8 + binChunk.length, 8)
  const ch = (len: number, type: number) => { const h = Buffer.alloc(8); h.writeUInt32LE(len, 0); h.writeUInt32LE(type, 4); return h }
  return Buffer.concat([head, ch(text.length, 0x4e4f534a), text, ch(binChunk.length, 0x004e4942), binChunk])
}

interface AccessorArray { readonly BYTES_PER_ELEMENT: number; new (buffer: ArrayBuffer): AccessorValues }
const COMPONENT: Record<number, AccessorArray | undefined> = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array, 5121: Uint8Array }
const WIDTH: Record<string, number | undefined> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }

/** A copy of an accessor's values (tightly packed views only, which is what the generators and Blender write). */
export function readAccessor(json: GltfDraft, bin: Uint8Array, index: number): AccessorValues {
  const acc = json.accessors[index], view = json.bufferViews[acc.bufferView]
  const Type = COMPONENT[acc.componentType], width = WIDTH[acc.type]
  if (!Type || !width) throw new Error(`accessor ${index}: unsupported ${acc.componentType}/${acc.type}`)
  if (view.byteStride && view.byteStride !== Type.BYTES_PER_ELEMENT * width) throw new Error(`accessor ${index} is interleaved`)
  const start = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0), count = acc.count * width
  if (!Number.isSafeInteger(acc.count) || acc.count <= 0 || !Number.isSafeInteger(acc.byteOffset ?? 0) || (acc.byteOffset ?? 0) < 0 ||
      (acc.byteOffset ?? 0) + count * Type.BYTES_PER_ELEMENT > view.byteLength!) throw new Error(`accessor ${index} out of bounds`)
  return new Type(bin.buffer.slice(bin.byteOffset + start, bin.byteOffset + start + count * Type.BYTES_PER_ELEMENT) as ArrayBuffer) // a file's bytes, as in parseGlb
}

// ── Geometry helpers ──

/** The factory and the assembler agree only on an intact, fully faired
 * GLB with the requested physical length and filter parameters. Cover both
 * attribute routing and binary payload, without putting timings into the file. */
const FAIR_VERSION = 1
function signature(json: GltfDraft, bin: BinaryLike) {
  return createHash('sha256').update(JSON.stringify(json)).update(bin).digest('hex')
}
/** The mark of a faired GLB, checked against the file and the car's length. Null for a file with no mark. */
export function verifiedFair(json: MarkedGltf, bin: BinaryLike, lengthMm: number): FairMark
export function verifiedFair(json: GltfDraft, bin: BinaryLike, lengthMm: number): FairMark | null
export function verifiedFair(json: GltfDraft, bin: BinaryLike, lengthMm: number): FairMark | null {
  const mark = json.asset?.extras?.voxelwrightFair
  if (mark === undefined) return null
  if (!mark || typeof mark !== 'object') throw new Error('invalid fairing metadata')
  const { digest, ...params } = mark
  const unsigned = structuredClone(json)
  unsigned.asset.extras!.voxelwrightFair = params // the mark was in them
  const expected = signature(unsigned, bin)
  const expectedFair = mark.unified === true ? SOURCE_FAIR_UNIFIED : SOURCE_FAIR_DEFAULTS
  if (expected !== digest || mark.version !== FAIR_VERSION || mark.lengthMm !== lengthMm ||
      (mark.unified !== undefined && mark.unified !== true) ||
      (mark.continuous !== undefined && mark.continuous !== true) ||
      (mark.unified === true && (mark.continuous === true || mark.darkVertices !== 0)) ||
      JSON.stringify(mark.fair) !== JSON.stringify(expectedFair)) throw new Error('stale or damaged combined fairing, rerun fair from the raw mesh')
  return mark
}

/** A GLB's body: its largest primitive, in the file's own frame. */
export interface SourceBody {
  body: GltfPrimitive
  /** Vertices. */
  n: number
  local: Floats
  normalsLocal: Floats
  indices: Indices
  uvs: Floats
  /** The file has no other primitive. */
  single: boolean
}
/** With `changePositions`, any truthy value, the positions too must have a buffer view of their own. */
export function bodyData(json: GltfDraft, bin: Uint8Array, changePositions: boolean | number = false): SourceBody {
  const prims = json.meshes.flatMap((m) => m.primitives)
  const body = prims.reduce((best, p) => json.accessors[p.attributes.POSITION].count > json.accessors[best.attributes.POSITION].count ? p : best)
  const n = json.accessors[body.attributes.POSITION].count
  if ((body.mode ?? 4) !== 4 || n < 3 || n > 3_000_000) throw new Error('expected indexed triangles within the source size limit')
  const get = (name: string, type: string, whole?: boolean | number) => {
    // A body without indices gives no accessor, which the line after next refuses.
    const id = name === 'indices' ? body.indices! : body.attributes[name]
    const a = json.accessors[id], view = json.bufferViews[a?.bufferView]
    if (!view || a.type !== type || a.normalized || a.sparse || (name === 'indices'
      ? ![5121, 5123, 5125].includes(a.componentType) || a.count % 3 || a.count > 18_000_000
      : a.componentType !== 5126 || a.count !== n)) throw new Error(`invalid body ${name} accessor`)
    if (whole && ((a.byteOffset ?? 0) || view.byteLength !== n * 12 ||
        json.accessors.some((b) => b !== a && b.bufferView === a.bufferView) ||
        json.images?.some((im) => im.bufferView === a.bufferView) ||
        prims.some((p) => Object.entries(p.attributes).some(([key, ref]) => ref === id && (p !== body || key !== name))))) throw new Error(`expected ${name} to fill its own float VEC3 buffer view`)
    return readAccessor(json, bin, id)
  }
  // `get` has just refused any other component type: floats for an attribute, whole numbers for the indices.
  const local = get('POSITION', 'VEC3', changePositions) as Floats, normalsLocal = get('NORMAL', 'VEC3', true) as Floats
  const uvs = get('TEXCOORD_0', 'VEC2') as Floats, indices = get('indices', 'SCALAR') as Indices
  for (let i = 0; i < indices.length; i++) if (indices[i] >= n) throw new Error('body vertex index out of bounds')
  for (let i = 0; i < n; i++) {
    const j = 3 * i
    const l = normalsLocal[j] ** 2 + normalsLocal[j + 1] ** 2 + normalsLocal[j + 2] ** 2
    if (!(l > 0.8 && l < 1.2) || !Number.isFinite(local[j] + local[j + 1] + local[j + 2]) || !Number.isFinite(uvs[2 * i] + uvs[2 * i + 1])) throw new Error(`invalid position, normal or UV at vertex ${i}`)
  }
  return { body, n, local, normalsLocal, indices, uvs, single: prims.length === 1 }
}

// Otsu alone cuts a saturated body in two where the light rolls off the
// shoulder. An abrupt 6° jump across the old split followed the same paint
// through both doors. Join only the dominant, highly chromatic pigment.
// Neutral cars and isolated lamp or decal colours keep their original class.
export function paintClasses(base: Texels, uvs: ArrayLike<number>, continuous = false): { /** 1 for a vertex on paint. */ active: Bytes; paint: number; split: number; joined: number } {
  const n = uvs.length / 2
  const active = new Uint8Array(n), hist = new Float64Array(256)
  const hue = continuous ? new Uint8Array(n).fill(255) : null
  const bins = new Uint32Array(36)
  for (let i = 0; i < n; i++) {
    const o = texel(base, uvs[i * 2], uvs[i * 2 + 1])
    active[i] = Math.round(0.2126 * base.data[o] + 0.7152 * base.data[o + 1] + 0.0722 * base.data[o + 2])
    hist[active[i]]++
    if (hue) {
      const r = base.data[o], g = base.data[o + 1], b = base.data[o + 2]
      const hi = Math.max(r, g, b), sat = hi - Math.min(r, g, b)
      if (hi < 55 || sat < Math.max(32, .34 * hi)) continue
      const h = hi === r ? (g - b) / sat : hi === g ? 2 + (b - r) / sat : 4 + (r - g) / sat
      const bin = hue[i] = (Math.round(h * 6) + 36) % 36
      bins[bin]++
    }
  }
  const split = otsu(hist)
  let paint = 0
  for (let i = 0; i < n; i++) { active[i] = +(active[i] >= split); paint += active[i] }
  let joined = 0
  if (hue) {
    const mode = bins.indexOf(Math.max(...bins))
    if (bins[(mode+35)%36] + bins[mode] + bins[(mode+1)%36] > n * .12) {
      for (let i = 0; i < n; i++) {
        if (active[i] || hue[i] === 255) continue
        const d = Math.abs(hue[i] - mode)
        if (Math.min(d, 36-d) <= 2) { active[i] = 1; joined++ }
      }
    }
  }
  return { active, paint: paint + joined, split, joined }
}

/** The legacy dark pass measured unposed positions in exact 25 mm cells. */
export function darkFrame(local: ArrayLike<number>, lengthMm: number) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < local.length; i += 3) for (let k = 0; k < 3; k++) {
    lo[k] = Math.min(lo[k], local[i + k]); hi[k] = Math.max(hi[k], local[i + k])
  }
  const scale = lengthMm / 25 / Math.max(...hi.map((x, k) => x - lo[k]))
  if (!Number.isFinite(scale)) throw new Error('empty body bounds')
  const cells = new Float32Array(local.length)
  for (let i = 0; i < local.length; i++) cells[i] = local[i] * scale
  return cells
}

/** Otsu split of byte luminances. */
export function otsu(hist: ArrayLike<number>) {
  let total = 0, sum = 0
  for (let b = 0; b < 256; b++) { total += hist[b]; sum += b * hist[b] }
  let wB = 0, sumB = 0, best = -1, split = 128
  for (let b = 0; b < 256; b++) {
    wB += hist[b]
    if (!wB) continue
    const wF = total - wB
    if (!wF) break
    sumB += b * hist[b]
    const between = wB * wF * (sumB / wB - (sum - sumB) / wF) ** 2
    if (between > best) { best = between; split = b + 1 }
  }
  return split
}

export const texel = (tex: { width: number; height: number }, u: number, v: number) => {
  const x = Math.min(tex.width - 1, Math.max(0, Math.floor((u - Math.floor(u)) * tex.width)))
  const y = Math.min(tex.height - 1, Math.max(0, Math.floor((v - Math.floor(v)) * tex.height)))
  return (y * tex.width + x) * 4
}

/** Least-squares affine map from `from` to `to` points (both xyz triples): returns a 3x4 row-major matrix and the residual. */
export function fitAffine(from: ArrayLike<number>, to: ArrayLike<number>) {
  const n = from.length / 3, ata = new Float64Array(16), atb = [new Float64Array(4), new Float64Array(4), new Float64Array(4)]
  for (let i = 0; i < n; i++) {
    const r = [from[i * 3], from[i * 3 + 1], from[i * 3 + 2], 1]
    for (let a = 0; a < 4; a++) { for (let b = 0; b < 4; b++) ata[a * 4 + b] += r[a] * r[b]; for (let k = 0; k < 3; k++) atb[k][a] += r[a] * to[i * 3 + k] }
  }
  const solve = (m: Float64Array, y: Float64Array) => {
    const A = Array.from({ length: 4 }, (_, r) => [...m.slice(r * 4, r * 4 + 4), y[r]])
    for (let c = 0; c < 4; c++) {
      let p = c
      for (let r = c + 1; r < 4; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
      ;[A[c], A[p]] = [A[p], A[c]]
      for (let r = 0; r < 4; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 5; k++) A[r][k] -= f * A[c][k] }
    }
    return A.map((row, r) => row[4] / row[r])
  }
  const M = [0, 1, 2].map((k) => solve(ata, atb[k]))
  let worst = 0
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) {
    const v = M[k][0] * from[i * 3] + M[k][1] * from[i * 3 + 1] + M[k][2] * from[i * 3 + 2] + M[k][3]
    worst = Math.max(worst, Math.abs(v - to[i * 3 + k]))
  }
  return { M, residual: worst }
}

const inv3 = (m: number[]) => {
  const [a, b, c, d, e, f, g, h, i] = m
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g, det = a * A + b * B + c * C
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det, B / det, (a * i - c * g) / det, -(a * f - c * d) / det, C / det, -(a * h - b * g) / det, (a * e - b * d) / det]
}

/** A posed body to flatten boxes of. `posed` and `normals` are changed in place. */
export interface EraseInput {
  posed: Float32Array
  normals: Float32Array
  indices: ArrayLike<number>
  /** 1 for a vertex on paint. */
  active: ArrayLike<number>
  boxes: readonly EraseBox[]
  midZ: number
  maxDepth?: number
  keep?: number
}
export interface EraseReport { box: number[]; depthAxis: string; vertices: number; deeperKept: number; ring: number; maxMoveCells: number }
export interface ErasedBody { /** 1 for a vertex that moved. */ moved: Bytes; faces: number[]; reports: EraseReport[] }
export interface ThickenReport { box: number[]; axis: string; factor: number; vertices: number; thicknessBefore: number; thicknessAfter: number }

/**
 * Flattens the body inside each erase box onto the surface around it and paints its texels like the paint around it.
 * A box is [x0, x1, y0, y1, z0, z1] in posed fine cells; `mirror` adds its reflection across the body's mid z. The
 * depth axis is the one the paint around the box faces along. Inside the box, every vertex within `maxDepth` cells of
 * a quadratic fit depth = f(u, v) to the paint vertices in a ring 1.5 cells around it is squashed onto the fit and takes
 * the fit's normal (deeper vertices, an inner panel, stay) (each keeps `keep` of its offset from the fit, so nothing welds or flips). Returns the moved vertex ids and the faces whose three corners moved.
 */
export function eraseBoxes({ posed, normals, indices, active, boxes, midZ, maxDepth = 2, keep = 0.08 }: EraseInput): ErasedBody {
  const all: number[][] = []
  for (const box of boxes) {
    all.push(box.slice(0, 6) as number[]) // the seventh, `mirror`, is left off
    if (box[6]) all.push([box[0], box[1], box[2], box[3], 2 * midZ - box[5], 2 * midZ - box[4]])
  }
  const n = posed.length / 3, moved = new Uint8Array(n), reports: EraseReport[] = []
  for (const [x0, x1, y0, y1, z0, z1] of all) {
    const lo = [x0, y0, z0], hi = [x1, y1, z1], margin = 1.5
    const within = (i: number, m: number) => [0, 1, 2].every((k) => posed[i * 3 + k] >= lo[k] - m && posed[i * 3 + k] <= hi[k] + m)
    // The depth axis is the one the paint around the box faces along; the surface is a height field over the other two.
    const mean = [0, 0, 0]
    for (let i = 0; i < n; i++) if (active[i] && within(i, margin) && !within(i, 0)) for (let k = 0; k < 3; k++) mean[k] += normals[i * 3 + k]
    const depth = mean.map(Math.abs).indexOf(Math.max(...mean.map(Math.abs))), [u, v] = [0, 1, 2].filter((k) => k !== depth)
    const inUV = (i: number, m: number) => [u, v].every((k) => posed[i * 3 + k] >= lo[k] - m && posed[i * 3 + k] <= hi[k] + m)
      && posed[i * 3 + depth] >= lo[depth] && posed[i * 3 + depth] <= hi[depth]
    const ring: number[] = [], candidates: number[] = []
    for (let i = 0; i < n; i++) {
      if (inUV(i, 0)) candidates.push(i)
      else if (active[i] && inUV(i, margin)) ring.push(i)
    }
    if (ring.length < 12 || !candidates.length) throw new Error(`erase box ${[x0, x1, y0, y1, z0, z1]} has ${candidates.length} vertices inside and ${ring.length} paint vertices around it`)
    // z = c0 + c1 u + c2 v + c3 u² + c4 uv + c5 v², centred on the box.
    const cu = (lo[u] + hi[u]) / 2, cv = (lo[v] + hi[v]) / 2
    const basis = (pu: number, pv: number) => { const a = pu - cu, b = pv - cv; return [1, a, b, a * a, a * b, b * b] }
    const ata = new Float64Array(36), aty = new Float64Array(6)
    for (const i of ring) {
      const r = basis(posed[i * 3 + u], posed[i * 3 + v]), y = posed[i * 3 + depth]
      for (let a = 0; a < 6; a++) { aty[a] += r[a] * y; for (let b = 0; b < 6; b++) ata[a * 6 + b] += r[a] * r[b] }
    }
    for (let a = 0; a < 6; a++) ata[a * 6 + a] += 1e-6
    const A = Array.from({ length: 6 }, (_, r) => [...ata.slice(r * 6, r * 6 + 6), aty[r]])
    for (let c = 0; c < 6; c++) {
      let p = c
      for (let r = c + 1; r < 6; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
      ;[A[c], A[p]] = [A[p], A[c]]
      for (let r = 0; r < 6; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 7; k++) A[r][k] -= f * A[c][k] }
    }
    const coef = A.map((row, r) => row[6] / row[r])
    // Which way the outside faces along the depth axis: the ring's mean normal.
    let sign = 0
    for (const i of ring) sign += normals[i * 3 + depth]
    sign = Math.sign(sign) || 1
    let lift = 0
    const fit = (i: number) => { const a = posed[i * 3 + u] - cu, b = posed[i * 3 + v] - cv; return coef[0] + coef[1] * a + coef[2] * b + coef[3] * a * a + coef[4] * a * b + coef[5] * b * b }
    // Only the skin near the fitted surface: anything deeper (an inner panel, the cabin) stays where it is.
    const inner = candidates.filter((i) => Math.abs(fit(i) - posed[i * 3 + depth]) <= maxDepth)
    for (const i of inner) {
      const a = posed[i * 3 + u] - cu, b = posed[i * 3 + v] - cv
      // Squash, not drop: a vertex keeps `keep` of its offset from the fit, so a pocket's wall top and foot stay apart
      // (dropped onto the fit they weld into a collapsed edge the hero topology check rejects) and no face flips.
      const z = fit(i), offset = posed[i * 3 + depth] - z
      lift = Math.max(lift, Math.abs(offset) * (1 - keep))
      posed[i * 3 + depth] = z + keep * offset
      // The fit's normal: (-dz/du, -dz/dv, 1) on (u, v, depth), facing outward.
      const g = [0, 0, 0]
      g[u] = -(coef[1] + 2 * coef[3] * a + coef[4] * b); g[v] = -(coef[2] + coef[4] * a + 2 * coef[5] * b); g[depth] = 1
      const l = Math.hypot(...g)
      for (let k = 0; k < 3; k++) normals[i * 3 + k] = sign * g[k] / l
      moved[i] = 1
    }
    reports.push({ box: [x0, x1, y0, y1, z0, z1].map((x) => +x.toFixed(2)), depthAxis: 'xyz'[depth], vertices: inner.length, deeperKept: candidates.length - inner.length, ring: ring.length, maxMoveCells: +lift.toFixed(3) })
  }
  const faces: number[] = []
  for (let t = 0; t < indices.length; t += 3) if (moved[indices[t]] && moved[indices[t + 1]] && moved[indices[t + 2]]) faces.push(t / 3)
  return { moved, faces, reports }
}

/**
 * Thickens thin generated parts (a blade mirror the generator left a few cm thick) about their own mid-plane. Each
 * spec is `{ box: [x0, x1, y0, y1, z0, z1], mirror, axis, factor, fade }` in posed fine cells: inside the box, every
 * vertex's offset along `axis` ('x' | 'y' | 'z') from the least-squares plane through the box's vertices (the part's
 * mid-plane, both of its faces counted) is scaled by `factor`, eased to 1 over `fade` (`{ axis, full, none }`: full
 * scale at `full`, none at `none`, so the part's mount on the body stays welded). Normals take the scale's inverse
 * transpose. `mirror` adds the box's reflection across the body's mid z (the fade's z with it). Returns the moved
 * vertex ids and per-box reports.
 */
export function thickenBoxes({ posed, normals, specs, midZ }: { posed: Float32Array; normals: Float32Array; specs: readonly ThickenSpec[]; midZ: number }): { moved: Bytes; reports: ThickenReport[] } {
  const AXES = { x: 0, y: 1, z: 2 }
  const all: ThickenSpec[] = []
  for (const spec of specs) {
    all.push(spec)
    if (spec.mirror) {
      const [x0, x1, y0, y1, z0, z1] = spec.box
      const fade = spec.fade && spec.fade.axis === 'z' ? { ...spec.fade, full: 2 * midZ - spec.fade.full, none: 2 * midZ - spec.fade.none } : spec.fade
      all.push({ ...spec, box: [x0, x1, y0, y1, 2 * midZ - z1, 2 * midZ - z0], fade, mirror: false })
    }
  }
  const n = posed.length / 3, moved = new Uint8Array(n), reports: ThickenReport[] = []
  for (const { box, axis = 'y', factor, fade } of all) {
    if (!(factor > 0)) throw new Error(`thicken factor ${factor} must be positive`)
    const [x0, x1, y0, y1, z0, z1] = box, lo = [x0, y0, z0], hi = [x1, y1, z1]
    const a = AXES[axis], [u, v] = [0, 1, 2].filter((k) => k !== a)
    const inside: number[] = []
    for (let i = 0; i < n; i++) if ([0, 1, 2].every((k) => posed[i * 3 + k] >= lo[k] && posed[i * 3 + k] <= hi[k])) inside.push(i)
    if (inside.length < 12) throw new Error(`thicken box ${box} has ${inside.length} vertices`)
    // Mid-plane p[a] = c0 + c1 p[u] + c2 p[v], least squares over the box's vertices.
    const m = new Float64Array(9), r = new Float64Array(3)
    for (const i of inside) {
      const row = [1, posed[i * 3 + u], posed[i * 3 + v]], y = posed[i * 3 + a]
      for (let p = 0; p < 3; p++) { r[p] += row[p] * y; for (let q = 0; q < 3; q++) m[p * 3 + q] += row[p] * row[q] }
    }
    const c = inv3(Array.from(m)), coef = [0, 1, 2].map((p) => c[p * 3] * r[0] + c[p * 3 + 1] * r[1] + c[p * 3 + 2] * r[2])
    let before = [Infinity, -Infinity], after = [Infinity, -Infinity], count = 0
    for (const i of inside) {
      const w = fade ? Math.max(0, Math.min(1, (posed[i * 3 + AXES[fade.axis]] - fade.none) / (fade.full - fade.none))) : 1
      const s = 1 + (factor - 1) * w * w * (3 - 2 * w)
      if (s === 1) continue
      const mid = coef[0] + coef[1] * posed[i * 3 + u] + coef[2] * posed[i * 3 + v], offset = posed[i * 3 + a] - mid
      before = [Math.min(before[0], offset), Math.max(before[1], offset)]
      posed[i * 3 + a] = mid + offset * s
      after = [Math.min(after[0], offset * s), Math.max(after[1], offset * s)]
      normals[i * 3 + a] /= s
      const l = Math.hypot(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]) || 1
      for (let k = 0; k < 3; k++) normals[i * 3 + k] /= l
      moved[i] = 1
      count++
    }
    reports.push({ box: box.map((x) => +x.toFixed(2)), axis, factor, vertices: count, thicknessBefore: +(before[1] - before[0]).toFixed(2), thicknessAfter: +(after[1] - after[0]).toFixed(2) })
  }
  return { moved, reports }
}

/**
 * What sticks out of each side of a posed body above its belt (door mirrors), and how thick it is against how far it
 * reaches. The body's side is the outermost z of its vertices between 15% and 45% of its height (below the mirrors,
 * above the wheel arches' lips); a vertex above 45% of the height and more than `margin` cells outside that side is a
 * protrusion. Per side: `reach` (cells out from the side), `thickness` (the median, over 1-cell columns in x and z,
 * of the protrusion's height in y), `ratio` = thickness / reach, and `vertices`. A real mirror housing stands about
 * half as tall as it reaches; the pious's generated blades stood 0.2 of it and read as snapped off at traffic
 * distance (#584): `MIN_PROTRUSION_RATIO` fails one under it (source-fair throws). Measured: pious blades 0.19, its
 * housings 0.67, rove 1.13, polygon 0.76, furia 0.68-0.91, adler 1.47; the patrol and steiner mirrors stay inside the
 * lower body's width, so they read null. Null for a side with nothing sticking out.
 *
 * Only a real protrusion is judged: one that reaches `MIN_PROTRUSION_REACH` cells (50 mm on a 4.5 m car) or more. Under it
 * the body above the belt is a shoulder, a door bulge or a roof-rail lip standing a hair over the lower body's side, which
 * is a thin sheet of height by construction (the patrol's door shoulder: reach 1.05, thickness 0.19, ratio 0.18, #1002),
 * and no mirror is that small. Real housings measure 3.0 cells and up (pious blades 3.0, still caught). The report keeps
 * the protrusion's `box` (x and y range, cells) so a failure says where it is.
 */
export const MIN_PROTRUSION_RATIO = 0.35
export const MIN_PROTRUSION_REACH = 2

/** The sides of a `sideProtrusions` report that are blades: a real protrusion (reach of `MIN_PROTRUSION_REACH` cells or more) thinner than `MIN_PROTRUSION_RATIO`. */
export const thinProtrusions = <P extends { reach: number; ratio: number }>(protrusions: Record<string, P | null>) =>
  // The filter drops the sides that are null.
  Object.entries(protrusions).filter(([, p]) => p && p.reach >= MIN_PROTRUSION_REACH && p.ratio < MIN_PROTRUSION_RATIO) as [side: string, blade: P][]

/** What sticks out of one side, in cells. `box` is x from and to, then y from and to. */
export interface Protrusion { reach: number; thickness: number; ratio: number; vertices: number; box: number[] }
/** Null where nothing sticks out. A type and not an interface, so that it passes for a record. */
export type SideProtrusions = { near: Protrusion | null; far: Protrusion | null }

export function sideProtrusions(posed: ArrayLike<number>, size: readonly [number, number, number], { margin = 1 }: { margin?: number } = {}): SideProtrusions {
  const n = posed.length / 3, H = size[1]
  let lo = Infinity, hi = -Infinity
  for (let i = 0; i < n; i++) {
    const y = posed[i * 3 + 1], z = posed[i * 3 + 2]
    if (y < 0.15 * H || y > 0.45 * H) continue
    lo = Math.min(lo, z); hi = Math.max(hi, z)
  }
  const sides: SideProtrusions = { near: null, far: null }
  if (!Number.isFinite(lo)) return sides
  for (const [name, out] of [['near', (z: number) => lo - margin - z], ['far', (z: number) => z - hi - margin]] as const) {
    const cols = new Map<string, number[]>()
    let reach = 0, vertices = 0
    const box = [Infinity, -Infinity, Infinity, -Infinity]
    for (let i = 0; i < n; i++) {
      const y = posed[i * 3 + 1], d = out(posed[i * 3 + 2])
      if (y <= 0.45 * H || d <= 0) continue
      vertices++
      const x = posed[i * 3]; box[0] = Math.min(box[0], x); box[1] = Math.max(box[1], x); box[2] = Math.min(box[2], y); box[3] = Math.max(box[3], y)
      reach = Math.max(reach, d + margin)
      const k = `${Math.floor(posed[i * 3])},${Math.floor(posed[i * 3 + 2])}`
      const c = cols.get(k) ?? [Infinity, -Infinity]
      c[0] = Math.min(c[0], y); c[1] = Math.max(c[1], y)
      cols.set(k, c)
    }
    if (!vertices) continue
    const heights = [...cols.values()].map(([a, b]) => b - a).sort((a, b) => a - b)
    const thickness = heights[heights.length >> 1]
    sides[name] = { reach: +reach.toFixed(2), thickness: +thickness.toFixed(2), ratio: +(thickness / reach).toFixed(3), vertices, box: box.map((v) => +v.toFixed(1)) }
  }
  return sides
}

/**
 * Paints the UV footprint of `faces` in an RGBA texture with the median colour of the texels under `ring` vertices
 * (the paint around the erased detail). Returns the number of texels written.
 */
export function inpaintFaces(tex: Picture, uvs: ArrayLike<number>, indices: ArrayLike<number>, faces: readonly number[], ring: readonly number[]) {
  const samples: number[][] = [[], [], [], []]
  for (const i of ring) { const o = texel(tex, uvs[i * 2], uvs[i * 2 + 1]); for (let k = 0; k < 4; k++) samples[k].push(tex.data[o + k]) }
  const median = samples.map((s) => s.sort((a, b) => a - b)[s.length >> 1] ?? 0)
  let written = 0
  const W = tex.width, H = tex.height
  for (const f of faces) {
    const p = [0, 1, 2].map((k) => { const i = indices[f * 3 + k]; return [uvs[i * 2] * W, uvs[i * 2 + 1] * H] })
    const x0 = Math.max(0, Math.floor(Math.min(p[0][0], p[1][0], p[2][0])) - 1), x1 = Math.min(W - 1, Math.ceil(Math.max(p[0][0], p[1][0], p[2][0])) + 1)
    const y0 = Math.max(0, Math.floor(Math.min(p[0][1], p[1][1], p[2][1])) - 1), y1 = Math.min(H - 1, Math.ceil(Math.max(p[0][1], p[1][1], p[2][1])) + 1)
    const area = (p[1][0] - p[0][0]) * (p[2][1] - p[0][1]) - (p[1][1] - p[0][1]) * (p[2][0] - p[0][0])
    if (Math.abs(area) < 1e-12) continue
    // One texel of dilation so a bilinear fetch at the triangle's edge never reads the old detail.
    const grow = 1.5 / Math.sqrt(Math.abs(area))
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const px = x + 0.5, py = y + 0.5
      const w0 = ((p[1][0] - px) * (p[2][1] - py) - (p[1][1] - py) * (p[2][0] - px)) / area
      const w1 = ((p[2][0] - px) * (p[0][1] - py) - (p[2][1] - py) * (p[0][0] - px)) / area
      if (w0 < -grow || w1 < -grow || 1 - w0 - w1 < -grow) continue
      tex.data.set(median, (y * W + x) * 4)
      written++
    }
  }
  return written
}

/** `uniq` is the first vertex of each welded one, `remap` the welded vertex of each, `indices` in welded vertices. */
export interface UvWeld { welded: boolean; uniq: number[]; remap: Uint32Array<ArrayBuffer>; indices: Indices }

/**
 * Weld pure UV-seam vertex splits (identical float32 position and quantized starting normal)
 * so graph diffusion cannot split smooth curved panels into normal cliffs along UV seams,
 * while keeping intentional hard edges (coincident positions with distinct starting normals)
 * separate. Normalizes -0.0 to +0.0 so signed-zero coordinates still weld.
 */
export function weldUvSplits(local: Float32Array, normalsLocal: ArrayLike<number>, indices: Indices): UvWeld {
  const n = local.length / 3
  const pBits = new Uint32Array(local.buffer, local.byteOffset, n * 3)
  const normBit = (b: number) => (b === 0x80000000 ? 0 : b)
  const map = new Map<string, number>()
  const remap = new Uint32Array(n)
  const uniq: number[] = []
  for (let i = 0; i < n; i++) {
    const j = i * 3
    const k = `${normBit(pBits[j])},${normBit(pBits[j + 1])},${normBit(pBits[j + 2])}|${Math.round(normalsLocal[j] * 1000) || 0},${Math.round(normalsLocal[j + 1] * 1000) || 0},${Math.round(normalsLocal[j + 2] * 1000) || 0}`
    let u = map.get(k)
    if (u === undefined) {
      u = uniq.length
      map.set(k, u)
      uniq.push(i)
    }
    remap[i] = u
  }
  const m = uniq.length
  if (m === n) return { welded: false, uniq, remap, indices }
  const wIdx = new Uint32Array(indices.length)
  for (let k = 0; k < indices.length; k++) wIdx[k] = remap[indices[k]]
  return { welded: true, uniq, remap, indices: wIdx }
}

/** The posed frame a generated car with no registry entry is faired in (the CLI's defaults; the Car Factory's fair step, #1028). */
export const sourcePose = ({ long, pad = 2, fitTall = 0, fitWide = 0, flipFront = false, symmetrize = true, bilateralIters = 5 }: Pick<HeroPose, 'long'> & Partial<Omit<HeroPose, 'creaseCos'>>): HeroPose =>
  ({ long, pad, fitTall, fitWide, flipFront, symmetrize, bilateralIters, creaseCos: 0.72 })

export interface FairOptions {
  glbBytes: Uint8Array<ArrayBuffer>
  pose: HeroPose
  erase?: readonly EraseBox[]
  thicken?: readonly ThickenSpec[]
  /** Null for none; left out, the defaults of the mode. */
  fair?: FairFilter | null
  /** The real car's length. With it both paint classes are faired together and the file is marked (`FairMark`). */
  lengthMm?: number | null
  /** Images by their number in the file that somebody has read already, or is reading: as a PNG, decoded, or both. */
  textures?: DecodedTexture[] | Promise<DecodedTexture[]> | null
  /** Move positions too, by half a millimetre at most. */
  shape?: boolean
  continuous?: boolean
  unified?: boolean
  /** Refuse a source with a broad defect before fairing it. */
  preflight?: boolean
  log?: (line: string) => void
}
export interface DecodedTexture { index: number; png?: Uint8Array | null; decoded?: Picture }

/** What `fairSourceGlb` did. The parts left out were not asked for. */
export interface FairReport {
  vertices: number
  paintVertices: number
  joinedPigment: number
  lumaSplit: number
  poseResidual: number
  erase?: EraseReport[]
  inpaint?: { faces: number; baseTexels: number; mrTexels?: number }
  thicken?: ThickenReport[]
  protrusions?: SideProtrusions
  panels?: PanelScan
  afterPanels?: PanelScan
  fair?: FairFilter & { unified: boolean; seconds: number }
  movement?: { moved: number; maxMm: number; rmsMm: number }
  droppedSlivers?: number
  pinchedEdges?: number
}

/** Fairs and erases one GLB's body (its largest primitive). Returns the new GLB bytes and a report. */
export async function fairSourceGlb({ glbBytes, pose, erase = [], thicken = [], fair = undefined, lengthMm = null, textures = null, shape = false, continuous = false, unified = false, preflight = false, log = () => {} }: FairOptions): Promise<{ bytes: Buffer<ArrayBuffer>; report: FairReport }> {
  const fairSpec = fair === undefined ? (unified ? SOURCE_FAIR_UNIFIED : SOURCE_FAIR_DEFAULTS) : fair
  // Taken to hold its pictures, as the generators write it: one whose picture is a link fails where the picture is read.
  const { json, bin } = parseGlb<SourceGltf>(glbBytes)
  const { readGlb } = await import('./glb-read.ts')
  const { describeCoreFailure, wasmBakePose } = await import('../page/fine-core.ts')
  const { readPng, writePng } = await import('./detail.ts')
  for (const node of json.nodes ?? []) if (node.matrix || node.translation || node.rotation || node.scale) throw new Error('source fairing expects identity node transforms')
  if (json.asset?.extras?.voxelwrightFair !== undefined) throw new Error('already faired, use the raw mesh')
  const combined = lengthMm !== null
  if (unified && !combined) throw new Error('unified fairing requires combined mode')
  if (unified && continuous) throw new Error('unified fairing cannot be combined with continuous mode')
  if (combined && (!(lengthMm >= 1000 && lengthMm <= 20000) || pose.long !== Math.round(lengthMm / 25) || !fairSpec || erase.length || thicken.length)) throw new Error('invalid combined fairing options')
  if (shape && !combined) throw new Error('position fairing requires both classes')
  const { body, local, normalsLocal, uvs, indices, n, single } = bodyData(json, bin, shape || erase.length || thicken.length)
  const glb = single ? { verts: local, indices } : readGlb(glbBytes)
  const t0 = performance.now()
  const parallel = combined && single && n > 50000
  // The core copies the indices into its own list of 32-bit numbers, so narrower ones do as well.
  const baked = wasmBakePose(glb.verts, glb.indices as Uint32Array, { ...pose, largestComponentOnly: !parallel })
  if (!baked) throw new Error(describeCoreFailure('wasmBakePose'))
  let first = 0
  if (!single) {
    search: for (; first + local.length <= glb.verts.length; first += 3) {
      if (glb.verts[first] !== local[0]) continue
      for (let k = 1; k < local.length; k++) if (glb.verts[first + k] !== local[k]) continue search
      break
    }
    if (first + local.length > glb.verts.length) throw new Error('body is missing from scene')
  }
  const posedAll = baked.posedVerts.subarray(first, first + local.length)
  const { M, residual } = fitAffine(local, posedAll)
  log(`pose: stage one ${((performance.now() - t0) / 1000).toFixed(1)} s, affine residual ${residual.toExponential(2)} cells`)
  if (!Number.isFinite(residual) || residual > 1e-3) throw new Error(`the posed frame is not an affine map of the GLB (residual ${residual} cells)`)
  const L = [M[0][0], M[0][1], M[0][2], M[1][0], M[1][1], M[1][2], M[2][0], M[2][1], M[2][2]], Li = inv3(L)
  const posed = new Float32Array(n * 3), normals = new Float32Array(n * 3)
  // Posed normal = inverse transpose of L applied to the local normal.
  // Round-trip dark normals through the same float frame as the old CLI.
  const toLocal = (src: Float32Array, j: number, dest: Float32Array) => {
    const a = src[j], b = src[j + 1], c = src[j + 2]
    const x = L[0] * a + L[3] * b + L[6] * c, y = L[1] * a + L[4] * b + L[7] * c, z = L[2] * a + L[5] * b + L[8] * c
    const l = Math.hypot(x, y, z) || 1
    dest[j] = x / l; dest[j + 1] = y / l; dest[j + 2] = z / l
  }
  for (let i = 0; i < n; i++) {
    const j = i * 3, x = local[j], y = local[j + 1], z = local[j + 2]
    const a = normalsLocal[j], b = normalsLocal[j + 1], c = normalsLocal[j + 2]
    for (let k = 0; k < 3; k++) posed[i * 3 + k] = M[k][0] * x + M[k][1] * y + M[k][2] * z + M[k][3]
    const m = [Li[0] * a + Li[3] * b + Li[6] * c, Li[1] * a + Li[4] * b + Li[7] * c, Li[2] * a + Li[5] * b + Li[8] * c], l = Math.hypot(...m) || 1
    for (let k = 0; k < 3; k++) normals[i * 3 + k] = m[k] / l
  }
  const panels = combined ? scanPanels(posed, baked.size) : null
  if (preflight && panels) {
    log(`source check: ${Math.round(performance.now() - t0)} ms`)
    rejectPanels(panels)
  }
  const topology: PosedMeshResult['metrics'] | Promise<PosedMeshResult['metrics']> = parallel ? (await import('./fair-topology.ts')).checkTopology(glb, pose) : baked.metrics
  // Paint: vertices whose base colour is above the Otsu split of the body's texels.
  const material = json.materials?.[body.material ?? 0]
  if (!material?.pbrMetallicRoughness?.baseColorTexture) throw new Error('source fairing needs a base-colour texture')
  const imageOf = (info: GltfTextureRef | undefined) => (info ? json.textures[info.index].source : null)
  const baseImage = imageOf(material.pbrMetallicRoughness?.baseColorTexture), mrImage = imageOf(material.pbrMetallicRoughness?.metallicRoughnessTexture)
  const imageBytes = (i: number) => { const v = json.bufferViews[json.images[i].bufferView]; return bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength) }
  const replace = new Map<number, ArrayBufferView>()
  let base: Picture | undefined
  if (textures) {
    for (const { index, png, decoded } of await textures) {
      if (png) {
        json.images[index].mimeType = 'image/png'
        replace.set(json.images[index].bufferView, png)
      }
      if (index === baseImage) base = decoded
    }
  }
  if (baseImage === null || json.images[baseImage].mimeType !== 'image/png') throw new Error('source fairing needs a PNG base colour image')
  base ??= readPng(imageBytes(baseImage))
  const { active, paint, split, joined } = paintClasses(base, uvs, continuous)
  log(`paint: ${paint} of ${n} vertices (luminance split ${split})`)
  const report: FairReport = { vertices: n, paintVertices: paint, joinedPigment: joined, lumaSplit: split, poseResidual: residual }
  // Erase boxes before fairing, so the fit's normals are faired into the paint around them.
  let erased: ErasedBody | null = null
  if (erase.length) {
    erased = eraseBoxes({ posed, normals, indices, active, boxes: erase, midZ: baked.size[2] / 2 })
    report.erase = erased.reports
    const ring: number[] = []
    for (let i = 0; i < n; i++) if (active[i] && !erased.moved[i]) {
      for (const r of erased.reports) {
        const [x0, x1, y0, y1, z0, z1] = r.box, m = 1.5, p = posed.subarray(i * 3, i * 3 + 3)
        if (p[0] >= x0 - m && p[0] <= x1 + m && p[1] >= y0 - m && p[1] <= y1 + m && p[2] >= z0 - m && p[2] <= z1 + m) { ring.push(i); break }
      }
    }
    report.inpaint = { faces: erased.faces.length, baseTexels: inpaintFaces(base, uvs, indices, erased.faces, ring) }
    replace.set(json.images[baseImage].bufferView, writePng(base.width, base.height, base.data))
    if (mrImage !== null && json.images[mrImage].mimeType === 'image/png') {
      const mr = readPng(imageBytes(mrImage))
      report.inpaint.mrTexels = inpaintFaces(mr, uvs, indices, erased.faces, ring)
      replace.set(json.images[mrImage].bufferView, writePng(mr.width, mr.height, mr.data))
    }
    for (let i = 0; i < n; i++) if (erased.moved[i]) active[i] = 1
    log(`erase: ${JSON.stringify(report.erase)}, inpaint ${JSON.stringify(report.inpaint)}`)
  }
  // Thicken after erasing and before fairing; thin parts are dark trim, which fairing leaves alone.
  let thickened: ReturnType<typeof thickenBoxes> | null = null
  if (thicken.length) {
    thickened = thickenBoxes({ posed, normals, specs: thicken, midZ: baked.size[2] / 2 })
    report.thicken = thickened.reports
    log(`thicken: ${JSON.stringify(report.thicken)}`)
  }
  // A blade where a housing should be: what sticks out of each side above the belt must stand thick enough.
  report.protrusions = sideProtrusions(posed, baked.size)
  const blades = thinProtrusions(report.protrusions)
  if (blades.length) throw new Error(`side protrusion too thin for a mirror housing (${blades.map(([side, p]) => `${side}: ${p.thickness} cells thick over ${p.reach} out, ratio ${p.ratio}, x ${p.box[0]}..${p.box[1]} y ${p.box[2]}..${p.box[3]}`).join('; ')}; under ${MIN_PROTRUSION_RATIO}): thicken it (sourceFix.thicken)`)
  if (combined) {
    report.panels = panels! // scanned above when `combined`
    const { near, far } = report.protrusions
    if (Math.abs((near?.reach ?? 0) - (far?.reach ?? 0)) >= MIN_PROTRUSION_REACH) report.panels.warnings.push('asymmetric mirror reach')
    log(`source panels: ${JSON.stringify(report.panels)}`)
  }
  let moved: Bytes | null = null
  let faired = normals
  if (fairSpec) {
    const t1 = performance.now()
    const classes = unified ? new Uint8Array(n).fill(1) : active.slice()
    // Match both original cluster grids, including their origins and physical
    // scales. Nothing in either filter crosses a class boundary. In unified mode
    // every vertex shares one posed class so no Otsu boundary cuts across shadowed paint.
    const dark = combined && !shape && !unified ? darkFrame(local, lengthMm) : null
    if (!unified) {
      for (let i = 0; i < n; i++) if (!active[i]) {
        if (!combined) classes[i] = 2 // inactive
        if (dark) {
          toLocal(normals, 3 * i, normals)
          for (let j = 3 * i; j < 3 * i + 3; j++) posed[j] = dark[j]
        }
      }
    }
    let result: FilteredSource
    if (unified) {
      const weld = weldUvSplits(local, normalsLocal, indices)
      if (weld.welded) {
        const m = weld.uniq.length
        const wPos = new Float32Array(m * 3), wNrm = new Float32Array(m * 3)
        for (let u = 0; u < m; u++) {
          const i = weld.uniq[u] * 3
          wPos[u * 3] = posed[i]; wPos[u * 3 + 1] = posed[i + 1]; wPos[u * 3 + 2] = posed[i + 2]
          wNrm[u * 3] = normals[i]; wNrm[u * 3 + 1] = normals[i + 1]; wNrm[u * 3 + 2] = normals[i + 2]
        }
        const wCls = new Uint8Array(m).fill(1)
        const wRes = await filterSource({ positions: wPos, normals: wNrm, indices: weld.indices, classes: wCls, fair: fairSpec, midZ: shape ? baked.size[2] / 2 : 0 })
        const outN = new Float32Array(n * 3)
        const outP = wRes.positions ? new Float32Array(n * 3) : null
        for (let i = 0; i < n; i++) {
          const u = weld.remap[i] * 3, j = i * 3
          outN[j] = wRes.normals[u]; outN[j + 1] = wRes.normals[u + 1]; outN[j + 2] = wRes.normals[u + 2]
          if (outP) { outP[j] = wRes.positions[u]; outP[j + 1] = wRes.positions[u + 1]; outP[j + 2] = wRes.positions[u + 2] }
        }
        result = { normals: outN, positions: outP, log: `${wRes.log} (welded ${n - m} UV splits)` }
      } else {
        result = await filterSource({ positions: posed, normals, indices, classes, fair: fairSpec, midZ: shape ? baked.size[2] / 2 : 0 })
      }
    } else {
      result = await filterSource({ positions: posed, normals, indices, classes, fair: fairSpec, midZ: shape ? baked.size[2] / 2 : 0 })
    }
    log(result.log)
    faired = result.normals
    if (shape) { // so there was a `midZ`, and the filter gave positions
      moved = new Uint8Array(n)
      for (let k = 0; k < posed.length; k++) if (posed[k] !== result.positions![k]) moved[Math.floor(k / 3)] = 1
      posed.set(result.positions!)
      report.afterPanels = scanPanels(posed, baked.size)
    }
    report.fair = { ...fairSpec, unified, seconds: +((performance.now() - t1) / 1000).toFixed(1) }
    log(`fair: ${report.fair.seconds} s`)
  }
  if (erased || thickened) {
    const { inspectHeroTopology } = await import('./hero-mesh.ts')
    const before = inspectHeroTopology(posedAll, indices), after = inspectHeroTopology(posed, indices)
    const topology = (t: HeroTopology) => JSON.stringify(t.components.map((c) => [c.triangles, c.invalidEdges]))
    if (topology(before) !== topology(after)) throw new Error(`erasing or thickening changed the body's topology: ${topology(before)} -> ${topology(after)}`)
  }
  // Back to the GLB's own frame.
  const outPos = Float32Array.from(local), outNrm = new Float32Array(n * 3)
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < n; i++) {
    if (combined && !shape && !unified && !active[i]) {
      for (let k = 3 * i; k < 3 * i + 3; k++) outNrm[k] = faired[k]
      continue
    }
    if (moved?.[i] || erased?.moved[i] || thickened?.moved[i]) {
      const d = [0, 1, 2].map((k) => posed[i * 3 + k] - M[k][3])
      for (let k = 0; k < 3; k++) outPos[i * 3 + k] = Li[k * 3] * d[0] + Li[k * 3 + 1] * d[1] + Li[k * 3 + 2] * d[2]
    }
    toLocal(faired, i * 3, outNrm)
    if (shape || erased || thickened) for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], outPos[i * 3 + k]); max[k] = Math.max(max[k], outPos[i * 3 + k])
    }
  }
  const posAcc = json.accessors[body.attributes.POSITION], nrmAcc = json.accessors[body.attributes.NORMAL]
  if ((posAcc.byteOffset ?? 0) || (nrmAcc.byteOffset ?? 0)) throw new Error('source fairing expects whole-view POSITION and NORMAL accessors')
  replace.set(nrmAcc.bufferView, new Uint8Array(outNrm.buffer))
  if (shape) report.movement = checkMovement(local, outPos, indices, Math.hypot(...L.slice(0, 3)) * lengthMm! / pose.long)
  if (shape || erased || thickened) { replace.set(posAcc.bufferView, new Uint8Array(outPos.buffer)); posAcc.min = min; posAcc.max = max }
  const { droppedSlivers, badEdges } = await topology
  if (droppedSlivers || badEdges) {
    log(`topology: ${droppedSlivers} sliver faces dropped, ${badEdges} pinched edges tolerated`)
    Object.assign(report, { droppedSlivers, pinchedEdges: badEdges })
  }
  const mark = combined ? { version: FAIR_VERSION, lengthMm, fair: fairSpec!, shape, ...(continuous ? { continuous: true } : {}), ...(unified ? { unified: true } : {}), vertices: n, darkVertices: unified ? 0 : n - paint, lumaSplit: split } : null
  return { bytes: writeGlb(json, bin, replace, mark), report }
}

// Avoid leaving a partial, potentially very large file on disk after a
// quota failure. Always finish the write before replacing the old result.
export function publishFair(out: string, bytes: Uint8Array) {
  const tmp = `${out}.${process.pid}.part`
  try {
    writeFileSync(tmp, bytes)
    renameSync(tmp, out)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}

// ── CLI ──

async function main(argv: string[]) {
  const flag = <F extends number | null = null>(name: string, fallback: F = null as F): string | F => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback }
  const id = flag('id')
  let input: string | null = argv[0] && !argv[0].startsWith('--') ? argv[0] : null, out = flag('out'), pose: HeroPose, erase: EraseBox[] = [], thicken: ThickenSpec[] = [], fair: FairFilter | null = SOURCE_FAIR_DEFAULTS
  if (id) {
    const { heroVehicle } = await import('./hero-vehicles.ts')
    const hero = heroVehicle(id)
    if (!hero?.sourceFix) throw new Error(`hero "${id}" declares no sourceFix`)
    input ??= hero.sourceFix.from
    out ??= hero.glb
    pose = hero.pose
    erase = hero.sourceFix.erase ?? []
    thicken = hero.sourceFix.thicken ?? []
    fair = hero.sourceFix.fair === false ? null : { graph: { ...SOURCE_FAIR_DEFAULTS.graph, ...hero.sourceFix.fair?.graph }, ball: { ...SOURCE_FAIR_DEFAULTS.ball, ...hero.sourceFix.fair?.ball } }
  } else {
    pose = sourcePose({ long: Number(flag('long', 184)), pad: Number(flag('pad', 2)), fitTall: Number(flag('fit-tall', 0)), fitWide: Number(flag('fit-wide', 0)), flipFront: argv.includes('--flip-front'), symmetrize: !argv.includes('--no-symmetrize'), bilateralIters: Number(flag('bilateral-iters', 5)) })
  }
  argv.forEach((a, i) => { if (a === '--erase') erase.push(argv[i + 1].split(',').map((s, k) => (k === 6 ? s === 'mirror' : Number(s))) as EraseBox) }) // taken to have its six numbers
  if (argv.includes('--no-fair')) fair = null
  if (!input || !out) throw new Error('usage: source-fair.ts (--id <hero> | <in.glb> --out <out.glb>) [--erase x0,x1,y0,y1,z0,z1[,mirror]] [--no-fair]')
  const glbBytes = readFileSync(input)
  const { bytes, report } = await fairSourceGlb({ glbBytes, pose, erase, thicken, fair, log: (s) => console.error(`source-fair: ${s}`) })
  publishFair(out, bytes)
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')
  const summary = { input: resolve(input), inputSha256: sha(glbBytes), output: resolve(out), sha256: sha(bytes), byteLength: bytes.length, ...report }
  writeFileSync(join(dirname(resolve(out)), `${basename(out, '.glb')}-fair-report.json`), `${JSON.stringify(summary, null, 2)}\n`)
  console.log(JSON.stringify(summary, null, 2))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => { console.error(err.stack ?? err); process.exit(1) })
}
