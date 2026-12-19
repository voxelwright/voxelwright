// The opening played with the keyboard, in the loaded city with its normal traffic: the bridge, the ramp, Fremont, the
// alleys, the drive to Mack's behind the GPS line, the bay, the starter, free roam, reload and summon.
//
//   node games/voxels-world/test/sf-intro-play.mjs --dist <built SF> --out <dir> [--quality min|high|ultra]
//     --mess      ignores the prompts until the police stop the car, then plays on from the retry
//     --bail      presses F at the wheel in the chase: the car is made again at the beat with the driver in it
//     --replay    as a player who has finished it before: from their city, by Settings' "Play the intro" (their driver, first
//                 starter, cars and money must survive)
//     --drive     a focused repro: the drive to Mack's and all after it, from the alley the chase was lost in. The run is
//                 put at the ramp's end and the car in the alley, so it says nothing of the chase
//     --bay       a focused repro: Mack's and all after it, as a player who left at the reveal and came back. No chase and no
//                 drive to the garage, so it finds faults after them and is never the proof that the route can be played
//     --slow-landing <ms>   draws the arrival in North Beach no faster than a frame in that many ms (400: the cover stayed
//                 up for good on 2026-12-19, on a busy machine). With --bay
//     --jam       a diagnosis, not a way through: puts the car where it lodged at the alley's corner as hiding begins, and
//                 asks that the driver gets out of it with the run as it was
//     --pileup    a focused repro, not a way through: from the ramp, struck cars shut the one lane off it in front of the
//                 car and behind. One try stands there, one swaps gas and reverse, and the third drives as it can. Each is
//                 caught with a warning or gets out, no retry finds a struck car on the road, and the run goes on past Fremont.
//                 A try that got out, or that nothing blocked, has shown no retry: it fails as unexercised, and --tries rock
//                 runs that one by itself (of still,rock,drive)
//     --chase     stops at the clean escape        --query 'a=1&b=2'  more of the page's own options
//     --shots     a still at each stage      --film  the whole run as a film, <out>/film.mp4 (for a viewer; costs frames)
//
// sf-act-zero.mjs is the scripted check: the engine's line-follower steers, the boost is forced and the car is put down
// near Bay 2. This one does none of that (test/lib/key-driver.mjs), so it is the one that says the route can be played.
// It writes <out>/play.json: every look the driver took, every blow, the chase's events with wall-clock times, frames.
// What it cannot say: whether it is fun or looks right. A person or a cold viewer says that.
import { strict as assert } from 'node:assert'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { IGPU, arg, has, here, launchChrome, realmShot, turn } from '../../../engine/test/kit.mjs'
import { BAY_ROUTE } from '../../../engine/test/lib/drive.mjs'
import { mirrorPage } from '../../../engine/test/lib/mirror.mjs'
import { FACES } from '../../../engine/page/driver.ts'
import { parseQualityTier } from '../../../engine/page/perf-mode.ts'
import { plain } from '../../../engine/player/serve.mjs'
import { OPENING_M, TORO, downtownRoute } from '../places/sf/intro/act-zero.ts'
import { beatFor } from '../places/sf/intro/pressure.ts'
import { filmPage } from './lib/film.mjs'
import { driveByKeys, takeTheWheel } from './lib/key-driver.mjs'
import { seatedAfter } from './lib/seated-after.mjs'
import { downtime } from './lib/downtime.mjs'
import { timeBox } from './lib/time-box.mjs'
import { longestWait } from './lib/longest-wait.mjs'
import { finishIntro, REPLAY_PURCHASE } from './lib/mack.mjs'
import { longestUnmade } from './lib/road-ahead.mjs'

