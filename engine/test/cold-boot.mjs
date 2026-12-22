// A first visit to San Francisco, timed as a new player's machine pays for it: a browser profile that has never seen
// the page AND a graphics driver that has never compiled its shaders. Every other load check runs on this machine's
// warm driver cache (`~/.cache/nvidia`, `~/.cache/mesa_shader_cache`), which hides most of a first visit's wait.
//
//   node test/cold-boot.mjs [--url https://voxels.world/ | --dist <folder> [--code <engine folder> | --built]] [--igpu]
//                           [--profile desktop|phone] [--prefs auto|min|med|high|ultra] [--mbit 25] [--latency 40]
//                           [--runs 1] [--warm] [--limit 400] [--query "a=1"] [--json file] [--shot file.png] [--top 15]
//                           [--shot-at 0,10,30] [--after 6]
//
//   --igpu     the Intel integrated GPU (test/kit.mjs), the weak machine most first visits resemble
//   --mbit     the link, paced by Chrome's own network emulation (0: unthrottled)
//   --after    how many seconds of play to time after the cover goes, while what was left to compile still compiles
//   --shot-at  seconds of play to take the pictures at, one file each. Pictures cost the page frames: a run with
//              --shot says when the city opened, not how it played
//   --warm     keep the driver's cache of the machine: what a reload costs, beside what a first visit does
//
// It prints when each loader stage ended, when the cover went, every slow compile with its wait for a slot, how many
// compiles ran at once, and what the boot gate degraded or failed. Exit 1: the page failed or never opened.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { arg, CHROME, has, here, IGPU, launchChrome, shotBuffer, turn } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { PROFILES } from './play-gate.mjs'

/** The compiles of a boot: how long they took, how many overlapped, and how long nothing was compiling before `until`. */
export function summarizeCompiles(compiles, until = Infinity) {
  const ran = compiles.filter((c) => c.end !== null && c.start < until).sort((a, b) => a.start - b.start)
  const edges = ran.flatMap((c) => [[c.start, 1], [Math.min(c.end, until), -1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let open = 0, peak = 0, busyMs = 0, from = 0
  for (const [at, step] of edges) {
    if (open > 0) busyMs += at - from
    from = at
    open += step
    peak = Math.max(peak, open)
  }
  return {
    count: ran.length,
    unfinished: compiles.filter((c) => c.end === null).length,
    peak,
    busyMs: Math.round(busyMs),
    summedMs: Math.round(ran.reduce((n, c) => n + Math.min(c.end, until) - c.start, 0)),
    lastEndMs: Math.round(ran.reduce((n, c) => Math.max(n, Math.min(c.end, until)), 0)),
  }
}

/** What a request was for, by its address: the groups a slow opening is argued about in. */
export function kindOf(address) {
  const path = new URL(address, 'http://x').pathname
  if (/\.(wasm)$/.test(path)) return 'core'
  if (/\.(m?js|ts|css|html)$/.test(path) || path.endsWith('/')) return 'code'
  if (/sculpted|\.glb$/.test(path)) return 'cars'
  if (/\.(mp3|m4a|wav|ogg)$/.test(path)) return 'sound'
  if (/\/(tiles|far|packs)\//.test(path) || /\.(far|bay)$/.test(path)) return 'city'
  if (/\.(chr|anim)$/.test(path) || /characters/.test(path)) return 'people'
  if (/\.(webp|png|jpg|svg|mp4|woff2|ktx2)$/.test(path)) return 'pictures'
  return 'other'
}

/** Play straight after the cover: its usual frame, its gaps over 50 and 250 ms, and the worst, with when it came. */
export function summarizeFrames(frames, openedAt) {
  if (!frames.length) return null
  const gaps = frames.map(([, ms]) => ms).sort((a, b) => a - b), at = (q) => gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * q))]
  const worst = frames.reduce((a, b) => (b[1] > a[1] ? b : a))
  return {
    seconds: Math.round((frames.at(-1)[0] - openedAt) / 100) / 10,
    medianMs: at(0.5), p99Ms: at(0.99), over50: gaps.filter((ms) => ms > 50).length, over250: gaps.filter((ms) => ms > 250).length,
    worstMs: worst[1], worstAfterMs: worst[0] - openedAt,
  }
}

/** The largest memory any one GPU process of this browser held (MB): what more compiles at once cost. Linux only. */
function watchGpuMemory(tag) {
  let peakMB = 0
  const text = (path) => { try { return readFileSync(path, 'utf8') } catch { return '' } }
  // The GPU process hides its environment, so it is known by the browser it descends from.
  const ours = (pid) => {
    for (let at = pid; at > 1; at = Number(/^PPid:\s+(\d+)/m.exec(text(`/proc/${at}/status`))?.[1] ?? 0)) if (text(`/proc/${at}/environ`).includes(tag)) return true
    return false
  }
  const look = () => {
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry) || !text(`/proc/${entry}/cmdline`).includes('--type=gpu-process') || !ours(Number(entry))) continue
      peakMB = Math.max(peakMB, Number(/^VmRSS:\s+(\d+)/m.exec(text(`/proc/${entry}/status`))?.[1] ?? 0) / 1024)
    }
  }
  const timer = setInterval(look, 250)
  return () => { clearInterval(timer); return Math.round(peakMB) || null }
}

