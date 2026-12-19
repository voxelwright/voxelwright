// A generated mesh made ready for the assembler (#1028): its textures as 8-bit PNG (the fairing reads only PNG;
// generators return JPEG or WebP), then the source fairing (engine/sf/source-fair.mjs) in the posed frame of a car
// `<length mm>` long (25 mm cells). The scratch runs of #1001 did the same with a Python repack and the CLI.
//
//   node engine/factory/programs/fair.mjs <raw.glb> <fair.glb> <length mm> [--shape] [--continuous | --unified]
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isEngineReadablePng, normalizeGlbImagesToPng } from '../../sf/generate-car-glb.mjs'
import { textureWorker } from '../../sf/fair-texture.mjs'
import { parseGlb, publishFair, fairSourceGlb, SOURCE_FAIR_DEFAULTS, SOURCE_FAIR_UNIFIED, sourcePose } from '../../sf/source-fair.mjs'

const [input, out, lengthMm, ...options] = process.argv.slice(2)
const mm = Number(lengthMm)
const unified = options.includes('--unified')
const continuous = options.includes('--continuous')
if (options.some(o => !['--shape', '--continuous', '--unified'].includes(o)) || (unified && continuous) || !input || !out || !(mm >= 1000 && mm <= 20000)) {
  console.error('usage: node engine/factory/programs/fair.mjs <raw.glb> <fair.glb> <length mm> [--shape] [--continuous | --unified]')
  process.exit(2)
}
const t0 = Date.now()
const raw = readFileSync(input)
const { json, bin } = parseGlb(raw)
const prims = json.meshes.flatMap((mesh) => mesh.primitives)
const material = json.materials?.[prims[0]?.material ?? 0]
const base = json.textures?.[material?.pbrMetallicRoughness?.baseColorTexture?.index]?.source
let glbBytes = raw, textures = null
if (prims.length === 1 && Number.isInteger(base) && json.images?.[base] && !json.extensionsUsed?.length && !json.extensionsRequired?.length &&
    json.images.length <= 4 && json.images.every((im) => im.bufferView !== undefined)) {
  textures = Promise.all(json.images.map(async (im, index) => {
    const view = json.bufferViews[im.bufferView], start = view.byteOffset ?? 0
    const bytes = bin.subarray(start, start + view.byteLength)
    const encode = !isEngineReadablePng(bytes)
    if (!encode && index !== base) return { index, png: bytes }
    const result = await textureWorker(bytes, encode, index === base)
    return { index, png: result.png ?? bytes, decoded: result.decoded }
  }))
  textures.catch(() => {}) // awaited by fairSourceGlb after pose
} else {
  glbBytes = normalizeGlbImagesToPng(raw).glbBytes
}
const pose = sourcePose({ long: Math.round(mm / 25) })
const { bytes, report } = await fairSourceGlb({ glbBytes, textures, lengthMm: mm, preflight: true, shape: options.includes('--shape'), continuous, unified, pose, fair: unified ? SOURCE_FAIR_UNIFIED : SOURCE_FAIR_DEFAULTS, log: (s) => console.error(`source-fair: ${s}`) })
publishFair(out, bytes)
const sha = (b) => createHash('sha256').update(b).digest('hex')
const summary = { input: resolve(input), inputSha256: sha(raw), output: resolve(out), sha256: sha(bytes), byteLength: bytes.length, lengthMm: mm, cells: pose.long, ms: Date.now() - t0, ...report }
writeFileSync(join(dirname(resolve(out)), `${basename(out, '.glb')}-fair-report.json`), `${JSON.stringify(summary, null, 2)}\n`)
console.log(JSON.stringify({ ms: summary.ms, cells: pose.long, bytes: bytes.length }))
