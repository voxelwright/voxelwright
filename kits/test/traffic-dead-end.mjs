// Deterministic reproduction & regression test for #255:
// AI traffic cars queuing / getting permanently stuck at the end of dead-end roads
// (specifically Vallejo St near Columbus Ave, road `1381807756/13457884159/13830747310`, wait: "end").
//
// Proves:
//   1. Natural Vallejo St + Stockton/Grant flow in rain (rain=0.85, visible from North Beach spawn):
//      through-traffic does not pour into the 6-hop Vallejo St cul-de-sac and raises 0 `vehicle_stuck`.
//   2. Direct dead-end recovery on the exact Vallejo St dead-end (`1381807756/13457884159/13830747310`, len=105.2):
//      regular cars (cautious/commuter/delivery) forced onto the dead end in rain (0.85) AND dry (0)
//      turn around cleanly onto the reverse road (`1381807756/13830747310/13457884159`) with 0 `vehicle_stuck`
//      and 0 OBB overlaps, even while directly visible to the camera (`!unseen`).
//   3. Dead-end road WITHOUT a reverse road (e.g. adjacent square unloaded or one-way stub) in rain (0.85):
//      regular cars clear cleanly before the 12 s `vehicle_stuck` threshold, even while visible.
//   1c. Lines of cars that meet round the small crossing at the head of it come loose again (#2590), over twenty dice.
//
//   node kits/test/traffic-dead-end.mjs
import { boxGap, street } from '../open-world/street/index.ts'
import * as trafficAi from '../../engine/page/traffic-ai.ts'
import { countReads, mapIn } from '../../engine/test/lib/reads.mjs'

const DEAD_END_ROAD = '1381807756/13457884159/13830747310'
const REVERSE_ROAD = '1381807756/13830747310/13457884159'
const VALID_WAIT_EXCLUSIONS = new Set(['lights', 'stop sign', 'bus stop', 'blast', 'person', 'queue'])

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

function encodeSingleRun(n, paletteIndex = 0) {
  const bytes = []
  let v = n
  do { let b = v & 127; v >>>= 7; if (v) b |= 128; bytes.push(b) } while (v)
  bytes.push(paletteIndex & 127)
  return Buffer.from(bytes).toString('base64')
}

function createMockCarModel(id, kind, long = 44, wide = 18, tall = 15) {
  const runs = encodeSingleRun(long * tall * wide, 0)
  return {
    name: `grey ${id}`,
    kind,
    size: [long, tall, wide],
    body: { palette: [0, 12], runs },
    motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] },
    looks: [{ size: [long, tall, wide], per: 1, low: [0, 0, 0], palette: [0, 12], runs }],
    variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }],
    // The street drives only cars with a detailed exterior (#2239).
    sculpted: { base: 'x' },
  }
}

/**
 * Exact Vallejo St cul-de-sac road tuples from `engine/sf/pilot-life/550.7_4183.5.json` and `551.7_4183.5.json`,
 * connected at node 65299342 into an active two-block arterial circulation loop.
 */
