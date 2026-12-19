// Deterministic CPU + WASM regression checks for pedestrians yielding to slow-rolling cars (#738).
// Proves with `vehicle-pedestrian.ts`, `street.ts`, real `core.wasm`, and `detectPedestrianGlitches`:
//   1. Unit geometry & hysteresis of `evaluateRollingCarYield` / `rollingCarOf`:
//      - walking-pace car rolling toward a walker in its swept corridor -> 'step' clear of the car
//      - walker approaching the corridor from the side -> 'wait' at the driveway edge
//      - parallel sidewalk walker beside slow street traffic -> null (no false stops)
//      - reversing car & car starting from rest with throttle pressed -> yields
//      - wall-blocked lateral side -> steps to the open side
//      - car at speed (> ROLL_YIELD_MAX_SPEED) -> null (no polite yield)
//   2. Full `street.ts` + WASM ORCA + `strikePedestrians` driveway entry (7.2 km/h):
//      walkers stop or step aside, 0 walkers struck, then resume walking once the car passes, 0 glitches.
//   3. Full `street.ts` + WASM ORCA + `strikePedestrians` garage exit (0 -> 7.2 km/h):
//      0 walkers struck in the doorway.
//   4. Full `street.ts` + WASM ORCA + `strikePedestrians`, a car that speeds up past a walker who stepped clear.
//   5. The same street with a car at 27 to 100 km/h (#1405): somebody who sees it in time looks, flinches and gets out of
//      its way, somebody with a third of a second is hit, a close pass makes them flinch, and a safe one only look.
//
//   node kits/test/ped-yield-car.mjs
import assert from 'node:assert/strict'
import { applyRuns, runDrivewaySim, yawQuat } from './driveway.mjs'
import { detectPedestrianGlitches } from '../../engine/page/recorder.ts'
import {
  carThreatFlinch,
  evaluateCarThreat,
  evaluateRollingCarYield,
  goesItsOwnWay,
  ROLL_YIELD_MAX_SPEED,
  rollingCarOf,
  strikePedestrians,
  vehicleBoxCenter,
} from '../../engine/page/vehicle-pedestrian.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// ── 1. Unit geometry & hysteresis of rolling-car yield ──────────────────────
console.log('1. vehicle-pedestrian.ts rolling-car yield geometry, wall probe, reverse & speed bounds')
{
  const carSize = [42, 16, 20]
  const carCom = [21, 8, 10]
  // Car rolling East (+x) at 20 cells/s (7.2 km/h), centered at (0, 0, 0): front bumper at x = +21, halfW = 10.
  const rolling = rollingCarOf(7, [0, 8, 0], [1, 0, 0], carSize, 20, 0.5, carCom, 0)
  check(rolling !== null && rolling.mx === 1 && rolling.mz === 0 && rolling.hl === 21 && rolling.hw === 10,
    'rollingCarOf builds East-bound travel frame at walking pace (20 cells/s)')

  // 1a. Walker directly in front of bumper (x = +45, z = +2) -> steps aside toward +z (nearer edge).
  const stepRes = evaluateRollingCarYield(45, 0, 2, 0, 12, 3.05, [rolling])
  check(stepRes?.action === 'step' && stepRes.side === 1 && stepRes.dirZ > 0.85,
    `walker in front of rolling car steps aside (action=${stepRes?.action}, side=${stepRes?.side}, dirZ=${stepRes?.dirZ?.toFixed(2)})`)

  // 1b. Wall on +z side -> flips to open -z side!
  const wallRes = evaluateRollingCarYield(45, 0, 4, 0, 12, 3.05, [rolling], undefined, undefined, undefined, (_px, _py, _pz, _rx, _rz, sign) => (sign === 1 ? 0 : 24))
  check(wallRes?.action === 'step' && wallRes.side === -1 && wallRes.dirZ < -0.85,
    `walker with wall on +z side steps to open -z side (side=${wallRes?.side}, dirZ=${wallRes?.dirZ?.toFixed(2)})`)

  // 1c. Walker approaching driveway from North (z = -28, walking South +z at 13 cells/s) -> waits at edge.
  const waitRes = evaluateRollingCarYield(42, 0, -28, 0, 13, 3.05, [rolling])
  check(waitRes?.action === 'wait',
    `walker approaching driveway perpendicularly waits at the edge (action=${waitRes?.action})`)

  // 1d. Walker walking AWAY from driveway (z = -28, walking North -z at 13 cells/s) -> keeps walking (null).
  const awayRes = evaluateRollingCarYield(42, 0, -28, 0, -13, 3.05, [rolling])
  check(awayRes === null, `walker already past the driveway keeps walking (got ${awayRes?.action ?? 'null'})`)

  // 1e. Sidewalk walker walking PARALLEL to a slow street car (z = -28, walking East +x) -> null (no false stop).
  const parallelRes = evaluateRollingCarYield(42, 0, -28, 13, 0, 3.05, [rolling])
  check(parallelRes === null, `sidewalk walker walking parallel to slow street car is not stopped (got ${parallelRes?.action ?? 'null'})`)

  // 1f. Car reversing slowly West (-x, speed = -18) -> walker behind rear bumper (x = -45) steps aside.
  const reversing = rollingCarOf(8, [0, 8, 0], [1, 0, 0], carSize, -18, -0.5, carCom, 0)
  const revRes = evaluateRollingCarYield(-45, 0, 1, 0, 12, 3.05, [reversing])
  check(reversing !== null && reversing.mx === -1 && revRes?.action === 'step',
    `walker behind slowly reversing car steps aside (mx=${reversing?.mx}, action=${revRes?.action})`)

  // 1g. Car starting from rest inside a garage bay (speed = 0, throttle go = +0.55) -> walker outside door yields.
  const starting = rollingCarOf(9, [0, 8, 0], [1, 0, 0], carSize, 0, 0.55, carCom, 0)
  const startRes = starting ? evaluateRollingCarYield(42, 0, 0, 0, 12, 3.05, [starting]) : null
  check(starting !== null && startRes?.action === 'step',
    `car starting to roll from rest with throttle pressed alerts walkers outside the door (action=${startRes?.action})`)

  // 1h. Parked car (speed = 0, go = 0) -> null (handled by static ORCA).
  const parked = rollingCarOf(10, [0, 8, 0], [1, 0, 0], carSize, 0, 0, carCom, 0)
  check(parked === null, 'parked car with zero throttle produces no rolling-car yield')

  // 1i. Car at speed (> ROLL_YIELD_MAX_SPEED) -> does NOT trigger new yield; already-clear walker waits while car accelerates past.
  const fast = rollingCarOf(11, [0, 8, 0], [1, 0, 0], carSize, 65, 1, carCom, 0)
  const freshFast = fast ? evaluateRollingCarYield(45, 0, 0, 0, 12, 3.05, [fast]) : null
  const inPathFast = fast ? evaluateRollingCarYield(45, 0, 0, 0, 12, 3.05, [fast], 11, 1, 'step') : null
  const clearedFast = fast ? evaluateRollingCarYield(25, 0, 22, 0, -12, 3.05, [fast], 11, 1, 'wait') : null
  check(freshFast === null && inPathFast === null,
    'car at speed (65 cells/s = 23.4 km/h) does not yield fresh or still-in-path walkers')
  check(clearedFast?.action === 'wait',
    `walker who already stepped clear keeps waiting as car accelerates past 52 cells/s (action=${clearedFast?.action})`)

  const hystCar = rollingCarOf(7, [0, 8, 0], [1, 0, 0], carSize, ROLL_YIELD_MAX_SPEED + 4, 0.4, carCom, 0)
  const freshAtHyst = hystCar ? evaluateRollingCarYield(45, 0, 0, 0, 12, 3.05, [hystCar]) : null
  const keptAtHyst = hystCar ? evaluateRollingCarYield(45, 0, 0, 0, 12, 3.05, [hystCar], 7, 1, 'step') : null
  check(freshAtHyst === null && keptAtHyst?.action === 'step',
    `speed hysteresis ignores fresh car above ${ROLL_YIELD_MAX_SPEED} cells/s while holding active yield cleanly`)

  // 1j. Damaged asymmetric COM shifts geometric box center laterally too (not just along front).
  const dmgBox = vehicleBoxCenter([100, 8, 200], [1, 0, 0], [40, 16, 20], [16, 8, 6], 0)
  check(dmgBox !== null && Math.abs(dmgBox.cx - 104) < 1e-6 && Math.abs(dmgBox.cz - 204) < 1e-6,
    `damaged asymmetric COM shifts box center both forward and laterally (cx=${dmgBox?.cx}, cz=${dmgBox?.cz})`)
  const dmgBoxZ = vehicleBoxCenter([100, 8, 200], [0, 0, 1], [20, 16, 40], [6, 8, 16], 2)
  check(dmgBoxZ !== null && Math.abs(dmgBoxZ.cx - 104) < 1e-6 && Math.abs(dmgBoxZ.cz - 204) < 1e-6,
    `damaged asymmetric COM on +Z frontAxis shifts box center accurately (cx=${dmgBoxZ?.cx}, cz=${dmgBoxZ?.cz})`)

  // 1k. Reversing direction mid-yield preserves the same world-space escape side (+Z stays +Z instead of walking back into hull).
  const fwdMid = rollingCarOf(77, [0, 8, 0], [1, 0, 0], carSize, 15, 0.4, carCom, 0)
  const revMid = rollingCarOf(77, [0, 8, 0], [1, 0, 0], carSize, -15, -0.4, carCom, 0)
  const sFwd = evaluateRollingCarYield(0, 0, 18, 0, -12, 3.05, [fwdMid])
  const sRev = evaluateRollingCarYield(0, 0, 18, 0, -12, 3.05, [revMid], 77, sFwd?.side, sFwd?.action)
  check(sFwd?.action === 'step' && sFwd.dirZ > 0.8 && sRev?.action === 'step' && sRev.dirZ > 0.8,
    `reversing mid-yield keeps escaping +Z away from hull (fwd dirZ=${sFwd?.dirZ?.toFixed(2)}, rev dirZ=${sRev?.dirZ?.toFixed(2)})`)

  // 1k'. A walker in the corridor further ahead than the car reaches stops until it is time to step aside, as before #1405.
  const inReach = evaluateRollingCarYield(68, 0, 16, 0, -12, 3.05, [rolling])
  check(inReach?.action === 'wait', `a walker heading into the corridor ahead of a slow car waits (action=${inReach?.action})`)

  // 1l. Walker alongside the hull with a wall blocking further outward movement waits instead of crossing through the car.
  const sideWall = evaluateRollingCarYield(0, 0, 18, 0, -12, 3.05, [fwdMid], undefined, undefined, undefined, (_px, _py, _pz, _rx, _rz, sign) => (sign === 1 ? 0 : 24))
  check(sideWall?.action === 'wait',
    `walker alongside hull with outward wall waits instead of routing through the car (action=${sideWall?.action}, dirZ=${sideWall?.dirZ})`)
}

