// The intro chase's rules without a GPU (#712, page/intro/chase.ts): where its places are on the route, how the pack
// keeps pace, the escape clock and the roadblock's cells. The drive itself is test/sf-intro-chase.mjs.
//
//   node test/intro-chase.mjs
import { CHASE_ROUTE } from '../places/sf/intro/chase-route.ts'
import { DECK_SLACK, deckJudge } from '../../../engine/test/intro-deck.mjs'
import { BLOCK_STAGE_M, CITY_COP_MS, HANDOVER_M, LANE, LOST_M, M, PACK, PURSUIT_SPEED, RETRY_M, ROADBLOCK_M, Route, START_M, boxesBox, cityPace, k3Lane, laneOffset, lostFor, packLane, roadblockBoxes, PACK_TOP } from '../places/sf/intro/chase.ts'

let passed = 0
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

console.log(failures.length ? `intro-chase: ${failures.length} failed, ${passed} passed` : `intro-chase: ${passed} passed`)
process.exit(failures.length ? 1 : 0)
