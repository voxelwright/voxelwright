// What the first view costs to open (#708): bytes and requests over the wire until the first picture and until the
// boards are up, how long that takes, and what the page holds once it is up (JS heap, every WebAssembly memory in
// the page and its workers, the GPU buffers and textures it made). Measures the realm's page, by its `globalThis.engine`;
// zahynailo.dev's page has none, and test/landing-front.mjs holds it to its requests and its first picture.
//
//   node test/landing-weight.mjs --dir <a built folder> [--path /sf/index.html] [--mbit 25] [--latency 40] [--settle 6000] [--shot <png>] [--json <file>]
//
// The folder is served by a host of its own here that writes down every request (workers' included, which Chrome's
// page-level network events miss) and paces the answers through one link of `--mbit` with `--latency` ms before
// each, counting each file at its Brotli size (quality 11: what the realm's build writes beside each file and the
// Worker sends for releases/ and bay/; Cloudflare compresses code at a lower quality, so code is counted a little
// small). A fresh browser context is a cold cache; the host sends the production cache headers, so a file asked for
// twice (each worker asks for the core) crosses the wire once, as it does for a visitor. Memory is read by CDP from the page and from each worker, and the GPU's from a ledger of every
// createBuffer and createTexture the page made (destroyed ones taken off).
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { brotliCompressSync, constants } from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { arg, CHROME, launchChrome, turn } from './kit.mjs'

const dir = resolve(arg('dir', 'dist-sf'))
const path = arg('path', '/sf/index.html')
const mbit = Number(arg('mbit', '25')), latency = Number(arg('latency', '40')), settle = Number(arg('settle', '6000'))
const shot = arg('shot', null), json = arg('json', null)
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.m4a': 'audio/mp4', '.bay': 'application/octet-stream', '.far': 'application/octet-stream', '.bin': 'application/octet-stream', '.pack': 'application/octet-stream', '.md': 'text/markdown; charset=utf-8', '.xml': 'application/xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' }
const mb = (n) => Math.round((n / 1048576) * 100) / 100

// ── The host: every request written down, each answer paced through one link at its Brotli size ──
// Brotli at quality 11 is slow (a few MB a second): sizes are kept on disk by file, length and time, so the timing of a
// second run is the page's and not this host's.
const brAt = join(tmpdir(), 'landing-weight-br.json')
const brSize = new Map(existsSync(brAt) ? Object.entries(JSON.parse(readFileSync(brAt, 'utf8'))) : [])
const squeezed = (file, bytes) => {
  const s = statSync(file), key = `${file}:${s.size}:${Math.round(s.mtimeMs)}`
  if (brSize.has(key)) return brSize.get(key)
  // Already compressed formats are sent as they are.
  const n = /\.(webp|png|woff2|mp4|m4a|mp3)$/.test(file) ? bytes.length : brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }).length
  brSize.set(key, n)
  return n
}
const log = []

