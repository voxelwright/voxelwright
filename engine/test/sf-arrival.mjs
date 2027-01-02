// The arrival in San Francisco (#711, page/homecoming.ts, entry.ts `arrive`, on by default, `?arrival=0` turns it off): once the realm is ready
// the map opens over downtown and comes down in a few swift drops onto the player.
//
//   - A returning player (a saved place at Washington Square, their last car, the garage's blue coupe) lands within
//     reach of that place, sitting on one of the square's benches, the car made again and parked beside them; nothing
//     is remembered while it plays; they stand up as they walk off; the map picker never opened.
//   - A first visit (no save) lands at North Beach, with no car, and its first picture is the street and the Pyramid,
//     not a wall (#3310): from the eye where it really ends, on a desk and an upright phone, nothing stands near over
//     the middle of the picture, the street is open far down, and the spire is in the picture, with nothing of the city
//     or of the page's own (the place's name above all) over it.
//   - A start asked for by name (`?start=clay`, #2504): on foot exactly where it was chosen, facing its way, its car on
//     its own spot within a few steps, F drives it, and a save already there is left as it was.
//   - The settings console never opens on the way down, not for one frame either (#2504: it was laid out and folded
//     away again in the frame they landed, the longest of the arrival).
//   - Reduced motion: fewer drops, still pictures.
//   - A phone held upright lands the same way.
//   - On a throttled phone with `boards.js` failing, `#loading` stays up until the 3D arrival map is drawn (never
//     dismissing early onto the blue veil or Ina Coolbrith Park) and the arrival still completes.
// Frames along the way are saved for looking at (`--shots`).
//
//   node test/sf-arrival.mjs [--no-build] [--dist dist-sf] [--code <engine folder>] [--shots ~/.village/engine/sf/arrival] [--only desk,first,start,still,phone,throttled] [--headed]
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { arg, CHROME, has, here, launchChrome, realmShot, turn } from './kit.mjs'
import { mirrorPage } from './lib/mirror.ts'
import { plain } from '../player/serve.ts'
import { FIRST_SIGHT, SEAT_REACH, STARTS, SWOOP_CLEAR } from '../page/homecoming.ts'

/**
 * Only the billboards module itself: `boards.js` (unbundled, `--code`) or its hashed chunk (`c-boards-<hash>.js`,
 * sf/bundle.ts). Never `boards-gate.js`, which street-kept.ts imports statically, so aborting it takes tier2 down.
 */
export const BOARDS_MODULE = /\/(?:c-)?boards(?:-[0-9a-f]{6,})?\.js(?:\?.*)?$/

const raceTimeout = (promise, ms) => new Promise((done) => {
  let settled = false
  const timer = setTimeout(() => { if (!settled) { settled = true; done('timeout') } }, ms)
  timer.unref?.()
  Promise.resolve(promise).then(
    () => { if (!settled) { settled = true; clearTimeout(timer); done('ok') } },
    () => { if (!settled) { settled = true; clearTimeout(timer); done('err') } },
  )
})

/**
 * Tears down open browser contexts, CDP sessions, HTTP server, Chromium process, and GPU turn with bounded
 * timeouts so a stalled Chromium/WebGPU shutdown never hangs the process until the outer 300 s alarm (#1071).
 */
export async function closeSafely({ browser = null, contexts = [], cdpSessions = [], site = null, back = null, timeoutMs = 5_000 } = {}) {
  for (const cdp of [...cdpSessions]) {
    await raceTimeout(cdp?.detach?.(), Math.min(1_000, timeoutMs))
  }
  for (const ctx of [...contexts]) {
    await raceTimeout(ctx?.close?.(), Math.min(2_000, timeoutMs))
  }
  try { site?.closeAllConnections?.() } catch { /* best-effort */ }
  try { site?.server?.closeAllConnections?.() } catch { /* best-effort */ }
  try { site?.stop?.() } catch { /* best-effort */ }
  let browserClosed = true
  if (browser) {
    const res = await raceTimeout(browser.close(), timeoutMs)
    if (res === 'timeout') {
      browserClosed = false
      try { browser.process?.()?.kill?.('SIGKILL') } catch { /* already gone */ }
    }
  }
  try { back?.() } catch { /* best-effort */ }
  return { browserClosed }
}

async function main() {
const dist = arg('dist', join(here, 'dist-sf'))
const shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'arrival'))
/** Only these cases (`--only desk,phone`): desk, first, start, still, phone, throttled. */
const only = arg('only', null)?.split(',') ?? null
const runs = (name) => !only || only.includes(name)
/** Closes a scenario's context without waiting on a stalled one: what did not close stays listed for `cleanup`. */
const shut = async (ctx) => { if ((await raceTimeout(ctx.close(), 2_000)) !== 'timeout') openContexts.delete(ctx) }
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

