// The race pilot (#704): drives the player's car through a race with no human, for scripts/frame-pace.ts --race.
//
// The line is the racer's route through every gate (features/racing.ts `racingLine`: `gateNodes` and the router's
// 'racer' routes, the way the rivals are sent), x, z cells on the junction graph's road points. The driving is
// test/scenarios.mjs's driver on that line instead of a road it picks: a point some metres ahead on the line, the
// heading error to it turned into A / D held by an accumulator (binary keys, so it pulses), W held, S to slow for what
// the line does ahead, Shift (the boost, and the race's nitrous) on the straights. Near the next gate it aims at the
// gate's middle. It passes slower traffic on asphalt or follows at a gap. Wedged for two seconds, it reverses
// straight before swinging its nose back to the line and counts that as a recovery. It
// never moves the car by hand, so a finish is a drive.
//
// The line is the street graph's, and the world's walls are not drawn from it: through the Broadway Tunnel it is one
// straight 375 m chord that starts in the rock north of the bore and ends against the pier, and at 2,044 m it runs
// 0.2 m from the walkway's kerb for the car's right side (#704, Ally's QA pass 3: 5 wrecks in 6 passes). So wherever it
// aims, the pilot reads the corridor between there and the car (`corridorShift`): at three points along the way, the
// cells beside it from 0.3 to 0.6 m over the road (over a kerb a car rides up, under its body) out to 10 m each side.
// It moves the aim the least that keeps the car's sides `CLEAR` from what is there at every one of them, or to the
// middle where the corridor is narrower than that. With nothing within 10 m (an open street) it aims where it did.
//
// `status().events` lists what happened to the car where (x, z metres, metres along the line, km/h): `wreck`, a race
// reset of a wreck (features/racing.ts `wrecked`); `strike`, a blow the core told (living.ts `struck`) at `hitKmh`,
// the speed it closed on what it met, and `with`, the thing it met (0: the world); `recovery`, a backing-off. scripts/frame-pace.ts keeps them in its report.
//
// `installRacePilot` is evaluated in the page (no imports, nothing of Node); `courseDistanceM` runs in Node on a report.

import type { RacingFeature } from '../engine/page/features/racing.ts'
import type { Gate } from '../engine/page/racing/courses.ts'
import type { Street } from '../engine/page/street-api.ts'
import type { ToolsSurface } from '../games/voxels-world/places/sf/main/tools-surface.ts'

/** What the pilot uses of the page's `engine` (scripts/typescript/page-globals.ts `PageEngine`), in a race: the street and racing are up. */
interface RaceEngine extends Pick<ToolsSurface, 'alive' | 'input' | 'kind' | 'top'> {
  readonly street: Street
  readonly features: { get(id: 'racing'): RacingFeature }
}
/** Something that happened to the car: where (metres), how far along the line, and how fast it went. */
export interface PilotEvent {
  kind: string
  x: number
  z: number
  alongM: number
  kmh: number
  /** Of a strike: the speed it closed at, and the id of the thing it met (0 is the world). */
  hitKmh?: number
  with?: number
}
/** How the drive goes. Distances are metres, times seconds. */
export interface PilotStatus {
  error: string | null
  /** Gates taken, of how many. */
  taken: number
  total: number
  lineM: number
  alongM: number
  distM: number
  maxKmh: number
  avgKmh: number
  recoveries: number
  under1MpsS: number
  offLineMaxM: number
  /** When each gate was taken. */
  gateAtS: number[]
  brakingPct: number
  boostingPct: number
  shiftedPct: number
  maxShiftM: number
  events: PilotEvent[]
}
export interface RacePilot {
  /** x, z cells, as `racingLine`. */
  line: number[]
  status(): PilotStatus
  stop(): PilotStatus
}
declare global {
  /** The running pilot, once `installRacePilot` has started one. */
  var __racePilot: RacePilot | undefined
}

/** The side of the line to pass on, cells off it. */
type PassSide = 30 | -30
/** What the cars ahead ask for: to pass (as far as `end`, cells on), or to keep the line, and there perhaps to brake, follow or wait. */
type Traffic =
  | { side: PassSide; end: number; brake?: undefined; follow?: undefined; waiting?: undefined }
  | { side: 0; end?: undefined; brake?: boolean; follow?: true; waiting?: boolean | null }