function buildVallejoLoopSquare() {
  const roads = [
    // Exact Vallejo St cul-de-sac segments (way 1381807756, residential, two-way, 1 lane)
    [1381807756, 65299342, 1582797092, 1, 18, [1381807756, 7233659734], 0, 517567, 664152, 517546, 664155],
    [1381807756, 1582797092, 7233659734, 1, 18, [1381807756, 10962136324], 0, 517546, 664155, 517489, 664164],
    [1381807756, 7233659734, 10962136324, 1, 18, [1381807756, 13830747309], 0, 517489, 664164, 517446, 664172],
    [1381807756, 10962136324, 13830747309, 1, 18, [1381807756, 13457884159], 0, 517446, 664172, 517035, 664239],
    [1381807756, 13830747309, 13457884159, 1, 18, [1381807756, 13830747310], 0, 517035, 664239, 517028, 664240],
    [1381807756, 13457884159, 13830747310, 1, 18, [], 0, 517028, 664240, 516924, 664256],
    // Eastbound exit back to node 65299342 (including reverse segment from 550.7_4183.5.json)
    [1381807756, 13830747310, 13457884159, 1, 18, [1381807756, 13830747309], 0, 516924, 664256, 517028, 664240],
    [1381807756, 13457884159, 13830747309, 1, 18, [1381807756, 10962136324], 0, 517028, 664240, 517035, 664239],
    [1381807756, 13830747309, 10962136324, 1, 18, [1381807756, 7233659734], 0, 517035, 664239, 517446, 664172],
    [1381807756, 10962136324, 7233659734, 1, 18, [1381807756, 1582797092], 0, 517446, 664172, 517489, 664164],
    [1381807756, 7233659734, 1582797092, 1, 18, [1381807756, 65299342], 0, 517489, 664164, 517546, 664155],
    [1381807756, 1582797092, 65299342, 1, 18, [30029703, 7233659738, 30029703, 7233659737, 1020512096, 1582797091], 1, 517546, 664155, 517567, 664152],
    // Node 65299342 approaches (real directions: north/south on 30029703, east/west on 1020512096)
    [30029703, 7233659738, 65299342, 1, 18, [30029703, 7233659737, 1020512096, 1582797091, 1381807756, 1582797092], 0, 517552, 664062, 517567, 664152],
    [30029703, 65299342, 7233659738, 1, 18, [9001, 901], 0, 517567, 664152, 517552, 664062],
    [30029703, 65299342, 7233659737, 1, 18, [9002, 902], 0, 517567, 664152, 517579, 664224],
    [30029703, 7233659737, 65299342, 1, 18, [30029703, 7233659738, 1020512096, 1582797091, 1381807756, 1582797092], 0, 517579, 664224, 517567, 664152],
    [1020512096, 1582797091, 65299342, 1, 18, [30029703, 7233659738, 30029703, 7233659737, 1381807756, 1582797092], 1, 517585, 664149, 517567, 664152],
    [1020512096, 65299342, 1582797091, 1, 18, [9003, 903], 0, 517567, 664152, 517585, 664149],
    // Arterial feeder loop east of 65299342 so ~15-25 vehicles spawn and flow continuously into node 65299342
    [9001, 7233659738, 901, 2, 0x30, [9004, 903], 0, 517552, 664062, 518400, 663700],
    [9001, 901, 7233659738, 2, 0x30, [30029703, 65299342], 0, 518400, 663700, 517552, 664062],
    [9002, 7233659737, 902, 2, 0x30, [9005, 903], 0, 517579, 664224, 518400, 664600],
    [9002, 902, 7233659737, 2, 0x30, [30029703, 65299342], 0, 518400, 664600, 517579, 664224],
    [9003, 1582797091, 903, 2, 0x30, [9004, 901, 9005, 902], 0, 517585, 664149, 518400, 664149],
    [9003, 903, 1582797091, 2, 0x30, [1020512096, 65299342], 0, 518400, 664149, 517585, 664149],
    [9004, 901, 903, 2, 0x30, [9003, 1582797091, 9005, 902], 0, 518400, 663700, 518400, 664149],
    [9004, 903, 901, 2, 0x30, [9001, 7233659738], 0, 518400, 664149, 518400, 663700],
    [9005, 902, 903, 2, 0x30, [9003, 1582797091, 9004, 901], 0, 518400, 664600, 518400, 664149],
    [9005, 903, 902, 2, 0x30, [9002, 7233659737], 0, 518400, 664149, 518400, 664600],
  ]
  return {
    walk: [],
    roads,
    park: [],
    rail: [],
    heads: [],
    roadTags: {
      '1381807756': { highway: 'residential', layer: '0', bridge: 'no', tunnel: 'no' },
      '1020512096': { highway: 'residential', layer: '0', bridge: 'no', tunnel: 'no' },
      '30029703': { highway: 'residential', layer: '0', bridge: 'no', tunnel: 'no' },
    },
  }
}

