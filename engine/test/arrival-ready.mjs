// Is the game ready when the loader says it is? (owner, 2026-12-09: "Loading screen ends long before the game actually
// finishes loading - you transition to map while it's lagging, then you transition to a player character and it takes
// another 10-20 seconds until it's interactive.") The real SF page, opened cold as a player opens it (the arrival on,
// no `webdriver` flag, the owner's window and saved settings), every frame's gap and every long task kept from the
// first script on, and the moments that matter marked: the loader gone, the map up, the player down (`explore.state`
// 'in'). It fails unless:
//   - as the player lands, nothing the loader was held for is still loading (engine.behind: the game's pieces, its
//     shaders, the world's boxes round the eye, street life), the last car is made, and at most LANDING_SECTORS boxes of
//     the world are wanted (the old page landed with 11,700 to 14,000 still to make, and ran at 3-5 fps for 20 s on an iGPU);
//   - from the loader's end to the player down, no frame takes longer than HITCH ms (the map and its drops are smooth);
//   - from the player down on, the page is playable at once: over the first SETTLE_S seconds no frame takes longer
//     than HITCH ms, and no second of them has its main thread blocked by long tasks for more than BLOCKED_MS.
// The bounds are a player's (a frame over a quarter second is a visible stall; a second with half of it blocked is
// one where keys do not answer), not this run's.
//
//   node test/arrival-ready.mjs [--profile desktop-ultrawide|desktop|phone] [--prefs auto|min|med|high|ultra]
//                               [--url https://voxels.world/ | --dist <folder> [--built | --code <engine folder>]] [--after 30]
//                               [--json file] [--headed] [--throttle] [--query sound=0&...]
//
// `--query` adds to the page's address (to take one piece out and see whether a stall goes with it).
// `--throttle` opens it on a 25 Mbit/s link with 40 ms of latency (as test/sf-loader.mjs does).
//
// `--code` serves another checkout's page over the built folder (a before beside an after).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { arg, CHROME, has, here, holders, launchChrome, quiet, turn } from './kit.mjs'

const PROFILES = {
  'desktop-ultrawide': { viewport: { width: 3384, height: 1289 }, deviceScaleFactor: 1 },
  desktop: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
  phone: { viewport: { width: 440, height: 755 }, screen: { width: 440, height: 956 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
}
/** A frame longer than this is a stall a player sees. */
export const HITCH = 250
/** Seconds after landing that must already be playable. */
export const SETTLE_S = 5
/** Most of a second the page's thread may spend in long tasks while it is meant to be playable. */
export const BLOCKED_MS = 500
/** Most boxes of the world still to make as the player lands: what this machine's iGPU makes in under half a second (about 2,500 a second measured under the map). */
export const LANDING_SECTORS = 1000

const profileName = arg('profile', 'desktop-ultrawide'), prefs = arg('prefs', 'ultra')
const after = Number(arg('after', '30'))
if (!PROFILES[profileName]) { console.error(`--profile is one of ${Object.keys(PROFILES).join(', ')}`); process.exit(1) }

const url = arg('url', '')
let site
if (url) site = { url, address: url, stop: () => {}, commit: 'deployed' }
else {
  const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
  if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`${join(dist, 'sf', 'index.html')} is missing: pass --dist <a built SF folder>`); process.exit(3) }
  if (has('built')) {
    const { plain } = await import('../player/serve.mjs')
    const served = await plain(dist, '127.0.0.1', 0)
    site = { ...served, commit: 'the built folder', address: `${served.url}/sf/index.html` }
  } else {
    const { overlay } = await import('./sf-overlay.mjs')
    const served = await overlay(dist, resolve(arg('code', here)))
    site = { ...served, address: `${served.url}/sf/index.html` }
  }
}

