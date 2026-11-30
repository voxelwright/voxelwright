// The San Francisco page opened again and again, to count how often its WebGPU device is lost before the first whole
// picture (#255: on the Mac the player saw "San Francisco stopped drawing" as the page opened).
//
//   node test/sf-device-loss.mjs [--dist dist-sf] [--boots 30] [--busy] [--loops 12,12] [--pattern browsers|pages]
//                                [--modes default,context,quiet,classic] [--size 1280x720] [--phone] [--query 'a=1&b=2']
//                                [--act] [--out <folder>] [--limit 120] [--stay 0] [--chrome-log]
//
// `--busy` is what makes it a check of that fault: beside the boots it runs loops that spin and loops that start
// processes and fill memory (`--loops`, how many of each), and stops them however it ends. On an idle Mac the device
// was never lost (0 of 29 boots); kept busy it was lost in about one boot in ten (13 of 141) until the frame stopped
// writing timestamps on ReSTIR's passes (page/main.ts), and in none after. So run it with `--busy`: thirty boots take
// eight minutes, and one clean run of thirty still leaves one chance in twenty that the fault is there.
// `--phone`: a phone's screen and touch (390 x 844 at 3x) in place of `--size`.
// `--act`: as soon as the first sectors come in (before the world settles), spawns a car, mounts it, drives with boost
// and horn, snapshots the canvas, brakes, drifts and dismounts — matching qa-sweep scenario #05 on cold start (#255).
//
// `browsers`: a browser for each boot. `pages` (as test/sf-hud.mjs does): one browser, one context, a page for each
// boot, the last one closed before the next opens. For each boot it keeps what the device said when it was lost (the
// reason and the message), what the page asked of the device up to then (buffers, textures, pipelines, submits), every
// line the console said and whether ReSTIR was running (test/gpu-watch.mjs). Passes with no device lost.
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, quiet, shotBuffer } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { watch } from './gpu-watch.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const dist = resolve(here, arg('dist', 'dist-sf')), boots = Number(arg('boots', '30')), pattern = arg('pattern', 'browsers')
const modes = arg('modes', 'default,context,quiet,classic').split(','), [vw, vh] = arg('size', '1280x720').split('x').map(Number)
const limit = Number(arg('limit', '120')) * 1000, out = arg('out', null), query = arg('query', ''), stay = Number(arg('stay', '0'))
const act = has('act')
if (out) mkdirSync(out, { recursive: true })
const phone = has('phone'), screen = phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, screen: { width: 390, height: 844 } } : { viewport: { width: vw, height: vh } }

// The machine kept busy (`--busy`): loops that spin, and loops that start a process and fill 64 MB over and over. Each
// is its own group of processes, stopped by its number however this ends.
const loops = []
const [spinning, starting] = has('busy') ? arg('loops', '12,12').split(',').map(Number) : [0, 0]
const rest = () => { for (const l of loops.splice(0)) try { process.kill(-l.pid, 'SIGKILL') } catch { /* gone already */ } }
process.on('exit', rest)

const site = await plain(dist, '127.0.0.1', 0)
const back = await quiet()
// (Not before the GPU is this check's own: a wait for a turn is not spent spinning.)
for (let i = 0; i < spinning; i++) loops.push(spawn('yes', [], { stdio: 'ignore', detached: true }))
for (let i = 0; i < starting; i++) loops.push(spawn('/bin/sh', ['-c', 'while :; do /bin/ls -la /usr/lib > /dev/null 2>&1; /usr/bin/python3 -c "x=bytearray(64<<20)" 2> /dev/null; done'], { stdio: 'ignore', detached: true }))
const chrome = { ...CHROME, headless: !has('headed'), args: [...CHROME.args, ...(has('chrome-log') ? ['--enable-logging=stderr', '--v=0'] : [])] }
let browser = null, context = null
const open = async () => { browser = await chromium.launch(chrome); context = await browser.newContext(screen); await context.addInitScript(watch) }
const shut = async () => { const b = browser; browser = null; context = null; if (b) await Promise.race([b.close().catch(() => {}), new Promise((r) => setTimeout(r, 5000))]) }
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { rest(); back(); site.stop(); try { browser?.process()?.kill('SIGKILL') } catch { /* gone */ } process.exit(1) })

