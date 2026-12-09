// Shared phone-emulation harness, CDP memory sampler, per-category breakdown, distance-growth
// regression, and single-owner phone memory budget (#255).
//
// Used by:
//   - test/stress-memory.mjs   (original scripted stress & --guard)
//   - test/drive-soak.mjs      (plain driving soak across SF districts, MB/km leak guard)
//   - test/chaos-soak.mjs      (seeded random-action + 2 s burst chaos soak)
//   - test/replay-session.mjs  (Report JSON & unclean_exit crash-breadcrumb phone replay)
//
// All four report against `BUDGET` below (one owner).
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { CHROME, here, holders, shotBuffer, turn } from './kit.mjs'
import { DEFAULT_INBOX, saveSession } from '../inbox.mjs'
import { anomalySignature } from '../scan.mjs'
import { plain } from '../player/serve.mjs'
import { overlay } from './sf-overlay.mjs'

export const MB = 1 << 20
export const mb = (b) => (typeof b === 'number' && Number.isFinite(b) ? (b / MB).toFixed(1) : '-')
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Single owner of the phone memory budget (MiB, #255).
 *
 * On iOS WebKit, `com.apple.WebKit.WebContent` is killed by jetsam with `per-process-limit` at
 * exactly 2048 MiB regardless of phone RAM (proven on an iPhone18,2 / 12 GB RAM via JetsamEvent,
 * 2026-11-30), and the page's WebGPU buffers and textures are charged to WebContent.
 *
 * The page-counted total (`wasm + js + gpuBytes + canvasBytes`) must stay at or below `total`
 * (1200 MiB) to leave headroom for WebKit, Metal driver, and V8 overhead under 2048 MiB.
 * For plain driving across districts, memory must also plateau rather than climb with distance
 * (`driveGrowthPerKm`).
 */
export const BUDGET = {
  /** iOS WebKit per-tab WebContent jetsam ceiling (MiB), measured from JetsamEvent (2026-11-30). */
  iphoneHardLimit: 2048,
  /** Combined page-counted total (`wasm + js + gpuBytes + canvasBytes`) peak ceiling on a phone (MiB). */
  total: 1200,
  /** Every WebAssembly memory together at any moment: the page's core, the makers', the mover's, any lent worker's. */
  wasm: 560,
  /** The same once the play has stopped and settled: a lent worker's core is given back by then. */
  wasmSettled: 400,
  /** GPU buffers and textures made and not destroyed, at any moment. */
  gpu: 850,
  /** JS heap + typed-array backing across the page and all workers at any moment. */
  js: 450,
  /** All canvases' pixels (four bytes each). */
  canvas: 64,
  /** How much more the GPU may hold, once the play has settled, than before it began (share of the first). */
  back: 0.1,
  /** GPU objects let go of without `destroy` in the whole run: on WebKit they are held until a collection comes. */
  dropped: 64,
  /** Maximum sustained linear growth during plain driving (MiB/km after warm-up). */
  driveGrowthPerKm: {
    total: 12,
    wasm: 5,
    js: 6,
    gpu: 8,
  },
}

export const PHONE_CONTEXT = {
  viewport: { width: 440, height: 755 },
  screen: { width: 440, height: 956 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
}

export const PHONE_SAFE_INSETS = { top: 59, bottom: 34, left: 0, right: 0 }

export const BYTE_KEYS = new Set([
  'totalBytes', 'wasm', 'wasmCore', 'wasmPage', 'wasmWorkers', 'wasmMover', 'wasmMakers', 'wasmStreetfaces', 'wasmOther',
  'js', 'jsPage', 'jsPageBacking', 'jsWorkers', 'jsWorkersBacking',
  'gpuBytes', 'gpuBufferBytes', 'gpuTextureBytes', 'gpuDroppedBytes',
  'gpuTrees', 'gpuFar', 'gpuPieces', 'gpuMap', 'gpuRenderTargets', 'gpuOther',
  'canvasBytes', 'rendererRss', 'gpuRss',
  'w_tilesHeld', 'w_tileBytes', 'w_farHeldBytes', 'w_poolBytes',
  'f_packBytes', 'f_tileBytes', 'f_lifeBytes', 'f_farBytes', 'f_namesBytes',
])

export const SUMMARY_KEYS = [
  'totalBytes',
  'wasm', 'wasmCore', 'wasmPage', 'wasmWorkers', 'wasmMover', 'wasmMakers', 'wasmStreetfaces',
  'js', 'jsPage', 'jsPageBacking', 'jsWorkers', 'jsWorkersBacking',
  'gpuBytes', 'gpuBufferBytes', 'gpuTextureBytes', 'gpuBuffers', 'gpuTextures', 'gpuDropped', 'gpuDroppedBytes',
  'gpuTrees', 'gpuFar', 'gpuPieces', 'gpuMap', 'gpuRenderTargets', 'gpuOther',
  'canvasBytes', 'canvases', 'nodes', 'listeners', 'workers',
  'rendererRss', 'gpuRss',
  'w_bodies', 'w_rubble', 'w_cells', 'w_burning', 'w_dropping', 'w_living',
  'w_cars', 'w_parked', 'w_traffic', 'w_people', 'w_streetRoads', 'w_streetFaces',
  'w_tilesHeld', 'w_tileBytes', 'w_tilesFetched',
  'w_farHeld', 'w_farHeldBytes', 'w_farSections',
  'w_sectors', 'w_poolUsed', 'w_poolBytes', 'w_edits', 'w_rockets',
  'f_packs', 'f_packBytes', 'f_life', 'f_lifeBytes', 'f_tiles', 'f_far', 'f_names',
]

/** In-page init script: emulates the phone tier, wraps GPU/Wasm/fetch for read-only accounting. */
export const inPageProbe = () => {
  // The phone the owner plays on says nothing of its memory and has four cores (page/bay.ts `tierOf`).
  try { Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => undefined, configurable: true }) } catch { /* as it is */ }
  try { Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: () => 4, configurable: true }) } catch { /* as it is */ }

  const BPP = {
    r8unorm: 1, r8uint: 1, r8snorm: 1, rg8unorm: 2, rg8uint: 2, r16float: 2, r16uint: 2,
    rg16float: 4, rg16uint: 4, r32float: 4, r32uint: 4, rgba8unorm: 4, 'rgba8unorm-srgb': 4,
    rgba8uint: 4, bgra8unorm: 4, 'bgra8unorm-srgb': 4, rg11b10ufloat: 4, rgb10a2unorm: 4,
    rg32float: 8, rg32uint: 8, rgba16float: 8, rgba16uint: 8, rgba32float: 16, rgba32uint: 16,
    depth16unorm: 2, depth24plus: 4, 'depth24plus-stencil8': 4, depth32float: 4, 'depth32float-stencil8': 8,
  }
  const live = new Map(), sizes = new WeakMap()
  const led = { buffers: 0, bufferBytes: 0, textures: 0, textureBytes: 0, made: 0, destroyed: 0, dropped: 0, droppedBytes: 0 }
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
    const s = d.size
    const w = Array.isArray(s) ? s[0] : s.width
    const h = (Array.isArray(s) ? s[1] : s.height) ?? 1
    const deep = (Array.isArray(s) ? s[2] : s.depthOrArrayLayers) ?? 1
    return w * h * deep * (BPP[d.format] ?? 4) * ((d.mipLevelCount ?? 1) > 1 ? 4 / 3 : 1) * (d.sampleCount ?? 1)
  }
  if (globalThis.GPUDevice) {
    const P = GPUDevice.prototype, makeBuffer = P.createBuffer, makeTexture = P.createTexture
    P.createBuffer = function (d) { const b = makeBuffer.call(this, d); keep(b, 'buffer', d.size, d.label); return b }
    P.createTexture = function (d) {
      const t = makeTexture.call(this, d), s = d.size
      const fallback = `${d.format} ${Array.isArray(s) ? s.join('x') : [s.width, s.height ?? 1, s.depthOrArrayLayers ?? 1].join('x')}`
      keep(t, 'texture', textureBytes(d), d.label || fallback)
      return t
    }
    const endBuffer = GPUBuffer.prototype.destroy, endTexture = GPUTexture.prototype.destroy
    GPUBuffer.prototype.destroy = function () { free(this); return endBuffer.call(this) }
    GPUTexture.prototype.destroy = function () { free(this); return endTexture.call(this) }
  }

  // Page WebAssembly memories (worker memories are queried externally via CDP).
  const memories = []
  const found = (instance) => {
    for (const x of Object.values(instance.exports)) {
      if (x instanceof WebAssembly.Memory && !memories.includes(x)) memories.push(x)
    }
  }
  const W = WebAssembly, instantiate = W.instantiate, streaming = W.instantiateStreaming, Instance = W.Instance
  W.instantiate = function (...a) { return instantiate.apply(this, a).then((r) => { found(r instanceof Instance ? r : r.instance); return r }) }
  W.instantiateStreaming = function (...a) { return streaming.apply(this, a).then((r) => { found(r.instance); return r }) }

  // Passive read-only fetch observer (counts unique fetched assets and Content-Length bytes; never clones bodies).
  const fetches = {
    packs: 0, packBytes: 0,
    tiles: 0, tileBytes: 0,
    life: 0, lifeBytes: 0,
    far: 0, farBytes: 0,
    names: 0, namesBytes: 0,
  }
  const seenUrls = new Set()
  if (typeof globalThis.fetch === 'function') {
    const origFetch = globalThis.fetch.bind(globalThis)
    globalThis.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && typeof input === 'object' && 'url' in input ? String(input.url) : '')
      return origFetch(input, init).then((res) => {
        if (res && res.ok && url && !seenUrls.has(url)) {
          seenUrls.add(url)
          const len = Number(res.headers?.get?.('content-length') ?? 0) || 0
          if (/\.pack(\?|$)/i.test(url)) { fetches.packs++; fetches.packBytes += len }
          else if (/\/tiles\//i.test(url) || /\.bay(\?|$)/i.test(url)) { fetches.tiles++; fetches.tileBytes += len }
          else if (/\/life\//i.test(url)) { fetches.life++; fetches.lifeBytes += len }
          else if (/\/far\//i.test(url) || /\.far(\?|$)/i.test(url)) { fetches.far++; fetches.farBytes += len }
          else if (/\/names\//i.test(url)) { fetches.names++; fetches.namesBytes += len }
        }
        return res
      })
    }
  }

  const categorizeGpu = () => {
    const cats = { trees: 0, far: 0, pieces: 0, map: 0, renderTargets: 0, other: 0 }
    for (const { kind, bytes, label } of live.values()) {
      const l = String(label || '')
      if (/^(trees|boxes)\b/i.test(l)) cats.trees += bytes
      else if (/\bfar\b/i.test(l)) cats.far += bytes
      else if (/piece|slab|debris|car|wheel|vehicle|people|folk|crumb|track|grass|rubble|puff|billow|smoke/i.test(l)) cats.pieces += bytes
      else if (/map|minimap/i.test(l)) cats.map += bytes
      else if (kind === 'texture' || /offscreen|taa|gtao|gi|restir|froxel|cloud|shadow|sun|sky|glow|bloom|vis|beam|depth|pane|color|march/i.test(l)) cats.renderTargets += bytes
      else cats.other += bytes
    }
    return cats
  }

  globalThis.__mem = {
    led, live, memories, fetches,
    top(n = 12) {
      const by = new Map()
      for (const { kind, bytes, label } of live.values()) {
        const k = `${kind} ${label}`, was = by.get(k) ?? [0, 0]
        was[0]++; was[1] += bytes; by.set(k, was)
      }
      return [...by].map(([k, [count, bytes]]) => [k, count, bytes]).sort((a, b) => b[2] - a[2]).slice(0, n)
    },
    sample(deep = false) {
      const e = globalThis.engine
      let canvases = 0, canvasBytes = 0
      for (const c of document.querySelectorAll('canvas')) { canvases++; canvasBytes += c.width * c.height * 4 }
      const num = (f) => { try { const v = f(); return typeof v === 'number' && Number.isFinite(v) ? v : null } catch { return null } }
      let stCount = null
      try { if (e?.street?.count && e?.view) stCount = e.street.count(e.view()) } catch { /* ignore */ }
      let streetRoads = null
      if (deep && e?.street?.roads && e?.pose) {
        try { streetRoads = e.street.roads(e.pose.x * 10, e.pose.z * 10, 1e7).length } catch { /* ignore */ }
      }
      const mode = e ? (e.alive?.riding ? 'riding' : e.me?.on ? 'foot' : 'flying') : null
      return {
        gpu: { ...led },
        gpuCats: categorizeGpu(),
        wasm: memories.map((m) => m.buffer.byteLength),
        canvases, canvasBytes,
        nodes: document.getElementsByTagName('*').length,
        fetches: { ...fetches },
        mode,
        pose: e?.pose ? [e.pose.x, e.pose.y, e.pose.z] : null,
        world: e ? {
          bodies: num(() => e.bodies),
          dropping: num(() => e.dropping),
          burning: num(() => e.burning),
          rubble: num(() => e.fell.pieces),
          cells: num(() => e.fell.cells),
          cars: num(() => e.street.cars(e.pose.x * 10, e.pose.z * 10, 3000).length),
          parked: num(() => stCount?.parked),
          traffic: num(() => stCount?.traffic),
          people: num(() => e.folk.drawn.people),
          streetRoads,
          streetFaces: num(() => e.street?.debug?.faces?.length),
          living: num(() => e.alive.things.length),
          rockets: num(() => e.combat.state().rocket.blasts),
          tilesHeld: num(() => e.tiles.tally.held),
          tileBytes: num(() => e.tiles.tally.bytes),
          tilesFetched: num(() => e.tiles.tally.fetched),
          farHeld: num(() => e.far?.stats?.held),
          farHeldBytes: num(() => e.far?.stats?.heldBytes),
          farSections: num(() => e.far?.stats?.sections),
          sectors: num(() => e.world.stats.ready),
          poolUsed: num(() => e.world.stats.poolUsed),
          poolWords: num(() => e.world.stats.poolWords),
          poolBytes: num(() => (e.world.stats.poolUsed ?? 0) * 4),
          edits: num(() => e.world.edits.length),
          scale: num(() => e.scale),
          kmh: num(() => e.alive.telemetry.kmh),
        } : null,
      }
    },
  }
}

const freePort = () => new Promise((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)) })
})

