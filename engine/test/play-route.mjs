// A named street driven as a player drives it, for test/play-gate.mjs `--route <name>` (#2504). The player stands on the
// street beside a car, gets in with F, and drives the line from rest in the game's own chase camera, among the street's
// own traffic: no scenario, no police, no staged cars, no launch, no teleport when stuck. The driver holds the keys a
// player holds (W, A, S, D) and steers round what is in front of it. A run that does not reach the end of the line says
// so and is void: its frames are not that street's.
//
// The line is steered from where the car is, so two builds get the same route and rules, not the same key times.
//
//   node test/play-route.mjs    the checks of the parts that need no page
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The lines, in world metres (x east, z south). `at` is what the picture and the numbers are named by. */
export const ROUTES = Object.freeze({
  clay: { at: 'Clay St east from Powell by Stockton to Grant', line: [[51984.6, 66892.3], [52128.9, 66868.4], [52269.3, 66845.2]] },
  columbus: { at: 'Columbus Ave south-east from (52125, 66340)', line: [[52125, 66340], [52331.3, 66543.8]] },
})

/** Where the car is put (metres along the line) and how near the end of it counts as there. */
export const ROUTE_START_M = 8, ROUTE_END_M = 8
/** The route run's own page switches: no intro, no first view, no map drop; on foot at the line's start. */
export function routeQuery(route, { hour, rain, query = '' }) {
  const [[x, z], [x1, z1]] = route.line
  const yaw = Math.round(Math.atan2(x1 - x, -(z1 - z)) * 1800 / Math.PI) / 10
  const own = new URLSearchParams({ at: `${x},120,${z}`, look: `${yaw},0`, walk: '1', first: '0', arrival: '0', hour: String(hour), rain: String(rain) })
  for (const [k, v] of new URLSearchParams(query)) own.set(k, v)
  return own.toString()
}

/** The driver's arithmetic. One function with nothing from outside it, so that its text can be run in the page. */
export function routeMath() {
  const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))
  const lengthOf = (line) => { let n = 0; for (let i = 1; i < line.length; i++) n += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]); return n }
  /** The nearest place on the line: how far along (m), how far to its right (m), and which way the line goes there. */
  const along = (line, x, z) => {
    let best = null, before = 0
    for (let i = 1; i < line.length; i++) {
      const [ax, az] = line[i - 1], dx = line[i][0] - ax, dz = line[i][1] - az, len = Math.hypot(dx, dz)
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (len * len)))
      const off = Math.hypot(x - ax - dx * t, z - az - dz * t)
      if (!best || off < best.off) best = { s: before + len * t, off, right: ((z - az) * dx - (x - ax) * dz) / len, heading: Math.atan2(dz, dx) }
      before += len
    }
    return best
  }
  /** The place `s` metres along and `right` metres to the right of the line (past its end, straight on). */
  const pointAt = (line, s, right = 0) => {
    let left = s
    for (let i = 1; i < line.length; i++) {
      const [ax, az] = line[i - 1], dx = line[i][0] - ax, dz = line[i][1] - az, len = Math.hypot(dx, dz)
      if (left <= len || i === line.length - 1) return [ax + dx / len * left - dz / len * right, az + dz / len * left + dx / len * right]
      left -= len
    }
    return line[line.length - 1]
  }
  /**
   * Which side to pass on. `clear` is how far each lane is open ahead (m), keyed by its place right of the line. The lane it
   * is in is kept while it is open for `needM`; else the most open one, the nearer of two alike.
   */
  const laneFor = (now, clear, needM) => {
    const lanes = Object.keys(clear).map(Number)
    const mine = lanes.reduce((a, b) => (Math.abs(b - now) < Math.abs(a - now) ? b : a))
    if (clear[mine] >= needM) return { lane: mine, open: clear[mine] }
    const lane = lanes.reduce((a, b) => (clear[b] > clear[a] + 2 || (Math.abs(clear[b] - clear[a]) <= 2 && Math.abs(b - now) < Math.abs(a - now)) ? b : a))
    return { lane, open: clear[lane] }
  }
  /** The keys for this moment: `err` is how far right the car must turn (radians), `open` the way ahead (m). */
  const keysFor = ({ err, kmh, wantKmh, open }) => {
    const stopM = 5 + (kmh / 3.6) ** 2 / (2 * 5)
    const brake = kmh > 4 && open < stopM
    return { go: !brake && open > 4 && kmh < (Math.abs(err) > 0.5 ? Math.min(20, wantKmh) : wantKmh), brake, turn: err > 0.05 ? 1 : err < -0.05 ? -1 : 0 }
  }
  return { wrap, lengthOf, along, pointAt, laneFor, keysFor }
}