/** Early-play driving burst matching qa-sweep #05 (spawn car, mount, boost, horn, snapshot, brake, drift, dismount). */
async function actEarly(page) {
  const mounted = await page.evaluate(async () => {
    const e = globalThis.engine
    if (!e?.alive?.spawn || !e?.fineCar) return { ok: false, reason: 'engine not ready' }
    e.billows?.clear?.()
    if (e.alive.riding) e.alive.mount(null)
    const ox = e.pose.x * 10, oz = e.pose.z * 10
    const solid = (cx, cy, cz) => { const k = e.kind(cx, cy, cz) & 15; return k !== 0 && k !== 5 }
    let cx = Math.round(ox), cz = Math.round(oz - 50)
    if (e.street) {
      const roads = e.street.roads(ox, oz, 2200)
      let bestDist = Infinity
      for (const r of roads) {
        if (r.open !== true || !r.line || r.line.length < 4) continue
        for (let i = 0; i + 3 < r.line.length; i += 2) {
          const x0 = r.line[i], z0 = r.line[i + 1], x1 = r.line[i + 2], z1 = r.line[i + 3]
          const segLen = Math.hypot(x1 - x0, z1 - z0)
          if (segLen < 250) continue
          const dx = (x1 - x0) / segLen, dz = (z1 - z0) / segLen
          if (dx <= 0.85 || Math.abs(dz) >= 0.45) continue
          const tx = Math.round(x0 + dx * 30), tz = Math.round(z0 + dz * 30)
          const gy0 = Math.round(e.ground(tx / 10, tz / 10) * 10)
          if (gy0 <= -25) continue
          if (e.street.cars(tx, tz, 65).length) continue
          let clear = true
          for (const s of [0, 30, 80, 140, 200, 260]) {
            const gyS = Math.round(e.ground((tx + s) / 10, tz / 10) * 10)
            if (Math.abs(gyS - gy0) > 35 || solid(tx + s, gyS + 8, tz) || solid(tx + s, gyS + 16, tz) || solid(tx + s, gyS + 10, tz - 12) || solid(tx + s, gyS + 10, tz + 12)) { clear = false; break }
          }
          const d = Math.hypot(tx - ox, tz - oz)
          if (clear && d < bestDist) { bestDist = d; cx = tx; cz = tz }
        }
      }
    }
    const gy = Math.round(e.ground(cx / 10, cz / 10) * 10) + 5
    const car = await e.alive.spawn(e.fineCar([cx, gy, cz]))
    if (car.alive) e.alive.mount(car)
    return { ok: car.alive && e.alive.riding === car, spawnAt: [cx, gy, cz] }
  })
  if (!mounted.ok) return { step: 'mount', ...mounted }
  await sleep(200)
  await page.evaluate(() => { globalThis.engine?.input?.hold('KeyW', true); globalThis.engine?.input?.hold('ShiftLeft', true) })
  await sleep(650)
  await page.evaluate(() => { globalThis.engine?.input?.hold('ShiftLeft', false); globalThis.engine?.input?.hold('KeyH', true) })
  await sleep(450)
  await shotBuffer(page).catch(() => {})
  await page.evaluate(() => {
    const e = globalThis.engine
    for (const k of ['KeyW', 'KeyD', 'ShiftLeft', 'Space', 'KeyH']) e?.input?.hold(k, false)
    e?.input?.hold('KeyS', true)
  })
  await page.waitForFunction(() => globalThis.__gpuWatch?.lost || document.documentElement?.dataset?.failed === '1' || Math.abs(globalThis.engine?.alive?.telemetry?.kmh ?? 0) < 2.0, null, { timeout: 2500 }).catch(() => {})
  await page.evaluate(() => globalThis.engine?.input?.hold('KeyS', false))
  await sleep(1200)
  await shotBuffer(page).catch(() => {})
  await page.evaluate(() => { globalThis.engine?.input?.hold('KeyD', true); globalThis.engine?.input?.hold('Space', true) })
  await sleep(180)
  await page.evaluate(() => {
    const e = globalThis.engine
    e?.input?.hold('KeyD', false)
    e?.input?.hold('Space', false)
    if (e?.alive?.riding) e.alive.mount(null)
  })
  await sleep(250)
  return { step: 'done', ...mounted }
}