async function connectCdp(port) {
  let version = null
  for (let i = 0; i < 100 && !version; i++) {
    version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json(), () => null) ?? (await sleep(100), null)
  }
  if (!version) throw Error('Chrome did not open its debugging port')
  const ws = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(Error('could not reach Chrome by CDP')) })
  let n = 0
  const waiting = new Map(), heard = new Set()
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data)
    if (msg.id) {
      const w = waiting.get(msg.id); waiting.delete(msg.id)
      if (w) msg.error ? w.fail(Error(`${w.method}: ${msg.error.message}`)) : w.ok(msg.result)
    } else {
      for (const each of heard) each(msg)
    }
  }
  const send = (method, params = {}, sessionId, within = 10_000) => new Promise((ok, fail) => {
    const id = ++n
    waiting.set(id, { ok, fail, method })
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    setTimeout(() => { if (waiting.delete(id)) fail(Error(`${method}: no answer in ${within / 1000} s`)) }, within)
  })
  return { send, on: (each) => heard.add(each), off: (each) => heard.delete(each), close: () => ws.close() }
}

function readRss(pids) {
  if (!pids.length) return new Map()
  const said = spawnSync('ps', ['-o', 'pid=,rss=', '-p', pids.join(',')], { encoding: 'utf8' }).stdout ?? ''
  return new Map(
    said.trim().split('\n').filter(Boolean)
      .map((l) => l.trim().split(/\s+/).map(Number))
      .filter(([pid, kb]) => Number.isFinite(pid) && Number.isFinite(kb))
      .map(([pid, kb]) => [pid, kb * 1024]),
  )
}

