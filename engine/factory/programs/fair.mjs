// A generated mesh made ready for the assembler (#1028): its textures as 8-bit PNG (the fairing reads only PNG;
// generators return JPEG or WebP), then the source fairing (engine/sf/source-fair.mjs) in the posed frame of a car
// `<length mm>` long (25 mm cells). The scratch runs of #1001 did the same with a Python repack and the CLI.
//
//   node engine/factory/programs/fair.mjs <raw.glb> <fair.glb> <length mm>
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { normalizeGlbImagesToPng } from '../../sf/generate-car-glb.mjs'
import { fairSourceGlb, SOURCE_FAIR_DEFAULTS, sourcePose } from '../../sf/source-fair.mjs'

const [input, out, lengthMm] = process.argv.slice(2)
const mm = Number(lengthMm)
if (!input || !out || !(mm >= 1000 && mm <= 20000)) {
  console.error('usage: node engine/factory/programs/fair.mjs <raw.glb> <fair.glb> <length mm>')
  process.exit(2)
}
const t0 = Date.now()
const raw = readFileSync(input)
const norm = normalizeGlbImagesToPng(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
console.error(`fair: textures ${norm.changed ? `re-encoded as PNG (were ${norm.originalMimeTypes.join(', ')})` : 'already PNG'} in ${Date.now() - t0} ms`)
const pose = sourcePose({ long: Math.round(mm / 25) })
const { bytes, report } = await fairSourceGlb({ glbBytes: norm.glbBytes, pose, fair: SOURCE_FAIR_DEFAULTS, log: (s) => console.error(`source-fair: ${s}`) })
const tmp = `${out}.${process.pid}.part`
writeFileSync(tmp, bytes)
renameSync(tmp, out)
const sha = (b) => createHash('sha256').update(b).digest('hex')
const summary = { input: resolve(input), inputSha256: sha(raw), output: resolve(out), sha256: sha(bytes), byteLength: bytes.length, lengthMm: mm, cells: pose.long, ms: Date.now() - t0, ...report }
writeFileSync(join(dirname(resolve(out)), `${basename(out, '.glb')}-fair-report.json`), `${JSON.stringify(summary, null, 2)}\n`)
console.log(JSON.stringify({ ms: summary.ms, cells: pose.long, bytes: bytes.length }))
