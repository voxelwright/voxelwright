// The uncut route's `fairdark` node (#976): fair the body's dark paint, which source fairing leaves alone.
//
// `source-fair.mjs` fairs normals only above the Otsu split of the body's base-colour luminance ("the studio sources are
// pale"). On a dark car that split falls between the dark body and its pale livery, so the body itself keeps the
// generator's crumple. The patrol's black paint measured 36.9 / 40.9 mm of reflection-line stray (zebra.py, side /
// front34) on the source, against 3.4 to 13.7 mm on the three pale cars, and a clear coat draws that crumple as zig-zag
// "lightning" on every dark panel. This node runs source fairing's own two filters (`diffuseNormals`, `ballFilterNormals`
// with `SOURCE_FAIR_DEFAULTS`, one owner) on the class under the split, so both classes end up faired. Each class is
// faired only among itself (an inactive vertex is never read), so the line where black meets white and the facets of
// trim, which the filters' angle weights stop at, stay. On a pale car the class under the split is trim, glass and
// arch liners; their crumple goes and their creases stay for the same reason.
//
//   node fairdark.mjs <faired.glb> <out.glb> <report.json>      (CAR_MM set: the ball filter works in 25 mm fine cells,
//                                                                 as source fairing's posed frame)
// Only the body primitive's NORMAL accessor changes; positions, UVs, indices and textures are copied byte for byte.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { SOURCE_FAIR_DEFAULTS, ballFilterNormals, diffuseNormals, otsu, parseGlb, readAccessor, texel, vertexRings, writeGlb } from '../source-fair.mjs'
import { readPng } from '../detail.mjs'

const FINE_MM = 25

const [inp, outp, repp] = process.argv.slice(2)
if (!inp || !outp || !repp) throw new Error('usage: fairdark.mjs <faired.glb> <out.glb> <report.json>')
const carMm = Number(process.env.CAR_MM)
if (!(carMm > 0)) throw new Error('fairdark: CAR_MM is not set')
const t0 = performance.now()
const { json, bin } = parseGlb(readFileSync(inp))
// The cells below are measured in the primitive's own frame, as source fairing's (which wrote this file) are.
for (const node of json.nodes ?? []) if (node.matrix || node.rotation || node.scale) throw new Error('fairdark: expects no node rotation or scale')
const prims = json.meshes.flatMap((mesh) => mesh.primitives)
const body = prims.reduce((best, p) => (json.accessors[p.attributes.POSITION].count > json.accessors[best.attributes.POSITION].count ? p : best))
const pos = readAccessor(json, bin, body.attributes.POSITION), nrm = readAccessor(json, bin, body.attributes.NORMAL)
const uvs = readAccessor(json, bin, body.attributes.TEXCOORD_0), idx = readAccessor(json, bin, body.indices)
const n = pos.length / 3
const info = json.materials[body.material ?? 0]?.pbrMetallicRoughness?.baseColorTexture
if (!info) throw new Error('fairdark: the body has no base-colour texture')
const image = json.images[json.textures[info.index].source], view = json.bufferViews[image.bufferView]
if (image.mimeType !== 'image/png') throw new Error(`fairdark: the base colour is ${image.mimeType}, not a PNG`)
const base = readPng(bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength))
// The same split source fairing takes: luminance per vertex, Otsu over the body's vertices.
const luma = new Uint8Array(n), hist = new Float64Array(256)
for (let i = 0; i < n; i++) {
  const o = texel(base, uvs[i * 2], uvs[i * 2 + 1])
  luma[i] = Math.round(0.2126 * base.data[o] + 0.7152 * base.data[o + 1] + 0.0722 * base.data[o + 2])
  hist[luma[i]]++
}
const split = otsu(hist), active = new Uint8Array(n)
let dark = 0
for (let i = 0; i < n; i++) if (luma[i] < split) { active[i] = 1; dark++ }
// Fine cells, as the ball filter's cell and radius are set in: the longest side is the car's length.
let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], pos[i * 3 + k]); hi[k] = Math.max(hi[k], pos[i * 3 + k]) }
const toCells = carMm / FINE_MM / Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2])
const cells = new Float32Array(n * 3)
for (let i = 0; i < n * 3; i++) cells[i] = pos[i] * toCells
let faired = diffuseNormals(nrm, vertexRings(idx, n), active, SOURCE_FAIR_DEFAULTS.graph)
faired = ballFilterNormals(cells, faired, active, SOURCE_FAIR_DEFAULTS.ball)
// The NORMAL accessor's buffer view is replaced whole, so it must hold the normals and nothing else (no other accessor, no stride).
const acc = json.accessors[body.attributes.NORMAL], nview = json.bufferViews[acc.bufferView]
if ((acc.byteOffset ?? 0) || acc.componentType !== 5126 || acc.type !== 'VEC3' || nview.byteLength !== n * 12 || (nview.byteStride ?? 12) !== 12 ||
    json.accessors.some((a) => a !== acc && a.bufferView === acc.bufferView)) throw new Error('fairdark: expects the NORMAL accessor to fill its own float VEC3 buffer view')
const out = faired instanceof Float32Array ? faired : Float32Array.from(faired)
const bytes = writeGlb(json, bin, new Map([[acc.bufferView, new Uint8Array(out.buffer, out.byteOffset, out.byteLength)]]))
writeFileSync(`${outp}.${process.pid}.part`, bytes)
renameSync(`${outp}.${process.pid}.part`, outp)
const report = { input: inp, vertices: n, darkVertices: dark, lumaSplit: split, fair: SOURCE_FAIR_DEFAULTS, seconds: +((performance.now() - t0) / 1000).toFixed(1) }
writeFileSync(repp, `${JSON.stringify(report, null, 1)}\n`)
console.log(JSON.stringify(report))