/**
 * Launches a phone-emulated Chrome session on a static SF build (or URL) with CDP worker memory
 * tracking, per-category GPU/Wasm/JS/fetch sampling, peak attribution, and a renewable GPU turn lease.
 */
export async function launchPhoneSession(options = {}) {
  const distDir = options.dist ? resolve(here, options.dist) : resolve(here, 'dist-sf')
  if (!options.url && !existsSync(join(distDir, 'sf', 'index.html'))) {
    throw new Error(`missing ${join(distDir, 'sf', 'index.html')}: build SF (node sf/build.mjs --fast --out <dir>) and pass --dist <dir>`)
  }
  const outDir = options.out ? resolve(options.out) : null
  if (outDir) mkdirSync(outDir, { recursive: true })

  const site = options.url
    ? { url: options.url, stop: () => {} }
    : options.overlay
      ? await overlay(distDir, resolve(options.code ?? here))
      : await plain(distDir, '127.0.0.1', 0)
  const releaseTurn = await turn({ maxMs: options.maxTurnMs })
  const gpuSnapshot = () => holders()
    .filter((h) => h.pid !== process.pid)
    .map((h) => ({ place: h.place, pid: h.pid, what: h.what, since: h.since ? h.since.toISOString() : null }))
  const gpuAtStart = gpuSnapshot()
  const port = await freePort()
  const browser = await chromium.launch({
    ...CHROME,
    ...(options.headed ? { headless: false } : {}),
    args: [...CHROME.args, `--remote-debugging-port=${port}`],
  })

  let closed = false
  const cleanup = async () => {
    if (closed) return
    closed = true
    await stopSampler().catch(() => {})
    try { chrome?.close() } catch { /* ignore */ }
    await browser.close().catch(() => {})
    site.stop()
    releaseTurn()
  }

  const context = await browser.newContext(PHONE_CONTEXT)
  await context.addInitScript(inPageProbe)
  for (const script of options.initScripts ?? []) {
    if (typeof script === 'function') await context.addInitScript(script)
    else if (script && typeof script.fn === 'function') await context.addInitScript(script.fn, script.arg)
  }
  const page = await context.newPage()
  const errors = []
  const consoleErrors = []
  let deviceLost518 = false

  page.on('pageerror', (e) => {
    const msg = e.message || String(e)
    errors.push(msg)
    console.log(`  page error: ${msg.slice(0, 300)}`)
    options.onPageError?.(msg)
  })
  page.on('console', (m) => {
    if (m.type() === 'error') {
      const txt = m.text()
      consoleErrors.push(txt)
      if (/Code=518|IOGPUCommandQueueErrorDomain.*518/i.test(txt)) {
        deviceLost518 = true
        console.error(`  FATAL Mac Metal Code=518 device loss detected: ${txt.slice(0, 300)}`)
      } else {
        console.log(`  page console error: ${txt.slice(0, 300)}`)
      }
      options.onConsoleError?.(txt)
    }
  })
  page.on('crash', () => {
    console.log('  THE PAGE CRASHED')
    errors.push('the page crashed')
  })

  const safe = await context.newCDPSession(page)
  await safe.send('Emulation.setSafeAreaInsetsOverride', { insets: PHONE_SAFE_INSETS }).catch(() => {})

  const chrome = await connectCdp(port)
  const targets = (await chrome.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'page')
  const pageTarget = targets.at(-1)
  const { sessionId: pageSession } = await chrome.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true })
  const workers = new Map()
  chrome.on((msg) => {
    if (msg.method === 'Target.attachedToTarget' && msg.params.targetInfo.type === 'worker') {
      workers.set(msg.params.sessionId, { url: msg.params.targetInfo.url.split('/').pop().split('?')[0], looked: 0 })
    }
    if (msg.method === 'Target.detachedFromTarget') workers.delete(msg.params.sessionId)
  })
  await chrome.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, pageSession)
  await chrome.send('Runtime.enable', {}, pageSession).catch(() => {})

  const lookWorkerWasm = async (sessionId, w) => {
    if (Date.now() - w.looked < 20_000) return
    w.looked = Date.now()
    const proto = await chrome.send('Runtime.evaluate', { expression: 'WebAssembly.Memory.prototype' }, sessionId)
    const all = await chrome.send('Runtime.queryObjects', { prototypeObjectId: proto.result.objectId }, sessionId)
    await chrome.send('Runtime.callFunctionOn', { objectId: all.objects.objectId, functionDeclaration: 'function () { globalThis.__memories = [...this] }' }, sessionId)
    await chrome.send('Runtime.releaseObject', { objectId: all.objects.objectId }, sessionId).catch(() => {})
  }
  const getProcesses = async () => {
    const { processInfo } = await chrome.send('SystemInfo.getProcessInfo')
    return processInfo.filter((p) => p.type === 'renderer' || p.type === 'GPU').map((p) => ({ type: p.type, pid: p.id }))
  }

  const samples = []
  const state = { phase: 'boot', action: 'boot', t0: Date.now(), distM: 0, lastPose: null, countTeleports: false }
  let procs = []
  let sampleIdx = 0
  let lastDeepStreetRoads = null
  const gpuPeak = { bytes: 0, t: 0, distM: 0, phase: '', action: '', top: [] }
  const peaks = {}
  const recordedAnomalies = []
  const seenAnomalyIds = new Set()
  const capturedAnomalySigs = new Set()
  const captureAnomalies = Boolean(options.captureAnomalies)
  const maxAnomalyCaptures = Number(options.maxAnomalyCaptures ?? 24)
  let anomalyCaptures = 0
  const gpuPeersSeen = new Map()
  for (const peer of gpuAtStart) gpuPeersSeen.set(`${peer.pid}:${peer.what}`, peer)

  const recordGpuPeers = () => {
    for (const peer of gpuSnapshot()) gpuPeersSeen.set(`${peer.pid}:${peer.what}`, peer)
  }

  /** Pulls any newly-emitted anomalies from `engine.recorder` with surrounding ring context so nothing is dropped past ANOMALIES_MAX. */
  const collectAnomalies = async ({ capture = captureAnomalies } = {}) => {
    const known = [...seenAnomalyIds]
    const fresh = await page.evaluate((already) => {
      const rec = globalThis.engine?.recorder
      if (!rec || !Array.isArray(rec.anomalies) || !rec.anomalies.length) return []
      const seen = new Set(already)
      const kfs = Array.isArray(rec.keyframes) ? rec.keyframes : []
      const evs = Array.isArray(rec.events) ? rec.events : []
      const out = []
      for (const a of rec.anomalies) {
        if (!a?.id || seen.has(a.id)) continue
        const nearbyKfs = kfs.filter((k) => k.t <= a.t + 250).slice(-6).map((k) => ({
          ...k,
          cars: Array.isArray(k.cars) ? k.cars.slice(0, 6) : [],
        }))
        const nearbyEvs = evs.filter((ev) => ev.t <= a.t + 250).slice(-10)
        out.push({
          ...a,
          context: {
            keyframes: nearbyKfs,
            events: nearbyEvs,
          },
        })
      }
      return out
    }, known).catch(() => [])
    if (!fresh.length) return 0

    let needShotFor = null
    for (const a of fresh) {
      if (seenAnomalyIds.has(a.id)) continue
      seenAnomalyIds.add(a.id)
      recordedAnomalies.push(a)
      if (capture && anomalyCaptures < maxAnomalyCaptures && !needShotFor) {
        const sig = anomalySignature(a)
        if (!capturedAnomalySigs.has(sig)) {
          capturedAnomalySigs.add(sig)
          needShotFor = a
        }
      }
    }
    if (needShotFor) {
      // Composite presented WebGPU canvases beneath the HTML HUD (via kit.mjs shotBuffer) and hold
      // frame_stall detection around capture so headless Vulkan frames are non-blank and stall-free.
      const buf = await shotBuffer(page).catch(() => null)
      if (buf && buf.length > 0) {
        needShotFor.screenshot = `data:image/png;base64,${buf.toString('base64')}`
        anomalyCaptures++
      }
    }
    return fresh.length
  }

  const updatePeaks = (s) => {
    for (const k of SUMMARY_KEYS) {
      const v = s[k]
      if (typeof v !== 'number' || !Number.isFinite(v)) continue
      const prev = peaks[k]
      if (!prev || v > prev.value) {
        peaks[k] = { value: v, t: s.t, distM: s.distM, phase: s.phase, action: s.action }
      }
    }
  }

  async function sampleOnce(override = {}) {
    const deep = override.deep ?? (sampleIdx % 5 === 0)
    sampleIdx++
    const at = (Date.now() - state.t0) / 1000
    const ip = await page.evaluate((d) => globalThis.__mem?.sample?.(d) ?? null, deep).catch(() => null)
    if (!ip) return null
    const heap = await chrome.send('Runtime.getHeapUsage', {}, pageSession).catch(() => null)
    const dom = await chrome.send('Memory.getDOMCounters', {}, pageSession).catch(() => null)
    const perWorker = []
    for (const [sessionId, w] of [...workers]) {
      try {
        await lookWorkerWasm(sessionId, w)
        const h = await chrome.send('Runtime.getHeapUsage', {}, sessionId)
        const m = await chrome.send('Runtime.evaluate', { expression: '(globalThis.__memories ?? []).map((m) => m.buffer.byteLength)', returnByValue: true }, sessionId)
        perWorker.push({ url: w.url, wasm: m.result.value ?? [], heap: h.usedSize, heapTotal: h.totalSize, backing: h.backingStorageSize ?? 0 })
      } catch { /* worker terminated between listing and query */ }
    }
    if (!procs.length || samples.length % 15 === 0) procs = await getProcesses().catch(() => procs)
    const sizes = readRss(procs.map((p) => p.pid))
    const renderer = Math.max(0, ...procs.filter((p) => p.type === 'renderer').map((p) => sizes.get(p.pid) ?? 0))
    const gpuProcess = Math.max(0, ...procs.filter((p) => p.type === 'GPU').map((p) => sizes.get(p.pid) ?? 0))
    const sum = (a) => a.reduce((x, y) => x + y, 0)

    // Accumulate path distance in metres from consecutive world poses (skip large teleports unless opted in).
    if (Array.isArray(ip.pose) && ip.pose.every(Number.isFinite)) {
      if (state.lastPose) {
        const stepM = Math.hypot(ip.pose[0] - state.lastPose[0], ip.pose[2] - state.lastPose[2])
        if (stepM < 250 || state.countTeleports) state.distM += stepM
      }
      state.lastPose = ip.pose
    }

    if (typeof ip.world?.streetRoads === 'number') lastDeepStreetRoads = ip.world.streetRoads

    let wasmMover = 0, wasmMakers = 0, wasmStreetfaces = 0, wasmOther = 0
    for (const w of perWorker) {
      const wb = sum(w.wasm)
      if (/mover/i.test(w.url)) wasmMover += wb
      else if (/worker/i.test(w.url)) wasmMakers += wb
      else if (/streetfaces/i.test(w.url)) wasmStreetfaces += wb
      else wasmOther += wb
    }

    const wasmPage = sum(ip.wasm)
    const wasmWorkers = sum(perWorker.flatMap((w) => w.wasm))
    const wasm = wasmPage + wasmWorkers
    const wasmCore = wasmPage + wasmMover + wasmMakers
    const jsPage = heap?.usedSize ?? 0
    const jsPageBacking = heap?.backingStorageSize ?? 0
    const jsWorkers = sum(perWorker.map((w) => w.heap))
    const jsWorkersBacking = sum(perWorker.map((w) => w.backing))
    const js = jsPage + jsPageBacking + jsWorkers + jsWorkersBacking
    const gpuBytes = ip.gpu.bufferBytes + ip.gpu.textureBytes
    const totalBytes = wasm + js + gpuBytes + ip.canvasBytes

    const s = {
      t: Math.round(at * 10) / 10,
      distM: Math.round(state.distM * 10) / 10,
      phase: override.phase ?? state.phase,
      action: override.action ?? state.action,
      mode: ip.mode,
      x: ip.pose ? Math.round(ip.pose[0] * 10) / 10 : null,
      z: ip.pose ? Math.round(ip.pose[2] * 10) / 10 : null,
      totalBytes,
      wasm, wasmCore, wasmPage, wasmWorkers, wasmMover, wasmMakers, wasmStreetfaces, wasmOther,
      js, jsPage, jsPageBacking, jsWorkers, jsWorkersBacking,
      gpuBytes,
      gpuBuffers: ip.gpu.buffers, gpuTextures: ip.gpu.textures,
      gpuBufferBytes: ip.gpu.bufferBytes, gpuTextureBytes: ip.gpu.textureBytes,
      gpuMade: ip.gpu.made, gpuDestroyed: ip.gpu.destroyed,
      gpuDropped: ip.gpu.dropped, gpuDroppedBytes: ip.gpu.droppedBytes,
      gpuTrees: ip.gpuCats?.trees ?? 0,
      gpuFar: ip.gpuCats?.far ?? 0,
      gpuPieces: ip.gpuCats?.pieces ?? 0,
      gpuMap: ip.gpuCats?.map ?? 0,
      gpuRenderTargets: ip.gpuCats?.renderTargets ?? 0,
      gpuOther: ip.gpuCats?.other ?? 0,
      canvases: ip.canvases, canvasBytes: ip.canvasBytes,
      nodes: dom?.nodes ?? ip.nodes, listeners: dom?.jsEventListeners ?? 0,
      workers: perWorker.length, perWorker,
      rendererRss: renderer, gpuRss: gpuProcess,
      f_packs: ip.fetches?.packs ?? 0, f_packBytes: ip.fetches?.packBytes ?? 0,
      f_tiles: ip.fetches?.tiles ?? 0, f_tileBytes: ip.fetches?.tileBytes ?? 0,
      f_life: ip.fetches?.life ?? 0, f_lifeBytes: ip.fetches?.lifeBytes ?? 0,
      f_far: ip.fetches?.far ?? 0, f_farBytes: ip.fetches?.farBytes ?? 0,
      f_names: ip.fetches?.names ?? 0, f_namesBytes: ip.fetches?.namesBytes ?? 0,
      ...Object.fromEntries(Object.entries(ip.world ?? {}).map(([k, v]) => [`w_${k}`, v])),
    }
    if (s.w_streetRoads === null && lastDeepStreetRoads !== null) s.w_streetRoads = lastDeepStreetRoads

    if (s.gpuBytes > gpuPeak.bytes + 16 * MB) {
      gpuPeak.bytes = s.gpuBytes
      gpuPeak.t = s.t
      gpuPeak.distM = s.distM
      gpuPeak.phase = s.phase
      gpuPeak.action = s.action
      gpuPeak.top = await page.evaluate(() => globalThis.__mem.top(24)).catch(() => gpuPeak.top)
    }
    updatePeaks(s)
    samples.push(s)
    if (sampleIdx % 5 === 0) recordGpuPeers()
    if (sampleIdx % 2 === 0) await collectAnomalies().catch(() => {})
    return s
  }

  let sampling = false
  let samplerPromise = null
  const startSampler = (intervalMs = 1000) => {
    if (sampling) return
    sampling = true
    samplerPromise = (async () => {
      while (sampling) {
        const began = Date.now()
        await sampleOnce().catch(() => {})
        await sleep(Math.max(50, intervalMs - (Date.now() - began)))
      }
    })()
  }
  const stopSampler = async () => {
    sampling = false
    if (samplerPromise) { await samplerPromise; samplerPromise = null }
  }

  /** V8 heap snapshot breakdown of largest typed-array stores and object kinds. */
  async function heapOf(name) {
    const chunks = []
    const hear = (msg) => { if (msg.method === 'HeapProfiler.addHeapSnapshotChunk' && msg.sessionId === pageSession) chunks.push(msg.params.chunk) }
    chrome.on(hear)
    await chrome.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false, captureNumericValue: false }, pageSession, 180_000)
    chrome.off(hear)
    const snap = JSON.parse(chunks.join(''))
    chunks.length = 0
    const { node_fields: NF, edge_fields: EF, node_types: [NT], edge_types: [ET] } = snap.snapshot.meta
    const { nodes, edges, strings } = snap
    const nf = NF.length, ef = EF.length, N = nodes.length / nf
    const nType = NF.indexOf('type'), nName = NF.indexOf('name'), nSelf = NF.indexOf('self_size'), nEdges = NF.indexOf('edge_count')
    const eType = EF.indexOf('type'), eName = EF.indexOf('name_or_index'), eTo = EF.indexOf('to_node')
    const kinds = new Map(), stores = []
    for (let i = 0; i < N; i++) {
      const type = NT[nodes[i * nf + nType]], label = strings[nodes[i * nf + nName]], size = nodes[i * nf + nSelf]
      const k = `${type} ${label.slice(0, 48)}`, was = kinds.get(k) ?? [0, 0]
      was[0]++; was[1] += size; kinds.set(k, was)
      if (type === 'native' && label === 'system / JSArrayBufferData' && size >= 2 * MB) stores.push(i)
    }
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
    const chain = (i) => {
      const res = []
      for (let at = i, c = 0; holder.has(at) && c < 7; c++) {
        const h = holder.get(at)
        res.push(`${strings[nodes[h.from * nf + nName]].slice(0, 28)}.${String(h.by).slice(0, 28)}`)
        at = h.from
      }
      return res.reverse().join(' > ')
    }
    const big = stores.map((i) => ({ bytes: nodes[i * nf + nSelf], held: chain(i) })).sort((a, b) => b.bytes - a.bytes)
    const top = [...kinds].map(([k, [count, bytes]]) => ({ kind: k, count, bytes })).sort((a, b) => b.bytes - a.bytes).slice(0, 30)
    console.log(`\nthe page's JS memory, ${name}: ${big.length} typed-array stores of 2 MB or more, ${mb(big.reduce((n, b) => n + b.bytes, 0))} MB`)
    for (const b of big.slice(0, 40)) console.log(`  ${mb(b.bytes).padStart(8)} MB  ${b.held}`)
    console.log('  by kind:')
    for (const t of top) console.log(`  ${mb(t.bytes).padStart(8)} MB  ${String(t.count).padStart(8)} x ${t.kind}`)
    if (outDir) writeFileSync(join(outDir, `heap-${name.replace(/\W+/g, '-')}.json`), JSON.stringify({ stores: big, kinds: top }, null, 2))
    return { stores: big, kinds: top }
  }

  const until = (what, ms = 60_000, a) => page.waitForFunction(what, a, { timeout: ms }).then(() => true, () => false)

  const openSf = async ({ query = '', enterCity = true } = {}) => {
    const qs = query ? (query.startsWith('?') ? query : `?${query}`) : ''
    await page.goto(`${site.url}/sf/index.html${qs}`)
    state.t0 = Date.now()
    if (!await until(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore && globalThis.engine.playHud), 300_000)) {
      throw new Error('the realm did not come up')
    }
    if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) {
      const txt = await page.evaluate(() => document.body.innerText.trim().replace(/\s+/g, ' ').slice(0, 300))
      throw new Error(`the realm failed as it started: ${txt}`)
    }
    const device = await page.evaluate(() => ({
      tier: globalThis.engine.tiles.device,
      grid: globalThis.engine.world.grid ?? null,
      graphics: globalThis.engine.graphics.preset,
      resolution: globalThis.engine.graphics.resolution,
      dpr: devicePixelRatio,
      size: [innerWidth, innerHeight],
      canvas: [document.querySelector('canvas')?.width ?? 0, document.querySelector('canvas')?.height ?? 0],
      gpu: globalThis.engine.gpu?.adapter ?? null,
    }))
    console.log(`the page: ${JSON.stringify(device)}`)
    if (device.tier !== 'phone') {
      throw new Error(`the page took itself for a ${device.tier}, not a phone: the numbers would not be the phone's`)
    }
    await mark('first view')
    if (enterCity) {
      await page.evaluate(() => void globalThis.engine.explore.go())
      if (!await until(() => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 90_000)) {
        throw new Error('did not get into the city')
      }
      await sleep(3000)
      state.distM = 0
      state.lastPose = null
      await mark('in the city')
    }
    return device
  }

  const say = (s) => s && console.log(
    `  ${String(s.t).padStart(6)} s ${(s.distM / 1000).toFixed(2).padStart(5)} km ${s.phase.padEnd(18)} total ${mb(s.totalBytes).padStart(6)} ` +
    `wasm ${mb(s.wasm).padStart(6)} (p ${mb(s.wasmPage)}, ${s.workers}w ${mb(s.wasmWorkers)})  js ${mb(s.js).padStart(6)}  ` +
    `gpu ${mb(s.gpuBytes).padStart(6)} (${s.gpuBuffers}b/${s.gpuTextures}t/d${s.gpuDropped})  rss ${mb(s.rendererRss)}+${mb(s.gpuRss)}  ` +
    `kmh ${Math.round(s.w_kmh ?? 0)} tiles ${mb(s.w_tilesHeld)}/${mb(s.w_tileBytes)}MB`
  )

  const mark = async (name, action) => {
    state.phase = name
    if (action !== undefined) state.action = action
    await sleep(1100)
    const s = samples.at(-1) ?? await sampleOnce()
    say(s)
    return s
  }

  const summarizeAnomalyList = (list) => {
    const byKind = {}
    let criticalCount = 0, highCount = 0
    for (const a of list) {
      byKind[a.kind] = (byKind[a.kind] ?? 0) + 1
      if (a.severity === 'critical') criticalCount++
      if (a.severity === 'high') highCount++
    }
    return { byKind, count: list.length, criticalCount, highCount }
  }

  const readTold = async () => {
    await collectAnomalies({ capture: false }).catch(() => {})
    const live = await page.evaluate(async () => {
      const e = globalThis.engine, s = e.recorder?.summary?.()
      const snap = e.recorder?.snapshot ? await e.recorder.snapshot({ reason: 'probe', pick: false, voxelBox: false }).catch(() => null) : null
      return {
        blasts: s?.blasts ?? null,
        crashes: s?.crashes ?? null,
        fpsP50: s?.fpsP50 ?? null,
        fpsP95: s?.fpsP95 ?? null,
        worstGapMs: s?.worstGapMs ?? null,
        frames: s?.frames ?? null,
        durationS: s?.durationS ?? null,
        anomalies: s?.anomaliesByKind ?? null,
        anomalyCount: s?.anomalyCount ?? 0,
        criticalCount: s?.criticalCount ?? 0,
        highCount: s?.highCount ?? 0,
        gpuFaults: [...(e.gpu?.faults ?? [])].length,
        failed: document.documentElement.dataset.failed === '1',
        mended: e.mended ?? null,
        notes: snap?.diagnostics?.notes ?? [],
      }
    }).catch(() => null)
    if (!live) return null
    if (recordedAnomalies.length > (live.anomalyCount ?? 0)) {
      const stats = summarizeAnomalyList(recordedAnomalies)
      live.anomalies = stats.byKind
      live.anomalyCount = stats.count
      live.criticalCount = stats.criticalCount
      live.highCount = stats.highCount
    }
    return live
  }

  /**
   * Captures the full `SessionTrace` + every anomaly record (with ring context) observed during the soak,
   * writes `anomalies.jsonl` and `session.json` to `outDir`, and files the session into the local inbox
   * so `node engine/scan.mjs --since 1h` clusters it immediately.
   */
  const saveSessionTrace = async ({ reason = 'soak', inbox = options.inbox, soakMeta = {}, tags = [] } = {}) => {
    recordGpuPeers()
    await collectAnomalies({ capture: false }).catch(() => {})
    const snap = await page.evaluate(async (r) => {
      const rec = globalThis.engine?.recorder
      if (!rec?.snapshot) return null
      return rec.snapshot({ reason: r, pick: false, voxelBox: false })
    }, reason).catch(() => null)
    if (!snap) return { trace: null, saved: null, anomaliesCount: recordedAnomalies.length }

    const mergedById = new Map()
    for (const a of recordedAnomalies) {
      if (a?.id) mergedById.set(a.id, a)
    }
    for (const a of Array.isArray(snap.anomalies) ? snap.anomalies : []) {
      if (!a?.id) continue
      if (!mergedById.has(a.id)) mergedById.set(a.id, a)
    }
    const mergedAnomalies = [...mergedById.values()].sort((a, b) => (a.t ?? 0) - (b.t ?? 0))
    const aStats = summarizeAnomalyList(mergedAnomalies)
    const gpuPeers = [...gpuPeersSeen.values()]
    const gpuQuiet = gpuPeers.length === 0
    const combinedTags = [...new Set([...(Array.isArray(snap.tags) ? snap.tags : []), 'soak', ...tags.filter(Boolean)])]

    const trace = {
      ...snap,
      reason,
      tags: combinedTags,
      meta: {
        ...(snap.meta ?? {}),
        soak: {
          ...soakMeta,
          gpuQuiet,
          gpuPeers,
          fpsP50: snap.summary?.fpsP50 ?? null,
          fpsP95: snap.summary?.fpsP95 ?? null,
          worstGapMs: snap.summary?.worstGapMs ?? null,
        },
      },
      summary: {
        ...(snap.summary ?? {}),
        anomalyCount: aStats.count,
        anomaliesByKind: aStats.byKind,
        criticalCount: aStats.criticalCount,
        highCount: aStats.highCount,
      },
      anomalies: mergedAnomalies,
    }

    let saved = null
    const targetInbox = inbox === false || inbox === null ? null : resolve(inbox || DEFAULT_INBOX)
    if (targetInbox) {
      saved = await saveSession(targetInbox, trace)
      console.log(`inbox session: ${saved.path} (${saved.anomalies} anomalies, gpuQuiet=${gpuQuiet})`)
    }

    if (outDir) {
      // Strip inline base64 screenshots from outDir artifacts (inbox keeps sibling image files).
      const cleanAnomalies = mergedAnomalies.map((a) => {
        if (!('screenshot' in a)) return a
        const copy = { ...a }
        delete copy.screenshot
        return copy
      })
      const cleanTrace = { ...trace, anomalies: cleanAnomalies, ...(saved ? { inboxId: saved.id, inboxPath: saved.path } : {}) }
      writeFileSync(join(outDir, 'anomalies.jsonl'), cleanAnomalies.map((a) => JSON.stringify(a)).join('\n') + (cleanAnomalies.length ? '\n' : ''))
      writeFileSync(join(outDir, 'session.json'), JSON.stringify(cleanTrace, null, 2))
    }

    return {
      trace,
      saved,
      anomaliesCount: mergedAnomalies.length,
      anomaliesByKind: aStats.byKind,
      gpuQuiet,
      gpuPeers,
    }
  }

  const readTopGpu = (n = 16) => page.evaluate((k) => globalThis.__mem?.top?.(k) ?? [], n).catch(() => [])

  return {
    page, context, browser, site, chrome, workers,
    samples, state, peaks, gpuPeak, errors, consoleErrors,
    recordedAnomalies,
    get deviceLost518() { return deviceLost518 },
    until, openSf, sampleOnce, startSampler, stopSampler,
    mark, say, heapOf, readTold, readTopGpu, collectAnomalies, saveSessionTrace,
    close: cleanup,
  }
}

