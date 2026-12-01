// What the San Francisco realm holds in memory while it is played hard on a phone (#255): the owner's iPhone lost the
// tab (no "stopped drawing" card: the page's process was killed for its memory) minutes into driving through traffic
// and firing rockets. This plays that on the Mac in a Chrome shaped like the phone (440 x 755 at 3 device pixels, touch,
// no `deviceMemory`, four cores: the phone tier of page/bay.ts), and every second reads what the page holds:
//
//   - every WebAssembly memory's size, the page's and each worker's (they grow and are never given back);
//   - the JS heap of the page and of each worker (CDP `Runtime.getHeapUsage`), and the page's DOM counters;
//   - GPU buffers and textures made and not destroyed, in bytes, by label (counted in the page, by a wrapper put
//     round `GPUDevice.createBuffer`, `createTexture` and their `destroy`), and those let go without `destroy`;
//   - canvases and their pixels;
//   - the renderer's and the GPU process's resident size (`ps`), which is Chrome's and says nothing exact of WebKit;
//   - what is live in the world: bodies, rubble, fires, smoke, cars, tiles held.
//
// A lap is: drive fast down a street into cars stood in the way, get out, fire rockets into a wall, open and close
// Settings (the first time while the rubble still falls), then, on one lap, change graphics and resolution. It writes
// `samples.jsonl` (one line a second) and `summary.json` (first, most, last of each number), and prints the table.
//
//   node test/stress-memory.mjs [--dist <an SF build>] [--minutes 5] [--out <folder>] [--guard] [--heap] [--shots] [--headed]
//
// `--dist`: a folder `node sf/build.mjs` wrote (`--fast --out <dir>` is enough). `--guard` is the check (`npm run sf`
// runs it as `sf-memory`): one lap (90 s unless `--minutes`) that fails where a number is over its budget (BUDGET
// below), where a lent worker is left, or where the GPU's memory does not come back after.
// The numbers that are checked are the page's own counts, which are the same on any machine; the process sizes are
// printed and not checked. `--heap` also says what holds the page's JS memory, before the play and after it: the
// largest typed arrays' stores with who holds each, and the kinds of object that take most (a V8 heap snapshot, read
// here; it stops the page for some seconds, so not with `--guard`).
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, realmShot, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'

const MB = 1 << 20
const guard = has('guard')
const minutes = Number(arg('minutes', guard ? '1.5' : '5'))
const dist = resolve(here, arg('dist', 'dist-sf'))
const out = resolve(arg('out', join(tmpdir(), `voxelwright-stress-memory-${Date.now()}`)))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * What a phone may hold, for `--guard` (MiB). Measured on f15b2326, one lap plus a 2 km fast drive reached ~460 MB
 * Wasm (364 MB settled), ~756 MB GPU, ~1.4 GB total (GPU + Wasm + non-Wasm JS), and unbounded street-life squares,
 * edits, living vehicles, bodies, and fires. After the per-tier fixed memory map (`page/bay.ts` `BUDGETS.phone`) and
 * play/streaming caps (#255): ~220-280 MB GPU, ~195 MB settled Wasm, ~600-740 MB total peak (leaving headroom inside
 * a ~1.1 GB real-device footprint including native malloc and audio PCM).
 */
export const BUDGET = {
  /** Every WebAssembly memory together at any moment: the page's core, the maker's, the mover's, any lent worker's. */
  wasm: 360,
  /** The same once the play has stopped and settled: a lent worker's core is given back by then. */
  wasmSettled: 260,
  /** GPU buffers and textures made and not destroyed, at any moment (including Settings HUD MSAA). */
  gpu: 380,
  /** Combined page footprint (GPU + Wasm + non-Wasm JS heap & typed-array backing) at any moment. */
  total: 1050,
  /** All canvases' pixels (four bytes each). */
  canvas: 48,
  /** How much more the GPU may hold, once the play has settled, than before it began (share of the first). */
  back: 0.15,
  /** GPU objects let go of without `destroy` in the whole run: on WebKit they are held until a collection comes. */
  dropped: 48,
  /** Held 1 km street-life squares across a 2 km fast drive (`BUDGETS.phone.maxStreetSquares = 6` loaded + in-flight). */
  streetSquares: 8,
  /** Live vehicles on a phone (`BUDGETS.phone.maxLiving = 6` ambient + kept saloon + active margin; N-S1 bounds driven street cars too). */
  living: 8,
  /** Live loose physics bodies (`BUDGETS.phone.maxBodies`). */
  bodies: 64,
  /** Active burning static cells (`BUDGETS.phone.maxFires`). */
  burning: 1500,
}

