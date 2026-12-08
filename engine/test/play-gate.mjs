// San Francisco played as the owner plays it, and judged as he would judge it (#940). The real page in Chrome with
// WebGPU, in the window and with the saved settings a player has, entered as a player enters it (no `webdriver` flag,
// so the page probes the GPU and picks its tier as it does for him), then a night police chase at speed. Every frame's
// gap is kept with the GPU's time, the governor's state and the thread's laps, and test/play-verdict.mjs says whether
// that was smooth: the same verdict that fails the sessions he reported by hand on 2026-12-08.
//
//   node test/play-gate.mjs [--profile desktop-ultrawide|desktop|phone] [--prefs auto|min|med|high|ultra]
//                           [--url https://voxels.world/ | --dist <folder> [--built | --code <engine folder>]]
//                           [--seconds 30] [--stand] [--seed 1] [--wait 600] [--json file] [--headed]
//
//   --profile  the window: `desktop-ultrawide` is the owner's (3384 x 1289 at 1), `desktop` 1920 x 1080, `phone` an
//              iPhone's (440 x 755 at 3, touch)
//   --prefs    the saved Graphics setting: `auto` is a first visit (the page detects its tier), a tier's name is that
//              tier chosen in Settings, as the owner's desktop has `ultra`
//   --url      a deployed site (what players have now); otherwise this checkout's page (or `--code`'s) over a built
//              folder (`--dist`, ENGINE_SF_DIST or dist-sf), or with `--built` that folder as it was built
//   --stand    no chase: the page stands where it lands for `--seconds` (what the place itself costs)
//
// Nothing here is relative to the machine: a GPU too slow for the tier the page chose is the page's fault (its tier,
// its governor), and the verdict names which. What does void a run is another check drawing on the same GPU: then it
// exits 2 and says who, and proves nothing either way. Exit 3: the page crashed or could not be played, nothing judged.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { arg, CHROME, has, here, holders, launchChrome, quiet, turn } from './kit.mjs'
import { judgePlay, sayVerdict } from './play-verdict.mjs'

export const PROFILES = {
  'desktop-ultrawide': { viewport: { width: 3384, height: 1289 }, deviceScaleFactor: 1 },
  desktop: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
  phone: { viewport: { width: 440, height: 755 }, screen: { width: 440, height: 956 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
}
const TIERS = ['min', 'med', 'high', 'ultra']

const profileName = arg('profile', 'desktop-ultrawide'), prefs = arg('prefs', 'auto')
const seconds = Number(arg('seconds', '30')), seed = Number(arg('seed', '1')), stand = has('stand')
if (!PROFILES[profileName]) { console.error(`--profile is one of ${Object.keys(PROFILES).join(', ')}`); process.exit(1) }
if (prefs !== 'auto' && !TIERS.includes(prefs)) { console.error(`--prefs is auto or one of ${TIERS.join(', ')}`); process.exit(1) }

const url = arg('url', '')
let site
if (url) site = { url: url.replace(/\/+$/, ''), address: url, stop: () => {}, commit: 'deployed' }
else {
  const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
  if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`FAILED: nothing was judged\n  ${join(dist, 'sf', 'index.html')} is missing: build SF (node sf/build.mjs --fast --out <dir>) and pass --dist <dir>`); process.exit(3) }
  if (has('built')) {
    const { plain } = await import('../player/serve.mjs')
    const served = await plain(dist, '127.0.0.1', 0)
    // Which build is judged, said: a folder built days ago is not the head the claim is made for.
    let which = 'the built folder'
    try {
      const release = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8')).release
      which = `the built folder, release ${String(release).slice(0, 8)}, built ${statSync(join(dist, 'sf', 'index.html')).mtime.toISOString().slice(0, 10)}`
    } catch { /* said as the folder alone */ }
    site = { ...served, commit: which, address: `${served.url}/sf/index.html` }
  } else {
    const { overlay } = await import('./sf-overlay.mjs')
    const served = await overlay(dist, resolve(arg('code', here)))
    site = { ...served, address: `${served.url}/sf/index.html` }
  }
}