/** Summarizes before / peak / settled rows across a list of samples. */
export function summarizeSamples(samples, beforeSample) {
  const last = samples.at(-1) ?? null
  const rows = {}
  for (const k of SUMMARY_KEYS) {
    const valid = samples.filter((s) => typeof s[k] === 'number' && Number.isFinite(s[k]))
    if (!valid.length) continue
    const most = valid.reduce((a, b) => (b[k] > a[k] ? b : a))
    rows[k] = {
      before: beforeSample?.[k] ?? valid[0][k] ?? null,
      most: most[k],
      mostAt: most.t,
      mostDistM: most.distM ?? 0,
      mostPhase: most.phase,
      mostAction: most.action ?? most.phase,
      settled: last?.[k] ?? null,
    }
  }
  return rows
}

/**
 * Ordinary least-squares growth per km (and net delta per km) for each tracked metric after
 * an initial warm-up distance (`warmupM`). Used to catch distance-correlated leaks in plain driving.
 */
export function computeGrowthPerKm(samples, { warmupM = 500, keys } = {}) {
  const targetKeys = keys ?? [
    'totalBytes', 'wasm', 'wasmCore', 'wasmPage', 'wasmMover', 'wasmMakers', 'wasmStreetfaces',
    'js', 'jsPage', 'jsPageBacking', 'jsWorkers', 'jsWorkersBacking',
    'gpuBytes', 'gpuTrees', 'gpuFar', 'gpuPieces', 'gpuMap', 'gpuRenderTargets', 'gpuOther',
    'canvasBytes', 'rendererRss', 'gpuRss',
    'w_tileBytes', 'w_tilesHeld', 'w_farHeldBytes', 'w_farHeld',
    'w_poolBytes', 'w_parked', 'w_traffic', 'w_streetRoads', 'w_streetFaces',
    'f_packs', 'f_packBytes', 'f_life', 'f_lifeBytes',
  ]
  const validDist = samples.filter((s) => typeof s.distM === 'number' && Number.isFinite(s.distM))
  const totalDistM = validDist.length ? (validDist.at(-1).distM - validDist[0].distM) : 0
  const effWarmupM = Math.min(warmupM, totalDistM * 0.2)
  const baseDist = (validDist[0]?.distM ?? 0) + effWarmupM
  const active = validDist.filter((s) => s.distM >= baseDist)
  const deltaKm = active.length >= 2 ? (active.at(-1).distM - active[0].distM) / 1000 : 0

  const result = { totalDistKm: Math.round((totalDistM / 1000) * 1000) / 1000, warmupKm: Math.round((effWarmupM / 1000) * 1000) / 1000, measuredKm: Math.round(deltaKm * 1000) / 1000, sampleCount: active.length, metrics: {} }
  if (active.length < 3 || deltaKm < 0.05) return result

  const xs = active.map((s) => s.distM / 1000)
  const meanX = xs.reduce((a, b) => a + b, 0) / xs.length
  const varX = xs.reduce((a, x) => a + (x - meanX) ** 2, 0)

  for (const k of targetKeys) {
    const pts = active.filter((s) => typeof s[k] === 'number' && Number.isFinite(s[k]))
    if (pts.length < 3) continue
    const isBytes = BYTE_KEYS.has(k)
    const scale = isBytes ? 1 / MB : 1
    const px = pts.map((s) => s.distM / 1000)
    const py = pts.map((s) => s[k] * scale)
    const mx = px.reduce((a, b) => a + b, 0) / px.length
    const my = py.reduce((a, b) => a + b, 0) / py.length
    let cov = 0, vx = 0, vy = 0
    for (let i = 0; i < px.length; i++) {
      const dx = px[i] - mx, dy = py[i] - my
      cov += dx * dy; vx += dx * dx; vy += dy * dy
    }
    const slopePerKm = vx > 1e-9 ? cov / vx : 0
    const r2 = vx > 1e-9 && vy > 1e-9 ? (cov * cov) / (vx * vy) : 0
    const startVal = py[0], endVal = py.at(-1), peakVal = Math.max(...py)
    const spanKm = Math.max(1e-6, px.at(-1) - px[0])
    const netPerKm = (endVal - startVal) / spanKm
    result.metrics[k] = {
      unit: isBytes ? 'MB' : 'count',
      start: Math.round(startVal * 100) / 100,
      end: Math.round(endVal * 100) / 100,
      peak: Math.round(peakVal * 100) / 100,
      delta: Math.round((endVal - startVal) * 100) / 100,
      slopePerKm: Math.round(slopePerKm * 100) / 100,
      netPerKm: Math.round(netPerKm * 100) / 100,
      r2: Math.round(r2 * 1000) / 1000,
    }
  }
  return result
}

