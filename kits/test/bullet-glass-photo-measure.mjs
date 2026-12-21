// Re-measures the reference bullet holes in `vehicle-bullet-glass-photo-bounds.json` from the original photos (#2266).
// The photos are not in the repo (credited by URL and licence in the JSON); keep them in a private folder and run
//   node kits/test/bullet-glass-photo-measure.mjs <photo-dir> [--write]
// Each photo is decoded with ImageMagick to 8-bit sRGB, linearised, and measured with `measureBulletHole`, the same
// function the GPU gate runs on rendered pixels. `--write` stores the values and the bounds back into the JSON.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { linearLuma, measureBulletHole, srgbToLinear } from './bullet-hole-measure.mjs'

const jsonPath = new URL('./vehicle-bullet-glass-photo-bounds.json', import.meta.url)
const dir = process.argv[2]
if (!dir) { console.error('usage: node kits/test/bullet-glass-photo-measure.mjs <photo-dir> [--write]'); process.exit(2) }
const spec = JSON.parse(readFileSync(jsonPath, 'utf8'))
const lut = Float64Array.from({ length: 256 }, (_, i) => srgbToLinear(i))
const all = []
for (const photo of spec.photos) {
  const file = join(dir, photo.file)
  const [w, h] = execFileSync('magick', ['identify', '-format', '%w %h', file], { encoding: 'utf8' }).trim().split(' ').map(Number)
  const rgb = execFileSync('magick', [file, '-colorspace', 'sRGB', '-depth', '8', 'rgb:-'], { maxBuffer: w * h * 3 + 1024 })
  const luma = (x, y) => { const o = (y * w + x) * 3; return linearLuma(lut[rgb[o]], lut[rgb[o + 1]], lut[rgb[o + 2]]) }
  for (const hole of photo.holes) {
    const m = measureBulletHole(luma, w, h, hole.approx[0], hole.approx[1], hole.search)
    if (!m) throw new Error(`${photo.file} hole at ${hole.approx}: no dark bore found`)
    hole.measured = Object.fromEntries(Object.entries(m).map(([k, v]) => [k, Number(v.toFixed(4))]))
    all.push({ ...m, view: photo.view })
    console.log(`${photo.file} @${hole.approx}: R=${m.radius.toFixed(1)}px core=${m.core.toFixed(4)} collar=${m.collar.toFixed(4)} glass=${m.glass.toFixed(4)} michelson=${m.michelson.toFixed(3)} collar/glass=${m.collarToGlass.toFixed(2)}`)
  }
}
const outside = all.filter((m) => m.view === "outside")
const minM = Math.min(...outside.map((m) => m.michelson))
const minR = Math.min(...outside.map((m) => m.collarToGlass))
const b = spec.bounds
b.measuredMinMichelson = Number(minM.toFixed(4))
b.measuredMinCollarToGlass = Number(minR.toFixed(4))
b.minMichelson = Number((minM * b.margin).toFixed(3))
b.minCollarToGlass = Number((minR * b.margin).toFixed(3))
console.log(`bounds: michelson >= ${b.minMichelson} (min ${minM.toFixed(3)} x ${b.margin}), collar/glass >= ${b.minCollarToGlass} (min ${minR.toFixed(2)} x ${b.margin})`)
if (process.argv.includes('--write')) writeFileSync(jsonPath, `${JSON.stringify(spec, null, 2)}\n`)
