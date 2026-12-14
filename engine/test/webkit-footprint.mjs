// What the San Francisco realm costs a phone's browser tab, measured as an iPhone measures it (#255). The owner's
// iPhone (iOS 27, Chrome, which is WebKit) killed the tab minutes into an ordinary drive: its JetsamEvent named the
// tab's `com.apple.WebKit.WebContent` process, `per-process-limit`, at 2048 MB, while the GPU process held 278 MB, so
// WebGPU's buffers and textures are charged to WebContent. test/stress-memory.mjs counts in Chrome what the page makes
// (GPU buffers and textures, WebAssembly memories, JS heaps); jetsam counts the process's `phys_footprint`, which holds
// all that and what no counter of ours sees (WebKit's own, the compositor's, the decoders', malloc's slack).
//
// This plays the realm in this Mac's own WebKit (test/webkit.mjs, a window holding a WKWebView: the engine Safari is,
// and the one Chrome on an iPhone embeds), shaped like the phone (440 x 755, 3 device pixels, touch, four cores: the
// phone tier), and every second reads the WebContent process's `phys_footprint` (and the most it has been) next to
// what the page's own counters say: GPU buffers and textures made and not destroyed, and every WebAssembly memory.
// (The Simulator's Safari offers `navigator.gpu` but no adapter, on iOS 26.5 and 27.2 alike; Playwright's WebKit has
// no WebGPU. This Mac's WebKit charges WebGPU to WebContent as the phone does: a probe's 1 GB of buffers moved
// WebContent from 10 to 1613 MB and the GPU process not at all.)
//
// The play is what the owner does: get into a car and drive, at a town's speeds, through district after district
// (`ROUTE`), a pilot steering along the street graph from one to the next, set back on the road where it sticks. It
// says the footprint against time and distance driven. `--rockets` adds, after the drive, a minute of rockets into a
// wall and Settings opened (test/stress-memory.mjs's lap, in short).
//
//   node test/webkit-footprint.mjs [--dist <an SF build>] [--minutes 10] [--rockets] [--polygon] [--max-freeze-ms 500] [--out <folder>] [--guard]
//
// `--guard` is the check (`npm run sf` runs it as `sf-webkit`): `GUARD_MINUTES` of the drive and the rockets, failing
// where the WebContent process's footprint is ever over `BUDGET_MB`. Where this Mac cannot run the host (not macOS, no
// swiftc) it says why and passes as skipped; a host that runs but finds no WebGPU adapter fails.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { arg, has, here, turn } from './kit.mjs'
import { available, open } from './webkit.mjs'
import { plain } from '../player/serve.mjs'

const MB = 1 << 20
/** What jetsam allows a WebContent process on the owner's iPhone (its JetsamEvent, #255). */
export const LIMIT_MB = 2048
/**
 * The most the WebContent process may hold at any moment in `--guard` (MiB): 2048 less 408. Measured on main at
 * 6df6de19 and on the phone budget fix (4e3b1a88), November 30, 2026: one run to the next differs by about 155 MB
 * at the same moment (the most in the first 2.5 minutes was 1577, 1695 and 1731 MB in three runs); about 170 MB is
 * kept for what the Mac's WebKit does not count as the phone's does (its malloc, its compositor), which no reading
 * from a phone has yet measured; and about 80 MB for the minute or two after the guard's play.
 * It does not bound the climb with distance: both builds held about 100 MB more for each kilometre driven over the
 * 4 km measured (main 1413 MB at 1 km to 1769 MB at 3.5 km; the fix 955 to 1175 MB). The guard drives under 2 km;
 * `--minutes 10` prints the footprint by distance and shows the climb.
 */
export const BUDGET_MB = 1640
/**
 * Boot high-water ceiling in MiB (`MB = 1 << 20`): `1331 MiB` = `1.3 GiB` (vs `1,240 MiB` = `1.3 GB` decimal, #1659).
 * Enforced alongside `lateSectorInFrustum === 0` and `invisibleHit === 0` so boot peaks cannot creep back over 1.3 GiB.
 */
export const BOOT_BUDGET_MIB = 1331
const GUARD_MINUTES = 4

const guard = has('guard')
const minutes = Number(arg('minutes', guard ? String(GUARD_MINUTES) : '10'))
const rockets = guard || has('rockets')
const polygon = guard || has('polygon')
const maxFreezeMs = Number(arg('max-freeze-ms', '500'))
const bootBudgetMiB = Number(arg('boot-budget-mb', String(BOOT_BUDGET_MIB)))
const dist = resolve(here, arg('dist', 'dist-sf'))
const out = resolve(arg('out', join(tmpdir(), `voxelwright-webkit-footprint-${Date.now()}`)))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mb = (b) => (b / MB).toFixed(0)

const why = available()
if (why) { console.log(`webkit-footprint: skipped, ${why}`); process.exit(0) }
if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`missing ${join(dist, 'sf', 'index.html')}: build SF (node sf/build.mjs --fast --out <dir>) and pass --dist <dir>`); process.exit(1) }
mkdirSync(out, { recursive: true })

