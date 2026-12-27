// The intro chase's rules without a GPU (#712, page/intro/chase.ts): where its places are on the route, how the pack
// keeps pace, the escape clock and the roadblock's cells. The drive itself is test/sf-intro-chase.mjs.
//
//   node test/intro-chase.mjs
import { CHASE_ROUTE } from '../places/sf/intro/chase-route.ts'
import { BEATS, GATES } from '../places/sf/intro/pressure.ts'
import { BAY, BayRun, PINNED_S, STALLED_S } from '../places/sf/intro/act-zero.ts'
import { drivingPrompt } from '../places/sf/intro/run-ui.ts'
import { waitForModel } from '../places/sf/intro/opening.ts'
import { setHuskStreet } from '../../../engine/page/husk-car.ts'
import { expectedNeeds } from '../../../engine/page/husk-residency.ts'
import { attentive, passive, playIntro } from './intro-sim.mjs'
import { longestWait } from './lib/longest-wait.mjs'
import { DECK_SLACK, deckJudge } from '../../../engine/test/intro-deck.mjs'
import { BLOCK_STAGE_M, CITY_COP_MS, HANDOVER_M, LANE, LOST_M, M, PACK, PURSUIT_SPEED, RETRY_M, ROADBLOCK_M, Route, START_M, boxesBox, cityPace, k3Lane, laneOffset, lostFor, packLane, roadblockBoxes, PACK_TOP } from '../places/sf/intro/chase.ts'

let passed = 0, r39 = {}
const covers = []
const failures = []
const check = (ok, what) => { if (ok) { passed++; console.log(`  ok  ${what}`) } else { failures.push(what); console.log(`  FAIL ${what}`) } }

const route = new Route()
const exits = CHASE_ROUTE.exits.map((e) => e.at)
const intoCity = CHASE_ROUTE.exits.filter((e) => e.street).map((e) => e.at)

check(START_M < CHASE_ROUTE.marks.anchorage, `the chase starts on the bridge (${START_M} m, before the anchorage at ${CHASE_ROUTE.marks.anchorage} m)`)
check(HANDOVER_M > CHASE_ROUTE.marks.lick && HANDOVER_M < exits.find((m) => m > CHASE_ROUTE.marks.lick), `the player takes over on 101 South (${HANDOVER_M} m), before its first exit`)
const lastCity = Math.max(...intoCity.filter((m) => m < ROADBLOCK_M))
check(ROADBLOCK_M > lastCity && ROADBLOCK_M < Math.min(...exits.filter((m) => m > lastCity && !intoCity.includes(m))), `the roadblock (${ROADBLOCK_M} m) is past the last exit into the city (${lastCity} m) and before the one that leaves the graph`)
check(RETRY_M < lastCity && RETRY_M > ROADBLOCK_M - BLOCK_STAGE_M, `a wreck at the roadblock is put back before that exit (${RETRY_M} m), and after the block is staged`)
check(Math.abs(route.length / M - CHASE_ROUTE.metres) < 2, `the route is ${Math.round(route.length / M)} m, as written (${CHASE_ROUTE.metres})`)

// Where a place is on the route, and back.
{
  const out = { s: 0, right: 0, d: 0, i: 1 }
  let worst = 0
  for (const m of [500, 3000, 6200, 9000, 11_700]) {
    const p = route.spot(m * M), off = 2 * LANE, x = p.x - p.dz * off, z = p.z + p.dx * off
    route.project(x, z, route.nearest(x, z), out)
    worst = Math.max(worst, Math.abs(out.s / M - m), Math.abs(out.right - off) / M)
  }
  check(worst < 0.5, `a place two lanes right of the line projects back to its metre and lane (worst ${worst.toFixed(2)} m)`)
}

// Lanes: the K3's and the pack's stay on the road for 3, 4 and 5 lanes, in the street's lane frame.
for (const lanes of [3, 4, 5]) {
  const k = k3Lane(lanes), all = PACK.map((p) => packLane(lanes, p.lane))
  check(k >= 0 && k < lanes && all.every((l) => l >= 0 && l < lanes) && Math.abs(laneOffset(k, lanes)) <= LANE / 2, `${lanes} lanes: the K3 in lane ${k} (${(laneOffset(k, lanes) / M).toFixed(2)} m), the pack in ${all.join(', ')}`)
}