if (!has('no-build')) {
  const built = spawnSync(process.execPath, [join(here, 'sf/build.ts'), '--out', dist], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.error(built.stdout + built.stderr); process.exit(1) }
}
mkdirSync(shots, { recursive: true })
// `--code <engine folder>` draws that checkout's page code over the built folder (test/sf-overlay.mjs), so a branch is
// judged without a release build of its own.
const site = has('code') ? await (await import('./sf-overlay.mjs')).overlay(dist, resolve(arg('code', here))) : await plain(dist, '127.0.0.1', 0)
const back = await turn()
const openContexts = new Set()
const openCdp = new Set()
let browser = null
let cleaned = false
const cleanup = async () => {
  if (cleaned) return
  cleaned = true
  await closeSafely({ browser, contexts: openContexts, cdpSessions: openCdp, site, back })
  openContexts.clear()
  openCdp.clear()
}
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.once(signal, () => { void cleanup().finally(() => process.exit(1)) })
}
browser = await launchChrome({ ...CHROME, headless: !has('headed') })

/** Washington Square (32 benches in places.json), and the coupe left on Union St beside it. Cells. */
const PLACE = { x: 519_300, y: 0, z: 661_250, yaw: 1.4, realm: 'sf', release: null }
const CAR = { car: { from: 'summon', model: 'coupe', color: 'Blue' }, pose: { x: 519_500, y: 0, z: 661_760, yaw: 1.57 }, left: Date.now() - 3_600_000, realm: 'sf', release: null }
const FIRST = { x: 521_250, z: 663_400 }
const saved = (records) => JSON.stringify({ v: 1, records: Object.fromEntries(Object.entries(records).map(([k, value]) => [k, { at: Date.now() - 3_600_000, value }])) })