/** Districts in the order driven, in the page's cells (10 to a metre). */
const ROUTE = [
  ['Union Square', [526506, 674170]],
  ['the Ferry Building', [533794, 667234]],
  ['the Embarcadero at Pier 7', [529467, 662580]],
  ['North Beach, Columbus and Broadway', [522628, 664243]],
  ['Chinatown, Powell at Washington', [519580, 668046]],
  ['the Western Addition, Geary at Divisadero', [497011, 679075]],
  ['the Castro, Castro and Market', [497564, 703743]],
  ['Union Square', [526506, 674170]],
]

// ── In the page, before anything of its own runs ──────────────────────────────────────────────────────────────────
/** The phone (page/bay.ts `tierOf`: touch and a short side under 600), and a ledger of GPU bytes made and not destroyed. */
const inPage = () => {
  const def = (o, k, v) => { try { Object.defineProperty(o, k, { get: () => v, configurable: true }) } catch { /* as it is */ } }
  def(Navigator.prototype, 'maxTouchPoints', 5); def(Navigator.prototype, 'hardwareConcurrency', 4)
  for (const [k, v] of [['width', 440], ['height', 956], ['availWidth', 440], ['availHeight', 956]]) def(Screen.prototype, k, v)
  def(window, 'devicePixelRatio', 3)
  const BPP = { r8unorm: 1, r8uint: 1, rg8unorm: 2, r16float: 2, r16uint: 2, rg16float: 4, r32float: 4, r32uint: 4, rgba8unorm: 4, 'rgba8unorm-srgb': 4, bgra8unorm: 4, 'bgra8unorm-srgb': 4, rg11b10ufloat: 4, rgb10a2unorm: 4, rg32float: 8, rg32uint: 8, rgba16float: 8, rgba32float: 16, rgba32uint: 16, depth16unorm: 2, depth24plus: 4, 'depth24plus-stencil8': 4, depth32float: 4 }
  const sizes = new WeakMap(), labels = new WeakMap(), byLabel = new Map(), led = { bytes: 0, most: 0, byLabel }
  const gone = new FinalizationRegistry(({ bytes, label }) => {
    led.bytes -= bytes
    const next = (byLabel.get(label) ?? 0) - bytes
    if (next <= 0) byLabel.delete(label); else byLabel.set(label, next)
  })
  const keep = (obj, bytes, label) => {
    const key = label || '(unlabeled)'
    sizes.set(obj, bytes); labels.set(obj, key)
    led.bytes += bytes; led.most = Math.max(led.most, led.bytes)
    byLabel.set(key, (byLabel.get(key) ?? 0) + bytes)
    gone.register(obj, { bytes, label: key }, obj)
  }
  const free = (obj) => {
    const bytes = sizes.get(obj); if (bytes === undefined) return
    const key = labels.get(obj) ?? '(unlabeled)'
    sizes.delete(obj); labels.delete(obj); gone.unregister(obj)
    led.bytes -= bytes
    const next = (byLabel.get(key) ?? 0) - bytes
    if (next <= 0) byLabel.delete(key); else byLabel.set(key, next)
  }
  const texture = (d) => {
    const s = d.size, w = Array.isArray(s) ? s[0] : s.width, h = (Array.isArray(s) ? s[1] : s.height) ?? 1, deep = (Array.isArray(s) ? s[2] : s.depthOrArrayLayers) ?? 1
    const mips = Math.max(1, d.mipLevelCount ?? 1), fmt = String(d.format ?? 'rgba8unorm')
    const astc = /^astc-(\d+)x(\d+)-/.exec(fmt)
    const blk = astc ? [Number(astc[1]), Number(astc[2]), 16] : (/^bc[23567]|^etc2-rgba|^eac-rg/.test(fmt) ? [4, 4, 16] : (/^bc[14]|^etc2-rgb|^eac-r/.test(fmt) ? [4, 4, 8] : null))
    if (blk) { let sum = 0; for (let m = 0; m < mips; m++) sum += Math.ceil(Math.max(1, w >> m) / blk[0]) * Math.ceil(Math.max(1, h >> m) / blk[1]) * deep * blk[2]; return sum }
    return w * h * deep * (BPP[fmt] ?? 4) * (mips > 1 ? 4 / 3 : 1) * (d.sampleCount ?? 1)
  }
  if (globalThis.GPUDevice) {
    const P = GPUDevice.prototype, makeBuffer = P.createBuffer, makeTexture = P.createTexture, endBuffer = GPUBuffer.prototype.destroy, endTexture = GPUTexture.prototype.destroy
    P.createBuffer = function (d) { const b = makeBuffer.call(this, d); keep(b, d.size, d?.label); return b }
    P.createTexture = function (d) { const t = makeTexture.call(this, d); keep(t, texture(d), d?.label); return t }
    GPUBuffer.prototype.destroy = function () { free(this); return endBuffer.call(this) }
    GPUTexture.prototype.destroy = function () { free(this); return endTexture.call(this) }
  }
  globalThis.__led = led
  const errs = (globalThis.__errs = [])
  const origErr = console.error
  console.error = function (...a) { try { errs.push(a.map((x) => x instanceof Error ? (x.stack || x.message) : String(x)).join(' ').slice(0, 300)) } catch {} return origErr.apply(this, a) }
  addEventListener('error', (e) => errs.push(`error: ${e.message}`))
  addEventListener('unhandledrejection', (e) => errs.push(`rej: ${e.reason?.stack || e.reason}`))
  // Frames drawn and rAF gaps (armed once the first drive starts so boot is not counted).
  const pace = (globalThis.__pace = { frames: 0, stallsOver100: 0, freezesOver250: 0, freezesOverMax: 0, worstGapMs: 0, armed: false, freezeMs: 500, lastAt: 0 })
  globalThis.__frames = 0
  const count = (now) => {
    globalThis.__frames++
    if (pace.armed) {
      if (pace.lastAt > 0) {
        const gap = now - pace.lastAt
        pace.frames++
        if (gap > pace.worstGapMs) pace.worstGapMs = gap
        if (gap > 100) pace.stallsOver100++
        if (gap > 250) pace.freezesOver250++
        if (gap > pace.freezeMs) pace.freezesOverMax++
      }
      pace.lastAt = now
    } else {
      pace.lastAt = 0
    }
    requestAnimationFrame(count)
  }
  requestAnimationFrame(count)
}

