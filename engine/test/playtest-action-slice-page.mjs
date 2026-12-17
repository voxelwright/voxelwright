// What the Action Slice 1 runner does as the player, in the page (#1924). `inPage` is handed to `page.evaluate`, so it
// takes all it needs as its argument and reads nothing of this module. The unit test drives it against a made-up
// `engine`.

// In the page: `__slice`, what the runner does as the player. Its marks say what it did itself, so that the
// analyzer does not call its own cuts and aims faults.

export function inPage(route) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const dx = route.to[0] - route.from[0], dz = route.to[1] - route.from[1], length = Math.hypot(dx, dz), ux = dx / length, uz = dz / length
  const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))
  const slice = { marks: [], phases: [], notes: [], car: null }
  // Nearest (cells, from the feet) a Rocket is aimed, and a Big charge: its blast at about 15 m killed the player.
  const ROCKET_MIN = 150, CHARGE_MIN = 260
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
  /** The way the camera turns to face a point (cells) from where it is. */
  const yawTo = (x, z) => Math.atan2(x / 10 - e().pose.x, -(z / 10 - e().pose.z))
  /** Turns the camera as a hand would: eased, never in one frame. */
  const aim = async (yaw, pitch, ms = 700) => {
    const from = e().pose.yaw, was = e().pose.pitch, turnBy = wrap(yaw - from), began = performance.now()
    mark('aim', ms + 200)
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
  const where = (thing) => e().alive.where(thing)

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

  /** Walks until the car is in reach. Stuck, it hops once. */
  slice.walkToCar = async (limit = 6000) => {
    const car = () => where(slice.car)?.at
    const far = () => { const c = car(), f = e().me.feet?.at; return c && f ? Math.hypot(c[0] - f[0], c[2] - f[2]) : Infinity }
    if (car()) await aim(yawTo(car()[0], car()[2]), -0.12)
    hold('KeyW', true)
    let at = performance.now(), from = null, since = at, hopped = false
    for (const until = at + limit; performance.now() < until && far() > 30;) {
      // (Turned every frame, by its time: steps of a timer of its own swung the eye behind the player by up to 10 cm.)
      const now = await new Promise((r) => requestAnimationFrame(r)), c = car(), feet = e().me.feet?.at
      if (c) e().pose.yaw += wrap(yawTo(c[0], c[2]) - e().pose.yaw) * (1 - Math.exp(-Math.min(0.1, Math.max(0, now - at) / 1000) * 1.5))
      at = now
      if (feet && (!from || Math.hypot(feet[0] - from[0], feet[2] - from[2]) > 5)) { from = [...feet]; since = now }
      else if (now - since > 1500) {
        if (hopped) break
        hopped = true; since = now
        slice.notes.push('stuck on a walk: hopped')
        jump()
      }
    }
    release()
    return { metres: Math.round(far()) / 10 }
  }

  slice.mountMark = (name) => mark(name, 2500, true)
  slice.riding = () => Boolean(e().alive.riding)
  /** Whether the player is on the way into a car, or already in it (the camera is the game's until they are). */
  slice.entered = async () => {
    for (let i = 0; i < 80 && !e().alive.riding && (i < 10 || e().me.carEntryPose); i++) await sleep(100)
    return Boolean(e().alive.riding)
  }
  slice.mountAnyway = () => { mark('mount', 2500, true); e().alive.mount(slice.car); slice.notes.push('F did not get in: mounted by the engine') }

  /** Drives toward `target()` (cells, or null to coast) holding about `kmh`, backing out when stuck. */
  async function drive(ms, { kmh, boost = false, target }) {
    let steer = 0, stuckSince = null, top = 0, backed = 0
    const turnTo = (way) => {
      if (way === steer) return
      if (steer) hold(steer > 0 ? 'KeyD' : 'KeyA', false)
      if (way) hold(way > 0 ? 'KeyD' : 'KeyA', true)
      steer = way
    }
    const began = performance.now()
    while (performance.now() - began < ms) {
      const c = e().alive.riding
      if (!c) break
      const w = where(c)
      if (!w) break
      const speed = Math.abs(e().alive.telemetry?.kmh ?? 0)
      top = Math.max(top, speed)
      const to = target(w.at, performance.now() - began)
      const err = to ? wrap(Math.atan2(to[1] - w.at[2], to[0] - w.at[0]) - Math.atan2(w.front[2], w.front[0])) : 0
      turnTo(err > 0.06 ? 1 : err < -0.06 ? -1 : 0)
      // (A throttle that lets go above the speed asked for and takes hold again a little under it.)
      if (speed > kmh + 4) hold('KeyW', false)
      else if (speed < kmh - 4) hold('KeyW', true)
      hold('ShiftLeft', boost)
      if (speed > 4) stuckSince = null
      else stuckSince ??= performance.now()
      if (stuckSince !== null && performance.now() - stuckSince > 1800) {
        turnTo(0); hold('KeyW', false); hold('ShiftLeft', false)
        hold('KeyS', true); await sleep(1300); hold('KeyS', false)
        stuckSince = null; backed++
      }
      await sleep(50)
    }
    turnTo(0)
    hold('ShiftLeft', false)
    return { topKmh: Math.round(top), backedOut: backed }
  }

  /** A point on the route's line, `ahead` cells past `at`. */
  const along = (at, ahead) => {
    const s = (at[0] - route.from[0]) * ux + (at[2] - route.from[1]) * uz + ahead
    return [route.from[0] + ux * s, route.from[1] + uz * s]
  }
  /** The street's cars round a point, but for the player's own. */
  const otherCars = (at, radius) => {
    const own = slice.car && where(slice.car)?.at
    return e().street.cars(at[0], at[2], radius).filter((c) => !own || Math.hypot(c.x - own[0], c.z - own[2]) > 25)
  }

  slice.cruise = async (ms) => {
    hold('KeyW', true)
    const done = await drive(ms, { kmh: 55, target: (at) => along(at, 250) })
    return done
  }

  /** Fast, at whatever car is ahead; then off the street into what stands beside it. */
  slice.crash = async (ms) => {
    hold('KeyW', true)
    let wall = null
    const done = await drive(ms, {
      kmh: 140, boost: true,
      target: (at, t) => {
        if (t > ms * 0.6) {
          wall ??= [at[0] + ux * 120 - uz * 220, at[2] + uz * 120 + ux * 220]
          return wall
        }
        let best = null
        for (const c of otherCars(at, 500)) {
          const ahead = (c.x - at[0]) * ux + (c.z - at[2]) * uz
          if (ahead > 40 && (!best || ahead < best.ahead)) best = { ahead, at: [c.x, c.z] }
        }
        return best ? best.at : along(at, 250)
      },
    })
    release()
    return done
  }

  /** Out of the car (the runner presses F), then explosives at cars and at walls in sight: two shots of the Rocket at
   *  the nearest of each, two of the Big charge (the widest blast there is) at targets far enough to live through, each
   *  tool found by its name. */
  slice.rockets = async (ms) => {
    const eng = e(), began = performance.now()
    release()
    await sleep(800)
    const names = eng.getTools()
    let holding = null
    const take = async (name) => {
      const i = names.indexOf(name)
      if (i < 0) throw new Error(`no tool named ${name}: ${names.join(', ')}`)
      eng.pickTool(i)
      holding = name
      mark('rocket-out', 600, true)
      await sleep(600)
    }
    await take('Rocket')
    const walls = new Set([1, 2, 3, 4, 8, 9, 10, 11, 12, 14])
    const feet = () => eng.me.feet?.at ?? [eng.pose.x * 10, eng.pose.y * 10, eng.pose.z * 10]
    /** How far over the ground (cells) from the feet the point `t` cells along the look is. The pick's own `t` is from
     *  the eye, which stands behind the player and so overstates it. */
    const reach = (t) => {
      const p = eng.pose, from = feet(), level = Math.cos(p.pitch) * t
      return Math.hypot(p.x * 10 + Math.sin(p.yaw) * level - from[0], p.z * 10 - Math.cos(p.yaw) * level - from[2])
    }
    const look = async () => {
      // (The eye comes round behind the player in the frames after the turn.)
      await sleep(100)
      return eng.pick(0, 0).catch(() => null)
    }
    const at = feet()
    const cars = otherCars(at, 600).map((c) => ({ kind: 'car', yaw: yawTo(c.x, c.z), pitch: -0.08, far: Math.hypot(c.x - at[0], c.z - at[2]) }))
      .filter((c) => c.far > ROCKET_MIN)
    const found = []
    const enough = () => found.length > 0 && cars.length + found.length >= 4 && [...cars, ...found].filter((t) => t.far >= CHARGE_MIN).length >= 2
    for (let k = 0; k < 16 && !enough(); k++) {
      await aim(eng.pose.yaw + Math.PI / 8, 0.12, 250)
      const hit = await look()
      if (!hit || hit.t >= 600 || !walls.has(hit.material)) continue
      // (15 m off at the least: a rocket into a wall at 6 m killed the player, who woke up at the hospital.)
      const far = reach(hit.t)
      if (far > ROCKET_MIN) found.push({ kind: 'wall', yaw: eng.pose.yaw, pitch: 0.12, far })
    }
    if (!cars.length) {
      // (No traffic in reach: a car is set down ahead to aim at.)
      mark('setup', 1500, true)
      const spare = await setDown(at[0] + ux * 160, at[2] + uz * 160)
      await sleep(1000)
      const w = spare && where(spare)
      if (w) cars.push({ kind: 'car', yaw: yawTo(w.at[0], w.at[2]), pitch: -0.08, far: Math.hypot(w.at[0] - at[0], w.at[2] - at[2]) })
    }
    const nearest = [...cars, ...found].sort((a, b) => a.far - b.far)
    const street = (k) => ({ kind: 'street', yaw: eng.pose.yaw + k, pitch: -0.05 })
    // The Rockets take the nearest car and the nearest wall: what is too near for a Big charge is theirs.
    const shots = [nearest.find((t) => t.kind === 'car'), nearest.find((t) => t.kind === 'wall')].filter(Boolean)
    for (const t of nearest) if (shots.length < 2 && !shots.includes(t)) shots.push(t)
    while (shots.length < 2) shots.push(street(shots.length))
    const distant = nearest.filter((t) => t.far >= CHARGE_MIN)
    // (A wall stays where it was seen and a car drives on; what no Rocket has had comes first.)
    const charges = distant.sort((a, b) => shots.includes(a) - shots.includes(b) || (a.kind === 'car') - (b.kind === 'car') || a.far - b.far)
    for (let k = 1; k <= 8; k++) charges.push(street((k * Math.PI) / 4))
    const fired = [], tools = [], landed = []
    // Each tool is confirmed by its own record, so one's late blast cannot count for the other: the rocket's blast
    // count, read once none is in the air, and for the Big charge a new strike of its own radius (32).
    const rocket = () => eng.combat?.state().rocket ?? null
    const strikes = () => eng.recorder?.edits.filter((edit) => edit.op === 'strike' && edit.radius === 32) ?? null
    const shoot = async (tool, target) => {
      if (tool !== holding) await take(tool)
      await aim(target.yaw, target.pitch)
      if (tool === 'Big charge') {
        // Judged as it is fired: the charge goes off where this look lands, which may be ground well short of a car.
        const hit = await look(), far = hit ? reach(hit.t) : null
        if (!(far >= CHARGE_MIN)) return false
      }
      mark('rocket', 1500)
      const before = tool === 'Rocket' ? rocket()?.blasts ?? null : strikes()
      const stood = feet()
      eng.input.use()
      fired.push(target.kind)
      tools.push(tool)
      await sleep(1700)
      if (tool === 'Rocket') {
        for (let k = 0; k < 40 && rocket()?.inFlight > 0; k++) await sleep(200)
        const now = rocket()
        landed.push(before === null || !now ? null : now.blasts > before)
      } else {
        const off = before === null ? null : strikes().find((edit) => !before.includes(edit))
        landed.push(before === null ? null : Boolean(off))
        // (The tool looks again as it fires: something that came into the way since takes the charge, and it is said.)
        const far = off?.at ? Math.hypot(off.at[0] - stood[0], off.at[2] - stood[2]) : null
        if (far !== null && far < CHARGE_MIN) slice.notes.push(`a Big charge went off ${Math.round(far / 10)} m from the player`)
      }
      return true
    }
    for (const target of shots) await shoot('Rocket', target)
    let charged = 0, held = 0
    for (const target of charges) {
      if (charged === 2) break
      if (await shoot('Big charge', target)) charged++
      else held++
    }
    if (held) slice.notes.push(`${held} aim(s) of the Big charge held back: nothing there ${CHARGE_MIN / 10} m or more away`)
    await sleep(Math.max(0, ms - (performance.now() - began)))
    return { fired, tools, landed }
  }

  slice.release = release
  globalThis.__slice = slice
}