/**
 * Isolated Vallejo St dead-end segment (`1381807756/13457884159/13830747310`, len=105.2) fed by a
 * single mandatory entry leg (no alternate turns) so regular cars of all archetypes MUST reach the dead end.
 */
function buildForcedDeadEndSquare({ includeReverse = true } = {}) {
  const roads = [
    // Single-lane feeder (matching real 1-lane Vallejo St) with ONLY one exit -> forces regular cars onto DEAD_END_ROAD.
    [9100, 910, 13457884159, 1, 0x30, [1381807756, 13830747310], 0, 518000, 664090, 517028, 664240],
    // Exact Vallejo St dead-end segment (len = 105.22 cells, next = [])
    [1381807756, 13457884159, 13830747310, 1, 18, [], 0, 517028, 664240, 516924, 664256],
    // Eastbound return loop back to node 910
    [9100, 13457884159, 910, 1, 0x30, [9101, 911], 0, 517028, 664240, 518000, 664090],
    [9101, 910, 911, 1, 0x30, [9102, 912], 0, 518000, 664090, 518000, 664700],
    [9102, 911, 912, 1, 0x30, [9103, 910], 0, 518000, 664700, 518600, 664700],
    [9103, 912, 910, 1, 0x30, [9100, 13457884159], 0, 518600, 664700, 518000, 664090],
  ]
  if (includeReverse) {
    roads.push([1381807756, 13830747310, 13457884159, 1, 18, [9100, 910], 0, 516924, 664256, 517028, 664240])
  }
  return {
    walk: [],
    roads,
    park: [],
    rail: [],
    heads: [],
    roadTags: {
      '1381807756': { highway: 'residential', layer: '0', bridge: 'no', tunnel: 'no' },
    },
  }
}

async function runVallejoStreet({ square, rain = 0.85 }, fn) {
  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document

  const saloon = createMockCarModel('saloon', 'car', 44, 18, 15)
  const suv = createMockCarModel('suv', 'car', 46, 19, 17)
  const van = createMockCarModel('van', 'van', 50, 19, 20)

  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '551.7_4183.5': { path: 'sq.json' } } }), { status: 200 })
    if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(square), { status: 200 })
    if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'saloon', kind: 'car' }, { id: 'suv', kind: 'car' }, { id: 'van', kind: 'van' }] }), { status: 200 })
    if (s.endsWith('cars/saloon.json')) return new Response(JSON.stringify(saloon), { status: 200 })
    if (s.endsWith('cars/suv.json')) return new Response(JSON.stringify(suv), { status: 200 })
    if (s.endsWith('cars/van.json')) return new Response(JSON.stringify(van), { status: 200 })
    return new Response('{}', { status: 404 })
  }

  const loaded = countReads()

  let clockSec = 1000
  const noopPieces = {
    add: () => ({
      pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1,
      born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 },
      destroy() {},
    }),
    refit() {},
  }
  const noopAlive = {
    things: [], riding: null, where: () => null,
    spawn: async () => ({ alive: false }),
    place() {}, kick() {}, vanish() {}, hit() {}, mount() {},
  }
  const noopHud = { cue: () => ({ remove() {} }), notice() {} }
  const noopInput = { held: () => false, always: () => () => {}, push: () => () => {} }

  try {
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: {
        ground_at: () => 40,
        feet_at: () => 41,
        world_kind: (_x, y) => (y < 41 ? 6 : 0),
        top_at: () => 6,
      },
      hour: () => 13,
      rain: () => rain,
      clock: () => clockSec,
      shocks: [],
      bodies: () => [],
      feet: () => null,
      pieces: noopPieces,
      alive: noopAlive,
      hud: noopHud,
      input: noopInput,
    })
    // North Beach camera looking straight at Vallejo St cul-de-sac (516924, 664256) so `unseen()` is FALSE.
    const dx = 516980 - 516466.6, dz = 664245 - 664022.6
    const dl = Math.hypot(dx, dz)
    const view = {
      eye: [516466.6, 80, 664022.6],
      forward: [dx / dl, 0, dz / dl],
      right: [-dz / dl, 0, dx / dl],
      up: [0, 1, 0],
      tanHalf: 0.9,
    }
    st.frame(0.05, view)
    await loaded()
    st.frame(0.05, view)
    await loaded()
    st.frame(0.05, view)
    await mapIn(st, view)

    const step = (dt = 0.05) => {
      clockSec += dt
      st.frame(dt, view)
    }
    await fn({ st, view, step })
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

