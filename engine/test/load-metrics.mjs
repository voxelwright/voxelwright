// Page and game loading metrics harness for voxels.world (Phase 0):
// Measures Web Vitals (TTFB, FCP, LCP, TBT, CLS) and engine boot stages (gpu, engine, skyline, streets,
// firstFrame, firstPicture, loaderDone), wire bytes (Brotli-paced), request counts, duplicate fetches,
// and warm repeat loads across desktop and mobile network profiles.
//
//   node test/load-metrics.mjs --dir <built sf folder> [--path /sf/index.html]
//     [--profiles desktop,mobile,warm] [--settle 1500] [--json <file>] [--compare <baseline.json>]
//     [--check]
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { brotliCompressSync, constants } from 'node:zlib'
import { chromium } from 'playwright'
import { arg, CHROME, has, launchChrome, turn } from './kit.mjs'

const dir = resolve(arg('dir', 'dist-sf'))
const path = arg('path', '/sf/index.html')
const profilesWanted = arg('profiles', 'desktop,mobile,warm').split(',').map((s) => s.trim()).filter(Boolean)
const settle = Number(arg('settle', '1500'))
const jsonOut = arg('json', null)
const compareFile = arg('compare', null)
const enforce = has('check')
const details = has('details')

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.m4a': 'audio/mp4',
  '.bay': 'application/octet-stream',
  '.far': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.pack': 'application/octet-stream',
  '.webmanifest': 'application/manifest+json',
}

const PROFILES = {
  desktop: {
    label: 'cold desktop (25 Mbit/s, 40 ms)',
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    mbit: 25,
    latency: 40,
    warm: false,
  },
  mobile: {
    label: 'cold mobile (10 Mbit/s, 80 ms)',
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    mbit: 10,
    latency: 80,
    warm: false,
  },
  warm: {
    label: 'warm desktop repeat (25 Mbit/s, 40 ms)',
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    mbit: 25,
    latency: 40,
    warm: true,
  },
}

const kb = (n) => Math.round((n / 1024) * 10) / 10
const mb = (n) => Math.round((n / 1048576) * 100) / 100

// Cache Brotli sizes on disk so repeat runs measure the page, not zlib.
// Use .br sibling when present (production quality-11), else fast quality-5 so the paced server never stalls HTTP
// responses during cold --fast benchmarks (quality 11 on 65 MB synchronously blocks Node for ~50 s).
const brAt = join(tmpdir(), 'vw-load-metrics-br-v2.json')
const brSize = new Map(existsSync(brAt) ? Object.entries(JSON.parse(readFileSync(brAt, 'utf8'))) : [])
const squeezed = (file, bytes) => {
  const s = statSync(file)
  const key = `${file}:${s.size}:${Math.round(s.mtimeMs)}`
  if (brSize.has(key)) return brSize.get(key)
  const brSibling = `${file}.br`
  let n
  if (existsSync(brSibling)) n = statSync(brSibling).size
  else if (/\.(webp|png|woff2|mp4|m4a|mp3)$/.test(file)) n = bytes.length
  else n = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }).length
  brSize.set(key, n)
  return n
}

// Mirror deploy/assemble.mjs `_headers` and deploy/worker.mjs cache rules faithfully.
function cacheHeaderFor(rel) {
  const norm = rel.split(sep).join('/')
  const stripped = norm.startsWith('sf/') ? norm.slice(3) : norm
  if (stripped.startsWith('releases/') || norm.startsWith('assets/') || /^kit\/voxelmorphism-[0-9a-f]+\.css$/.test(norm)) {
    return 'public, max-age=31536000, immutable'
  }
  if (/^loading-[^/]+\.webp$/.test(stripped) || /^loader-[^/]+\.(?:webp|mp4)$/.test(stripped)) {
    // Check whether deploy/assemble.mjs marks /loader-* immutable (read dynamically if present, or fall back to rules).
    if (/^loading-[^/]+\.webp$/.test(stripped)) return 'public, max-age=31536000, immutable'
    return LOADER_IMMUTABLE ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate'
  }
  if (stripped === 'current.json' || stripped === 'sw.js') return 'no-cache'
  if (norm.startsWith('bay/')) return 'public, max-age=86400, stale-while-revalidate=604800'
  if (norm.startsWith('kit/fonts/') || norm.startsWith('page/sound/ai/')) return 'public, max-age=604800, stale-while-revalidate=2592000'
  return 'public, max-age=0, must-revalidate'
}