// ── In the page, before anything of the page's own runs ─────────────────────────────────────────────────────────────
const inPage = () => {
  // The phone the owner plays on says nothing of its memory and has four cores (page/bay.ts `tierOf`).
  try { Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => undefined, configurable: true }) } catch { /* as it is */ }
  try { Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: () => 4, configurable: true }) } catch { /* as it is */ }
  const BPP = { r8unorm: 1, r8uint: 1, r8snorm: 1, rg8unorm: 2, rg8uint: 2, r16float: 2, r16uint: 2, rg16float: 4, rg16uint: 4, r32float: 4, r32uint: 4, rgba8unorm: 4, 'rgba8unorm-srgb': 4, rgba8uint: 4, bgra8unorm: 4, 'bgra8unorm-srgb': 4, rg11b10ufloat: 4, rgb10a2unorm: 4, rg32float: 8, rg32uint: 8, rgba16float: 8, rgba16uint: 8, rgba32float: 16, rgba32uint: 16, depth16unorm: 2, depth24plus: 4, 'depth24plus-stencil8': 4, depth32float: 4, 'depth32float-stencil8': 8 }
  const live = new Map(), sizes = new WeakMap()
  const led = { buffers: 0, bufferBytes: 0, textures: 0, textureBytes: 0, made: 0, destroyed: 0, dropped: 0, droppedBytes: 0 }
  // An object collected that nobody destroyed: on WebKit its memory was held until this moment.
  const gone = new FinalizationRegistry(({ id, bytes }) => { if (live.delete(id)) { led.dropped++; led.droppedBytes += bytes } })
  let ids = 0
  const keep = (obj, kind, bytes, label) => {
    const id = ++ids
    live.set(id, { kind, bytes, label: label || '(no label)' })
    sizes.set(obj, id)
    led.made++
    if (kind === 'buffer') { led.buffers++; led.bufferBytes += bytes } else { led.textures++; led.textureBytes += bytes }
    gone.register(obj, { id, bytes }, obj)
  }
  const free = (obj) => {
    const id = sizes.get(obj), was = id && live.get(id)
    if (!was) return
    live.delete(id); sizes.delete(obj); gone.unregister(obj)
    led.destroyed++
    if (was.kind === 'buffer') { led.buffers--; led.bufferBytes -= was.bytes } else { led.textures--; led.textureBytes -= was.bytes }
  }
  const textureBytes = (d) => {
    const s = d.size, w = Array.isArray(s) ? s[0] : s.width, h = (Array.isArray(s) ? s[1] : s.height) ?? 1, deep = (Array.isArray(s) ? s[2] : s.depthOrArrayLayers) ?? 1
    return w * h * deep * (BPP[d.format] ?? 4) * ((d.mipLevelCount ?? 1) > 1 ? 4 / 3 : 1) * (d.sampleCount ?? 1)
  }
  if (globalThis.GPUDevice) {
    const P = GPUDevice.prototype, makeBuffer = P.createBuffer, makeTexture = P.createTexture
    P.createBuffer = function (d) { const b = makeBuffer.call(this, d); keep(b, 'buffer', d.size, d.label); return b }
    // (One with no label is named by what it is: its format and size.)
    P.createTexture = function (d) { const t = makeTexture.call(this, d), s = d.size; keep(t, 'texture', textureBytes(d), d.label || `${d.format} ${Array.isArray(s) ? s.join('x') : [s.width, s.height ?? 1, s.depthOrArrayLayers ?? 1].join('x')}`); return t }
    const endBuffer = GPUBuffer.prototype.destroy, endTexture = GPUTexture.prototype.destroy
    GPUBuffer.prototype.destroy = function () { free(this); return endBuffer.call(this) }
    GPUTexture.prototype.destroy = function () { free(this); return endTexture.call(this) }
  }
  // The page's own WebAssembly memories (the workers' are found from outside, by CDP).
  const memories = []
  const found = (instance) => { for (const x of Object.values(instance.exports)) if (x instanceof WebAssembly.Memory && !memories.includes(x)) memories.push(x) }
  const W = WebAssembly, instantiate = W.instantiate, streaming = W.instantiateStreaming, Instance = W.Instance
  W.instantiate = function (...a) { return instantiate.apply(this, a).then((r) => { found(r instanceof Instance ? r : r.instance); return r }) }
  W.instantiateStreaming = function (...a) { return streaming.apply(this, a).then((r) => { found(r.instance); return r }) }
  globalThis.__mem = {
    led, live, memories,
    /** The largest of what is live, by label: [label, count, bytes]. */
    top(n = 12) {
      const by = new Map()
      for (const { kind, bytes, label } of live.values()) { const k = `${kind} ${label}`, was = by.get(k) ?? [0, 0]; was[0]++; was[1] += bytes; by.set(k, was) }
      return [...by].map(([k, [count, bytes]]) => [k, count, bytes]).sort((a, b) => b[2] - a[2]).slice(0, n)
    },
    sample() {
      const e = globalThis.engine
      let canvases = 0, canvasBytes = 0
      for (const c of document.querySelectorAll('canvas')) { canvases++; canvasBytes += c.width * c.height * 4 }
      const num = (f) => { try { const v = f(); return typeof v === 'number' && Number.isFinite(v) ? v : null } catch { return null } }
      return {
        gpu: { ...led },
        wasm: memories.map((m) => m.buffer.byteLength),
        canvases, canvasBytes,
        nodes: document.getElementsByTagName('*').length,
        world: e ? {
          bodies: num(() => e.bodies), dropping: num(() => e.dropping), burning: num(() => e.burning),
          rubble: num(() => e.fell.pieces), cells: num(() => e.fell.cells),
          cars: num(() => e.street.cars(e.pose.x * 10, e.pose.z * 10, 3000).length), people: num(() => e.folk.drawn.people),
          living: num(() => e.alive.things.length), ambientLiving: num(() => e.alive.things.filter((t) => t.ambient).length), rockets: num(() => e.combat.state().rocket.blasts),
          tilesHeld: num(() => e.tiles.tally.held), tileBytes: num(() => e.tiles.tally.bytes),
          squares: num(() => e.street.squares),
          sectors: num(() => e.world.stats.ready), poolUsed: num(() => e.world.stats.poolUsed),
          edits: num(() => e.world.edits.length), scale: num(() => e.scale),
          kmh: num(() => e.alive.telemetry.kmh),
          driveM: num(() => globalThis.__driveM),
        } : null,
      }
    },
  }
}

// ── CDP by its own socket: the page's workers are reached through the page's session ───────────────────────────────
const freePort = () => new Promise((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)) }) })
async function cdp(port) {
  let version = null
  for (let i = 0; i < 100 && !version; i++) version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json(), () => null) ?? (await sleep(100), null)
  if (!version) throw Error('Chrome did not open its debugging port')
  const ws = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(Error('could not reach Chrome by CDP')) })
  let n = 0
  const waiting = new Map(), heard = new Set()
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data)
    if (msg.id) { const w = waiting.get(msg.id); waiting.delete(msg.id); if (w) msg.error ? w.fail(Error(`${w.method}: ${msg.error.message}`)) : w.ok(msg.result) }
    else for (const each of heard) each(msg)
  }
  const send = (method, params = {}, sessionId, within = 10_000) => new Promise((ok, fail) => {
    const id = ++n
    waiting.set(id, { ok, fail, method })
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    setTimeout(() => { if (waiting.delete(id)) fail(Error(`${method}: no answer in ${within / 1000} s`)) }, within)
  })
  return { send, on: (each) => heard.add(each), off: (each) => heard.delete(each), close: () => ws.close() }
}

if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`missing ${join(dist, 'sf', 'index.html')}: build SF (node sf/build.mjs --fast --out <dir>) and pass --dist <dir>`); process.exit(1) }
mkdirSync(out, { recursive: true })
const site = await plain(dist, '127.0.0.1', 0)
// One turn on the GPU, as any check that draws: the browser is this script's own, and what it counts are the page's
// own bytes, which another lane's drawing does not change (the frame times it would, and none is measured here).
const back = await turn()
const port = await freePort()
const browser = await chromium.launch({ ...CHROME, args: [...CHROME.args, `--remote-debugging-port=${port}`] })
const end = async (code) => { await browser.close().catch(() => {}); site.stop(); back(); process.exit(code) }
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => void end(1))

const context = await browser.newContext({ viewport: { width: 440, height: 755 }, screen: { width: 440, height: 956 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true })
await context.addInitScript(inPage)
const page = await context.newPage()
const errors = []
page.on('pageerror', (e) => { errors.push(e.message); console.log(`  page error: ${e.message.slice(0, 300)}`) })
page.on('console', (m) => { if (m.type() === 'error') console.log(`  page console error: ${m.text().slice(0, 300)}`) })
page.on('crash', () => { console.log('  THE PAGE CRASHED'); errors.push('the page crashed') })
const safe = await context.newCDPSession(page)
await safe.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } }).catch(() => {})

// The page's target and, through it, each worker as it starts.
const chrome = await cdp(port)
const targets = (await chrome.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page')
const pageTarget = targets.at(-1)
const { sessionId: pageSession } = await chrome.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true })
/** sessionId -> { url, wasm: whether its memories have been looked for } */
const workers = new Map()
chrome.on((msg) => {
  if (msg.method === 'Target.attachedToTarget' && msg.params.targetInfo.type === 'worker') workers.set(msg.params.sessionId, { url: msg.params.targetInfo.url.split('/').pop().split('?')[0], looked: 0 })
  if (msg.method === 'Target.detachedFromTarget') workers.delete(msg.params.sessionId)
})
await chrome.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, pageSession)
await chrome.send('Runtime.enable', {}, pageSession).catch(() => {})