function findStuckAnomalies(snap) {
  return snap.filter(
    (a) => a.kind === 'traffic' && a.stuck > 12 && !a.blocked && !VALID_WAIT_EXCLUSIONS.has(a.wait),
  )
}

// ── 1. Natural Vallejo St + Stockton St flow in night rain (exact scenario #10 conditions) ──
console.log('1. Natural Vallejo St flow in night rain (rain=0.85, visible from North Beach spawn)')
{
  const sq = buildVallejoLoopSquare()
  await runVallejoStreet({ square: sq, rain: 0.85 }, async ({ st, step }) => {
    // Fixed dice, on which no two lines of cars meet on the loop and queue over 12 s, before #2590 or after: they do on about half of them,
    // whatever is tested here (1c counts those).
    for (const c of st.snapshot(517400, 664180, 9000)) st.remove(c.id)
    st.rng = 3
    const stuckEvents = []
    let totalTraffic = 0
    let deadEndCars = new Set()
    let maxStuckOnDeadEnd = 0
    for (let tick = 0; tick < 1200; tick++) { // 60 s
      step(0.05)
      const snap = st.snapshot(517400, 664180, 2500).filter((a) => a.kind === 'traffic')
      if (snap.length > totalTraffic) totalTraffic = snap.length
      for (const a of snap) {
        if (a.road === DEAD_END_ROAD) {
          deadEndCars.add(a.id)
          if (a.stuck > maxStuckOnDeadEnd) maxStuckOnDeadEnd = a.stuck
        }
      }
      for (const a of findStuckAnomalies(snap)) {
        stuckEvents.push({ tick, id: a.id, road: a.road, lane: a.lane, s: a.s, stuck: a.stuck, wait: a.wait, arch: a.archetype })
      }
    }
    const sample = stuckEvents[0]
    check(
      totalTraffic >= 6 && stuckEvents.length === 0 && deadEndCars.size === 0,
      `zero vehicle_stuck & 0 cars routed into cul-de-sac over 60s in rain (peakTraffic=${totalTraffic}, enteredDeadEnd=${deadEndCars.size}, stuckAnoms=${stuckEvents.length}, maxDeadEndStuck=${maxStuckOnDeadEnd.toFixed(1)}s${sample ? `, first=${sample.road} s=${sample.s} stuck=${sample.stuck}s wait=${sample.wait} arch=${sample.arch}` : ''})`,
    )
  })
}

// ── 1b. A car startled by something coming down beside it (#2363) stands a moment and drives on ──
await runVallejoStreet({ square: buildVallejoLoopSquare(), rain: 0 }, async ({ st, step }) => {
  st.rng = 7
  const of = (id) => st.snapshot(517400, 664180, 9000).find((c) => c.id === id)
  let car
  for (let tick = 0; tick < 600 && !car; tick++) { step(0.05); car = st.snapshot(517400, 664180, 9000).find((c) => c.kind === 'traffic' && c.v > 40 && !c.wait) }
  const took = car && st.startle(car.id)
  let least = Infinity, after = 0
  for (let tick = 0; tick < 50; tick++) { step(0.05); least = Math.min(least, of(car.id)?.v ?? Infinity) }
  for (let tick = 0; tick < 200; tick++) { step(0.05); after = Math.max(after, of(car.id)?.v ?? 0) }
  check(took && least < 3 && after > 30, `a startled car brakes and drives on (from ${car?.v} to ${least} and back to ${after} cells/s)`)
  check(st.startle(-1) === false, 'nothing to startle is told as such')
})