// ── 1b. What people make of cars at speed, one rule at a time (#1405) ────────
console.log('1b. Cars at speed: which car counts, and when their own walk has them clear')
{
  const size = [42, 16, 20], com = [21, 8, 10], dt = 1 / 60
  /** A car that is level with (0, 0) after `seconds`, going east at `v`, `aside` cells to the south; `y` is its underside. */
  const coming = (id, seconds, aside = 0, v = 200, y = 0, climb = 0) => {
    const x = -21 - v * seconds
    return rollingCarOf(id, [x, y + climb * x + 8, aside], [1, climb, 0], size, v, 1, com, 0)
  }
  /** Somebody at (0, 0, z) who walks at (vx, vz), facing the cars; every frame `cars(t)` from 0 to `until`. The stages seen. */
  const lives = (cars, { z = 0, vx = 0, vz = 0, until = 1.2, sight, room, road } = {}) => {
    const seen = []
    let state, at = [0, 0, z], t = 0
    for (; t < until; t += dt) {
      const r = evaluateCarThreat(...at, vx, vz, -Math.PI / 2, 3.05, 0.5, cars(t), t, dt, state, room, sight, road)
      state = r?.state
      const s = r?.threat
      seen.push(s ? { ...s, t, z: at[2] } : { stage: null, t, z: at[2] })
      // They do as it says: walk on, stop, or run.
      const v = !s || s.stage === 'look' ? [vx, vz] : [s.dirX * s.pace, s.dirZ * s.pace]
      at = [at[0] + v[0] * dt, 0, at[2] + v[1] * dt]
    }
    return { seen, at, stages: [...new Set(seen.map((s) => s.stage))] }
  }
  const escapes = (r) => r.seen.find((s) => s.stage === 'escape')

  // A car that goes by harmlessly is nearer than the one behind it that will hit them.
  const two = lives((t) => [coming(1, 0.5 - t, 32), coming(2, 1.4 - t)].filter(Boolean))
  check(escapes(two)?.carId === 2 && escapes(two).t < 0.5, `a harmless car does not hide the one that would hit them (off at ${escapes(two)?.t.toFixed(2)} s)`)
  const one = lives((t) => [coming(2, 1.4 - t)])
  check(Math.abs(escapes(two)?.t - escapes(one)?.t) < 0.02, 'nor does it cost them a second reaction time')
  // Two abreast: out of the way of one is not into the way of the other.
  const abreast = lives((t) => [coming(1, 1.4 - t, -4), coming(2, 1.4 - t, 22)])
  check(abreast.at[2] < 0, `between two cars abreast they go the side that is clear (z=${abreast.at[2].toFixed(1)})`)

  const behindWall = lives((t) => [coming(1, 1.4 - t)], { sight: () => false })
  check(behindWall.stages.join() === '', `a car behind a wall is none of their business (${behindWall.stages})`)
  // Seen, and gone behind something before they act on it: they go on looking, and run only if it comes out again.
  const behind = (from, to) => (c) => { const left = (-21 - c.cx) / 200; return left > 1.4 - from || left < 1.4 - to }
  const gone = lives((t) => [coming(1, 1.4 - t)], { sight: behind(0.1, 9) }), again = lives((t) => [coming(1, 1.4 - t)], { sight: behind(0.1, 0.5) })
  check(gone.seen[0].stage === 'look' && gone.stages.every((s) => s === 'look'), `nobody runs from a car that went behind a wall while they took it in (${gone.stages})`)
  check(escapes(again) && escapes(again).t >= 0.5 && escapes(again).t < 0.55, `they do as it comes out (off at ${escapes(again)?.t.toFixed(2)} s)`)
  const below = lives((t) => [coming(1, 1.4 - t, 0, 200, -45)])
  check(below.stages.join() === '', `nor is one on the deck below (${below.stages})`)
  const uphill = lives((t) => [coming(1, 1.4 - t, 0, 200, 0, -0.2)])
  check(escapes(uphill) && escapes(uphill).t < 0.5, `one coming down a 20% hill is, from as far off as on the level (off at ${escapes(uphill)?.t.toFixed(2)} s)`)

  // In its way now and walking out of it, with more than a second to go: nothing to stop or run for.
  const leaving = lives((t) => [coming(1, 1.45 - t, 0, 150)], { z: -9, vz: -15, until: 1.8 })
  check(leaving.stages.every((s) => s === 'look' || s === null), `somebody walking clear in good time walks on (${leaving.stages})`)
  // Heading into its way from beside it: they stop short, and never run across.
  const into = lives((t) => [coming(1, 1.4 - t, 0, 150)], { z: -26, vz: 13, until: 1.8 })
  check(into.stages.includes('flinch') && !escapes(into) && into.at[2] < -18, `somebody walking into its way stops short of it (${into.stages}, z=${into.at[2].toFixed(1)})`)
  // Whoever stopped for it or ran stays as they are until it is by, and looks after it.
  const pass = lives((t) => [coming(1, 1.2 - t, 22)], { until: 2.6 }), by = pass.seen.filter((s) => s.t > 1.25 && s.t < 1.8)
  check(by.every((s) => s.stage === 'flinch' || s.stage === 'watch'), `after a close pass they watch it go before they walk on (${[...new Set(by.map((s) => s.stage))]})`)
  check(pass.seen.filter((s) => s.stage && s.stage !== 'look' && s.seconds >= 0 && s.seconds < 0.7).every((s) => carThreatFlinch(s) > 0.28), 'whoever stood for it stays braced until it is by')
  check(carThreatFlinch(escapes(one)) > 0.8 && one.seen.filter((s) => s.stage === 'watch').every((s) => carThreatFlinch(s) === 0), 'whoever ran does not brace again once they are clear')

  // The road's edge is at z = 6, and the car is to the south of them: the near way out is further into the road.
  const room = () => 24, road = (_x, z) => z < 6
  const kerb = lives((t) => [coming(1, 1.4 - t, 4)], { room, road, until: 3 }), no = lives((t) => [coming(1, 1.4 - t, 4)], { room, until: 3 })
  check(no.at[2] < -8 && kerb.at[2] > 15, `with time for it they get off the road, not further into it (z=${kerb.at[2].toFixed(1)}, and ${no.at[2].toFixed(1)} where it is all the same)`)
  const late = lives((t) => [coming(1, 0.75 - t, 4)], { room, road })
  check(late.at[2] < -8, `with no time to get across they take the near side (z=${late.at[2].toFixed(1)})`)
  // Clear of it, they do not stop dead, nor stand in the road with its edge two steps away.
  const halts = (r) => { const w = r.seen.filter((s) => s.stage === 'watch' && s.pace > 0); return w.length / 60 }
  const walled = lives((t) => [coming(1, 1.4 - t, 4)], { room: (_x, _y, z) => Math.max(0, z + 21), until: 3 })
  check(halts(no) > 0.25 && halts(walled) < 0.6 * halts(no), `they run it out where there is room (${halts(no).toFixed(2)} s), and pull up short at a wall (${halts(walled).toFixed(2)} s)`)
  const on = lives((t) => [coming(1, 1.4 - t, 16)], { room, road: (_x, z) => z > -20, until: 3 })
  check(on.at[2] < -20, `clear of it but in the road, they go on to its edge (z=${on.at[2].toFixed(1)})`)
  const across = lives((t) => [coming(1, 1.4 - t, 4)], { room, road: (_x, z) => z < -19, until: 3 })
  check(across.at[2] > -19 && no.at[2] < -19, `nobody runs out of one car's way into the road (z=${across.at[2].toFixed(1)})`)
  // The far pavement is off the road, but a wall three cells in leaves nobody room to get clear of the car there.
  const narrow = lives((t) => [coming(1, 1.4 - t)], { z: 12, until: 2, road: (_x, z) => z > -5, room: (_x, _y, z, _rx, rz, sign) => rz * sign < 0 ? Math.max(0, Math.min(24, z + 8)) : 24 })
  check(escapes(narrow) && narrow.at[2] > 18, `nobody crosses in front of it to a pavement with no room on it (z=${narrow.at[2].toFixed(1)})`)

  // In a slide it does not go where its nose points: across its way it has next to no speed along the nose, and is twice as wide.
  const sliding = (id, seconds, aside = 0, v = 200) => rollingCarOf(id, [-10 - v * seconds, 8, aside], [0, 0, -1], size, 0, 1, com, 0, { vx: v, vz: 0 })
  const slid = lives((t) => [sliding(1, 1.4 - t)].filter(Boolean), { until: 3 })
  check(Math.abs(escapes(slid)?.t - escapes(one).t) < 0.02 && Math.abs(slid.at[2]) > 21 + 3, `one that slides at them sideways is got out of the way of as soon, and as far as it is long (off at ${escapes(slid)?.t.toFixed(2)} s, z=${slid.at[2].toFixed(1)})`)
  const wide = lives((t) => [sliding(1, 1.4 - t, 22)].filter(Boolean)), slim = lives((t) => [coming(1, 1.4 - t, 22)])
  check(escapes(wide) && !escapes(slim), 'lying across its way it hits somebody it would have passed nose first')
  const past = lives((t) => [rollingCarOf(1, [-90, 8, 100 - 200 * t], [1, 0, 0], size, 0, 1, com, 0, { vx: 0, vz: -200 })].filter(Boolean))
  check(past.stages.every((s) => s === null), `one that points at them and slides by is nothing to run from (${past.stages})`)
  // It slows down as it slides, and turns: it still comes the way it came, and is got out of the way of to the same side.
  const turned = (a, v) => rollingCarOf(1, [-40, 8, 0], [Math.sin(a), 0, -Math.cos(a)], size, v * Math.sin(a), 1, com, 0, { vx: v, vz: 0 })
  const slow = turned(0, 30)
  check(slow && slow.mx === 1 && slow.speed === 30 && slow.hw === 21, `a slide is a slide at 11 km/h too (${slow && [slow.mx, slow.speed, slow.hw]})`)
  for (const v of [30, 43]) {
    const ways = [-0.02, 0.02].map((a) => evaluateRollingCarYield(0, 0, 5, 0, 0, 3.05, [turned(a, v)], 1, 1, 'step', () => 24)?.dirZ)
    check(ways[0] > 0.9 && ways[1] > 0.9, `at ${v} cells/s its nose turns past square to its way, and they go on to the same side (${ways.map((d) => d?.toFixed(2))})`)
  }
  // Judged by its way until it goes straight again or all but stands; a slow car never begins to be.
  const own = (was, v, a) => goesItsOwnWay(was, v, { vx: v, vz: 0 }, [Math.sin(a), 0, -Math.cos(a)])
  check(own(false, 43, 0) && own(true, 41, 0) && own(true, 20, 0) && own(true, 38, 1.04) && own(true, 38, 1.06), 'a slide goes on below 15 km/h, however the nose turns')
  check(!own(false, 41, 0) && !own(true, 41, Math.PI / 2 - 0.1) && !own(true, 41, -Math.PI / 2) && !own(true, 10, 0), 'it is over when the car goes straight again, forward or back, or stands; a slow car does not begin one')
  const wide30 = [1.04, 1.06].map((a) => turned(a, 38)), [w0, w1] = wide30.map((c) => c.hw)
  check(Math.abs(w0 - w1) < 0.5 && wide30.every((c) => c.mx === 1), `its way and width do not jump as the nose swings through 30 degrees (${w0.toFixed(1)}, ${w1.toFixed(1)})`)
  // On a hill the corner behind is as high as the road is there.
  const climbs = rollingCarOf(1, [0, 8, 0], [1, 0.25, 0.6], size, 100, 1, com, 0, { vx: 100, vz: 0 }), heights = climbs.seen.map((s) => s[1])
  check(heights[0] === heights[1] && heights[0] > 10 && heights[2] < 8, `on a hill each place they look for is on the car (${heights.map((h) => h.toFixed(1))} over its middle's 9)`)
  // What they look for is the car itself, not a corner of the room it takes up along its way.
  for (const a of [0, 0.3, Math.PI / 4, 1.2, 2.5]) {
    const c = turned(a, 200), out = (c.seen ?? [[NaN, NaN, NaN]]).map(([x, , z]) => { const dx = x - c.cx, dz = z - c.cz; return Math.max(Math.abs(dx * Math.sin(a) - dz * Math.cos(a)) - 21, Math.abs(dx * Math.cos(a) + dz * Math.sin(a)) - 10) })
    check(out.length >= 3 && out.every((d) => d < 0), `turned ${(a * 57.3).toFixed(0)} degrees, the places they look for are on it (${out.map((d) => d.toFixed(1))})`)
  }
}