// Pace: on the route the core's pilot holds each pack car at its gap (core bodies/pilot.rs, cargo test --lib pilot);
// in the city the police follow slower than the K3 can go.
{
  check(PACK_TOP > PURSUIT_SPEED && PACK_TOP < 600, `the pack can pull on the K3 (${PACK_TOP} over ${PURSUIT_SPEED}) under the Interceptor's top`)
  check(cityPace(600, 500) <= CITY_COP_MS * M && cityPace(0, 10) === 0, `in the city the police follow at no more than ${CITY_COP_MS} m/s`)
}

// The escape clock: it runs only while every police car is out of range, and starts again when one comes back.
{
  let t = 0
  for (let i = 0; i < 30; i++) t = lostFor(t, LOST_M + 1, 0.1)
  const before = t
  t = lostFor(t, LOST_M - 1, 0.1)
  check(Math.abs(before - 3) < 1e-9 && t === 0 && lostFor(0, Infinity, 0.5) === 0.5, `out of range (> ${LOST_M} m) the clock runs; a car back in range resets it`)
}

// The roadblock: concrete across the whole road between the barriers read off the cells, two rows, on the road's top.
{
  const top = () => 600, left = -95, right = 95
  const b = roadblockBoxes(route, ROADBLOCK_M * M, left, right, top), box = boxesBox(b)
  const p = route.spot(ROADBLOCK_M * M), rx = -p.dz, rz = p.dx
  let lo = Infinity, hi = -Infinity
  for (let i = 0; i < b.length; i += 7) { const a = (b[i] + 0.5 - p.x) * rx + (b[i + 4] + 0.5 - p.z) * rz; if (b[i + 2] === 600) { lo = Math.min(lo, a); hi = Math.max(hi, a) } }
  check(lo <= left + 1 && hi >= right - 1, `the barrier spans the road from barrier to barrier (${lo.toFixed(1)} to ${hi.toFixed(1)} cells)`)
  check(box[1] === 600 && box[4] === 611, `it stands on the road's top, 1.1 m tall (${box[1]}..${box[4]})`)
  // No gap a car could pass: every 0.5 cells across, the first row has a column.
  const cols = new Set()
  for (let i = 0; i < b.length; i += 14) cols.add(`${b[i]},${b[i + 4]}`)
  let gaps = 0
  for (let a = left; a <= right; a += 0.5) { const x = Math.round(p.x + rx * a), z = Math.round(p.z + rz * a); if (!cols.has(`${x},${z}`)) gaps++ }
  check(gaps === 0, `no gap across it (${gaps} missing columns)`)
}

// The ramp's deck judge (test/intro-deck.mjs), as the drive check feeds it: a car on the deck passes, one on the street
// beneath (the ramp is some 6 m over it where they cross) fails, and none seen on the ramp is none judged.
{
  const on = deckJudge(), under = deckJudge(), none = deckJudge()
  for (const j of [on, under, none]) for (let m = 5900; m <= 6060; m += 10) j.road(m, 300)
  for (let m = 5935; m <= 6040; m += 15) { on.car(m + 3, 302); under.car(m + 3, m > 5980 ? 240 : 302) }
  none.car(5800, 240)
  check(on.result().judged > 0 && on.result().off.length === 0, `a police car on the ramp's deck is judged and passes (${on.result().judged} judged, at most ${on.result().worst} cells off)`)
  check(under.result().off.length > 0 && under.result().off[0].deck - under.result().off[0].y > DECK_SLACK, `one that drops to the street beneath is off the deck (${under.result().off.length} of ${under.result().judged})`)
  check(none.result().judged === 0, 'a car before the ramp is not judged (the drive check fails when none is)')
}