/** Opens the page with a save, watches the arrival, and saves a frame every `every` ms while it plays. */
async function arrive(name, { records = null, viewport = { width: 1280, height: 720 }, reduced = false, every = 300, mobile = false, query = '', mirror = false } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, ...(mobile ? { isMobile: true, hasTouch: true } : {}), ...(reduced ? { reducedMotion: 'reduce' } : {}) })
  openContexts.add(ctx)
  // The eye's height on every frame while it comes down: it never goes back up (as it did when the body was set down, #711).
  await ctx.addInitScript(() => {
    const eyes = globalThis.__eyes = [], at = globalThis.__eyeAt = []
    const tick = () => { const e = globalThis.engine; if (e?.pose && e.explore?.state === 'going') { eyes.push(e.pose.y); at.push([e.pose.x, e.pose.y, e.pose.z]) } requestAnimationFrame(tick) }
    requestAnimationFrame(tick)
  })
  // Every time the console opens, read from its class as it changes: opened and folded again within one frame counts too.
  await ctx.addInitScript(() => {
    const opened = globalThis.__consoleOpened = []
    const isOpen = (c) => (c ?? '').split(/\s+/).includes('open')
    const find = setInterval(() => {
      const root = document.querySelector('div#realm') // (the build's record is a script of the same id)
      if (!root) return
      clearInterval(find)
      globalThis.__consoleWatched = true
      new MutationObserver((records) => {
        const was = records.map((r) => r.oldValue).concat(root.getAttribute('class'))
        for (let i = 1; i < was.length; i++) if (!isOpen(was[i - 1]) && isOpen(was[i])) opened.push(globalThis.engine?.explore?.state ?? 'before')
      }).observe(root, { attributes: true, attributeFilter: ['class'], attributeOldValue: true })
    }, 5)
  })
  // The street not in yet, as on the owner's phone (see `trip`): while `__unloaded` says so, the page's core holds
  // nothing in a square round a place, whatever has really come in there. (Only the page's own core: no worker's.)
  await ctx.addInitScript(() => {
    const wrapEx = (ex) => {
      if (typeof ex.world_kind !== 'function') return ex
      const exports = Object.assign(Object.create(null), ex), kind = ex.world_kind
      exports.world_kind = (x, y, z) => { const h = globalThis.__unloaded; return h && performance.now() < h.until && Math.abs(x - h.x) < h.r && Math.abs(z - h.z) < h.r ? 0 : kind(x, y, z) }
      return exports
    }
    const real = WebAssembly.instantiateStreaming
    WebAssembly.instantiateStreaming = async (...a) => {
      const got = await real.apply(WebAssembly, a)
      return { module: got.module, instance: { exports: wrapEx(got.instance.exports) } }
    }
    const realInst = WebAssembly.instantiate
    WebAssembly.instantiate = async (...a) => {
      const got = await realInst.apply(WebAssembly, a)
      if (a[0] instanceof WebAssembly.Module) return { exports: wrapEx(got.exports) }
      return { module: got.module, instance: { exports: wrapEx(got.instance.exports) } }
    }
  })
  if (records) await ctx.addInitScript((blob) => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('voxelwright.save', blob); sessionStorage.setItem('seeded', '1') } }, saved(records))
  if (mirror) await mirrorPage(ctx) // (else the saved pictures are empty on an NVIDIA card; it costs frames, so only where nothing is timed)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(`${site.url}/sf/index.html${query}`)
  await page.waitForFunction(() => globalThis.engine?.homecoming, null, { timeout: 120_000 })
  // The loader is held over the map until the game is playable (#1063): the arrival's own time starts when it goes.
  const asked = Date.now()
  await page.waitForFunction(() => { const l = document.getElementById('loading'); return !l || l.classList.contains('done') || globalThis.engine.homecoming.landed }, null, { timeout: 60_000, polling: 100 })
  const began = Date.now(), holdMs = began - asked
  const frames = [], held = new Set(), states = new Set()
  let n = 0, hudShown = 0, builtAtLanding = null
  while (Date.now() - began < 40_000) {
    const s = await page.evaluate(() => ({ landed: globalThis.engine.homecoming.landed, built: globalThis.engine.neighborhood?.built ?? null, held: globalThis.engine.remembering.held, state: globalThis.engine.explore?.state, picking: !!globalThis.engine.map?.picking, hud: !document.documentElement.classList.contains('arriving') }))
    if (s.landed) { builtAtLanding = s.built; break }
    for (const h of s.held) held.add(h)
    states.add(s.state + (s.picking ? '+picking' : ''))
    if (s.state === 'going' && s.hud) hudShown++
    const file = join(shots, `${name}-${String(n++).padStart(2, '0')}.png`)
    await page.screenshot({ path: file })
    frames.push(file)
    await page.waitForTimeout(every)
  }
  const ms = Date.now() - began
  // (`landed` is told as the eye starts its swing in: the first picture is once that is over and the place's name has faded in.)
  let picture = null
  if (mirror) {
    await page.waitForFunction(() => globalThis.engine.explore.state === 'in' && Number(getComputedStyle(document.getElementById('entry-title')).opacity) > 0.9, null, { timeout: 30_000, polling: 50 })
    picture = await firstPicture(page)
    await realmShot(page, join(shots, `${name}-name.png`))
  }
  await page.waitForTimeout(1500)
  await page.screenshot({ path: join(shots, `${name}-landed.png`) })
  const got = await page.evaluate(() => {
    const e = globalThis.engine, h = e.homecoming, f = e.me.feet, car = e.carSummon?.car ?? null, w = car ? e.alive.where(car) : null
    return { goal: { from: h.goal.from, x: h.goal.x, z: h.goal.z }, spot: h.spot, car: h.car, pointed: h.pointed, dropped: h.dropped, landed: h.landed, feet: f ? f.at : null, carAt: w ? w.at : null, sit: e.me.limbs?.move?.name ?? null, phone: e.me.phoneReading, engaged: e.first.engaged, state: e.explore.state, held: e.remembering.held, saved: e.save.get('car') }
  })
  const console_ = await page.evaluate(() => ({ watched: globalThis.__consoleWatched === true, opened: globalThis.__consoleOpened }))
  const rise = await page.evaluate(() => { const y = globalThis.__eyes; let worst = 0; for (let i = 1; i < y.length; i++) worst = Math.max(worst, y[i] - y[i - 1]); return { worst, frames: y.length } })
  // The eye on its way down never passes through, or within a lens's reach of, something solid (a trunk filled the
  // phone's picture, #711): cells round each frame's eye, as the world has them once landed.
  const through = await page.evaluate((clear) => {
    const e = globalThis.engine, hit = [], all = globalThis.__eyeAt
    all.forEach(([x, y, z], i) => {
      const c = [x * 10, y * 10, z * 10]
      if ([[0, 0, 0], [clear, 0, 0], [-clear, 0, 0], [0, clear, 0], [0, -clear, 0], [0, 0, clear], [0, 0, -clear]].some(([dx, dy, dz]) => e.kind(c[0] + dx, c[1] + dy, c[2] + dz))) hit.push(`#${i}:${c.map(Math.round)}`)
    })
    return { frames: all.length, hit: hit.length, first: hit.length ? `${hit.join(' ')} (of ${all.length}; landed eye ${[e.pose.x * 10, e.pose.y * 10, e.pose.z * 10].map(Math.round)})` : null }
  }, SWOOP_CLEAR - 1)
  // The title is legible over anything: white words on a plate dark enough to keep 4.5:1 over a white wall.
  const title = await page.evaluate(() => {
    const st = getComputedStyle(document.getElementById('entry-title')), m = /rgba?\(([^)]+)\)/.exec(st.backgroundColor)
    const [r, g, b, a = 1] = m ? m[1].split(/[ ,/]+/).filter(Boolean).map(Number) : [0, 0, 0, 0]
    const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
    const over = [r, g, b].map((v) => v * a + 255 * (1 - a)).map(lin), lum = 0.2126 * over[0] + 0.7152 * over[1] + 0.0722 * over[2]
    return { contrast: 1.05 / (lum + 0.05), plate: st.backgroundColor }
  })
  return { page, ctx, got, picture, ms, holdMs, held: [...held], states: [...states], errors, frames, hudShown, builtAtLanding, rise, through, title, console: console_ }
}