/**
 * In the page: a car got into near `route[0]` and driven to each place of `route` in turn along the street graph,
 * at a town's speeds. Each road's end, it takes the next road that heads best for the place it is going to (not one
 * just driven); it steers for a point a little ahead on that road's lane, holds the throttle under `kmh` and brakes
 * for a sharp turn. Where it has not moved for five seconds (a crash, a kerb, a car in the way) it is set down again
 * on its road 15 m on. Says how it goes on `globalThis.__drive`.
 */
const startDrive = async ({ route, kmh }) => {
  const e = globalThis.engine, sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const d = globalThis.__drive = { leg: 1, place: route[1][0], metres: 0, kmh: 0, resets: 0, roads: 0, car: '', done: false, error: null, at: null }
  if (e.alive.riding) e.alive.mount(null)
  const [sx, sz] = route[0][1]
  e.me.walk(false)
  Object.assign(e.pose, { x: sx / 10, y: e.ground(sx / 10, sz / 10) + 3, z: sz / 10, yaw: 0, pitch: 0 })
  e.me.walk(true)
  await sleep(1500)
  for (let i = 0; i < 120 && !e.street?.roads?.(sx, sz, 1200)?.some((r) => r.open !== false && r.line.length >= 4); i++) await sleep(500)
  // The road nearest the start, and its lane.
  const lane = (r) => (r.flags & 1 ? 0 : 16.5)
  const along = (r) => { const l = r.line, pts = []; for (let i = 0; i + 3 < l.length; i += 2) { const dx = l[i + 2] - l[i], dz = l[i + 3] - l[i + 1], n = Math.hypot(dx, dz) || 1, o = lane(r); pts.push([l[i] - (dz / n) * o, l[i + 1] + (dx / n) * o]); if (i + 4 >= l.length - 1) pts.push([l[i + 2] - (dz / n) * o, l[i + 3] + (dx / n) * o]) } return pts }
  const nearest = (x, z, r = 1200) => { let best = null, bd = Infinity; for (const road of e.street.roads(x, z, r)) { if (road.open === false || road.line.length < 4) continue; for (let i = 0; i + 1 < road.line.length; i += 2) { const dd = Math.hypot(road.line[i] - x, road.line[i + 1] - z); if (dd < bd) { bd = dd; best = road } } } return best }
  let road = nearest(sx, sz)
  if (!road) { d.error = 'no road near the start'; d.done = true; return d }
  // The car: one summoned (as a player does, the G key), set down on the lane facing along it.
  let car = null
  for (let tries = 0; tries < 6 && !car; tries++) { car = await e.summonCar(); if (!car) await sleep(800) }
  if (!car) { d.error = 'no car could be summoned'; d.done = true; return d }
  d.car = car.name
  const setDown = (x, z, ux, uz) => {
    const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][car.motor.front], q = own - Math.atan2(uz, ux), w = e.alive.where(car), low = w ? Math.max(4, w.at[1] - Math.round(e.ground(w.at[0] / 10, w.at[2] / 10) * 10)) : 8
    e.world?.noteTeleport?.(2500)
    e.alive.place(car, [Math.round(x), Math.round(e.ground(x / 10, z / 10) * 10) + low + 1, Math.round(z)], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
  }
  let path = along(road), seen = new Set([road.key])
  setDown(path[0][0], path[0][1], path[1][0] - path[0][0], path[1][1] - path[0][1])
  await sleep(1200)
  e.alive.mount(car)
  await sleep(800)
  /**
   * The roads on from the end of the path: of every way on through the streets known within 600 m (Dijkstra over
   * `next`), the one that ends nearest the place, a little longer way counting against it; roads driven lately cost more.
   */
  const extend = () => {
    const [ex, ez] = path.at(-1), goal = route[d.leg][1], byKey = new Map(e.street.roads(ex, ez, 6000).filter((r) => r.open !== false && r.line.length >= 4).map((r) => [r.key, r]))
    const len = (r) => { let n = 0; for (let i = 0; i + 3 < r.line.length; i += 2) n += Math.hypot(r.line[i + 2] - r.line[i], r.line[i + 3] - r.line[i + 1]); return n }
    const endOf = (r) => [r.line[r.line.length - 2], r.line[r.line.length - 1]]
    const cost = new Map([[road.key, 0]]), from = new Map(), todo = [road.key]
    let best = null, bestScore = Infinity
    while (todo.length) {
      todo.sort((a, b) => cost.get(a) - cost.get(b))
      const k = todo.shift(), r = k === road.key ? road : byKey.get(k), c = cost.get(k)
      if (k !== road.key) { const [x, z] = endOf(r), score = Math.hypot(x - goal[0], z - goal[1]) + c * 0.3; if (score < bestScore) { bestScore = score; best = k } }
      if (c > 8000) continue
      for (const n of r.next) { const nr = byKey.get(n); if (!nr) continue; const nc = c + len(nr) * (seen.has(n) ? 4 : 1); if (nc < (cost.get(n) ?? Infinity)) { cost.set(n, nc); from.set(n, k); todo.push(n) } }
    }
    if (!best) return false
    const plan = []
    for (let k = best; k && k !== road.key; k = from.get(k)) plan.unshift(byKey.get(k))
    // Taken a few roads at a time, so the plan is made again with the streets that have come since.
    for (const r of plan.slice(0, 4)) { road = r; seen.add(r.key); path.push(...along(r)); d.roads++ }
    if (seen.size > 80) seen = new Set([...seen].slice(-50))
    return true
  }
  const hold = (k, on) => e.input.hold(k, on)
  let steering = 0, steer = 0, still = 0, last = null
  const turnTo = (way) => { if (way === steering) return; if (steering) hold(steering > 0 ? 'KeyD' : 'KeyA', false); if (way) hold(way > 0 ? 'KeyD' : 'KeyA', true); steering = way }
  const release = () => { turnTo(0); for (const k of ['KeyW', 'KeyS', 'ShiftLeft']) hold(k, false) }
  d.stop = () => { clearInterval(tick); release(); d.done = true }
  const tick = setInterval(() => {
    try {
      const w = car.alive && e.alive.where(car)
      if (!w) { d.error = 'the car was lost'; return d.stop() }
      if (e.alive.riding !== car) e.alive.mount(car)
      const [x, , z] = w.at
      d.at = [Math.round(x), Math.round(z)]
      d.kmh = Math.abs(e.alive.telemetry?.kmh ?? 0)
      if (last) { const step = Math.hypot(x - last[0], z - last[1]) / 10; if (step < 30) d.metres += step }
      last = [x, z]
      // Where on the path it is: the nearest of its next points; those behind are dropped.
      let k = 0, kd = Infinity
      for (let i = 0; i < Math.min(path.length, 40); i++) { const dd = Math.hypot(path[i][0] - x, path[i][1] - z); if (dd < kd) { kd = dd; k = i } }
      if (k > 0) path.splice(0, k)
      // A path ahead of at least 80 m.
      let ahead = 0
      for (let i = 1; i < path.length; i++) ahead += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1])
      for (let n = 0; ahead < 800 && n < 6; n++) { const was = path.length; if (!extend()) break; for (let i = was; i < path.length; i++) ahead += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]) }
      // Stuck (five seconds still: a crash, a kerb, a car in the way, a street that ends): set down on the path 15 m on,
      // facing along it; where the path has run out, at the start of another road near, one not driven lately.
      still = d.kmh < 3 ? still + 1 : 0
      if (still > 50 || path.length < 2) {
        if (path.length < 3 || still > 100) {
          let fresh = e.street.roads(x, z, 1500).filter((r) => r.open !== false && r.line.length >= 4 && !seen.has(r.key))
          if (!fresh.length) { seen.clear(); fresh = e.street.roads(x, z, 2500).filter((r) => r.open !== false && r.line.length >= 4) }
          if (fresh.length) { road = fresh[Math.floor(Math.random() * fresh.length)]; seen.add(road.key); path = along(road) }
        }
        if (path.length >= 2) {
          still = 0; d.resets++
          let i = 1, r2 = 0
          while (i < path.length - 1 && r2 < 150) { r2 += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]); i++ }
          const p = path[Math.min(i, path.length - 2)], q = path[Math.min(i + 1, path.length - 1)]
          release(); setDown(p[0], p[1], q[0] - p[0], q[1] - p[1]); last = null
        }
        return
      }
      // The place reached: on to the next.
      const goal = route[d.leg][1]
      if (Math.hypot(goal[0] - x, goal[1] - z) < 1500) { d.leg = (d.leg % (route.length - 1)) + 1; d.place = route[d.leg][0] }
      // Steer for a point 12 m on (more when fast). Slow for a turn: the way the road goes 25 to 45 m on against the way
      // it goes here (a kink where two roads join is no turn).
      const look = 120 + d.kmh * 1.5, at = (m) => { let run = 0; for (let i = 1; i < path.length; i++) { run += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]); if (run >= m) return path[i] } return path.at(-1) }
      const t = at(look), here = at(100), p25 = at(250), p45 = at(450)
      let bend = Math.atan2(p45[1] - p25[1], p45[0] - p25[0]) - Math.atan2(here[1] - z, here[0] - x)
      bend = Math.abs(bend - Math.round(bend / (2 * Math.PI)) * 2 * Math.PI)
      let err = Math.atan2(t[1] - z, t[0] - x) - Math.atan2(w.front[2], w.front[0])
      err -= Math.round(err / (2 * Math.PI)) * 2 * Math.PI
      steer += Math.max(-1, Math.min(1, err * 3))
      if (steer > 0.5) { steer -= 1; turnTo(1) } else if (steer < -0.5) { steer += 1; turnTo(-1) } else turnTo(0)
      const want = bend > 1 ? 20 : bend > 0.5 ? 30 : kmh
      hold('KeyW', d.kmh < want - 3 && Math.abs(err) < 1.2)
      hold('KeyS', d.kmh > want + 10)
    } catch (x) { d.error = String(x?.stack ?? x).slice(0, 300) }
  }, 100)
  return { car: d.car, road: road.key }
}