/** Most wall-clock seconds from the moment the run fails to the wheel answering again, and with nothing to decide. */
const RETRY_S = 3, WAIT_S = 10
/** Most seconds at speed with the road a second ahead not made. */
const UNMADE_S = 1
/** How far from its beat a retry may start (metres); hiding starts again once there is this much way behind it for the cruisers. */
const BEAT_M = 15, HIDE_M = 45
/** The least time between the first warning on screen and the police stopping the car (seconds). */
const WARN_S = 2
/** The pile-up: where the run is put (the ramp's beat), where the car is when the lane is shut, and where that is (metres). */
const PILE = { from: 3850, lay: 3905, at: 4000 }
/** Where the first full run on 2b2f2f0cc was when the police gave up, in the alley off Second (cells, and the way it faced). */
const AWAY = { x: 529009, z: 673745, facing: 127 * Math.PI / 180 }
/** The alley's corner, where a Toro lodged in the solver's bench (cells, and the way it faced). */
const JAM = { x: 529283, z: 673571, facing: -165 * Math.PI / 180 }
/** The streets the driver picks after the ramp (metres): Fremont, left on Mission, Ecker's alley, Stevenson, out on Second. */
const STREETS = [
  [53263, 67405], [53186, 67328], [53135, 67277], [53128, 67270], [53124, 67266], [53120, 67264.8], [53116, 67265.4], [53111, 67268.8], [53033.7, 67346.3],
  [52991, 67389], [52983, 67397], [52979.5, 67399.4], [52976, 67400.1], [52972, 67399.3], [52968.2, 67396.5], [52958, 67381], [52942, 67364.5], [52936.5, 67358],
  [52930.5, 67354.6], [52924, 67353.8], [52918.5, 67356], [52913, 67361], [52870.4, 67409.1], [52844, 67435.9], [52839, 67441.5], [52837.5, 67445.7], [52838.1, 67449.1],
  [52840.6, 67452.1], [52860, 67470.8], [52877.4, 67487.8], [52880, 67492], [52880.4, 67496], [52878, 67500.7], [52870, 67509], [52846.4, 67535.5], [52778.8, 67604.2],
]

const dist = resolve(here, arg('dist', 'dist-sf')), out = resolve(arg('out', join(here, '..', '.check', 'intro-play')))
mkdirSync(out, { recursive: true })
const back = await turn()
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { back(); process.exit(1) })
const site = await plain(dist, '127.0.0.1', 0)
const browser = await launchChrome()
const viewport = { width: Number(arg('width', 1280)), height: Number(arg('height', 720)) }
const context = await browser.newContext({ viewport })
if (has('film') || (has('shots') && !IGPU)) await mirrorPage(context)
const page = await context.newPage()
const film = has('film') ? await filmPage(context, page, join(out, 'film.mp4'), viewport) : null
const errors = []
page.on('console', (m) => { if (m.type() === 'error' && /frame error|device lost|unhandled|validation error/i.test(m.text())) { errors.push(m.text().slice(0, 240)); console.error(errors.at(-1)) } })
// A page whose process is gone (the machine out of memory) answers nothing, and everything waiting on it waits for good.
page.on('crash', () => { errors.push('the page crashed'); console.error('Error: the page crashed'); writeFileSync(join(out, 'play.json'), JSON.stringify({ ...record, failed: 'the page crashed' })); back(); setTimeout(() => process.exit(1), 500) })
page.on('pageerror', (e) => { errors.push(e.message); console.error(e.message.slice(0, 220)) })
const wait = (check, timeout = 120_000, arg = null) => page.waitForFunction(check, arg, { timeout })
const shot = async (name) => { if (has('shots')) await realmShot(page, join(out, name + '.png')) }
/** What the drive from the alley to Mack's should take at most (s), lights and traffic and all. */
const DRIVE_S = 420
/** Started in the bay at the reveal: none of the chase, nor the drive there, is played. */
const bay = has('bay')
const replay = has('replay') ? { name: 'Sol Ray', avatar: FACES[3], starter: 'hoshi_wrt' } : null
const failures = [], passed = []
const check = (ok, what) => { (ok ? passed : failures).push(what); console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`) }

let wheel = null
const record = { mode: ['mess', 'bail', 'replay', 'jam', 'pileup', 'drive', 'bay'].filter(has).join('+') || 'first', quality: arg('quality', ''), hits: [], unstuck: [] }
const save = async () => {
  // (The reload in North Beach starts a new page with none: what was read before it stands.)
  const now = await page.evaluate(() => globalThis.__seen ?? []).catch(() => [])
  if (now.length) record.events = now
  if (wheel) { record.looks = wheel.log.filter((l) => !l.hit); record.presses = wheel.presses; record.jams = await wheel.jams().catch(() => []) }
  const d = record.downtime = downtime((record.looks ?? []).filter((l) => l.scene === 'garage' && l.at)), s = (n) => `${n.toFixed(0)} s`
  if (d.total) console.log(`The drive to Mack's: ${s(d.total)} on the clock${d.total > DRIVE_S ? ` (PACING MISS: over ${DRIVE_S} s)` : ''}, ${s(d.total - d.red)} of it not at a red light; standing ${s(d.red)} at red lights it obeyed, or in the queue for one, ${s(d.transit)} behind a bus at its stop, ${s(d.traffic)} in traffic and ${s(d.own)} by its own choice; ${s(d.slow)} under 8 m/s; longest stop ${s(d.longest.s)} (${d.longest.why}) at ${d.longest.at}`)
  writeFileSync(join(out, 'play.json'), JSON.stringify(record))
}

