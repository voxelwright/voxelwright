// Gameplay Slice 2 (#1924): a minute or two of real play in San Francisco at night, recorded frame by frame and
// judged. On foot to a car, a fast drive along Post Street to a walk-in shop, out, a sprint and a jump, in through the
// shop's door, a look round, and back out to the street.
//
//   node test/playtest-slice2.mjs [--dist folder] [--built] [--code checkout] [--url page] [--prefs auto|min|med|high|ultra]
//                                 [--profile desktop|desktop-ultrawide] [--seconds drive,inside] [--hour 22]
//                                 [--out folder] [--wait seconds] [--headed]
//
// `--seconds`: the most the drive may take, and how long the player stays in the shop. It writes `summary.md`,
// `result.json`, `motion.json` (the probe's rows, the runner's marks and phases, and `walkin`, its own samples of the
// walk-in shop) and `report.json` to `--out`. The checks are playtest-slice2-lib.mjs's. Exit: 0 pass, 1 fail,
// 3 not judged (nothing to judge, or the GPU was shared).
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { storefrontId } from '../page/storefront-layout.ts'
import { arg, CHROME, has, here, holders, launchChrome, quiet, turn } from './kit.mjs'
import { bootFailure } from './play-census.mjs'
import { PROFILES } from './play-gate.mjs'
import { buildPlayGateUrl } from './play-verdict.mjs'
import { exitCodeOf } from './playtest-action-slice-lib.mjs'
import { analyzeSlice2, markdownSlice2 } from './playtest-slice2-lib.mjs'

/** Post Street eastward from Divisadero (cells), Action Slice 1's street: clear of walls as far as the shop. */
const ROUTE = { from: [497011, 679075], to: [526506, 674170] }
/** A restaurant of the catalogue (bay/places.json: 1161 Post St), 1.3 km along the route, on its right. Its walk-in
 *  room was fitted and walked through on the released tiles. The page's own placement is what the runner follows. */
const SHOP = { n: 'Yamasho', x: 50990.6, z: 67701.7, nx: -0.154, nz: -0.988 }

const notJudged = (why) => { console.error(`FAILED: nothing was judged\n  ${why}`); process.exit(3) }
const prefs = arg('prefs', 'auto'), profile = arg('profile', 'desktop')
if (!PROFILES[profile]) notJudged(`--profile is one of ${Object.keys(PROFILES).join(', ')}`)
if (!['auto', 'min', 'med', 'high', 'ultra'].includes(prefs)) notJudged('--prefs is auto, min, med, high or ultra')
const [driveS, insideS] = arg('seconds', '75,6').split(',').map(Number)
if (![driveS, insideS].every((s) => s > 0)) notJudged('--seconds is two numbers of seconds: drive,inside')
const out = resolve(arg('out', join(tmpdir(), 'voxelwright-playtest-slice2')))

async function serveSite() {
  const url = arg('url', '')
  if (url) return { address: url, what: `deployed: ${url}`, stop: () => {} }
  const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
  if (!existsSync(join(dist, 'sf', 'index.html'))) notJudged(`${join(dist, 'sf', 'index.html')} is missing: build SF (node sf/build.mjs --fast --out <dir>) and pass --dist <dir>`)
  const served = has('built')
    ? await (await import('../player/serve.mjs')).plain(dist, '127.0.0.1', 0)
    : await (await import('./sf-overlay.mjs')).overlay(dist, resolve(arg('code', here)))
  let head = 'unknown'
  try { head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: resolve(arg('code', here)), encoding: 'utf8' }).trim() } catch { /* not a checkout */ }
  return { ...served, address: `${served.url}/sf/index.html`, what: has('built') ? `the built folder ${dist}` : `this checkout (${head}) over ${dist}` }
}

// ---------------------------------------------------------------------------------------------------------------
// In the page: `__slice`, what the runner does as the player. Its marks say what it did itself, so that the
// analyzer does not call its own cuts and aims faults. Nothing is marked in the shop: the camera there is under test.