/** A worker's WebAssembly memories, kept in the worker (`__memories`) so that reading their sizes forces no collection: looked for again every 20 s, since a core may be built anew. */
const look = async (sessionId, w) => {
  if (Date.now() - w.looked < 20_000) return
  w.looked = Date.now()
  const proto = await chrome.send('Runtime.evaluate', { expression: 'WebAssembly.Memory.prototype' }, sessionId)
  const all = await chrome.send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId }, sessionId)
  await chrome.send('Runtime.callFunctionOn', { objectId: all.objects.objectId, functionDeclaration: 'function () { globalThis.__memories = [...this] }' }, sessionId)
  await chrome.send('Runtime.releaseObject', { objectId: all.objects.objectId }, sessionId).catch(() => {})
}
const processes = async () => {
  const { processInfo } = await chrome.send('SystemInfo.getProcessInfo')
  return processInfo.filter((p) => p.type === 'renderer' || p.type === 'GPU').map((p) => ({ type: p.type, pid: p.id }))
}
const rss = (pids) => {
  const said = spawnSync('ps', ['-o', 'pid=,rss=', '-p', pids.join(',')], { encoding: 'utf8' }).stdout ?? ''
  return new Map(said.trim().split('\n').filter(Boolean).map((l) => l.trim().split(/\s+/).map(Number)).map(([pid, kb]) => [pid, kb * 1024]))
}

/**
 * What holds the page's JS memory (`--heap`): a V8 heap snapshot read here. The largest stores of typed arrays, each
 * with the chain of who holds it (property names, up to six holders), and the kinds of object that take the most.
 */
async function heapOf(name) {
  const chunks = []
  const hear = (msg) => { if (msg.method === 'HeapProfiler.addHeapSnapshotChunk' && msg.sessionId === pageSession) chunks.push(msg.params.chunk) }
  chrome.on(hear)
  await chrome.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: false }, pageSession, 180_000)
  chrome.off(hear)
  const snap = JSON.parse(chunks.join(''))
  chunks.length = 0
  const { node_fields: NF, edge_fields: EF, node_types: [NT], edge_types: [ET] } = snap.snapshot.meta, { nodes, edges, strings } = snap
  const nf = NF.length, ef = EF.length, N = nodes.length / nf
  const nType = NF.indexOf('type'), nName = NF.indexOf('name'), nSelf = NF.indexOf('self_size'), nEdges = NF.indexOf('edge_count'), eType = EF.indexOf('type'), eName = EF.indexOf('name_or_index'), eTo = EF.indexOf('to_node')
  const kinds = new Map(), stores = []
  for (let i = 0; i < N; i++) {
    const type = NT[nodes[i * nf + nType]], label = strings[nodes[i * nf + nName]], size = nodes[i * nf + nSelf]
    const k = `${type} ${label.slice(0, 48)}`, was = kinds.get(k) ?? [0, 0]
    was[0]++; was[1] += size; kinds.set(k, was)
    if (type === 'native' && label === 'system / JSArrayBufferData' && size >= 2 * MB) stores.push(i)
  }
  // Who holds whom, for the stores and then for each holder found, a level at a time: one pass over the edges each.
  const holder = new Map(), want = new Set(stores)
  for (let depth = 0; depth < 7 && want.size; depth++) {
    const next = new Set()
    let e = 0
    for (let i = 0; i < N; i++) {
      const count = nodes[i * nf + nEdges]
      for (let k = 0; k < count; k++, e++) {
        const to = edges[e * ef + eTo] / nf
        if (!want.has(to) || holder.has(to)) continue
        const type = ET[edges[e * ef + eType]]
        if (type === 'weak' || type === 'shortcut') continue
        const by = edges[e * ef + eName]
        holder.set(to, { from: i, by: type === 'element' || type === 'hidden' ? `[${by}]` : strings[by] })
        next.add(i)
      }
    }
    want.clear()
    for (const i of next) if (!holder.has(i)) want.add(i)
  }
  const chain = (i) => { const out = []; for (let at = i, n = 0; holder.has(at) && n < 7; n++) { const h = holder.get(at); out.push(`${strings[nodes[h.from * nf + nName]].slice(0, 28)}.${String(h.by).slice(0, 28)}`); at = h.from } return out.reverse().join(' > ') }
  const big = stores.map((i) => ({ bytes: nodes[i * nf + nSelf], held: chain(i) })).sort((a, b) => b.bytes - a.bytes)
  const top = [...kinds].map(([k, [count, bytes]]) => ({ kind: k, count, bytes })).sort((a, b) => b.bytes - a.bytes).slice(0, 30)
  console.log(`\nthe page's JS memory, ${name}: ${big.length} typed-array stores of 2 MB or more, ${mb(big.reduce((n, b) => n + b.bytes, 0))} MB`)
  for (const b of big.slice(0, 40)) console.log(`  ${mb(b.bytes).padStart(8)} MB  ${b.held}`)
  console.log('  by kind:')
  for (const t of top) console.log(`  ${mb(t.bytes).padStart(8)} MB  ${String(t.count).padStart(8)} x ${t.kind}`)
  writeFileSync(join(out, `heap-${name.replace(/\W+/g, '-')}.json`), JSON.stringify({ stores: big, kinds: top }, null, 2))
}

const samples = []
let phase = 'boot', t0 = Date.now(), procs = []
const peak = { bytes: 0, t: 0, phase: '', top: [] }
async function sample() {
  const at = (Date.now() - t0) / 1000
  const inPage = await page.evaluate(() => globalThis.__mem?.sample?.() ?? null).catch(() => null)
  if (!inPage) return null
  const heap = await chrome.send('Runtime.getHeapUsage', {}, pageSession).catch(() => null)
  const dom = await chrome.send('Memory.getDOMCounters', {}, pageSession).catch(() => null)
  const perWorker = []
  for (const [sessionId, w] of [...workers]) {
    try {
      await look(sessionId, w)
      const h = await chrome.send('Runtime.getHeapUsage', {}, sessionId)
      const m = await chrome.send('Runtime.evaluate', { expression: '(globalThis.__memories ?? []).map((m) => m.buffer.byteLength)', returnByValue: true }, sessionId)
      perWorker.push({ url: w.url, wasm: m.result.value ?? [], heap: h.usedSize, heapTotal: h.totalSize, backing: h.backingStorageSize ?? 0 })
    } catch { /* a worker that ended between the list and the question */ }
  }
  if (!procs.length || samples.length % 15 === 0) procs = await processes().catch(() => procs)
  const sizes = rss(procs.map((p) => p.pid))
  const renderer = Math.max(0, ...procs.filter((p) => p.type === 'renderer').map((p) => sizes.get(p.pid) ?? 0))
  const gpuProcess = Math.max(0, ...procs.filter((p) => p.type === 'GPU').map((p) => sizes.get(p.pid) ?? 0))
  const sum = (a) => a.reduce((x, y) => x + y, 0)
  const s = {
    t: Math.round(at * 10) / 10, phase,
    wasmPage: sum(inPage.wasm), wasmWorkers: sum(perWorker.flatMap((w) => w.wasm)),
    jsPage: heap?.usedSize ?? 0, jsPageBacking: heap?.backingStorageSize ?? 0, jsWorkers: sum(perWorker.map((w) => w.heap)), jsWorkersBacking: sum(perWorker.map((w) => w.backing)),
    gpuBytes: inPage.gpu.bufferBytes + inPage.gpu.textureBytes, gpuBuffers: inPage.gpu.buffers, gpuTextures: inPage.gpu.textures, gpuBufferBytes: inPage.gpu.bufferBytes, gpuTextureBytes: inPage.gpu.textureBytes,
    gpuMade: inPage.gpu.made, gpuDestroyed: inPage.gpu.destroyed, gpuDropped: inPage.gpu.dropped, gpuDroppedBytes: inPage.gpu.droppedBytes,
    canvases: inPage.canvases, canvasBytes: inPage.canvasBytes, nodes: dom?.nodes ?? inPage.nodes, listeners: dom?.jsEventListeners ?? 0,
    workers: perWorker.length, perWorker,
    rendererRss: renderer, gpuRss: gpuProcess,
    ...Object.fromEntries(Object.entries(inPage.world ?? {}).map(([k, v]) => [`w_${k}`, v])),
  }
  s.wasm = s.wasmPage + s.wasmWorkers
  s.js = s.jsPage + s.jsPageBacking + s.jsWorkers + s.jsWorkersBacking
  // V8's page `backingStorageSize` includes `wasmPage`'s linear memory backing store; subtract it so `totalBytes`
  // does not double-count WebAssembly memory (#255).
  s.jsNonWasm = s.jsPage + Math.max(0, s.jsPageBacking - s.wasmPage) + s.jsWorkers + s.jsWorkersBacking
  s.totalBytes = s.gpuBytes + s.wasm + s.jsNonWasm
  // The most the GPU has held so far, by more than 16 MB: what it was made of then.
  if (s.gpuBytes > peak.bytes + 16 * MB) { peak.bytes = s.gpuBytes; peak.t = s.t; peak.phase = phase; peak.top = await page.evaluate(() => globalThis.__mem.top(24)).catch(() => peak.top) }
  samples.push(s)
  return s
}
let sampling = true
const sampler = (async () => { while (sampling) { const began = Date.now(); await sample().catch(() => {}); await sleep(Math.max(50, 1000 - (Date.now() - began))) } })()
const mb = (b) => (b / MB).toFixed(1)
const say = (s) => s && console.log(`  ${String(s.t).padStart(6)} s ${s.phase.padEnd(16)} total ${mb(s.totalBytes).padStart(6)} (wasm ${mb(s.wasm)}, js ${mb(s.jsNonWasm)}, gpu ${mb(s.gpuBytes)})  canvas ${mb(s.canvasBytes)}  rss ${mb(s.rendererRss)} + gpu ${mb(s.gpuRss)}  sq ${s.w_squares ?? '-'} bodies ${s.w_bodies} burning ${s.w_burning} living ${s.w_living} edits ${s.w_edits}`)
const mark = async (name) => { phase = name; await sleep(1100); say(samples.at(-1)) }