// ── 1c. Lines of cars that meet round the crossing come loose by themselves (#2590) ──
// The loop feeds more cars into one small crossing than it can take, so knots form all the time. Over twenty dice, each two and a half
// minutes long: on how many does a car stand in one place for more than a minute? Before #2590 that was 11 of 20, and 32 of the first 60;
// after it 5 of 20 and 22 of 60. What is left is mostly a queue that the crossing cannot take, with knots in it that come loose and form again.
console.log('1c. Two lines of cars that meet do not hold each other for good (20 dice, 150 s each)')
{
  const DICE = 20, SECONDS = 150, LOCKED_S = 60, DT = 0.05
  /** Of the dice, how many may have a car that stands that long, and how deep two bodies may lie in each other (cells, as in 2). */
  const MOST = 7, DEEP = -2
  let locked = 0, sum = 0, worst = 0, deepest = Infinity, furthest = 0, moves = 0
  for (let seed = 1; seed <= DICE; seed++) await runVallejoStreet({ square: buildVallejoLoopSquare(), rain: 0.85 }, async ({ st, step }) => {
    for (const c of st.snapshot(517400, 664180, 9000)) st.remove(c.id)
    st.rng = seed
    const since = new Map(), prev = new Map()
    let longest = 0
    for (let tick = 0; tick < SECONDS / DT; tick++) {
      step(DT)
      const t = tick * DT, all = st.snapshot(517400, 664180, 2500).filter((a) => a.kind === 'traffic'), seen = new Set(all.map((c) => c.id))
      for (const c of all) {
        const was = since.get(c.id), last = prev.get(c.id)
        if (!was || Math.hypot(c.x - was.x, c.z - was.z) > 2) since.set(c.id, { x: c.x, z: c.z, t })
        else longest = Math.max(longest, t - was.t)
        // (How much further it went than its own speed, or the speed it backs up at, takes it.)
        if (last) { moves++; furthest = Math.max(furthest, Math.hypot(c.x - last.x, c.z - last.z) - Math.max(c.v, last.v, 14) * DT) }
        prev.set(c.id, { x: c.x, z: c.z, v: c.v })
      }
      for (const id of since.keys()) if (!seen.has(id)) { since.delete(id); prev.delete(id) }
      for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
        const a = all[i], b = all[j]
        if (Math.hypot(a.x - b.x, a.z - b.z) > 60) continue
        deepest = Math.min(deepest, boxGap(a.x, a.z, Math.cos(a.heading), Math.sin(a.heading), a.long / 2, a.wide / 2, b.x, b.z, Math.cos(b.heading), Math.sin(b.heading), b.long / 2, b.wide / 2))
      }
    }
    if (longest > LOCKED_S) locked++
    sum += longest; worst = Math.max(worst, longest)
  })
  check(locked <= MOST, `on ${locked} of ${DICE} dice a car stands over ${LOCKED_S} s (at most ${MOST}); the longest is ${(sum / DICE).toFixed(0)} s on average, ${worst.toFixed(0)} s at the most`)
  check(moves > 10000 && deepest > DEEP && furthest < 2, `and none of them drives into another (${deepest.toFixed(1)} cells, more than ${DEEP}) or jumps (${furthest.toFixed(1)} cells further in a step than it drives, under 2)`)
}

