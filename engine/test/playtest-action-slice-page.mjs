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
  // Furthest (cells) a wall is taken from; a car this near where it was is the same car; a charge at a car lands this
  // near it.
  const PICK_FAR = 900, CAR_MOVED = 150, CAR_SPAN = 60
  // Where (cells along the street from the feet, behind them when negative) a car is set down to aim at, the next when one
  // gets none. The first is only a cell or two over `ROCKET_MIN` once the car has settled.
  const SPARE_AT = [160, 200, -200]
  // How far over the feet and behind them the eye looks from on foot (person.ts), and how high up a car's side is.
  const CAR_SIDE = 8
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
      // (By the frame's own time, not the time the callback got to run: each frame turns by what it lasted.)
      const step = (now) => {
        const k = Math.max(0, Math.min(1, (now - began) / ms)), s = k * k * (3 - 2 * k)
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
   *  tool found by its name. A target that is too near as it is fired is left for the next one. */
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
    const carAt = (c) => ({ kind: 'car', id: c.id, at: [c.x, c.z], y: c.y, far: Math.hypot(c.x - at[0], c.z - at[2]) })
    const cars = otherCars(at, 900).map(carAt).filter((c) => c.far > ROCKET_MIN)
    // A wall is kept as the point the look met, so that it is found again from wherever the player is then.
    const found = []
    const probe = async (yaw, pitch) => {
      await aim(yaw, pitch, 250)
      const hit = await look()
      if (!hit || hit.t >= PICK_FAR || !walls.has(hit.material)) return
      // (15 m off at the least: a rocket into a wall at 6 m killed the player, who woke up at the hospital.)
      const far = reach(hit.t)
      if (!(far > ROCKET_MIN)) return
      const from = feet(), way = eng.pose.yaw
      const spot = [from[0] + Math.sin(way) * far, from[2] - Math.cos(way) * far]
      if (found.every((w) => Math.hypot(w.at[0] - spot[0], w.at[1] - spot[1]) > 30)) found.push({ kind: 'wall', at: spot, pitch, far })
    }
    /** Looks all round, level first and finely, then higher and lower, until `enough()`. A facade across the street is
     *  26 m off only well to the side of straight across, which turns of 22 degrees stepped over. */
    const sweep = async (enough, passes, offset = 0) => {
      const from = eng.pose.yaw + offset
      for (const [pitch, turns] of passes) {
        for (let k = 1; k <= turns; k++) {
          if (enough()) return
          await probe(from + (k * 2 * Math.PI) / turns, pitch)
        }
      }
    }
    const farWalls = () => found.filter((w) => w.far >= CHARGE_MIN && !w.tried)
    await sweep(() => farWalls().length >= 2 && cars.length + found.length >= 4, [[0.12, 32], [0.2, 16], [0.05, 16]])
    const spot = (along) => (along < 0 ? `${-along} cells behind` : `${along} cells ahead`)
    let spares = 0
    /** A car set down along the street to aim at, where the traffic offers none: at the next place not yet tried, or null
     *  when there is none left. What gave none is noted. */
    const spareCar = async () => {
      while (spares < SPARE_AT.length) {
        const along = SPARE_AT[spares++], from = feet()
        mark('setup', 1500, true)
        const thing = await setDown(from[0] + ux * along, from[2] + uz * along)
        if (!thing) { slice.notes.push(`no spare car ${spot(along)}: setDown got none summoned`); continue }
        await sleep(1000)
        const w = where(thing)
        if (!w) { slice.notes.push(`no spare car ${spot(along)}: where did not find the one set down`); continue }
        return { kind: 'car', thing, along, at: [w.at[0], w.at[2]], far: Math.hypot(w.at[0] - from[0], w.at[2] - from[2]) }
      }
      return null
    }
    if (!cars.length) {
      const spare = await spareCar()
      if (spare) cars.push(spare)
    }
    const nearest = [...cars, ...found].sort((a, b) => a.far - b.far)
    const street = (k) => ({ kind: 'street', yaw: eng.pose.yaw + k, pitch: -0.05 })
    // The Rockets take the nearest car and the nearest wall: what is too near for a Big charge is theirs.
    const shots = [nearest.find((t) => t.kind === 'car'), nearest.find((t) => t.kind === 'wall')].filter(Boolean)
    for (const t of nearest) if (shots.length < 2 && !shots.includes(t)) shots.push(t)
    while (shots.length < 2) shots.push(street(shots.length))
    /** Where the car a target means is now (cells), or null when it is gone. */
    const carNow = (target) => {
      if (target.thing) {
        // (A thing is where its middle is; a street car is told by the road under it, and so is this.)
        const mid = where(target.thing)?.at
        return mid ? [mid[0], eng.ground(mid[0] / 10, mid[2] / 10) * 10, mid[2]] : null
      }
      const off = (c) => Math.hypot(c.x - target.at[0], c.z - target.at[1])
      const seen = otherCars(feet(), PICK_FAR)
      const c = target.id === undefined ? seen.filter((c) => off(c) < CAR_MOVED).sort((a, b) => off(a) - off(b))[0] : seen.find((c) => c.id === target.id)
      return c ? [c.x, c.y, c.z] : null
    }
    /** How high over the feet the look passes them (cells). The eye stands behind and, looking down, higher
     *  (person.ts `behindAt`): measured, since how far differs by screen and by what is at the player's back. */
    const lookOver = () => {
      const p = eng.pose, from = feet()
      return p.y * 10 - from[1] + Math.tan(p.pitch) * Math.hypot(p.x * 10 - from[0], p.z * 10 - from[2])
    }
    /** Where to look to shoot `target` now, or null when it is gone or has come nearer than `least`. */
    const aimAt = (tool, target, least) => {
      if (target.kind === 'street') return target
      const from = feet()
      if (target.kind === 'wall') return { yaw: Math.atan2(target.at[0] - from[0], -(target.at[1] - from[2])), pitch: target.pitch }
      const now = carNow(target)
      if (!now) return null
      const far = Math.hypot(now[0] - from[0], now[2] - from[2])
      if (!(far >= least)) return null
      target.at = [now[0], now[2]]
      // A car drives on, and is aimed at by its own height: a Rocket through its side, a charge at the road under it.
      // (At one fixed pitch the look met the road 23 m out, short of any car further off.)
      const rise = (Number.isFinite(now[1]) ? now[1] - from[1] : 0) + (tool === 'Rocket' ? CAR_SIDE : 0) - lookOver()
      return { yaw: yawTo(now[0], now[2]), pitch: Math.atan2(rise, far), at: target.at, far }
    }
    const fired = [], tools = [], landed = []
    // Why the last shot asked for was not fired.
    let refused = ''
    const refuse = (why) => { refused = why; return false }
    // Each tool is confirmed by its own record, so one's late blast cannot count for the other: the rocket's blast
    // count, read once none is in the air, and for the Big charge a new strike of its own radius (32).
    const rocket = () => eng.combat?.state().rocket ?? null
    const strikes = () => eng.recorder?.edits.filter((edit) => edit.op === 'strike' && edit.radius === 32) ?? null
    const shoot = async (tool, target) => {
      target.tried = true
      const least = tool === 'Rocket' ? ROCKET_MIN : CHARGE_MIN
      if (tool !== holding) await take(tool)
      let way = aimAt(tool, target, least)
      const lost = () => refuse(`it was gone, or under ${least} cells off`)
      if (!way) return lost()
      await aim(way.yaw, way.pitch)
      let hit = await look()
      // (A car has driven on while the view turned: once more after it.)
      if (target.kind === 'car') {
        way = aimAt(tool, target, least)
        if (!way) return lost()
        await aim(way.yaw, way.pitch, 250)
        hit = await look()
      }
      // Judged as it is fired: the shot goes off where this look lands. With no feet or no distance there is no saying
      // how far that is, and a charge is not fired on a guess.
      if (!eng.me.feet) return refuse('the player had no feet')
      const far = hit ? reach(hit.t) : null
      const met = () => (far === null ? 'the look met nothing' : `the look met ${Math.round(far)} cells off`)
      if (tool === 'Big charge' && !(far >= CHARGE_MIN)) return refuse(met())
      if (far !== null && !(far >= least)) return refuse(met())
      // Aimed at is what the look can have met: a wall's own stuff; for a car, nothing in the way short of it, and for
      // a charge the ground or the car there.
      if (target.kind === 'wall' && !(hit && walls.has(hit.material))) return refuse('the look met no wall')
      if (target.kind === 'car' && !(far >= way.far - CAR_SPAN && (tool === 'Rocket' || far <= way.far + CAR_SPAN))) return refuse(`${met()}, the car ${Math.round(way.far)}`)
      mark('rocket', 1500)
      const before = tool === 'Rocket' ? rocket()?.blasts ?? null : strikes()
      const launches = tool === 'Rocket' ? rocket()?.fired : undefined
      const stood = feet()
      eng.input.use()
      await sleep(1700)
      // (A press that launched nothing is no shot at anything.)
      if (launches !== undefined && !(rocket()?.fired > launches)) {
        slice.notes.push(`a Rocket aimed at a ${target.kind} did not launch`)
        return refuse('it did not launch')
      }
      fired.push(target.kind)
      tools.push(tool)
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
    // (A Rocket whose target has gone takes the next of its kind, then whatever there is, and the street last. A car's
    // takes every car there is and then those set down along the street before anything else: the slice must aim one at a car.)
    for (const first of shots) {
      const next = () => [first, ...nearest.filter((t) => !shots.includes(t)).sort((a, b) => (a.kind !== first.kind) - (b.kind !== first.kind))].filter((t) => !t.tried)
      const oneOf = async (targets) => {
        for (const target of targets) {
          if (await shoot('Rocket', target)) return true
          if (target.along !== undefined) slice.notes.push(`no Rocket at the spare car ${spot(target.along)}: ${refused}`)
        }
        return false
      }
      let shot = false
      if (first.kind === 'car') {
        // (Every car, the one the other Rocket was to take included.)
        shot = await oneOf([first, ...nearest.filter((t) => t !== first && t.kind === 'car')].filter((t) => !t.tried))
        while (!shot && !fired.includes('car')) {
          const spare = await spareCar()
          if (!spare) break
          shot = await oneOf([spare])
        }
      }
      if (!shot && !(await oneOf(next()))) await shoot('Rocket', street(fired.length))
    }
    let charged = 0, held = 0
    const charge = async (targets) => {
      for (const target of targets) {
        if (charged === 2) return
        if (await shoot('Big charge', target)) charged++
        else held++
      }
    }
    // (A wall stays where it was seen and a car drives on; what no Rocket has had comes first.)
    await charge(nearest.filter((t) => t.far >= CHARGE_MIN).sort((a, b) => shots.includes(a) - shots.includes(b) || (a.kind === 'car') - (b.kind === 'car') || a.far - b.far))
    if (charged < 2) {
      // A fresh far wall, rather than a shot at nothing.
      // (Between the first looks' own directions, and at another height: the same again would find the same.)
      await sweep(() => farWalls().length >= 2 - charged, [[0.16, 32]], Math.PI / 32)
      await charge(farWalls())
    }
    await charge(Array.from({ length: 8 }, (_, k) => street(((k + 1) * Math.PI) / 4)))
    if (held) slice.notes.push(`${held} aim(s) of the Big charge held back: nothing there ${CHARGE_MIN / 10} m or more away`)
    await sleep(Math.max(0, ms - (performance.now() - began)))
    return { fired, tools, landed }
  }

  slice.release = release
  globalThis.__slice = slice
}