/**
 * What the first picture shows, read from the eye the page is drawn from, once down and with the place's name still up.
 * `near`: the nearest thing (metres) over the middle of the picture, 20 degrees to either side, along the ground at the
 * knee and the head. `street`: how many degrees of it in one piece are open for 100 m. `spire`: the Pyramid's upper
 * half in the picture's pixels, whether the city's cells hide any of it, and which of the page's own things lie over it.
 * A way ends where the core holds no ground (tiles not in), so what has not loaded is never said to be open. Cars,
 * people and wires are not cells: pictures say whether those are in the way.
 */
const firstPicture = (page) => page.evaluate((sight) => {
  const e = globalThis.engine, M = 10, solid = (x, y, z) => !!e.kind(Math.floor(x), Math.floor(y), Math.floor(z))
  const f = e.me.feet.at, { yaw, pitch } = e.pose
  const open = (way) => {
    let y = f[1]
    for (let d = 6; d < 2000; d += 2) {
      const x = f[0] + Math.sin(way) * d, z = f[2] - Math.cos(way) * d
      let top = null
      for (let k = y + 3; k > y - 12 && top === null; k--) if (solid(x, k, z)) top = k + 1
      if (top === null || top > y + 3) return d / M
      y = top
      for (let h = 4; h <= 18; h += 2) if (solid(x, y + h, z)) return d / M
    }
    return 200
  }
  const ways = []
  for (let a = -20; a <= 20; a++) ways.push(open(yaw + a * Math.PI / 180))
  let street = 0, run = 0
  for (const w of ways) { run = w >= 100 ? run + 1 : 0; street = Math.max(street, run) }
  const W = innerWidth, H = innerHeight, focal = H / 2 / Math.tan(e.fov * Math.PI / 360), eye = [e.pose.x, e.pose.y, e.pose.z]
  const pixel = (p) => {
    const dx = p[0] - eye[0], dy = p[1] - eye[1], dz = p[2] - eye[2], flat = dx * Math.sin(yaw) - dz * Math.cos(yaw)
    const ahead = flat * Math.cos(pitch) + dy * Math.sin(pitch), up = dy * Math.cos(pitch) - flat * Math.sin(pitch), right = dx * Math.cos(yaw) + dz * Math.sin(yaw)
    return ahead > 0 ? [W / 2 + focal * right / ahead, H / 2 - focal * up / ahead] : [-1, -1]
  }
  const hides = (p) => { const d = p.map((v, i) => v - eye[i]), far = Math.hypot(...d); for (let s = 1; s < Math.min(far, 400); s += 0.2) if (solid(...eye.map((v, i) => (v + d[i] * s / far) * M))) return true; return false }
  const plates = [...document.querySelectorAll('#entry-title, #minimap, #tools, #hud, #notices p, [data-panel]')]
    .filter((el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true })).map((el) => ({ id: el.id || el.dataset.panel || el.tagName, r: el.getBoundingClientRect() })).filter(({ r }) => r.width > 0 && r.height > 0 && r.width < W * 0.9)
  const spire = [263, 250, 220, 190, 160, 130].map((high) => {
    const p = [sight.x, high, sight.z], [x, y] = pixel(p), half = focal * (263.5 - high) * 0.1 / Math.hypot(sight.x - eye[0], sight.z - eye[2])
    const over = plates.filter(({ r }) => x + half > r.left && x - half < r.right && y > r.top && y < r.bottom).map(({ id }) => id)
    return { x: Math.round(x), y: Math.round(y), inside: x - half > 0 && x + half < W && y > 0 && y < H, hidden: hides(p), over }
  })
  return { near: Math.min(...ways), ahead: ways[20], street, spire, name: document.getElementById('entry-title').classList.contains('on'), feet: f, yaw }
}, { x: FIRST_SIGHT.x, z: FIRST_SIGHT.z })