/** In the page: what the page's own counters say (GPU bytes, every WebAssembly memory, caches) and how the play goes. */
const counters = async () => {
  const e = globalThis.engine, m = e?.tiles?.memory ? await e.tiles.memory().catch(() => null) : null, d = globalThis.__drive, p = globalThis.__pace
  const wh = e?.world?.workerHealth?.() ?? null
  const ws = e?.world?.stats ?? null
  const led = globalThis.__led
  const gpuTop = led?.byLabel
    ? [...led.byLabel.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([label, bytes]) => [label, Math.round((bytes / (1 << 20)) * 10) / 10])
    : null
  return {
    gpu: led?.bytes ?? 0, gpuMost: led?.most ?? 0, gpuTop,
    wasm: m ? m.page + m.workers.reduce((a, b) => a + b, 0) : null, wasmPage: m?.page ?? null, wasmWorkers: m?.workers ?? null,
    makerWasm: wh?.wasmBytes ?? null,
    tiles: m?.tiles ?? null,
    worldPoolUsed: ws ? ws.poolUsed * 4 : null,
    worldEditBytes: e?.world?.editBytes ?? null,
    worldWanted: ws?.wanted ?? null,
    worldReady: ws?.ready ?? null,
    lateSoFar: ws?.lateSectorInFrustum ?? null,
    stagedHits: e?.world?.stagedHits ?? null,
    stagedBytes: e?.world?.stagedByteCount ?? null,
    stagedCount: e?.world?.stagedCount ?? null,
    stagedEvictions: e?.world?.stagedEvictions ?? null,
    workerRecycles: e?.world?.workerRecycles ?? null,
    canvas: [...document.querySelectorAll('canvas')].reduce((n, c) => n + c.width * c.height * 4, 0),
    frames: globalThis.__frames ?? null, scale: e?.scale ?? null, visible: document.visibilityState,
    pace: p ? { frames: p.frames, stallsOver100: p.stallsOver100, freezesOver250: p.freezesOver250, freezesOverMax: p.freezesOverMax, worstGapMs: Math.round(p.worstGapMs * 10) / 10 } : null,
    drive: d ? { leg: d.leg, place: d.place, metres: Math.round(d.metres), kmh: Math.round(d.kmh), resets: d.resets, roads: d.roads, at: d.at, error: d.error } : null,
    failed: document.documentElement.dataset.failed === '1',
  }
}

