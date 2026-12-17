// Action Slice 1 (#1924): a minute or two of real play in San Francisco, recorded frame by frame and judged.
// On foot to a car, a steady drive, fast into traffic and a building, out, and rockets into cars and walls.
//
//   node test/playtest-action-slice.mjs [--dist folder] [--built] [--code checkout] [--url page] [--prefs auto|min|med|high|ultra]
//                                       [--profile desktop|desktop-ultrawide] [--seconds cruise,crash,rockets] [--hour 12.5]
//                                       [--out folder] [--wait seconds] [--headed]
//
// It keeps the motion probe's rows (page/pace-probe.ts, `?motion=1`) and the flight recorder's report, as a player's
// bug report would carry it, and writes `summary.md`, `result.json`, `motion.json` and `report.json` to `--out`.
// The checks are playtest-action-slice-lib.mjs's. Exit: 0 pass, 1 fail, 3 not judged (nothing to judge, or the GPU
// was shared).
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { arg, CHROME, has, here, holders, launchChrome, quiet, turn } from './kit.mjs'
import { bootFailure } from './play-census.mjs'
import { PROFILES } from './play-gate.mjs'
import { buildPlayGateUrl } from './play-verdict.mjs'
import { analyze, exitCodeOf, markdown } from './playtest-action-slice-lib.mjs'

/** Geary Boulevard and O'Farrell Street eastward from Divisadero (cells), drive-smooth.mjs's street. */
const ROUTE = { from: [497011, 679075], to: [526506, 674170] }

const notJudged = (why) => { console.error(`FAILED: nothing was judged\n  ${why}`); process.exit(3) }
const prefs = arg('prefs', 'auto'), profile = arg('profile', 'desktop')
if (!PROFILES[profile]) notJudged(`--profile is one of ${Object.keys(PROFILES).join(', ')}`)
if (!['auto', 'min', 'med', 'high', 'ultra'].includes(prefs)) notJudged('--prefs is auto, min, med, high or ultra')
const [cruiseS, crashS, rocketS] = arg('seconds', '15,25,25').split(',').map(Number)
if (![cruiseS, crashS, rocketS].every((s) => s > 0)) notJudged('--seconds is three numbers of seconds: cruise,crash,rockets')
const out = resolve(arg('out', join(tmpdir(), 'voxelwright-playtest')))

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
// analyzer does not call its own cuts and aims faults.