// ── The opening's press and its way back (#1972), over the real features/intro.ts in test/intro-sim.mjs ──
{
  const has = (r, kind) => r.events.find((e) => e.kind === kind), end = (...kinds) => (s) => s.events.some((e) => kinds.includes(e.kind))
  // The bound: one who never reacts is stopped on the bridge, before its first bend could do it for the police.
  const still = await playIntro({ driver: passive, until: end('retry'), most: 60 })
  const boxed = has(still, 'boxed')
  check(boxed && boxed.t < 30 && boxed.s < 3100, `a driver who holds the lane and never reacts is boxed in (${boxed ? `${boxed.t} s, ${boxed.s} m` : 'never'})`)
  const there = still.samples.filter((p) => p.t >= boxed?.t - 0.2 && p.t < has(still, 'retry')?.t - 0.05).map((p) => p.cops)
  check(there.length > 10 && there.every((n) => n === there[0] && n > 0), `the cruisers that box it in stay in view until the retry (${Math.min(...there)} to ${Math.max(...there)} of them)`)
  const first = has(still, 'flank')
  check(first && boxed && boxed.t - first.t > 8, `it comes with ${(boxed?.t - first?.t).toFixed(1)} s from the first cruiser alongside to the end of the run, in order: ${still.events.filter((e) => ['flank', 'squeeze', 'box', 'boxed'].includes(e.kind)).map((e) => e.kind).join(', ')}`)
  // One who answers the prompts a first-timer's second late is not, nor one a second and a half late or a little slower.
  for (const [late, cruise] of [[0.6, 42.5], [1, 42.5], [1.5, 42.5], [1, 34]]) {
    const r = await playIntro({ driver: attentive({ late, cruise }), hidden: (c) => c.s > 46_500, until: end('clear', 'boxed', 'wreck'), most: 160 })
    check(!!has(r, 'clear') && !has(r, 'boxed'), `a player ${late} s late at ${cruise} m/s gets to a clean escape (${r.events.at(-1).kind} at ${r.t.toFixed(0)} s, ${r.events.filter((e) => e.kind === 'broke').length} presses shaken off)`)
  }
  // In town one who crawls is caught too, and one who stops dead is closed in on instead of held at 22 m forever.
  const slow = attentive()
  const crawl = await playIntro({ driver: (p) => p.town ? { speed: 7, right: 0 } : slow(p), until: end('retry'), most: 160 })
  check(has(crawl, 'boxed')?.t > has(crawl, 'downtown')?.t, `one who crawls downtown is boxed in there (${has(crawl, 'boxed') ? `${(has(crawl, 'boxed').t - has(crawl, 'downtown').t).toFixed(1)} s after the ramp` : 'never'})`)
  const stop = attentive()
  const stopped = await playIntro({ driver: (p) => p.town ? { speed: 0, right: 0 } : stop(p), until: end('retry'), most: 160 })
  const stopBox = has(stopped, 'boxed'), stopTown = has(stopped, 'downtown')
  check(stopBox && stopTown && stopBox.t - stopTown.t < 15, `one who stops dead downtown is closed in on and boxed (${stopBox && stopTown ? `${(stopBox.t - stopTown.t).toFixed(1)} s after the ramp` : 'never'})`)

  // A failure goes back to the beat it happened in: rolling, in the same car, with two cruisers behind, inside 3 s.
  const wreckAt = async (name, when, want, hidden) => {
    let gone = false
    const play = attentive(), r = await playIntro({ driver: (p) => { const wreck = !gone && when(p); gone ||= wreck; return { ...play(p), wreck } }, hidden, until: (s) => { const k = s.events.find((e) => e.kind === 'retry'); return k && s.t > k.t + 1 }, most: 160 })
    const w = has(r, 'wreck'), k = has(r, 'retry'), at = r.samples.filter((p) => p.t > (k?.t ?? 0) + 0.1)[0]
    const cops = at?.cops
    check(w && k && k.t - w.t <= 3 && k.note === want && at.v > 8 && r.made === 1 && r.feature && cops >= 2, `a wreck ${name} is back at '${k?.note}' in ${(k?.t - w?.t).toFixed(1)} s at ${at?.v.toFixed(0)} m/s with ${cops} cruisers (${w?.s} m to ${at?.m.toFixed(0)} m)`)
    return { r, w, k, at }
  }
  await wreckAt('at the first barricade', (p) => p.m > 2125, 'bridge')
  await wreckAt('at the fork', (p) => p.m > 3100, 'fork')
  const foot = await wreckAt("at the ramp's bottom", (p) => p.m > 3990, 'ramp')
  check(foot.at.m > 3800, `and not from the bridge (${foot.at.m.toFixed(0)} m)`)
  await wreckAt('downtown', (p) => p.m > 4090, 'downtown')
  const hid = await wreckAt('while hiding', (p) => p.sim.feature.scene === 'hide' && p.m > 4600, 'hide', (c) => c.s > 46_500)
  const hidFrom = hid.r.samples.find((p) => p.t >= has(hid.r, 'hide')?.t)?.m
  check(Math.abs(hid.at.m - hidFrom) < 15 && hid.w && hid.at.m < 4550, `hiding starts again where it began (${hidFrom?.toFixed(0)} m, back at ${hid.at.m.toFixed(0)} m)`)
  // Hiding that began at the ramp's very foot has no way behind it for the cruisers: `downtown` then. With a little more
  // it starts where it is. Two cruisers are behind the car either way.
  for (const [creep, beat] of [[true, 'downtown'], [false, 'hide']]) {
    let wrecked = false
    const drive = attentive()
    const r = await playIntro({
      driver: (p) => {
        if (!p.town) return creep && p.m > 3990 ? { ...drive(p), speed: 5 } : drive(p)
        const wreck = !wrecked && p.sim.feature.scene === 'hide'
        wrecked ||= wreck
        return { speed: 0, right: 0, wreck }
      },
      hidden: () => true,
      until: (s) => { const k = s.events.find((e) => e.kind === 'retry'); return k && s.t > k.t + 1 },
      most: 160,
    })
    const k = has(r, 'retry'), at = r.samples.find((p) => p.t > (k?.t ?? 0) + 0.1)
    check(k?.note === beat && at?.cops >= 2, `wrecked hiding ${creep ? 'at' : 'just past'} the ramp's foot: back to ${k?.note} with ${at?.cops} cruisers`)
  }
  // Played in the city, the ramp's one exit lane kept the cars struck on it through every retry, each try ran into more of
  // them, and in the last the car stood between two for a minute: the wrecks held the cruisers off it, so it was neither
  // caught nor away. Here three tries in a row end in such a pile, for one who stands in it and one who backs to and fro.
  for (const [name, stuck] of [['stands', () => 0], ['backs to and fro', (t) => Math.floor(t / 1.5) % 2 ? -6 : 6]]) {
    const tries = [], left = [], drive = attentive()
    let n = 0, at = null
    const r = await playIntro({
      driver: (p) => {
        const again = p.sim.events.filter((e) => e.kind === 'retry').length
        if (again > n) { n = again; at = null; left.push(p.sim.wrecks.length) }
        if (n < 3 && !at && p.m > 3950) {
          at = { t: p.t }; tries.push(at)
          for (const right of [-20, 0, 20]) { p.sim.wreck(p.m + 16, right); p.sim.wreck(p.m - 12, right); p.sim.wreck(p.m - 40, right) }
        }
        return at ? { speed: stuck(p.t), right: p.right } : drive(p)
      },
      hidden: (c) => c.s > 46_500, until: end('clear'), most: 260,
    })
    const fell = r.events.filter((e) => e.kind === 'boxed'), back = r.events.filter((e) => e.kind === 'retry')
    const waits = tries.map((v, i) => (fell[i]?.t ?? Infinity) - v.t), warned = fell.map((e, i) => e.t - (r.prompts.find((p) => p.t < e.t && p.t > tries[i]?.t && /Cops closing in/.test(p.says[0]))?.t ?? e.t))
    check(tries.length === 3 && waits.every((s) => s <= STALLED_S + PINNED_S + 2), `one who ${name} in a pile on the ramp, the cruisers held off by it, is caught each time (${waits.map((s) => s.toFixed(0)).join(', ')} s after it shut)`)
    check(warned.length === 3 && warned.every((s) => s >= 3), `with "Cops closing in" on screen first (${warned.map((s) => s.toFixed(1)).join(', ')} s before)`)
    check(back.length === 3 && back.every((k, i) => k.note === 'ramp' && k.t - fell[i].t <= 3) && left.every((k) => k === 0), `and each retry is at the ramp within 3 s, with nothing of the last try on the road (${left.join(', ')} wrecks)`)
    check(!!has(r, 'clear') && r.events.filter((e) => e.kind === 'downtown').length === 1, `the fourth goes by and on to a clean escape (${r.events.at(-1).kind} at ${r.samples.at(-1).m.toFixed(0)} m)`)
  }
  // Every beat a run can go back to is clear of what stands there.
  check(BEATS.every((b) => GATES.every((g) => g.at < b.at || g.at - b.at > 120)), 'no beat starts within three seconds of a barricade')

  // What the player is told names the side the cruiser is on, and a failure no longer sends everyone to the bridge.
  const told = new BayRun(() => {})
  told.press = { stage: 'flank', side: -1 }
  const flank = drivingPrompt(told, 2300, 1700, 'touch')
  told.failure = 'boxed'
  check(/left/.test(flank[0]) && !/bridge/i.test(drivingPrompt(told, 4100, 0, 'touch').join(' ')), `the prompt names the side ("${flank.join(' · ')}") and the failure not the bridge`)
  // The camera's take: the core drives, nothing counts, and the wheel comes where it always did.
  let hold = true
  const take = await playIntro({ driver: passive, opening: { holding: () => hold }, until: (s) => { hold = s.t < 4.2; return s.t > 4.6 } })
  const given = has(take, 'handover')
  check(given && Math.abs(given.t - 4.2) < 0.2 && Math.abs(given.s - 1980) < 25 && !take.events.some((e) => e.t < given.t && ['flank', 'smash'].includes(e.kind)), `the opening's take hands over at ${given?.t} s, ${given?.s} m`)
  // The solver runs behind the loader: even a 60-second cold warmup keeps the car pinned on the start and hands over at 1980 m.
  let up = true
  const lifted = await playIntro({ driver: passive, opening: { holding: () => hold, covered: () => up }, until: (s) => { up = s.t < 60; hold = s.t < 64.2; return s.t > 65 }, most: 70 })
  const maxDrift = Math.max(...lifted.samples.filter((p) => p.t < 60).map((p) => p.m - 1800))
  const seen = lifted.samples.find((p) => p.t > 60.1), late = has(lifted, 'handover')
  check(maxDrift < 20 && seen.m < 1815 && seen.v > 38 && Math.abs(late.s - 1980) < 25 && !lifted.events.some((e) => e.kind === 'barricade' && e.t < 60), `sixty seconds of loader cost the player none of the road (max drift ${maxDrift.toFixed(1)} m, ${seen.m.toFixed(0)} m as it lifts, the wheel at ${late?.s} m)`)
  // Nothing stands in for the marked car: the run starts once its mesh is on the GPU, keeps it there, and lets it go at the escape.
  {
    const asked = () => { const out = new Map(); expectedNeeds(out); return [...out.keys()].join() }
    let mesh = false, waited = '', after = null
    const held = []
    globalThis.requestAnimationFrame ??= (f) => setImmediate(f)
    const play = attentive(), turn = () => new Promise((go) => setImmediate(go))
    const pass = { knowsModel: () => true, hasFullPackReady: () => mesh, packError: () => (mesh ? null : '404') }
    setHuskStreet(pass)
    const r = await playIntro({ driver: play, hidden: (c) => c.s > 46_500, most: 160, until: (s) => { if (s.t < 2) { waited ||= s.things.size ? 'a cruiser' : s.feature.state !== 'waiting' ? s.feature.state : ''; if (s.t > 0) held.push(asked()) } else mesh = true; if (s.feature.state === 'chase') held.push(asked()); const out = s.events.some((e) => e.kind === 'escaped'); if (out) after = asked(); return out }, tick: turn })
    setHuskStreet(null)
    check(!waited && r.events.some((e) => e.kind === 'begun' && e.t >= 2) && held.length > 100 && held.every((id) => id === 'the police car') && after === '', `the chase waits for the police car's own mesh and keeps it to the escape (${waited || 'nothing'} before it, then '${after}')`)
    const dark = r.events.some((e) => e.kind === 'escaped') ? r.sirens : []
    check(dark.length >= 2 && dark.every(([, on]) => !on), `the escape switches off the sirens of the cruisers it leaves (${dark.length})`)
    // Wrecked on the way to Mack's: the retry brings the cruisers back, and by then the street may have dropped their mesh.
    for (const comes of [0.8, Infinity]) {
      let crash = -1, hit = false, stood = null
      const clock = performance.now, again = attentive()
      mesh = true
      setHuskStreet(pass)
      const s2 = await playIntro({
        driver: (p) => { const wreck = crash > 0 && !hit; hit ||= wreck; return { ...again(p), wreck } }, hidden: (c) => c.s > 46_500, most: 170, tick: turn,
        until: (s) => {
          performance.now = () => s.t * 1000
          if (crash < 0 && s.events.some((e) => e.kind === 'escaped')) { crash = s.t; mesh = false }
          if (crash > 0 && s.t > crash + comes) mesh = true
          const retry = s.events.find((e) => e.kind === 'retry')
          if (retry && !stood) stood = { mesh, asked: asked(), took: s.t - crash }
          return !!retry && s.t > retry.t + 1
        },
      })
      performance.now = clock
      setHuskStreet(null)
      check(stood?.asked === 'the police car' && stood.took < 3 && (comes < 3 ? stood.mesh : stood.took > 2) && s2.police.length > 0, `a wreck after the escape asks for the police car's mesh again and is driving in ${stood?.took.toFixed(1)} s (${stood?.mesh ? 'mesh there' : 'no mesh came'}, ${s2.police.length} cruisers)`)
    }
    const late = { knowsModel: () => true, hasFullPackReady: () => false }
    setHuskStreet(late)
    const lostPass = waitForModel('x', () => true, performance.now() + 20)
    setHuskStreet(null)
    check(!await lostPass, 'a mesh pass lost during the wait is not taken for a page without meshes')
    setHuskStreet(late)
    const given = await waitForModel('x', () => true, performance.now() + 20)
    setHuskStreet({ ...late, knowsModel: () => false })
    const other = await waitForModel('x', () => true, performance.now() + 20)
    setHuskStreet(null)
    check(!given && other && await waitForModel('x', () => true), 'a mesh that never comes is told of, and a page or a car without meshes has none to wait for')
  }
  // A fallen load's cruiser is gone for good downtown.
  let cut = null
  const drop = attentive(), lostOne = await playIntro({ driver: drop, until: (s) => { const left = s.events.some((e) => e.kind === 'left the route'); if (left && !cut && s.car.s > 40_900) { const c = [...s.things.values()].find((v) => v.pilot?.follow); if (c) { cut = { id: c.id, t: s.t, had: [...s.feature.police] }; c.state.wrecked = true } } return cut && s.t > cut.t + 12 }, most: 120 })
  check(cut && lostOne.events.some((e) => e.kind === 'police wrecked') && lostOne.police.length > 0 && !lostOne.police.some((id) => id > Math.max(...cut.had)), `a cruiser wrecked downtown is not made again (had ${cut?.had}, has ${lostOne.police})`)

  // The solver tells the page a moment later that the car is whole: the new run must not take the old wreck for its own.
  const mended = async (mend, past) => {
    let once = false
    const drive = attentive(), r = await playIntro({ mend, driver: (p) => { const wreck = !once && p.m > 2300; once ||= wreck; return { ...drive(p), wreck } }, until: (s) => { const k = s.events.find((e) => e.kind === 'retry'); return k && s.t > k.t + past } })
    return { retries: r.events.filter((e) => e.kind === 'retry').length, says: r.events.filter((e) => ['wreck', 'retry'].includes(e.kind)).map((e) => `${e.kind} ${e.t.toFixed(2)}`).join(', ') }
  }
  for (const mend of [0.2, 1.4, 4]) { const r = await mended(mend, mend + 4); check(r.retries === 1, `one wreck is one retry when the repair comes ${mend} s late (${r.says})`) }
  // A car that is gone (it sank, or the solver lost it) is made again, and the run goes on from the same beat.
  {
    let gone = -1
    const drive = attentive(), r = await playIntro({ driver: (p) => { if (gone < 0 && p.m > 2300) { gone = p.t; p.car.alive = false } return drive(p) }, until: (s) => s.events.some((e) => e.kind === 'retry' && s.t > e.t + 2) || gone > 0 && s.t > gone + 12 })
    const k = r.events.find((e) => e.kind === 'retry')
    check(r.made === 2 && k && k.t - gone < 3, `a car that is gone is made again at its beat (${r.made} made, ${k ? `${(k.t - gone).toFixed(1)} s, ${k.note}` : 'no retry'})`)
  }
  const never = await mended(60, 13)
  check(never.retries === 2, `and a repair that never comes is asked for again (${never.says})`)

  // The street may have no room for the cruisers as the player is put back. They are owed: nobody gets away from no police.
  for (const [from, name, where, full] of [[4500, 'hiding', (p) => p.sim.feature.scene === 'hide', 5], [4090, 'downtown', () => true, 5], [4500, 'hiding', (p) => p.sim.feature.scene === 'hide', 28]]) {
    let crash = false, backAt = Infinity
    const drive = attentive(), short = await playIntro({
      driver: (p) => { const wreck = !crash && p.m > from && where(p); crash ||= wreck; return { ...drive(p), wreck } },
      hidden: (c) => c.s > 46_500 || crash,
      refuse: (s) => { const k = s.events.find((e) => e.kind === 'retry'); if (k) backAt = Math.min(backAt, k.t); else if (crash) return true; return s.t < backAt + full && crash },
      until: (s) => s.t > backAt + full + 9, most: 200,
    })
    const none = short.samples.filter((p) => p.t > backAt + 0.2 && p.t < backAt + full - 0.5), after = short.samples.filter((p) => p.t > backAt + full + 1 && p.t < backAt + full + 3), clear = short.events.find((e) => e.kind === 'clear')
    check(none.length && none.every((p) => p.cops === 0) && after.length && after.every((p) => p.cops >= 2) && !(clear?.t < backAt + full + 7), `${name}: cruisers the street refused for ${full} s still come, and nobody escapes meanwhile (${after[0]?.cops} at ${(after[0]?.t - backAt).toFixed(1)} s${clear ? `, clear at ${(clear.t - backAt).toFixed(1)} s` : ''})`)
  }
  // One of the two is refused: the other searches where it last saw the car, and does not follow it through the walls.
  {
    let crash = false, backAt = Infinity
    const drive = attentive(), led = new Set(), one = await playIntro({
      driver: (p) => { const wreck = !crash && p.m > 4500 && p.sim.feature.scene === 'hide'; crash ||= wreck; return { ...drive(p), wreck } },
      hidden: (c) => c.s > 46_500 || crash,
      refuse: (s) => { const k = s.events.find((e) => e.kind === 'retry'); if (k) backAt = Math.min(backAt, k.t); return crash && (!k || [...s.things.values()].some((c) => c.alive)) },
      until: (s) => { if (s.t > backAt + 1.5) for (const c of s.things.values()) if (c.pilot?.follow) led.add(Math.round(s.t - backAt)); return s.t > backAt + 30 || s.events.some((e) => e.kind === 'clear') }, most: 200,
    })
    const cops = one.samples.filter((p) => p.t > backAt + 1.5 && p.scene === 'hide').map((p) => p.cops), clear = one.events.find((e) => e.kind === 'clear')
    check(cops.length > 30 && cops.every((n) => n === 1) && !led.size, `one cruiser refused: the other is not led to a car it cannot see (${cops[0]} there, led at ${[...led].slice(0, 5).join(', ') || 'no time'} s)`)
    check(clear && clear.t > backAt + 8, `and the escape still comes without the missing one (${(clear?.t - backAt).toFixed(1)} s after the retry)`)
  }

  // Run 40: the ramp's bends held both cruisers to a crawl. They were never stuck, so nobody came back to press at its foot, and
  // the way from the last bend to Fremont was 13 s of driving with nothing to answer.
  {
    const held = new Set()
    let furthest = 0
    const r = await playIntro({
      driver: attentive(), until: end('downtown', 'retry'), most: 110,
      drag: (c, s) => { const m = s.car.s / 10; if (m > 3400 && m < 3460) held.add(c.id); return held.has(c.id) ? 80 : Infinity },
    })
    const w = longestWait(r.events), foot = r.events.find((e) => e.kind === 'flank' && e.s > 3800), bend = r.events.filter((e) => e.kind === 'bend').at(-1), left = r.events.filter((e) => e.kind === 'police left behind')
    for (const e of left) furthest = Math.max(furthest, parseFloat(e.note))
    check(held.size >= 2 && !r.events.some((e) => e.kind === 'police stuck') && foot && bend && w.wait <= 10, `two cruisers held to 8 m/s on the ramp, and one still presses at its foot (${held.size} held, ${left.length} made again from ${furthest} m back at most, ${foot ? `pressed ${(foot.t - bend.t).toFixed(1)} s after the last bend` : 'no press'}, ${w.wait.toFixed(1)} s at most with nothing to answer)`)
    const near = await playIntro({ driver: attentive(), until: end('downtown', 'retry'), most: 110 })
    check(!near.events.some((e) => e.kind === 'police left behind'), 'one that keeps up is left where it is')
  }
  // Away from them, nobody drives on blind into the street the player comes out on: run 39 found it locked by one that had.
  for (const [seenFor, name] of [[0, 'none in view'], [5, 'in view for 5 s more']]) {
    let out = Infinity, had = [], fastest = 0, left = null
    const r = await playIntro({
      driver: attentive(), hidden: (c) => { const gone = r39.feature?.state === 'escaped'; if (gone && out === Infinity) out = r39.t; return gone ? r39.t >= out + seenFor : c.s > 46_500 },
      until: (s) => {
        r39 = s
        const cops = [...s.things.values()].filter((c) => c.alive)
        if (s.feature.state !== 'escaped') { had = [...s.feature.police]; return false }
        for (const c of cops) if (had.includes(c.id)) fastest = Math.max(fastest, c.pilot?.speed ?? 0)
        if (left === null && !cops.some((c) => had.includes(c.id))) left = s.t - out
        return s.t > out + seenFor + 3
      }, most: 200,
    })
    check(had.length >= 2 && left !== null && left >= seenFor - 0.1 && left < seenFor + 0.5 && fastest === 0, `${name}: the cruisers are gone ${left === null ? 'never' : `${left.toFixed(1)} s after`} the escape, and drive nowhere meanwhile (${had.length} then, told ${fastest} cells a second, ${r.events.at(-1).kind})`)
  }

  // Out of sight long before the radio says to hide: the beat starts where hiding started, not where police last looked.
  {
    let crash = false
    const drive = attentive(), r = await playIntro({
      driver: (p) => { const h = p.sim.events.find((e) => e.kind === 'hide'), wreck = !crash && !!h && p.t > h.t + 1; crash ||= wreck; return { ...drive(p), wreck } },
      hidden: (c) => c.s > 40_700, until: (s) => { const k = s.events.find((e) => e.kind === 'retry'); return k && s.t > k.t + 0.2 }, most: 170,
    })
    const h = has(r, 'hide'), k = has(r, 'retry'), began = r.samples.find((p) => p.t >= h?.t), at = r.samples.find((p) => p.t > k?.t)
    const [one, two] = r.places, apart = two ? Math.hypot(one.x - two.x, one.z - two.z) : 0
    check(k?.note === 'hide' && Math.abs(at.m - began.m) < 15, `hiding unseen starts again where it began (${began?.m.toFixed(0)} m, back at ${at?.m.toFixed(0)} m)`)
    check(apart > 8, `its two cruisers stand apart (${apart.toFixed(0)} m)`)
  }
}

