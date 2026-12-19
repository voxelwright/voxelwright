// The uncut route's dark-paint pass (#976). Combined factory sources carry
// both classes already. Older sources still need the dark class alone.
//
//   CAR_MM=4600 node fairdark.mjs <faired.glb> <out.glb> <report.json>
import { readFileSync, writeFileSync } from 'node:fs'
import { SOURCE_FAIR_DEFAULTS, bodyData, darkFrame, paintClasses, parseGlb, publishFair, verifiedFair, writeGlb } from '../source-fair.mjs'
import { filterSource } from '../fair-native.mjs'
import { readPng } from '../detail.mjs'

const [inp, outp, repp] = process.argv.slice(2)
if (!inp || !outp || !repp) throw new Error('usage: fairdark.mjs <faired.glb> <out.glb> <report.json>')
const carMm = Number(process.env.CAR_MM)
if (!(carMm > 0 && Number.isFinite(carMm))) throw new Error('fairdark: CAR_MM is not set')
const t0 = performance.now()
const input = readFileSync(inp)
const { json, bin } = parseGlb(input)
for (const node of json.nodes ?? []) if (node.matrix || node.rotation || node.scale) throw new Error('fairdark: expects no node rotation or scale')
const fair = SOURCE_FAIR_DEFAULTS, mark = verifiedFair(json, bin, carMm)
let bytes = input, stats
if (mark) {
  stats = { vertices: mark.vertices, darkVertices: mark.darkVertices, lumaSplit: mark.lumaSplit }
} else {
  const { body, local, normalsLocal, indices, uvs, n } = bodyData(json, bin)
  const info = json.materials[body.material ?? 0]?.pbrMetallicRoughness?.baseColorTexture
  if (!info) throw new Error('fairdark: the body has no base-colour texture')
  const image = json.images[json.textures[info.index].source], view = json.bufferViews[image.bufferView]
  if (image.mimeType !== 'image/png') throw new Error(`fairdark: the base colour is ${image.mimeType}, not a PNG`)
  const base = readPng(bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength))
  const { active, paint, split } = paintClasses(base, uvs)
  for (let i = 0; i < n; i++) if (active[i]) active[i] = 2 // leave bright normals untouched
  const { normals } = await filterSource({ positions: darkFrame(local, carMm), normals: normalsLocal, indices, classes: active, fair })
  const acc = json.accessors[body.attributes.NORMAL]
  bytes = writeGlb(json, bin, new Map([[acc.bufferView, new Uint8Array(normals.buffer)]]))
  stats = { vertices: n, darkVertices: n - paint, lumaSplit: split }
}
publishFair(outp, bytes)
const report = { input: inp, ...stats, fair: mark?.fair ?? fair, unified: !!mark?.unified, combined: !!mark, seconds: +((performance.now() - t0) / 1000).toFixed(1) }
writeFileSync(repp, `${JSON.stringify(report, null, 1)}\n`)
console.log(JSON.stringify(report))