// Inspect deploy/assemble.mjs so the test server's `/loader-*` caching reflects the actual repo rules.
const assemblePath = resolve(new URL('../../services/deploy/assemble.mjs', import.meta.url).pathname)
const LOADER_IMMUTABLE = existsSync(assemblePath) && /\/loader-\*/.test(readFileSync(assemblePath, 'utf8'))

const classify = (p) => {
  if (/manifest\.json$/.test(p) || /current\.json$/.test(p)) return 'manifest'
  if (/\.wasm$/.test(p)) return 'wasm'
  if (/\.js$/.test(p)) return 'code'
  if (p.includes('/tiles/')) return 'tiles'
  if (p.includes('/far/')) return 'far'
  if (p.includes('/packs/')) return 'packs'
  if (p.includes('/bay/')) return 'bay'
  if (/\.(css|woff2)$/.test(p)) return 'kit'
  if (/\.(mp4|m4a|webp|png)$/.test(p)) return 'media'
  if (/\/(life|cars|names|graph)\//.test(p)) return 'life'
  return 'other'
}

const initProbe = () => {
  const perf = {
    stages: {},
    loaderDoneMs: null,
    fcpMs: null,
    lcpMs: null,
    lcpEl: null,
    cls: 0,
    longTasks: [],
  }
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.name === 'first-contentful-paint' && perf.fcpMs === null) perf.fcpMs = e.startTime
      }
    }).observe({ type: 'paint', buffered: true })
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        perf.lcpMs = e.startTime
        perf.lcpEl = e.element ? `${e.element.tagName.toLowerCase()}${e.element.id ? `#${e.element.id}` : ''}` : null
      }
    }).observe({ type: 'largest-contentful-paint', buffered: true })
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.hadRecentInput) perf.cls += e.value
      }
    }).observe({ type: 'layout-shift', buffered: true })
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        perf.longTasks.push({ start: Math.round(e.startTime), duration: Math.round(e.duration) })
      }
    }).observe({ type: 'longtask', buffered: true })
  } catch {}

  let innerLoader = undefined
  Object.defineProperty(globalThis, 'villageLoading', {
    configurable: true,
    enumerable: true,
    get() { return innerLoader },
    set(val) {
      if (val && typeof val === 'object') {
        const origStep = val.step?.bind(val)
        const origDone = val.done?.bind(val)
        val.step = (stage) => {
          if (!(stage in perf.stages)) perf.stages[stage] = Math.round(performance.now())
          return origStep?.(stage)
        }
        val.done = () => {
          if (perf.loaderDoneMs === null) perf.loaderDoneMs = Math.round(performance.now())
          return origDone?.()
        }
      }
      innerLoader = val
    },
  })
  globalThis.__loadMetrics = perf
}

function startPacedServer() {
  let state = { mbit: 25, latency: 40, t0: Date.now(), linkFree: 0, log: [] }
  const server = createServer((req, res) => {
    const at = Date.now()
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    let rel = normalize(p).replace(/^[/\\]+/, '')
    if (rel === '' || rel.endsWith(sep)) rel = join(rel, 'index.html')
    const file = join(dir, rel)
    if (rel.split(sep).includes('..') || !existsSync(file) || !statSync(file).isFile()) {
      state.log.push({ path: p, status: 404, at: at - state.t0, done: at - state.t0, raw: 0, br: 0 })
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' })
      return res.end('not found')
    }
    const stat = statSync(file)
    const etag = `"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`
    const cc = cacheHeaderFor(rel)
    if (req.headers['if-none-match'] === etag) {
      const start = Math.max(Date.now() + state.latency, state.linkFree)
      state.linkFree = start + 0.5
      const entry = { path: p, status: 304, at: at - state.t0, done: null, raw: 0, br: 0 }
      state.log.push(entry)
      setTimeout(() => {
        entry.done = Date.now() - state.t0
        res.writeHead(304, { ETag: etag, 'Cache-Control': cc, 'Access-Control-Allow-Origin': '*' })
        res.end()
      }, Math.max(0, start - Date.now()))
      return
    }
    const body = readFileSync(file)
    const br = squeezed(file, body)
    const start = Math.max(Date.now() + state.latency, state.linkFree)
    const end = start + (br * 8) / (state.mbit * 1e3)
    state.linkFree = end
    const entry = { path: p, status: 200, at: at - state.t0, done: null, raw: body.length, br }
    state.log.push(entry)
    setTimeout(() => {
      entry.done = Date.now() - state.t0
      res.writeHead(200, {
        'Content-Type': TYPES[extname(rel)] ?? 'application/octet-stream',
        'Content-Length': String(body.length),
        'Cache-Control': cc,
        ETag: etag,
        'Access-Control-Allow-Origin': '*',
      })
      res.end(body)
    }, Math.max(0, end - Date.now()))
  })
  return {
    server,
    reset(mbit, latency) {
      state = { mbit, latency, t0: Date.now(), linkFree: 0, log: [] }
    },
    getLog() { return state.log },
    getT0() { return state.t0 },
  }
}