// Mack's closed (#2580): the opening lets the player go into the city, where it used to wait for a delivery that cannot be made.
{
  let ended = '', shut = false
  const r = await playIntro({ driver: attentive(), hidden: (c) => c.s > 46_500, most: 170, opening: { shut: () => shut, finish: (scene) => { ended = scene } }, until: (s) => { shut ||= s.feature.state === 'escaped'; return !!ended } })
  check(ended === 'garage' && r.events.some((e) => e.kind === 'garage closed'), `a delivery with nowhere to go ends the opening (${ended || 'never'})`)
}

// The quiet drive after the escape is cut to the last block before Mack's (#2063): 9 to 10 minutes of lights and traffic without it.
for (const [name, opening] of [['covered', { cover: async (on) => { covers.push(on) } }], ['no cover', {}]]) {
  covers.length = 0
  const r = await playIntro({ driver: attentive(), hidden: (c) => c.s > 46_500, opening, most: 260, until: (s) => s.events.some((e) => e.kind === 'cut') })
  const clear = r.events.find((e) => e.kind === 'clear'), cut = r.events.find((e) => e.kind === 'cut'), last = r.sent.at(-1), off = last ? Math.hypot(last.x - BAY[0], last.z - BAY[1]) : Infinity
  check(clear && cut && cut.t - clear.t <= 45 && off < 150 && (name === 'no cover' || covers.join() === 'true,false'), `${name}: the drive is cut ${cut && clear ? (cut.t - clear.t).toFixed(1) + ' s after the all-clear' : 'never'}, ${off.toFixed(0)} m from Mack's door (cover ${covers})`)
}

