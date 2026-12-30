// @ts-nocheck
// The director, in the page: `d`. Metres in, the engine's cells out; yaw in degrees clockwise from north, x east, z south.
// Loading this file again keeps the cars on the set and replaces the functions.
(() => {
  const e = globalThis.engine, RAD = Math.PI / 180, kept = globalThis.d
  const TURN = [0, Math.PI, -Math.PI / 2, Math.PI / 2], AHEAD = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] // by a car's motor.front
  const mul = (a: number[], b: number[]) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]]
  const d = (globalThis.d = { eye: null as { p: number[]; yaw: number; pitch: number; fov: number; roll: number } | null, aim: null as { yaw: number; pitch: number } | null, cars: kept?.cars ?? [], crowd: true, cast: null, sitting: true, each: [], strike: [] })
  /** The page's own function `name` on `on`, kept once, so that loading this file again does not wrap a wrapper. */
  const once = (globalThis.__filmOwn ??= new Map())
  d.own = (key, make) => { if (!once.has(key)) once.set(key, make()); return once.get(key) }

  // ── numbers ──
  d.RAD = RAD; d.mul = mul
  d.lerp = (a: number, b: number, u: number) => a + (b - a) * u
  d.clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
  d.ease = (u) => { const x = d.clamp(u, 0, 1); return x * x * (3 - 2 * x) }
  d.mix = (a, b, u) => a.map((v, i: string | number) => d.lerp(v, b[i], u))
  d.cells = (p: number[]) => p.map((v: number) => v * 10)
  d.unit = (v: number[]) => { const l = Math.hypot(...v) || 1; return v.map((x: number) => x / l) }
  d.yawTo = (a: number[], b: number[]) => Math.atan2(b[0] - a[0], -(b.at(-1) - a.at(-1))) / RAD
  /** A value that follows its target smoothly, the same whatever the slow motion does: `follow(target, dt)`, dt in world seconds. */
  d.smooth = (tau: number) => { let v = null; return (to: { [x: string]: number }, dt: number) => { v ??= [...to]; const k = 1 - Math.exp(-dt / tau); v = v.map((x: number, i: string | number) => x + (to[i] - x) * k); return [...v] } }

  // ── places ──
  /** A street's own axes from a point: `at(f, r)` is f metres along `yaw` and r metres to its right, as [x, z]. */
  d.along = ([x, z], yaw: number) => { const a = yaw * RAD; return (f: number, r = 0) => [x + Math.sin(a) * f + Math.cos(a) * r, z - Math.cos(a) * f + Math.sin(a) * r] }
  /** The ground's height in metres; with `deck` (metres), the first floor below that height, for bridges. */
  d.road = (x: number, z: number, deck: number | undefined) => {
    const cx = Math.round(x * 10), cz = Math.round(z * 10)
    if (deck === undefined) return e.feet(cx, cz) / 10
    let y = Math.round(deck * 10)
    while (y > -200 && !e.kind(cx, y, cz)) y--
    return (y + 1) / 10
  }
  /** A set on one street: `P(f, r, up)` is a point `up` metres over its ground, `at(f, r)` is [x, z], `where([x, y, z])` is [f, r]. */
  d.set = (o: number[], yaw: number, deck) => {
    const at = d.along(o, yaw), a = yaw * RAD
    return { yaw, at, deck,
      P: (f, r, up = 0) => { const [x, z] = at(f, r); return [x, d.road(x, z, deck) + up, z] },
      where: (p: number[]) => { const dx = p[0] - o[0], dz = p.at(-1) - o[1]; return [Math.sin(a) * dx - Math.cos(a) * dz, Math.cos(a) * dx + Math.sin(a) * dz] },
      line: (from: number, to: number, r = 0, step = 3) => { const l = [], n = Math.max(1, Math.round(Math.abs(to - from) / step)); for (let i = 0; i <= n; i++) { const f = d.lerp(from, to, i / n); l.push(at(f, typeof r === 'function' ? r(f) : r)) } return l } }
  }

  // ── camera ──
  const hold = () => { const v = d.eye; e.film.lens = v ? { p: v.p, yaw: v.yaw, pitch: v.pitch, fov: v.fov, roll: v.roll } : null; if (v && Math.abs((e.fov ?? 45) - v.fov) > 1e-4) e.fov = v.fov }
  /** Looks from `eye` at `look` (both [x, y, z] in metres); `fov` is the vertical angle, `roll` in degrees. Held until the next one. */
  d.see = (eye: number[], look: number[], fov = 45, roll = 0) => {
    const dx = look[0] - eye[0], dy = look[1] - eye[1], dz = look[2] - eye[2]
    d.eye = { p: [...eye], yaw: Math.atan2(dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz) || 1e-3), fov, roll: roll * RAD }
    hold()
  }
  {
    // The city streams around the page's pose, so the pose reads as the lens while there is one; what the page writes is kept for after.
    const own = d.own('pose', () => ({ ...e.pose, tilt: e.pose.tilt }))
    const seen = { x: (v) => v.p[0], y: (v) => v.p[1], z: (v) => v.p[2], yaw: (v) => globalThis.d.aim?.yaw ?? v.yaw, pitch: (v) => globalThis.d.aim?.pitch ?? v.pitch, tilt: () => undefined }
    for (const k of Object.keys(seen)) Object.defineProperty(e.pose, k, { configurable: true, enumerable: true, get: () => { const v = globalThis.d.eye; return v ? seen[k](v) : own[k] }, set: (v) => { own[k] = v } })
    const frame = d.own('frame', () => e.alive.frame)
    e.alive.frame = function (...a) { const out = frame.apply(e.alive, a); hold(); return out }
  }

  // ── people ──
  // `d.crowd`: true for everyone on the street, false for nobody, or a test of each person. `d.cast` changes or drops (null) each
  // person drawn, whoever they belong to. `d.sitting = false` leaves out everyone in a chair.
  { const folk = d.own('folk', () => e.street.folk); e.street.folk = (...a) => { const l = folk.apply(e.street, a), c = globalThis.d.crowd; return c === true ? l : c === false ? [] : l.filter(c) } }
  /** Puts every source of people through `d.cast` and `d.sitting`, the ones the game added since the last call too. */
  d.wrapFolk = () => {
    if (!e.folk) return
    const raw = e.folk.from.splice(0).map((f) => f.__raw ?? f)
    for (const f of raw) e.folk.from.push(Object.assign((...a) => { const s = globalThis.d; let l = f(...a); if (!s.sitting) l = l.filter((p: { move: { move: { name: string } } }) => p?.move?.move?.name !== 'sit'); return s.cast ? l.map(s.cast).filter(Boolean) : l }, { __raw: f }))
  }
  d.wrapFolk()

  // ── the player ──
  /** Turns the player's own heading and pitch (degrees), apart from the lens; `null` gives it back to the lens. */
  d.face = (yaw: number | null, pitch = 0) => { d.aim = yaw === null ? null : { yaw: yaw * RAD, pitch: pitch * RAD } }
  /** Where the player's feet (or, tumbling, their hips) are, in metres. */
  d.me = () => { const at = e.me.tumble?.pelvisPos ?? e.me.tumble?.at ?? e.me.feet?.at; return at ? [at[0] / 10, at[1] / 10, at[2] / 10] : null }
  /** Walks the player towards [x, z]; true once there. Call it every frame. */
  d.walkTo = ([x, z], near = 0.35, run = false) => {
    const m = d.me(); if (!m) return false
    const dx = x - m[0], dz = z - m[2], far = Math.hypot(dx, dz) > near
    if (far) d.face(Math.atan2(dx, -dz) / RAD)
    e.input.hold('KeyW', far); e.input.hold('ShiftLeft', far && run)
    return !far
  }
  /** Puts the player on their feet at [x, z]. */
  d.stand = async ([x, z], yaw: number) => {
    const eye = d.eye; d.eye = null; d.aim = null; hold()
    if (e.me.on) { e.me.walk(false); await d.frames(3) }
    Object.assign(e.pose, { x, y: d.road(x, z) + 1.7, z, yaw: yaw * RAD, pitch: 0 })
    e.me.walk(true); e.me.view = 'behind'; await d.frames(8); d.face(yaw); d.eye = eye; hold(); await d.frames(4)
  }

  // ── cars ──
  /** Sets a car on the ground at [x, z], leaning with the road. */
  d.lay = (car: { motor: { front: string | number }; size: number[] }, [x, z], yaw: number, deck, lift = 0) => {
    const f = [Math.sin(yaw * RAD), -Math.cos(yaw * RAD)], q = [-f[1], f[0]], reach = 1.4
    const rise = (v: number[]) => (d.road(x + v[0] * reach, z + v[1] * reach, deck) - d.road(x - v[0] * reach, z - v[1] * reach, deck)) / (2 * reach)
    const a = rise(f), b = rise(q), n = d.unit([-(f[0] * a + q[0] * b), 1, -(f[1] * a + q[1] * b)])
    const lean = d.unit([n[2], 0, -n[0], 1 + n[1]]), turn = TURN[car.motor.front] - (yaw * RAD - Math.PI / 2), over = car.size[1] / 2 + 0.5 + lift * 10
    e.alive.place(car, [x * 10 + n[0] * over, d.road(x, z, deck) * 10 + n[1] * over, z * 10 + n[2] * over], mul(lean, [0, Math.sin(turn / 2), 0, Math.cos(turn / 2)]))
  }
  /** Puts a car's middle at [x, y, z] in the air: pitch lifts the nose, roll drops its right side (degrees). */
  d.pose = (car: { motor: { front: string | number } }, [x, y, z], yaw: number, pitch = 0, roll = 0) => {
    const turn = TURN[car.motor.front] - (yaw * RAD - Math.PI / 2), c = Math.cos(yaw * RAD), s = Math.sin(yaw * RAD)
    const about = (ax: number[], a: number) => { const h = a * RAD / 2, k = Math.sin(h); return [ax[0] * k, ax[1] * k, ax[2] * k, Math.cos(h)] }
    e.alive.place(car, [x * 10, y * 10, z * 10], mul(mul(about([c, 0, s], pitch), about([s, 0, -c], roll)), [0, Math.sin(turn / 2), 0, Math.cos(turn / 2)]))
  }
  /** A car's middle `p` (metres), its `yaw` (degrees) and the way it points `f`; null once it is gone. */
  d.pos = (car: { motor: { front: string | number } }) => {
    const w = e.alive.where(car)
    if (!w) return null
    const [x, y, z, k] = w.rot, [a, b, c] = AHEAD[car.motor.front], t = [y * c - z * b, z * a - x * c, x * b - y * a]
    const f = [a + 2 * (k * t[0] + y * t[2] - z * t[1]), b + 2 * (k * t[1] + z * t[0] - x * t[2]), c + 2 * (k * t[2] + x * t[1] - y * t[0])]
    return { p: w.at.map((v: number) => v / 10), yaw: Math.atan2(f[0], -f[2]) / RAD, f }
  }
  /** Holds a car's lamps at [brake, reverse, head], 0 to 1, and its strobes on. Call it again to change them. */
  d.light = (car, lamps, strobes = false) => {
    car.__film = [...lamps, car.motor.front + 1]
    const pieces = e.alive.pieces(car)
    for (const p of [pieces.body, ...(pieces.worn ?? [])]) { if (!p) continue; Object.defineProperty(p, 'lamps', { configurable: true, get: () => car.__film, set() {} }); if (strobes) p.strobes = true }
    if (strobes) car.strobes = true
  }
  /** A car of `model` at [x, z]: `{ hex, finish, color, deck }`. `await d.dressed()` before filming it. */
  d.car = async (model, at: number[], yaw: number, o = {}) => {
    const paint = o.hex ? { respray: { colour: null, matte: false, hex: o.hex, finish: o.finish ?? 4 } } : {}
    const car = await e.carSummon.remake({ model, color: o.color ?? 'Red', ...paint }, { x: at[0] * 10, y: d.road(...at, o.deck) * 10, z: at[1] * 10, yaw: yaw * RAD }, null, undefined, true)
    if (!car) throw new Error(`no car called ${model}`)
    car.__model = model
    d.cars.push(car); d.lay(car, at, yaw, o.deck)
    return car
  }
  /** Waits for every car on the set to have its full mesh; false if one never got it. */
  d.dressed = async (limit = 60_000) => { const t = Date.now(); while (!d.cars.every((c) => !c.alive || e.alive.heroStatus(c).status === 'ready')) { if (Date.now() - t > limit) return false; await d.wait(200) } return true }
  /** The game's own driver takes the car along `points` ([x, z] in metres) at `speed` m/s; null lets go of it. */
  d.pilot = (car, points, speed = 0, offset = 0) => e.alive.pilot(car, points ? new Float32Array(points.flatMap(([x, z]) => [x * 10, z * 10])) : null, offset * 10, speed * 10)
  /** Adds speed to a car, in m/s. */
  d.push = (car, yaw: number, v: number, up = 0) => e.alive.kick(car, [Math.sin(yaw * RAD) * v * 10, up * 10, -Math.cos(yaw * RAD) * v * 10])
  /** Takes the street's own cars away within `radius` metres of [x, z], or those of them that `test(car)` picks. */
  d.clear = ([x, z], radius: number, test = () => true) => { for (const c of e.street.snapshot(x * 10, z * 10, radius * 10)) if (!c.living && test(c)) e.street.remove(c.id) }

  // ── the stage ──
  d.frames = (n) => globalThis.take.frames(n)
  d.wait = (ms: number | undefined) => new Promise((r) => setTimeout(r, ms))
  /** Waits for the city around the lens to be whole and its shaders ready; false when it was not in time. */
  d.settle = async (limit = 60_000) => {
    const t = Date.now()
    for (;;) {
      const s = e.world?.stats, m = e.march
      if (!e.settling && s?.wanted === 0 && s?.stale === 0 && s?.ready > 0 && e.far?.whole && m.shadeDrawn.wanted && m.glassReady) break
      if (Date.now() - t > limit) return false
      await d.wait(100)
    }
    await e.march.whenWarm()
    return true
  }
  /**
   * Clears the set and starts a scene: `{ eye, at, fov, hour, rain, fog, look, sky, crowd, traffic, people, minute, warm, limit }`.
   * `traffic` is 0 (none) to 1, or 'own' for the street's usual. The same `minute` gives the same street every time.
   * Answers whether the city was whole: a take shot on `false` may show unfinished buildings.
   */
  d.scene = async (o) => {
    d.cast = null; d.aim = null; d.each = []; d.sitting = true; d.squad = []
    if (d.gun) d.gun.eye = d.gun.dir = null
    e.me.phoneReading = false
    for (const f of d.strike.splice(0)) f()
    for (const k of ['KeyW', 'KeyS', 'KeyA', 'KeyD', 'Space', 'ShiftLeft']) e.input.hold(k, false)
    e.tempo.rate = 1
    globalThis.take.at(e.clocks.started + ((o.minute ?? 5) - 1) * 60_000 + 1000)
    for (const c of [...d.cars, ...(e.alive.things ?? [])]) if (c?.alive) e.alive.vanish(c)
    await d.frames(3); e.alive.forget(); d.cars = []
    e.police?.clear?.()
    // The last take's tyre marks, debris and broken things go.
    { let done = false; Promise.resolve(e.reset()).finally(() => { done = true }); for (let i = 0; i < 600 && !done; i++) await d.frames(2) }
    if (e.menuPaused) document.querySelector('#realm .esc-resume')?.click()
    if (e.me?.on) e.me.walk(false)
    const traffic = () => e.street.raceTraffic(o.traffic === 'own' ? null : { density: o.traffic ?? 0 })
    const weather = () => { e.hour = o.hour ?? 16; e.fog = o.fog ?? 0; e.rain = o.rain ?? 0 }
    d.crowd = o.crowd ?? true
    if (o.people === false) e.off.add('people'); else e.off.delete('people')
    traffic()
    if (o.sky) { e.realmControls?.sky?.set?.(o.sky); await d.frames(20) }
    weather(); e.pillars?.setLookTheme?.(o.look ?? 'natural')
    if (o.eye) d.see(o.eye, o.at, o.fov ?? 45)
    await d.frames(4); weather()
    const whole = await d.settle(o.limit ?? 60_000)
    const { started, sim } = e.clocks, minute = o.minute ?? 5
    globalThis.take.at(started + minute * 60_000); globalThis.take.seed(minute)
    sim.setEpoch(1_800_000_000 + minute * 60 - sim.worldCursor)
    e.street.reset(); traffic(); e.smoke.clear(); e.debris.clear?.()
    await d.frames(o.warm ?? 30)
    return whole
  }

  // ── takes ──
  /**
   * Films a take: `each(t, dt, f)` stages frame f, told the world seconds since the take began and since the last frame.
   * `rate(f, t)` is how fast the world runs on that frame, which is real slow motion: every frame is simulated and drawn.
   * `pre` world seconds run unseen first. `d.each` holds more functions of the same kind, for props that keep themselves.
   */
  d.film = async ({ id, seconds, pre = 0, rate = () => 1, each }) => {
    const n = Math.round(seconds * 60), rec = globalThis.__rec
    d.wrapFolk()
    const stage = async (t: number, dt: number, f: number) => { await each(t, dt, f); for (const g of d.each) g(t, dt, f) }
    let t = -pre, dt = 0
    for (let f = -Math.round(pre * 60); f < 0; f++) { await stage(t, dt, f); dt = 1 / 60; await d.frames(1); t += dt }
    Object.assign(rec, { shotId: id, frames: 0, maxFrames: n, error: null, mapMs: 0, encMs: 0, postMs: 0 })
    const done = new Promise((ok) => { rec.doneResolve = ok })
    t = 0
    for (let f = 0; f < n && !rec.error; f++) {
      const r = rate(f, t); e.tempo.rate = r
      await stage(t, dt, f)
      if (f === 0) rec.active = true
      await d.frames(1); dt = r / 60; t += dt
    }
    await Promise.race([done, d.wait(15_000)])
    rec.active = false; e.tempo.rate = 1
    if (rec.error) throw new Error(rec.error)
    if (rec.frames !== n) throw new Error(`${id}: ${rec.frames} of ${n} frames arrived`)
    return rec.frames
  }
  /** One frame of what the lens sees, as a picture. */
  d.still = (id) => { const w = d.eye; return d.film({ id, seconds: 1 / 60, each: () => { d.eye = w; hold() } }) }
})()