function inPage({ route, shop }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const frame = () => new Promise((r) => requestAnimationFrame(r))
  const dx = route.to[0] - route.from[0], dz = route.to[1] - route.from[1], length = Math.hypot(dx, dz), ux = dx / length, uz = dz / length
  const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))
  const slice = { marks: [], phases: [], notes: [], track: [], car: null }
  const e = () => globalThis.engine
  const mark = (name, ms, cut = false) => slice.marks.push({ name, from: performance.now() - 20, to: performance.now() + ms, cut })
  const hold = (key, on) => e().input.hold(key, on)
  const release = () => { for (const k of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'Space']) hold(k, false) }
  const settled = async (limit = 60_000) => {
    for (const until = performance.now() + limit; performance.now() < until;) {
      const s = e().world.stats
      if (s.wanted === 0 && s.stale === 0) return true
      await sleep(200)
    }
    return false
  }
  /** The way the camera turns to face from one point (cells) to another. */
  const bearing = (fx, fz, tx, tz) => Math.atan2(tx - fx, -(tz - fz))
  const yawTo = (x, z) => bearing(e().pose.x * 10, e().pose.z * 10, x, z)
  /** Turns the camera as a hand would: eased, never in one frame. */
  const easeTo = async (yaw, pitch, ms) => {
    const from = e().pose.yaw, was = e().pose.pitch, turnBy = wrap(yaw - from), began = performance.now()
    await new Promise((done) => {
      const step = () => {
        const k = Math.min(1, (performance.now() - began) / ms), s = k * k * (3 - 2 * k)
        e().pose.yaw = from + turnBy * s
        e().pose.pitch = was + (pitch - was) * s
        if (k < 1) requestAnimationFrame(step)
        else done()
      }
      requestAnimationFrame(step)
    })
  }
  const aim = async (yaw, pitch, ms = 700) => { mark('aim', ms + 200); await easeTo(yaw, pitch, ms) }
  const where = (thing) => e().alive.where(thing)

  /** Where along the route (cells) a point is. */
  const alongOf = (x, z) => (x - route.from[0]) * ux + (z - route.from[1]) * uz
  const pointAt = (s) => [route.from[0] + ux * s, route.from[1] + uz * s]

  /** The shop's fitted room as the page has it (metres), or null while it is unmeasured. */
  const fit = () => e().walkIn?.placementFor(shop.id) ?? null
  /** A point `out` metres out of the shop's door (negative: into the shop), in cells. */
  const atDoor = (out) => {
    const p = fit(), x = p?.doorX ?? shop.x, z = p?.doorZ ?? shop.z, nx = p?.nx ?? shop.nx, nz = p?.nz ?? shop.nz
    return [(x + out * nx) * 10, (z + out * nz) * 10]
  }
  /** How far (m) the feet are past the door's plane, into the shop. */
  const depth = () => {
    const p = fit(), at = e().me.feet?.at
    return p && at ? (at[0] / 10 - p.doorX) * -p.nx + (at[2] / 10 - p.doorZ) * -p.nz : null
  }

  // One sample a drawn frame of what the motion probe cannot see (it knows no walk-in shop).
  let sampling = false
  const sample = (now) => {
    if (!sampling) return
    const eng = e(), at = eng.me.feet?.at, p = fit(), s = eng.world.stats
    slice.track.push({
      now, inside: eng.walkIn?.inside ? 1 : 0, ready: eng.walkIn?.isWalkInReady(shop.id) ? 1 : 0, separate: eng.interiors?.active ? 1 : 0, depth: depth(),
      x: at ? at[0] / 10 : null, y: at ? at[1] / 10 : null, z: at ? at[2] / 10 : null, floorY: p ? p.floorYCells / 10 : null,
      riding: eng.alive.riding ? 1 : 0, hour: eng.hour, late: s.lateSectorInFrustum, wanted: s.wanted, stale: s.stale,
    })
    requestAnimationFrame(sample)
  }
  slice.record = (on) => {
    if (on) slice.track.length = 0
    if (on && !sampling) { sampling = true; requestAnimationFrame(sample) } else sampling = on
  }

  /** A car of the player's own set down at a point of the street (cells), facing along it. */
  const setDown = async (x, z) => {
    const eng = e()
    let thing = null
    for (let tries = 0; tries < 5 && !thing; tries++) { thing = await eng.summonCar(); if (!thing) await sleep(700) }
    if (!thing) return null
    const ground = Math.round(eng.ground(x / 10, z / 10) * 10)
    const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][thing.motor.front], q = own - Math.atan2(uz, ux)
    const w = where(thing), low = w ? w.at[1] - Math.round(eng.ground(w.at[0] / 10, w.at[2] / 10) * 10) : 8
    eng.alive.place(thing, [x, ground + low + 1, z], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
    return thing
  }

  /** A car on the street, and the player on foot a few metres behind it. */
  slice.setUp = async () => {
    const eng = e()
    if (eng.alive.riding) eng.alive.mount(null)
    if (eng.me.on) eng.me.walk(false)
    const at = (along, side = 0) => [Math.round(route.from[0] + ux * along - uz * side), Math.round(route.from[1] + uz * along + ux * side)]
    const stand = (x, z, height) => Object.assign(e().pose, { x: x / 10, z: z / 10, y: e().ground(x / 10, z / 10) + height, yaw: Math.atan2(ux, -uz), pitch: -0.05 })
    stand(...at(20), 2)
    await sleep(1500)
    if (!(await settled())) slice.notes.push('the world had not settled before the car was set down')
    slice.car = await setDown(...at(60))
    if (!slice.car) return { why: 'no car could be set down' }
    stand(...at(15, 25), 1.7)
    eng.me.walk(true)
    for (let i = 0; i < 100 && !eng.me.feet; i++) await sleep(100)
    if (!eng.me.feet) return { why: 'the player did not get onto their feet' }
    await sleep(1500)
    await settled()
    return {}
  }

  slice.phase = (name) => {
    const open = slice.phases.at(-1)
    if (open && open.to === null) open.to = performance.now()
    if (name) slice.phases.push({ name, from: performance.now(), to: null })
  }

  /** Walks toward `target()` (cells), turned every frame by its time, until `done()` or `limit`. Stuck, it hops once. */
  async function walk(target, done, limit, turnRate = 4) {
    let at = performance.now(), from = null, since = at, hopped = false
    hold('KeyW', true)
    for (const until = at + limit; performance.now() < until && !done();) {
      const now = await frame(), feet = e().me.feet?.at, to = target()
      if (feet) e().pose.yaw += wrap(bearing(feet[0], feet[2], to[0], to[1]) - e().pose.yaw) * (1 - Math.exp(-Math.min(0.1, Math.max(0, now - at) / 1000) * turnRate))
      at = now
      if (feet && (!from || Math.hypot(feet[0] - from[0], feet[2] - from[2]) > 5)) { from = [...feet]; since = now }
      else if (now - since > 1500) {
        if (hopped) break
        hopped = true; since = now
        hold('Space', true); setTimeout(() => hold('Space', false), 120)
      }
    }
    hold('KeyW', false)
    return done()
  }
  const feetOff = (x, z) => { const at = e().me.feet?.at; return at ? Math.hypot(at[0] - x, at[2] - z) / 10 : Infinity }

  /** Walks, with one hop, until the car is in reach. */
  slice.walkToCar = async (limit = 6000) => {
    const car = () => where(slice.car)?.at
    const far = () => { const c = car(); return c ? feetOff(c[0], c[2]) : Infinity }
    if (car()) await aim(yawTo(car()[0], car()[2]), -0.12)
    await walk(() => [car()?.[0] ?? route.to[0], car()?.[2] ?? route.to[1]], () => far() <= 3, limit, 1.5)
    release()
    return { metres: Math.round(far() * 10) / 10 }
  }

  slice.mountMark = (name) => mark(name, 2500, true)
  slice.riding = () => Boolean(e().alive.riding)
  /** Whether the player is on the way into a car, or already in it (the camera is the game's until they are). */
  slice.entered = async () => {
    for (let i = 0; i < 80 && !e().alive.riding && (i < 10 || e().me.carEntryPose); i++) await sleep(100)
    return Boolean(e().alive.riding)
  }
  slice.mountAnyway = () => { mark('mount', 2500, true); e().alive.mount(slice.car); slice.notes.push('F did not get in: mounted by the engine') }

  /** Fast along the street, then braking to stop abreast of the shop's door. */
  slice.nightDrive = async (ms) => {
    const stopAt = alongOf(shop.x * 10, shop.z * 10), began = performance.now()
    let steer = 0, stuckSince = null, top = 0, backed = 0, braking = false, left = null
    const turnTo = (way) => {
      if (way === steer) return
      if (steer) hold(steer > 0 ? 'KeyD' : 'KeyA', false)
      if (way) hold(way > 0 ? 'KeyD' : 'KeyA', true)
      steer = way
    }
    hold('KeyW', true)
    while (performance.now() - began < ms) {
      const c = e().alive.riding
      if (!c) break
      const w = where(c)
      if (!w) break
      const kmh = Math.abs(e().alive.telemetry?.kmh ?? 0), v = kmh / 3.6
      top = Math.max(top, kmh)
      const s = alongOf(w.at[0], w.at[2])
      left = (stopAt - s) / 10
      // (Room to stop from this speed at 5 m/s².)
      braking ||= left <= (v * v) / 10 + 8
      if (braking && kmh <= 5) break
      // A point of the street over a second ahead: nearer than that, a fast car weaves.
      const to = pointAt(s + Math.max(250, v * 12))
      const err = wrap(Math.atan2(to[1] - w.at[2], to[0] - w.at[0]) - Math.atan2(w.front[2], w.front[0]))
      turnTo(err > 0.06 ? 1 : err < -0.06 ? -1 : 0)
      if (braking) {
        // (Held at rest, S backs away: the handbrake takes the last of it.)
        hold('KeyW', false); hold('KeyS', kmh > 15); hold('Space', kmh <= 15)
      } else if (kmh > 134) hold('KeyW', false)
      else if (kmh < 126) hold('KeyW', true)
      if (kmh > 4 || braking) stuckSince = null
      else stuckSince ??= performance.now()
      if (stuckSince !== null && performance.now() - stuckSince > 1800) {
        turnTo(0); hold('KeyW', false)
        hold('KeyS', true); await sleep(1300); hold('KeyS', false)
        stuckSince = null; backed++
      }
      await sleep(50)
    }
    turnTo(0)
    release()
    return { topKmh: Math.round(top), backedOut: backed, shopLeftM: left === null ? null : Math.round(left) }
  }

  /** A sprint back down the street from the car, with a jump in the middle of it. */
  slice.sprintJump = async () => {
    for (let i = 0; i < 80 && !e().me.feet; i++) await sleep(100)
    const feet = e().me.feet?.at
    if (!feet) return { why: 'not on foot' }
    await aim(bearing(feet[0], feet[2], feet[0] - ux * 100, feet[2] - uz * 100), -0.1)
    hold('ShiftLeft', true); hold('KeyW', true)
    await sleep(1000)
    hold('Space', true); await sleep(120); hold('Space', false)
    await sleep(1400)
    release()
    await sleep(600)
    return {}
  }

  /** To 3 m out from the door, on foot; set down there, and said so, when the way is barred. */
  slice.approach = async () => {
    const there = () => feetOff(...atDoor(3)) < 0.8
    let how = (await walk(() => atDoor(3), there, 25_000)) ? 'walked' : 'placed'
    release()
    if (how === 'placed') {
      slice.notes.push(`the walk to the shop's door stopped ${Math.round(feetOff(...atDoor(3)))} m short: set down there`)
      mark('setup', 2500, true)
      const [x, z] = atDoor(3).map((v) => v / 10), [ix, iz] = atDoor(-1)
      e().me.walk(false)
      Object.assign(e().pose, { x, z, y: e().ground(x, z) + 2, yaw: bearing(x * 10, z * 10, ix, iz), pitch: 0 })
      e().me.walk(true)
      for (let i = 0; i < 100 && !e().me.feet; i++) await sleep(100)
    }
    for (let i = 0; i < 300 && !(fit() && e().walkIn.isWalkInReady(shop.id)); i++) await sleep(200)
    await settled()
    await sleep(1000)
    return { how, ready: Boolean(fit() && e().walkIn.isWalkInReady(shop.id)) }
  }

  /** In through the door, a look to each side, and back out. W is held from 3 m out until well in: no key changes at
   *  the door, so the eye is judged there. */
  slice.visit = async (ms) => {
    const feet = () => e().me.feet?.at
    const facing = (out) => { const to = atDoor(out), at = feet(); return at ? bearing(at[0], at[2], ...to) : e().pose.yaw }
    await easeTo(facing(-3), -0.08, 900)
    const entered = await walk(() => atDoor(-3), () => Boolean(e().walkIn.inside) && depth() > 1.8, 20_000)
    if (!entered) return { entered, depth: depth() }
    const began = performance.now(), yaw = e().pose.yaw
    await sleep(800)
    await easeTo(yaw + 0.9, -0.12, 1600)
    await easeTo(yaw - 0.9, -0.12, 2400)
    await easeTo(yaw, -0.08, 1600)
    await sleep(Math.max(0, ms - (performance.now() - began)))
    await easeTo(facing(4), -0.08, 2000)
    const exited = await walk(() => atDoor(4), () => !e().walkIn.inside && depth() < -1.8, 20_000)
    await sleep(1500)
    return { entered, exited }
  }

  slice.release = release
  globalThis.__slice = slice
}