async function measureVisit(page, host, profile, url) {
  const errors = []
  const onError = (e) => errors.push(e.message)
  page.on('pageerror', onError)
  try {
    host.reset(profile.mbit, profile.latency)
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => globalThis.engine?.seen?.near > 0, null, { timeout: 180_000 })
    await page.waitForFunction(() => {
      const el = document.getElementById('loading')
      return !el || el.classList.contains('done')
    }, null, { timeout: 15_000 }).catch(() => null)
    if (settle > 0) await page.waitForTimeout(settle)

    const m = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0]
      const lm = globalThis.__loadMetrics ?? { stages: {}, longTasks: [] }
      const seen = globalThis.engine?.seen ?? {}
      const nearMs = seen.near ? Math.round(seen.near) : null
      const tbt = (lm.longTasks ?? [])
        .filter((t) => nearMs === null || t.start < nearMs)
        .reduce((sum, t) => sum + Math.max(0, t.duration - 50), 0)
      const worstTask = (lm.longTasks ?? [])
        .filter((t) => nearMs === null || t.start < nearMs)
        .reduce((mx, t) => Math.max(mx, t.duration), 0)
      return {
        ttfbMs: nav ? Math.round(nav.responseStart) : null,
        domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
        fcpMs: lm.fcpMs !== null ? Math.round(lm.fcpMs) : null,
        lcpMs: lm.lcpMs !== null ? Math.round(lm.lcpMs) : null,
        lcpEl: lm.lcpEl,
        cls: Math.round((lm.cls ?? 0) * 10000) / 10000,
        tbtMs: Math.round(tbt),
        worstTaskMs: Math.round(worstTask),
        stages: lm.stages,
        firstFrameMs: seen.first ? Math.round(seen.first) : null,
        firstPictureMs: nearMs,
        loaderDoneMs: lm.loaderDoneMs,
      }
    })

    const log = host.getLog()
    const cutoff = m.firstPictureMs ?? m.loaderDoneMs ?? Infinity
    const toInteractive = log.filter((e) => (e.status === 200 || e.status === 304) && e.at <= cutoff)
    const byKind = {}
    const counts = new Map()
    for (const e of toInteractive) {
      const k = classify(e.path)
      byKind[k] = kb((byKind[k] ? byKind[k] * 1024 : 0) + e.br)
      if (e.status === 200) counts.set(e.path, (counts.get(e.path) ?? 0) + 1)
    }
    const duplicates = [...counts.entries()].filter(([, n]) => n > 1).map(([p, n]) => ({ path: p, count: n }))
    const revalidated = toInteractive.filter((e) => e.status === 304).map((e) => e.path)

    return {
      profile: profile.label,
      vitals: {
        ttfbMs: m.ttfbMs,
        fcpMs: m.fcpMs,
        lcpMs: m.lcpMs,
        lcpEl: m.lcpEl,
        tbtMs: m.tbtMs,
        worstTaskMs: m.worstTaskMs,
        cls: m.cls,
        domContentLoadedMs: m.domContentLoadedMs,
      },
      boot: {
        gpuMs: m.stages.gpu ?? null,
        engineMs: m.stages.engine ?? null,
        skylineMs: m.stages.skyline ?? null,
        streetsMs: m.stages.streets ?? null,
        firstFrameMs: m.firstFrameMs,
        firstPictureMs: m.firstPictureMs,
        loaderDoneMs: m.loaderDoneMs,
      },
      wire: {
        requests: toInteractive.length,
        status200: toInteractive.filter((e) => e.status === 200).length,
        status304: revalidated.length,
        brKB: kb(toInteractive.reduce((n, e) => n + e.br, 0)),
        brMB: mb(toInteractive.reduce((n, e) => n + e.br, 0)),
        rawMB: mb(toInteractive.reduce((n, e) => n + e.raw, 0)),
        byKindKB: byKind,
        duplicates,
        revalidated,
        notFound: log.filter((e) => e.status === 404).map((e) => e.path),
        files: toInteractive.map((e) => ({
          path: e.path,
          kind: classify(e.path),
          status: e.status,
          rawKB: kb(e.raw),
          brKB: kb(e.br),
          at: e.at,
          done: e.done,
        })),
      },
      errors,
    }
  } finally {
    page.off('pageerror', onError)
  }
}