/** The console stayed folded from the page's start until after the landing. */
const folded = (r, where) => check(r.console.watched && r.console.opened.length === 0, `${where}: the settings console never opens on the way down (${r.console.watched ? `${r.console.opened.length} openings${r.console.opened.length ? `, ${r.console.opened.join(', ')}` : ''}` : 'it was not found'})`)

/**
 * A trip from the map comes down as the arrival does, to the player on foot (owner's report, 2026-12-05: on an iPhone
 * a map trip left them 26 m over Folsom Street, with 3,288 tiles still to come, and nothing ever set them down). From
 * Washington Square to a café on the Great Highway, the street there not in for its first 9 s (`__unloaded`, longer
 * than the trip used to wait), with a tap to hurry it along a second in: the trip waits for ground to stand on however
 * long it takes, and never sets them down flying.
 */
async function trip(r, where) {
  const going = r.page.evaluate(async () => {
    const e = globalThis.engine, to = { x: 43_100, z: 69_267 }, ys = []
    globalThis.__unloaded = { x: to.x * 10, z: to.z * 10, r: 1500, until: performance.now() + 9000 }
    const watch = setInterval(() => ys.push(e.pose.y), 100)
    const t0 = performance.now()
    await e.entry.visit(to.x, to.z, 'Andytown Coffee', { cx: e.pose.x, cz: e.pose.z, yaw: 0.3, tilt: 0.95, span: 1800, extrude: 1 })
    const took = (performance.now() - t0) / 1000
    clearInterval(watch)
    await new Promise((r) => setTimeout(r, 1500))
    const f = e.me.feet
    return { took, on: !!e.me.on, state: e.explore.state, d: f ? Math.hypot(f.at[0] / 10 - to.x, f.at[2] / 10 - to.z) : null, eyeOver: f ? e.pose.y - f.at[1] / 10 : null, highest: Math.max(...ys) }
  })
  await r.page.waitForTimeout(1200)
  await r.page.mouse.click(200, 300)
  const t = await going
  check(t.on && t.state === 'in' && t.d !== null && t.d < 120 && t.eyeOver < 4, `${where}: a map trip to a street not in yet lands the player on foot near the place once it is, not flying over it (${t.on ? 'on foot' : 'flying'}, ${t.state}, ${t.d?.toFixed(0)} m from it, eye ${t.eyeOver?.toFixed(1)} m over the feet, after ${t.took.toFixed(1)} s)`)
  check(t.highest > 60, `${where}: and comes down from the map's height (highest ${t.highest.toFixed(0)} m)`)
}