/** Runs in the page (its text is sent there): holds the keys until the end of the line, or until `stop()`. */
function pageDriver({ line, wantKmh, endM }, math) {
  const e = globalThis.engine, total = math.lengthOf(line), LANES = [-3, 0, 3]
  const st = { arrivedAtS: null, reachedM: 0, distM: 0, maxKmh: 0, speedSum: 0, speedN: 0, reversals: 0, blockedS: 0, offLineM: 0, driverMs: 0, driverWorstMs: 0, leftCar: false, insideCamera: 0, rain: [e.rain, e.rain], track: [], error: null }
  const began = performance.now()
  let last = began, lane = 0, was = null, stuckS = 0, backUntil = 0, trackAt = -Infinity, carsAt = -Infinity
  const held = {}
  const hold = (key, on) => { if (Boolean(held[key]) !== on) { held[key] = on; e.input.hold(key, on) } }
  const letGo = () => { for (const k of ['KeyW', 'KeyA', 'KeyS', 'KeyD']) hold(k, false) }
  const step = (now) => {
    const dt = Math.min(0.2, (now - last) / 1000); last = now
    const car = e.alive.riding, w = car?.alive ? e.alive.where(car) : null
    if (!w) { letGo(); st.leftCar = true; return }
    const x = w.at[0] / 10, z = w.at[2] / 10, kmh = Math.abs(e.alive.telemetry?.kmh ?? 0), on = math.along(line, x, z)
    if (was) st.distM += Math.hypot(x - was[0], z - was[1])
    was = [x, z]
    st.maxKmh = Math.max(st.maxKmh, kmh); st.speedSum += kmh; st.speedN++
    st.reachedM = Math.max(st.reachedM, on.s); st.offLineM = Math.max(st.offLineM, on.off)
    if (e.alive.inside) st.insideCamera++
    const s = (now - began) / 1000
    if (now - trackAt >= 1000) {
      trackAt = now
      const row = { s: Math.round(s * 10) / 10, x: Math.round(x * 10) / 10, z: Math.round(z * 10) / 10, m: Math.round(on.s), kmh: Math.round(kmh), people: e.street?.people?.length ?? null, world: { ready: e.world.stats.ready, wanted: e.world.stats.wanted, stale: e.world.stats.stale, flying: e.world.stats.flying, made: e.world.stats.made } }
      // (The cars within 100 m, every other second: the list is made anew each time it is asked for.)
      if (now - carsAt >= 2000) { carsAt = now; const cars = e.street?.nearCars?.(w.at, 1000) ?? null; if (cars) { row.cars = cars.length; row.awake = cars.filter((c) => c.living).length } }
      st.track.push(row)
    }
    if (on.s >= total - endM && st.arrivedAtS === null) { st.arrivedAtS = s; letGo(); hold('KeyS', true) }
    if (st.arrivedAtS !== null) { if (kmh < 3) letGo(); return }
    const heading = Math.atan2(w.front[2], w.front[0])
    // A player's way out of a jam: back off with the wheel turned away, then on. Never lifted out.
    if (now < backUntil) { hold('KeyW', false); hold('KeyS', true); const away = math.wrap(on.heading - heading) >= 0; hold('KeyA', away); hold('KeyD', !away); return }
    // The way ahead in each lane, from the car's nose: the street's cars, as a bullet would find them.
    const reach = 60 + kmh * 2, clear = {}
    for (const right of LANES) {
      const [tx, tz] = math.pointAt(line, on.s + 22, right), dx = tx - x, dz = tz - z, n = Math.hypot(dx, dz) || 1
      const slope = (e.ground(tx, tz) - e.ground(x, z)) / n, u = Math.hypot(1, slope)
      const from = [w.at[0] + w.front[0] * 24, (e.ground(x, z) + 0.8) * 10, w.at[2] + w.front[2] * 24]
      const hit = e.street?.raycast?.(from, [dx / n / u, slope / u, dz / n / u], reach * 10)
      clear[right] = hit ? hit.dist / 10 : reach
    }
    const pick = math.laneFor(lane, clear, 14 + kmh * 0.5)
    lane = pick.lane
    const [tx, tz] = math.pointAt(line, on.s + 9 + kmh * 0.14, lane)
    const err = math.wrap(Math.atan2(tz - z, tx - x) - heading), keys = math.keysFor({ err, kmh, wantKmh, open: pick.open })
    hold('KeyW', keys.go); hold('KeyS', keys.brake); hold('KeyA', keys.turn < 0); hold('KeyD', keys.turn > 0)
    if (kmh < 4 && s > 2) { stuckS += dt; st.blockedS += dt } else stuckS = 0
    if (stuckS > 2.5) { stuckS = 0; st.reversals++; backUntil = now + 1100 }
  }
  const timer = setInterval(() => {
    const t0 = performance.now()
    try { step(t0) } catch (error) { st.error ??= String(error?.message ?? error); letGo() } finally {
      const took = performance.now() - t0
      st.driverMs += took; if (took > st.driverWorstMs) st.driverWorstMs = took
    }
  }, 50)
  globalThis.__routeDrive = { st, stop() { clearInterval(timer); letGo(); st.rain[1] = e.rain; return { ...st, totalM: total } } }
}