function inPage(route) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const dx = route.to[0] - route.from[0], dz = route.to[1] - route.from[1], length = Math.hypot(dx, dz), ux = dx / length, uz = dz / length
  const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))
  const slice = { marks: [], phases: [], notes: [], car: null }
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
  /** The way the camera turns to face a point (cells) from where it is. */
  const yawTo = (x, z) => Math.atan2(x / 10 - e().pose.x, -(z / 10 - e().pose.z))
  /** Turns the camera as a hand would: eased, never in one frame. */
  const aim = async (yaw, pitch, ms = 700) => {
    const from = e().pose.yaw, was = e().pose.pitch, turnBy = wrap(yaw - from), began = performance.now()
    mark('aim', ms + 200)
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
  const where = (thing) => e().alive.where(thing)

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

  /** Walks, with one hop, until the car is in reach. */
  slice.walkToCar = async (limit = 6000) => {
    const car = () => where(slice.car)?.at
    const far = () => { const c = car(), f = e().me.feet?.at; return c && f ? Math.hypot(c[0] - f[0], c[2] - f[2]) : Infinity }
    if (car()) await aim(yawTo(car()[0], car()[2]), -0.12)
    hold('KeyW', true)
    let hopped = false, at = performance.now()
    for (const until = at + limit; performance.now() < until && far() > 30;) {
      if (!hopped && far() < 45) { hopped = true; hold('Space', true); setTimeout(() => hold('Space', false), 120) }
      // (Turned every frame, by its time: steps of a timer of its own swung the eye behind the player by up to 10 cm.)
      const now = await new Promise((r) => requestAnimationFrame(r)), c = car()
      if (c) e().pose.yaw += wrap(yawTo(c[0], c[2]) - e().pose.yaw) * (1 - Math.exp(-Math.min(0.1, Math.max(0, now - at) / 1000) * 1.5))
      at = now
    }
    release()
    return { metres: Math.round(far()) / 10 }
  }

  slice.mountMark = (name) => mark(name, 2500, true)
  slice.riding = () => Boolean(e().alive.riding)
  /** Whether the player is on the way into a car, or already in it (the camera is the game's until they are). */
  slice.entered = async () => {
    for (let i = 0; i < 80 && !e().alive.riding && (i < 10 || e().me.carEntryPose); i++) await sleep(100)
    return Boolean(e().alive.riding)
  }
  slice.mountAnyway = () => { mark('mount', 2500, true); e().alive.mount(slice.car); slice.notes.push('F did not get in: mounted by the engine') }

  /** Drives toward `target()` (cells, or null to coast) holding about `kmh`, backing out when stuck. */
  async function drive(ms, { kmh, boost = false, target }) {
    let steer = 0, stuckSince = null, top = 0, backed = 0
    const turnTo = (way) => {
      if (way === steer) return
      if (steer) hold(steer > 0 ? 'KeyD' : 'KeyA', false)
      if (way) hold(way > 0 ? 'KeyD' : 'KeyA', true)
      steer = way
    }
    const began = performance.now()
    while (performance.now() - began < ms) {
      const c = e().alive.riding
      if (!c) break
      const w = where(c)
      if (!w) break
      const speed = Math.abs(e().alive.telemetry?.kmh ?? 0)
      top = Math.max(top, speed)
      const to = target(w.at, performance.now() - began)
      const err = to ? wrap(Math.atan2(to[1] - w.at[2], to[0] - w.at[0]) - Math.atan2(w.front[2], w.front[0])) : 0
      turnTo(err > 0.06 ? 1 : err < -0.06 ? -1 : 0)
      // (A throttle that lets go above the speed asked for and takes hold again a little under it.)
      if (speed > kmh + 4) hold('KeyW', false)
      else if (speed < kmh - 4) hold('KeyW', true)
      hold('ShiftLeft', boost)
      if (speed > 4) stuckSince = null
      else stuckSince ??= performance.now()
      if (stuckSince !== null && performance.now() - stuckSince > 1800) {
        turnTo(0); hold('KeyW', false); hold('ShiftLeft', false)
        hold('KeyS', true); await sleep(1300); hold('KeyS', false)
        stuckSince = null; backed++
      }
      await sleep(50)
    }
    turnTo(0)
    hold('ShiftLeft', false)
    return { topKmh: Math.round(top), backedOut: backed }
  }

  /** A point on the route's line, `ahead` cells past `at`. */
  const along = (at, ahead) => {
    const s = (at[0] - route.from[0]) * ux + (at[2] - route.from[1]) * uz + ahead
    return [route.from[0] + ux * s, route.from[1] + uz * s]
  }
  /** The street's cars round a point, but for the player's own. */
  const otherCars = (at, radius) => {
    const own = slice.car && where(slice.car)?.at
    return e().street.cars(at[0], at[2], radius).filter((c) => !own || Math.hypot(c.x - own[0], c.z - own[2]) > 25)
  }

  slice.cruise = async (ms) => {
    hold('KeyW', true)
    const done = await drive(ms, { kmh: 55, target: (at) => along(at, 250) })
    return done
  }

  /** Fast, at whatever car is ahead; then off the street into what stands beside it. */
  slice.crash = async (ms) => {
    hold('KeyW', true)
    let wall = null
    const done = await drive(ms, {
      kmh: 140, boost: true,
      target: (at, t) => {
        if (t > ms * 0.6) {
          wall ??= [at[0] + ux * 120 - uz * 220, at[2] + uz * 120 + ux * 220]
          return wall
        }
        let best = null
        for (const c of otherCars(at, 500)) {
          const ahead = (c.x - at[0]) * ux + (c.z - at[2]) * uz
          if (ahead > 40 && (!best || ahead < best.ahead)) best = { ahead, at: [c.x, c.z] }
        }
        return best ? best.at : along(at, 250)
      },
    })
    release()
    return done
  }

  /** Out of the car (the runner presses F), then explosives at the nearest cars and at walls in sight: two shots of
   *  the Rocket, two of the Big charge (the widest blast there is), each tool found by its name. */
  slice.rockets = async (ms) => {
    const eng = e(), began = performance.now()
    release()
    await sleep(800)
    const names = eng.getTools()
    const take = async (name) => {
      const i = names.indexOf(name)
      if (i < 0) throw new Error(`no tool named ${name}: ${names.join(', ')}`)
      eng.pickTool(i)
      mark('rocket-out', 600, true)
      await sleep(600)
    }
    await take('Rocket')
    const walls = new Set([1, 2, 3, 4, 8, 9, 10, 11, 12, 14])
    const targets = []
    const at = eng.me.feet?.at ?? [eng.pose.x * 10, eng.pose.y * 10, eng.pose.z * 10]
    for (const c of otherCars(at, 500).sort((a, b) => Math.hypot(a.x - at[0], a.z - at[2]) - Math.hypot(b.x - at[0], b.z - at[2]))) {
      if (targets.length < 2 && Math.hypot(c.x - at[0], c.z - at[2]) > 150) targets.push({ kind: 'car', yaw: yawTo(c.x, c.z), pitch: -0.08 })
    }
    for (let k = 0; k < 16 && targets.length < 4; k++) {
      await aim(eng.pose.yaw + Math.PI / 8, 0.12, 250)
      const hit = await eng.pick(0, 0).catch(() => null)
      // (15 m off at the least: a rocket into a wall at 6 m killed the player, who woke up at the hospital.)
      if (hit && hit.t > 150 && hit.t < 600 && walls.has(hit.material)) targets.push({ kind: 'wall', yaw: eng.pose.yaw, pitch: 0.12 })
    }
    if (!targets.some((t) => t.kind === 'car')) {
      // (No traffic in reach: a car is set down ahead to aim at.)
      mark('setup', 1500, true)
      const spare = await setDown(at[0] + ux * 160, at[2] + uz * 160)
      await sleep(1000)
      const w = spare && where(spare)
      if (w) targets.unshift({ kind: 'car', yaw: yawTo(w.at[0], w.at[2]), pitch: -0.08 })
    }
    // (Two shots of each: a car set down ahead of four walls would make a fifth, and a third Big charge.)
    targets.splice(4)
    while (targets.length < 4) targets.push({ kind: 'street', yaw: eng.pose.yaw + targets.length, pitch: -0.05 })
    const fired = [], tools = [], landed = []
    // Each tool is confirmed by its own record, so one's late blast cannot count for the other: the rocket's blast
    // count, read once none is in the air, and for the Big charge a new strike of its own radius (32).
    const rocket = () => eng.combat?.state().rocket ?? null
    const charges = () => eng.recorder?.edits.filter((edit) => edit.op === 'strike' && edit.radius === 32) ?? null
    for (const target of targets) {
      const tool = fired.length < 2 ? 'Rocket' : 'Big charge'
      if (tool !== (tools.at(-1) ?? 'Rocket')) await take(tool)
      await aim(target.yaw, target.pitch)
      mark('rocket', 1500)
      const before = tool === 'Rocket' ? rocket()?.blasts ?? null : charges()
      eng.input.use()
      fired.push(target.kind)
      tools.push(tool)
      await sleep(1700)
      if (tool === 'Rocket') {
        for (let k = 0; k < 40 && rocket()?.inFlight > 0; k++) await sleep(200)
        const now = rocket()
        landed.push(before === null || !now ? null : now.blasts > before)
      } else landed.push(before === null ? null : charges().some((edit) => !before.includes(edit)))
    }
    await sleep(Math.max(0, ms - (performance.now() - began)))
    return { fired, tools, landed }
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
  const address = buildPlayGateUrl(site.address, { stand: true, hour: arg('hour', '12.5'), query: 'motion=1' })
  await page.goto(address.href)
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine?.pipelines?.loaderDismissed !== false && (globalThis.engine.explore || globalThis.engine.alive?.riding || globalThis.engine.me?.feet)), null, { timeout: 300_000 })
  const failure = await page.evaluate(bootFailure)
  if (failure !== null) throw new Error(`the realm failed as it started: ${failure}`)
  if (!(await page.evaluate(() => Boolean(globalThis.__motion)))) throw new Error('the page has no motion probe (?motion=1): it is an older build')
  if (await page.evaluate(() => Boolean(globalThis.engine?.explore))) {
    await page.evaluate(() => void globalThis.engine.explore.go())
    await page.waitForFunction(() => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, null, { timeout: 90_000 })
  }
  const device = await page.evaluate(() => ({ preset: globalThis.engine.graphics?.preset ?? null, window: [innerWidth, innerHeight], build: globalThis.engine.build ?? null }))
  if (prefs !== 'auto' && device.preset !== prefs) throw new Error(`the page runs ${device.preset}, not the ${prefs} it was given`)
  console.log(`in the city (${site.what}): ${JSON.stringify(device)}`)
  await page.evaluate(inPage, ROUTE)
  const call = (name, ...args) => page.evaluate(([n, a]) => globalThis.__slice[n](...a), [name, args])
  const set = await call('setUp')
  if (set.why) throw new Error(set.why)

  // Recorded from here.
  const lateBefore = await page.evaluate(() => globalThis.engine.pipelineRegistry?.().latePipelineCompiles ?? null)
  const startedAt = Date.now()
  const blasts = () => page.evaluate(() => globalThis.engine.recorder?.summary?.().blasts ?? null)
  const blastsBefore = await blasts()
  await page.evaluate(() => globalThis.__motion.reset())
  const did = {}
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

  await phase('cruise')
  did.cruise = await call('cruise', cruiseS * 1000)
  await phase('crash')
  did.crash = await call('crash', crashS * 1000)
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
  await phase('rockets')
  did.rockets = await call('rockets', rocketS * 1000)
  await phase(null)
  const blastsAfter = await blasts()
  did.blasts = blastsBefore === null || blastsAfter === null ? null : blastsAfter - blastsBefore

  const got = await page.evaluate(() => ({ dump: globalThis.__motion.dump(), marks: globalThis.__slice.marks, phases: globalThis.__slice.phases, notes: globalThis.__slice.notes, lateAfter: globalThis.engine.pipelineRegistry?.().latePipelineCompiles ?? null }))
  const report = await page.evaluate(async () => (await globalThis.engine.recorder?.report('Action Slice 1 playtest', { screenshot: false, submit: false }))?.payload ?? null)
  const anomalies = report?.anomalies?.filter((a) => Date.parse(a.at) >= startedAt)
  const lateCompiles = lateBefore === null || got.lateAfter === null ? null : got.lateAfter - lateBefore
  const result = analyze({ dump: got.dump, marks: got.marks, phases: got.phases, pageErrors, lateCompiles, anomalies, did })
  for (const p of peers()) peersSeen.add(p)
  if (peersSeen.size) result.verdict = 'INCOMPLETE'
  const meta = { page: site.what, profile, prefs, device, seconds: { cruise: cruiseS, crash: crashS, rockets: rocketS }, did, notes: got.notes, ...(peersSeen.size ? { void: `the GPU was shared with ${[...peersSeen].join(', ')}` } : {}) }

  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'motion.json'), JSON.stringify({ ...got.dump, marks: got.marks, phases: got.phases }))
  writeFileSync(join(out, 'report.json'), JSON.stringify(report))
  writeFileSync(join(out, 'result.json'), JSON.stringify({ meta, ...result }, null, 2))
  writeFileSync(join(out, 'summary.md'), markdown(result, meta))
  console.log(markdown(result, meta))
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
