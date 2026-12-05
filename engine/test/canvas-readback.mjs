// Every 2D canvas the page reads back with `getImageData` is kept in memory (#704). Chrome draws a 2D canvas on the
// GPU unless it is asked for with `willReadFrequently: true`, and reading one back then waits for every frame the GPU
// has queued: logos.ts's glyph canvas took 197 ms the first time a sign came into view in a Bay to Broadway race
// (361 m), a frame of 210 ms. This reads the page's own source: for each `<name>.getImageData(` it finds where
// `<name>` was given its context (`<name> = ....getContext('2d', ...)`, in the same file) and fails unless that asks
// for `willReadFrequently`. A read the rule does not fit is listed below with why.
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
assert.ok(found.length >= 5, `found only ${found.length} reads: is the scan still reading the page?`)
for (const key of EXEMPT.keys()) assert.ok(found.includes(key), `${key} is exempt but no longer reads back: take it out of EXEMPT`)
assert.deepEqual(bad, [], `canvases read back on the GPU:\n  ${bad.join('\n  ')}`)
console.log(`canvas-readback: ${found.length} reads, ${found.length - EXEMPT.size} kept in memory, ${EXEMPT.size} exempt`)