const giveBack = await turn()
// Every turn on the GPU, so that no other check draws beside this one (kit.mjs `quiet`); after `--wait` seconds without
// them it runs anyway, and the run is void if anyone else held a turn while it did.
const giveQuiet = await quiet({ within: Number(arg('wait', '600')) * 1000 })
const peers = () => holders().filter((h) => h.pid !== process.pid).map((h) => `pid ${h.pid} (${h.what})`)
const peersAtStart = peers()
// (As a player's browser: with `webdriver` set the page skips its GPU probe and takes a tier no player gets.)
const browser = await launchChrome({ ...CHROME, headless: !has('headed'), args: [...CHROME.args, '--disable-blink-features=AutomationControlled'] })
const context = await browser.newContext({ ...PROFILES[profileName], bypassCSP: true })
if (prefs !== 'auto') {
  await context.addInitScript((tier) => {
    try { localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: tier, autoDetect: false })) } catch { /* no storage: the page detects */ }
  }, prefs)
}
// Every frame, from before the page's own code: its gap, and once a second what the page says of itself.
await context.addInitScript(() => {
  const G = (globalThis.__play = { on: false, gaps: [], samples: [], stalls: [], lapMost: {}, gpuSum: 0, gpuN: 0, lastSample: 0 })
  let last = 0
  const tick = (now) => {
    const e = globalThis.engine
    if (G.on && last && e) {
      const gap = now - last
      G.gaps.push(gap)
      const laps = e.laps ?? {}
      for (const k in laps) { const v = laps[k]; if (typeof v === 'number' && v > (G.lapMost[k] ?? 0)) G.lapMost[k] = v }
      const gpuMs = typeof e.gpuMs === 'number' ? e.gpuMs : 0
      if (gpuMs > 0) { G.gpuSum += gpuMs; G.gpuN++ }
      if (gap > 150 && G.stalls.length < 40) G.stalls.push({ gapMs: gap, gpuMs, scale: e.scale, laps: { ...laps } })
      if (now - G.lastSample >= 1000) {
        const g = e.governor
        G.samples.push({ at: now, gpuMs: G.gpuN ? G.gpuSum / G.gpuN : 0, scale: e.scale, governor: g ? { role: g.role, scale: g.scale, floor: g.floor, shed: g.shed } : null, laps: G.lapMost, kmh: Math.abs(e.alive?.telemetry?.kmh ?? 0) })
        G.lapMost = {}; G.gpuSum = 0; G.gpuN = 0; G.lastSample = now
      }
    }
    last = now
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
})
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (e) => { pageErrors.push(e.message.slice(0, 200)); console.log(`  page error: ${e.message.slice(0, 200)}`) })

