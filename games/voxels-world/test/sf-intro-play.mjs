// The opening played with the keyboard, in the loaded city with its normal traffic: the bridge, the ramp, Fremont, the
// alleys, the drive to Mack's behind the GPS line, the bay, the starter, free roam, reload and summon.
//
//   node games/voxels-world/test/sf-intro-play.mjs --dist <built SF> --out <dir> [--quality min|high|ultra]
//     --mess      ignores the prompts until the police stop the car, then plays on from the retry
//     --bail      presses F at the wheel in the chase: the car is made again at the beat with the driver in it
//     --replay    as a player who has finished it before (their driver, cars and money must survive)
//     --chase     stops at the clean escape
//     --film      records the page to <out>/*.webm (for a viewer; costs frames)
//
// sf-act-zero.mjs is the scripted check: the engine's line-follower steers, the boost is forced and the car is put down
// near Bay 2. This one does none of that (test/lib/key-driver.mjs), so it is the one that says the route can be played.
// It writes <out>/play.json: every look the driver took, every blow, the chase's events with wall-clock times, frames.
// What it cannot say: whether it is fun or looks right. A person or a cold viewer says that.
import { strict as assert } from 'node:assert'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, has, here, launchChrome, turn } from '../../../engine/test/kit.mjs'
import { BAY_ROUTE } from '../../../engine/test/lib/drive.mjs'
import { FACES } from '../../../engine/page/driver.ts'
import { parseQualityTier } from '../../../engine/page/perf-mode.ts'
import { plain } from '../../../engine/player/serve.mjs'
import { OPENING_M, TORO, downtownRoute } from '../places/sf/intro/act-zero.ts'
import { driveByKeys, takeTheWheel } from './lib/key-driver.mjs'
import { longestWait } from './lib/longest-wait.mjs'
import { finishIntro, REPLAY_PURCHASE } from './lib/mack.mjs'

/** Most wall-clock seconds from the moment the run fails to the wheel answering again, and with nothing to decide. */
const RETRY_S = 3, WAIT_S = 10
/** The streets the driver picks after the ramp (metres): Fremont, left on Mission, Ecker's alley, Stevenson, out on Second. */
const STREETS = [
  [53263, 67405], [53186, 67328], [53135, 67277], [53128, 67270], [53124, 67266], [53120, 67264.8], [53116, 67265.4], [53111, 67268.8], [53033.7, 67346.3],
  [52991, 67389], [52983, 67397], [52979.5, 67399.4], [52976, 67400.1], [52972, 67399.3], [52968.2, 67396.5], [52958, 67381], [52937, 67362], [52932, 67357.5],
  [52926, 67356.5], [52921, 67358.5], [52915, 67364], [52870.4, 67409.1], [52844, 67435.9], [52839, 67441.5], [52837.5, 67445.7], [52838.1, 67449.1],
  [52840.6, 67452.1], [52860, 67470.8], [52877.4, 67487.8], [52880, 67492], [52880.4, 67496], [52878, 67500.7], [52870, 67509], [52846.4, 67535.5], [52778.8, 67604.2],
]