/**
 * Puts the player on the street beside a car at the line's start and has them get in with F. The street's traffic is
 * the realm's own, begun from `seed`. The car is the garage's (`carSummon`), the one the night chase has, so the two
 * runs differ by the street and not by the car.
 */
export async function setupRoute(page, route, { seed = 1, model = 'polygon', hour, rain } = {}) {
  const began = Date.now()
  const math = routeMath(), [x, z] = math.pointAt(route.line, ROUTE_START_M), heading = math.along(route.line, x, z).heading
  await page.evaluate(({ x, z, heading, seed, hour, rain }) => {
    const e = globalThis.engine
    // (The address asks for them too, but the page's own weather can move the rain after it has read the address.)
    if (hour !== undefined) e.hour = hour
    if (rain !== undefined) e.rain = rain
    // (With no arrival and no first view the page opens on its settings, which hold the game still: put away as Resume does.)
    e.realmControls?.fold?.(true)
    if (e.street) e.street.rng = (seed * 2654435761) >>> 0 || 1
    // (On foot the body has the eye: the pose is the page's to set only once the body is let go.)
    e.me.walk(false)
    Object.assign(e.pose, { x, z, y: e.ground(x, z) + 3, yaw: heading + Math.PI / 2, pitch: -0.05 })
    e.street?.warmAt?.(x * 10, z * 10)
  }, { x, z, heading, seed, hour, rain })
  await page.waitForFunction(([x, z]) => {
    const e = globalThis.engine, s = e.world.stats
    return (document.getElementById('loading')?.classList.contains('done') ?? true) && s.ready > 0 && s.wanted === 0 && s.stale === 0 && e.ground(x, z) > -2 && (e.street?.roads?.(x * 10, z * 10, 2600)?.length ?? 0) > 0
  }, [x, z], { timeout: 90_000 })
  // The line must lie on this build's streets: a place moved or misread would measure something else under its name.
  const offRoad = await page.evaluate((line) => {
    const e = globalThis.engine, far = []
    for (const [px, pz] of line) {
      let near = Infinity
      for (const r of e.street.roads(px * 10, pz * 10, 600) ?? []) for (let i = 0; i + 3 < r.line.length; i += 2) {
        const ax = r.line[i] / 10, az = r.line[i + 1] / 10, dx = r.line[i + 2] / 10 - ax, dz = r.line[i + 3] / 10 - az
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / (dx * dx + dz * dz || 1)))
        near = Math.min(near, Math.hypot(px - ax - dx * t, pz - az - dz * t))
      }
      far.push(Math.round(near * 10) / 10)
    }
    return far
  }, [[x, z]])
  if (!(offRoad[0] <= 12)) throw new Error(`the route's start is ${offRoad[0]} m from the nearest road of this build`)
  const car = await page.evaluate(async ({ x, z, heading, model }) => {
    const e = globalThis.engine
    const made = await e.carSummon.summon({ model, color: 'Red' })
    if (!made?.alive) return { failed: e.carSummon.failure ?? 'no car came' }
    for (let t = 0; t < 100 && !(e.alive.look(made)?.parts?.length > 0); t++) await new Promise((r) => setTimeout(r, 80))
    const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][made.motor.front] ?? 0, q = own - heading
    e.alive.place(made, [x * 10, e.ground(x, z) * 10 + 5, z * 10], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
    globalThis.__routeCar = made
    await new Promise((r) => setTimeout(r, 1200))
    const w = e.alive.where(made)
    // Beside the driver's door (the car's left), facing it.
    const px = w.at[0] / 10 + w.front[2] * 2.4, pz = w.at[2] / 10 - w.front[0] * 2.4
    Object.assign(e.pose, { x: px, z: pz, y: e.ground(px, pz) + 2.2, yaw: Math.atan2(w.at[0] / 10 - px, -(w.at[2] / 10 - pz)), pitch: -0.1 })
    e.me.walk(true)
    return { model, at: [Math.round(w.at[0]) / 10, Math.round(w.at[2]) / 10] }
  }, { x, z, heading, model })
  if (car.failed) throw new Error(`no car at the route's start: ${car.failed}`)
  await page.waitForFunction(() => globalThis.engine.me.feet && globalThis.engine.alive.near?.id === globalThis.__routeCar.id, null, { timeout: 15_000 }).catch(async () => {
    const seen = await page.evaluate(() => { const e = globalThis.engine; return { on: e.me.on, id: e.me.id, pose: { ...e.pose }, ground: e.ground(e.pose.x, e.pose.z), feet: e.me.feet?.at ?? null, car: e.alive.where(globalThis.__routeCar)?.at ?? null, near: e.alive.near?.id ?? null } })
    throw new Error(`the player could not reach the car at the route's start: ${JSON.stringify(seen)}`)
  })
  await page.keyboard.press('KeyF')
  await page.waitForFunction(() => globalThis.engine.alive.riding?.id === globalThis.__routeCar.id, null, { timeout: 25_000 })
  // Seated and at rest, the camera behind the car, what the move here asked for made: the window opens on play.
  await page.waitForTimeout(2500)
  await page.waitForFunction(() => { const s = globalThis.engine.world.stats; return s.wanted === 0 && s.stale === 0 }, null, { timeout: 60_000 })
  const told = await page.evaluate(() => {
    const e = globalThis.engine
    return { hour: e.hour, rain: e.rain, camera: e.alive.inside ? 'seat' : e.alive.telemetry?.cam ?? null, wanted: e.police?.stars ?? 0, scenario: globalThis.__scenarioDrive ? 'driven' : null }
  })
  return { ok: true, car, ...told, setupMs: Date.now() - began }
}