/** Formats summary rows into a compact console table. */
export function printSummaryTable(rows, keys = SUMMARY_KEYS) {
  console.log(`\n${'what'.padEnd(20)}${'before'.padStart(12)}${'most'.padStart(12)}${'at (s)'.padStart(8)}${'km'.padStart(7)}${'settled'.padStart(12)}   phase / action`)
  for (const k of keys) {
    const r = rows[k]
    if (!r) continue
    const fmt = (v) => (typeof v !== 'number' ? '-' : BYTE_KEYS.has(k) ? `${mb(v)} MB` : String(Math.round(v * 10) / 10))
    const tag = r.mostAction && r.mostAction !== r.mostPhase ? `${r.mostPhase} [${r.mostAction}]` : r.mostPhase
    console.log(
      `${k.padEnd(20)}${fmt(r.before).padStart(12)}${fmt(r.most).padStart(12)}${String(r.mostAt).padStart(8)}` +
      `${((r.mostDistM ?? 0) / 1000).toFixed(2).padStart(7)}${fmt(r.settled).padStart(12)}   ${tag}`
    )
  }
}

/** Prints per-category growth per km table for plain driving. */
export function printGrowthTable(growth) {
  console.log(`\nPer-category growth vs distance (${growth.totalDistKm.toFixed(2)} km total; regression over ${growth.measuredKm.toFixed(2)} km after ${growth.warmupKm.toFixed(2)} km warm-up):`)
  console.log(`${'category'.padEnd(20)}${'start'.padStart(10)}${'end'.padStart(10)}${'peak'.padStart(10)}${'delta'.padStart(10)}${'slope/km'.padStart(11)}${'net/km'.padStart(10)}${'R²'.padStart(7)}`)
  for (const [k, m] of Object.entries(growth.metrics)) {
    const u = m.unit === 'MB' ? ' MB' : ''
    const f = (v) => `${v >= 0 ? '' : ''}${v.toFixed(m.unit === 'MB' ? 1 : 0)}${u}`
    const s = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(m.unit === 'MB' ? 1 : 1)}${u}`
    console.log(
      `${k.padEnd(20)}${f(m.start).padStart(10)}${f(m.end).padStart(10)}${f(m.peak).padStart(10)}` +
      `${s(m.delta).padStart(10)}${s(m.slopePerKm).padStart(11)}${s(m.netPerKm).padStart(10)}${m.r2.toFixed(2).padStart(7)}`
    )
  }
}

/** Writes CSV series for time and distance plots so reports/charts can be plotted directly. */
export function writePlotArtifacts(outDir, samples) {
  if (!outDir || !samples.length) return
  const cols = [
    't', 'distM', 'phase', 'action', 'mode', 'w_kmh',
    'totalBytes', 'wasm', 'wasmPage', 'wasmMover', 'wasmMakers', 'wasmStreetfaces',
    'js', 'jsPage', 'jsPageBacking', 'jsWorkers',
    'gpuBytes', 'gpuTrees', 'gpuFar', 'gpuPieces', 'gpuMap', 'gpuRenderTargets', 'gpuOther',
    'canvasBytes', 'rendererRss', 'gpuRss',
    'w_tilesHeld', 'w_tileBytes', 'w_farHeld', 'w_farHeldBytes',
    'w_poolBytes', 'w_parked', 'w_traffic', 'w_streetRoads', 'f_packs', 'f_packBytes', 'f_life',
  ]
  const csvRow = (s) => cols.map((c) => {
    const v = s[c]
    if (v === null || v === undefined) return ''
    if (BYTE_KEYS.has(c) && typeof v === 'number') return (v / MB).toFixed(2)
    if (typeof v === 'string') return JSON.stringify(v)
    return String(v)
  }).join(',')

  const header = cols.map((c) => (BYTE_KEYS.has(c) ? `${c}_MB` : c)).join(',')
  writeFileSync(join(outDir, 'plot-time.csv'), [header, ...samples.map(csvRow)].join('\n') + '\n')

  // Distance-bucketed CSV (every 100 m) for clean distance plotting.
  const byBin = new Map()
  for (const s of samples) {
    const bin = Math.floor((s.distM ?? 0) / 100) * 100
    byBin.set(bin, s)
  }
  const distSamples = [...byBin.entries()].sort((a, b) => a[0] - b[0]).map(([, s]) => s)
  writeFileSync(join(outDir, 'plot-distance.csv'), [header, ...distSamples.map(csvRow)].join('\n') + '\n')
}

/** Renders a concise ASCII chart of memory vs time or vs distance into stdout. */
export function asciiSeries(samples, { xKey = 't', xLabel = 's', buckets = 12 } = {}) {
  if (samples.length < 2) return []
  const xs = samples.map((s) => s[xKey] ?? 0)
  const minX = xs[0], maxX = xs.at(-1), span = Math.max(1e-6, maxX - minX)
  const lines = []
  lines.push(`  ${xLabel.padStart(7)} | ${'total'.padStart(7)} ${'wasm'.padStart(7)} ${'js'.padStart(7)} ${'gpu'.padStart(7)} ${'rss'.padStart(7)} | total vs ${BUDGET.total} MB budget (| = ${BUDGET.total} MB, ! = ${BUDGET.iphoneHardLimit} MB)`)
  const scaleMax = BUDGET.iphoneHardLimit
  const barW = 40
  const budgetCol = Math.round((BUDGET.total / scaleMax) * barW)
  for (let b = 0; b <= buckets; b++) {
    const targetX = minX + (span * b) / buckets
    let best = samples[0], bestD = Infinity
    for (const s of samples) {
      const d = Math.abs((s[xKey] ?? 0) - targetX)
      if (d < bestD) { bestD = d; best = s }
    }
    const totMb = (best.totalBytes ?? 0) / MB
    const fill = Math.min(barW, Math.max(0, Math.round((totMb / scaleMax) * barW)))
    let bar = ''
    for (let i = 0; i < barW; i++) {
      if (i === budgetCol) bar += i < fill ? '#' : '|'
      else bar += i < fill ? '=' : ' '
    }
    const xStr = xKey === 'distM' ? `${(best.distM / 1000).toFixed(2)}km` : `${Math.round(best.t)}s`
    lines.push(
      `  ${xStr.padStart(7)} | ${mb(best.totalBytes).padStart(7)} ${mb(best.wasm).padStart(7)} ${mb(best.js).padStart(7)} ${mb(best.gpuBytes).padStart(7)} ${mb(best.rendererRss).padStart(7)} | [${bar}]${totMb > BUDGET.iphoneHardLimit ? '!' : ''}`
    )
  }
  return lines
}

/**
 * Evaluates a run against the single-owner `BUDGET`.
 * Returns `{ ok, failures, checks }`.
 */
export function evaluatePhoneBudget({
  rows,
  workers = [],
  told = null,
  errors = [],
  growth = null,
  checkTotal = true,
  checkSettled = true,
  checkDriveGrowth = false,
  checkAnomalies = false,
  budget = BUDGET,
} = {}) {
  const failures = []
  const checks = []
  const check = (ok, what) => {
    checks.push({ ok, what })
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
    if (!ok) failures.push(what)
  }

  check(errors.length === 0, errors.length ? `zero page errors (${errors.length}: ${errors[0].slice(0, 140)})` : 'zero page errors')
  check(Boolean(told && !told.failed && told.gpuFaults === 0), `the picture kept drawing (${JSON.stringify(told)})`)

  if (checkAnomalies && told) {
    const crit = told.criticalCount ?? 0
    check(crit === 0, `zero critical recorder anomalies (${crit} critical, ${told.highCount ?? 0} high; ${JSON.stringify(told.anomalies ?? {})})`)
  }

  if (checkTotal && rows.totalBytes) {
    check(
      rows.totalBytes.most <= budget.total * MB,
      `phone total (wasm+js+gpu+canvas) at most ${budget.total} MB (peak ${mb(rows.totalBytes.most)} MB at ${rows.totalBytes.mostAt} s / ${(rows.totalBytes.mostDistM / 1000).toFixed(2)} km, ${rows.totalBytes.mostPhase} [${rows.totalBytes.mostAction}]; iPhone kills at ${budget.iphoneHardLimit} MB)`
    )
  }

  for (const [k, label, most] of [
    ['wasm', 'WebAssembly memories', budget.wasm],
    ['gpuBytes', 'GPU buffers and textures', budget.gpu],
    ['js', 'JS heap and typed-array backing', budget.js],
    ['canvasBytes', 'canvas pixels', budget.canvas],
  ]) {
    if (!rows[k]) continue
    if (k === 'js' && !checkTotal) continue // preserve legacy stress-memory --guard surface when checkTotal=false
    check(
      rows[k].most <= most * MB,
      `${label} at most ${most} MB at any moment (most ${mb(rows[k].most)} MB at ${rows[k].mostAt} s, ${rows[k].mostPhase})`
    )
  }

  if (checkSettled && rows.wasm && rows.gpuBytes && rows.gpuDropped) {
    check(
      rows.wasm.settled <= budget.wasmSettled * MB,
      `WebAssembly memories at most ${budget.wasmSettled} MB once settled (${mb(rows.wasm.settled)} MB; ${mb(rows.wasm.before)} MB before)`
    )
    const lentLeft = workers.filter((w) => w.url.startsWith('streetfaces'))
    check(
      lentLeft.length === 0,
      `no lent streetfaces worker left once settled (${lentLeft.length} left${lentLeft.length ? `, holding ${lentLeft.map((w) => mb(w.wasm.reduce((a, b) => a + b, 0))).join(' + ')} MB` : ''})`
    )
    if (rows.gpuBytes.before > 0) {
      check(
        rows.gpuBytes.settled <= rows.gpuBytes.before * (1 + budget.back),
        `GPU buffers and textures return within ${budget.back * 100}% of before (${mb(rows.gpuBytes.before)} MB before, ${mb(rows.gpuBytes.settled)} MB after)`
      )
    }
    check(
      rows.gpuDropped.settled <= budget.dropped,
      `GPU objects destroyed, not left for GC (${rows.gpuDropped.settled} dropped, ${mb(rows.gpuDroppedBytes?.settled ?? 0)} MB; at most ${budget.dropped})`
    )
  }

  if (checkDriveGrowth && growth && growth.measuredKm >= 0.3) {
    const gLim = budget.driveGrowthPerKm
    for (const [k, label, lim] of [
      ['totalBytes', 'total phone memory', gLim.total],
      ['wasmCore', 'persistent WebAssembly memories (page+mover+makers)', gLim.wasm],
      ['js', 'JS heap + backing', gLim.js],
      ['gpuBytes', 'GPU memory', gLim.gpu],
    ]) {
      const m = growth.metrics[k]
      if (!m) continue
      check(
        m.slopePerKm <= lim,
        `${label} distance growth <= +${lim} MB/km (measured ${m.slopePerKm >= 0 ? '+' : ''}${m.slopePerKm} MB/km, net ${m.netPerKm >= 0 ? '+' : ''}${m.netPerKm} MB/km, R²=${m.r2} over ${growth.measuredKm.toFixed(2)} km)`
      )
    }
  }

  return { ok: failures.length === 0, failures, checks }
}
