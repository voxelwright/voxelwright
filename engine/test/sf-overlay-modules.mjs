// The live SF overlay (test/sf-overlay.mjs) serves every module the page asks for. When the walks moved to a module at
// the engine's root (#1430) it answered 404, street.ts failed to load, and every check through it ran a realm with no
// street life and a line in the console. Run with node --test engine/test/sf-overlay-modules.mjs.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { overlay } from './sf-overlay.mjs'

test('every module the page imports is served', async (t) => {
  const dist = mkdtempSync(join(tmpdir(), 'overlay-'))
  t.after(() => rmSync(dist, { recursive: true, force: true }))
  mkdirSync(join(dist, 'sf'))
  writeFileSync(join(dist, 'sf', 'index.html'), '<!doctype html><body><script type="module" src="../assets/main-12345678.js"></script></body>')
  const site = await overlay(dist, new URL('..', import.meta.url).pathname, { allowMissingWasm: true })
  t.after(() => site.stop())
  const html = await fetch(site.url + '/sf/index.html')
  const src = (await html.text()).match(/type="module" src="([^"]+)"/)[1]
  const seen = new Set(), missing = [], next = [[new URL(src, html.url).pathname.slice(1), 'sf/index.html']]
  for (let at = next.shift(); at; at = next.shift()) {
    const [path, by] = at, url = new URL(path, site.url + '/').href
    if (seen.has(url)) continue
    seen.add(url)
    const r = await fetch(url), body = await r.text()
    if (!r.ok) { missing.push(`${path} (${r.status}), asked for by ${by}`); continue }
    // Imports as the page has them once its types are stripped; not those in a line of comment.
    for (const line of body.split('\n')) if (!/^\s*(\/\/|\*)/.test(line)) for (const m of line.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s*)['"](\.{1,2}\/[^'"$]+\.js)['"]/g)) next.push([new URL(m[1], url).pathname.slice(1), path])
  }
  assert.ok(seen.size > 200, `only ${seen.size} modules were walked`)
  assert.deepEqual(missing, [])
  for (const kit of ['vehicles', 'characters', 'combat', 'open-world']) {
    assert.ok([...seen].some(url => new URL(url).pathname.startsWith(`/kits/${kit}/`)), kit)
  }
})

test('serves static wheels, css, wav, fonts, and AI audio manifest from the local checkout', async (t) => {
  const dist = mkdtempSync(join(tmpdir(), 'overlay-assets-'))
  t.after(() => rmSync(dist, { recursive: true, force: true }))
  mkdirSync(join(dist, 'sf'))
  writeFileSync(join(dist, 'sf', 'index.html'), '<!doctype html><body></body>')
  const codeDir = new URL('..', import.meta.url).pathname
  const site = await overlay(dist, codeDir, { allowMissingWasm: true })
  t.after(() => site.stop())

  const routes = [
    ['page/wheels/caliber_hawk.bin', 'application/octet-stream'],
    ['page/wheels/marconi_polygon.bin', 'application/octet-stream'],
    ['page/minimap/minimap.css', 'text/css; charset=utf-8'],
    ['page/realm-ui/realm-ui.css', 'text/css; charset=utf-8'],
    ['page/play-hud/play-hud.css', 'text/css; charset=utf-8'],
    ['kit/voxelmorphism.css', 'text/css; charset=utf-8'],
    ['kit/src/core/audio/press.wav', 'audio/wav'],
    ['kit/src/core/audio/release.wav', 'audio/wav'],
    ['page/sound/ai/manifest.json', 'application/json'],
    ['page/sound/ai/music/town.mp3', 'audio/mpeg'],
    ['kit/fonts/ibm-plex-sans/ibm-plex-sans-latin-wght-normal.woff2', 'font/woff2'],
  ]
  for (const [rel, expectedType] of routes) {
    const res = await fetch(`${site.url}/${rel}`)
    assert.equal(res.status, 200, `${rel} returned ${res.status}`)
    assert.equal(res.headers.get('content-type'), expectedType, `${rel} content-type`)
    const got = Buffer.from(await res.arrayBuffer())
    const expected = readFileSync(join(codeDir, rel))
    assert.deepEqual(got, expected, `${rel} body mismatch`)
  }
})