let t0 = 0, linkFree = 0
const server = createServer((req, res) => {
  const at = Date.now()
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  let rel = normalize(p).replace(/^[/\\]+/, '')
  if (rel === '' || rel.endsWith(sep)) rel = join(rel, 'index.html')
  const file = join(dir, rel)
  if (rel.split(sep).includes('..') || !existsSync(file) || !statSync(file).isFile()) { log.push({ path: p, status: 404, at: at - t0, raw: 0, br: 0 }); res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' }); return res.end('not found') }
  const body = readFileSync(file), br = squeezed(file, body)
  // One link: an answer starts after the latency and when the link is free, and takes its Brotli size at `mbit`.
  const start = Math.max(Date.now() + latency, linkFree), end = start + (br * 8) / (mbit * 1e3)
  linkFree = end
  const entry = { path: p, status: 200, at: at - t0, done: 0, raw: body.length, br }
  log.push(entry)
  setTimeout(() => {
    entry.done = Date.now() - t0
    // The production host's caching (deploy/assemble.mjs `_headers`, worker.mjs): a cold visit fetches each file once.
    const immutable = rel.split(sep).includes('releases') || rel.startsWith(`assets${sep}`) || /^kit[\\/]voxelmorphism-[0-9a-f]+\.css$/.test(rel) || /loading-[^\\/]+\.webp$/.test(rel)
    res.writeHead(200, { 'Content-Type': TYPES[extname(rel)] ?? 'application/octet-stream', 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : rel.endsWith('current.json') ? 'no-cache' : 'max-age=600', 'Access-Control-Allow-Origin': '*' })
    res.end(body)
  }, Math.max(0, end - Date.now()))
})
await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
const origin = `http://127.0.0.1:${server.address().port}`

// ── In the page: the GPU ledger, the page's own WebAssembly memories, and when the boards came ──
const probe = () => {
  const BPP = { r8unorm: 1, r8uint: 1, rg8unorm: 2, r16float: 2, r16uint: 2, rg16float: 4, r32float: 4, r32uint: 4, rgba8unorm: 4, 'rgba8unorm-srgb': 4, bgra8unorm: 4, 'bgra8unorm-srgb': 4, rg11b10ufloat: 4, rgb10a2unorm: 4, rg32float: 8, rg32uint: 8, rgba16float: 8, rgba16uint: 8, rgba32float: 16, rgba32uint: 16, depth16unorm: 2, depth24plus: 4, 'depth24plus-stencil8': 4, depth32float: 4 }
  const led = { buffers: 0, bufferBytes: 0, textures: 0, textureBytes: 0 }, live = new WeakMap(), labels = new Map()
  const add = (o, kind, bytes, label) => { live.set(o, [kind, bytes, label]); led[kind === 'b' ? 'buffers' : 'textures']++; led[kind === 'b' ? 'bufferBytes' : 'textureBytes'] += bytes; labels.set(label, (labels.get(label) ?? 0) + bytes) }
  const drop = (o) => { const w = live.get(o); if (!w) return; live.delete(o); led[w[0] === 'b' ? 'buffers' : 'textures']--; led[w[0] === 'b' ? 'bufferBytes' : 'textureBytes'] -= w[1]; labels.set(w[2], (labels.get(w[2]) ?? 0) - w[1]) }
  if (globalThis.GPUDevice) {
    const P = GPUDevice.prototype, mb = P.createBuffer, mt = P.createTexture
    P.createBuffer = function (d) { const b = mb.call(this, d); add(b, 'b', d.size, d.label || 'buffer'); return b }
    P.createTexture = function (d) {
      const t = mt.call(this, d), s = d.size, w = Array.isArray(s) ? s[0] : s.width, h = (Array.isArray(s) ? s[1] : s.height) ?? 1, z = (Array.isArray(s) ? s[2] : s.depthOrArrayLayers) ?? 1
      add(t, 't', w * h * z * (BPP[d.format] ?? 4) * ((d.mipLevelCount ?? 1) > 1 ? 4 / 3 : 1) * (d.sampleCount ?? 1), d.label || `${d.format} texture`)
      return t
    }
    const eb = GPUBuffer.prototype.destroy, et = GPUTexture.prototype.destroy
    GPUBuffer.prototype.destroy = function () { drop(this); return eb.call(this) }
    GPUTexture.prototype.destroy = function () { drop(this); return et.call(this) }
  }
  const memories = []
  const found = (i) => { for (const x of Object.values(i.exports)) if (x instanceof WebAssembly.Memory && !memories.includes(x)) memories.push(x) }
  const W = WebAssembly, inst = W.instantiate, stream = W.instantiateStreaming
  W.instantiate = function (...a) { return inst.apply(this, a).then((r) => { found(r instanceof W.Instance ? r : r.instance); return r }) }
  W.instantiateStreaming = function (...a) { return stream.apply(this, a).then((r) => { found(r.instance); return r }) }
  const marks = { boards: 0 }
  const look = () => { if (!marks.boards && globalThis.engine?.boards) marks.boards = performance.now(); if (!marks.boards) requestAnimationFrame(look) }
  requestAnimationFrame(look)
  globalThis.__weight = { led, labels, memories, marks, top: (n = 12) => [...labels].filter(([, b]) => b > 0).sort((a, b) => b[1] - a[1]).slice(0, n).map(([l, b]) => [l, Math.round(b / 1048576 * 10) / 10]) }
}

// ── Chrome, with a raw CDP line for the workers' memories ──
const release = await turn()
const port = 9300 + Math.floor(Math.random() * 500)
const browser = await launchChrome({ ...CHROME, args: [...CHROME.args, `--remote-debugging-port=${port}`] })
let cdp = null
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
  await context.addInitScript(probe)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  cdp = await connect(port)
  const pageTarget = (await cdp.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page').at(-1)
  const { sessionId: pageSession } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true })
  const workers = new Map()
  cdp.on((m) => {
    if (m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'worker') workers.set(m.params.sessionId, m.params.targetInfo.url.split('/').pop())
    if (m.method === 'Target.detachedFromTarget') workers.delete(m.params.sessionId)
  })
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, pageSession)

  t0 = Date.now()
  await page.goto(origin + path)
  // The first picture with the place in it (main.ts `seen.near`: the loader goes), and the boards (engine.boards).
  await page.waitForFunction(() => globalThis.engine?.seen?.near > 0, null, { timeout: 240_000 })
  await page.waitForFunction(() => globalThis.__weight.marks.boards > 0, null, { timeout: 120_000 }).catch(() => null)
  const marks = await page.evaluate(() => ({ origin: performance.timeOrigin, first: globalThis.engine.seen.first, near: globalThis.engine.seen.near, boards: globalThis.__weight.marks.boards }))
  await page.waitForTimeout(settle)
  const since = (ms) => ms ? Math.round(marks.origin + ms - t0) : null
  const until = (t) => { const got = log.filter((l) => l.status === 200 && l.done && l.done <= t); return { requests: got.length, rawMB: mb(got.reduce((n, l) => n + l.raw, 0)), brMB: mb(got.reduce((n, l) => n + l.br, 0)) } }
  const kinds = (t) => {
    const by = {}
    for (const l of log) if (l.status === 200 && l.done && l.done <= t) {
      const k = l.path.includes('/tiles/') ? 'tiles' : l.path.includes('/far/') ? 'far' : /\/packs\//.test(l.path) ? 'packs' : /\/(life|cars|names|graph)\//.test(l.path) ? 'life/cars/names' : /\/bay\//.test(l.path) ? 'bay' : /\.(js|wasm)$/.test(l.path) ? 'code' : /\.(css|woff2)$/.test(l.path) ? 'kit' : /\.(mp4|m4a|webp|png)$/.test(l.path) ? 'media' : 'other'
      by[k] = Math.round(((by[k] ?? 0) + l.br / 1048576) * 100) / 100
    }
    return by
  }
  // Memory, once it is up and settled.
  const heap = await cdp.send('Runtime.getHeapUsage', {}, pageSession)
  const inPage = await page.evaluate(() => {
    let canvasBytes = 0
    for (const c of document.querySelectorAll('canvas')) canvasBytes += c.width * c.height * 4
    const w = globalThis.__weight
    return { wasm: w.memories.map((m) => m.buffer.byteLength), gpu: { ...w.led }, top: w.top(30), canvasBytes, nodes: document.getElementsByTagName('*').length }
  })
  // The world's makers (world.ts): whether they rest once the view is whole (the landing), and what holds them if not.
  const world = await page.evaluate(() => {
    const w = globalThis.engine.world, s = w.stats
    return { resting: w.resting, restsWhenWhole: w.restsWhenWhole, makers: w.workers.length, asks: w.asks.length, again: w.again.length, rehires: w.rehires.length, made: s.made, wanted: s.wanted, stale: s.stale, flying: s.flying, busy: w.workers.map((m) => [m.busy, m.pillarIds.size]),
      // What the world's pool of cells holds (MB), all told and by level (finest first), and how big it was made.
      poolMB: Math.round(s.poolUsed * 4 / 1048576 * 10) / 10, poolOfMB: Math.round(w.poolBuffer.size / 1048576 * 10) / 10, levelsMB: s.boxes.map((b) => Math.round(b.words * 4 / 1048576 * 10) / 10) }
  })
  const perWorker = []
  for (const [sessionId, url] of workers) {
    try {
      const h = await cdp.send('Runtime.getHeapUsage', {}, sessionId)
      const proto = await cdp.send('Runtime.evaluate', { expression: 'WebAssembly.Memory.prototype' }, sessionId)
      const all = await cdp.send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId }, sessionId)
      const sum = await cdp.send('Runtime.callFunctionOn', { objectId: all.objects.objectId, functionDeclaration: 'function () { return [...this].reduce((n, m) => n + m.buffer.byteLength, 0) }', returnByValue: true }, sessionId)
      perWorker.push({ url, heap: h.usedSize, wasm: sum.result.value ?? 0 })
    } catch (e) { perWorker.push({ url, error: e.message }) }
  }
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
  const pids = processInfo.filter((p) => p.type === 'renderer' || p.type === 'GPU').map((p) => [p.type, p.id])
  const rssOf = new Map((spawnSync('ps', ['-o', 'pid=,rss=', '-p', pids.map(([, id]) => id).join(',')], { encoding: 'utf8' }).stdout ?? '').trim().split('\n').filter(Boolean).map((l) => l.trim().split(/\s+/).map(Number)))
  const rss = {}
  for (const [type, id] of pids) rss[type] = mb((rss[type] ? rss[type] * 1048576 : 0) + (rssOf.get(id) ?? 0) * 1024)
  const end = Date.now() - t0
  const result = {
    path, mbit, latency, at: new Date().toISOString(),
    times: { firstFrameMs: since(marks.first), firstPictureMs: since(marks.near), boardsMs: since(marks.boards) },
    wire: { toFirstPicture: until(since(marks.near)), toBoards: marks.boards ? until(Math.max(since(marks.near), since(marks.boards))) : null, settled: until(end) },
    kindsSettled: kinds(end),
    world,
    memory: {
      jsHeapPageMB: mb(heap.usedSize),
      jsHeapWorkersMB: mb(perWorker.reduce((n, w) => n + (w.heap ?? 0), 0)),
      wasmPageMB: mb(inPage.wasm.reduce((a, b) => a + b, 0)),
      wasmWorkersMB: mb(perWorker.reduce((n, w) => n + (w.wasm ?? 0), 0)),
      workers: perWorker.map((w) => `${w.url}: heap ${mb(w.heap ?? 0)} wasm ${mb(w.wasm ?? 0)}`),
      gpuBuffersMB: mb(inPage.gpu.bufferBytes), gpuTexturesMB: mb(inPage.gpu.textureBytes), gpuCount: inPage.gpu.buffers + inPage.gpu.textures,
      canvasMB: mb(inPage.canvasBytes), gpuTop: inPage.top, rssMB: rss, domNodes: inPage.nodes,
    },
    notFound: log.filter((l) => l.status === 404).map((l) => l.path),
    errors,
  }
  if (shot) await page.screenshot({ path: shot })
  console.log(JSON.stringify(result, null, 2))
  if (json) writeFileSync(json, JSON.stringify({ ...result, log }, null, 2))
} finally {
  cdp?.close()
  await browser.close().catch(() => {})
  server.close()
  release()
  writeFileSync(brAt, JSON.stringify(Object.fromEntries(brSize)))
}

async function connect(port) {
  let version = null
  for (let i = 0; i < 100 && !version; i++) version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json(), () => null) ?? (await new Promise((r) => setTimeout(r, 100)), null)
  if (!version) throw Error('Chrome did not open its debugging port')
  const ws = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(Error('no CDP')) })
  let n = 0
  const waiting = new Map(), heard = new Set()
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id) { const w = waiting.get(msg.id); waiting.delete(msg.id); if (w) msg.error ? w.fail(Error(`${w.method}: ${msg.error.message}`)) : w.ok(msg.result) } else for (const h of heard) h(msg) }
  const send = (method, params = {}, sessionId) => new Promise((ok, fail) => { const id = ++n; waiting.set(id, { ok, fail, method }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); setTimeout(() => { if (waiting.delete(id)) fail(Error(`${method}: no answer`)) }, 15_000) })
  return { send, on: (h) => heard.add(h), close: () => ws.close() }
}