const losses = [], times = []
try {
  for (let n = 0; n < boots; n++) {
    if (!browser) await open()
    const mode = modes[n % modes.length], lines = []
    const page = await context.newPage()
    page.on('console', (m) => lines.push(`${m.type()}: ${m.text().slice(0, 500)}`))
    page.on('pageerror', (e) => lines.push(`pageerror: ${e.message.slice(0, 500)}`))
    page.on('crash', () => lines.push('page crashed'))
    const params = [mode === 'default' ? '' : `hud=${mode}`, query].filter(Boolean).join('&')
    const t0 = Date.now()
    await page.goto(`${site.url}/sf/index.html${params ? `?${params}` : ''}`)
    let ended = await page.waitForFunction(
      (early) => globalThis.__gpuWatch?.lost || document.documentElement?.dataset?.failed === '1' || (early ? (globalThis.engine?.world?.stats?.ready > 0 && globalThis.engine?.alive?.spawn && globalThis.engine?.fineCar) : globalThis.engine?.seen?.whole > 0),
      act,
      { timeout: limit },
    ).then(() => 'ended', (e) => `timeout: ${e.message.split('\n')[0]}`)
    let actInfo = null
    if (act && ended === 'ended') {
      const deadBefore = await page.evaluate(() => Boolean(globalThis.__gpuWatch?.lost || document.documentElement?.dataset?.failed === '1')).catch(() => true)
      if (!deadBefore) actInfo = await actEarly(page).catch((e) => ({ ok: false, error: e.message.split('\n')[0] }))
    }
    // (Some of a boot's losses came just after the first whole picture: stay a while if asked.)
    if (stay > 0 && ended === 'ended') await page.waitForFunction(() => globalThis.__gpuWatch?.lost || document.documentElement?.dataset?.failed === '1', null, { timeout: stay * 1000 }).catch(() => {})
    const state = await page.evaluate(() => ({
      watch: globalThis.__gpuWatch, failed: document.documentElement?.dataset?.failed === '1',
      faults: [...(globalThis.engine?.gpu?.faults ?? [])],
      card: document.querySelector('.vw-fail')?.textContent?.trim().replace(/\s+/g, ' ').slice(0, 200) ?? null,
      seen: globalThis.engine?.seen ?? null, loader: document.querySelector('#vw-loading, .vw-loading')?.textContent?.trim().replace(/\s+/g, ' ').slice(0, 200) ?? null,
      heap: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
      preset: globalThis.engine?.graphics?.preset ?? null, restir: globalThis.engine?.restir ? { active: globalThis.engine.restir.active, lights: globalThis.engine.restir.lights } : null,
    })).catch((e) => ({ evalFailed: e.message.split('\n')[0] }))
    const ms = Date.now() - t0, w = state.watch, lost = !!w?.lost || !!state.failed || ended !== 'ended' || (state.faults?.length ?? 0) > 0
    times.push(ms)
    console.log(`boot ${n + 1}/${boots} ${mode}${act ? ' [act]' : ''}: ${lost ? 'LOST' : 'ok'} in ${ms} ms${w ? ` (devices ${w.devices}, buffers ${Math.round(w.bytes / 1048576)} MB made, ${Math.round(w.peak / 1048576)} MB at most at once, submits ${w.counts.submit ?? 0}, errors ${w.errors.length}, mapErr ${w.mapErrors?.length ?? 0}, rej ${w.rejections?.length ?? 0}${state.restir ? `, ReSTIR ${state.restir.active ? `on with ${state.restir.lights} lamps` : 'off'}, ${state.preset}` : ''})` : ''}${lost ? ` ${ended !== 'ended' ? ended : ''} ${JSON.stringify(w?.lost ? { at: w.lost.at, reason: w.lost.reason, message: w.lost.message } : state.faults?.length ? state.faults : state.card ?? state)}` : ''}`)
    if (w?.errors.length) console.log(`  uncaptured: ${JSON.stringify(w.errors.slice(0, 3))}`)
    if (w?.mapErrors?.length) console.log(`  mapErrors: ${JSON.stringify(w.mapErrors.slice(0, 3))}`)
    if (w?.rejections?.length) console.log(`  rejections: ${JSON.stringify(w.rejections.slice(0, 3))}`)
    if (lost) losses.push({ n: n + 1, mode, ms, ended, actInfo, state, lines })
    if (out) writeFileSync(join(out, `boot-${String(n + 1).padStart(2, '0')}-${mode}${lost ? '-LOST' : ''}.json`), JSON.stringify({ mode, ms, ended, actInfo, state, lines }, null, 1))
    await page.close().catch(() => {})
    if (pattern === 'browsers' || lost) { await shut(); await new Promise((r) => setTimeout(r, 1500)) }
  }
} finally {
  rest()
  await shut()
  site.stop()
  back()
}
times.sort((a, b) => a - b)
console.log(`\nsf-device-loss: ${losses.length} of ${boots} boots lost the device (${act ? 'act, ' : ''}${has('busy') ? `beside ${spinning} loops that spin and ${starting} that start processes` : 'idle: see --busy'}, ${pattern}, ${phone ? 'a phone 390x844 at 3x' : `${vw}x${vh}`}; a boot took ${times[0]} to ${times.at(-1)} ms, ${times[times.length >> 1]} in the middle)`)
for (const l of losses) console.log(`  - boot ${l.n} (${l.mode}): ${l.state?.watch?.lost ? `${l.state.watch.lost.reason}: ${l.state.watch.lost.message} at ${l.state.watch.lost.at} ms` : l.state?.faults?.length ? l.state.faults.join('; ') : l.ended}`)
process.exit(losses.length ? 1 : 0)