/** Runs in the page before its own scripts: when each loader stage ended and when each pipeline was asked for and made. */
function probe() {
  const B = globalThis.__coldBoot = { stages: {}, details: [], compiles: [], frames: [], doneAt: null, failedAt: null }
  // Every frame gap once the cover is gone: what the compiles left for play cost the player.
  let last = null
  const tick = (now) => {
    if (B.doneAt !== null) { if (last !== null) B.frames.push([Math.round(now), Math.round((now - last) * 10) / 10]); last = now }
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  let loader
  Object.defineProperty(globalThis, 'villageLoading', {
    configurable: true,
    get: () => loader,
    set(value) {
      loader = value
      const wrap = (name, note) => {
        const made = value?.[name]
        if (typeof made === 'function') value[name] = function (...args) { note(...args); return made.apply(this, args) }
      }
      wrap('step', (stage) => { B.stages[stage] ??= Math.round(performance.now()) })
      wrap('stageProgress', (stage, share, detail) => {
        const said = detail?.replace(/\d+/g, '#')
        if (said && B.details.at(-1)?.[1] !== said) B.details.push([Math.round(performance.now()), said])
      })
      wrap('done', () => { B.doneAt ??= Math.round(performance.now()) })
      wrap('fail', () => { B.failedAt ??= Math.round(performance.now()) })
    },
  })
  const device = globalThis.GPUDevice?.prototype
  for (const name of ['createRenderPipelineAsync', 'createComputePipelineAsync', 'createRenderPipeline', 'createComputePipeline']) {
    const made = device?.[name]
    if (!made) continue
    device[name] = function (desc) {
      const row = { label: desc?.label || '(unlabelled)', sync: !name.endsWith('Async'), start: performance.now(), end: null }
      B.compiles.push(row)
      const out = made.call(this, desc)
      if (row.sync) row.end = performance.now()
      else out.then(() => { row.end = performance.now() }, () => { row.end = performance.now(); row.failed = true })
      return out
    }
  }
}

async function visit({ url, profile, prefs, mbit, latency, limitMs, afterMs, cold, shot, shotAt }) {
  // A driver cache of its own, empty: the drivers read these, and Chrome's own cache is already off (kit.mjs `CHROME`).
  const root = join(homedir(), '.cache', 'vw-cold-boot')
  mkdirSync(root, { recursive: true })
  const cache = mkdtempSync(join(root, 'run-'))
  const tag = `VW_COLD_BOOT=${cache}`
  const env = { VW_COLD_BOOT: cache, ...(cold ? { ...process.env, MESA_SHADER_CACHE_DIR: cache, __GL_SHADER_DISK_CACHE_PATH: cache, XDG_CACHE_HOME: cache } : process.env) }
  const browser = await launchChrome({ ...CHROME, env })
  const gpuMemory = watchGpuMemory(tag)
  try {
    const context = await browser.newContext({ ...PROFILES[profile] })
    await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
    await context.addInitScript(probe)
    // Headless on NVIDIA the world's canvas is blank in every picture unless it is mirrored, and mirroring costs frames.
    if (shot && !IGPU) await mirrorPage(context)
    if (prefs !== 'auto') await context.addInitScript((tier) => { try { localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: tier, autoDetect: false })) } catch { /* no storage */ } }, prefs)
    const page = await context.newPage()
    const errors = [], requests = new Map()
    page.on('pageerror', (e) => errors.push(e.message.slice(0, 300)))
    page.on('console', (m) => { if (/warning|error/.test(m.type())) errors.push(m.text().slice(0, 300)) })
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    if (mbit > 0) await cdp.send('Network.emulateNetworkConditions', { offline: false, latency, downloadThroughput: mbit * 125000, uploadThroughput: mbit * 125000 / 4 })
    let origin = null
    cdp.on('Network.requestWillBeSent', (e) => { origin ??= e.timestamp; requests.set(e.requestId, { url: e.request.url, at: Math.round((e.timestamp - origin) * 1000), end: null, bytes: 0 }) })
    cdp.on('Network.loadingFinished', (e) => { const r = requests.get(e.requestId); if (r) { r.end = Math.round((e.timestamp - origin) * 1000); r.bytes = e.encodedDataLength } })
    await page.goto(url, { waitUntil: 'commit', timeout: 60_000 })
    const read = () => page.evaluate(() => {
      const B = globalThis.__coldBoot, engine = globalThis.engine
      const cover = document.getElementById('loading')
      const paint = performance.getEntriesByName('first-contentful-paint')[0]
      return {
        now: Math.round(performance.now()),
        ...B,
        coverUp: Boolean(cover && !cover.classList.contains('done')),
        failReason: document.documentElement.dataset.failed === '1' ? document.documentElement.dataset.failReason || document.querySelector('.vw-fail')?.innerText || 'failed' : null,
        fcpMs: paint ? Math.round(paint.startTime) : null,
        gate: engine?.bootGate ?? null,
        tier: engine?.graphics?.tier ?? engine?.graphics?.preset ?? null,
        registry: engine?.pipelineRegistry?.() ?? null,
        shaders: engine?.shaders ? { compiled: engine.shaders.compiled, total: engine.shaders.total, late: engine.shaders.latePipelineCompiles } : null,
      }
    })
    const started = Date.now()
    const due = shot ? [...shotAt] : []
    let state = null
    while (Date.now() - started < limitMs) {
      await page.waitForTimeout(500)
      state = await read().catch(() => state)
      if (state?.failReason || (state?.doneAt && !due.length && state.now > state.doneAt + afterMs)) break
      if (due.length && state?.doneAt && state.now >= state.doneAt + due[0]) {
        const at = due.shift()
        await shotBuffer(page).then((png) => writeFileSync(shotAt.length > 1 ? shot.replace(/(\.\w+)?$/, `-${at / 1000}s$1`) : shot, png)).catch((e) => errors.push(`picture at ${at} ms: ${e.message}`))
      }
    }
    const wire = [...requests.values()].filter((r) => r.end !== null && !r.url.startsWith('data:') && !r.url.startsWith('blob:'))
    return { ...state, gpuPeakMB: gpuMemory(), wire, errors: [...new Set(errors)].slice(0, 12) }
  } finally {
    gpuMemory()
    await browser.close().catch(() => {})
    rmSync(cache, { recursive: true, force: true })
  }
}

