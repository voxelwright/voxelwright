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
  /** Turns the camera as a hand would: eased, never in one frame. */
  const easeTo = async (yaw, pitch, ms) => {
    const from = e().pose.yaw, was = e().pose.pitch, turnBy = wrap(yaw - from), began = performance.now()
    await new Promise((done) => {
      const step = () => {
        const k = Math.min(1, (performance.now() - began) / ms), s = k * k * (3 - 2 * k)
        e().pose.yaw = from + turnBy * s
        e().pose.pitch = was + (pitch - was) * s
        if (k < 1) requestAnimationFrame(step)
        else done()
      }
      requestAnimationFrame(step)
    })
  }
  const aim = async (yaw, pitch, ms = 700) => { mark('aim', ms + 200); await easeTo(yaw, pitch, ms) }
  const where = (thing) => e().alive.where(thing)

  /** Where along the route (cells) a point is. */
  const alongOf = (x, z) => (x - route.from[0]) * ux + (z - route.from[1]) * uz
  const pointAt = (s) => [route.from[0] + ux * s, route.from[1] + uz * s]

  /** The shop's fitted room as the page has it (metres), or null while it is unmeasured. */
  const fit = () => e().walkIn?.placementFor(shop.id) ?? null
  /** A point `out` metres out of the shop's door (negative: into the shop), in cells. */
  const atDoor = (out) => {
    const p = fit(), x = p?.doorX ?? shop.x, z = p?.doorZ ?? shop.z, nx = p?.nx ?? shop.nx, nz = p?.nz ?? shop.nz
    return [(x + out * nx) * 10, (z + out * nz) * 10]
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

  /** A car on the street, and the player on foot a few metres behind it. */
  slice.setUp = async () => {
    const eng = e()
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

  /** Walks toward `target()` (cells), turned every frame by its time, until `done()` or `limit`. Stuck, it hops, up to
   *  `hops` times. */
  async function walk(target, done, limit, turnRate = 4, hops = 1) {
    let at = performance.now(), from = null, since = at, hopped = 0
    hold('KeyW', true)
    for (const until = at + limit; performance.now() < until && !done();) {
      const now = await frame(), feet = e().me.feet?.at, to = target()
      if (feet) e().pose.yaw += wrap(bearing(feet[0], feet[2], to[0], to[1]) - e().pose.yaw) * (1 - Math.exp(-Math.min(0.1, Math.max(0, now - at) / 1000) * turnRate))
      at = now
      if (feet && (!from || Math.hypot(feet[0] - from[0], feet[2] - from[2]) > 5)) { from = [...feet]; since = now }
      else if (now - since > 1500) {
        if (hopped >= hops) break
        hopped++; since = now
        // (Said in the summary: a hop near the door is the runner's own landing in the eye check.)
        slice.notes.push('stuck on a walk: hopped')
        jump()
      }
    }
    hold('KeyW', false)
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
    let steer = 0, stuckSince = null, top = 0, backed = 0, braking = false, left = null, ended = 'timeout'
    const turnTo = (way) => {
      if (way === steer) return
      if (steer) hold(steer > 0 ? 'KeyD' : 'KeyA', false)
      if (way) hold(way > 0 ? 'KeyD' : 'KeyA', true)
      steer = way
    }
    hold('KeyW', true)
    while (performance.now() - began < ms) {
      const c = e().alive.riding
      const w = c ? where(c) : null
      if (!w) { ended = 'lost'; break }
      const kmh = Math.abs(e().alive.telemetry?.kmh ?? 0), v = kmh / 3.6
      top = Math.max(top, kmh)
      const s = alongOf(w.at[0], w.at[2])
      left = (stopAt - s) / 10
      // (Room to stop from this speed at 5 m/s².)
      braking ||= left <= (v * v) / 10 + 8
      if (braking && kmh <= 5) { ended = 'stopped'; break }
      // A point of the street over a second ahead: nearer than that, a fast car weaves.
      const to = pointAt(s + Math.max(250, v * 12))
      const err = wrap(Math.atan2(to[1] - w.at[2], to[0] - w.at[0]) - Math.atan2(w.front[2], w.front[0]))
      turnTo(err > 0.06 ? 1 : err < -0.06 ? -1 : 0)
      if (braking) {
        // (Held at rest, S backs away: the handbrake takes the last of it.)
        hold('KeyW', false); hold('KeyS', kmh > 15); hold('Space', kmh <= 15)
      } else if (kmh > 134) hold('KeyW', false)
      else if (kmh < 126) hold('KeyW', true)
      if (kmh > 4 || braking) stuckSince = null
      else stuckSince ??= performance.now()
      if (stuckSince !== null && performance.now() - stuckSince > 1800) {
        turnTo(0); hold('KeyW', false)
        hold('KeyS', true); await sleep(1300); hold('KeyS', false)
        stuckSince = null; backed++
      }
      await sleep(50)
    }
    turnTo(0)
    release()
    return { ended, topKmh: Math.round(top), backedOut: backed, shopLeftM: left === null ? null : Math.round(left) }
  }

  /** A sprint back down the street from the car, with a jump in the middle of it. Says how fast it went (m/s, over a
   *  tenth of a second), how far, and how high the feet left the ground (m). */
  slice.sprintJump = async () => {
    for (let i = 0; i < 80 && !e().me.feet; i++) await sleep(100)
    const feet = e().me.feet?.at
    if (!feet) return { why: 'not on foot' }
    await aim(bearing(feet[0], feet[2], feet[0] - ux * 100, feet[2] - uz * 100), -0.1)
    const seen = []
    let reading = true
    const read = (now) => {
      const at = e().me.feet?.at
      if (at) seen.push({ now, x: at[0] / 10, y: at[1] / 10, z: at[2] / 10 })
      if (reading) requestAnimationFrame(read)
    }
    requestAnimationFrame(read)
    hold('ShiftLeft', true); hold('KeyW', true)
    await sleep(1000)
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
    return { topMs: to2(top), metres: to2(metres), jumpM: to2(jumpM) }
  }

  /** To 3 m out from the door, on foot; set down there, and said so, when the way is barred. */
  slice.approach = async () => {
    const off = () => feetOff(...atDoor(3))
    const there = () => off() < 0.8
    // Sprinting until near: a walk is 1.4 m/s (person.ts), and the drive may have stopped a long way off. The time
    // allowed is twice a 4.5 m/s sprint's, and some.
    const limit = 15_000 + (Number.isFinite(off()) ? off() : 0) * 450
    let how = (await walk(() => { hold('ShiftLeft', off() > 6); return atDoor(3) }, there, limit)) ? 'walked' : 'placed'
    release()
    if (how === 'placed') {
      slice.notes.push(`the walk to the shop's door stopped ${Math.round(feetOff(...atDoor(3)))} m short: set down there`)
      mark('setup', 2500, true)
      const [x, z] = atDoor(3).map((v) => v / 10), [ix, iz] = atDoor(-1)
      e().me.walk(false)
      Object.assign(e().pose, { x, z, y: e().ground(x, z) + 2, yaw: bearing(x * 10, z * 10, ix, iz), pitch: 0 })
      e().me.walk(true)
      for (let i = 0; i < 100 && !e().me.feet; i++) await sleep(100)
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
      inside: Boolean(e().walkIn.inside), place: e().walkIn.currentPlace?.id ?? null, ready: Boolean(e().walkIn.isWalkInReady(shop.id)),
    })
    const enter = async () => {
      await easeTo(facing(-3), -0.08, 900)
      await walk(inward, () => through() || away(), 20_000, 4, 3)
      return through()
    }
    let entered = !away() && await enter()
    if (!entered && !away() && !e().walkIn.inside) {
      // (Only from outside: out of the shop and in again would be two visits.)
      slice.notes.push(`did not get through the door (${Math.round(out() * 10) / 10} m out): backed off to try again`)
      await walk(() => atDoor(3), () => feetOff(...atDoor(3)) < 0.5 || away(), 8000)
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
    const exited = await walk(outward, () => !e().walkIn.inside && depth() < -1.8, 20_000, 4, 3)
    await sleep(1500)
    return exited ? { entered, exited } : { entered, exited, ...told() }
  }

  slice.release = release
  globalThis.__slice = slice
}
