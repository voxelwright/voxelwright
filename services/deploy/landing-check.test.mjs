// landing-check.mjs (#2288) on an assembled folder: a landing that holds everything passes; the two ways zahynailo.dev's
// landing broke (its stylesheets left out of the folder, #1500; its city's files kept as `.gz` copies the workers never
// ask for, #974) each fail.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { checkLanding, folderHost, originHost } from './landing-check.mjs'

const REL = 'releases/p'
function landing(t, { css = true, stored = '.br', still = true, extras = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'landing-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, body) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), body) }
  put('index.html', `<!doctype html><html data-view="/view-0badf00d0bad.json" data-play="https://voxels.world/"><head></head><body class="home" data-egg-media><picture><source srcset="/home/stills/night-1700.avif 1700w, /home/stills/night-2500.avif 2500w"></picture><script type="module" src="/home/home.js"></script></body></html>`)
  for (const file of ['stills/night-1700.avif', ...(still ? ['stills/night-2500.avif'] : []), 'home.js']) put(`home/${file}`, 'x')
  put('view-0badf00d0bad.json', JSON.stringify({ script: '/assets/view-0badf00d.js', extras: '/assets/extras-0badf00e.js', realm: { packs: { landing: 'packs/landing.pack' } } }))
  put('assets/view-0badf00d.js', `import("./l-chunk-11111111.js")`)
  if (extras) put('assets/extras-0badf00e.js', `new URL("./realm-ui-22222222.css",import.meta.url)`)
  put('assets/l-chunk-11111111.js', `new Worker(new URL("./far-unpack-33333333.js",import.meta.url));new Worker(new URL(\`./worker-88888888.js\${q}\`,import.meta.url));fetch("./core-44444444.wasm")`)
  put('assets/far-unpack-33333333.js', 'self.onmessage=()=>{}')
  put('assets/core-44444444.wasm', 'wasm')
  put('assets/worker-88888888.js', 'self.onmessage=()=>{}')
  if (css) put('assets/realm-ui-22222222.css', '.esc{color:red}')
  put('current.json', JSON.stringify({ manifest: `${REL}/manifest.json` }))
  put(`${REL}/manifest.json`, '{"far":{}}')
  for (const path of [`${REL}/packs/landing.pack`, 'bay/marks.bin', 'bay/kerbs.bin', 'bay/landmarks.bin']) put(`${path}${stored}`, 'squeezed')
  put('radio.json', '{}')
  put('eggs/lockers.json', '[]')
  put('eggs/memes.json', '[]')
  return root
}

test('a landing holding everything it asks for passes', async (t) => {
  const { ok, lines } = await checkLanding(folderHost(landing(t)))
  assert.ok(ok, lines.join('\n'))
  assert.match(lines.join('\n'), /7 files, 1 stylesheets/)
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

test('a page whose still is not there fails, and so does a view without its second module', async (t) => {
  const bare = await checkLanding(folderHost(landing(t, { still: false })))
  assert.equal(bare.ok, false)
  assert.match(bare.lines.join('\n'), /MISS \/ is the still.*night-2500\.avif/)
  const half = await checkLanding(folderHost(landing(t, { extras: false })))
  assert.equal(half.ok, false)
  assert.match(half.lines.join('\n'), /MISS every asset .*extras-0badf00e\.js \(404/)
})

test('a page without the landing fails', async (t) => {
  const root = landing(t)
  writeFileSync(join(root, 'index.html'), '<!doctype html><html><body>front</body></html>')
  const { ok } = await checkLanding(folderHost(root))
  assert.equal(ok, false)
})

// Node 25.9.0 held an unread body's socket, and the process, ~100 s past the last check. A local server does not
// hold them that long, so this asks each response itself: `bodyUsed` is true once a body is read or cancelled.
test('a live origin\'s every body is read or cancelled, a retried answer\'s too (#2423)', async (t) => {
  const host = folderHost(landing(t)), big = Buffer.alloc(1 << 20)
  let failed = false
  const server = createServer(async (req, res) => {
    const a = await host.get(req.url)
    if (req.url.endsWith('.css') && !failed) { failed = true; return res.writeHead(503, { 'content-type': 'text/plain' }).end(big) }
    res.writeHead(a.status, { 'content-type': a.type })
    res.end(/\.(wasm|css|br)$/.test(req.url) || a.status !== 200 ? big : await a.text())
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  t.after(() => { server.closeAllConnections(); server.close() })
  const responses = [], real = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (...args) => { const r = await real(...args); responses.push(r); return r })

  const { ok, lines } = await checkLanding(originHost(`http://127.0.0.1:${server.address().port}`, { wait: 10 }))
  assert.ok(ok, lines.join('\n'))
  assert.ok(failed && responses.some((r) => r.status === 503), 'a retry was made')
  assert.deepEqual(responses.filter((r) => r.body && !r.bodyUsed).map((r) => `${r.status} ${new URL(r.url).pathname}`), [])
})

// Run 51208339441 (2026-12-22) rolled back a good deploy: the edge still gave the page before it, whose assets were gone.
test('a live check waits for the page just deployed, and says so when it never comes', async (t) => {
  const folder = folderHost(landing(t))
  const old = '<html data-view="/view-01d01d00.json"></html>'
  const edge = (stale) => { let asked = 0; return { name: 'edge', get: async (path, read) => path === '/' && asked++ < stale ? { status: 200, type: 'text/html', text: async () => old } : folder.get(path, read) } }

  const soon = await checkLanding(edge(3), { deployed: folder, wait: 1 })
  assert.ok(soon.ok, soon.lines.join('\n'))
  assert.match(soon.lines.join('\n'), /ok +\/ is the page just deployed/)

  const never = await checkLanding(edge(Infinity), { deployed: folder, tries: 3, wait: 1 })
  assert.equal(never.ok, false)
  assert.match(never.lines.join('\n'), /MISS \/ is the page just deployed: it still names \/view-01d01d00\.json, not \/view-0badf00d0bad\.json/)
})