{
  covers.length = 0
  let out = 0
  const r = await playIntro({ driver: attentive(), hidden: (c) => c.s > 46_500, opening: { cover: async (on) => { covers.push(on) } }, reach: () => Promise.reject(new Error('planted')), most: 260, until: (s) => covers.length > 1 && ++out > 30 })
  check(covers.join() === 'true,false' && r.sent.every((p) => Math.hypot(p.x - BAY[0], p.z - BAY[1]) > 600) && r.state !== 'failed', `a street at Mack's that does not load gives the picture back and leaves the car where it is (cover ${covers})`)
}

// Beaten to the exit by the slow cruiser, a driver used to be left behind its bumper all the way down, with nothing said.
{
  const r = await playIntro({ driver: attentive({ cruise: 34 }), until: (s) => s.events.some((e) => ['downtown', 'retry'].includes(e.kind)), most: 90 })
  const slow = r.events.find((e) => e.kind === 'slow'), by = r.events.find((e) => e.kind === 'passed'), said = r.prompts.find((p) => /Pass on the right/.test(p.says[1]))
  check(slow && said && by && by.t - slow.t < 10, `the slow cruiser on the ramp is called and passed (${slow ? `called at ${slow.s.toFixed(0)} m` : 'not called'}, ${by ? `passed ${(by.t - slow.t).toFixed(1)} s later` : 'never passed'})`)
}

console.log(failures.length ? `intro-chase: ${failures.length} failed, ${passed} passed` : `intro-chase: ${passed} passed`)
process.exit(failures.length ? 1 : 0)