const s = (ms) => (ms === null || ms === undefined ? '—' : `${(ms / 1000).toFixed(1)} s`)

export function report(run, top = 15) {
  const c = summarizeCompiles(run.compiles, run.doneAt ?? Infinity)
  const before = run.wire.filter((r) => r.end <= (run.doneAt ?? Infinity)), mb = (list) => (list.reduce((n, r) => n + r.bytes, 0) / 1e6).toFixed(1)
  const kinds = Map.groupBy(before, (r) => kindOf(r.url))
  const lines = [
    run.doneAt ? `  opened at ${s(run.doneAt)}` : `  NEVER OPENED: ${run.failReason ?? `still loading at ${s(run.now)}`}`,
    `  first paint ${s(run.fcpMs)} · tier ${run.tier ?? '?'} · GPU process peak ${run.gpuPeakMB ?? '?'} MB`,
    `  downloaded before that: ${before.length} requests, ${mb(before)} MB (${[...kinds].map(([k, list]) => [k, Number(mb(list))]).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(' · ')})`,
    `  stages ended: ${Object.entries(run.stages).map(([k, v]) => `${k} ${s(v)}`).join(' · ')}`,
    `  compiles before that: ${c.count} (${run.compiles.filter((r) => r.sync).length} blocking) · ${s(c.summedMs)} of work in ${s(c.busyMs)} · up to ${c.peak} at once · last ended ${s(c.lastEndMs)}`,
  ]
  const play = run.doneAt ? summarizeFrames(run.frames, run.doneAt) : null, left = run.compiles.filter((r) => r.start > run.doneAt || r.end === null || r.end > run.doneAt)
  if (play) lines.push(
    `  play after it, ${play.seconds} s: usual frame ${play.medianMs} ms · slowest in a hundred ${play.p99Ms} ms · ${play.over50} gaps over 50 ms, ${play.over250} over 250 ms · worst ${play.worstMs} ms at +${s(play.worstAfterMs)}`,
    `  compiles left for play: ${left.length}, ${left.some((r) => r.end === null) ? `${left.filter((r) => r.end === null).length} not finished` : `finished at +${s(Math.max(0, ...left.map((r) => r.end)) - run.doneAt)}`} · in the frame's way: ${left.filter((r) => r.sync).length} · late ${run.registry?.latePipelineCompiles ?? '?'}, cold draws ${run.registry?.coldDrawCount ?? '?'}`,
  )
  const slow = run.compiles.map((r) => ({ ...r, ms: (r.end ?? run.now) - r.start })).sort((a, b) => b.ms - a.ms).slice(0, top)
  for (const r of slow) lines.push(`    ${s(r.ms).padStart(7)} at ${s(r.start).padStart(7)}  ${r.label}${r.sync ? ' (blocking)' : ''}${r.end === null ? ' (unfinished)' : ''}`)
  if (run.gate?.degraded?.length) lines.push(`  opened without: ${run.gate.degraded.join(', ')}`)
  for (const d of run.gate?.diagnostics ?? []) lines.push(`    ${s(d.atMs)} ${d.severity} ${d.message}`)
  return lines.join('\n')
}

