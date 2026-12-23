// The jetpack flown over the real city (#2451): the page in Chrome over a built San Francisco, with real keys (B, W and
// Shift), down three ways a player takes: off the Golden Gate's north tower, south along Van Ness at the height of its
// roofs, and down Market between the towers. The look is steered along the way, as a mouse would.
//
// What it holds, for each way (absolute, none of it against another run):
//   speed    it comes to cruise, 57 m/s, and to the boost, 78 m/s, by the body's own way through the world
//   ground   no sector of the finest box in view within 20 m is late (`lateSectorInFrustum`, world.ts), and where each box
//            stops being whole ahead, a cell of the next coarser one is no more than `CELL_PX` of a 1080-line picture:
//            that is the coarseness a player sees, whatever the speed (standing still it is 2.2 to 2.6)
//   blows    nothing is run into: no crash and no scrape over a way that is open
//   frames   no gap over 150 ms (the recorder's own stall). Before each way the page stands still for `STILL` seconds, and
//            that is printed beside it, not judged: gaps as long in there are the machine's, not the flight's
// and, where the last way ends over land, it is set down with C and stands, and no frame of it was told to others as a fall.
//
//   node engine/test/jetpack-flight.mjs --dist <built SF> [--only bridge,vanness,market] [--profile desktop] [--prefs high]
//                                       [--shots folder [--shot-every 2]] [--json file] [--query "a=1"] [--by eye] [--cpu folder]
// `--by eye` goes the same ways with the free eye (`?noclip=1`) at 60 m/s, no body and no jetpack: what is as long there is
// the city coming in, not the flight; only its frames are judged. `--cpu` keeps a CPU profile of each way (a run to read,
// its frames are longer for it).
// `--shots` reads the picture back, which holds the page: such a run is for looking, and its frames are not judged.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, CHROME, here, launchChrome, shotBuffer, turn } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { overlay } from './sf-overlay.mjs'
import { PROFILES } from './play-gate.mjs'
import { JET } from '../page/jetpack.ts'

const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
const shots = arg('shots', '') ? resolve(arg('shots', '')) : '', every = Number(arg('shot-every', '2')) * 1000
const profile = arg('profile', 'desktop'), prefs = arg('prefs', 'high'), only = arg('only', '').split(',').filter(Boolean)
const eye = arg('by', 'jet') === 'eye', cpu = arg('cpu', '') ? resolve(arg('cpu', '')) : ''
for (const folder of [shots, cpu]) if (folder) mkdirSync(folder, { recursive: true })

/** The most a cell may measure where finer ground was due and is not there, pixels of a 1080-line picture through the game's 70 degrees. */
const CELL_PX = 6, FOCAL = 540 / Math.tan(35 * Math.PI / 180)
/** World metres, x east and z south. `over`: how high above what is under it the way goes; `stand`: the ground's height where it starts; `land`: it ends over land; `boost`: seconds of it flown boosted, from when. */
const WAYS = [
  { name: 'bridge', from: [45848.5, 63416.4], stand: 75, line: [[45900, 63440], [49296, 65420], [50264, 65470]], over: 60, seconds: 26, boost: [14, 18] },
  { name: 'vanness', from: [50588, 65706], stand: 23.5, land: true, line: [[50588, 65706], [51139, 68968]], over: 34, seconds: 24, boost: [12, 16] },
  { name: 'market', from: [51215, 68893], stand: 16, land: true, line: [[51215, 68893], [53222, 66847]], over: 45, seconds: 24, boost: [12, 16] },
].filter((w) => !only.length || only.includes(w.name))

/** Seconds the page stands still before a way, for the machine's own gaps. */
const STILL = 12
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const share = (list, k) => { const s = [...list].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * k))] : NaN }

