// What the workbench source view's levels cost to draw (#947): the full source and its reduced game-weight copies
// (300K, 150K, 60K triangles with a 2K colour map and a 2K normal map) on the podium, timed in a window the size a
// player has and with the saved Graphics setting he has. Dev-only: the copies live beside the car's source on this
// machine (engine/sf/oracle-diff.mjs `sourceLevelPath`), never in the repository, so with none here it says so and
// skips.
//
//   node test/source-levels-perf.mjs [--profile desktop-ultrawide|hd|desktop] [--prefs ultra|high|med|min|auto]
//                                    [--levels full,300k,150k,60k] [--scale 1] [--seconds 6] [--json file] [--headed]
//                                    [--wait 600] [--workbench-dir dir]   (else VW_WORKBENCH_DIR, else <tmpdir>/vw-workbench)
//
// Each level is its own page, so no reading mixes two levels. In it the frame is timed with the level shown and then
// with `engine.off` `hero` (which is what gates the source view), at a render scale pinned for both (`--scale`, 1 by
// default; `--scale free` leaves the governor its own). Hero off is not an empty podium: the stage then draws the
// engine's own baked voxel car (its cells, seats and wheels), so the difference (`vs voxel`) is what the level costs
// beside the car it stands in for, and below zero where it is the cheaper of the two. Each reading is one of:
//   - `gpu`: the frame's passes added up by the GPU's own clock (gpu-frame-cost.ts, #941), median and p95 of the
//     frames stamped after the state was set. Only where passes run in order (AMD, NVIDIA, Intel; never Apple).
//   - `burst`: a frame's time drawn back to back with no refresh waited for (`engine.burst`), the long burst less
//     the short one, so it is not snapped to the refresh. Every GPU, Apple's included; it includes the page's thread.
//   - `interval`: the time between animation frames (rAF), snapped to the refresh. It is the page's cadence, not frames
//     drawn: where the pacer lets refreshes go by undrawn it reads short beside the GPU's time.
// The window, the canvas's own size, the render scale and the adapter are said beside every number.
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { arg, CHROME, has, holders, launchChrome, quiet, serve, turn } from './kit.mjs'

const PROFILES = {
  'desktop-ultrawide': { viewport: { width: 3384, height: 1289 }, deviceScaleFactor: 1 },
  desktop: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
  hd: { viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 },
}
const LEVELS = ['full', '300k', '150k', '60k']
const TIERS = ['min', 'med', 'high', 'ultra']

// (An option given with nothing after it would quietly take its default: say so instead.)
for (const name of ['profile', 'prefs', 'levels', 'scale', 'seconds', 'wait', 'json', 'workbench-dir']) {
  const i = process.argv.indexOf(`--${name}`)
  if (i >= 2 && (i + 1 >= process.argv.length || process.argv[i + 1].startsWith('--'))) { console.error(`--${name} needs a value`); process.exit(1) }
}
const profileName = arg('profile', 'desktop-ultrawide'), prefs = arg('prefs', 'ultra')
const levels = arg('levels', LEVELS.join(',')).split(',').filter(Boolean)
const scaleArg = arg('scale', '1'), pinScale = scaleArg === 'free' ? null : Number(scaleArg)
const seconds = Number(arg('seconds', '6')), waitS = Number(arg('wait', '600'))
if (!PROFILES[profileName]) { console.error(`--profile is one of ${Object.keys(PROFILES).join(', ')}`); process.exit(1) }
if (prefs !== 'auto' && !TIERS.includes(prefs)) { console.error(`--prefs is auto or one of ${TIERS.join(', ')}`); process.exit(1) }
if (!levels.length || levels.some((l) => !LEVELS.includes(l))) { console.error(`--levels are of ${LEVELS.join(', ')}`); process.exit(1) }
if (pinScale !== null && !(pinScale > 0 && pinScale <= 1)) { console.error('--scale is a number in (0, 1] or free'); process.exit(1) }
if (!(seconds > 0 && seconds <= 60)) { console.error('--seconds is a number in (0, 60]'); process.exit(1) }
if (!(waitS >= 0 && Number.isFinite(waitS * 1000))) { console.error('--wait is a finite number of seconds, 0 or more'); process.exit(1) }