async function main() {
  const profile = arg('profile', 'desktop'), runs = Number(arg('runs', '1')), top = Number(arg('top', '15'))
  if (!PROFILES[profile]) { console.error(`--profile is one of ${Object.keys(PROFILES).join(', ')}`); process.exit(1) }
  let site = { address: arg('url', ''), stop: () => {} }
  if (!site.address) {
    const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
    const served = has('built')
      ? await (await import('../player/serve.mjs')).plain(dist, '127.0.0.1', 0)
      : await (await import('./sf-overlay.mjs')).overlay(dist, resolve(arg('code', here)))
    site = { ...served, address: `${served.url}/sf/index.html` }
  }
  const url = new URL(site.address)
  for (const [k, v] of new URLSearchParams(arg('query', ''))) url.searchParams.set(k, v)
  const giveBack = await turn()
  const results = []
  try {
    for (let i = 0; i < runs; i++) {
      const run = await visit({
        url: url.href, profile, prefs: arg('prefs', 'auto'), mbit: Number(arg('mbit', '25')), latency: Number(arg('latency', '40')),
        limitMs: Number(arg('limit', '400')) * 1000, afterMs: Number(arg('after', '6')) * 1000, cold: !has('warm'), shot: arg('shot', null),
        shotAt: arg('shot-at', '0').split(',').map((n) => Number(n) * 1000),
      })
      results.push(run)
      console.log(`\n${url.href} · ${profile} · ${has('warm') ? 'warm' : 'cold'} driver · run ${i + 1} of ${runs}\n${report(run, top)}`)
      if (run.errors.length) console.log(`  said: ${run.errors.slice(0, 6).join('\n        ')}`)
    }
  } finally {
    giveBack()
    await site.stop?.()
  }
  const out = arg('json', null)
  if (out) writeFileSync(out, JSON.stringify(results, null, 1))
  process.exit(results.every((r) => r.doneAt) ? 0 : 1)
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main()