const done = await turn()
const served = await overlay(dist, here)
const browser = await launchChrome({ ...CHROME, args: [...CHROME.args, '--disable-blink-features=AutomationControlled'] })
const report = []
try {
  const context = await browser.newContext({ ...PROFILES[profile], bypassCSP: true })
  await context.addInitScript((tier) => { try { localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: tier, autoDetect: false })) } catch { /* the page detects */ } }, prefs)
  if (shots) await mirrorPage(context)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)))
  /** Opens the city standing where a way starts, as a player who loads there, and clicks away what is open over the game. */
  async function stand(way) {
    const url = new URL(`${served.url}/sf/index.html`), [x, z] = way.from, ahead = way.line.find(([a, b]) => Math.hypot(a - x, b - z) > 5), long = Math.hypot(ahead[0] - x, ahead[1] - z)
    for (const [k, v] of Object.entries({ intro: '0', first: '0', walk: '1', sound: '0', [eye ? 'noclip' : 'jetpack']: '1', hour: '17.2', weather: 'clear', at: `${x},${way.stand},${z}`, look: `${((ahead[0] - x) / long).toFixed(4)},0,${((ahead[1] - z) / long).toFixed(4)}` })) url.searchParams.set(k, v)
    for (const [k, v] of new URLSearchParams(arg('query', ''))) url.searchParams.set(k, v)
    const t0 = Date.now()
    await page.goto(url.href)
    await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine?.me && !document.querySelector('#loading')), null, { timeout: 180_000 })
    if (await page.evaluate(() => document.documentElement.dataset.failed === '1')) throw new Error('the city failed as it started')
    const resume = page.getByRole('button', { name: /^Resume$/ })
    if (await resume.isVisible()) await resume.click()
    await page.waitForFunction(() => globalThis.engine.me.feet && !globalThis.engine.me.aloft, null, { timeout: 30_000 }).catch(() => {})
    await page.waitForTimeout(1500)
    console.log(`  in the city in ${((Date.now() - t0) / 1000).toFixed(1)} s, ${profile}, ${prefs}`)
  }

  for (const way of WAYS) {
    console.log(`\n${way.name}`)
    await stand(way)
    const stood = await page.evaluate(() => ({ feet: globalThis.engine.me.feet?.at.map((v) => v / 10), aloft: globalThis.engine.me.aloft }))
    const off = stood.feet ? Math.hypot(stood.feet[0] - way.from[0], stood.feet[2] - way.from[1]) : Infinity
    check(off < 5 && !stood.aloft && Math.abs(stood.feet[1] - way.stand) < 2, `it starts standing where the way does (${stood.feet?.map((v) => v.toFixed(1))}, ${off.toFixed(1)} m off)`)
    const still = await page.evaluate((seconds) => new Promise((ok) => {
      const gaps = [], from = performance.now(); let last = 0
      globalThis.engine.watch(() => { const now = performance.now(); if (now - from > seconds * 1000) return; if (last) gaps.push(now - last); last = now })
      setTimeout(() => ok(gaps), seconds * 1000 + 100)
    }), STILL)
    console.log(`  standing still for ${STILL} s: median ${share(still, 0.5)?.toFixed(1)} ms, worst twentieth ${share(still, 0.95)?.toFixed(1)} ms, longest ${Math.max(...still).toFixed(0)} ms, ${still.filter((g) => g > 80).length} over 80 ms (${still.length})`)
    await page.evaluate(({ line, over, eye }) => {
      const e = globalThis.engine, S = (globalThis.__jet = { fell: 0, rows: [], events: [], gaps: [], long: [], at: 0, on: true, late0: e.world.stats.lateSectorInFrustum ?? 0, t0: performance.now(), last: 0, was: null, blowsAt: [] })
      const was = e.me.onJet
      e.me.onJet = (event, speed) => { was?.(event, speed); S.events.push({ event, speed, t: (performance.now() - S.t0) / 1000, at: e.me.feet?.at.map((v) => Math.round(v) / 10) }) }
      e.watch(() => {
        // (Until it is out, the set-down included: what the others in a shared city are told of it, figure-told.ts.)
        if (e.me.jet.on && e.me.doings.falling) S.fell++
        if (!S.on) return
        const now = performance.now(), f = eye ? { at: [e.pose.x * 10, e.pose.y * 10, e.pose.z * 10] } : e.me.feet
        if (S.last) S.gaps.push(now - S.last)
        // (The laps read at a frame's start are those of the frame before it.)
        if (S.last && now - S.last > 80) S.long.push({ t: (now - S.t0) / 1000, ms: now - S.last, gpu: Math.max(e.gpuMs ?? 0, e.totalGpuMs ?? 0), laps: Object.fromEntries(Object.entries(e.laps ?? {}).filter(([, v]) => v >= 4).map(([k, v]) => [k, Math.round(v)])) })
        const dt = S.last ? (now - S.last) / 1000 : 0
        S.last = now
        if (!f) return
        const p = f.at.map((v) => v / 10)
        // The way ahead: the point on the line this far on from the nearest to the body.
        const reach = Math.max(25, e.me.jet.speed / 10 * 0.9)
        let best = Infinity, leg = 0, k = 0
        for (let i = 0; i + 1 < line.length; i++) {
          const [ax, az] = line[i], dx = line[i + 1][0] - ax, dz = line[i + 1][1] - az, t = Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[2] - az) * dz) / (dx * dx + dz * dz))), d = Math.hypot(p[0] - ax - dx * t, p[2] - az - dz * t)
          if (d < best) { best = d; leg = i; k = t }
        }
        let left = reach, x = 0, z = 0
        for (let i = leg; i + 1 < line.length; i++) {
          const [ax, az] = line[i], dx = line[i + 1][0] - ax, dz = line[i + 1][1] - az, long = Math.hypot(dx, dz), from = i === leg ? k * long : 0
          x = ax + dx / long * Math.min(long, from + left); z = az + dz / long * Math.min(long, from + left)
          if (from + left <= long) break
          left -= long - from
        }
        const wantYaw = Math.atan2(x - p[0], -(z - p[2])), under = Math.max(e.ground(p[0], p[2]), e.ground(x, z), 0)
        const wantPitch = Math.max(-0.5, Math.min(0.6, Math.atan2(under + over - p[1], reach)))
        const ease = 1 - Math.exp(-dt * 6)
        e.pose.yaw += Math.atan2(Math.sin(wantYaw - e.pose.yaw), Math.cos(wantYaw - e.pose.yaw)) * ease
        e.pose.pitch += (wantPitch - e.pose.pitch) * ease
        if (now - S.at > 200) {
          const v = S.was ? Math.hypot(p[0] - S.was[0], p[1] - S.was[1], p[2] - S.was[2]) / ((now - S.at) / 1000) : 0
          const h = [Math.sin(e.pose.yaw), -Math.cos(e.pose.yaw)]
          S.rows.push({ t: (now - S.t0) / 1000, p, v, off: best, whole: [0, 1, 2, 3].map((l) => e.world.wholeAhead(l, h[0], h[1]) / 10), late: (e.world.stats.lateSectorInFrustum ?? 0) - S.late0, boost: e.me.jet.boosting, on: e.me.jet.on, asks: e.world.stats.flying, wanted: e.world.stats.wanted })
          S.at = now; S.was = p
        }
      })
    }, { ...way, eye })
    const cdp = cpu ? await context.newCDPSession(page) : null
    if (cdp) { await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 500 }); await cdp.send('Profiler.start') }
    let shooting = true, taken = 0
    const camera = (async () => { while (shots && shooting) { const s = Date.now(); await shotBuffer(page).then((png) => writeFileSync(join(shots, `${way.name}-${String(taken++).padStart(2, '0')}.png`), png)).catch((e) => console.log(`  (no picture: ${e.message.slice(0, 120)})`)); await page.waitForTimeout(Math.max(50, every - (Date.now() - s))) } })()
    await page.keyboard.press('KeyB')
    await page.waitForTimeout(700)
    if (eye) await page.keyboard.down('ShiftLeft')
    await page.keyboard.down('KeyW')
    await page.waitForTimeout(way.boost[0] * 1000 - 700)
    await page.keyboard.down('ShiftLeft')
    await page.waitForTimeout((way.boost[1] - way.boost[0]) * 1000)
    await page.keyboard.up('ShiftLeft')
    await page.waitForTimeout((way.seconds - way.boost[1]) * 1000)
    const got = await page.evaluate(() => { const S = globalThis.__jet; S.on = false; return { rows: S.rows, events: S.events, gaps: S.gaps, long: S.long, on: globalThis.engine.me.jet.on, stalls: (globalThis.engine.recorder?.anomalies ?? []).filter((a) => a.kind === 'frame_stall' && Date.parse(a.at) >= performance.timeOrigin + S.t0).map((a) => a.detail) } })
    await page.keyboard.up('KeyW')
    await page.keyboard.up('ShiftLeft')
    if (cdp) writeFileSync(join(cpu, `${way.name}.cpuprofile`), JSON.stringify((await cdp.send('Profiler.stop')).profile))
    shooting = false
    await camera
    const fast = got.rows.filter((r) => r.v > 50 && r.on), blows = got.events.filter((e) => e.event === 'crashed' || e.event === 'scraped')
    // By its own way over a second: between two looks the frames' own unevenness is most of it.
    for (const [i, r] of got.rows.entries()) { let j = i; while (j > 0 && r.t - got.rows[j].t < 1) j--; const a = got.rows[j]; r.over = j < i && r.t - a.t >= 0.9 ? Math.hypot(r.p[0] - a.p[0], r.p[1] - a.p[1], r.p[2] - a.p[2]) / (r.t - a.t) : 0 }
    const cruising = share(fast.filter((r) => r.boost < 0.05 && r.over).map((r) => r.over), 0.5), top = Math.max(...got.rows.map((r) => r.over))
    const l0 = fast.map((r) => r.whole[0]), cell = [0, 1, 2].map((l) => fast.map((r) => 0.2 * 2 ** l / Math.max(1, r.whole[l]) * FOCAL))
    report.push({ way: way.name, still, ...got })
    console.log(`  whole ahead at speed (m, worst twentieth / median): 10 cm ${share(l0, 0.05)?.toFixed(0)}/${share(l0, 0.5)?.toFixed(0)}, 20 cm ${share(fast.map((r) => r.whole[1]), 0.05)?.toFixed(0)}/${share(fast.map((r) => r.whole[1]), 0.5)?.toFixed(0)}, 40 cm ${share(fast.map((r) => r.whole[2]), 0.05)?.toFixed(0)}/${share(fast.map((r) => r.whole[2]), 0.5)?.toFixed(0)}`)
    console.log(`  frames: median ${share(got.gaps, 0.5)?.toFixed(1)} ms, worst twentieth ${share(got.gaps, 0.95)?.toFixed(1)} ms, longest ${Math.max(...got.gaps).toFixed(0)} ms, ${got.long.length} over 80 ms (${got.gaps.length})`)
    for (const l of got.long) console.log(`  a frame of ${l.ms.toFixed(0)} ms at ${l.t.toFixed(1)} s: GPU ${l.gpu.toFixed(0)} ms, laps ${Object.entries(l.laps).map(([k, v]) => `${k} ${v}`).join(', ') || 'all under 4 ms'}`)
    for (const d of got.stalls) console.log(`  the recorder of ${Math.round(d.gapMs ?? d.gap_ms ?? 0)} ms: ${JSON.stringify(d.culprits ?? d.culprit ?? d.blame ?? d).slice(0, 400)}`)
    if (eye) { if (!shots && !cpu) check(Math.max(...got.gaps) <= 150, `no gap over 150 ms (${Math.max(...got.gaps).toFixed(0)}), the free eye at ${share(got.rows.map((r) => r.v), 0.5)?.toFixed(0)} m/s`); continue }
    check(cruising > JET.cruise / 10 * 0.96, `it cruises at ${cruising.toFixed(0)} m/s (${(cruising * 3.6).toFixed(0)} km/h)`)
    check(top > JET.boost / 10 * 0.95, `and boosts to ${top.toFixed(0)} m/s (${(top * 3.6).toFixed(0)} km/h)`)
    check(!blows.length && got.on, `nothing is run into (${JSON.stringify(blows.slice(0, 4))})`)
    check((got.rows.at(-1)?.late ?? 0) === 0, `no near ground in view is late (${got.rows.at(-1)?.late} sectors)`)
    for (const l of [0, 1, 2]) check(share(cell[l], 0.95) <= CELL_PX, `where ${10 * 2 ** l} cm ground ends ahead a cell is ${share(cell[l], 0.95)?.toFixed(1)} px, worst twentieth (median ${share(cell[l], 0.5)?.toFixed(1)})`)
    if (!shots && !cpu) check(Math.max(...got.gaps) <= 150, `no gap over 150 ms (${Math.max(...got.gaps).toFixed(0)})`)
  }

  // Set down: it stops, sinks, and stands.
  if (WAYS.at(-1)?.land && !eye) {
    await page.waitForTimeout(2500)
    await page.keyboard.down('KeyC')
    await page.waitForFunction(() => !globalThis.engine.me.jet.on, null, { timeout: 20_000 }).catch(() => {})
    await page.keyboard.up('KeyC')
    await page.waitForTimeout(800)
    const down = await page.evaluate(() => { const e = globalThis.engine, f = e.me.feet; return { on: e.me.jet.on, aloft: e.me.aloft, over: f ? f.at[1] / 10 - e.ground(f.at[0] / 10, f.at[2] / 10) : null, last: globalThis.__jet.events.at(-1), fell: globalThis.__jet.fell } })
    check(!down.on && !down.aloft && down.last?.event === 'landed', `C sets it down and it stands (${JSON.stringify(down)})`)
    check(down.fell === 0, `and nobody was told that it fell (${down.fell} frames)`)
  }
  check(!errors.length, `the page threw nothing (${errors.slice(0, 3)})`)
} finally {
  if (arg('json', '')) writeFileSync(resolve(arg('json', '')), JSON.stringify(report))
  await browser.close().catch(() => {})
  await served.stop?.()
  await done?.()
}
console.log(failures.length ? `\n${failures.length} failed` : '\nall passed')
process.exit(failures.length ? 1 : 0)