const site = await plain(dist, '127.0.0.1', 0)
const back = await turn()
let page = null
const end = (code) => { page?.close(); site.stop(); back(); setTimeout(() => process.exit(code), 300) }
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => end(1))
page = await open(`${site.url}/sf/index.html?intro=0`, { script: `(${inPage})()`, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1' })
console.log(`WebKit host: WebContent pid ${page.ready.content}, GPU process pid ${page.ready.gpu}; writing to ${out}`)

const rows = []
let phase = 'boot', t0 = Date.now(), sampling = true
/** Each second: the footprints (from the host) beside the page's counters. */
const sampler = (async () => {
  while (sampling) {
    const began = Date.now(), c = await page.evaluate(counters, null, 10_000).catch(() => null), s = page.samples.at(-1)
    if (s) rows.push({ t: Math.round((began - t0) / 100) / 10, phase, footprint: s.content.footprint, max: s.content.max, gpuProcess: s.gpu?.footprint ?? null, ...(c ?? {}) })
    await sleep(Math.max(100, 1000 - (Date.now() - began)))
  }
})()
const say = (r) => r && console.log(`  ${String(r.t).padStart(6)} s ${r.phase.padEnd(10)} WebContent ${mb(r.footprint).padStart(5)} MB (most ${mb(r.max)})  gpu process ${r.gpuProcess == null ? '-' : mb(r.gpuProcess)}  | counted: gpu ${mb(r.gpu ?? 0)} + wasm ${r.wasm == null ? '-' : mb(r.wasm)} = ${mb((r.gpu ?? 0) + (r.wasm ?? 0))}, unseen ${mb(r.footprint - (r.gpu ?? 0) - (r.wasm ?? 0))}${r.drive ? `  | ${(r.drive.metres / 1000).toFixed(2)} km, ${r.drive.kmh} km/h to ${r.drive.place}, ${r.drive.resets} set back` : ''}`)

if (!await page.until(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.near > 0 && ((globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore) || globalThis.engine.alive?.riding || globalThis.engine.me?.feet)), 300_000)) { console.error('the realm did not come up in WebKit'); end(1) }
const device = await page.evaluate(() => ({ failed: document.documentElement.dataset.failed === '1', tier: globalThis.engine?.tiles?.device, size: [innerWidth, innerHeight], dpr: devicePixelRatio, hasExplore: Boolean(globalThis.engine?.explore), body: document.body.innerText.slice(0, 200), errs: (globalThis.__errs ?? []).slice(-8) }))
if (device.failed) { console.error(`the realm failed as it started in WebKit: ${device.body}\n  errs: ${JSON.stringify(device.errs)}`); end(1); await sleep(500) }
if (device.tier !== 'phone') { console.error(`the page took itself for a ${device.tier}, not a phone`); end(1) }
console.log(`the page: ${JSON.stringify(device)}`)
phase = 'first view'; await sleep(3000); say(rows.at(-1))
if (device.hasExplore) {
  await page.evaluate(() => void globalThis.engine.explore.go())
  if (!await page.until(() => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, 120_000)) { console.error('did not get into the city'); end(1) }
}
phase = 'in'; await sleep(3000); say(rows.at(-1))

phase = 'drive'
const began = await page.evaluate(startDrive, { route: ROUTE, kmh: 50 }, 120_000)
console.log(`driving ${began?.car ?? '?'} from ${ROUTE[0][0]}: ${JSON.stringify(began)}`)
await page.evaluate((ms) => {
  globalThis.engine?.world?.resetLateAudit?.(2000)
  if (globalThis.__pace) {
    globalThis.__pace.freezeMs = ms
    globalThis.__pace.lastAt = 0
    globalThis.__pace.armed = true
  }
}, maxFreezeMs).catch(() => {})
const driveEnd = Date.now() + minutes * 60_000
while (Date.now() < driveEnd && !page.gone) {
  await sleep(15_000)
  say(rows.at(-1))
  if (rows.at(-1)?.drive?.error) console.log(`  the pilot: ${rows.at(-1).drive.error}`)
}
await page.evaluate(() => globalThis.__drive?.stop?.()).catch(() => {})
const drove = rows.filter((r) => r.drive).at(-1)?.drive ?? null

let polygonBeat = null
if (polygon && !page.gone) {
  phase = 'polygon'
  polygonBeat = await page.evaluate(async () => {
    const e = globalThis.engine, sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    if (e.alive.riding) e.alive.mount(null)
    await sleep(650)
    let poly = null
    for (let tries = 0; tries < 4 && !poly; tries++) {
      poly = e.carSummon?.summon
        ? await e.carSummon.summon({ model: 'polygon', color: 'Red' }).catch(() => null)
        : await e.summonCar().catch(() => null)
      if (!poly) await sleep(800)
    }
    if (!poly) return { ok: false, error: 'could not summon polygon' }
    e.alive.mount(poly)
    await sleep(1500)
    e.input.hold('KeyW', true)
    await sleep(2500)
    e.input.hold('KeyW', false)
    const kmh = Math.round(Math.abs(e.alive.telemetry?.kmh ?? 0))
    const name = poly.name ?? 'polygon'
    e.alive.mount(null)
    return { ok: true, name, kmh }
  }, null, 120_000).catch((x) => ({ ok: false, error: x.message }))
  console.log(`polygon summon beat: ${JSON.stringify(polygonBeat)}`)
  say(rows.at(-1))
}

let played = null
if (rockets && !page.gone) {
  phase = 'rockets'
  played = await page.evaluate(async () => {
    const e = globalThis.engine, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), blasts0 = e.recorder?.summary?.().blasts ?? 0
    const shown = () => !!document.querySelector('#realm .sky')?.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    if (e.alive.riding) e.alive.mount(null)
    await sleep(600)
    for (let k = 0; k < 16; k++) { e.pose.yaw = (k * Math.PI * 2) / 16; e.pose.pitch = 0.12; const hit = await e.pick(0, 0).catch(() => null); if (hit && hit.t > 60 && hit.t < 420) break }
    e.pickTool(9)
    for (let i = 0; i < 6; i++) { e.pose.yaw += (Math.random() - 0.5) * 0.25; e.pose.pitch = 0.05 + Math.random() * 0.2; e.input.use(); await sleep(1400) }
    // Settings while the rubble falls, and again once it lies.
    let opened = 0
    for (let i = 0; i < 2; i++) { e.realmControls.fold(false); await sleep(1500); if (shown()) opened++; e.realmControls.fold(true); await sleep(2500) }
    return { blasts: (e.recorder?.summary?.().blasts ?? 0) - blasts0, opened }
  }, null, 120_000).catch((x) => ({ error: x.message }))
  say(rows.at(-1))
}
phase = 'settled'; await sleep(20_000); say(rows.at(-1))
const finalPace = await page.evaluate(() => {
  const p = globalThis.__pace
  const e = globalThis.engine
  const recSum = e?.recorder?.summary?.() ?? null
  const snap = e?.recorder?.snapshotSync?.() ?? null
  const diag = snap?.diagnostics?.workers ?? null
  const invisibleHit = diag?.invisibleHit ?? recSum?.invisibleHit ?? 0
  const lateSectorInFrustum = e?.world?.stats?.lateSectorInFrustum ?? diag?.lateSectorInFrustum ?? recSum?.lateSectorInFrustum ?? 0
  const events = Array.isArray(snap?.events) ? snap.events : []
  const lateEvents = events.filter((ev) => ev?.kind === 'late_sector_in_frustum').slice(-10)
  const invisibleEvents = events.filter((ev) => ev?.kind === 'invisible_hit').slice(-10)
  return {
    ...(p ? { frames: p.frames, stallsOver100: p.stallsOver100, freezesOver250: p.freezesOver250, freezesOverMax: p.freezesOverMax, worstGapMs: Math.round(p.worstGapMs * 10) / 10 } : {}),
    invisibleHit,
    lateSectorInFrustum,
    stagedHits: e?.world?.stagedHits ?? null,
    stagedBytes: e?.world?.stagedByteCount ?? null,
    stagedCount: e?.world?.stagedCount ?? null,
    stagedEvictions: e?.world?.stagedEvictions ?? null,
    workerRecycles: e?.world?.workerRecycles ?? null,
    lateEvents,
    invisibleEvents,
  }
}).catch(() => null)
await page.shot(join(out, 'end.png')).catch(() => {})
sampling = false; await sampler