/** Page side: starts the pilot on `engine.features.get('racing')`'s race. Returns an error string or null. */
export function installRacePilot(): string | null {
  // It runs in a page that has a race. This file is checked with Node's globals, which have no `engine`.
  const e = (globalThis as unknown as { engine: RaceEngine }).engine, f = e.features.get('racing')
  if (globalThis.__racePilot) globalThis.__racePilot.stop()
  const line = f.racingLine()
  if (!line || !f.race) return f.race ? 'no racing line: the junction graph is not loaded or a gate is off it' : 'no race'
  const n = line.length / 2
  const cum = new Float64Array(n)
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.hypot(line[2 * i] - line[2 * i - 2], line[2 * i + 1] - line[2 * i - 1])
  const course = f.race.course, gates: Gate[] = []
  for (let lap = 0; lap < course.laps; lap++) gates.push(...course.checkpoints, course.finish)
  const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))
  /** The point `s` cells along the line, and the line's heading there. */
  const at = (s: number, out: number[]) => {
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

  // The corridor (see the top of the file). All in cells: 10 = 1 m.
  /** How far the car's sides keep from a wall or a kerb it would not ride over, where the corridor has room: 1.5 m. */
  const CLEAR = 15
  /** Half a race car's width: the K3's and the coupes' 2 m, near enough. */
  const HALF_WIDE = 10
  /** How far each side of the way the corridor is read (10 m: a bore and its walkway, a street to its fronts), in steps. */
  const SIDE_READ = 100, SIDE_STEP = 2
  /** The band over the road a wall is looked for in, cells from the first open one: 0.3 to 0.6 m, under a car's body and
   * over a 0.2 m kerb it rides up. The tunnel's walkway (0.5 m) is in it. */
  const BAND_LO = 3, BAND_HI = 6
  /** A drop beside the road deeper than this is a wall too: off it the car falls. */
  const DROP = 6
  /** The most the aim is moved (15 m): past that the line is somewhere else and the gate or the recovery has it. */
  const SHIFT_MOST = 150
  /** The longest the pilot waits behind a stopped car before it backs off as from a wall (s). */
  const WAIT_MOST = 6
  const solid = typeof e.kind === 'function' ? (x: number, y: number, z: number) => e.kind(x, y, z) !== 0 : () => false
  /** The first open cell over solid ground in the column (x, z) nearest the height `y`, within `span` of it: the road,
   * not the top of the wall or the rock over a bore. */
  const roadAt = (x: number, z: number, y: number, span: number) => {
    for (let d = 0; d <= span; d++) {
      for (const k of d ? [y + d, y - d] : [y]) if (solid(x, k - 1, z) && !solid(x, k, z)) return k
    }
    return null
  }
  /**
   * How far right of the way from the car (cx, cz) to the aim (tx, tz) to move the aim so the car keeps its sides
   * CLEAR of the corridor's walls at a third, two thirds and all of the way there, the nearer first. 0 with nothing
   * in reach. `carRoad`: the first open cell under the car.
   */
  const corridorShift = (cx: number, cz: number, tx: number, tz: number, carRoad: number | null) => {
    const dx = tx - cx, dz = tz - cz, len = Math.hypot(dx, dz)
    if (len < 20 || carRoad === null) return 0
    const nx = -dz / len, nz = dx / len // right of the way
    let lo = -Infinity, hi = Infinity
    for (const f of [1 / 3, 2 / 3, 1]) {
      const px = cx + dx * f, pz = cz + dz * f
      const at = (u: number) => [Math.round(px + nx * u), Math.round(pz + nz * u)]
      // The road here: under the way, or beside it where the way is in the rock (allowing a steep street's rise).
      const span = 12 + Math.ceil(len * f * 0.35)
      let road: number | null = null
      for (let u = 0; u <= SIDE_READ && road === null; u += 10) {
        for (const sgn of u ? [1, -1] : [1]) if (road === null) { const [x, z] = at(u * sgn); road = roadAt(x, z, carRoad, span) }
      }
      if (road === null) continue
      const blocked = (u: number) => {
        const [x, z] = at(u)
        for (let y = road + BAND_LO; y < road + BAND_HI; y++) if (solid(x, y, z)) return true
        for (let y = road - 1; y >= road - DROP; y--) if (solid(x, y, z)) return false
        return true
      }
      // The open run nearest the way: from it out to what blocks each side, or the nearest open run beside it.
      let open: number | null = null
      for (let d = 0; d <= SIDE_READ && open === null; d += SIDE_STEP) {
        if (!blocked(d)) open = d
        else if (d && !blocked(-d)) open = -d
      }
      if (open === null) continue
      let a = open, b = open
      while (a > -SIDE_READ && !blocked(a - SIDE_STEP)) a -= SIDE_STEP
      while (b < SIDE_READ && !blocked(b + SIDE_STEP)) b += SIDE_STEP
      const room = HALF_WIDE + CLEAR
      let sLo = a <= -SIDE_READ ? -Infinity : a + room, sHi = b >= SIDE_READ ? Infinity : b - room
      // Narrower than the car and its clearance both sides: its middle.
      if (sLo > sHi) sLo = sHi = (a + b) / 2
      // Where the car goes a fraction f of the way, it is moved f of what the aim is.
      const nLo = Math.max(lo, sLo / f), nHi = Math.min(hi, sHi / f)
      // The nearer points come first: a farther one that asks what they cannot both have is not heard.
      if (nLo > nHi) break
      lo = nLo; hi = nHi
    }
    return Math.max(-SHIFT_MOST, Math.min(SHIFT_MOST, Math.max(lo, Math.min(hi, 0))))
  }

  const st = {
    running: true, error: null as string | null, idx: 0, s: 0, taken: 0, total: gates.length, standingsAt: 0,
    steerAccum: 0, steering: 0, gas: false, brake: false, boost: false,
    under1MpsS: 0, waitS: 0, passSide: 0 as PassSide | 0, straightBack: null as { x: number; z: number; heading: number; deadline: number; swingMs: number } | null, stuckS: 0, backUntil: 0, backDir: 1, recoveries: 0, lastBackS: -1e9, groundKmh: 30, offLineMaxM: 0, brakingS: 0, boostingS: 0, drivenS: 0, lastErr: 0,
    lastTick: performance.now(), distM: 0, lastPos: null as [x: number, z: number] | null, maxKmh: 0, kmhSum: 0, kmhN: 0, gateAtS: [] as number[],
    shiftedS: 0, maxShiftM: 0, events: [] as PilotEvent[], wasWrecked: false, seenStruck: new WeakSet<object>(),
  }
  /** Notes what happened to the car where (`status().events`), the first 400. */
  const note = (kind: string, cx: number, cz: number, kmh: number, more?: Pick<PilotEvent, 'hitKmh' | 'with'>) => {
    if (st.events.length < 400) st.events.push({ kind, x: Math.round(cx) / 10, z: Math.round(cz) / 10, alongM: Math.round(st.s / 10), kmh: Math.round(kmh), ...more })
  }
  const hold = (code: string, on: boolean) => e.input.hold(code, on)
  const setSteer = (d: number) => { if (d === st.steering) return; if (st.steering) hold(st.steering > 0 ? 'KeyD' : 'KeyA', false); if (d) hold(d > 0 ? 'KeyD' : 'KeyA', true); st.steering = d }
  const setGas = (on: boolean) => { if (on !== st.gas) { hold('KeyW', on); st.gas = on } }
  const setBrake = (on: boolean) => { if (on !== st.brake) { hold('KeyS', on); st.brake = on } }
  const setBoost = (on: boolean) => { if (on !== st.boost) { hold('ShiftLeft', on); st.boost = on } }
  const release = () => { setSteer(0); setGas(false); setBrake(false); setBoost(false) }
  const raceStart = performance.now()

  // Project nearby vehicle centres onto the local racing line, including bends. All distances here are cells.
  const trafficAhead = (cx: number, cz: number, speed: number): Traffic => {
    const reach = Math.max(150, 1.5 * speed)
    let left = true, right = true, lead: { ahead: number; clearance: number; speed: number } | null = null, alongside = false
    let first = st.idx
    while (first > 0 && cum[first] > st.s - 120) first--
    for (const other of e.street.snapshot(cx, cz, reach + 100)) {
      let best = Infinity, ahead: number | undefined, side!: number, angle!: number // the three are set together
      for (let i = first; i + 1 < n && cum[i] <= st.s + reach; i++) {
        const len = cum[i + 1] - cum[i]
        if (!len) continue
        const j = 2 * i
        const ux = (line[j + 2] - line[j]) / len, uz = (line[j + 3] - line[j + 1]) / len
        const dx = other.x - line[j], dz = other.z - line[j + 1]
        const along = dx * ux + dz * uz, lateral = dz * ux - dx * uz
        const projected = Math.max(0, Math.min(len, along))
        const miss = Math.hypot(lateral, along - projected)
        if (miss >= best) continue
        best = miss; ahead = cum[i] + projected - st.s; side = Math.sign(lateral) * miss; angle = Math.atan2(uz, ux)
      }
      const clearance = other.long / 2 + 24 // our nose to their tail, or enough room to merge back
      if (ahead === undefined || ahead < -clearance || ahead > reach || best > 50) continue
      if (Math.abs(side + 30) <= 20) left = false
      if (Math.abs(side - 30) <= 20) right = false
      if (Math.abs(side) > 20) continue
      if (ahead <= 0) { alongside = true; continue }
      if (!lead || ahead < lead.ahead) lead = { ahead, clearance, speed: other.v * Math.cos(other.heading - angle) }
    }
    // Both edges of the passing car must stay on asphalt through the manoeuvre.
    const paved = (offset: number, end: number) => {
      for (let d = 0; ; d = Math.min(end, d + 30)) {
        at(st.s + d, Q)
        for (const edge of [offset - 10, offset + 10]) {
          const x = Math.round(Q[0] - Math.sin(Q[2]) * edge), z = Math.round(Q[1] + Math.cos(Q[2]) * edge)
          if ((e.top(x, z) & 15) !== 6) return false
        }
        if (d === end) return true
      }
    }
    const gap = lead ? lead.ahead - lead.clearance : Infinity
    const waiting = lead && lead.speed < 5 && gap >= 0 && gap <= 20 && speed < 8
    if ((lead && (lead.speed < speed || waiting)) || (alongside && st.passSide)) {
      const end = lead ? lead.ahead + lead.clearance : 50
      const sides: readonly PassSide[] = alongside && st.passSide ? [st.passSide] : st.passSide === 30 ? [30, -30] : [-30, 30]
      for (const side of sides) {
        if ((side < 0 ? left : right) && paved(side, end)) return { side, end }
      }
      if (lead) {
        const closing = Math.max(0, speed - lead.speed)
        // Allow for braking at 7 m/s² before reaching the 0.8 s following gap.
        return { side: 0, brake: gap <= 10 + 0.8 * speed + closing * closing / 140, follow: true, waiting }
      }
    }
    return { side: 0 }
  }

  const tick = () => {
    if (!st.running) return
    const now = performance.now(), dt = Math.min(0.2, Math.max(0.01, (now - st.lastTick) / 1000))
    const elapsed = (now - st.lastTick) / 1000
    st.lastTick = now
    const race = f.race
    if (!race || f.state !== 'racing') { release(); return }
    const car = e.alive?.riding, w = car && e.alive.where(car)
    if (!w) { release(); return }
    const cx = w.at[0], cz = w.at[2], heading = Math.atan2(w.front[2], w.front[0])
    const kmh = Math.abs(e.alive.telemetry?.kmh ?? 0)
    // What happened to the car since the last tick: a wreck the race is holding, and the blows the core told.
    const wrecked = !!f.wrecked
    if (wrecked && !st.wasWrecked) note('wreck', cx, cz, kmh)
    st.wasWrecked = wrecked
    for (const hit of e.alive.struck ?? []) {
      if (st.seenStruck.has(hit)) continue
      st.seenStruck.add(hit)
      if (hit.a === car.id || hit.b === car.id) note('strike', hit.at[0], hit.at[2], kmh, { hitKmh: Math.round(hit.speed * 3.6) / 10, with: hit.a === car.id ? hit.b : hit.a })
    }
    st.maxKmh = Math.max(st.maxKmh, kmh); st.kmhSum += kmh; st.kmhN++
    // Ground speed from where the car is, not the telemetry's (which reads the wheels: spinning against a wall it is not 0).
    let ground = kmh
    if (st.lastPos) { const d = Math.hypot(cx - st.lastPos[0], cz - st.lastPos[1]) / 10; if (d < 60) { st.distM += d; ground = (d / Math.max(0.001, elapsed)) * 3.6 } }
    st.groundKmh += (ground - st.groundKmh) * Math.min(1, dt * 4)
    // Sample the filtered ground speed: a 50 ms pilot tick can fall between two physics updates.
    if (st.lastPos && st.groundKmh < 3.6) st.under1MpsS += elapsed
    st.lastPos = [cx, cz]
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
    if (st.straightBack) {
      const b = st.straightBack
      const backed = (b.x - cx) * Math.cos(b.heading) + (b.z - cz) * Math.sin(b.heading)
      if (backed < 40 && now < b.deadline) { setGas(false); setBoost(false); setBrake(true); setSteer(0); return }
      st.backUntil = now + b.swingMs
      st.straightBack = null
    }
    if (now < st.backUntil) { setGas(false); setBoost(false); setBrake(true); setSteer(st.backDir); return }
    const traffic = trafficAhead(cx, cz, st.groundKmh / 0.36)
    st.passSide = traffic.side
    // Waiting behind a stopped car is not being stuck, for a while: a car that waits for the pilot as the pilot waits
    // for it (a truck held at a light the pilot's car is wedged beside) held one run at 328 m for 565 s.
    if (traffic.waiting && st.waitS < WAIT_MOST) { st.waitS += dt; release(); st.stuckS = 0; return }
    if (!traffic.waiting) st.waitS = 0
    if (st.groundKmh < 6) {
      st.stuckS += dt
      if (st.stuckS > 2) {
        const again = st.s - st.lastBackS < 150
        st.stuckS = 0; st.recoveries++; st.lastBackS = st.s
        note('recovery', cx, cz, kmh)
        st.backDir = again ? -st.backDir : st.lastErr > 0 ? -1 : 1
        st.straightBack = { x: cx, z: cz, heading, deadline: now + 3000, swingMs: again ? 3000 : 1800 }
        st.steerAccum = 0; release(); return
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
    if (traffic.side) {
      at(st.s + Math.min(look, traffic.end, 120), P)
      tx = P[0] - Math.sin(P[2]) * traffic.side
      tz = P[1] + Math.cos(P[2]) * traffic.side
    }
    // Wherever it aims, the car's sides keep clear of the corridor's walls on the way there.
    const shift = corridorShift(cx, cz, tx, tz, roadAt(Math.round(cx), Math.round(cz), Math.round(w.at[1]), 30))
    if (shift) {
      const dx = tx - cx, dz = tz - cz, len = Math.hypot(dx, dz)
      tx -= (dz / len) * shift; tz += (dx / len) * shift
      st.shiftedS += dt; st.maxShiftM = Math.max(st.maxShiftM, Math.abs(shift) / 10)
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
    if (traffic.brake || kmh > want + 10) { setGas(false); setBoost(false); setBrake(true); st.brakingS += dt }
    else { setBrake(false); setGas(true); setBoost(!traffic.follow && !traffic.side && kmh < want && aim < 0.35); if (st.boost) st.boostingS += dt }
    st.steerAccum += Math.max(-1, Math.min(1, err * 2.8))
    if (st.steerAccum > 0.42) { st.steerAccum -= 1; setSteer(1) }
    else if (st.steerAccum < -0.42) { st.steerAccum += 1; setSteer(-1) }
    else setSteer(0)
  }
  const timer = setInterval(() => { try { tick() } catch (err) { st.error = String((err as Error | undefined)?.stack ?? err); st.running = false; clearInterval(timer); release() } }, 50)
  const status = () => ({
    error: st.error, taken: st.taken, total: st.total, lineM: Math.round(cum[n - 1] / 10), alongM: Math.round(st.s / 10),
    distM: Math.round(st.distM), maxKmh: Math.round(st.maxKmh), avgKmh: st.kmhN ? Math.round(st.kmhSum / st.kmhN) : 0,
    recoveries: st.recoveries, under1MpsS: Math.round(st.under1MpsS * 10) / 10, offLineMaxM: Math.round(st.offLineMaxM), gateAtS: st.gateAtS.slice(),
    brakingPct: st.drivenS ? Math.round((100 * st.brakingS) / st.drivenS) : 0, boostingPct: st.drivenS ? Math.round((100 * st.boostingS) / st.drivenS) : 0,
    shiftedPct: st.drivenS ? Math.round((100 * st.shiftedS) / st.drivenS) : 0, maxShiftM: Math.round(st.maxShiftM * 10) / 10, events: st.events.slice(),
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
export function courseDistanceM(line: ArrayLike<number>, xM: number, zM: number): { alongM: number; offM: number } {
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