const host = startPacedServer()
await new Promise((ok) => host.server.listen(0, '127.0.0.1', ok))
const origin = `http://127.0.0.1:${host.server.address().port}`
const url = `${origin}${path}`

const release = await turn()
const browser = await launchChrome(CHROME)
const results = {}
let warmProfileDir = null
try {
  for (const name of profilesWanted) {
    const p = PROFILES[name]
    if (!p) throw new Error(`Unknown profile: ${name}`)
    if (p.warm) {
      // Use a real persistent Chrome profile dir so disk HTTP cache is active (incognito contexts evict >15 MB pages).
      warmProfileDir = mkdtempSync(join(tmpdir(), 'vw-load-warm-'))
      const persistent = await chromium.launchPersistentContext(warmProfileDir, {
        ...CHROME,
        viewport: p.viewport,
        deviceScaleFactor: p.deviceScaleFactor,
      })
      try {
        await persistent.addInitScript(initProbe)
        const pre = persistent.pages()[0] ?? await persistent.newPage()
        await measureVisit(pre, host, { ...p, warm: false }, url)
        const page = await persistent.newPage()
        await pre.close()
        await new Promise((r) => setTimeout(r, 200))
        results[name] = await measureVisit(page, host, p, url)
        await page.close()
      } finally {
        await persistent.close().catch(() => {})
      }
    } else {
      const ctx = await browser.newContext({
        viewport: p.viewport,
        deviceScaleFactor: p.deviceScaleFactor,
        ...(p.isMobile ? { isMobile: true, hasTouch: true } : {}),
      })
      await ctx.addInitScript(initProbe)
      const page = await ctx.newPage()
      results[name] = await measureVisit(page, host, p, url)
      await page.close()
      await ctx.close()
    }
  }
} finally {
  await browser.close().catch(() => {})
  if (warmProfileDir) rmSync(warmProfileDir, { recursive: true, force: true })
  host.server.close()
  release()
  writeFileSync(brAt, JSON.stringify(Object.fromEntries(brSize)))
}

const out = { dir, path, at: new Date().toISOString(), loaderImmutable: LOADER_IMMUTABLE, results }
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(out, null, 2))

