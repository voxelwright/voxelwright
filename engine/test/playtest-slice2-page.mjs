// What the Gameplay Slice 2 runner does as the player, in the page (#1924). `inPage` is handed to `page.evaluate`, so
// it takes all it needs as its argument and reads nothing of this module. The unit test drives it against a made-up
// `engine`.

// In the page: `__slice`, what the runner does as the player. Its marks say what it did itself, so that the
// analyzer does not call its own cuts and aims faults. Nothing is marked in the shop: the camera there is under test.

export function inPage({ route, shop }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const frame = () => new Promise((r) => requestAnimationFrame(r))
  const dx = route.to[0] - route.from[0], dz = route.to[1] - route.from[1], length = Math.hypot(dx, dz), ux = dx / length, uz = dz / length
  const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))
  const slice = { marks: [], phases: [], notes: [], track: [], car: null }
  // The drive is over when it stops this near the shop along the street (m); left further than `SET_DOWN_OVER_M` from
  // its door, the player is set down near it.
  const DRIVE_NEAR_M = 30, SET_DOWN_OVER_M = 45
  // The fastest the runner turns the camera (rad/s) and picks a turn up or lets it off (rad/s²). The eye orbits 4.6 m
  // behind the feet on a desk (person.ts `BEHIND`), so an eased turn's bounds keep it under the analyzer's 8 cm jerk on
  // frames of up to 83 ms (a live run's 99th percentile). A walk turns faster, to step round things and get through a
  // door: its bounds hold to 50 ms. Both stay far under the 45 degrees a frame that drops the picture's history
  // (frame-loop.ts `MOTION_CUT.turn`).
  const EASE_MAX = 1.5, EASE_ACCEL = 2.4, TURN_MAX = 2, TURN_ACCEL = 5
  const e = () => globalThis.engine
  const mark = (name, ms, cut = false) => slice.marks.push({ name, from: performance.now() - 20, to: performance.now() + ms, cut })
  const hold = (key, on) => e().input.hold(key, on)
  const release = () => { for (const k of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'Space']) hold(k, false) }
  /** A press of Space. Only the key handler jumps (person.ts), which `hold` never reaches; the held key is what the
   *  probe records. */
  const jump = async () => {
    hold('Space', true)
    e().input.tap('Space')
    await sleep(120)
    hold('Space', false)
  }
  const settled = async (limit = 60_000) => {
    for (const until = performance.now() + limit; performance.now() < until;) {
      const s = e().world.stats
      if (s.wanted === 0 && s.stale === 0) return true
      await sleep(200)
    }
    return false
  }
  /** The way the camera turns to face from one point (cells) to another. */
  const bearing = (fx, fz, tx, tz) => Math.atan2(tx - fx, -(tz - fz))
  const yawTo = (x, z) => bearing(e().pose.x * 10, e().pose.z * 10, x, z)
  // The camera is turned before the engine draws each frame, by that frame's own time: `engine.watch` is called with
  // the time since the last frame before the frame moves the player and draws (frame-loop.ts), as a pointer's move
  // comes. A `requestAnimationFrame` callback of the runner's own runs after the draw, so its turn showed a frame late,
  // sized by the frame before.

  /** Calls `turn(ms)` before every frame the engine draws, with the time since the last, until the returned `off()`.
   *  A paused or covered page calls its watchers too and draws nothing: a turn made then would show as one jump. (A
   *  phone re-fitting its targets takes a counted frame back after its watchers, so the next goes unturned there.) */
  const beforeDrawn = (turn) => {
    let drawn = e().drawnFrames()
    return e().watch((gap) => {
      const n = e().drawnFrames()
      if (n === drawn) return
      drawn = n
      turn(Math.min(100, gap))
    })
  }

  /** How long (ms) a turn of `by` radians takes: at least `ms`, and longer for one that would pass the turn's bounds
   *  (a smoothstep peaks at 1.5 times its mean speed, and at 6 by/T² of acceleration). */
  const turnLasts = (by, ms) => Math.max(ms, (1500 * Math.abs(by)) / EASE_MAX, 1000 * Math.sqrt((6 * Math.abs(by)) / EASE_ACCEL))
  /** Turns the camera as a hand would: eased, never in one frame. */
  const easeTo = async (yaw, pitch, ms) => {
    const from = e().pose.yaw, was = e().pose.pitch, turnBy = wrap(yaw - from), over = turnLasts(turnBy, ms)
    let t = 0
    const off = beforeDrawn((ms) => {
      t = Math.min(over, t + ms)
      const k = t / over, s = k * k * (3 - 2 * k)
      e().pose.yaw = from + turnBy * s
      e().pose.pitch = was + (pitch - was) * s
    })
    try {
      // (An engine that draws nothing turns nothing: it is waited for so long and no longer.)
      for (const until = performance.now() + over * 3 + 5000; t < over && performance.now() < until;) await frame()
      if (t < over) slice.notes.push('a turn of the camera was cut short: the engine drew too few frames')
    } finally { off() }
  }
  const aim = async (yaw, pitch, ms = 700) => {
    mark('aim', turnLasts(wrap(yaw - e().pose.yaw), ms) + 200)
    const marked = slice.marks.at(-1)
    await easeTo(yaw, pitch, ms)
    marked.to = Math.max(marked.to, performance.now() + 200)
  }
  const where = (thing) => e().alive.where(thing)

  /** Where along the route (cells) a point is. */
  const alongOf = (x, z) => (x - route.from[0]) * ux + (z - route.from[1]) * uz
  const pointAt = (s) => [route.from[0] + ux * s, route.from[1] + uz * s]

  /** The shop's fitted room as the page has it (metres), or null while it is unmeasured. */
  const fit = () => e().walkIn?.placementFor(shop.id) ?? null
  /** A point `out` metres out of the shop's door (negative: into the shop) and `aside` metres along its front, in cells. */
  const atDoor = (out, aside = 0) => {
    const p = fit(), x = p?.doorX ?? shop.x, z = p?.doorZ ?? shop.z, nx = p?.nx ?? shop.nx, nz = p?.nz ?? shop.nz
    return [(x + out * nx - aside * nz) * 10, (z + out * nz + aside * nx) * 10]
  }
  /** How far (m) the feet are past the door's plane, into the shop. */
  const depth = () => {
    const p = fit(), at = e().me.feet?.at
    return p && at ? (at[0] / 10 - p.doorX) * -p.nx + (at[2] / 10 - p.doorZ) * -p.nz : null
  }

  // One sample a drawn frame of what the motion probe cannot see (it knows no walk-in shop).
  let sampling = false
  const sample = (now) => {
    if (!sampling) return
    const eng = e(), at = eng.me.feet?.at, p = fit(), s = eng.world.stats
    slice.track.push({
      now, inside: eng.walkIn?.inside ? 1 : 0, place: eng.walkIn?.currentPlace?.id ?? null, ready: eng.walkIn?.isWalkInReady(shop.id) ? 1 : 0, separate: eng.interiors?.active ? 1 : 0, depth: depth(),
      x: at ? at[0] / 10 : null, y: at ? at[1] / 10 : null, z: at ? at[2] / 10 : null, floorY: p ? p.floorYCells / 10 : null,
      riding: eng.alive.riding ? 1 : 0, hour: eng.hour, late: s.lateSectorInFrustum, wanted: s.wanted, stale: s.stale,
    })
    requestAnimationFrame(sample)
  }
  slice.record = (on) => {
    if (on) slice.track.length = 0
    if (on && !sampling) { sampling = true; requestAnimationFrame(sample) } else sampling = on
  }

  /** A car of the player's own set down at a point of the street (cells), facing along it. */
  const setDown = async (x, z) => {
    const eng = e()
    let thing = null
    for (let tries = 0; tries < 5 && !thing; tries++) { thing = await eng.summonCar(); if (!thing) await sleep(700) }
    if (!thing) return null
    const ground = Math.round(eng.ground(x / 10, z / 10) * 10)
    // (The yaw that turns each of living/types.ts's FRONTS to +x.)
    const own = [0, Math.PI, Math.PI / 2, -Math.PI / 2][thing.motor.front], q = own - Math.atan2(uz, ux)
    const w = where(thing), low = w ? w.at[1] - Math.round(eng.ground(w.at[0] / 10, w.at[2] / 10) * 10) : 8
    eng.alive.place(thing, [x, ground + low + 1, z], [0, Math.sin(q / 2), 0, Math.cos(q / 2)])
    return thing
  }

  slice.setDown = setDown

  /** Whether a body fits at a point (cells): no street prop or car pushes it out, nothing high is built over it (a
   *  hollow building reads as open cells), and the cells over the pavement (at most 5 cells over the ground,
   *  walkin-interiors.ts) are open. */
  const pushed = [0, 0, 0]
  const clear = ([x, z]) => {
    const eng = e(), ground = Math.round(eng.ground(x / 10, z / 10) * 10)
    const push = eng.me.footPushOut?.(x, ground + 4, z, 3.5, pushed)
    if (push && Math.hypot(push[0], push[2]) > 1e-4) return false
    if (eng.feet && eng.feet(x, z) - ground > 12) return false
    if (!eng.kind) return true
    for (const [ox, oz] of [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
      for (let up = 7; up <= 16; up += 3) {
        const kind = eng.kind(x + ox, ground + up, z + oz) & 15
        if (kind !== 0 && kind !== 5) return false
      }
    }
    return true
  }
  /** Whether it fits all the way from one point to another. */
  const clearWay = (a, b) => {
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 5))
    for (let i = 0; i <= steps; i++) if (!clear([a[0] + ((b[0] - a[0]) * i) / steps, a[1] + ((b[1] - a[1]) * i) / steps])) return false
    return true
  }
  const covered = () => {
    const cover = globalThis.document?.querySelector('#recovery-fade.covered')
    return Boolean(cover) && Number(getComputedStyle(cover).opacity) > 0.01
  }
  const arrived = async () => {
    await settled()
    for (let i = 0; i < 100 && covered(); i++) await sleep(100)
  }
  /** Sets the player down on foot at the first of `ways` (`{ from, to }`, cells: the spot, and where the player goes
   *  from it) that is clear, facing along it. The eye goes there first, so that what stands there has streamed in. Its
   *  cut is marked until the world is there again. */
  const placeOnFoot = async (ways) => {
    const cut = { name: 'setup', from: performance.now() - 20, to: performance.now() + 120_000, cut: true }
    slice.marks.push(cut)
    const look = ({ from: [x, z], to: [tx, tz] }) => Object.assign(e().pose, { x: x / 10, z: z / 10, y: e().ground(x / 10, z / 10) + 2, yaw: bearing(x, z, tx, tz), pitch: 0 })
    e().me.walk(false)
    look(ways[0])
    await sleep(500)
    await arrived()
    let way = ways.find((w) => clearWay(w.from, w.to)) ?? ways.find((w) => clear(w.from))
    if (!way) { way = ways[0]; slice.notes.push('no clear spot was found to set the player down') }
    look(way)
    e().me.walk(true)
    for (let i = 0; i < 100 && !e().me.feet; i++) await sleep(100)
    await arrived()
    await sleep(500)
    cut.to = performance.now() + 100
  }

  /** A car on the street, and the player on foot a few metres behind it. */
  slice.setUp = async () => {
    const eng = e()
    if (typeof eng.watch !== 'function' || typeof eng.drawnFrames !== 'function') return { why: 'the page has no engine.watch and drawnFrames: the camera cannot be turned before a frame is drawn' }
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

  /** Walks toward `target()` (cells), turned before every frame by its time, within the turn's bounds, until `done()`
   *  or `limit`. Stuck, it hops, up to `hops` times, then steps round what is in the way up to `rounds` times: a side
   *  each, and further each pair. A prop or a car takes away the whole of a walk straight into it (person.ts), so a hop
   *  alone does not pass one. */
  async function walk(target, done, limit, turnRate = 4, hops = 1, rounds = 0) {
    const began = performance.now()
    let from = null, since = began, hopped = 0, round = 0, aside = 0, asideUntil = 0, turning = 0
    const off = beforeDrawn((ms) => {
      const dt = ms / 1000, feet = e().me.feet?.at, to = target(), stepping = performance.now() < asideUntil
      if (!feet || !(dt > 0)) return
      const err = wrap(bearing(feet[0], feet[2], to[0], to[1]) + (stepping ? aside : 0) - e().pose.yaw), far = Math.abs(err)
      // (In proportion to what is left, and slow enough to stop on it: `sqrt` brakes at half the bound.)
      const want = Math.sign(err) * Math.min(far * (stepping ? Math.max(4, turnRate) : turnRate), Math.sqrt(TURN_ACCEL * far), TURN_MAX)
      turning += Math.max(-TURN_ACCEL * dt, Math.min(TURN_ACCEL * dt, want - turning))
      e().pose.yaw += turning * dt
    })
    hold('KeyW', true)
    try {
      for (const until = began + limit; performance.now() < until && !done();) {
        await frame()
        const now = performance.now(), feet = e().me.feet?.at
        if (feet && (!from || Math.hypot(feet[0] - from[0], feet[2] - from[2]) > 5)) { from = [...feet]; since = now }
        else if (now - since > 1500) {
          since = now
          if (hopped < hops) {
            hopped++
            // (Said in the summary: a hop near the door is the runner's own landing in the eye check.)
            slice.notes.push('stuck on a walk: hopped')
            jump()
          } else if (round < rounds) {
            round++
            aside = (round % 2 ? 1 : -1) * (Math.PI / 2)
            asideUntil = now + 1400 * Math.ceil(round / 2)
            slice.notes.push('stuck on a walk: stepped round')
          } else break
        }
      }
    } finally {
      off()
      hold('KeyW', false)
    }
    return done()
  }
  const feetOff = (x, z) => { const at = e().me.feet?.at; return at ? Math.hypot(at[0] - x, at[2] - z) / 10 : Infinity }

  /** Walks, with one hop, until the car is in reach. */
  slice.walkToCar = async (limit = 6000) => {
    const car = () => where(slice.car)?.at
    const far = () => { const c = car(); return c ? feetOff(c[0], c[2]) : Infinity }
    if (car()) await aim(yawTo(car()[0], car()[2]), -0.12)
    await walk(() => [car()?.[0] ?? route.to[0], car()?.[2] ?? route.to[1]], () => far() <= 3, limit, 1.5)
    release()
    return { metres: Math.round(far() * 10) / 10 }
  }

  slice.mountMark = (name) => mark(name, 2500, true)
  slice.riding = () => Boolean(e().alive.riding)
  /** Whether the player is on the way into a car, or already in it (the camera is the game's until they are). */
  slice.entered = async () => {
    for (let i = 0; i < 80 && !e().alive.riding && (i < 10 || e().me.carEntryPose); i++) await sleep(100)
    return Boolean(e().alive.riding)
  }
  slice.mountAnyway = () => { mark('mount', 2500, true); e().alive.mount(slice.car); slice.notes.push('F did not get in: mounted by the engine') }

  /** Fast along the street, then braking to stop abreast of the shop's door. */
  slice.nightDrive = async (ms) => {
    const stopAt = alongOf(shop.x * 10, shop.z * 10), began = performance.now()
    // The recorder's rolling 30 s of keyframes can expire before the visit ends.
    // Sample its smoothed GPU metric here at the same 5 Hz throughout the drive.
    const gpu = []
    let nextSample = began
    let steer = 0, stuckSince = null, top = 0, backed = 0, braking = false, creeping = false, round = 0, roundUntil = 0, left = null, ended = 'timeout'
    const turnTo = (way) => {
      if (way === steer) return
      if (steer) hold(steer > 0 ? 'KeyD' : 'KeyA', false)
      if (way) hold(way > 0 ? 'KeyD' : 'KeyA', true)
      steer = way
    }
    hold('KeyW', true)
    while (performance.now() - began < ms) {
      const now = performance.now()
      if (now >= nextSample) {
        const total = e().totalGpuMs
        if (Number.isFinite(total) && total > 0) gpu.push(total)
        nextSample = now + 200
      }
      const c = e().alive.riding
      const w = c ? where(c) : null
      if (!w) { ended = 'lost'; break }
      const kmh = Math.abs(e().alive.telemetry?.kmh ?? 0), v = kmh / 3.6
      top = Math.max(top, kmh)
      const s = alongOf(w.at[0], w.at[2])
      left = (stopAt - s) / 10
      // (Room to stop from this speed at 5 m/s².)
      braking ||= left <= (v * v) / 10 + 8
      if (braking && kmh <= 5) {
        if (left <= DRIVE_NEAR_M) { ended = 'stopped'; break }
        // Stopped well short (it brakes harder than that, or met something): on at a town pace, to stop by the door.
        braking = false
        creeping = true
      }
      // A point of the street over a second ahead: nearer than that, a fast car weaves. Just backed out, a near one to
      // a side of the street, to go round what it was stuck on.
      const stepping = performance.now() < roundUntil
      const line = pointAt(s + (stepping ? 80 : Math.max(250, v * 12)))
      const to = stepping ? [line[0] - uz * round, line[1] + ux * round] : line
      const err = wrap(Math.atan2(to[1] - w.at[2], to[0] - w.at[0]) - Math.atan2(w.front[2], w.front[0]))
      turnTo(err > 0.06 ? 1 : err < -0.06 ? -1 : 0)
      if (braking) {
        // (Held at rest, S backs away: the handbrake takes the last of it.)
        hold('KeyW', false); hold('KeyS', kmh > 15); hold('Space', kmh <= 15)
      } else {
        const pace = creeping ? 30 : 130
        hold('KeyS', false); hold('Space', false)
        if (kmh > pace + 4) hold('KeyW', false)
        else if (kmh < pace - 4) hold('KeyW', true)
      }
      if (kmh > 4 || braking) stuckSince = null
      else stuckSince ??= performance.now()
      if (stuckSince !== null && performance.now() - stuckSince > 1800) {
        turnTo(0); hold('KeyW', false)
        hold('KeyS', true); await sleep(1300); hold('KeyS', false)
        stuckSince = null; backed++
        round = backed % 2 ? 40 : -40
        roundUntil = performance.now() + 4000
      }
      await sleep(50)
    }
    turnTo(0)
    release()
    gpu.sort((a, b) => a - b)
    const totalGpuMs = gpu.length ? { samples: gpu.length, p50: gpu[Math.floor(gpu.length * 0.5)], p95: gpu[Math.floor(gpu.length * 0.95)] } : null
    return { ended, totalGpuMs, topKmh: Math.round(top), backedOut: backed, shopLeftM: left === null ? null : Math.round(left) }
  }

  /** A sprint along the street from the car, with a jump in the middle of it: toward the shop while it is far enough
   *  that the sprint does not run past it. Left far from it by the drive, the player is first set down near it, which
   *  is said (`setDownM`). Says how fast it went (m/s, over a tenth of a second), how far, and how high the feet left
   *  the ground (m). */
  slice.sprintJump = async () => {
    for (let i = 0; i < 80 && !e().me.feet; i++) await sleep(100)
    if (!e().me.feet) return { why: 'not on foot' }
    let setDownM
    const off = feetOff(...atDoor(0))
    if (off > SET_DOWN_OVER_M) {
      setDownM = Math.round(off)
      slice.notes.push(`the drive left the player ${setDownM} m from the shop: set down near it`)
      // On the pavement before the shop, as near as the sprint and a short walk cover; past it where that is barred.
      const ways = []
      for (const back of [28, 26, 30, 24, -28]) {
        for (const out of [2, 1.2, 3, 4]) {
          const [x, z] = atDoor(out), from = [x - ux * back * 10, z - uz * back * 10]
          ways.push({ from, to: [from[0] + ux * Math.sign(back) * 150, from[1] + uz * Math.sign(back) * 150] })
        }
      }
      await placeOnFoot(ways)
      if (!e().me.feet) return { why: 'not on foot', setDownM }
    }
    const feet = e().me.feet.at
    const seen = []
    let reading = true
    const read = (now) => {
      const at = e().me.feet?.at
      if (at) seen.push({ now, x: at[0] / 10, y: at[1] / 10, z: at[2] / 10 })
      if (reading) requestAnimationFrame(read)
    }
    requestAnimationFrame(read)
    const [doorX, doorZ] = atDoor(0), toShop = alongOf(doorX, doorZ) - alongOf(feet[0], feet[2]) > 140 ? 1 : -1
    // (Barred that way, as by the car just left, it goes another.)
    const ways = [[ux * toShop, uz * toShop], [-ux * toShop, -uz * toShop], [-uz, ux], [uz, -ux]]
    for (let i = 0; i < ways.length; i++) {
      const at = [...e().me.feet.at]
      await aim(bearing(at[0], at[2], at[0] + ways[i][0] * 100, at[2] + ways[i][1] * 100), -0.1, i ? 300 : 700)
      hold('ShiftLeft', true); hold('KeyW', true)
      await sleep(600)
      if (i === ways.length - 1 || feetOff(at[0], at[2]) >= 1) break
      release()
      slice.notes.push('the sprint was barred: another way')
    }
    await sleep(400)
    const pressed = seen.length
    await jump()
    await sleep(1400)
    release()
    await sleep(600)
    reading = false
    let top = 0, metres = 0
    for (let i = 1, j = 0; i < seen.length; i++) {
      metres += Math.hypot(seen[i].x - seen[i - 1].x, seen[i].z - seen[i - 1].z)
      while (j + 1 < i && seen[i].now - seen[j + 1].now >= 100) j++
      const s = (seen[i].now - seen[j].now) / 1000
      if (s >= 0.1) top = Math.max(top, Math.hypot(seen[i].x - seen[j].x, seen[i].z - seen[j].z) / s)
    }
    const ground = seen[pressed - 1]?.y
    const jumpM = ground === undefined ? null : Math.max(0, ...seen.slice(pressed).map((q) => q.y - ground))
    const to2 = (v) => (v === null ? null : Math.round(v * 100) / 100)
    return { topMs: to2(top), metres: to2(metres), jumpM: to2(jumpM), ...(setDownM === undefined ? {} : { setDownM }) }
  }

  /** To 3 m out from the door, on foot; set down there, and said so, when the way is barred. */
  slice.approach = async () => {
    const off = () => feetOff(...atDoor(3))
    const there = () => off() < 0.8
    // Sprinting until near: a walk is 1.4 m/s (person.ts), and the drive may have stopped a long way off. The time
    // allowed is twice a 4.5 m/s sprint's, and some.
    const limit = 15_000 + (Number.isFinite(off()) ? off() : 0) * 450
    // Faced first, standing, as a player would look round: the sprint may have ended with the door behind them.
    const feet = e().me.feet?.at
    if (feet && !there()) await aim(bearing(feet[0], feet[2], ...atDoor(3)), -0.1)
    await walk(() => { hold('ShiftLeft', off() > 6); return atDoor(3) }, there, limit, 4, 1, 6)
    release()
    // (Something may stand on the very spot: the walk in starts as well from beside it.)
    const how = off() < 1.6 ? 'walked' : 'placed'
    if (how === 'placed') {
      slice.notes.push(`the walk to the shop's door stopped ${Math.round(feetOff(...atDoor(3)))} m short: set down there`)
      await placeOnFoot([[3, 0], [2.2, 0], [3, 1.2], [3, -1.2], [1.5, 0]].map(([out, aside]) => ({ from: atDoor(out, aside), to: atDoor(0.6) })))
    }
    for (let i = 0; i < 300 && !(fit() && e().walkIn.isWalkInReady(shop.id)); i++) await sleep(200)
    await settled()
    await sleep(1000)
    return { how, ready: Boolean(fit() && e().walkIn.isWalkInReady(shop.id)) }
  }

  /** Further (m) from the door it was just walked to, and the player was moved: a respawn or a recovery. */
  const AWAY_M = 12

  /** In through the door, a look to each side, and back out. W is held from 3 m out until well in: no key changes at
   *  the door, so the eye is judged there. */
  slice.visit = async (ms) => {
    const feet = () => e().me.feet?.at
    const facing = (out) => { const to = atDoor(out), at = feet(); return at ? bearing(at[0], at[2], ...to) : e().pose.yaw }
    const offDoor = () => feetOff(...atDoor(0))
    const away = () => Number.isFinite(offDoor()) && offDoor() > AWAY_M
    // Along the door's own line: the point steered at is a little ahead of the feet's place on it, so that a start off
    // to one side is on the line before the jamb.
    const out = () => -(depth() ?? 0)
    const inward = () => atDoor(Math.max(-3, out() - 1.2))
    const outward = () => atDoor(Math.min(4, out() + 1.2))
    const through = () => Boolean(e().walkIn.inside) && depth() > 1.8
    // What a failed walk saw, for result.json.
    const told = () => ({
      depth: depth(), offDoorM: Number.isFinite(offDoor()) ? Math.round(offDoor() * 10) / 10 : null, moved: away(),
      feet: feet()?.map((v) => Math.round(v) / 10) ?? null, door: fit() ? [fit().doorX, fit().floorYCells / 10, fit().doorZ] : null,
      // (For a walk that did not move at all: whose body it is, how fast it goes, and what pushes it where it is.)
      body: e().me.id ?? null, speed: e().me.moveSpeed ?? null, pushed: feet() ? e().me.footPushOut?.(...feet(), 3.5, [0, 0, 0])?.slice() ?? null : null,
      inside: Boolean(e().walkIn.inside), place: e().walkIn.currentPlace?.id ?? null, ready: Boolean(e().walkIn.isWalkInReady(shop.id)),
    })
    const enter = async () => {
      await easeTo(facing(-3), -0.08, 900)
      await walk(inward, () => through() || away(), 20_000, 4, 3)
      return through()
    }
    let entered = !away() && await enter()
    for (const side of [1.4, -1.4]) {
      // (Only from outside: out of the shop and in again would be two visits.)
      if (entered || away() || e().walkIn.inside) break
      // Something may stand on the door's line: down beside it to the front of the shop, and along that to the door.
      slice.notes.push(`did not get through the door (${Math.round(out() * 10) / 10} m out): backed off to try again from a side`)
      for (const [far, aside] of [[3, side], [0.9, side], [0.9, 0]]) {
        await walk(() => atDoor(far, aside), () => feetOff(...atDoor(far, aside)) < 0.4 || away() || Boolean(e().walkIn.inside), 5000)
      }
      entered = !away() && await enter()
    }
    if (!entered) return { entered, ...told() }
    const began = performance.now(), yaw = e().pose.yaw
    await sleep(800)
    await easeTo(yaw + 0.9, -0.12, 1600)
    await easeTo(yaw - 0.9, -0.12, 2400)
    await easeTo(yaw, -0.08, 1600)
    await sleep(Math.max(0, ms - (performance.now() - began)))
    await easeTo(facing(4), -0.08, 2000)
    const exited = await walk(outward, () => !e().walkIn.inside && depth() < -1.8, 20_000, 4, 3, 4)
    await sleep(1500)
    return exited ? { entered, exited } : { entered, exited, ...told() }
  }

  slice.release = release
  globalThis.__slice = slice
}