// ── 2. Slow driveway entry across a busy SF pavement into a garage doorway ──
console.log('2. Slow car rolling across pavement into garage doorway: walkers yield/step aside, 0 struck, then resume')
{
  const cx = 700, cz = 4070
  // Dense N-S pavement segments so multiple Ring-1 walkers stroll across the driveway in both directions.
  const walks = []
  for (let k = -3; k <= 3; k++) {
    walks.push([100 + k * 2, 101 + k * 2, 0, 100, cx + k * 2, cz - 240, cx + k * 2, cz + 240])
  }
  const body = { size: [42, 16, 20], com: [21, 8, 10] }
  await runDrivewaySim({
    cx, cz, walks,
    makeCar: (fy) => ({
      id: 42,
      alive: true,
      controls: 'drive',
      size: body.size,
      motor: { front: 0 },
      state: { speed: 0, go: 0 },
      _where: { at: [cx - 260, fy + 8, cz], front: [1, 0, 0], com: body.com },
    }),
  }, async ({ core, car, fy, step, getSimSec }) => {
    const dt = 1 / 60
    const rot = yawQuat(1, 0)
    // Warm up 1 s so Ring-1 walkers are populated along the N-S sidewalk, then pick a live moving walker as the driveway center.
    let list = []
    for (let f = 0; f < 60; f++) list = step(dt)
    const target = list.find((p) => p.lod === 1 && (p.walking ?? 0) > 0.5 && Math.abs(p.at[2] - cz) < 160)
      ?? list.find((p) => p.lod === 1 && Math.abs(p.at[2] - cz) < 180)
    const doorZ = target ? target.at[2] : cz
    // Build a solid garage facade wall at x = cx + 18 with a 4.2 m open doorway centered on `doorZ`.
    const runs = []
    for (let y = fy; y < fy + 26; y++) {
      for (let z = Math.round(doorZ) - 140; z < Math.round(doorZ) - 21; z++) runs.push([cx + 18, cx + 24, y, z, 8])
      for (let z = Math.round(doorZ) + 22; z <= Math.round(doorZ) + 140; z++) runs.push([cx + 18, cx + 24, y, z, 8])
    }
    applyRuns(core, runs)
    core.nav_bake_area(cx, Math.round(doorZ), 3, 64)

    // Place the car ~3.5 m West of the sidewalk aiming straight at `target` through the doorway.
    car._where.at[0] = cx - 58
    car._where.at[2] = doorZ

    const struckSeeds = new Set()
    const yieldedSeeds = new Set()
    let steppedCount = 0
    let waitedCount = 0
    const prevMap = new Map(), overlapMap = new Map()
    const stuckFindings = [], teleportFindings = []
    let nextGlitchCheck = getSimSec() + 1.0

    // Roll East at 20 cells/s (7.2 km/h) across the sidewalk into the bay at x = cx + 75.
    const rollSpeed = 20
    for (let f = 0; f < 540; f++) {
      const fromPos = [...car._where.at]
      if (car._where.at[0] < cx + 75) {
        car.state.speed = rollSpeed
        car.state.go = 0.55
        car._where.at[0] += rollSpeed * dt
      } else {
        car.state.speed = 0
        car.state.go = 0
      }
      const toPos = [...car._where.at]
      // Sweep against the prior pedestrian snapshot before stepping ORCA, matching production physics-bridge ordering.
      strikePedestrians(body, { fromPos, toPos, fromRot: rot, toRot: rot }, dt, list, (p) => struckSeeds.add(p.seed))
      list = step(dt)
      for (const p of list) {
        if (p.activity === 'yielding_step') { yieldedSeeds.add(p.seed); steppedCount++ }
        if (p.activity === 'yielding_wait') { yieldedSeeds.add(p.seed); waitedCount++ }
      }
      if (getSimSec() >= nextGlitchCheck) {
        nextGlitchCheck += 1.0
        for (const fd of detectPedestrianGlitches(list, prevMap, overlapMap, getSimSec() * 1000, (x, z) => core.ground_at(x, z), (x, z) => core.top_at(x, z), [cx, fy, doorZ], 400)) {
          if (fd.subtype === 'stuck') stuckFindings.push(fd)
          if (fd.subtype === 'teleport') teleportFindings.push(fd)
        }
      }
    }
    const stillYieldingAfter = list.filter((p) => p.activity === 'yielding_step' || p.activity === 'yielding_wait').length
    check(Boolean(target), `aimed slow garage entry directly across live Ring-1 walker at z=${doorZ.toFixed(1)}`)
    check(yieldedSeeds.size >= 1 && steppedCount > 0 && waitedCount > 0,
      `walkers both stepped aside and waited for the slow-rolling car (${yieldedSeeds.size} walkers, stepFrames=${steppedCount}, waitFrames=${waitedCount})`)
    check(struckSeeds.size === 0,
      `0 walkers struck while rolling slowly across the pavement into the doorway (struck=${struckSeeds.size})`)
    check(stillYieldingAfter === 0,
      `all walkers resumed normal walking once the car cleared the pavement (stillYielding=${stillYieldingAfter})`)
    check(stuckFindings.length === 0 && teleportFindings.length === 0,
      `0 stuck or teleport pedestrian glitches during driveway yield (stuck=${stuckFindings.length}, teleport=${teleportFindings.length})`)
  })
}

