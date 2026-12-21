// landing-check.mjs (#2288) on an assembled folder: a landing that holds everything passes; the two ways zahynailo.dev's
// landing broke (its stylesheets left out of the folder, #1500; its city's files kept as `.gz` copies the workers never
// ask for, #974) each fail.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { checkLanding, folderHost } from './landing-check.mjs'

const REL = 'releases/p'
function landing(t, { css = true, stored = '.br' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'landing-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, body) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), body) }
  put('index.html', `<!doctype html><html data-play="https://voxels.world/"><head><script>{ if (live) { r.classList.add("landing-live"); import("./assets/landing-0badf00d.js") } }</script></head><body data-egg-media><script type="application/json" id="realm">{"packs":{"landing":"packs/landing.pack"}}</script></body></html>`)
  put('assets/landing-0badf00d.js', `import("./l-chunk-11111111.js");new URL("./realm-ui-22222222.css",import.meta.url)`)
  put('assets/l-chunk-11111111.js', `new Worker(new URL("./far-unpack-33333333.js",import.meta.url));new Worker(new URL(\`./worker-88888888.js\${q}\`,import.meta.url));fetch("./core-44444444.wasm")`)
  put('assets/far-unpack-33333333.js', 'self.onmessage=()=>{}')
  put('assets/core-44444444.wasm', 'wasm')
  put('assets/worker-88888888.js', 'self.onmessage=()=>{}')
  if (css) put('assets/realm-ui-22222222.css', '.esc{color:red}')
  put('current.json', JSON.stringify({ manifest: `${REL}/manifest.json` }))
  put(`${REL}/manifest.json`, '{"far":{}}')
  for (const path of [`${REL}/packs/landing.pack`, 'bay/marks.bin', 'bay/kerbs.bin', 'bay/landmarks.bin']) put(`${path}${stored}`, 'squeezed')
  put('eggs/lockers.json', '[]')
  put('eggs/memes.json', '[]')
  return root
}

test('a landing holding everything it asks for passes', async (t) => {
  const { ok, lines } = await checkLanding(folderHost(landing(t)))
  assert.ok(ok, lines.join('\n'))
  assert.match(lines.join('\n'), /6 files, 1 stylesheets/)
})

test('a landing without its stylesheet fails (#1500 left them out of the folder)', async (t) => {
  const { ok, lines } = await checkLanding(folderHost(landing(t, { css: false })))
  assert.equal(ok, false)
  assert.match(lines.join('\n'), /MISS every asset .* realm-ui-22222222\.css \(404/)
})

test('a landing whose city files are .gz copies fails: page/stored.ts asks for .br, then plain (#974)', async (t) => {
  const { ok, lines } = await checkLanding(folderHost(landing(t, { stored: '.gz' })))
  assert.equal(ok, false)
  const text = lines.join('\n')
  assert.match(text, /MISS the far model's landing cut .*packs\/landing\.pack: no \.br copy/)
  assert.match(text, /MISS bay\/marks\.bin: no \.br copy/)
})

test('a page without the landing fails', async (t) => {
  const root = landing(t)
  writeFileSync(join(root, 'index.html'), '<!doctype html><html><body>front</body></html>')
  const { ok } = await checkLanding(folderHost(root))
  assert.equal(ok, false)
})