// The copies are on this machine or not at all: say which, and skip rather than fail where they are not.
const { heroVehicle } = await import('../sf/hero-vehicles.mjs')
const { sourceLevelPath } = await import('../sf/oracle-diff.mjs')
const { existsSync } = await import('node:fs')
const source = heroVehicle('rove')?.glb
const missing = !source || !existsSync(source) ? ['the source'] : levels.filter((l) => l !== 'full' && !existsSync(sourceLevelPath(source, l)))
if (missing.length) { console.log(`source-levels-perf: skipped (not on this machine: ${missing.join(', ')}${source ? ` beside ${source}` : ''})`); process.exit(0) }
// The staged car comes from a workbench bake cached on this machine (`VW_WORKBENCH_DIR`, else the server's own folder).
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')
const workbenchDir = resolve(arg('workbench-dir', process.env.VW_WORKBENCH_DIR ?? join(tmpdir(), 'vw-workbench')))
if (!existsSync(join(workbenchDir, 'rove.json'))) { console.log(`source-levels-perf: skipped (no workbench bake of the Rove in ${workbenchDir}: bake it in Studio, or name the folder with VW_WORKBENCH_DIR)`); process.exit(0) }

// (A parent that holds every turn and starts this one lends them: it is no competitor, though it is listed as holding.)
const lent = Boolean(process.env.ENGINE_TURN)
const others = () => holders().filter((h) => h.pid !== process.pid && !(lent && h.pid === process.ppid)).length
const giveBack = await turn()
// Every turn on the GPU, so no other check draws beside this one; after `--wait` seconds it runs anyway, void if anyone held a turn.
const giveQuiet = await quiet({ within: waitS * 1000 })
const peersAtStart = others()
const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10)
const rows = []
let device = null, code = 0, server = null, browser = null
try {
  server = await serve('/dev/null', ['--workbench', '--workbench-dir', workbenchDir])
  // (As a player's browser: with `webdriver` set the page skips its GPU probe and takes a tier no player gets.)
  browser = await launchChrome({ ...CHROME, headless: !has('headed'), args: [...CHROME.args, '--disable-blink-features=AutomationControlled'] })
  for (const level of levels) {
    const context = await browser.newContext({ ...PROFILES[profileName], bypassCSP: true })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)))
    // (The dev page reads a saved Graphics setting only inside a realm, so the tier a player saved is given as `quality`.)
    await page.goto(`${server.url}/city?stage=workbench&headless=1&orbit=0&source=${level === 'full' ? '1' : level}${prefs !== 'auto' ? `&quality=${prefs}` : ''}`)
    await page.waitForFunction(() => globalThis.engine?.workbench && globalThis.engine.frames > 30, null, { timeout: 180_000 })
    // The pack is fetched (and built the first time) after the stage is up: wait for the source view to be drawn.
    await page.waitForFunction((want) => {
      const w = globalThis.engine.workbench
      return Boolean(w.getSourceDisplay?.() && w.getSourceLevel?.() === want)
    }, level, { timeout: 300_000, polling: 1000 })
    const got = await page.evaluate(async ({ pinScale, seconds }) => {
      const e = globalThis.engine
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))
      const c = document.querySelector('canvas')
      let adapter = null
      try { const i = (await navigator.gpu.requestAdapter())?.info; adapter = i ? { vendor: i.vendor, architecture: i.architecture, description: i.description } : null } catch { /* null */ }
      const o = await e.oracle?.()
      const status = { displayed: Boolean(o?.isDisplayed()), level: e.workbench.getSourceLevel?.() ?? null }
      const governorScale = e.scale
      if (pinScale !== null) e.scale = pinScale
      const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null }
      const p95 = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] : null }
      const read = async () => {
        await wait(1500)   // the scale and the TAA history settle; then only frames drawn from here count
        const scales = new Set([e.scale])
        const f0 = e.frames, t0 = performance.now()
        const gaps = []
        let last = performance.now()
        const until = t0 + seconds * 1000
        while (performance.now() < until) {
          await new Promise((r) => requestAnimationFrame(r))
          const now = performance.now(); gaps.push(now - last); last = now
          scales.add(e.scale)
        }
        gaps.shift()
        await wait(200)   // stamps come back two or three frames late
        const trace = e.governor.costTrace ?? []
        // (The trace keeps 2048 frames: a run of `seconds` at 60 fps or under fits, so the new frames are its tail.)
        const fresh = trace.slice(Math.max(0, trace.length - (e.frames - f0))).map((row) => row[3]).filter((s) => s >= 0)
        let burst = null
        if (e.burst) {
          const rate = e.perf?.rate
          if (e.perf) e.perf.rate = 0
          let sum = 0, drew = true
          for (let k = 0; k < 2; k++) {
            // (A burst divides its time by the frames asked for: one the pacer let go by undrawn in part reads short.)
            const f0 = e.frames, a = await e.burst(6), f1 = e.frames, b = await e.burst(30), f2 = e.frames
            scales.add(e.scale)
            if (a.lost || b.lost || !(a.ms > 0.5) || !(b.ms > 0.5) || f1 - f0 < 6 || f2 - f1 < 30) drew = false
            sum += (b.ms * 30 - a.ms * 6) / 24
          }
          if (e.perf && rate !== undefined) e.perf.rate = rate
          // (A burst whose frames drew nothing, under the governor's own scale for one, returns at once: no reading.)
          burst = drew ? sum / 2 : null
        }
        return { gpuP50: median(fresh), gpuP95: p95(fresh), gpuFrames: fresh.length, burstMs: burst, intervalP50: median(gaps), intervalMean: gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length), scale: scales.size === 1 ? e.scale : null, scales: [...scales] }
      }
      const shown = await read()
      e.off.add('hero')
      const without = await read()
      e.off.delete('hero')
      return { faults: [...(e.gpu?.faults ?? [])].map((f) => String(f).slice(0, 200)), adapter, window: [innerWidth, innerHeight], canvas: c ? [c.width, c.height] : null, preset: e.graphics?.preset ?? null, governorScale, status, cost: e.governor.cost, shown, without }
    }, { pinScale, seconds })
    if (prefs !== 'auto' && got.preset !== prefs) throw new Error(`the page runs ${got.preset}, not the ${prefs} it was given`)
    device ??= { adapter: got.adapter, window: got.window, canvas: got.canvas, preset: got.preset, governorScale: got.governorScale, cost: got.cost && { on: got.cost.on, off: got.cost.off, missed: got.cost.missed, overlapped: got.cost.overlapped } }
    // (Readings at two scales, or with the scale changed within one, are not one comparison: no difference is given.)
    const d = (k) => (got.shown[k] != null && got.without[k] != null && got.shown.scale != null && got.shown.scale === got.without.scale ? r1(got.shown[k] - got.without[k]) : null)
    const row = {
      level, canvas: got.canvas, scale: got.shown.scale ?? got.shown.scales.join('/'), voxelScale: got.without.scale ?? got.without.scales.join('/'), governorScale: r1(got.governorScale * 100) / 100, status: got.status,
      gpu: { vsVoxel: d('gpuP50'), with: got.shown.gpuP50 && r1(got.shown.gpuP50), withP95: got.shown.gpuP95 && r1(got.shown.gpuP95), without: got.without.gpuP50 && r1(got.without.gpuP50), frames: [got.shown.gpuFrames, got.without.gpuFrames] },
      burst: { vsVoxel: d('burstMs'), with: got.shown.burstMs && r1(got.shown.burstMs), without: got.without.burstMs && r1(got.without.burstMs) },
      interval: { with: r1(got.shown.intervalP50), withMean: r1(got.shown.intervalMean), without: r1(got.without.intervalP50) },
      errors: [...errors, ...got.faults.map((f) => `GPU fault: ${f}`)],
    }
    rows.push(row)
    console.log(`  ${level.padEnd(5)} canvas ${row.canvas?.join('x')} at scale ${row.scale} (governor chose ${row.governorScale})` +
      `${row.voxelScale !== row.scale ? ` (voxel car at scale ${row.voxelScale})` : ''}` +
      ` · gpu p50 ${row.gpu.with} ms (p95 ${row.gpu.withP95}), voxel car ${row.gpu.without}, vs voxel ${row.gpu.vsVoxel} [${row.gpu.frames.join('/')} frames]` +
      ` · burst ${row.burst.with}, voxel car ${row.burst.without}, vs voxel ${row.burst.vsVoxel}` +
      ` · interval p50 ${row.interval.with} (mean ${row.interval.withMean}), voxel car ${row.interval.without}` +
      (row.errors.length ? ` · not valid, page errors: ${row.errors.join(' | ')}` : ''))
    if (row.errors.length) code = 1
    await context.close()
  }
} catch (err) {
  console.error(`FAILED: ${err instanceof Error ? err.stack : err}`)
  code = 3
} finally {
  await browser?.close().catch(() => {})
  server?.stop()
}
// (Looked for while the turns are still held: once given back, a check that waited would be taken for a competitor.)
const peers = others()
giveQuiet?.()
giveBack?.()
console.log(`source-levels-perf (${profileName}, ${prefs}, scale ${pinScale ?? 'free'}): ${JSON.stringify(device)}`)
if (peers || peersAtStart) { console.log('  void: another check held the GPU during the run'); code = code || 2 }
if (arg('json', '')) writeFileSync(resolve(arg('json', '')), JSON.stringify({ profile: profileName, prefs, pinScale, device, rows }, null, 2))
process.exit(code)