for (const [name, r] of Object.entries(results)) {
  console.log(`\n── ${name}: ${r.profile} ──`)
  console.log(`  vitals: TTFB ${r.vitals.ttfbMs} ms · FCP ${r.vitals.fcpMs} ms · LCP ${r.vitals.lcpMs} ms (${r.vitals.lcpEl}) · TBT ${r.vitals.tbtMs} ms (worst ${r.vitals.worstTaskMs} ms) · CLS ${r.vitals.cls}`)
  console.log(`  boot:   gpu ${r.boot.gpuMs} · engine ${r.boot.engineMs} · skyline ${r.boot.skylineMs} · streets ${r.boot.streetsMs} · firstFrame ${r.boot.firstFrameMs} · firstPicture ${r.boot.firstPictureMs} · loaderDone ${r.boot.loaderDoneMs} ms`)
  console.log(`  wire:   ${r.wire.requests} reqs (${r.wire.status200} 200, ${r.wire.status304} 304) · ${r.wire.brMB} MB br (${r.wire.rawMB} MB raw)`)
  console.log(`  kinds:  ${Object.entries(r.wire.byKindKB).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v} KB`).join(' · ')}`)
  if (r.wire.duplicates.length) console.log(`  dups:   ${r.wire.duplicates.map((d) => `${d.path} x${d.count}`).join(', ')}`)
  if (r.wire.revalidated.length) console.log(`  304s:   ${r.wire.revalidated.join(', ')}`)
  if (details && r.wire.files?.length) {
    const big = [...r.wire.files].filter((f) => f.brKB >= 50 || f.rawKB >= 100).sort((a, b) => b.brKB - a.brKB)
    console.log(`  files (>=50 KB br or >=100 KB raw, ${big.length} of ${r.wire.files.length}):`)
    for (const f of big) console.log(`    ${String(f.brKB).padStart(7)} KB br (${String(f.rawKB).padStart(7)} KB raw) [${f.kind.padEnd(8)}] ${f.status} @${f.at}..${f.done}ms  ${f.path}`)
  }
  if (r.errors.length) console.log(`  errors: ${r.errors.join('; ')}`)
}

if (compareFile && existsSync(compareFile)) {
  const base = JSON.parse(readFileSync(compareFile, 'utf8')).results ?? {}
  console.log('\n── Delta vs baseline ──')
  const fmt = (a, b, unit = 'ms') => {
    if (a == null || b == null) return 'n/a'
    const d = b - a, pct = a > 0 ? Math.round((d / a) * 100) : 0
    return `${a} → ${b} ${unit} (${d >= 0 ? '+' : ''}${Math.round(d * 100) / 100}, ${pct >= 0 ? '+' : ''}${pct}%)`
  }
  for (const name of Object.keys(results)) {
    const a = base[name], b = results[name]
    if (!a || !b) continue
    console.log(`  [${name}]`)
    console.log(`    FCP:          ${fmt(a.vitals.fcpMs, b.vitals.fcpMs)}`)
    console.log(`    LCP:          ${fmt(a.vitals.lcpMs, b.vitals.lcpMs)}`)
    console.log(`    TBT:          ${fmt(a.vitals.tbtMs, b.vitals.tbtMs)}`)
    console.log(`    firstFrame:   ${fmt(a.boot.firstFrameMs, b.boot.firstFrameMs)}`)
    console.log(`    firstPicture: ${fmt(a.boot.firstPictureMs, b.boot.firstPictureMs)}`)
    console.log(`    loaderDone:   ${fmt(a.boot.loaderDoneMs, b.boot.loaderDoneMs)}`)
    console.log(`    wire brMB:    ${fmt(a.wire.brMB, b.wire.brMB, 'MB')}`)
    console.log(`    requests:     ${fmt(a.wire.requests, b.wire.requests, 'reqs')}`)
  }
}

if (enforce) {
  const failures = []
  const DEFERRED_BEFORE_INTERACTIVE = /\/packs\/(?:cars|life-meta|life-[^/]+|names-[^/]+|far0-[^/]+)\.pack$|\/bay\/(?:places\.json|map\.bin)$/
  for (const [name, r] of Object.entries(results)) {
    if (r.errors.length) failures.push(`${name}: page errors (${r.errors.join('; ')})`)
    if (r.wire.notFound.length) failures.push(`${name}: 404s (${r.wire.notFound.join(', ')})`)
    if (r.wire.duplicates.length) failures.push(`${name}: duplicate fetches (${r.wire.duplicates.map((d) => `${d.path} x${d.count}`).join(', ')})`)
    const leaked = (r.wire.files ?? []).filter((f) => f.status === 200 && DEFERRED_BEFORE_INTERACTIVE.test(f.path)).map((f) => f.path)
    if (leaked.length) failures.push(`${name}: deferred assets fetched before firstPicture (${leaked.join(', ')})`)
    const limitMB = name === 'warm' ? 2.0 : 8.0
    if (r.wire.brMB > limitMB) failures.push(`${name}: pre-interactive wire ${r.wire.brMB} MB br exceeds ${limitMB} MB budget`)
  }
  if (results.warm && results.warm.wire.revalidated.some((p) => /\/loader-/.test(p))) {
    failures.push(`warm: loader assets revalidated instead of immutable (${results.warm.wire.revalidated.join(', ')})`)
  }
  if (failures.length) {
    console.error('\nFAIL:\n  ' + failures.join('\n  '))
    process.exit(1)
  }
  console.log('\nall load-metrics checks ok')
}