// ── 2. Direct road-end recovery on Vallejo St (`1381807756/13457884159/13830747310`) in rain & dry ──
console.log('2. Direct dead-end recovery on Vallejo St (rain=0.85 and rain=0, reverse road open)')
for (const rain of [0.85, 0]) {
  const sq = buildForcedDeadEndSquare({ includeReverse: true })
  await runVallejoStreet({ square: sq, rain }, async ({ st, step }) => {
    const stuckEvents = []
    const seenOnDead = new Set()
    const seenOnRev = new Set()
    const prevHeading = new Map()
    let maxStuck = 0
    let maxTurnStep = 0
    let worstOverlap = Infinity
    for (let tick = 0; tick < 1200; tick++) { // 60 s
      step(0.05)
      const snap = st.snapshot(517400, 664250, 2500).filter((c) => c.kind === 'traffic')
      for (const a of snap) {
        if (a.road === DEAD_END_ROAD) {
          seenOnDead.add(a.id)
          if (a.stuck > maxStuck) maxStuck = a.stuck
        }
        if (a.road === REVERSE_ROAD) seenOnRev.add(a.id)
        if (a.road === DEAD_END_ROAD || a.road === REVERSE_ROAD) {
          const ph = prevHeading.get(a.id)
          if (ph !== undefined) {
            let dh = Math.abs(a.heading - ph)
            if (dh > Math.PI) dh = Math.PI * 2 - dh
            if (dh > maxTurnStep) maxTurnStep = dh
          }
          prevHeading.set(a.id, a.heading)
        }
      }
      for (let i = 0; i < snap.length; i++) {
        for (let j = i + 1; j < snap.length; j++) {
          const a = snap[i], b = snap[j]
          const g = boxGap(a.x, a.z, Math.cos(a.heading), Math.sin(a.heading), a.long / 2, a.wide / 2, b.x, b.z, Math.cos(b.heading), Math.sin(b.heading), b.long / 2, b.wide / 2)
          if (g < worstOverlap) worstOverlap = g
        }
      }
      for (const a of findStuckAnomalies(snap)) {
        stuckEvents.push({ tick, id: a.id, road: a.road, s: a.s, stuck: a.stuck, wait: a.wait, arch: a.archetype })
      }
    }
    const sample = stuckEvents[0]
    check(
      seenOnDead.size >= 3 && seenOnRev.size >= 3 && stuckEvents.length === 0 && worstOverlap > -2 && maxTurnStep < 0.35,
      `rain=${rain}: cars on ${DEAD_END_ROAD} turn around smoothly onto ${REVERSE_ROAD} with 0 vehicle_stuck, 0 overlaps & no 180deg snap (entered=${seenOnDead.size}, reversed=${seenOnRev.size}, maxStuck=${maxStuck.toFixed(1)}s, maxTurnStep=${maxTurnStep.toFixed(2)}rad, stuckAnoms=${stuckEvents.length}, worstGap=${Number.isFinite(worstOverlap) ? worstOverlap.toFixed(1) : 'n/a'}${sample ? `, first=s=${sample.s} wait=${sample.wait} stuck=${sample.stuck}s arch=${sample.arch}` : ''})`,
    )
  })
}

// ── 3. Dead-end road WITHOUT reverse road (unloaded adjacent square / one-way stub) in rain ──
console.log('3. Dead-end road without reverse road in rain (rain=0.85, visible -> unseen)')
{
  const sq = buildForcedDeadEndSquare({ includeReverse: false })
  await runVallejoStreet({ square: sq, rain: 0.85 }, async ({ st, view, step }) => {
    const stuckEvents = []
    const seenOnDead = new Set()
    let poppedWhileVisible = 0
    let prevOnDead = new Set()
    let maxStuck = 0
    for (let tick = 0; tick < 600; tick++) { // 30 s visible
      step(0.05)
      const snap = st.snapshot(517400, 664250, 2500).filter((c) => c.kind === 'traffic')
      const curOnDead = new Set()
      for (const a of snap) {
        if (a.road === DEAD_END_ROAD) {
          seenOnDead.add(a.id)
          curOnDead.add(a.id)
          if (a.stuck > maxStuck) maxStuck = a.stuck
        }
      }
      for (const id of prevOnDead) if (!curOnDead.has(id)) poppedWhileVisible++
      prevOnDead = curOnDead
      for (const a of findStuckAnomalies(snap)) {
        stuckEvents.push({ tick, id: a.id, road: a.road, s: a.s, stuck: a.stuck, wait: a.wait, arch: a.archetype })
      }
    }
    const visibleCountBeforeLookAway = prevOnDead.size
    // Turn camera away (`unseen` = true): retiring cars on the stub must vanish immediately (#379).
    view.forward = [-view.forward[0], 0, -view.forward[2]]
    view.right = [-view.right[0], 0, -view.right[2]]
    step(0.05)
    step(0.05)
    const afterLookAway = st.snapshot(517400, 664250, 2500).filter((c) => c.kind === 'traffic' && c.road === DEAD_END_ROAD)
    const clearedUnseen = visibleCountBeforeLookAway - afterLookAway.length
    const sample = stuckEvents[0]
    check(
      seenOnDead.size >= 1 && poppedWhileVisible === 0 && clearedUnseen >= 1 && stuckEvents.length === 0,
      `no-reverse dead end never pops out while visible, raises 0 vehicle_stuck & clears once unseen (entered=${seenOnDead.size}, poppedVisible=${poppedWhileVisible}, clearedUnseen=${clearedUnseen}/${visibleCountBeforeLookAway}, maxStuck=${maxStuck.toFixed(1)}s, stuckAnoms=${stuckEvents.length}${sample ? `, first=s=${sample.s} wait=${sample.wait} stuck=${sample.stuck}s arch=${sample.arch}` : ''})`,
    )
  })
}

