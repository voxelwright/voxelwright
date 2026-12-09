// Every 2D canvas the page reads back with `getImageData` is kept in memory (#704). Chrome draws a 2D canvas on the
// GPU unless it is asked for with `willReadFrequently: true`, and reading one back then waits for every frame the GPU
// has queued: logos.ts's glyph canvas took 197 ms the first time a sign came into view in a Bay to Broadway race
// (361 m), a frame of 210 ms. This reads the page's own source: for each `<name>.getImageData(` it finds where
// `<name>` was given its context (`<name> = ....getContext('2d', ...)`, in the same file) and fails unless that asks
// for `willReadFrequently`. A read the rule does not fit is listed below with why.
//
//
// The same holds for every 2D canvas the page uploads with `copyExternalImageToTexture` (#942): one kept in memory is
// a plain copy of its bytes everywhere (0.3 to 0.9 ms for 1024 x 600). One the GPU holds is quicker on Metal and far
// slower on Vulkan, where the browser's renderer and WebGPU share no texture and the page's thread waits for the
// picture to cross: 7 ms with the GPU idle, 40 ms with it busy, 105 ms in a chase on an AMD APU, 13 times a second
// for the car's screen. So for each `copyExternalImageToTexture({ source: <name> }` whose `<name>` is given a 2D
// context in the file, that context asks for `willReadFrequently: true`.
//
//   node test/canvas-readback.mjs
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const page = new URL('../page/', import.meta.url).pathname
/** `file:name` reads left as they are, and why. */
const EXEMPT = new Map([
  ['pieces.ts:ctx', 'only when copyExternalImageToTexture throws (a fallback); its common path uploads the canvas, which a GPU canvas does faster'],
  ['workbench.ts:ctx', 'the asset workbench saving a picture, never in a frame of play'],
])

/** `file:name` canvases uploaded from the GPU's own keeping, and why; `only` is what every call of the function that picks where the paper is kept must look like. */
const UPLOAD_EXEMPT = new Map([
  ['screens.ts:paper', { why: 'a video\'s frames are the GPU\'s: only while one plays is the paper kept there', fn: 'lay', only: /^(false|'video' in \(content \?\? \{\}\))$/ }],
])

const files = readdirSync(page, { recursive: true }).filter((f) => String(f).endsWith('.ts')).map(String)
const found = [], bad = []
for (const file of files) {
  const src = readFileSync(join(page, file), 'utf8')
  for (const m of src.matchAll(/\b([A-Za-z_$][\w$]*)\.getImageData\(/g)) {
    const name = m[1], key = `${file}:${name}`
    found.push(key)
    if (EXEMPT.has(key)) continue
    const decl = [...src.matchAll(new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\s*=\\s*[^;\\n]*?getContext\\(\\s*'2d'([^)]*)\\)`, 'g'))]
    if (!decl.length) { bad.push(`${key}: no getContext('2d') for it in the file (list it in EXEMPT with why, or give it one)`); continue }
    if (!decl.every((d) => /willReadFrequently\s*:\s*true/.test(d[1]))) bad.push(`${key}: its context does not ask for willReadFrequently: true`)
  }
}
const uploads = [], badUploads = []
for (const file of files) {
  const src = readFileSync(join(page, file), 'utf8')
  for (const m of src.matchAll(/copyExternalImageToTexture\(\s*\{\s*source:\s*([A-Za-z_$][\w$]*)\b/g)) {
    const name = m[1], key = `${file}:${name}`
    const decl = [...src.matchAll(new RegExp(`=\\s*${name.replace(/\$/g, '\\$')}\\.getContext\\(\\s*'2d'([^)]*)\\)`, 'g'))]
    if (!decl.length) continue // not a 2D canvas of this file: a decoded image, a bitmap
    uploads.push(key)
    const exempt = UPLOAD_EXEMPT.get(key)
    if (exempt) {
      const calls = [...src.matchAll(new RegExp(`\\b${exempt.fn}\\(([^\\n]*?)\\)(?=[;\\n ])`, 'g'))].map((c) => c[1]).filter((c) => !/^\w+: boolean$/.test(c))
      const wrong = calls.filter((c) => !exempt.only.test(c))
      if (!calls.length || wrong.length) badUploads.push(`${key}: ${exempt.fn}(${wrong[0] ?? '?'}) keeps the paper on the GPU for something else than: ${exempt.why}`)
      continue
    }
    if (!decl.every((d) => /willReadFrequently\s*:\s*true/.test(d[1]))) badUploads.push(`${key}: its context does not ask for willReadFrequently: true`)
  }
}
// (Two since people's plates and the logos are painted by the sign worker, #958; its canvas is held to this by
// test/sign-words.mjs.)
assert.ok(uploads.length >= 2, `found only ${uploads.length} uploads of a 2D canvas: is the scan still reading the page?`)
for (const key of UPLOAD_EXEMPT.keys()) assert.ok(uploads.includes(key), `${key} is exempt but is no longer uploaded: take it out of UPLOAD_EXEMPT`)
assert.deepEqual(badUploads, [], `2D canvases uploaded from the GPU's keeping (slow on Vulkan, #942):\n  ${badUploads.join('\n  ')}`)
assert.ok(found.length >= 5, `found only ${found.length} reads: is the scan still reading the page?`)
for (const key of EXEMPT.keys()) assert.ok(found.includes(key), `${key} is exempt but no longer reads back: take it out of EXEMPT`)
assert.deepEqual(bad, [], `canvases read back on the GPU:\n  ${bad.join('\n  ')}`)
console.log(`canvas-readback: ${found.length} reads, ${found.length - EXEMPT.size} kept in memory, ${EXEMPT.size} exempt; ${uploads.length} uploads of a 2D canvas, ${uploads.length - UPLOAD_EXEMPT.size} kept in memory, ${UPLOAD_EXEMPT.size} exempt`)