const dist = resolve(here, arg('dist', 'dist-sf')), out = resolve(arg('out', join(here, '..', '.check', 'intro-play')))
mkdirSync(out, { recursive: true })
const back = await turn()
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { back(); process.exit(1) })
const site = await plain(dist, '127.0.0.1', 0)
const browser = await launchChrome()
const viewport = { width: Number(arg('width', 1280)), height: Number(arg('height', 720)) }
const context = await browser.newContext({ viewport, ...(has('film') ? { recordVideo: { dir: out, size: viewport } } : {}) })
const page = await context.newPage()
const errors = []
page.on('console', (m) => { if (m.type() === 'error' && /frame error|device lost|unhandled|validation error/i.test(m.text())) { errors.push(m.text().slice(0, 240)); console.error(errors.at(-1)) } })
page.on('pageerror', (e) => { errors.push(e.message); console.error(e.message.slice(0, 220)) })
const wait = (check, timeout = 120_000) => page.waitForFunction(check, null, { timeout })
const shot = async (name) => { if (has('shots')) await page.screenshot({ path: join(out, name + '.png') }) }
const replay = has('replay') ? { name: 'Sol Ray', avatar: FACES[3], starter: 'hoshi_wrt' } : null
const failures = [], passed = []
const check = (ok, what) => { (ok ? passed : failures).push(what); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`) }

let wheel = null
const record = { mode: has('mess') ? 'mess' : replay ? 'replay' : 'first', quality: arg('quality', ''), hits: [] }
const save = async () => {
  // (The reload in North Beach starts a new page with none: what was read before it stands.)
  const now = await page.evaluate(() => globalThis.__seen ?? []).catch(() => [])
  if (now.length) record.events = now
  if (wheel) { record.looks = wheel.log.filter((l) => !l.hit); record.presses = wheel.presses }
  writeFileSync(join(out, 'play.json'), JSON.stringify(record))
}

try {
  if (replay) {
    const at = Date.now()
    await page.addInitScript((records) => { if (!localStorage.getItem('voxelwright.save')) localStorage.setItem('voxelwright.save', JSON.stringify({ v: 1, records })) }, {
      driver: { at, value: replay }, owned: { at, value: { cars: [REPLAY_PURCHASE] } }, money: { at, value: { balance: 145, earned: 95, spent: 25 } },
      'pref:vw.north-beach.v1': { at, value: JSON.stringify({ deliveries: 2, clean: 1, jump: true, rep: 22 }) },
    })
  }
  const url = new URL('/sf/index.html?newGame=1&sound=0&weather=clear', site.url)
  if (has('scale')) url.searchParams.set('scale', arg('scale', ''))
  if (has('quality')) { const q = parseQualityTier(arg('quality', '')); assert.ok(q, 'choose a supported graphics quality'); url.searchParams.set('quality', q) }
  await page.goto(url.href)
  await wait(() => globalThis.engine?.bootGate?.failed || (globalThis.engine?.intro && !document.querySelector('#loading')), 400_000)
  assert.equal(await page.evaluate(() => engine.bootGate?.failed), false, 'the opening must pass the startup checks')
  // The chase's events again with the wall clock on them: its own `t` runs slow in slow motion.
  await page.evaluate(() => {
    const seen = globalThis.__seen = []
    let n = 0
    const tick = () => {
      const i = globalThis.engine?.intro
      if (i?.events) { if (i.events.length < n) n = 0; for (; n < i.events.length; n++) { const e = i.events[n]; seen.push({ kind: e.kind, note: e.note, t: e.t, s: e.s, wall: performance.now() }) } }
      requestAnimationFrame(tick)
    }
    tick()
  })
  const route = downtownRoute(), n = route.line.length / 2
  // The ramp's lanes hold to its end; the streets after it are the driver's own.
  const spans = []
  for (const sp of route.spans) { let i = 0; while (i < n - 1 && route.at[i] < sp.from - 1e-6) i++; spans.push(i, sp.lanes, sp.layer) }
  spans.push(n - 1, 4, 0)
  wheel = await takeTheWheel(page, {
    way: [...route.line, ...STREETS.flatMap(([x, z]) => [x * 10, z * 10])], spans, bay: BAY_ROUTE.slice(1).flatMap(([x, z]) => [x * 10, z * 10]),
    note: (kind, hit) => { record.hits.push(hit); console.log(`  hit: lost ${hit.lost} m/s at ${hit.m} m ${hit.scene} ${JSON.stringify(hit.at)} aim ${hit.before.aim} right ${hit.before.right} by ${JSON.stringify(hit.before.by)} "${hit.text.join(' · ')}"`) },
  })
  if (has('mess')) await wheel.ignore(true)
  wheel.driving.catch((e) => { failures.push(`the driver stopped: ${e.message}`) })
  await wait(() => engine.intro.state === 'failed' || (engine.intro.state === 'chase' && engine.alive.telemetry?.kmh > 0))
  const began = await page.evaluate(() => ({ state: engine.intro.state, m: engine.intro.metres, model: engine.alive.riding?.modelId, cops: engine.intro.police.length }))
  assert.equal(began.state, 'chase')
  assert.ok(began.m < OPENING_M + 100 && began.model === TORO.model && began.cops === 2, JSON.stringify(began))

  const kinds = () => page.evaluate(() => globalThis.__seen.map((e) => e.kind))
  let told = 0
  const road = async (until, most, what) => {
    const end = Date.now() + most * 1000
    let spot = null, since = Date.now()
    while (Date.now() < end) {
      const s = await page.evaluate(() => ({ state: engine.intro?.state, scene: engine.intro?.scene, delivery: engine.garages?.delivery, stars: engine.police?.stars, failed: document.querySelector('#vw-fail-detail')?.textContent }))
      if (s.failed) throw new Error(s.failed)
      const l = wheel.log.at(-1)
      if (Date.now() > told) { told = Date.now() + 4000; console.log('Road', l && JSON.stringify({ m: l.m, v: l.v, want: l.want, at: l.at, right: l.right, aim: l.aim, free: l.free, left: l.left, keys: l.keys?.join(''), text: l.text?.join(' · ') }), (await kinds()).at(-1)) }
      const list = await kinds()
      if (until(s, list)) return s
      // No point in driving on once it is plain the run is lost: the same beat five times, or a minute in one place.
      if (list.filter((k) => k === 'retry').length > 5) throw new Error(`${what}: more than 5 retries`)
      if (l?.at && (!spot || Math.hypot(l.at[0] - spot[0], l.at[1] - spot[1]) > 300)) { spot = l.at; since = Date.now() }
      if (Date.now() - since > 60_000) throw new Error(`${what}: a minute within 30 m of ${spot}`)
      await page.waitForTimeout(250)
    }
    throw new Error(`${what}: not in ${most} s`)
  }

  /** The run's last failure: when it came, what warned of it, and when the car moved under the player's keys again. */
  const recovered = async (failures) => {
    await page.waitForFunction(() => engine.intro.state === 'chase' && engine.alive.riding && engine.alive.telemetry?.kmh > 20, null, { timeout: 10_000 })
    const answers = await page.evaluate(() => performance.now()), seen = await page.evaluate(() => globalThis.__seen)
    const retry = seen.findLastIndex((e) => e.kind === 'retry'), down = seen.slice(0, retry).findLastIndex((e) => failures.includes(e.kind))
    if (down < 0) throw new Error(`no ${failures} before the retry: ${seen.map((e) => e.kind)}`)
    const warned = seen.slice(0, down).filter((e) => ['flank', 'squeeze', 'box', 'barricade', 'gate'].includes(e.kind)), took = (answers - seen[down].wall) / 1000
    record.mess = { failed: seen[down], retry: seen[retry], warned, control: answers }
    check(took <= RETRY_S, `${took.toFixed(1)} s from ${seen[down].kind} to driving again (at most ${RETRY_S} s)`)
    check(Math.abs(seen[retry].s - seen[down].s) < 600, `the retry is at the beat that failed (${seen[down].kind} at ${Math.round(seen[down].s)} m, back at ${Math.round(seen[retry].s)} m, "${seen[retry].note}")`)
    return { warned, down: seen[down] }
  }
  if (has('mess')) {
    await road((s, k) => k.includes('retry'), 150, 'the police stop a driver who answers nothing')
    await wheel.ignore(false)
    const { warned, down } = await recovered(['boxed', 'wreck'])
    check(warned.length >= 2, `the police warned before they stopped the car (${warned.map((e) => e.kind).join(', ')}; first ${((down.wall - (warned[0]?.wall ?? down.wall)) / 1000).toFixed(1)} s before)`)
    await shot('retry')
  }
  if (has('bail')) {
    // F at the wheel in the chase: the driver is out, the car is made again at the beat, and they stay in it.
    await road((s, k) => k.includes('flank'), 90, 'a cruiser alongside')
    await page.keyboard.press('f')
    await road((s, k) => k.includes('retry'), 20, 'the retry after the driver got out')
    await recovered(['wreck'])
    const car = await page.evaluate(() => engine.alive.riding?.id)
    await shot('bail')
    await page.waitForTimeout(3000)
    check(car && car === await page.evaluate(() => engine.alive.riding?.id), 'the driver stays at the wheel after the retry')
  }
  await road((s) => s.state === 'escaped', 420, 'a clean escape')
  await shot('escape')
  const seen = await page.evaluate(() => globalThis.__seen), list = seen.map((e) => e.kind)
  const retries = list.filter((k) => k === 'retry').length
  check(retries <= (has('mess') || has('bail') ? 3 : 2), `${retries} retries on the way to the escape`)
  // (Who answers nothing is never told of the boost: the chase goes on without it.)
  for (const k of ['barricade', 'gate', 'flank', 'pincer', 'cutoff', 'downtown', ...(has('mess') ? [] : ['boost']), 'hide', 'lost', 'clear']) check(list.includes(k), `met: ${k}`)
  const from = list.lastIndexOf('retry') + 1, shoved = wheel.log.filter((l) => l.touch).map((l) => [l.t / 1000, l.t / 1000])
  const waited = longestWait(seen.map((e) => ({ ...e, t: e.wall / 1000 })), shoved)
  record.wait = waited
  if (!from) check(waited.wait <= WAIT_S, `${waited.wait.toFixed(1)} s at most with nothing to decide`)
  check(wheel.log.some((l) => l.near > 0 && l.scene !== 'bridge'), 'the streets had traffic on them')
  if (!has('chase')) {
    const there = await road((s) => s.delivery === 'done' || s.scene === 'reveal', 420, "the drive to Mack's")
    check(there.stars === 0, 'no second pursuit on the way')
  }
  record.events = await page.evaluate(() => globalThis.__seen)
  record.drive = await wheel.letGo()
  const drove = wheel
  wheel = null
  record.looks = drove.log.filter((l) => !l.hit); record.presses = drove.presses
  check(drove.presses > 50, `driven with the keys (${drove.presses} presses)`)
  console.log('Frames while driving', JSON.stringify(record.drive.frames), 'blows', record.hits.length)
  if (!has('chase')) {
    await wait(() => engine.intro.scene === 'reveal', 15_000)
    await finishIntro(page, { wait, shot, model: 'hoshi_wrt', phone: false, interrupt: false, start: 'reveal', replay, drive: driveByKeys })
    check(true, "Mack's, the starter, Valet, North Beach, reload and summon")
  }
  check(errors.length === 0, `no page errors (${errors.length})`)
  await save()
  console.log(failures.length ? `sf-intro-play: ${failures.length} failed, ${passed.length} passed` : `sf-intro-play: ${passed.length} passed`)
  process.exitCode = failures.length ? 1 : 0
} catch (e) {
  await page.screenshot({ path: join(out, 'failed.png') }).catch(() => {})
  record.failed = String(e.message)
  // The street around the car, with what each car is waiting for: a car held up by our own set piece is the game's fault.
  record.around = await page.evaluate(() => { const at = engine.alive.rider?.at; return at && { at, events: engine.intro?.events.map((v) => `${v.kind}@${Math.round(v.s)}${v.note ? ':' + v.note : ''}`), cars: engine.street.snapshot(at[0], at[2], 500) } }).catch(() => null)
  await save()
  console.log('Last look', JSON.stringify(record.looks?.at(-1)))
  throw e
} finally {
  await context.close()
  await browser.close()
  site.stop()
  back()
}