try {
  assert.ok(!bay || !['mess', 'bail', 'replay', 'jam', 'pileup', 'drive', 'chase'].some(has), '--bay goes by itself: it plays nothing before the reveal')
  if (bay) await page.addInitScript((at) => { if (!localStorage.getItem('voxelwright.save')) localStorage.setItem('voxelwright.save', JSON.stringify({ v: 1, records: { intro: { at, value: { state: 'unseen', bay: { stage: 'reveal' } } } } })) }, Date.now())
  if (replay) {
    const at = Date.now()
    await page.addInitScript((records) => { if (!localStorage.getItem('voxelwright.save')) localStorage.setItem('voxelwright.save', JSON.stringify({ v: 1, records })) }, {
      driver: { at, value: replay }, owned: { at, value: { cars: [REPLAY_PURCHASE] } }, money: { at, value: { balance: 145, earned: 95, spent: 25 } },
      'pref:vw.north-beach.v1': { at, value: JSON.stringify({ deliveries: 2, clean: 1, jump: true, rep: 22 }) },
      intro: { at, value: { state: 'completed', run: 1 } },
    })
  }
  const url = new URL(`/sf/index.html?${replay ? '' : 'newGame=1&'}sound=0&weather=clear`, site.url)
  // Anything else the page can be asked for: --query 'stream=1&introTrial=core'.
  for (const [k, v] of new URLSearchParams(arg('query', ''))) url.searchParams.set(k, v)
  if (has('scale')) url.searchParams.set('scale', arg('scale', ''))
  if (has('quality')) { const q = parseQualityTier(arg('quality', '')); assert.ok(q, 'choose a supported graphics quality'); url.searchParams.set('quality', q) }
  await page.goto(url.href)
  if (replay) {
    // From their own city, by the button a player has.
    await wait(() => globalThis.engine?.homecoming?.landed && engine.remembering && !engine.remembering.held.includes('arrival') && !document.querySelector('#loading'), 400_000)
    assert.equal(await page.evaluate(() => !!engine.intro), false, 'a finished intro does not play by itself')
    await shot('home')
    const was = await page.evaluate(() => performance.timeOrigin)
    await page.keyboard.press('Escape')
    await page.locator('#esc-tab-system').click()
    await page.getByRole('button', { name: 'Play the intro' }).click()
    await page.waitForFunction((was) => performance.timeOrigin !== was, was, { timeout: 60_000 })
    check(true, 'started by Settings, "Play the intro"')
  }
  await wait(() => globalThis.engine?.bootGate?.failed || (globalThis.engine?.intro && !document.querySelector('#loading')), 400_000)
  assert.equal(await page.evaluate(() => engine.bootGate?.failed), false, 'the opening must pass the startup checks')
  if (!bay) {
    // The chase's events again with the wall clock on them: its own `t` runs slow in slow motion.
    await page.evaluate(() => {
      const seen = globalThis.__seen = []
      let n = 0
      const tick = () => {
        const i = globalThis.engine?.intro
        if (i?.events) { if (i.events.length < n) n = 0; for (; n < i.events.length; n++) { const e = i.events[n]; seen.push({ kind: e.kind, note: e.note, t: e.t, s: e.s, wall: performance.now(), scene: i.scene, at: engine.alive.riding && engine.alive.where(engine.alive.riding)?.at.map(Math.round) }) } }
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
      note: (kind, hit) => { if (kind === 'unstuck') { record.unstuck.push(hit); console.log(`  Unstuck pressed at ${hit.m} m ${hit.scene} ${JSON.stringify(hit.at)}`); return } record.hits.push(hit); console.log(`  hit: lost ${hit.lost} m/s at ${hit.m} m ${hit.scene} ${JSON.stringify(hit.at)} aim ${hit.before.aim} right ${hit.before.right} by ${JSON.stringify(hit.before.by)} "${hit.text.join(' · ')}"`) },
    })
    if (has('mess')) await wheel.ignore(true)
    wheel.driving.catch((e) => { failures.push(`the driver stopped: ${e.message}`) })
    await wait(() => engine.intro.state === 'failed' || (engine.intro.state === 'chase' && engine.alive.telemetry?.kmh > 0))
    const began = await page.evaluate(() => ({ state: engine.intro.state, m: engine.intro.metres, model: engine.alive.riding?.modelId, cops: engine.intro.police.length }))
    assert.equal(began.state, 'chase')
    assert.ok(began.m < OPENING_M + 100 && began.model === TORO.model && began.cops === 2, JSON.stringify(began))

    const kinds = () => page.evaluate(() => globalThis.__seen.map((e) => e.kind))
    // Two distances: along the route the driver follows, into the bay, and as the crow flies to it.
    const togo = (l) => (l?.at && l.left !== undefined ? `${Math.round(l.left)} m of route left, ${Math.round(Math.hypot(l.at[0] / 10 - BAY_ROUTE.at(-1)[0], l.at[1] / 10 - BAY_ROUTE.at(-1)[1]))} m in a straight line, light ${l.light ?? 'none'}, behind ${l.by?.model ?? 'nobody'}` : 'no look')
    let told = 0
    // `past`: a late stretch has failed the run, which goes on for that long to show what lies beyond (lib/time-box.mjs).
    const road = async (until, most, what, past = 0) => {
      const box = timeBox({ most, past }, Date.now())
      for (;;) {
        const s = await page.evaluate(() => ({ state: engine.intro?.state, scene: engine.intro?.scene, delivery: engine.garages?.delivery, stars: engine.police?.stars, failed: document.querySelector('#vw-fail-detail')?.textContent }))
        if (s.failed) throw new Error(s.failed)
        const l = wheel.log.at(-1)
        if (Date.now() > told) { told = Date.now() + 4000; console.log('Road', l && JSON.stringify({ m: l.m, v: l.v, want: l.want, at: l.at, right: l.right, aim: l.aim, free: l.free, left: l.left, keys: l.keys?.join(''), text: l.text?.join(' · ') }), (await kinds()).at(-1)) }
        const list = await kinds()
        if (until(s, list)) return s
        // No point in driving on once it is plain the run is lost: the same beat five times, or a minute in one place.
        if (list.filter((k) => k === 'retry').length > 5) throw new Error(`${what}: more than 5 retries`)
        const how = box.look(Date.now(), l?.at)
        if (how === 'stuck') throw new Error(`${what}: a minute within 30 m of ${box.spot} (${togo(l)})`)
        if (how === 'over') throw new Error(`${what}: not in ${box.late ? most + past : most} s (${togo(l)})`)
        if (how === 'late') check(false, `PACING MISS, ${what}: not in ${most} s (${togo(l)}). It goes on for ${past} s at most, to see what comes after`)
        await page.waitForTimeout(250)
      }
    }

    /** The run's last failure: when it came, where it put the car back, and when the car answered the player's keys again. */
    const recovered = async (failures, logged) => {
      // Rolling is not driving: the car is put back with its speed. The pedals or the wheel have to move with the keys.
      await page.waitForFunction(() => { const w = engine.alive.wheelDrive; return engine.intro.state === 'chase' && engine.alive.riding && w && (w.throttle > 0.2 || w.brake > 0.2 || Math.abs(w.steer) > 0.2) }, null, { timeout: 10_000 })
      const answers = await logged?.() ?? await page.evaluate(() => performance.now()), seen = await page.evaluate(() => globalThis.__seen)
      const retry = seen.findLastIndex((e) => e.kind === 'retry'), down = seen.slice(0, retry).findLastIndex((e) => failures.includes(e.kind))
      if (down < 0) throw new Error(`no ${failures} before the retry: ${seen.map((e) => e.kind)}`)
      const fell = seen[down], back = seen[retry], took = (answers - fell.wall) / 1000, beat = beatFor(fell.scene, fell.s, downtownRoute().length / 10)
      record.mess = { failed: fell, retry: back, beat, control: answers }
      check(took <= RETRY_S, `${took.toFixed(1)} s from ${fell.kind} to driving again (at most ${RETRY_S} s)`)
      const hid = seen.slice(0, down).findLast((e) => e.kind === 'hide'), off = beat.at >= 0 ? Math.abs(back.s - beat.at) : Math.hypot(back.at[0] - hid.at[0], back.at[2] - hid.at[2]) / 10
      check(back.note === beat.id && off <= (beat.at >= 0 ? BEAT_M : HIDE_M), `the retry is at the beat that failed (${fell.kind} at ${Math.round(fell.s)} m in ${fell.scene}: "${back.note}", ${off.toFixed(0)} m from where "${beat.id}" starts)`)
      return { down: fell, back }
    }
    if (has('mess')) {
      await road((s, k) => k.includes('retry'), 150, 'the police stop a driver who answers nothing')
      await wheel.ignore(false)
      const { down } = await recovered(['boxed', 'wreck'])
      // What was on the screen, not what the chase meant to say.
      const warned = (await wheel.prompts()).filter((p) => p.t < down.wall && p.t > down.wall - 30_000 && /Cruiser on your|cruiser on your|Shake them off|Boxing you in|Cops closing in/.test(p.text.join(' ')))
      record.mess.warned = warned
      check(warned.length > 0 && down.wall - warned[0].t >= WARN_S * 1000, `the screen warned before the police stopped the car (${warned.map((p) => `${((down.wall - p.t) / 1000).toFixed(1)} s before: ${p.text[0]}`).join(', ')})`)
      await shot('retry')
    }
    if (has('bail')) {
      // F at the wheel in the chase: the driver is out, the car is made again at the beat, and they stay in it.
      await road((s, k) => k.includes('flank'), 90, 'a cruiser alongside')
      const left = await page.evaluate(() => {
        // Every frame from the key on: whether they are in a car, whether they are tumbling, and where the view is.
        const log = globalThis.__out = [], tick = () => {
          const e = globalThis.engine, car = e.alive.riding, at = car && e.alive.where(car)?.at
          const w = e.alive.wheelDrive, answers = e.intro.state === 'chase' && Boolean(car && w && (w.throttle > 0.2 || w.brake > 0.2 || Math.abs(w.steer) > 0.2))
          log.push({ t: performance.now(), answers, car: car?.id, tumbling: Boolean(e.me.tumble), on: e.me.on, away: at && Math.hypot(e.pose.x - at[0] / 10, e.pose.y - at[1] / 10, e.pose.z - at[2] / 10) })
          if (globalThis.__out) requestAnimationFrame(tick)
        }
        tick()
        return { id: engine.alive.riding?.id, v: engine.alive.riding?.state?.speed / 10, wall: performance.now() }
      })
      await page.keyboard.press('f')
      const out = await wait(() => !engine.alive.riding && engine.me.tumble, 6000).then(() => true, () => false)
      check(out, `F throws the driver out of the car at ${left.v.toFixed(0)} m/s, and they tumble`)
      if (out) await shot('tumble')
      // A retry of this failure: one from earlier in the run does not count.
      const again = (wall) => globalThis.__seen.some((e) => e.kind === 'retry' && e.wall > wall)
      await wait(again, 20_000, left.wall)
      // (From the frames: this check was itself busy waiting for the tumble and taking its still.)
      const { down, back } = await recovered(['wreck'], () => page.evaluate((wall) => { const retry = globalThis.__seen.findLast((e) => e.kind === 'retry').wall; return globalThis.__out.find((f) => f.t > Math.max(wall, retry) && f.answers)?.t }, left.wall))
      check(down.wall > left.wall && back.wall > down.wall, 'the wreck and the retry are the ones F brought about')
      // The still waits for the window to end: taking one holds the page up.
      await wait((until) => performance.now() > until, 10_000, back.wall + 3200)
      await shot('bail')
      const frames = await page.evaluate(() => { const log = globalThis.__out; globalThis.__out = null; return log }), tumble = frames.filter((f) => f.tumbling)
      const { wrong, ...after } = seatedAfter(frames, { from: back.wall, left: left.id })
      record.bail = { left, tumbled: tumble.length && (tumble.at(-1).t - tumble[0].t) / 1000, after, frames: frames.filter((_, i) => i % 6 === 0) }
      check(!wrong.length, wrong.join('; ') || `for 3 s after the retry the driver is at the wheel of a new car (${left.id}, then ${after.car}) with nothing of the tumble left, and the view is at most ${after.away.toFixed(1)} m from it in ${after.frames} frames`)
    }
    if (has('drive')) {
      await page.evaluate(() => engine.intro.jump(3985, 'chase'))
      await road((s) => s.scene === 'hide', 90, 'hiding')
      await wheel.act('still')
      await page.evaluate((to) => {
        const e = engine, car = e.alive.riding
        e.alive.place(car, [to.x, e.ground(to.x / 10, to.z / 10) * 10 + 9, to.z], [0, Math.sin(-to.facing / 2), 0, Math.cos(to.facing / 2)])
        e.alive.kick(car, [0, 0, 0])
      }, AWAY)
      await road((s) => s.state === 'escaped', 90, 'the police giving up')
      await wheel.act(null)
    }
    if (has('pileup')) {
      const laid = [], on = { s: 0, right: 0, d: 0, i: 1 }
      /** The struck cars on the ramp and its foot, whoever struck them: metres along the route. */
      const struck = async () => (await page.evaluate(() => engine.alive.things.filter((o) => { const c = o.alive && o !== engine.alive.riding && engine.street.carOfThing(o.id); return c && !c.emergency }).map((o) => engine.alive.where(o)?.at).filter(Boolean)))
        .map(([x, y, z]) => { route.project(x, z, route.nearest(x, z), on); return { m: on.s / 10, d: on.d } }).filter((c) => c.d < 60 && c.m > PILE.from - 60).map((c) => Math.round(c.m))
      /** A row of struck cars across the ramp at `m` metres: true once they stand there. */
      const shut = (m) => {
        const p = route.spot(m * 10), at = [-21, 1, 23].map((off) => [p.x - p.dz * off, p.z + p.dx * off])
        return page.evaluate(async ({ at, heading, layer }) => {
          const e = engine, model = ['hoshi_wrt', 'coupe', 'suv'].find((id) => e.street.hasModel(id)), from = e.alive.where(e.alive.riding).at[1]
          const made = at.map(([x, z]) => { let y = Math.round(from) + 25; while (y > from - 80 && !(e.kind(Math.round(x), y - 1, Math.round(z)) & 15)) y--; return e.street.spawnDriven({ at: [x, y, z], heading, model, speed: 0 }) })
          const things = await Promise.all(made.map((c) => c?.body ?? null))
          made.forEach((c, i) => { if (things[i]) e.street.release(c.id) })
          return things.filter(Boolean).map((t) => t.id)
        }, { at, heading: Math.atan2(p.dz, p.dx), layer: p.layer })
      }
      await page.evaluate((m) => engine.intro.jump(m, 'chase'), PILE.from)
      await wait(() => engine.intro.events.some((e) => e.kind === 'jump'), 60_000)
      record.pileup = { laid }
      const tries = arg('tries', 'still,rock,drive').split(',')
      assert.ok(tries.every((t) => ['still', 'rock', 'drive'].includes(t)), '--tries: still, rock or drive')
      const shown = new Set()
      for (const act of tries.map((t) => (t === 'drive' ? null : t))) {
        await wait((m) => engine.intro.state === 'chase' && engine.intro.metres > m, 30_000, PILE.lay)
        const t = { act, ahead: await shut(PILE.at) }
        laid.push(t)
        if (act) await wheel.act('still')
        await wait(() => engine.alive.telemetry.kmh < 8, 20_000)
        t.stood = await page.evaluate(() => ({ t: performance.now(), m: engine.intro.metres, retries: engine.intro.events.filter((e) => e.kind === 'retry').length }))
        // Behind it too, past whatever police car is there already.
        const clear = await page.evaluate(() => { const at = engine.alive.where(engine.alive.riding).at; return engine.alive.things.filter((o) => o.alive && o !== engine.alive.riding).map((o) => engine.alive.where(o)?.at).filter(Boolean).map((p) => Math.hypot(p[0] - at[0], p[2] - at[2])) })
        let back = 7.5
        while (back < 30 && clear.some((d) => Math.abs(d / 10 - back) < 5)) back += 1
        t.behind = await shut(t.stood.m - back)
        t.struck = await struck()
        if (act) await wheel.act(act)
        const fell = await wait((was) => engine.intro.state === 'chase' && engine.intro.metres > 0 && (globalThis.__seen.some((e) => e.kind === 'downtown') || globalThis.__seen.some((e) => ['boxed', 'wreck'].includes(e.kind) && e.wall > was)), 60_000, t.stood.t).then(() => true, () => false)
        const last = await page.evaluate((was) => globalThis.__seen.find((e) => ['boxed', 'wreck', 'downtown'].includes(e.kind) && e.wall > was), t.stood.t)
        await wheel.act(null)
        const who = act === 'still' ? 'one who stands in the pile-up' : act ? 'one who swaps gas and reverse in it' : 'one who drives as they can'
        check(fell && !!last, `${who} is not left there (${last ? `${last.kind} after ${((last.wall - t.stood.t) / 1000).toFixed(1)} s` : 'nothing in 60 s'}, struck cars at ${t.struck} m)`)
        if (!last) throw new Error(`${who}: nothing in 60 s`)
        t.end = last
        check(t.ahead.length === 3 && t.behind.length >= 2, `it was shut in: ${t.ahead.length} struck cars across the ramp ahead, ${t.behind.length} behind`)
        if (last.kind === 'downtown') break
        const warned = (await wheel.prompts()).findLast((p) => p.t < last.wall && /Cops closing in|Cruiser on your|Shake them off|Boxing you in/.test(p.text.join(' ')))
        check(!!warned && last.wall - warned.t >= WARN_S * 1000 && warned.t > t.stood.t - 10_000, `warned ${warned ? ((last.wall - warned.t) / 1000).toFixed(1) : 'never'} s before ("${warned?.text.join(' · ')}")`)
        // (The car still answers for a moment while the failure is on screen: the retry first.)
        await wait((wall) => globalThis.__seen.some((e) => e.kind === 'retry' && e.wall > wall), 20_000, last.wall)
        await recovered(['boxed', 'wreck'])
        t.after = await struck()
        if (t.ahead.length && t.behind.length) shown.add(act)
        check(t.after.length === 0, `no struck car is left on the ramp after the retry (${t.after.length ? t.after + ' m' : 'it was ' + t.struck.length})`)
      }
      // (The one who drives as they can may get out: that is a good end. The other two are here for their retries.)
      const missed = tries.filter((act) => act !== 'drive' && !shown.has(act))
      record.pileup.unexercised = missed
      check(!missed.length, missed.length ? `unexercised, no retry from the pile-up: ${missed.join(', ')} (run --tries ${missed.join(',')})` : `a retry out of the pile-up was played for each of: ${[...shown].map((act) => act ?? 'drive').join(', ')}`)
      const by = await page.evaluate(() => performance.now())
      await road((s) => ['hide', 'garage'].includes(s.scene) || s.state === 'escaped', 90, 'off the ramp and through Fremont')
      check(true, `off the ramp, the boost on Fremont and hiding ${((await page.evaluate(() => performance.now()) - by) / 1000).toFixed(0)} s after the last of them, with normal traffic`)
    }
    if (has('jam')) {
      await road((s, k) => k.includes('hide'), 300, 'hiding')
      const before = await page.evaluate((jam) => {
        const e = engine, car = e.alive.riding, at = e.alive.where(car).at
        e.alive.place(car, [jam.x, e.ground(jam.x / 10, jam.z / 10) * 10 + 9, jam.z], [0, Math.sin(-jam.facing / 2), 0, Math.cos(jam.facing / 2)])
        e.alive.kick(car, [0, 0, 0])
        return { at, scene: e.intro.scene, retries: e.intro.events.filter((v) => v.kind === 'retry').length, t: performance.now() }
      }, JAM)
      const out = await page.waitForFunction((jam) => { const at = engine.alive.riding && engine.alive.where(engine.alive.riding)?.at; return at && Math.hypot(at[0] - jam.x, at[2] - jam.z) > 150 }, JAM, { timeout: 30_000 }).then(() => true, () => false)
      const after = await page.evaluate(() => ({ scene: engine.intro.scene, state: engine.intro.state, retries: engine.intro.events.filter((v) => v.kind === 'retry').length, t: performance.now() }))
      record.jam = { before, after, unstuck: record.unstuck.length }
      check(out, `out of the corner in ${((after.t - before.t) / 1000).toFixed(1)} s (${record.unstuck.length ? 'by Unstuck' : 'by driving'})`)
      check(after.retries === before.retries && ['hide', 'garage'].includes(after.scene), `with the run as it was (${before.scene}, then ${after.scene}; ${after.retries - before.retries} retries)`)
      await shot('jam')
    }
    await road((s) => s.state === 'escaped', 420, 'a clean escape')
    await shot('escape')
    const seen = await page.evaluate(() => globalThis.__seen), list = seen.map((e) => e.kind)
    const retries = list.filter((k) => k === 'retry').length
    check(retries <= (has('pileup') ? 4 : has('mess') || has('bail') ? 3 : 2), `${retries} retries on the way to the escape`)
    // (Who answers nothing is never told of the boost: the chase goes on without it.)
    const whole = !has('pileup') && !has('drive')
    if (whole) for (const k of ['barricade', 'gate', 'flank', 'pincer', 'cutoff', 'downtown', ...(has('mess') ? [] : ['boost']), 'hide', 'lost', 'clear']) check(list.includes(k), `met: ${k}`)
    const gates = new Set(seen.filter((e) => e.kind === 'gate').map((e) => e.note))
    if (whole) check(gates.size === 2, `both later barricades, one to each side (${[...gates]})`)
    const from = list.lastIndexOf('retry') + 1, shoved = wheel.log.filter((l) => l.touch).map((l) => [l.t / 1000, l.t / 1000])
    // After a retry, from the moment the car was the player's again.
    const played = from ? [{ ...seen[from - 1], kind: 'handover' }, ...seen.slice(from)] : seen
    const waited = longestWait(played.map((e) => ({ ...e, t: e.wall / 1000 })), shoved)
    record.wait = waited
    if (!has('drive')) check(waited.wait <= WAIT_S, `${waited.wait.toFixed(1)} s at most with nothing to decide${from ? ' since the retry' : ''}`)
    const town = wheel.log.filter((l) => l.near !== undefined && ['boost', 'hide'].includes(l.scene)), share = town.filter((l) => l.near > 0).length / Math.max(1, town.length)
    // (The car put down at the alley's corner never drove Fremont, where most of the traffic is.)
    if (!has('jam') && !has('drive')) check(share > 0.25, `the streets had traffic on them: a car that is not the police's in the way ahead in ${Math.round(share * 100)}% of the looks`)
    if (!has('chase')) {
      const there = await road((s) => s.delivery === 'done' || s.scene === 'reveal', DRIVE_S, "the drive to Mack's", 240)
      // The ten seconds at most with nothing to decide are counted up to the escape. Nothing here says whether the drive after it is dull.
      console.log("  note the rule of ten seconds without a decision ends at the escape: whether the drive to Mack's holds a player is for a viewer to say")
      check(there.stars === 0, 'no second pursuit on the way')
    }
    record.events = await page.evaluate(() => globalThis.__seen)
    record.jams = await wheel.jams()
    record.drive = await wheel.letGo()
    const drove = wheel
    wheel = null
    record.looks = drove.log.filter((l) => !l.hit); record.presses = drove.presses
    check(drove.presses > 50, `driven with the keys (${drove.presses} presses)`)
    const unmade = longestUnmade(record.looks)
    check(unmade.wait <= UNMADE_S, `the road a second ahead was there at speed (${unmade.wait.toFixed(1)} s at most without it${unmade.m ? `, up to ${Math.round(unmade.m)} m` : ''})`)
    console.log('Frames while driving', JSON.stringify(record.drive.frames), 'blows', record.hits.length)
  }
  if (!has('chase')) {
    await wait(() => engine.intro.scene === 'reveal', 15_000)
    await finishIntro(page, { wait, shot, model: 'hoshi_wrt', phone: false, interrupt: false, start: 'reveal', replay, slowLanding: Number(arg('slow-landing', 0)), drive: driveByKeys })
    check(true, "Mack's, the starter, Valet, North Beach, reload and summon")
  }
  check(errors.length === 0, `no page errors (${errors.length})`)
  await save()
  console.log(failures.length ? `sf-intro-play: ${failures.length} failed, ${passed.length} passed` : `sf-intro-play: ${passed.length} passed`)
  process.exitCode = failures.length ? 1 : 0
} catch (e) {
  await realmShot(page, join(out, 'failed.png')).catch(() => page.screenshot({ path: join(out, 'failed.png') })).catch(() => {})
  record.failed = String(e.message)
  // The street around the car, with what each car is waiting for: a car held up by our own set piece is the game's fault.
  record.around = await page.evaluate(() => { const at = engine.alive.rider?.at; return at && { at, events: engine.intro?.events.map((v) => `${v.kind}@${Math.round(v.s)}${v.note ? ':' + v.note : ''}`), cars: engine.street.snapshot(at[0], at[2], 500) } }).catch(() => null)
  await save()
  console.log('Last look', JSON.stringify(record.looks?.at(-1)))
  throw e
} finally {
  // The film is for a viewer: losing it fails the command, and says so apart from how the run went.
  if (film) await film.stop().then((path) => console.log('film', path), (e) => { console.error(`NO FILM (the run's own result stands): ${e.message}`); process.exitCode ||= 2 })
  await context.close()
  await browser.close()
  site.stop()
  back()
}