const peers = () => holders().filter((h) => h.pid !== process.pid).map((h) => `pid ${h.pid} (${h.what})`)
// (Everything from taking the GPU on is undone in the `finally` below, a launch that fails or Ctrl-C included.)
let giveBack = null, giveQuiet = null, browser = null, peersAtStart = []
let out = null
const undo = async () => {
  await browser?.close().catch(() => {})
  site.stop?.()
  giveQuiet?.()
  giveBack?.()
  giveQuiet = giveBack = null
}
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { void undo().finally(() => process.exit(130)) })
try {
giveBack = await turn()
giveQuiet = await quiet({ within: 600_000 })
peersAtStart = peers()
browser = await launchChrome({ ...CHROME, headless: !has('headed'), args: [...CHROME.args, '--disable-blink-features=AutomationControlled'] })
const context = await browser.newContext({ ...PROFILES[profileName], bypassCSP: true })
if (prefs !== 'auto') {
  await context.addInitScript((tier) => {
    try { localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: tier, autoDetect: false })) } catch { /* the page detects */ }
  }, prefs)
}
await context.addInitScript(() => {
  const R = (globalThis.__ready = { frames: [], longs: [], marks: {}, samples: [], moved: null, errors: [], loafs: [] })
  addEventListener('error', (e) => R.errors.push(String(e.message).slice(0, 200)))
  addEventListener('unhandledrejection', (e) => R.errors.push(String(e.reason?.message ?? e.reason).slice(0, 200)))
  const sample = (t) => {
    const e = globalThis.engine
    if (!e) return
    const st = e.world?.stats, sh = e.shaders
    const car = e.homecoming?.car
    R.samples.push({ t, wanted: st?.wanted ?? -1, stale: st?.stale ?? -1, sh: sh ? `${sh.compiled}/${sh.total}${sh.ready ? ' ready' : ''}` : '', fetches: performance.getEntriesByType('resource').length, at: e.pose ? [e.pose.x, e.pose.z] : null, waits: [...(e.behind?.() ?? []), ...(car === 'asked' ? ['last car'] : []), ...(e.homecoming && !e.homecoming.stand ? ['footing'] : [])] })
  }
  setInterval(() => sample(performance.now()), 250)
  // (One more the moment they land, so what is still loading then is read then, not up to 250 ms before.)
  const mark = (name) => { if (R.marks[name] === undefined) { R.marks[name] = performance.now(); if (name === 'in') sample(R.marks.in) } }
  const tick = (t) => {
    R.frames.push(t)
    const el = document.getElementById('loading')
    if (el && !R.marks.loaderSeen) mark('loaderSeen')
    if (R.marks.loaderSeen && (!el || el.classList.contains('done'))) mark('loaderDone')
    if (document.documentElement.classList.contains('arriving')) mark('arriving')
    const st = globalThis.engine?.explore?.state
    if (st === 'going') mark('going')
    if (st === 'in') mark('in')
    if (document.documentElement.dataset.failed === '1') mark('failed')
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) R.longs.push([e.startTime, e.duration]) }).observe({ type: 'longtask', buffered: true })
  } catch { /* no long tasks said */ }
  // Which scripts a long frame ran (Chrome's long-animation-frame entries): what a stall is, not only when.
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.duration < 150) continue
        R.loafs.push([e.startTime, e.duration, (e.scripts ?? []).filter((x) => x.duration >= 20).map((x) => `${x.invoker || x.invokerType} ${String(x.sourceURL ?? '').replace(/[?#].*$/, '').split('/').slice(-2).join('/')}${x.sourceFunctionName ? ` ${x.sourceFunctionName}` : ''}${x.sourceCharPosition >= 0 ? ` @${x.sourceCharPosition}` : ''} (${x.invokerType}) ${Math.round(x.duration)} ms`), Math.round(e.styleAndLayoutStart ? e.startTime + e.duration - e.styleAndLayoutStart : 0)])
      }
    }).observe({ type: 'long-animation-frame', buffered: true })
  } catch { /* not this browser */ }
})