// ── 3. Slow garage exit (starting from rest inside the bay, rolling West) ───
console.log('3. Slow car pulling out of garage doorway (0 -> 7.2 km/h): 0 walkers struck in the doorway')
{
  const cx = 700, cz = 4070
  const walks = []
  for (let k = -2; k <= 2; k++) {
    walks.push([200 + k * 2, 201 + k * 2, 0, 100, cx + k * 2, cz - 240, cx + k * 2, cz + 240])
  }
  const body = { size: [42, 16, 20], com: [21, 8, 10] }
  await runDrivewaySim({
    cx, cz, walks,
    makeCar: (fy) => ({
      id: 43,
      alive: true,
      controls: 'drive',
      size: body.size,
      motor: { front: 0 },
      state: { speed: 0, go: 0 },
      _where: { at: [cx + 240, fy + 8, cz], front: [-1, 0, 0], com: body.com },
    }),
  }, async ({ car, step }) => {
    const dt = 1 / 60
    const rot = yawQuat(-1, 0)
    let list = []
    for (let f = 0; f < 60; f++) list = step(dt)
    const target = list.find((p) => p.lod === 1 && Math.abs(p.at[2] - cz) < 180)
    const doorZ = target ? target.at[2] : cz
    // Position the car inside the bay 4.5 m behind the sidewalk, aimed straight out across `target`.
    car._where.at[0] = cx + 45
    car._where.at[2] = doorZ

    const struckSeeds = new Set()
    let stepped = 0, waited = 0
    let speed = 0
    for (let f = 0; f < 420; f++) {
      const fromPos = [...car._where.at]
      if (car._where.at[0] > cx - 80) {
        speed = Math.min(20, speed + 35 * dt) // smooth acceleration 0 -> 7.2 km/h
        car.state.speed = speed
        car.state.go = 0.55
        car._where.at[0] -= speed * dt
      } else {
        speed = 0
        car.state.speed = 0
        car.state.go = 0
      }
      const toPos = [...car._where.at]
      strikePedestrians(body, { fromPos, toPos, fromRot: rot, toRot: rot }, dt, list, (p) => struckSeeds.add(p.seed))
      list = step(dt)
      for (const p of list) {
        if (p.activity === 'yielding_step') stepped++
        if (p.activity === 'yielding_wait') waited++
      }
    }
    check(Boolean(target) && (stepped > 0 || waited > 0), `walker right outside the doorway yielded as the car pulled out (stepFrames=${stepped}, waitFrames=${waited})`)
    check(struckSeeds.size === 0,
      `0 walkers struck while accelerating out of the garage doorway across the pavement (struck=${struckSeeds.size})`)
  })
}