// ---------------------------------------------------------------------------------------------------------------

const site = await serveSite()
const giveBack = await turn()
const giveQuiet = await quiet({ within: Number(arg('wait', '600')) * 1000 })
const peers = () => holders().filter((h) => h.pid !== process.pid).map((h) => `pid ${h.pid} (${h.what})`)
const peersSeen = new Set(peers())
let code = 3, browser
try {
  browser = await launchChrome({ ...CHROME, headless: !has('headed'), args: [...CHROME.args, '--disable-blink-features=AutomationControlled'] })
  const context = await browser.newContext({ ...PROFILES[profile], bypassCSP: true })
  if (prefs !== 'auto') {
    await context.addInitScript((tier) => {
      try { localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: tier, autoDetect: false })) } catch { /* no storage: the page detects */ }
    }, prefs)
  }
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => { pageErrors.push(e.message.slice(0, 300)); console.log(`  page error: ${e.message.slice(0, 200)}`) })
  const address = buildPlayGateUrl(site.address, { stand: true, hour: arg('hour', '22'), query: 'motion=1&motion-frames=36000' })
  await page.goto(address.href)
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine?.pipelines?.loaderDismissed !== false && (globalThis.engine.explore || globalThis.engine.alive?.riding || globalThis.engine.me?.feet)), null, { timeout: 300_000 })
  const failure = await page.evaluate(bootFailure)
  if (failure !== null) throw new Error(`the realm failed as it started: ${failure}`)
  if (!(await page.evaluate(() => Boolean(globalThis.__motion)))) throw new Error('the page has no motion probe (?motion=1): it is an older build')
  if (await page.evaluate(() => Boolean(globalThis.engine?.explore))) {
    await page.evaluate(() => void globalThis.engine.explore.go())
    await page.waitForFunction(() => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, null, { timeout: 90_000 })
  }
  await page.waitForFunction(() => Boolean(globalThis.engine.walkIn), null, { timeout: 120_000 })
  const device = await page.evaluate(() => ({ preset: globalThis.engine.graphics?.preset ?? null, window: [innerWidth, innerHeight], build: globalThis.engine.build ?? null, hour: globalThis.engine.hour ?? null }))
  if (prefs !== 'auto' && device.preset !== prefs) throw new Error(`the page runs ${device.preset}, not the ${prefs} it was given`)
  console.log(`in the city (${site.what}): ${JSON.stringify(device)}`)
  // (Said now, before a minute of play is spent: by day nothing here is judged as a night drive.)
  if (!(device.hour >= 20 || device.hour <= 5)) throw new Error(`the page's hour is ${device.hour}, not night: give --hour between 20 and 5`)
  await page.evaluate(inPage, { route: ROUTE, shop: { ...SHOP, id: storefrontId(SHOP) } })
  const call = (name, ...args) => page.evaluate(([n, a]) => globalThis.__slice[n](...a), [name, args])
  const set = await call('setUp')
  if (set.why) throw new Error(set.why)

  // Recorded from here.
  const lateBefore = await page.evaluate(() => globalThis.engine.pipelineRegistry?.().latePipelineCompiles ?? null)
  const startedAt = Date.now()
  // (The rows' clock against the wall's, so that the recorder's anomalies can be placed among them.)
  const clockOffset = await page.evaluate(() => Date.now() - performance.now())
  await page.evaluate(() => globalThis.__motion.reset())
  await call('record', true)
  const did = { shop: SHOP.n }
  const phase = async (name) => { await call('phase', name); console.log(`  ${name}`) }

  await phase('on-foot')
  did.walk = await call('walkToCar')
  for (let tries = 0; tries < 3 && !(await call('riding')); tries++) {
    await call('mountMark', 'mount')
    await page.keyboard.press('KeyF', { delay: 100 })
    if (!(await call('entered'))) await call('walkToCar', 1500)
  }
  did.mount = (await call('riding')) ? 'F' : 'engine'
  if (did.mount === 'engine') await call('mountAnyway')
  await page.waitForTimeout(1500)

  await phase('night-drive')
  did.drive = await call('nightDrive', driveS * 1000)
  await phase('dismount')
  // (Stopped first, as a player would: the brake, then F.)
  await page.evaluate(async () => {
    globalThis.engine.input.hold('Space', true)
    for (let i = 0; i < 60 && Math.abs(globalThis.engine.alive.telemetry?.kmh ?? 0) > 8; i++) await new Promise((r) => setTimeout(r, 100))
    globalThis.engine.input.hold('Space', false)
  })
  await call('mountMark', 'dismount')
  await page.keyboard.press('KeyF', { delay: 100 })
  await page.waitForTimeout(1200)
  did.dismount = (await call('riding')) ? 'engine' : 'F'
  if (did.dismount === 'engine') await page.evaluate(() => globalThis.engine.alive.mount(null))
  await page.waitForTimeout(800)
  await phase('sprint-jump')
  did.sprintJump = await call('sprintJump')
  await phase('approach')
  did.approach = await call('approach')
  await phase('storefront')
  did.visit = await call('visit', insideS * 1000)
  await phase(null)
  await call('record', false)

  const got = await page.evaluate(() => ({ dump: globalThis.__motion.dump(), marks: globalThis.__slice.marks, phases: globalThis.__slice.phases, notes: globalThis.__slice.notes, track: globalThis.__slice.track, lateAfter: globalThis.engine.pipelineRegistry?.().latePipelineCompiles ?? null }))
  const report = await page.evaluate(async () => (await globalThis.engine.recorder?.report('Gameplay Slice 2 playtest', { screenshot: false, submit: false }))?.payload ?? null)
  const anomalies = report?.anomalies?.filter((a) => Date.parse(a.at) >= startedAt).map((a) => ({ ...a, atMs: Date.parse(a.at) - clockOffset }))
  const lateCompiles = lateBefore === null || got.lateAfter === null ? null : got.lateAfter - lateBefore
  const result = analyzeSlice2({ dump: got.dump, marks: got.marks, phases: got.phases, track: got.track, pageErrors, lateCompiles, anomalies, did })
  for (const p of peers()) peersSeen.add(p)
  if (peersSeen.size) result.verdict = 'INCOMPLETE'
  const meta = { page: site.what, profile, prefs, device, seconds: { drive: driveS, inside: insideS }, did, notes: got.notes, ...(peersSeen.size ? { void: `the GPU was shared with ${[...peersSeen].join(', ')}` } : {}) }

  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'motion.json'), JSON.stringify({ ...got.dump, marks: got.marks, phases: got.phases, walkin: got.track }))
  writeFileSync(join(out, 'report.json'), JSON.stringify(report))
  writeFileSync(join(out, 'result.json'), JSON.stringify({ meta, ...result }, null, 2))
  writeFileSync(join(out, 'summary.md'), markdownSlice2(result, meta))
  console.log(markdownSlice2(result, meta))
  console.log(`written to ${out}`)
  code = exitCodeOf(result.verdict)
} catch (error) {
  console.error(`FAILED: nothing was judged\n  ${error.stack ?? error.message}`)
} finally {
  await browser?.close().catch(() => {})
  giveQuiet()
  giveBack()
  site.stop?.()
}
process.exit(code)