const page = await context.newPage()
if (has('throttle')) {
  const link = await context.newCDPSession(page)
  await link.send('Network.enable')
  await link.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 25e6 / 8, uploadThroughput: 5e6 / 8 })
}
  console.log(`arrival-ready: ${site.address} (${site.commit ?? ''}), ${profileName}, prefs ${prefs}`)
  const query = arg('query', '')
  await page.goto(query ? `${site.address}${site.address.includes('?') ? '&' : '?'}${query}` : site.address)
  await page.waitForFunction(() => globalThis.__ready?.marks.in || globalThis.__ready?.marks.failed, null, { timeout: 300_000, polling: 250 })
  const failed = await page.evaluate(() => globalThis.__ready.marks.failed)
  if (failed) throw new Error('the realm failed as it started')
  // Keys answer? W held from the moment the player is down until they have moved half a metre (or 15 s).
  await page.mouse.click(PROFILES[profileName].viewport.width / 2, PROFILES[profileName].viewport.height / 2).catch(() => {})
  const from = await page.evaluate(() => [globalThis.engine.pose.x, globalThis.engine.pose.z])
  await page.keyboard.down('KeyW')
  const moved = await page.waitForFunction((f) => {
    const p = globalThis.engine.pose
    return Math.hypot(p.x - f[0], p.z - f[1]) > 0.5 ? performance.now() : false
  }, from, { timeout: 15_000, polling: 'raf' }).then((h) => h.jsonValue(), () => null)
  await page.keyboard.up('KeyW')
  await page.evaluate((m) => { globalThis.__ready.moved = m }, moved)
  await page.waitForTimeout(after * 1000)
  out = await page.evaluate(() => ({ ...globalThis.__ready, loads: performance.getEntriesByType('resource').map((r) => [r.name.replace(/[?#].*$/, '').split('/').slice(-2).join('/'), r.startTime, r.responseEnd]) }))
} finally {
  await undo()
}

const { frames, longs, marks, samples, moved, errors } = out
const peersAfter = peers()
if (peersAtStart.length || peersAfter.length) console.log(`  VOID: another job held the GPU (${[...peersAtStart, ...peersAfter].join(', ')})`)
if (errors.length) console.log(`  page errors: ${errors.slice(0, 5).join(' | ')}`)
const gapsIn = (a, b) => {
  const g = []
  for (let i = 1; i < frames.length; i++) if (frames[i] > a && frames[i] <= b) g.push([frames[i], frames[i] - frames[i - 1]])
  return g
}
const blockedIn = (a, b) => longs.reduce((s, [t, d]) => s + Math.max(0, Math.min(b, t + d) - Math.max(a, t)), 0)
const s = (ms) => (ms / 1000).toFixed(2) + ' s'
const T = (name) => marks[name] !== undefined ? s(marks[name]) : '—'
console.log(`  loader up ${T('loaderSeen')}, loader done ${T('loaderDone')}, map up ${T('going')}, player down ${T('in')}`)

const end = frames[frames.length - 1]
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const worst = (g) => g.reduce((m, x) => (x[1] > m[1] ? x : m), [0, 0])

// (Without these marks the checks below would read nothing and pass.)
check(marks.loaderDone !== undefined && marks.going !== undefined && marks.in !== undefined, `the loader went (${T('loaderDone')}), the map was shown (${T('going')}) and the player came down (${T('in')})`)
if (marks.loaderDone === undefined || marks.going === undefined || marks.in === undefined) { console.log('arrival-ready: FAIL'); process.exit(1) }
// The arrival itself: loader gone to player down.
const arr = gapsIn(marks.loaderDone ?? marks.going, marks.in)
const wArr = worst(arr)
// (What a stall over the drops comes after: the files asked for in the second before it, and the long tasks in it.)
if (wArr[1] > HITCH) {
  const asked = (out.loads ?? []).filter(([, t]) => t >= wArr[0] - wArr[1] - 1000 && t <= wArr[0]).map(([n, t]) => `${n} at ${s(t)}`)
  const tasks = longs.filter(([t, d]) => t + d >= wArr[0] - wArr[1] && t <= wArr[0]).map(([t, d]) => `${d.toFixed(0)} ms at ${s(t)}`)
  console.log(`  before the worst frame of the drops: asked for ${asked.length ? asked.slice(0, 12).join(', ') : 'nothing'}; long tasks ${tasks.length ? tasks.join(', ') : 'none'}`)
  for (const [t, d, scripts, layout] of (out.loafs ?? []).filter(([t, d]) => t + d >= wArr[0] - wArr[1] - 50 && t <= wArr[0])) {
    console.log(`  a long frame of ${d.toFixed(0)} ms at ${s(t)} (+${s(t - marks.loaderDone)} from the loader's end): ${scripts.length ? scripts.join('; ') : 'no script over 20 ms'}, style and layout ${layout} ms`)
  }
}
check(wArr[1] <= HITCH, `the map and its drops: worst frame ${wArr[1].toFixed(0)} ms at ${s(wArr[0])} (bound ${HITCH} ms), ${arr.filter((x) => x[1] > HITCH).length} over it, long tasks ${blockedIn(marks.loaderDone ?? marks.going, marks.in).toFixed(0)} ms over ${s(marks.in - (marks.loaderDone ?? marks.going))}`)

// After landing: second by second.
const perSec = []
for (let t = marks.in; t + 1000 <= end; t += 1000) {
  const g = gapsIn(t, t + 1000)
  perSec.push({ at: (t - marks.in) / 1000, fps: g.length, worst: Math.round(worst(g)[1]), blocked: Math.round(blockedIn(t, t + 1000)) })
}
console.log('  after landing (s: fps / worst frame ms / long-task ms):')
console.log('   ' + perSec.map((p) => `${p.at.toFixed(0)}:${p.fps}/${p.worst}/${p.blocked}`).join('  '))
const firstSettle = perSec.slice(0, SETTLE_S)
const wIn = Math.max(...firstSettle.map((p) => p.worst)), bIn = Math.max(...firstSettle.map((p) => p.blocked))
check(wIn <= HITCH, `first ${SETTLE_S} s after landing: worst frame ${wIn} ms (bound ${HITCH} ms)`)
check(bIn <= BLOCKED_MS, `first ${SETTLE_S} s after landing: most-blocked second ${bIn} ms of long tasks (bound ${BLOCKED_MS} ms)`)
// When it actually became playable: the start of the first 3 s run with no frame over HITCH and no second over BLOCKED_MS.
let readyAt = null
for (let i = 0; i + 3 <= perSec.length; i++) if (perSec.slice(i, i + 3).every((p) => p.worst <= HITCH && p.blocked <= BLOCKED_MS)) { readyAt = perSec[i].at; break }
// As they land: what was the loader held for, and is it in?
{
  const x = samples.reduce((b, y) => (y.t <= marks.in ? y : b), samples[0])
  const left = (x?.waits ?? []).filter((w) => !w.startsWith('world'))
  check(left.length === 0, `as they land, nothing the loader waited for is still loading (${left.length ? left.join(', ') : 'none'})`)
  check(x && x.wanted >= 0 && x.wanted <= LANDING_SECTORS, `as they land, ${x?.wanted} boxes of the world are still to make (bound ${LANDING_SECTORS})`)
}
check(moved !== null && moved - marks.in <= 1000, `keys answer: W moved the player ${moved === null ? 'not at all in 15 s' : `${((moved - marks.in) / 1000).toFixed(2)} s after landing`} (bound 1 s)`)
// What the loader waited for, and how long each was the last thing it waited for.
{
  const last = {}
  for (let i = 1; i < samples.length; i++) {
    const x = samples[i]
    if (x.t > (marks.loaderDone ?? Infinity)) break
    for (const w of x.waits ?? []) last[w] = x.t
  }
  const said = Object.entries(last).sort((a, b) => b[1] - a[1]).map(([w, t]) => `${w} until ${s(t)}`)
  console.log(`  the loader waited for: ${said.length ? said.join(', ') : 'nothing it names'}`)
}
// What was still loading as and after they landed.
const at = (t) => samples.reduce((b, x) => (x.t <= t ? x : b), samples[0])
for (const dt of [0, 2000, 5000, 10000, 20000]) {
  const x = at(marks.in + dt)
  if (x) console.log(`  +${dt / 1000} s: sectors wanted ${x.wanted}, stale ${x.stale}, shaders ${x.sh}, requests so far ${x.fetches}`)
}
const meanFps = (ps) => (ps.length ? ps.reduce((n, p) => n + p.fps, 0) / ps.length : 0).toFixed(1)
console.log(`  frames a second: first 5 s down ${meanFps(perSec.slice(0, 5))}, 5-15 s ${meanFps(perSec.slice(5, 15))}, last 10 s ${meanFps(perSec.slice(-10))}`)
console.log(`  playable from ${readyAt === null ? 'never in the window' : `${readyAt} s after landing`}`)

if (arg('json', '')) {
  const file = resolve(arg('json', ''))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ marks, perSec, longs, readyAt, moved, samples, profile: profileName, prefs, site: site.address }, null, 1))
}
console.log(failures.length ? `FAILED: ${failures.length}` : 'passed')
process.exit(failures.length ? 1 : 0)