// ── 4. Car accelerating from rest past release speed (0 -> 75 cells/s) ──────
console.log('4. Car accelerating from rest past 52 cells/s: walker who stepped clear stays clear until car passes')
{
  const cx = 700, cz = 4070
  const walks = [
    [350, 351, 0, 100, cx - 180, cz, cx + 180, cz],
  ]
  const body = { size: [42, 16, 20], com: [21, 8, 10] }
  await runDrivewaySim({
    cx, cz, walks,
    makeCar: (fy) => ({
      id: 45,
      alive: true,
      controls: 'drive',
      size: body.size,
      motor: { front: 0 },
      state: { speed: 0, go: 0 },
      _where: { at: [cx - 260, fy + 8, cz], front: [1, 0, 0], com: body.com },
    }),
  }, async ({ car, step }) => {
    const dt = 1 / 60
    const rot = yawQuat(1, 0)
    let list = []
    for (let f = 0; f < 30; f++) list = step(dt)
    const target = list.find((p) => p.lod === 1 && Math.abs(p.at[2] - cz) < 4)
    check(Boolean(target), `found Ring-1 walker ahead of accelerating car (${target ? `x=${target.at[0].toFixed(1)}` : 'none'})`)
    if (target) {
      // 5.8 m bumper gap (79 cells center-to-center) accelerating at 25 cells/s² through 42 and 52 cells/s up to 75 cells/s.
      car._where.at[0] = target.at[0] - 79
      car._where.at[2] = target.at[2]
      const struckSeeds = new Set()
      let speed = 0
      let waitedAboveRelease = 0
      for (let f = 0; f < 240; f++) {
        const fromPos = [...car._where.at]
        speed = Math.min(75, speed + 25 * dt)
        car.state.speed = speed
        car.state.go = 0.8
        car._where.at[0] += speed * dt
        const toPos = [...car._where.at]
        strikePedestrians(body, { fromPos, toPos, fromRot: rot, toRot: rot }, dt, list, (p) => struckSeeds.add(p.seed))
        list = step(dt)
        if (speed > 52) {
          const w = list.find((p) => p.seed === target.seed)
          if (w?.activity === 'yielding_wait') waitedAboveRelease++
        }
      }
      check(waitedAboveRelease > 0, `walker who stepped clear stayed waiting as car passed above 52 cells/s (waitFrames=${waitedAboveRelease})`)
      check(!struckSeeds.has(target.seed), `walker did not walk back into the side of the accelerating car (struck=${struckSeeds.size})`)
    }
  })
}