/** Drives the line; returns what the drive was, `seconds` at most. */
export async function driveRoute(page, route, { seconds, wantKmh = 45 }) {
  await page.evaluate(`(${pageDriver})(${JSON.stringify({ line: route.line, wantKmh, endM: ROUTE_END_M })}, (${routeMath})())`)
  try {
    await page.waitForFunction(() => globalThis.__routeDrive.st.arrivedAtS !== null || globalThis.__routeDrive.st.leftCar || globalThis.__routeDrive.st.error, null, { timeout: seconds * 1000, polling: 250 })
  } catch (error) { if (error?.name !== 'TimeoutError') throw error /* out of time: said by `routeUnproven` */ }
  const st = await page.evaluate(() => globalThis.__routeDrive.stop()), r1 = (n) => Math.round(n * 10) / 10
  const { speedSum, speedN, ...rest } = st
  const [from, to] = st.rain, rainMoved = Math.abs(from - to) > 0.05 ? [from, to] : null
  return { ...rest, rainMoved, arrivedAtS: st.arrivedAtS === null ? null : r1(st.arrivedAtS), reachedM: r1(st.reachedM), totalM: r1(st.totalM), distM: r1(st.distM), maxKmh: r1(st.maxKmh), avgKmh: speedN ? r1(speedSum / speedN) : 0, blockedS: r1(st.blockedS), offLineM: r1(st.offLineM), driverMs: r1(st.driverMs), driverWorstMs: r1(st.driverWorstMs), unsticks: 0 }
}