// ── 4. Pure graph unit checks for `isDeadEndApproach` ──
console.log('4. isDeadEndApproach graph topology checks')
{
  const g = new Map([
    // 6-hop Vallejo St cul-de-sac
    ['1381807756/65299342/1582797092', { key: '1381807756/65299342/1582797092', next: ['1381807756/1582797092/7233659734'] }],
    ['1381807756/1582797092/7233659734', { key: '1381807756/1582797092/7233659734', next: ['1381807756/7233659734/10962136324'] }],
    ['1381807756/7233659734/10962136324', { key: '1381807756/7233659734/10962136324', next: ['1381807756/10962136324/13830747309'] }],
    ['1381807756/10962136324/13830747309', { key: '1381807756/10962136324/13830747309', next: ['1381807756/13830747309/13457884159'] }],
    ['1381807756/13830747309/13457884159', { key: '1381807756/13830747309/13457884159', next: [DEAD_END_ROAD] }],
    [DEAD_END_ROAD, { key: DEAD_END_ROAD, next: [] }],
    // Diamond DAG ending at dead end
    ['dag_a', { key: 'dag_a', next: ['dag_b', 'dag_c'] }],
    ['dag_b', { key: 'dag_b', next: ['dag_d'] }],
    ['dag_c', { key: 'dag_c', next: ['dag_d'] }],
    ['dag_d', { key: 'dag_d', next: [] }],
    // Closed 4-road block cycle
    ['loop_1', { key: 'loop_1', next: ['loop_2'] }],
    ['loop_2', { key: 'loop_2', next: ['loop_3'] }],
    ['loop_3', { key: 'loop_3', next: ['loop_4'] }],
    ['loop_4', { key: 'loop_4', next: ['loop_1'] }],
    // Mixed junction: one dead-end branch + one loop branch
    ['split', { key: 'split', next: ['1381807756/65299342/1582797092', 'loop_1'] }],
    // Unloaded map frontier (e.g. GGB -> Marin)
    ['frontier', { key: 'frontier', next: ['unloaded_next_square'] }],
  ])
  const get = (k) => g.get(k)
  const fn = trafficAi.isDeadEndApproach
  check(
    typeof fn === 'function' &&
      fn(g.get(DEAD_END_ROAD), get) &&
      fn(g.get('1381807756/65299342/1582797092'), get) &&
      fn(g.get('dag_a'), get) &&
      !fn(g.get('loop_1'), get) &&
      !fn(g.get('split'), get) &&
      !fn(g.get('frontier'), get),
    'isDeadEndApproach flags single/multi-hop cul-de-sacs & diamond dead ends while sparing cycles, open splits, and unloaded frontiers',
  )
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\ntraffic-dead-end: ok')
process.exit(0)