try {
  if (runs('desk')) {
    console.log('\nreturning, desk (1280x720): Washington Square with the blue coupe')
    const r = await arrive('desk', { records: { place: PLACE, car: CAR, visit: { first: Date.now() - 86_400_000, last: Date.now() - 3_600_000, count: 3 } } })
    const { got } = r
    check(got.landed && got.engaged && got.state === 'in', `the arrival lands in the realm (${got.state}, in ${(r.ms / 1000).toFixed(1)} s from ready)`)
    check(r.ms < 15_000, `it lands within 15 s of the map being shown (${(r.ms / 1000).toFixed(1)} s; the loader was held ${(r.holdMs / 1000).toFixed(1)} s before it for the game to be playable)`)
    check(got.goal.from === 'saved' && got.dropped >= 3 && got.dropped <= 4, `from the saved place, in ${got.dropped} drops (3 to 4, then the swing)`)
    check(!r.states.some((s) => s.includes('picking')), `the map picker never opened (${r.states.join(', ')})`)
    check(r.held.includes('arrival') && !got.held.includes('arrival'), `nothing is remembered while it plays (${r.held.join(', ')}), and it is let go after (${got.held.join(', ') || 'none'})`)
    const d = got.feet ? Math.hypot(got.feet[0] - PLACE.x, got.feet[2] - PLACE.z) : Infinity
    check(d <= SEAT_REACH + 20, `the player is within ${SEAT_REACH / 10 + 2} m of where they were, at most a seat away (${(d / 10).toFixed(1)} m)`)
    check(got.spot?.kind === 'bench' || got.spot?.kind === 'patio', `a seat is found near (${JSON.stringify(got.spot && { kind: got.spot.kind, name: got.spot.name })})`)
    check(got.sit === 'sit' && got.phone === true, `they are sitting, reading their phone (${got.sit}, ${got.phone})`)
    check(r.rise.frames > 30 && r.rise.worst < 3, `the camera only ever comes down, from the map to the street (${r.rise.frames} frames; the most it rose between two was ${r.rise.worst.toFixed(1)} m)`)
    folded(r, 'desk')
    check(r.hudShown === 0, `the game's controls stay hidden while the camera comes down (${r.hudShown} looks showed them)`)
    check(r.through.frames > 30 && r.through.hit === 0, `the eye never passes through or grazes something solid on its way down (${r.through.hit} of ${r.through.frames} frames did${r.through.first ? `, first at ${r.through.first}` : ''})`)
    check(r.title.contrast >= 4.5, `the title keeps 4.5:1 over a white wall (${r.title.contrast.toFixed(1)}:1 on ${r.title.plate})`)
    check(r.builtAtLanding === true, `the squares and shops round them were all built before the map gave way (${r.builtAtLanding})`)
    check(got.car === 'parked' && !!got.carAt && got.pointed === true, `the last car is made again, parked, and pointed out as theirs (${got.car}, ${got.pointed})`)
    const c = got.feet && got.carAt ? Math.hypot(got.feet[0] - got.carAt[0], got.feet[2] - got.carAt[2]) : Infinity
    check(c <= 300, `the car is beside them, within 30 m (${(c / 10).toFixed(1)} m)`)
    check(r.errors.length === 0, `no page errors (${r.errors.slice(0, 3).join(' | ')})`)
    // Off they go: up from the bench.
    await r.page.keyboard.down('KeyW'); await r.page.waitForTimeout(1200); await r.page.keyboard.up('KeyW')
    const up = await r.page.evaluate(() => ({ sit: globalThis.engine.me.limbs?.move?.name ?? null }))
    check(up.sit === null, `walking off, they stand up (${up.sit})`)
    await trip(r, 'desk')
    await shut(r.ctx)
  }

  if (runs('first')) for (const [name, size] of Object.entries({ first: {}, 'first-phone': { viewport: { width: 390, height: 844 }, mobile: true } })) {
    console.log(`\nfirst visit, ${name === 'first' ? 'desk' : 'phone upright (390x844)'}: no save`)
    const r = await arrive(name, { every: 600, mirror: true, ...size })
    const { got } = r
    const d = got.feet ? Math.hypot(got.feet[0] - FIRST.x, got.feet[2] - FIRST.z) : Infinity
    check(got.landed && got.goal.from === 'first' && got.car === 'none', `a first visit lands with no car (${got.goal.from}, ${got.car})`)
    folded(r, name)
    check(d <= 1000, `at North Beach (${(d / 10).toFixed(1)} m from Columbus Ave)`)
    const v = r.picture, [tip] = v.spire, over = [...new Set(v.spire.flatMap((p) => p.over))]
    // (Measured: 19 m at the edge, a shop's planter, and 14 degrees of open street; facing the shop it was 1.6 m and none.)
    check(v.near >= 15, `nothing solid within 15 m over the middle 40 degrees of the first picture (the nearest ${v.near.toFixed(1)} m, straight ahead ${v.ahead.toFixed(1)} m; feet ${v.feet.map(Math.round)}, facing ${v.yaw.toFixed(2)})`)
    check(v.street >= 10, `the street in it is open for 100 m over 10 degrees or more (${v.street})`)
    check(v.spire.every((p) => p.inside && !p.hidden), `the Pyramid's upper half is in it, and nothing of the city before it (its top at ${tip.x}, ${tip.y}${v.spire.some((p) => p.hidden) ? ', hidden' : ''})`)
    check(v.name && over.length === 0, `nor anything of the page's own, the place's name still up (${over.join(', ') || 'clear'}${v.name ? '' : ', but the name had gone'})`)
    check(r.through.frames > 30 && r.through.hit === 0, `the eye never passes through or grazes something solid on its way down (${r.through.hit} of ${r.through.frames} frames did${r.through.first ? `, first at ${r.through.first}` : ''})`)
    // Once more with the name gone, for looking at (the first picture itself is saved as it is measured).
    await r.page.waitForFunction(() => !document.getElementById('entry-title').classList.contains('on'), null, { timeout: 10_000 })
    await r.page.waitForTimeout(3000)
    await realmShot(r.page, join(shots, `${name}-after.png`))
    check(r.errors.length === 0, `no page errors (${r.errors.slice(0, 3).join(' | ')})`)
    await shut(r.ctx)
  }

  if (runs('start')) for (const [name, start] of Object.entries(STARTS)) {
    console.log(`\na start asked for by name: ?start=${name}, with a save at Washington Square`)
    const r = await arrive(`start-${name}`, { records: { place: PLACE, car: CAR }, query: `?start=${name}`, every: 600 })
    const { got } = r, off = (a, x, z) => (a ? Math.hypot(a[0] - x, a[2] - z) / 10 : Infinity)
    const left = start.car.left, stood = off(got.feet, start.x * 10, start.z * 10), parked = off(got.carAt, left.x, left.z)
    check(got.landed && got.goal.from === 'start' && !got.spot && !got.sit, `lands on their feet (${got.goal.from}, ${got.sit ?? 'standing'})`)
    folded(r, `start-${name}`)
    check(stood < 0.5, `where it was chosen (${stood.toFixed(1)} m off)`)
    check(got.car === 'parked' && parked < 1, `its car on its own spot (${got.car}, ${parked.toFixed(1)} m off)`)
    const now = () => r.page.evaluate(() => { const e = globalThis.engine, w = e.carSummon.car && e.alive.where(e.carSummon.car); return { yaw: e.pose.yaw, front: w ? Math.atan2(w.front[0], -w.front[2]) : null, mine: !!w && e.alive.riding === e.carSummon.car, hour: e.hour, place: e.save.get('place'), car: e.save.get('car') } })
    const turned = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)))
    const at = await now()
    check(turned(at.yaw, start.yaw) < 0.1 && turned(at.front, left.yaw) < 0.1, `both face its way (they ${at.yaw.toFixed(2)}, the car ${at.front?.toFixed(2)})`)
    check(Math.abs(at.hour - start.sky.hour) < 0.1, `in its hour (${at.hour})`)
    // To the car as a player goes: turned to it, W, then F.
    for (let i = 0; i < 24 && !(await now()).mine; i++) {
      const far = await r.page.evaluate(() => { const e = globalThis.engine, f = e.me.feet.at, w = e.alive.where(e.carSummon.car).at; e.pose.yaw = Math.atan2(w[0] - f[0], f[2] - w[2]); return Math.hypot(w[0] - f[0], w[2] - f[2]) / 10 })
      if (far < 3.2) { await r.page.keyboard.up('KeyW'); await r.page.keyboard.press('KeyF'); await r.page.waitForTimeout(1500) } else { await r.page.keyboard.down('KeyW'); await r.page.waitForTimeout(200) }
    }
    await r.page.keyboard.up('KeyW')
    await r.page.waitForTimeout(4000)
    const after = await now()
    check(after.mine, 'a few steps and F, and they are at its wheel')
    check(after.place?.x === PLACE.x && after.place?.z === PLACE.z && after.car?.pose?.x === CAR.pose.x, `the save is as it was (${JSON.stringify(after.place)})`)
    check(r.errors.length === 0, `no page errors (${r.errors.slice(0, 3).join(' | ')})`)
    await shut(r.ctx)
  }

  if (runs('still')) {
    console.log('\nreduced motion: still pictures')
    const r = await arrive('still', { records: { place: PLACE }, reduced: true, every: 500 })
    folded(r, 'still')
    check(r.got.landed && r.got.dropped === 2, `fewer drops (${r.got.dropped}), and it lands`)
    await shut(r.ctx)
  }

  if (runs('phone')) {
    console.log('\nreturning, phone upright (390x844)')
    const r = await arrive('phone', { records: { place: PLACE, car: CAR }, viewport: { width: 390, height: 844 }, mobile: true })
    const d = r.got.feet ? Math.hypot(r.got.feet[0] - PLACE.x, r.got.feet[2] - PLACE.z) : Infinity
    const c = r.got.feet && r.got.carAt ? Math.hypot(r.got.feet[0] - r.got.carAt[0], r.got.feet[2] - r.got.carAt[2]) : Infinity
    check(r.got.landed && d <= SEAT_REACH + 20 && r.got.car === 'parked' && c <= 300, `lands beside their car on a phone (${(d / 10).toFixed(1)} m from the place, the car ${(c / 10).toFixed(1)} m away, ${r.got.car})`)
    check(r.through.frames > 30 && r.through.hit === 0, `on the phone too the eye never passes through or grazes something solid on its way down (${r.through.hit} of ${r.through.frames} frames did${r.through.first ? `, first at ${r.through.first}` : ''})`)
    check(r.title.contrast >= 4.5, `the phone's title keeps 4.5:1 over a white wall (${r.title.contrast.toFixed(1)}:1 on ${r.title.plate})`)
    check(r.errors.length === 0, `no page errors (${r.errors.slice(0, 3).join(' | ')})`)
    await trip(r, 'phone')
    await shut(r.ctx)
  }

  if (runs('throttled')) {
    console.log('\nthrottled phone (10 Mbit/s, 80 ms) with boards.js aborted: honest loader + resilient arrival')
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true })
    openContexts.add(ctx)
    await ctx.addInitScript(() => {
      const watch = globalThis.__loaderHonesty = { sawLoading: false, doneAt: null, mapReadyAtDone: false, exploreAtDone: null, veilAfterDone: 0 }
      const tick = () => {
        const l = document.getElementById('loading'), e = globalThis.engine
        if (l) watch.sawLoading = true
        const done = watch.sawLoading && (!l || l.classList.contains('done'))
        if (done && watch.doneAt === null) {
          watch.doneAt = Math.round(performance.now())
          watch.mapReadyAtDone = Boolean(e?.map?.ready)
          watch.exploreAtDone = e?.explore?.state ?? null
        }
        if (watch.sawLoading && !l && document.getElementById('arrival-veil')) watch.veilAfterDone++
        if (!e?.homecoming?.landed || e?.explore?.state !== 'in') requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    const page = await ctx.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await ctx.route(BOARDS_MODULE, (r) => r.abort())
    const cdp = await ctx.newCDPSession(page)
    openCdp.add(cdp)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 80, downloadThroughput: 10e6 / 8, uploadThroughput: 2e6 / 8 })
    const t0 = Date.now()
    await page.goto(`${site.url}/sf/index.html`)
    // Cold load at 10 Mbit/s + 80 ms RTT (especially under `--code` unbundled ES module overlay) needs up to 120 s (#1071).
    let landedInTime = true
    try {
      await page.waitForFunction(() => globalThis.engine?.homecoming?.landed === true && globalThis.engine?.explore?.state === 'in', null, { timeout: 120_000 })
    } catch {
      landedInTime = false
    }
    const elapsedS = ((Date.now() - t0) / 1000).toFixed(1)
    const res = await page.evaluate(() => ({
      honesty: globalThis.__loaderHonesty,
      landed: Boolean(globalThis.engine?.homecoming?.landed),
      engaged: Boolean(globalThis.engine?.first?.engaged),
      state: globalThis.engine?.explore?.state ?? null,
      mapReady: Boolean(globalThis.engine?.map?.ready),
      seen: globalThis.engine?.seen ?? null,
      behind: globalThis.engine?.behind?.() ?? null,
      veilLeft: !!document.getElementById('arrival-veil'),
      loadingLeft: !!document.getElementById('loading'),
    }))
    check(landedInTime && res.landed && res.engaged && res.state === 'in',
      `throttled phone: arrival lands cleanly when boards.js fails (${elapsedS} s, landed ${res.landed}, engaged ${res.engaged}, state ${res.state}, mapReady ${res.mapReady}, behind ${JSON.stringify(res.behind)})`)
    check(res.honesty.doneAt !== null && res.honesty.mapReadyAtDone && res.honesty.exploreAtDone === 'going',
      `throttled phone: #loading stays up until the 3D arrival map is drawn (doneAt ${res.honesty.doneAt} ms, mapReady ${res.honesty.mapReadyAtDone}, explore ${res.honesty.exploreAtDone})`)
    check(res.honesty.veilAfterDone === 0 && !res.veilLeft,
      `throttled phone: #arrival-veil is never left bare after #loading goes (veilAfterDone ${res.honesty.veilAfterDone}, veilLeft ${res.veilLeft})`)
    check(errors.length === 0, `throttled phone: no page errors (${errors.slice(0, 3).join(' | ')})`)
    if ((await raceTimeout(cdp.detach().catch(() => {}), 1_000)) !== 'timeout') openCdp.delete(cdp)
    await shut(ctx)
  }
} finally {
  await cleanup()
}
console.log(`\nframes in ${shots}`)
if (failures.length) { console.log(`\n${failures.length} failed:\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nsf-arrival: all passed')
process.exit(0)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