// ── 5. A car at speed: seen in time, too late, a close pass, a safe one ──────
console.log('5. A car at speed: people look, get out of its way if they can, and are hit if they cannot')
/** One car driven past one walker, told from when it would be level with them: `notice` seconds before that it appears,
 * `aside` cells to one side of where they will be. What they show and when, and whether the car hits them. `stood`: the
 * player has jumped out of it and is that many cells up the road. `slides`: it comes broadside, its nose across its way.
 * `slows`: how fast it still goes (cells/s) from when they run. */
async function drivenPast(kmh, aside, notice = 2.2, stood = 0, slides = false, slows = 0) {
  const cx = 700, cz = 4070, v = kmh / 0.36, dt = 1 / 60, front = slides ? [0, 0, -1] : [1, 0, 0], rot = yawQuat(front[0], front[2]), half = slides ? 10 : 21
  const walks = [-6, -4, -2, 0, 2, 4, 6].map((k, i) => [100 + 2 * i, 101 + 2 * i, 0, 100, cx + k, cz - 240, cx + k, cz + 240])
  const body = { size: [42, 16, 20], com: [21, 8, 10] }, told = { look: NaN, flinch: NaN, moves: NaN, hit: false, down: false, turns: 0, stops: 0, pushed: 0, shoved: 0, walksOn: false }
  await runDrivewaySim({
    cx, cz, walks,
    makeCar: (fy) => ({ id: 44, alive: true, controls: 'drive', size: body.size, motor: { front: 0 }, state: { speed: 0, go: 0 }, _where: { at: [cx - 460, fy + 8, cz], front, com: body.com } }),
  }, async ({ car, fy, step, view, alive }) => {
    if (stood) { alive.riding = null; alive.left = car }
    let list = []
    for (let f = 0; f < 60; f++) list = step(dt)
    const found = list.find((p) => p.lod === 1 && (p.walking ?? 0) > 0.5 && Math.abs(p.at[2] - cz) < 120)
    assert.ok(found, 'somebody walks there')
    // (The street fills the same records again for the next frame.)
    const who = { ...found, at: [...found.at] }
    const seed = who.seed, pace = who.pace, meet = [who.at[0] + Math.sin(who.yaw) * pace * notice, who.at[2] - Math.cos(who.yaw) * pace * notice]
    let last = who, x = meet[0] - half - v * notice
    for (let f = 0; f < (notice + 3) / dt; f++) {
      const t = f * dt - notice, goes = slows && !Number.isNaN(told.moves) ? slows : v, from = [x, fy + 8, meet[1] + aside], to = [x += goes * dt, from[1], from[2]]
      car._where.at = to
      car.state.speed = slides ? 0 : goes
      car.state.horizontalSpeed = goes
      // Seen from where the player's camera is: behind the car.
      view.eye = stood ? [meet[0] + stood, to[1] + 18, cz] : [to[0] - 75, to[1] + 18, to[2]]
      if (!told.hit) strikePedestrians(body, { fromPos: from, toPos: to, fromRot: rot, toRot: rot }, dt, list, (p) => { if (p.seed === seed) told.hit = true })
      list = step(dt)
      const p = list.find((q) => q.seed === seed)
      if (!p || told.hit) break
      let turn = p.yaw - last.yaw
      turn -= Math.round(turn / (2 * Math.PI)) * 2 * Math.PI
      const speed = Math.hypot(p.at[0] - last.at[0], p.at[2] - last.at[2]) / dt, aside0 = Math.abs(p.at[2] - last.at[2]) / dt
      told.turns = Math.max(told.turns, Math.abs(turn) / dt)
      told.pushed = Math.max(told.pushed, speed)
      told.shoved = Math.max(told.shoved, (p.at[0] - last.at[0]) / dt)
      if (f && Math.abs(speed - (last.speed ?? speed)) > told.stops) told.stops = Math.abs(speed - (last.speed ?? speed))
      if (Math.abs(p.glance ?? 0) > 0.3 && Number.isNaN(told.look)) told.look = t
      if ((p.flinch ?? 0) > 0.28 && Number.isNaN(told.flinch)) told.flinch = t
      if (aside0 > 18 && !Number.isNaN(told.look) && Number.isNaN(told.moves)) told.moves = t
      told.walksOn = (p.walking ?? 0) > 0.5
      last = { ...p, at: [...p.at], speed }
    }
  })
  return told
}
for (const kmh of [27, 40, 60, 100]) {
  const seen = await drivenPast(kmh, 0)
  check(!seen.hit && seen.look < -1 && seen.flinch > seen.look && seen.flinch < -0.8 && seen.moves < -0.6,
    `${kmh} km/h, seen coming: looks at ${seen.look.toFixed(2)} s, flinches at ${seen.flinch.toFixed(2)}, runs at ${seen.moves.toFixed(2)}, not hit`)
  check(seen.turns < 12.5 && seen.walksOn, `${kmh} km/h: turns at ${seen.turns.toFixed(1)} rad/s at most, and walks on afterwards`)
  const late = await drivenPast(kmh, 0, 0.35)
  check(late.hit && late.look < 0, `${kmh} km/h, there a third of a second before: looks at ${late.look.toFixed(2)} s and is hit`)
  const close = await drivenPast(kmh, 22)
  check(!close.hit && close.flinch < 0 && Number.isNaN(close.moves), `${kmh} km/h, past within a metre: flinches at ${close.flinch.toFixed(2)} s, not hit`)
  const safe = await drivenPast(kmh, 36)
  check(!safe.hit && safe.look < 0 && Number.isNaN(safe.flinch) && Number.isNaN(safe.moves) && safe.walksOn, `${kmh} km/h, past over two metres off: looks at ${safe.look.toFixed(2)} s and walks on`)
}
for (const kmh of [40, 60]) {
  const slid = await drivenPast(kmh, 0, 2.2, 0, true)
  check(!slid.hit && slid.look < -1 && slid.moves < -0.6, `${kmh} km/h, sliding sideways: looks at ${slid.look.toFixed(2)} s, runs at ${slid.moves.toFixed(2)}, not hit`)
  const late = await drivenPast(kmh, 0, 0.35, 0, true)
  check(late.hit, `${kmh} km/h, sliding and there a third of a second before: hit`)
}
// Below 15 km/h a car is let by politely. One that slides slower than that by the time they run is still got away from.
const slowing = await drivenPast(16, 0, 2.2, 0, true, 38)
check(!slowing.hit && slowing.moves < -0.6 && slowing.shoved < 20, `sliding at 16 km/h and at 14 once they run (at ${slowing.moves.toFixed(2)} s): they go on running, neither hit nor shoved along in front of it (${slowing.shoved.toFixed(0)} cells/s)`)
// Jumped out of, a car rolls on without the player. People 70 m off are still drawn.
const empty = await drivenPast(60, 0, 2.2, 700)
check(!empty.hit && empty.look < -1 && empty.moves < -0.6, `60 km/h, its driver 70 m away: looks at ${empty.look.toFixed(2)} s, runs at ${empty.moves.toFixed(2)}, not hit`)
check(empty.turns < 12.5 && empty.walksOn, `they turn at ${empty.turns.toFixed(1)} rad/s at most, back to their way too`)
for (const stood of [0, 120]) {
  const late = await drivenPast(60, 0, 0.35, stood)
  check(late.hit && late.pushed < 30, `60 km/h and too late, ${stood ? 'nobody in it' : 'driven'}: it hits them, and does not push them along first (${late.pushed.toFixed(0)} cells/s)`)
}

if (failures.length) {
  console.error(`\nped-yield-car: ${failures.length} FAILED:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\nped-yield-car: ok')