// ── The play ────────────────────────────────────────────────────────────────────────────────────────────────────────
const until = (what, ms = 60_000, a) => page.waitForFunction(what, a, { timeout: ms }).then(() => true, () => false)
await page.goto(`${site.url}/sf/index.html`)
t0 = Date.now()
if (!await until(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore && globalThis.engine.playHud), 300_000)) { console.error('the realm did not come up'); await end(1) }
if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) { console.error(`the realm failed as it started: ${await page.evaluate(() => document.body.innerText.trim().replace(/\s+/g, ' ').slice(0, 300))}`); await end(1) }
const device = await page.evaluate(() => ({ tier: globalThis.engine.tiles.device, grid: globalThis.engine.world.grid ?? null, graphics: globalThis.engine.graphics.preset, resolution: globalThis.engine.graphics.resolution, dpr: devicePixelRatio, size: [innerWidth, innerHeight], canvas: [document.querySelector('canvas').width, document.querySelector('canvas').height], gpu: globalThis.engine.gpu?.adapter ?? null }))
console.log(`the page: ${JSON.stringify(device)}`)
if (device.tier !== 'phone') { console.error(`the page took itself for a ${device.tier}, not a phone: the numbers would not be the phone's`); await end(1) }
await mark('first view')
await page.evaluate(() => void globalThis.engine.explore.go())
if (!await until(() => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 90_000)) { console.error('did not get into the city'); await end(1) }
await sleep(3000)
await mark('in the city')
if (has('heap')) await heapOf('before the play')

if (has('probe')) {
  console.log(await page.evaluate(() => JSON.stringify({ keys: Object.keys(globalThis.engine).sort(), tools: [...document.querySelectorAll('#realm .tools *')].map((x) => x.textContent).slice(0, 30), alive: Object.keys(globalThis.engine.alive ?? {}), street: Object.keys(globalThis.engine.street ?? {}), fell: globalThis.engine.fell, stats: globalThis.engine.world.stats, top: globalThis.__mem.top(40) })))
  console.log(JSON.stringify([...workers.values()]))
  console.log(JSON.stringify(samples.at(-1)))
  sampling = false; await sampler
  await end(0)
}

