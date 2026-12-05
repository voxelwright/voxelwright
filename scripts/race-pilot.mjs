// The race pilot (#704): drives the player's car through a race with no human, for scripts/frame-pace.mjs --race.
//
// The line is the racer's route through every gate (features/racing.ts `racingLine`: `gateNodes` and the router's
// 'racer' routes, the way the rivals are sent), x, z cells on the junction graph's road points. The driving is
// test/scenarios.mjs's driver on that line instead of a road it picks: a point some metres ahead on the line, the
// heading error to it turned into A / D held by an accumulator (binary keys, so it pulses), W held, S to slow for what
// the line does ahead, Shift (the boost, and the race's nitrous) on the straights. Near the next gate it aims at the
// gate's middle. Stopped for two seconds it backs off, the wheel turned to swing its nose back to the line, and counts that as a recovery: it
// never moves the car by hand, so a finish is a drive.
//
// `installRacePilot` is evaluated in the page (no imports, nothing of Node); `courseDistanceM` runs in Node on a report.

/** Page side: starts the pilot on `engine.features.get('racing')`'s race. Returns an error string or null. */
export function installRacePilot() {
  const e = globalThis.engine, f = e.features.get('racing')
  if (globalThis.__racePilot) globalThis.__racePilot.stop()
  const line = f.racingLine()
  if (!line || !f.race) return f.race ? 'no racing line: the junction graph is not loaded or a gate is off it' : 'no race'
  const n = line.length / 2
  const cum = new Float64Array(n)
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(line[2 * i] - line[2 * i - 2], line[2 * i + 1] - line[2 * i - 1])
  const course = f.race.course, gates = []
  for (let lap = 0; lap < course.laps; lap++) gates.push(...course.checkpoints, course.finish)
  const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))
  /** The point `s` cells along the line, and the line's heading there. */
  const at = (s, out) => {
    let i = 0, j = n - 1
    if (s <= 0) i = 0
    else if (s >= cum[n - 1]) i = n - 2
    else { while (j - i > 1) { const m = (i + j) >> 1; if (cum[m] <= s) i = m; else j = m } }
    const ax = line[2 * i], az = line[2 * i + 1], bx = line[2 * i + 2], bz = line[2 * i + 3], seg = cum[i + 1] - cum[i] || 1
    const u = Math.max(0, Math.min(1, (s - cum[i]) / seg))
    out[0] = ax + (bx - ax) * u; out[1] = az + (bz - az) * u; out[2] = Math.atan2(bz - az, bx - ax)
    return out
  }
  const P = [0, 0, 0], Q = [0, 0, 0]
  const st = {
    running: true, error: null, idx: 0, s: 0, taken: 0, total: gates.length, standingsAt: 0,
    steerAccum: 0, steering: 0, gas: false, brake: false, boost: false,
    stuckS: 0, backUntil: 0, backDir: 1, recoveries: 0, lastBackS: -1e9, groundKmh: 30, offLineMaxM: 0, brakingS: 0, boostingS: 0, drivenS: 0, lastErr: 0,
    lastTick: performance.now(), distM: 0, lastPos: null, maxKmh: 0, kmhSum: 0, kmhN: 0, gateAtS: [],
  }
  const hold = (code, on) => e.input.hold(code, on)
  const setSteer = (d) => { if (d === st.steering) return; if (st.steering) hold(st.steering > 0 ? 'KeyD' : 'KeyA', false); if (d) hold(d > 0 ? 'KeyD' : 'KeyA', true); st.steering = d }
  const setGas = (on) => { if (on !== st.gas) { hold('KeyW', on); st.gas = on } }
  const setBrake = (on) => { if (on !== st.brake) { hold('KeyS', on); st.brake = on } }
  const setBoost = (on) => { if (on !== st.boost) { hold('ShiftLeft', on); st.boost = on } }
  const release = () => { setSteer(0); setGas(false); setBrake(false); setBoost(false) }
  const raceStart = performance.now()

  const tick = () => {
    if (!st.running) return
    const now = performance.now(), dt = Math.min(0.2, Math.max(0.01, (now - st.lastTick) / 1000))
    st.lastTick = now
    const race = f.race
    if (!race || f.state !== 'racing') { release(); return }
    const car = e.alive?.riding, w = car && e.alive.where(car)
    if (!w) { release(); return }
    const cx = w.at[0], cz = w.at[2], heading = Math.atan2(w.front[2], w.front[0])
    const kmh = Math.abs(e.alive.telemetry?.kmh ?? 0)
    st.maxKmh = Math.max(st.maxKmh, kmh); st.kmhSum += kmh; st.kmhN++
    // Ground speed from where the car is, not the telemetry's (which reads the wheels: spinning against a wall it is not 0).
    let ground = kmh
    if (st.lastPos) { const d = Math.hypot(cx - st.lastPos[0], cz - st.lastPos[1]) / 10; if (d < 60) { st.distM += d; ground = (d / dt) * 3.6 } }
    st.lastPos = [cx, cz]
    st.groundKmh += (ground - st.groundKmh) * Math.min(1, dt * 4)
    // Gates taken, from the race's standings (a new list each time, so four times a second).
    if (now - st.standingsAt > 250) {
      st.standingsAt = now
      const me = race.standings().find((r) => r.racerId === 'player')
      if (me && me.taken > st.taken) { for (let k = st.taken; k < me.taken; k++) st.gateAtS.push(Math.round((now - raceStart) / 100) / 10); st.taken = me.taken }
    }
    // Where on the line: the nearest segment a little behind to well ahead of the last (the line may pass near itself).
    let best = Infinity, bestS = st.s
    for (let i = Math.max(0, st.idx - 4); i < Math.min(n - 1, st.idx + 60); i++) {
      const ax = line[2 * i], az = line[2 * i + 1], dx = line[2 * i + 2] - ax, dz = line[2 * i + 3] - az, l2 = dx * dx + dz * dz || 1
      const u = Math.max(0, Math.min(1, ((cx - ax) * dx + (cz - az) * dz) / l2))
      const d = Math.hypot(ax + dx * u - cx, az + dz * u - cz)
      if (d < best) { best = d; bestS = cum[i] + u * Math.sqrt(l2); st.idx = i }
    }
    st.s = bestS
    st.offLineMaxM = Math.max(st.offLineMaxM, best / 10)

    // Backing off a wall or a car: in reverse the wheel turned away from the line swings the nose back to it. Stuck
    // again within 15 m of the last time, it backs further with the wheel the other way.
    st.drivenS += dt
    if (now < st.backUntil) { setGas(false); setBoost(false); setBrake(true); setSteer(st.backDir); return }
    if (st.groundKmh < 6) {
      st.stuckS += dt
      if (st.stuckS > 2) {
        const again = st.s - st.lastBackS < 150
        st.stuckS = 0; st.recoveries++; st.lastBackS = st.s
        st.backDir = again ? -st.backDir : st.lastErr > 0 ? -1 : 1
        st.backUntil = now + (again ? 3000 : 1800)
        setBrake(false); return
      }
    } else st.stuckS = Math.max(0, st.stuckS - dt * 2)

    // Aim: a point ahead on the line (further the faster), or the next gate's middle once it is close.
    const look = (14 + kmh * 0.3) * 10
    at(st.s + look, P)
    let tx = P[0], tz = P[1]
    const gate = gates[st.taken]
    if (gate) {
      const gx = gate.at[0] * 10, gz = gate.at[1] * 10, dg = Math.hypot(gx - cx, gz - cz)
      if (dg < 450 && Math.cos(wrap(Math.atan2(gz - cz, gx - cx) - heading)) > 0.2) { tx = gx; tz = gz }
    }
    const err = wrap(Math.atan2(tz - cz, tx - cx) - heading)
    st.lastErr = err
    // How hard the line turns over the stretch the car needs to slow for: the speed it may carry into it.
    const reach = (30 + kmh * 0.9) * 10
    at(st.s, Q)
    let turn = 0
    for (let k = 40; k <= reach; k += 40) { at(st.s + k, P); turn = Math.max(turn, Math.abs(wrap(P[2] - Q[2]))) }
    const want = turn > 1.2 ? 45 : turn > 0.7 ? 65 : turn > 0.35 ? 95 : 150
    const aim = Math.abs(err)
    if (kmh > want + 10) { setGas(false); setBoost(false); setBrake(true); st.brakingS += dt }
    else { setBrake(false); setGas(true); setBoost(kmh < want && aim < 0.35); if (st.boost) st.boostingS += dt }
    st.steerAccum += Math.max(-1, Math.min(1, err * 2.8))
    if (st.steerAccum > 0.42) { st.steerAccum -= 1; setSteer(1) }
    else if (st.steerAccum < -0.42) { st.steerAccum += 1; setSteer(-1) }
    else setSteer(0)
  }
  const timer = setInterval(() => { try { tick() } catch (err) { st.error = String(err?.stack ?? err); st.running = false; clearInterval(timer); release() } }, 50)
  const status = () => ({
    error: st.error, taken: st.taken, total: st.total, lineM: Math.round(cum[n - 1] / 10), alongM: Math.round(st.s / 10),
    distM: Math.round(st.distM), maxKmh: Math.round(st.maxKmh), avgKmh: st.kmhN ? Math.round(st.kmhSum / st.kmhN) : 0,
    recoveries: st.recoveries, offLineMaxM: Math.round(st.offLineMaxM), gateAtS: st.gateAtS.slice(),
    brakingPct: st.drivenS ? Math.round((100 * st.brakingS) / st.drivenS) : 0, boostingPct: st.drivenS ? Math.round((100 * st.boostingS) / st.drivenS) : 0,
  })
  globalThis.__racePilot = {
    line: Array.from(line),
    status,
    stop() { st.running = false; clearInterval(timer); release(); return status() },
  }
  return null
}

/**
 * Metres along `line` (x, z cells, as `racingLine`) of the point on it nearest [x, z] metres, and how far off it that
 * point is. The course distance a hitch is placed at.
 */
export function courseDistanceM(line, xM, zM) {
  const x = xM * 10, z = zM * 10
  let best = Infinity, along = 0, acc = 0
  for (let i = 0; i + 3 < line.length; i += 2) {
    const ax = line[i], az = line[i + 1], dx = line[i + 2] - ax, dz = line[i + 3] - az, l2 = dx * dx + dz * dz, l = Math.sqrt(l2)
    const u = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)) : 0
    const d = Math.hypot(ax + dx * u - x, az + dz * u - z)
    if (d < best) { best = d; along = acc + u * l }
    acc += l
  }
  return { alongM: Math.round(along) / 10, offM: Math.round(best) / 10 }
}