/** Why a route run is not a measure of its street, or null. */
export function routeUnproven(name, drive) {
  if (!drive) return null
  if (drive.rainMoved) return `the weather changed on the ${name} route (rain ${drive.rainMoved.join(' to ')}): the frames are not of the sky asked for`
  if (drive.error) return `the ${name} route's driver failed: ${drive.error}`
  if (drive.leftCar) return `the car was lost on the ${name} route after ${drive.reachedM} of ${drive.totalM} m: the frames are not a drive of that street`
  if (drive.arrivedAtS === null) return `the car did not finish the ${name} route in the time given (${drive.reachedM} of ${drive.totalM} m, ${drive.blockedS} s held up, ${drive.reversals} reversals): the frames are not a drive of that street`
  return null
}

function selfCheck() {
  const failures = [], check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}`); if (!ok) failures.push(what) }
  const m = routeMath(), near = (a, b, by = 0.05) => Math.abs(a - b) <= by, { clay, columbus } = ROUTES
  check(near(m.lengthOf(clay.line), 288.6, 0.5) && m.lengthOf(columbus.line) >= 280, 'both lines are near 290 m long')
  const q = new URLSearchParams(routeQuery(clay, { hour: 18, rain: 0.4 })), qc = new URLSearchParams(routeQuery(columbus, { hour: 18, rain: 0 }))
  check(near(Number(q.get('look').split(',')[0]), 80.6) && near(Number(qc.get('look').split(',')[0]), 134.6, 0.3), 'Clay looks 80.6 degrees clockwise from north, Columbus 2.35 radians')
  check(q.get('at').startsWith('51984.6,') && q.get('walk') === '1' && q.get('hour') === '18' && q.get('rain') === '0.4' && !q.has('scenario'), 'the page is opened on foot at the start, at the hour asked for, with no scenario')
  check(new URLSearchParams(routeQuery(clay, { hour: 18, rain: 0, query: 'hour=12&street=1' })).get('hour') === '12', 'a switch given in --query wins')
  const [px, pz] = m.pointAt(clay.line, 100, 3), on = m.along(clay.line, px, pz)
  check(near(on.s, 100) && near(on.off, 3) && near(on.right, 3) && pz > m.pointAt(clay.line, 100)[1], 'a place 3 m right of an eastbound line is south of it, and is found again')
  check(m.along(clay.line, ...m.pointAt(clay.line, 250)).s > 249, 'the second block counts on from the first')
  check(m.laneFor(0, { '-3': 60, 0: 60, 3: 60 }, 20).lane === 0, 'an open lane is kept')
  check(m.laneFor(0, { '-3': 12, 0: 9, 3: 55 }, 20).lane === 3 && m.laneFor(3, { '-3': 60, 0: 60, 3: 8 }, 20).lane === 0, 'a blocked one is left for the most open, the nearer of two alike')
  check(m.keysFor({ err: 0.3, kmh: 20, wantKmh: 45, open: 60 }).turn === 1 && m.keysFor({ err: -0.3, kmh: 20, wantKmh: 45, open: 60 }).turn === -1, 'it turns toward the line')
  const shut = m.keysFor({ err: 0, kmh: 40, wantKmh: 45, open: 8 })
  check(shut.brake && !shut.go, 'it brakes for what it cannot pass')
  check(m.keysFor({ err: 0, kmh: 0, wantKmh: 45, open: 60 }).go && !m.keysFor({ err: 0, kmh: 46, wantKmh: 45, open: 60 }).go, 'it pulls away from rest and holds its speed')
  // The page gets the arithmetic as text: it must need nothing from this file.
  const alone = new Function(`return (${routeMath})()`)()
  check(alone.along([[0, 0], [10, 0]], 4, 1).s === 4, 'the arithmetic runs from its own text, as the page runs it')
  const done = { arrivedAtS: 25, reachedM: 280, totalM: 288.6, blockedS: 0, reversals: 0 }
  check(/weather changed/.test(routeUnproven('clay', { ...done, rainMoved: [0.4, 1] }) ?? ''), 'nor is one whose weather moved under it')
  check(routeUnproven('clay', done) === null && /did not finish/.test(routeUnproven('clay', { ...done, arrivedAtS: null, reachedM: 90 }) ?? '') && /lost/.test(routeUnproven('clay', { ...done, leftCar: true }) ?? ''), 'an unfinished drive, or a lost car, is not a drive of the street')
  if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
  console.log('play-route: ok')
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) selfCheck()