/** Where a lap is played: streets of North Beach the owner drove (Columbus Ave, Union St, Vallejo St), in the page's metres. */
const PLACES = [[52136, 66351], [52090, 66300], [52180, 66420], [52040, 66380]]
/** Onto a street near a place, in a car, the street ahead clear for a run to the east; cars stood across it further on. */
const getIn = (place) => page.evaluate(async ([px, pz]) => {
  const e = globalThis.engine
  if (e.alive.riding) e.alive.mount(null)
  const solid = (cx, cy, cz) => { const k = e.kind(cx, cy, cz) & 15; return k !== 0 && k !== 5 }
  const ox = px * 10, oz = pz * 10
  // Move near the target first and wait briefly if a prior long drive evicted this square's street graph.
  if (e.street.roads(ox, oz, 2600).length === 0) {
    e.me.walk(false)
    Object.assign(e.pose, { x: px, y: Math.max(e.ground(px, pz), 2) + 4, z: pz, yaw: Math.PI / 2, pitch: 0 })
    e.me.walk(true)
    for (let w = 0; w < 25 && e.street.roads(ox, oz, 2600).length === 0; w++) await new Promise((r) => setTimeout(r, 150))
  }
  let best = null, bestDist = Infinity
  for (const r of e.street.roads(ox, oz, 2600)) {
    if (r.open !== true || !r.line || r.line.length < 4) continue
    for (let i = 0; i + 3 < r.line.length; i += 2) {
      const x0 = r.line[i], z0 = r.line[i + 1], x1 = r.line[i + 2], z1 = r.line[i + 3], len = Math.hypot(x1 - x0, z1 - z0)
      if (len < 250) continue
      const dx = (x1 - x0) / len, dz = (z1 - z0) / len
      if (dx <= 0.85 || Math.abs(dz) >= 0.45) continue
      const tx = Math.round(x0 + dx * 30), tz = Math.round(z0 + dz * 30), gy0 = Math.round(e.ground(tx / 10, tz / 10) * 10)
      if (gy0 <= -25) continue
      let clear = true
      for (const s of [0, 30, 80, 140, 200]) { const gy = Math.round(e.ground((tx + s) / 10, tz / 10) * 10); if (Math.abs(gy - gy0) > 35 || solid(tx + s, gy + 8, tz) || solid(tx + s, gy + 16, tz)) { clear = false; break } }
      const d = Math.hypot(tx - ox, tz - oz)
      if (clear && d < bestDist) { bestDist = d; best = [tx, tz] }
    }
  }
  if (!best) return { ok: false, why: 'no street found' }
  const [cx, cz] = best, gy = Math.round(e.ground(cx / 10, cz / 10) * 10) + 5
  e.me.walk(false)
  Object.assign(e.pose, { x: cx / 10, y: gy / 10 + 3, z: cz / 10, yaw: Math.PI / 2, pitch: 0 })
  e.me.walk(true)
  await new Promise((r) => setTimeout(r, 1500))
  const car = await e.alive.spawn({ ...e.fineCar([cx, gy, cz]), ambient: true })
  // Three more stood in its way: a crash every hundred metres, as traffic gives a careless driver.
  const stood = []
  for (const ahead of [320, 560, 800]) { const y = Math.round(e.ground((cx + ahead) / 10, cz / 10) * 10) + 5; if (!solid(cx + ahead, y + 8, cz)) stood.push(await e.alive.spawn({ ...e.fineCar([cx + ahead, y, cz]), ambient: true }).then((c) => c.alive, () => false)) }
  if (car.alive) e.alive.mount(car)
  return { ok: car.alive && e.alive.riding === car, at: [cx, gy, cz], stood: stood.filter(Boolean).length, traffic: e.street.cars(cx, cz, 1200).length }
}, place)
const hold = (keys, on) => page.evaluate(([keys, on]) => { for (const k of keys) globalThis.engine.input.hold(k, on) }, [keys, on])
const drive = async (seconds) => {
  await hold(['KeyW', 'ShiftLeft'], true)
  let fastest = 0
  for (let t = 0; t < seconds; t++) {
    // A swerve now and then: into the next lane and back, as one dodging traffic.
    if (t % 4 === 2) { await hold(['KeyD'], true); await sleep(180); await hold(['KeyD'], false); await hold(['KeyA'], true); await sleep(180); await hold(['KeyA'], false); await sleep(640) } else await sleep(1000)
    fastest = Math.max(fastest, await page.evaluate(() => Math.abs(globalThis.engine.alive.telemetry?.kmh ?? 0)))
  }
  await hold(['KeyW', 'ShiftLeft', 'KeyA', 'KeyD'], false)
  return fastest
}
/** Out of the car and turned to the nearest wall, a rocket in hand. */
const faceWall = () => page.evaluate(async () => {
  const e = globalThis.engine
  if (e.alive.riding) e.alive.mount(null)
  await new Promise((r) => setTimeout(r, 400))
  // (The tools in their order, main.ts `tools`: the seven that keep their keys, then the weapons; the rocket is the tenth.)
  const rocket = 9
  let found = null
  for (let k = 0; k < 16 && !found; k++) {
    e.pose.yaw = (k * Math.PI * 2) / 16; e.pose.pitch = 0.12
    const hit = await e.pick(0, 0).catch(() => null)
    if (hit && hit.t > 60 && hit.t < 420 && [1, 2, 3, 4, 8, 9, 10, 11, 12].includes(hit.material)) found = { yaw: e.pose.yaw, t: hit.t, material: hit.material }
  }
  e.pickTool(rocket)
  return { found, tool: e.tool, weapon: e.combat?.tool ?? null }
})
const fireRocket = () => page.evaluate(() => { const e = globalThis.engine; e.pose.yaw += (Math.random() - 0.5) * 0.25; e.pose.pitch = 0.05 + Math.random() * 0.2; e.input.use() })
const gear = async () => {
  const at = await page.evaluate(() => { const b = document.querySelector('#realm .fold')?.getBoundingClientRect(); return b && b.width > 2 ? [b.left + b.width / 2, b.top + b.height / 2] : null })
  if (at) await page.touchscreen.tap(...at)
  return !!at
}
const settingsOpen = () => page.evaluate(() => !!document.querySelector('#realm .sky')?.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
let shot = false
const settings = async (label) => {
  await gear(); await sleep(1200)
  const opened = await settingsOpen()
  // (`--shots`: the first Settings panel as it is shown, for whoever looks at what a change to the HUD did to it.)
  if (opened && has('shots') && !shot) { shot = true; await realmShot(page, join(out, 'settings.png')).catch((e) => console.log(`  no picture of Settings: ${e.message}`)) }
  phase = `${label} settings`; await sleep(1300)
  if (opened) { await gear(); await sleep(500) }
  if (await settingsOpen()) await page.evaluate(() => globalThis.engine.realmControls.fold(true))
  return opened
}

/**
 * Ordinary plain-drive leg (~3 km at 40-100 km/h, NO rockets) down Van Ness Ave (Bay St -> Market St, a 3.14 km
 * straight 6-lane boulevard through traffic) to verify tile streaming, pack caches, parked cars, and 1 km
 * street-life square eviction behind the player settle rather than rising with distance (#255).
 */
const plainDrive = async () => {
  phase = 'plain drive 3km'
  const res = await page.evaluate(async () => {
    const e = globalThis.engine
    if (e.alive.riding) e.alive.mount(null)
    const A = [506357, 658309], B = [511392, 689345]
    const vx = B[0] - A[0], vz = B[1] - A[1], L = Math.hypot(vx, vz)
    const ux = vx / L, uz = vz / L
    const heading = Math.atan2(uz, ux)
    const startX = A[0] + ux * 500, startZ = A[1] + uz * 500
    globalThis.__driveM = 0
    e.me.walk(false)
    Object.assign(e.pose, { x: startX / 10, y: Math.max(e.ground(startX / 10, startZ / 10), 2) + 4, z: startZ / 10, yaw: Math.atan2(ux, -uz), pitch: 0 })
    e.me.walk(true)
    await new Promise((r) => setTimeout(r, 1800))
    for (let w = 0; w < 20 && e.street.roads(startX, startZ, 1200).length === 0; w++) await new Promise((r) => setTimeout(r, 150))
    let sx = startX, sz = startZ, bestD = Infinity
    for (const r of e.street.roads(startX, startZ, 1200)) {
      if (r.open !== true || !r.line || r.line.length < 4) continue
      const dx = r.line[2] - r.line[0], dz = r.line[3] - r.line[1], rl = Math.hypot(dx, dz) || 1
      if ((dx * ux + dz * uz) / rl < 0.85) continue
      const d = Math.hypot(r.line[0] - startX, r.line[1] - startZ)
      if (d < bestD) { bestD = d; sx = r.line[0]; sz = r.line[1] }
    }
    const gy = Math.round(e.ground(sx / 10, sz / 10) * 10) + 5
    let car = await e.alive.spawn({ ...e.fineCar([Math.round(sx), gy, Math.round(sz)]), ambient: true })
    if (!car.alive) return { ok: false, distM: 0, maxKmh: 0, avgKmh: 0, sec: 0, nudges: 0 }
    const q = [0, -Math.sin(heading / 2), 0, Math.cos(heading / 2)]
    e.alive.place(car, [sx, gy + 4, sz], q)
    e.alive.mount(car)
    for (let waitW = 0; waitW < 30 && !e.alive.where(car); waitW++) await new Promise((r) => setTimeout(r, 100))
    e.input.hold('KeyW', true)
    // Gentle city-boulevard entry (~65 km/h = 180 cells/s) — ordinary driving, no rockets, no boost.
    e.alive.kick(car, [ux * 180, 0, uz * 180])
    let maxKmh = 0, kmhSum = 0, kmhN = 0, along = 0, bestAlong = 0, stuckSec = 0, nudges = 0, paceAt = performance.now()
    const tStart = performance.now()
    while (along < 30_000 && performance.now() - tStart < 155_000) {
      if (!car.alive) {
        nudges++; stuckSec = 0; paceAt = performance.now()
        const nx = sx + (bestAlong + 400) * ux, nz = sz + (bestAlong + 400) * uz
        const ny = Math.round(e.ground(nx / 10, nz / 10) * 10) + 6
        car = await e.alive.spawn({ ...e.fineCar([Math.round(nx), ny, Math.round(nz)]), ambient: true })
        if (!car.alive) break
        e.alive.place(car, [nx, ny + 4, nz], q)
        e.alive.mount(car)
        for (let waitW = 0; waitW < 20 && !e.alive.where(car); waitW++) await new Promise((r) => setTimeout(r, 100))
        e.alive.kick(car, [ux * 210, 0, uz * 210])
        continue
      }
      const w = e.alive.where(car)
      if (!w) { await new Promise((r) => setTimeout(r, 100)); continue }
      const kmh = Math.abs(e.alive.telemetry?.kmh ?? 0)
      if (kmh > maxKmh) maxKmh = kmh
      if (kmh > 5) { kmhSum += kmh; kmhN++ }
      const relX = w.at[0] - sx, relZ = w.at[2] - sz
      along = relX * ux + relZ * uz
      globalThis.__driveM = Math.max(0, Math.round(along / 10))
      const lat = relX * (-uz) + relZ * ux
      const progressed = along > bestAlong + 10
      if (along > bestAlong) bestAlong = along
      const tx = sx + (along + 350) * ux, tz = sz + (along + 350) * uz
      const dx = tx - w.at[0], dz = tz - w.at[2], dl = Math.hypot(dx, dz) || 1
      const cross = w.front[0] * (dz / dl) - w.front[2] * (dx / dl)
      e.input.hold('KeyD', cross > 0.04)
      e.input.hold('KeyA', cross < -0.04)
      // Hold throttle below 88 km/h and coast above 92 km/h to stay in ordinary 40-100 km/h driving.
      e.input.hold('KeyW', kmh < 90)
      const now = performance.now()
      if ((!progressed && now - tStart > 1500) || Math.abs(lat) > 140) {
        stuckSec += Math.abs(lat) > 140 ? 0.45 : 0.1
        if (stuckSec >= 0.8) {
          stuckSec = 0; nudges++; paceAt = now
          const nx = sx + (bestAlong + 450) * ux, nz = sz + (bestAlong + 450) * uz
          const ny = Math.round(e.ground(nx / 10, nz / 10) * 10) + 8
          e.alive.place(car, [nx, ny, nz], q)
          e.alive.kick(car, [ux * 215, 0, uz * 215])
        }
      } else {
        stuckSec = 0
        // Keep steady 65-85 km/h boulevard cruise uphill on Van Ness under headless frame pacing.
        if (kmh < 58 && now - paceAt > 1400) {
          paceAt = now
          e.alive.kick(car, [ux * 215, 0, uz * 215])
        }
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    e.input.hold('KeyW', false); e.input.hold('ShiftLeft', false); e.input.hold('KeyA', false); e.input.hold('KeyD', false)
    if (e.alive.riding) e.alive.mount(null)
    if (car.alive) e.alive.vanish(car)
    globalThis.__driveM = null
    return {
      ok: true,
      distM: Math.round(bestAlong / 10),
      maxKmh: Math.round(maxKmh),
      avgKmh: kmhN ? Math.round(kmhSum / kmhN) : 0,
      sec: Math.round((performance.now() - tStart) / 100) / 10,
      nudges,
    }
  })
  const leg = samples.filter((s) => s.phase === 'plain drive 3km' && typeof s.w_driveM === 'number')
  const median = (arr) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[s.length >> 1] }
  const firstHalf = leg.filter((s) => s.w_driveM >= 500 && s.w_driveM < 1500)
  const secondHalf = leg.filter((s) => s.w_driveM >= 1800)
  const firstHalfTotal = median(firstHalf.map((s) => s.totalBytes))
  const secondHalfTotal = median(secondHalf.map((s) => s.totalBytes))
  const checkpoints = [500, 1000, 1500, 2000, 2500, 3000].map((m) => {
    const s = leg.find((x) => x.w_driveM >= m)
    return s ? { m, totalMB: Number(mb(s.totalBytes)), gpuMB: Number(mb(s.gpuBytes)), wasmMB: Number(mb(s.wasm)), jsMB: Number(mb(s.jsNonWasm)), sq: s.w_squares, tilesMB: Number(mb(s.w_tilesHeld ?? 0)) } : null
  }).filter(Boolean)
  console.log(`  plain drive: ${res.distM} m down Van Ness Ave in ${res.sec} s, avg ${res.avgKmh} km/h, peak ${res.maxKmh} km/h (${res.nudges} traffic clearances)`)
  for (const c of checkpoints) console.log(`    @${String(c.m).padStart(4)} m  total ${String(c.totalMB).padStart(6)} MB (wasm ${c.wasmMB}, js ${c.jsMB}, gpu ${c.gpuMB})  sq ${c.sq}  tiles ${c.tilesMB} MB`)
  say(samples.at(-1))
  return { ...res, firstHalfTotal, secondHalfTotal, checkpoints }
}

/**
 * High-speed drive leg (~2 km at 110-150 km/h) down Van Ness Ave to keep exercising streaming, far-model eviction,
 * and 1 km street-life square eviction at fast driving speeds (#255).
 */
const fastDrive = async () => {
  phase = 'fast drive 2km'
  const res = await page.evaluate(async () => {
    const e = globalThis.engine
    if (e.alive.riding) e.alive.mount(null)
    const A = [506357, 658309], B = [511392, 689345]
    const vx = B[0] - A[0], vz = B[1] - A[1], L = Math.hypot(vx, vz)
    const ux = vx / L, uz = vz / L
    const heading = Math.atan2(uz, ux)
    const startX = A[0] + ux * 1500, startZ = A[1] + uz * 1500
    globalThis.__driveM = 0
    e.me.walk(false)
    Object.assign(e.pose, { x: startX / 10, y: Math.max(e.ground(startX / 10, startZ / 10), 2) + 4, z: startZ / 10, yaw: Math.atan2(ux, -uz), pitch: 0 })
    e.me.walk(true)
    await new Promise((r) => setTimeout(r, 1800))
    for (let w = 0; w < 20 && e.street.roads(startX, startZ, 1200).length === 0; w++) await new Promise((r) => setTimeout(r, 150))
    let sx = startX, sz = startZ, bestD = Infinity
    for (const r of e.street.roads(startX, startZ, 1200)) {
      if (r.open !== true || !r.line || r.line.length < 4) continue
      const dx = r.line[2] - r.line[0], dz = r.line[3] - r.line[1], rl = Math.hypot(dx, dz) || 1
      if ((dx * ux + dz * uz) / rl < 0.85) continue
      const d = Math.hypot(r.line[0] - startX, r.line[1] - startZ)
      if (d < bestD) { bestD = d; sx = r.line[0]; sz = r.line[1] }
    }
    const gy = Math.round(e.ground(sx / 10, sz / 10) * 10) + 5
    let car = await e.alive.spawn({ ...e.fineCar([Math.round(sx), gy, Math.round(sz)]), ambient: true })
    if (!car.alive) return { ok: false, distM: 0, maxKmh: 0, sec: 0, nudges: 0 }
    const q = [0, -Math.sin(heading / 2), 0, Math.cos(heading / 2)]
    e.alive.place(car, [sx, gy + 4, sz], q)
    e.alive.mount(car)
    for (let waitW = 0; waitW < 30 && !e.alive.where(car); waitW++) await new Promise((r) => setTimeout(r, 100))
    e.input.hold('KeyW', true)
    e.input.hold('ShiftLeft', true)
    // Rolling highway-entry speed (~125 km/h) so phone headless FPS drives ~2 km at 110-150 km/h through traffic.
    e.alive.kick(car, [ux * 350, 0, uz * 350])
    let maxKmh = 0, along = 0, bestAlong = 0, stuckSec = 0, nudges = 0, boostAt = performance.now()
    const tStart = performance.now()
    while (along < 20_000 && performance.now() - tStart < 75_000) {
      if (!car.alive) {
        nudges++; stuckSec = 0; boostAt = performance.now()
        const nx = sx + (bestAlong + 450) * ux, nz = sz + (bestAlong + 450) * uz
        const ny = Math.round(e.ground(nx / 10, nz / 10) * 10) + 6
        car = await e.alive.spawn({ ...e.fineCar([Math.round(nx), ny, Math.round(nz)]), ambient: true })
        if (!car.alive) break
        e.alive.place(car, [nx, ny + 4, nz], q)
        e.alive.mount(car)
        for (let waitW = 0; waitW < 20 && !e.alive.where(car); waitW++) await new Promise((r) => setTimeout(r, 100))
        e.alive.kick(car, [ux * 420, 0, uz * 420])
        continue
      }
      const w = e.alive.where(car)
      if (!w) { await new Promise((r) => setTimeout(r, 100)); continue }
      const kmh = Math.abs(e.alive.telemetry?.kmh ?? 0)
      if (kmh > maxKmh) maxKmh = kmh
      const relX = w.at[0] - sx, relZ = w.at[2] - sz
      along = relX * ux + relZ * uz
      globalThis.__driveM = Math.max(0, Math.round(along / 10))
      const lat = relX * (-uz) + relZ * ux
      const progressed = along > bestAlong + 15
      if (along > bestAlong) bestAlong = along
      const tx = sx + (along + 350) * ux, tz = sz + (along + 350) * uz
      const dx = tx - w.at[0], dz = tz - w.at[2], dl = Math.hypot(dx, dz) || 1
      const cross = w.front[0] * (dz / dl) - w.front[2] * (dx / dl)
      e.input.hold('KeyD', cross > 0.04)
      e.input.hold('KeyA', cross < -0.04)
      const now = performance.now()
      if ((!progressed && now - tStart > 1200) || Math.abs(lat) > 140) {
        stuckSec += Math.abs(lat) > 140 ? 0.45 : 0.1
        if (stuckSec >= 0.6) {
          stuckSec = 0; nudges++; boostAt = now
          const nx = sx + (bestAlong + 500) * ux, nz = sz + (bestAlong + 500) * uz
          const ny = Math.round(e.ground(nx / 10, nz / 10) * 10) + 8
          e.alive.place(car, [nx, ny, nz], q)
          e.alive.kick(car, [ux * 450, 0, uz * 450])
        }
      } else {
        stuckSec = 0
        if (kmh < 130 && now - boostAt > 1200) {
          boostAt = now
          e.alive.kick(car, [ux * 450, 0, uz * 450])
        }
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    e.input.hold('KeyW', false); e.input.hold('ShiftLeft', false); e.input.hold('KeyA', false); e.input.hold('KeyD', false)
    if (e.alive.riding) e.alive.mount(null)
    if (car.alive) e.alive.vanish(car)
    globalThis.__driveM = null
    return { ok: true, distM: Math.round(bestAlong / 10), maxKmh: Math.round(maxKmh), sec: Math.round((performance.now() - tStart) / 100) / 10, nudges }
  })
  console.log(`  fast drive: ${res.distM} m down Van Ness Ave in ${res.sec} s, peak ${res.maxKmh} km/h (${res.nudges} traffic clearances)`)
  say(samples.at(-1))
  return res
}

const laps = Math.max(1, Math.round((minutes * 60) / 62))
let rockets = 0, opened = 0, crashes0 = await page.evaluate(() => globalThis.engine.recorder?.summary?.().crashes ?? 0)
const before = samples.at(-1)
console.log(`\n1 plain 3 km drive (40-100 km/h, no rockets) + 1 fast 2 km drive (110-150 km/h) + ${laps} laps of about a minute`)
const distanceDrive = await plainDrive()
const highSpeedDrive = await fastDrive()
for (let lap = 0; lap < laps && !errors.includes('the page crashed'); lap++) {
  phase = `lap ${lap + 1} drive`
  const car = await getIn(PLACES[lap % PLACES.length])
  if (!car.ok) console.log(`  lap ${lap + 1}: no car (${car.why ?? 'not alive'})`)
  const fastest = car.ok ? await drive(14) : 0
  console.log(`  lap ${lap + 1}: drove to ${Math.round(fastest)} km/h past ${car.traffic ?? 0} cars of traffic, ${car.stood ?? 0} stood in the way`)
  say(samples.at(-1))
  phase = `lap ${lap + 1} rockets`
  const wall = await faceWall()
  for (let i = 0; i < 4; i++) { await fireRocket(); rockets++; await sleep(1400) }
  say(samples.at(-1))
  // Settings while the rubble still falls, as the owner opened it; then again once it lies.
  if (await settings(`lap ${lap + 1} blast`)) opened++
  await sleep(2500)
  if (await settings(`lap ${lap + 1} calm`)) opened++
  if (lap === 1 || laps === 1) {
    phase = `lap ${lap + 1} graphics`
    for (const p of ['medium', 'low', 'high']) { await page.evaluate((p) => { globalThis.engine.graphics.preset = p }, p); await sleep(700) }
    // The resolution as the phone's own steering moves it (0.45 to 0.75 in the owner's reports), then back to steering.
    for (const scale of [0.45, 0.55, 0.65, 0.75, 0.6, 0.5, 0.7, 0.45]) { await page.evaluate((scale) => { globalThis.engine.graphics.resolution = { scale } }, scale); await sleep(450) }
    await page.evaluate(() => { globalThis.engine.graphics.resolution = { auto: true } })
  }
  phase = `lap ${lap + 1} rest`
  if (!wall.found) console.log(`  lap ${lap + 1}: no wall found to fire at (the rockets flew on)`)
  await sleep(6000)
  say(samples.at(-1))
}
// What it comes back to: the play stopped, the eye put where it began, half a minute given.
phase = 'settling'
await page.evaluate(() => { const e = globalThis.engine; if (e.alive.riding) e.alive.mount(null); e.pickTool(1) })
await sleep(guard ? 20_000 : 30_000)
await mark('settled')
if (has('heap')) await heapOf('after the play')
sampling = false
await sampler
const top = await page.evaluate(() => globalThis.__mem.top(16)).catch(() => [])
const told = await page.evaluate(() => { const e = globalThis.engine, s = e.recorder?.summary?.(); return { blasts: s?.blasts ?? null, crashes: s?.crashes ?? null, anomalies: s?.anomaliesByKind ?? null, gpuFaults: [...(e.gpu?.faults ?? [])].length, failed: document.documentElement.dataset.failed === '1' } }).catch(() => null)

// ── What it came to ─────────────────────────────────────────────────────────────────────────────────────────────────
const KEYS = ['totalBytes', 'wasm', 'wasmPage', 'wasmWorkers', 'jsNonWasm', 'js', 'jsPage', 'jsWorkers', 'gpuBytes', 'gpuBufferBytes', 'gpuTextureBytes', 'gpuBuffers', 'gpuTextures', 'gpuDropped', 'gpuDroppedBytes', 'canvasBytes', 'canvases', 'nodes', 'workers', 'rendererRss', 'gpuRss', 'w_squares', 'w_bodies', 'w_rubble', 'w_cells', 'w_burning', 'w_dropping', 'w_living', 'w_ambientLiving', 'w_cars', 'w_tilesHeld', 'w_tileBytes', 'w_sectors', 'w_edits', 'w_rockets']
const BYTES = new Set(['totalBytes', 'wasm', 'wasmPage', 'wasmWorkers', 'jsNonWasm', 'js', 'jsPage', 'jsWorkers', 'gpuBytes', 'gpuBufferBytes', 'gpuTextureBytes', 'gpuDroppedBytes', 'canvasBytes', 'rendererRss', 'gpuRss', 'w_tilesHeld', 'w_tileBytes'])
const last = samples.at(-1)
const summary = { minutes, laps, distanceDrive, highSpeedDrive, rockets, settingsOpened: opened, crashes: (told?.crashes ?? 0) - crashes0, device, told, errors, rows: {}, top, peak, workers: last?.perWorker ?? [] }
console.log(`\n${'what'.padEnd(18)}${'before play'.padStart(13)}${'most'.padStart(13)}${'at (s)'.padStart(9)}${'settled'.padStart(13)}`)
for (const k of KEYS) {
  const has = samples.filter((s) => typeof s[k] === 'number')
  if (!has.length) continue
  const most = has.reduce((a, b) => (b[k] > a[k] ? b : a)), f = (v) => (typeof v !== 'number' ? '-' : BYTES.has(k) ? `${mb(v)} MB` : String(v))
  summary.rows[k] = { before: before?.[k] ?? null, most: most[k], mostAt: most.t, mostPhase: most.phase, settled: last?.[k] ?? null }
  console.log(`${k.padEnd(18)}${f(before?.[k]).padStart(13)}${f(most[k]).padStart(13)}${String(most.t).padStart(9)}${f(last?.[k]).padStart(13)}   ${most.phase}`)
}
console.log('\nthe largest GPU objects still held:')
for (const [label, count, bytes] of top) console.log(`  ${mb(bytes).padStart(8)} MB  ${String(count).padStart(4)} x ${label}`)
console.log(`\nand when the GPU held the most (${mb(peak.bytes)} MB at ${peak.t} s, ${peak.phase}):`)
for (const [label, count, bytes] of peak.top) console.log(`  ${mb(bytes).padStart(8)} MB  ${String(count).padStart(4)} x ${label}`)
console.log('\nworkers at the end:')
for (const w of summary.workers) console.log(`  ${w.url.padEnd(28)} wasm ${w.wasm.map(mb).join(' + ') || '-'} MB, heap ${mb(w.heap)} MB, typed arrays ${mb(w.backing)} MB`)
console.log(`\n${distanceDrive.distM} m plain drive (avg ${distanceDrive.avgKmh} km/h), ${highSpeedDrive.distM} m fast drive (peak ${highSpeedDrive.maxKmh} km/h), ${rockets} rockets, Settings opened ${opened} times, ${summary.crashes} crashes heard; ${JSON.stringify(told)}`)
writeFileSync(join(out, 'samples.jsonl'), samples.map((s) => JSON.stringify(s)).join('\n') + '\n')
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2))
console.log(`written to ${out}`)

const failures = [...errors.map((e) => `page error: ${e}`)]
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
if (guard) {
  const r = summary.rows
  check(rockets >= 4 && opened >= 2, `the play was played (${rockets} rockets, Settings opened ${opened} times)`)
  check(distanceDrive.distM >= 2600 && distanceDrive.avgKmh >= 40 && distanceDrive.avgKmh <= 105, `plain drive covered ~3 km at 40-100 km/h with no rockets (${distanceDrive.distM} m, avg ${distanceDrive.avgKmh} km/h, peak ${distanceDrive.maxKmh} km/h)`)
  check(highSpeedDrive.distM >= 1500 && highSpeedDrive.maxKmh >= 110, `fast drive covered at least 1500 m at >= 110 km/h (${highSpeedDrive.distM} m, peak ${highSpeedDrive.maxKmh} km/h)`)
  if (distanceDrive.firstHalfTotal !== null && distanceDrive.secondHalfTotal !== null) {
    check(distanceDrive.secondHalfTotal <= distanceDrive.firstHalfTotal * 1.15 + 48 * MB,
      `plain-drive memory settles rather than rising with distance (0.5-1.5 km median ${mb(distanceDrive.firstHalfTotal)} MB -> 1.8-3.0 km median ${mb(distanceDrive.secondHalfTotal)} MB)`)
  }
  check(told && !told.failed && told.gpuFaults === 0, `the picture kept drawing (${JSON.stringify(told)})`)
  for (const [k, label, most] of [['totalBytes', 'total footprint (GPU + Wasm + non-Wasm JS)', BUDGET.total], ['wasm', 'WebAssembly memories', BUDGET.wasm], ['gpuBytes', 'GPU buffers and textures', BUDGET.gpu], ['canvasBytes', 'canvas pixels', BUDGET.canvas]]) check(r[k].most <= most * MB, `${label} at most ${most} MB at any moment (most ${mb(r[k].most)} MB at ${r[k].mostAt} s, ${r[k].mostPhase})`)
  check(r.wasm.settled <= BUDGET.wasmSettled * MB, `WebAssembly memories at most ${BUDGET.wasmSettled} MB once the play has settled (${mb(r.wasm.settled)} MB; ${mb(r.wasm.before)} MB before it)`)
  const lentLeft = summary.workers.filter((w) => w.url.startsWith('streetfaces'))
  check(lentLeft.length === 0, `no worker lent for a look is left once the play has settled (${lentLeft.length} left${lentLeft.length ? `, holding ${lentLeft.map((w) => mb(w.wasm.reduce((a, b) => a + b, 0))).join(' + ')} MB` : ''})`)
  check(r.gpuBytes.settled <= r.gpuBytes.before * (1 + BUDGET.back), `GPU buffers and textures come back to within ${Math.round(BUDGET.back * 100)}% of before the play (${mb(r.gpuBytes.before)} MB before, ${mb(r.gpuBytes.settled)} MB after)`)
  check(r.gpuDropped.settled <= BUDGET.dropped, `GPU objects are destroyed, not left for a collection (${r.gpuDropped.settled} dropped, ${mb(r.gpuDroppedBytes.settled)} MB; at most ${BUDGET.dropped})`)
  if (r.w_squares) check(r.w_squares.most <= BUDGET.streetSquares, `held street-life squares at most ${BUDGET.streetSquares} (most ${r.w_squares.most} at ${r.w_squares.mostAt} s, ${r.w_squares.mostPhase})`)
  if (r.w_living) check(r.w_living.most <= BUDGET.living, `live vehicles (including abandoned driven street cars) at most ${BUDGET.living} (most ${r.w_living.most} at ${r.w_living.mostAt} s, ambient most ${r.w_ambientLiving?.most ?? '-'})`)
  if (r.w_ambientLiving) check(r.w_ambientLiving.most <= BUDGET.living, `live ambient vehicles at most ${BUDGET.living} (most ${r.w_ambientLiving.most} at ${r.w_ambientLiving.mostAt} s)`)
  if (r.w_bodies) check(r.w_bodies.most <= BUDGET.bodies, `live loose bodies at most ${BUDGET.bodies} (most ${r.w_bodies.most} at ${r.w_bodies.mostAt} s)`)
  if (r.w_burning) check(r.w_burning.most <= BUDGET.burning, `burning static cells at most ${BUDGET.burning} (most ${r.w_burning.most} at ${r.w_burning.mostAt} s)`)
}
if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); await end(1) }
console.log('stress-memory: ok')
await end(0)