// ── What it came to ────────────────────────────────────────────────────────────────────────────────────────────────
const peak = rows.reduce((a, b) => (b.max > (a?.max ?? 0) ? b : a), null), most = rows.reduce((a, b) => (b.footprint > (a?.footprint ?? 0) ? b : a), null)
const bootRows = rows.filter((r) => r.phase === 'boot' || r.phase === 'first view' || r.phase === 'in')
const driveRows = rows.filter((r) => r.phase === 'drive')
const steadyRows = rows.filter((r) => r.phase === 'drive' || r.phase === 'polygon' || r.phase === 'rockets' || r.phase === 'settled')
const bootMaxRow = bootRows.reduce((a, b) => (b.max > (a?.max ?? 0) ? b : a), null)
const bootSampledRow = bootRows.reduce((a, b) => (b.footprint > (a?.footprint ?? 0) ? b : a), null)
const driveSampledRow = driveRows.reduce((a, b) => (b.footprint > (a?.footprint ?? 0) ? b : a), null)
const steadySampledRow = steadyRows.reduce((a, b) => (b.footprint > (a?.footprint ?? 0) ? b : a), null)
const postBootHighWater = steadyRows.reduce((m, r) => Math.max(m, r.max ?? 0), 0)
const breakdownOf = (r) => r ? {
  t: r.t,
  phase: r.phase,
  footprintMB: +mb(r.footprint ?? 0),
  maxMB: +mb(r.max ?? 0),
  gpuProcessMB: r.gpuProcess == null ? null : +mb(r.gpuProcess),
  gpuMB: +mb(r.gpu ?? 0),
  gpuMostMB: +mb(r.gpuMost ?? 0),
  wasmMB: r.wasm == null ? null : +mb(r.wasm),
  wasmPageMB: r.wasmPage == null ? null : +mb(r.wasmPage),
  wasmWorkersMB: Array.isArray(r.wasmWorkers) ? r.wasmWorkers.map((b) => Math.round((b / MB) * 10) / 10) : null,
  makerWasmMB: Array.isArray(r.makerWasm) ? r.makerWasm.map((b) => Math.round((b / MB) * 10) / 10) : null,
  tilesMB: r.tiles == null ? null : Math.round((r.tiles / MB) * 10) / 10,
  worldPoolUsedMB: r.worldPoolUsed == null ? null : Math.round((r.worldPoolUsed / MB) * 10) / 10,
  worldEditKB: r.worldEditBytes == null ? null : Math.round(r.worldEditBytes / 1024),
  unseenMB: r.wasm == null ? null : +mb(r.footprint - (r.gpu ?? 0) - r.wasm),
  gpuTopMB: r.gpuTop ?? null,
} : null
const first = rows.find((r) => r.phase === 'drive'), last = rows.at(-1)
const unseen = rows.filter((r) => r.wasm != null).map((r) => r.footprint - r.gpu - r.wasm)
const crossed = rows.find((r) => r.footprint > LIMIT_MB * MB)
const summary = {
  host: 'WKWebView (macOS system WebKit)', device, minutes, drove, gone: page.gone,
  peakMB: +mb(peak?.max ?? 0), mostSampledMB: +mb(most?.footprint ?? 0), mostAt: { t: most?.t, phase: most?.phase, km: most?.drive ? most.drive.metres / 1000 : null },
  bootPeakMB: +mb(bootMaxRow?.max ?? 0),
  bootMostSampledMB: +mb(bootSampledRow?.footprint ?? 0),
  drivePeakSampledMB: +mb(driveSampledRow?.footprint ?? 0),
  steadyPeakSampledMB: +mb(steadySampledRow?.footprint ?? 0),
  postBootNewHighWater: postBootHighWater > (bootMaxRow?.max ?? 0),
  startDriveMB: +mb(first?.footprint ?? 0), settledMB: +mb(last?.footprint ?? 0),
  countedAtMost: { gpuMB: +mb(Math.max(...rows.map((r) => r.gpu ?? 0))), wasmMB: +mb(Math.max(...rows.map((r) => r.wasm ?? 0))) },
  breakdown: {
    atBootMost: breakdownOf(bootSampledRow),
    atDriveMost: breakdownOf(driveSampledRow),
    atSettled: breakdownOf(last),
  },
  unseenMB: unseen.length ? { least: +mb(Math.min(...unseen)), most: +mb(Math.max(...unseen)), atMost: +mb(most.footprint - most.gpu - (most.wasm ?? 0)) } : null,
  crossed2048: crossed ? { t: crossed.t, km: crossed.drive ? crossed.drive.metres / 1000 : null } : null,
  gpuProcessMostMB: +mb(Math.max(...rows.map((r) => r.gpuProcess ?? 0))),
  worstGapMs: finalPace?.worstGapMs ?? null,
  stallsOver100: finalPace?.stallsOver100 ?? null,
  freezesOver250: finalPace?.freezesOver250 ?? null,
  maxFreezeMs,
  freezesOverMax: finalPace?.freezesOverMax ?? null,
  paceFrames: finalPace?.frames ?? null,
  invisibleHit: finalPace?.invisibleHit ?? null,
  lateSectorInFrustum: finalPace?.lateSectorInFrustum ?? null,
  stagedHits: finalPace?.stagedHits ?? null,
  stagedBytesMB: finalPace?.stagedBytes == null ? null : Math.round((finalPace.stagedBytes / MB) * 100) / 100,
  stagedCount: finalPace?.stagedCount ?? null,
  stagedEvictions: finalPace?.stagedEvictions ?? null,
  workerRecycles: finalPace?.workerRecycles ?? null,
  bootBudgetMiB,
  ...(finalPace?.lateEvents?.length ? { lateEvents: finalPace.lateEvents } : {}),
  ...(finalPace?.invisibleEvents?.length ? { invisibleEvents: finalPace.invisibleEvents } : {}),
  polygon: polygonBeat,
}
// The footprint against the distance driven: the most at each half kilometre.
const byKm = new Map()
for (const r of rows) if (r.drive && r.phase === 'drive') { const k = Math.floor(r.drive.metres / 500) / 2; byKm.set(k, Math.max(byKm.get(k) ?? 0, r.footprint)) }
console.log(`\nWebContent's footprint by distance driven (the most in each half kilometre):\n  ${[...byKm].map(([k, b]) => `${k.toFixed(1)} km ${mb(b)} MB`).join(', ')}`)
if (finalPace) console.log(`rAF pace (post-boot): ${finalPace.frames} frames, worstGapMs ${finalPace.worstGapMs} ms, stallsOver100 ${finalPace.stallsOver100}, freezesOver250 ${finalPace.freezesOver250}, freezesOver${maxFreezeMs}ms ${finalPace.freezesOverMax}`)
summary.byKm = Object.fromEntries([...byKm].map(([k, b]) => [k.toFixed(1), +mb(b)]))
writeFileSync(join(out, 'samples.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2))
console.log(`\n${JSON.stringify(summary, null, 2)}\nwritten to ${out}`)

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
check(!page.gone, `the WebContent process lived through the play${page.gone ? ` (it ended at ${page.gone.at})` : ''}`)
check(!last?.failed, 'the picture kept drawing')
// A page that stops drawing holds less: every minute drew, and the page was never hidden.
const minutesOf = new Map()
for (const r of rows.filter((r) => r.frames != null)) { const k = Math.floor(r.t / 60), was = minutesOf.get(k); minutesOf.set(k, was ? [was[0], r] : [r, r]) }
const fps = [...minutesOf.values()].filter(([a, b]) => b.t - a.t >= 20).map(([a, b]) => (b.frames - a.frames) / (b.t - a.t))
check(fps.length > 0 && Math.min(...fps) >= 10 && rows.every((r) => r.visible == null || r.visible === 'visible'), `the page drew all along (${fps.length ? `${Math.round(Math.min(...fps))} to ${Math.round(Math.max(...fps))}` : 'no'} frames a second by the minute, never hidden)`)
if (polygon) check(Boolean(polygonBeat?.ok), `the Marconi Polygon hero car was summoned and driven (${JSON.stringify(polygonBeat)})`)
if (rockets) check(!played?.error && played?.blasts >= 4 && played?.opened >= 2, `the rockets were fired and Settings opened (${JSON.stringify(played)})`)
check((drove?.metres ?? 0) >= minutes * 60 * 3, `the car was driven (${((drove?.metres ?? 0) / 1000).toFixed(2)} km in ${minutes} min, ${drove?.resets ?? 0} times set back on the road; at least ${(minutes * 0.18).toFixed(2)} km)`)
check((bootMaxRow?.max ?? Infinity) <= bootBudgetMiB * MB, `WebContent boot peak at most ${bootBudgetMiB} MiB (${(bootBudgetMiB / 1024).toFixed(2)} GiB; got ${mb(bootMaxRow?.max ?? 0)} MiB)`)
check((finalPace?.lateSectorInFrustum ?? 0) === 0, `no visible late L0 sectors in frustum (got ${finalPace?.lateSectorInFrustum ?? '?'})`)
check((finalPace?.invisibleHit ?? 0) === 0, `no invisible pole or sector hits (got ${finalPace?.invisibleHit ?? '?'})`)
if (guard) check((peak?.max ?? Infinity) <= BUDGET_MB * MB, `WebContent's footprint at most ${BUDGET_MB} MiB at any moment (most ${mb(peak?.max ?? 0)} MiB; jetsam's limit ${LIMIT_MB} MiB)`)
if (guard) check((finalPace?.frames ?? 0) > 0 && (finalPace?.freezesOverMax ?? 0) === 0, `no WebKit frame freeze over ${maxFreezeMs} ms (worst ${finalPace?.worstGapMs ?? '?'} ms, >250ms: ${finalPace?.freezesOver250 ?? '?'}, >100ms: ${finalPace?.stallsOver100 ?? '?'})`)
if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); end(1) } else { console.log('webkit-footprint: ok'); end(0) }