let code = 1
try {
  const t0 = Date.now()
  const address = new URL(site.address)
  if (stand) address.searchParams.set('hour', arg('hour', '21.5'))
  await page.goto(address.href)
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore), null, { timeout: 300_000 })
  if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) throw new Error(`the realm failed as it started: ${await page.evaluate(() => document.body.innerText.trim().replace(/\s+/g, ' ').slice(0, 300))}`)
  await page.evaluate(() => void globalThis.engine.explore.go())
  await page.waitForFunction(() => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, null, { timeout: 90_000 })
  const device = await page.evaluate(async () => {
    const e = globalThis.engine, r = e.graphics?.resolution ?? {}, c = document.querySelector('canvas')
    let adapter = null
    try { const i = (await navigator.gpu.requestAdapter())?.info; adapter = i ? { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description } : null } catch { /* said as null */ }
    return { tier: e.tiles?.device ?? null, preset: e.graphics?.preset ?? null, autoDetected: e.graphics?.autoDetected ?? null, detected: r.detected ?? null, targetFps: r.target ?? null, window: [innerWidth, innerHeight], dpr: devicePixelRatio, canvas: c ? [c.width, c.height] : null, adapter, build: e.build ?? null }
  })
  console.log(`in the city in ${Math.round((Date.now() - t0) / 100) / 10} s (${site.commit ?? 'this checkout'}): ${JSON.stringify(device)}`)
  if (prefs !== 'auto' && device.preset !== prefs) throw new Error(`the page runs ${device.preset}, not the ${prefs} it was given: the saved setting was not read`)

  let chase = null
  if (!stand) {
    const { NIGHT_CHASE_WAYPOINTS, runHighSpeedDriveBeat, setupScenario } = await import('./scenarios.mjs')
    const setup = await setupScenario(page, 'night-police-chase', { seed, inject: Boolean(url) || has('built') || resolve(arg('code', here)) !== resolve(here) })
    if (!setup?.ok) throw new Error('the night police chase could not be set up')
    console.log(`the chase was set up in ${Math.round(setup.setupMs / 100) / 10} s`)
    // The driver's first look at the roads builds the street's index (40 ms on a bundled page): done here, before the
    // window opens, so the check's own start is not counted as the game's.
    const warmMs = await page.evaluate(async () => {
      const e = globalThis.engine, t0 = performance.now()
      try { e.street?.roads?.(e.pose.x * 10, e.pose.z * 10, 3000) } catch { /* the driver will say */ }
      const took = performance.now() - t0
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      return Math.round(took * 10) / 10
    })
    console.log(`the driver's first look at the roads took ${warmMs} ms (before the window)`)
    await page.evaluate(() => { globalThis.__play.on = true; globalThis.__play.lastSample = performance.now() })
    chase = await runHighSpeedDriveBeat(page, { durationSec: seconds, seed: setup.seed, waypoints: NIGHT_CHASE_WAYPOINTS, targetKmh: 165, weave: true })
  } else {
    await page.evaluate(() => { globalThis.__play.on = true; globalThis.__play.lastSample = performance.now() })
    await page.waitForTimeout(seconds * 1000)
  }
  const got = await page.evaluate(() => { const G = globalThis.__play; G.on = false; return { gaps: G.gaps, samples: G.samples, stalls: G.stalls, told: globalThis.engine.recorder?.summary?.() ?? null, governor: globalThis.engine.governor ?? null } })
  const peersAtEnd = peers()

  const sorted = [...got.gaps].sort((a, b) => a - b)
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0
  const r1 = (n) => Math.round(n * 10) / 10
  const summary = {
    durationS: r1(got.gaps.reduce((n, g) => n + g, 0) / 1000),
    frames: got.gaps.length,
    fpsP50: pct(0.5) > 0 ? Math.round(1000 / pct(0.5)) : 0,
    fpsP95: pct(0.95) > 0 ? Math.round(1000 / pct(0.95)) : 0,
    worstGapMs: r1(sorted.at(-1) ?? 0),
    stalls: got.gaps.filter((g) => g > 150).length,
  }
  const verdict = judgePlay({ summary, targetFps: device.targetFps ?? 60, samples: got.samples, stalls: got.stalls })
  const label = `${profileName}, ${prefs === 'auto' ? `auto (${device.preset})` : prefs}, ${stand ? 'standing' : 'night chase'}`
  console.log(`\n${sayVerdict(verdict, label)}`)
  if (chase) console.log(`  the chase: ${JSON.stringify({ distM: chase.distM, maxKmh: chase.maxKmh, avgKmh: chase.avgKmh, unsticks: chase.unsticks, driverMs: chase.driverMs, driverWorstMs: chase.driverWorstMs })}`)
  if (got.told) console.log(`  the recorder's own summary of the whole session: median ${got.told.fpsP50} fps, slow frames ${got.told.fpsP95} fps, ${got.told.stalls} stalls, worst ${got.told.worstGapMs} ms, anomalies ${JSON.stringify(got.told.anomaliesByKind ?? {})}`)
  const contended = [...new Set([...peersAtStart, ...peersAtEnd])]
  const out = { profile: profileName, prefs, stand, seconds, seed, site: url || site.commit, device, summary, verdict, governor: got.governor, recorder: got.told, chase, contended, pageErrors, samples: got.samples, stalls: got.stalls.slice(0, 10) }
  const json = arg('json', '')
  if (json) { mkdirSync(dirname(resolve(json)), { recursive: true }); writeFileSync(resolve(json), JSON.stringify(out, null, 1)) }
  // The chase's driver steers from the page's own thread (scenarios.mjs): if it ever held that thread, the check was
  // part of the stutter it reports.
  // Half a frame: the verdict's smallest fault is a slow frame of two frame times, so a frame that was on time needs a
  // whole extra frame time to become one; half of that leaves a margin of two. (A quarter voided honest runs on a busy
  // GPU-bound page, where the driver's 1.4 s road refresh took 5 to 7 ms.)
  const DRIVER_TICK_MS = Math.round((1000 / (device.targetFps ?? 60) / 2) * 10) / 10
  if (contended.length) {
    console.error(`\nVOID: other checks drew on this GPU during the run (${contended.join('; ')}): the timings prove nothing either way. Run it again alone.`)
    code = 2
  } else if (chase && chase.driverWorstMs > DRIVER_TICK_MS) {
    console.error(`\nVOID: the check's own driver held the page's thread for ${chase.driverWorstMs} ms in one tick (over ${DRIVER_TICK_MS} ms): the timings include the check. Fix the driver (scenarios.mjs runHighSpeedDriveBeat).`)
    code = 2
  } else if (pageErrors.length) {
    console.error(`\nFAILED\n  page errors: ${pageErrors.join(' | ')}`)
    code = 1
  } else if (!verdict.ok) {
    console.error(`\nFAILED: not smooth (${verdict.failures.map((x) => x.rule).join(', ')})`)
    code = 1
  } else {
    console.log('\nplay-gate: ok')
    code = 0
  }
} catch (e) {
  // Not a verdict: the page crashed, failed to start or could not be driven (exit 3), told apart from "not smooth".
  console.error(`\nFAILED: nothing was judged\n  ${e?.stack ?? e}`)
  code = 3
} finally {
  await browser.close().catch(() => {})
  site.stop?.()
  giveQuiet?.()
  giveBack()
}
process.exit(code)
