// The director, in the page: `d`. Metres in, the engine's cells out; yaw in degrees clockwise from north, x east, z south.
// Loading this file again keeps the cars on the set and replaces the functions.
// set.ts takes the types out and evaluates the rest as a script: only `import type` and exported types may stand outside the function.
import type { Thing } from '../../../../engine/page/living.ts'
import type { LookThemeId } from '../../../../engine/page/looks.ts'
import type { Move } from '../../../../engine/page/moves.ts'
import type { People, Person } from '../../../../engine/page/people.ts'
import type { Me } from '../../../../engine/page/person.ts'
import type { thing } from '../../../../engine/page/fine.ts'
import type { Quat, Vec3 } from '../../../../engine/page/ragdoll-bridge.ts'
import type { Street } from '../../../../engine/page/street-api.ts'
import type { CarChoice, CarModel } from '../../../../engine/page/summon.ts'
import type { film, FilmLens } from '../../../../games/voxels-world/places/sf/main/film.ts'
import type { RealmControls } from '../../../../games/voxels-world/places/sf/main/local-ui.ts'
import type { ToolsApiDeps } from '../../../../games/voxels-world/places/sf/main/tools-api.ts'
import type { PageEngine } from '../../../../scripts/typescript/page-globals.ts'
import type { PageClock } from './clock.ts'

/** A place on the ground, in metres: [x, z]. */
export type Ground = [x: number, z: number]
/** As many numbers as came in. */
type Same<V> = { -readonly [K in keyof V]: number }

/** A source of the people drawn. The director wraps each one and keeps the game's own on `__raw`. */
export interface PeopleSource { (...args: Parameters<People['from'][number]>): readonly Person[]; __raw?: PeopleSource }

/**
 * The running game as a shoot finds it. set.ts waits for the city before it loads this file, so what a page still booting
 * may lack is here. The second half is what tools-api.ts adds for filming and page-globals.ts does not name.
 */
export interface FilmEngine extends PageEngine {
  readonly march: NonNullable<PageEngine['march']>
  /** Without a `line`, a race's traffic keeps to its density on every street. */
  readonly street: Street & { raceTraffic(race: { density: number } | null): readonly string[] }
  readonly folk: Omit<People, 'from'> & { from: PeopleSource[] }
  /** `tumble` has one of the two: the hips while they fall, the feet as they get up. */
  readonly me: Me & { tumble: { readonly pelvisPos?: Vec3; readonly at?: readonly [number, number, number] } | null }

  readonly film: typeof film
  readonly prop: typeof thing
  readonly clocks: ToolsApiDeps['clocks']
  /** The tools' names, at the places `pickTool` takes. */
  getTools(): string[]
  ensurePlayFeatures?(): Promise<void>
}

/** A car on the set. `__film` is what `d.light` holds its lamps at, `__model` what `d.car` made it from. */
export interface FilmCar extends Thing { __film?: [number, number, number, number]; __model?: CarModel; /** Turns a robotaxi's scanner amber (`d.scanners`). */ stuck?: boolean }
/** One of the street's own cars, as `e.street.snapshot` tells it. */
export type StreetCar = ReturnType<Street['snapshot']>[number]
/** `{ hex, finish, color, deck }`: `hex` is a respray over `color`, `deck` as in `d.road`. */
export interface CarOptions { hex?: string; finish?: number; color?: CarChoice['color']; deck?: number }
/** A car's middle `p` (metres), its `yaw` (degrees) and the way it points, `f`. */
export interface CarPose { p: Vec3; yaw: number; f: Vec3 }

/** A set on one street: f is metres along it, r metres to its right. */
export interface StreetSet {
  yaw: number
  at: (f: number, r?: number) => Ground
  deck: number | undefined
  P: (f: number, r?: number, up?: number) => Vec3
  where: (p: Ground | Vec3) => [f: number, r: number]
  /** Points along the street for `d.pilot`, one every `step` metres; `r` may change with f. */
  line: (from: number, to: number, r?: number | ((f: number) => number), step?: number) => Ground[]
}

/** What `d.scene` starts with. A scene that names its `eye` says what it looks `at` too. */
export type Scene = ({ eye: Vec3; at: Vec3; fov?: number } | { eye?: undefined; at?: undefined; fov?: undefined }) & {
  hour?: number
  rain?: number
  fog?: number
  look?: LookThemeId
  sky?: Parameters<RealmControls['sky']['set']>[0]
  crowd?: Director['crowd']
  /** 0 (none) to 1, or 'own' for the street's usual. */
  traffic?: number | 'own'
  /** `false` turns the drawing of people off. */
  people?: boolean
  minute?: number
  /** Frames to run before the scene is handed over. */
  warm?: number
  /** Milliseconds to wait for the city. */
  limit?: number
}

/** Stages one frame: world seconds since the take began, since the last frame, and the frame's number. */
export type Stage = (t: number, dt: number, f: number) => void | Promise<void>
export interface Take { id: string; seconds: number; pre?: number; rate?: (f: number, t: number) => number; each: Stage }

/** `d`, for the shots. cast.ts adds its part to this. What a member does is said where it is made, below. */
export interface Director {
  eye: Required<FilmLens> | null
  /** The player's own heading and pitch in radians, where they differ from the lens's. */
  aim: { yaw: number; pitch: number } | null
  cars: FilmCar[]
  crowd: boolean | ((person: Person) => boolean)
  cast: ((person: Person) => Person | null) | null
  sitting: boolean
  each: Stage[]
  /** What to take away when the next scene starts. */
  strike: (() => void)[]
  own: <T>(key: string, make: () => T) => T

  RAD: number
  /** One turn after another: `b`, then `a`. */
  mul: (a: Quat, b: Quat) => Quat
  lerp: (a: number, b: number, u: number) => number
  clamp: (v: number, lo: number, hi: number) => number
  ease: (u: number) => number
  mix: (a: readonly number[], b: readonly number[], u: number) => number[]
  /** Metres to the engine's cells. */
  cells: (p: Vec3) => Vec3
  unit: <V extends readonly number[] | readonly []>(v: V) => Same<V>
  yawTo: (a: Ground | Vec3, b: Ground | Vec3) => number
  smooth: (tau: number) => (to: Vec3, dt: number) => Vec3

  along: (from: Ground, yaw: number) => (f: number, r?: number) => Ground
  road: (x: number, z: number, deck?: number) => number
  set: (from: Ground, yaw: number, deck?: number) => StreetSet

  see: (eye: Vec3, look: Vec3, fov?: number, roll?: number) => void
  wrapFolk: () => void

  face: (yaw: number | null, pitch?: number) => void
  me: () => Vec3 | null
  walkTo: (to: Ground, near?: number, run?: boolean) => boolean
  stand: (at: Ground, yaw: number) => Promise<void>

  lay: (car: Thing, at: Ground, yaw: number, deck?: number, lift?: number) => void
  pose: (car: Thing, at: Vec3, yaw: number, pitch?: number, roll?: number) => void
  pos: (car: Thing) => CarPose | null
  light: (car: FilmCar, lamps: [brake: number, reverse: number, head: number], strobes?: boolean) => void
  car: (model: CarModel, at: Ground, yaw: number, options?: CarOptions) => Promise<FilmCar>
  dressed: (limit?: number) => Promise<boolean>
  pilot: (car: Thing, points: Ground[] | null, speed?: number, offset?: number) => boolean
  push: (car: Thing, yaw: number, v: number, up?: number) => void
  clear: (at: Ground, radius: number, test?: (car: StreetCar) => boolean) => void

  frames: PageClock['frames']
  wait: (ms: number) => Promise<void>
  settle: (limit?: number) => Promise<boolean>
  scene: (scene: Scene) => Promise<boolean>
  film: (take: Take) => Promise<number>
  still: (id: string) => Promise<number>
}

declare global {
  /** The director, once set.ts has loaded this file. */
  var d: Director
  /** The page's own functions that the director and the cast wrap, by the name `d.own` keeps them under. */
  var __filmOwn: Map<string, unknown> | undefined
}

(() => {
  const e = globalThis.engine as FilmEngine, RAD = Math.PI / 180, kept: Director | undefined = globalThis.d
  const TURN = [0, Math.PI, -Math.PI / 2, Math.PI / 2], AHEAD = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] // by a car's motor.front
  const mul = (a: Quat, b: Quat): Quat => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]]
  const d = (globalThis.d = { eye: null, aim: null, cars: kept?.cars ?? [], crowd: true, cast: null, sitting: true, each: [], strike: [] } as Partial<Director> as Director) // the rest is put on below and in cast.ts
  /** The page's own function `name` on `on`, kept once, so that loading this file again does not wrap a wrapper. */
  const once = (globalThis.__filmOwn ??= new Map())
  d.own = <T>(key: string, make: () => T) => { if (!once.has(key)) once.set(key, make()); return once.get(key) as T } // one key, one `make`

  // ── numbers ──
  d.RAD = RAD; d.mul = mul
  d.lerp = (a, b, u) => a + (b - a) * u
  d.clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
  d.ease = (u) => { const x = d.clamp(u, 0, 1); return x * x * (3 - 2 * x) }
  d.mix = (a, b, u) => a.map((v, i) => d.lerp(v, b[i], u))
  d.cells = (p) => p.map((v) => v * 10) as Vec3
  d.unit = <V extends readonly number[] | readonly []>(v: V) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l) as Same<V> }
  d.yawTo = (a, b) => Math.atan2(b[0] - a[0], -(b.at(-1)! - a.at(-1)!)) / RAD
  /** A value that follows its target smoothly, the same whatever the slow motion does: `follow(target, dt)`, dt in world seconds. */
  d.smooth = (tau) => { let v: Vec3 | null = null; return (to, dt) => { v ??= [...to]; const k = 1 - Math.exp(-dt / tau); v = v.map((x, i) => x + (to[i] - x) * k) as Vec3; return [...v] } }

  // ── places ──
  /** A street's own axes from a point: `at(f, r)` is f metres along `yaw` and r metres to its right, as [x, z]. */
  d.along = ([x, z], yaw) => { const a = yaw * RAD; return (f, r = 0) => [x + Math.sin(a) * f + Math.cos(a) * r, z - Math.cos(a) * f + Math.sin(a) * r] }
  /** The ground's height in metres; with `deck` (metres), the first floor below that height, for bridges. */
  d.road = (x, z, deck) => {
    const cx = Math.round(x * 10), cz = Math.round(z * 10)
    if (deck === undefined) return e.feet(cx, cz) / 10
    let y = Math.round(deck * 10)
    while (y > -200 && !e.kind(cx, y, cz)) y--
    return (y + 1) / 10
  }
  /** A set on one street: `P(f, r, up)` is a point `up` metres over its ground, `at(f, r)` is [x, z], `where([x, y, z])` is [f, r]. */
  d.set = (o, yaw, deck) => {
    const at = d.along(o, yaw), a = yaw * RAD
    return { yaw, at, deck,
      P: (f, r, up = 0) => { const [x, z] = at(f, r); return [x, d.road(x, z, deck) + up, z] },
      where: (p) => { const dx = p[0] - o[0], dz = p.at(-1)! - o[1]; return [Math.sin(a) * dx - Math.cos(a) * dz, Math.cos(a) * dx + Math.sin(a) * dz] },
      line: (from, to, r = 0, step = 3) => { const l: Ground[] = [], n = Math.max(1, Math.round(Math.abs(to - from) / step)); for (let i = 0; i <= n; i++) { const f = d.lerp(from, to, i / n); l.push(at(f, typeof r === 'function' ? r(f) : r)) } return l } }
  }

  // ── camera ──
  const hold = () => { const v = d.eye; e.film.lens = v ? { p: v.p, yaw: v.yaw, pitch: v.pitch, fov: v.fov, roll: v.roll } : null; if (v && Math.abs((e.fov ?? 45) - v.fov) > 1e-4) e.fov = v.fov }
  /** Looks from `eye` at `look` (both [x, y, z] in metres); `fov` is the vertical angle, `roll` in degrees. Held until the next one. */
  d.see = (eye, look, fov = 45, roll = 0) => {
    const dx = look[0] - eye[0], dy = look[1] - eye[1], dz = look[2] - eye[2]
    d.eye = { p: [...eye], yaw: Math.atan2(dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz) || 1e-3), fov, roll: roll * RAD }
    hold()
  }
  {
    type PoseKey = 'x' | 'y' | 'z' | 'yaw' | 'pitch' | 'tilt'
    // The city streams around the page's pose, so the pose reads as the lens while there is one; what the page writes is kept for after.
    const own: Partial<Record<PoseKey, unknown>> = d.own('pose', () => ({ ...e.pose, tilt: e.pose.tilt }))
    const seen: Record<PoseKey, (v: FilmLens) => number | undefined> = { x: (v) => v.p[0], y: (v) => v.p[1], z: (v) => v.p[2], yaw: (v) => globalThis.d.aim?.yaw ?? v.yaw, pitch: (v) => globalThis.d.aim?.pitch ?? v.pitch, tilt: () => undefined }
    for (const k of Object.keys(seen) as PoseKey[]) Object.defineProperty(e.pose, k, { configurable: true, enumerable: true, get: () => { const v = globalThis.d.eye; return v ? seen[k](v) : own[k] }, set: (v: unknown) => { own[k] = v } })
    const frame = d.own('frame', () => e.alive.frame)
    e.alive.frame = function (...a) { const out = frame.apply(e.alive, a); hold(); return out }
  }

  // ── people ──
  // `d.crowd`: true for everyone on the street, false for nobody, or a test of each person. `d.cast` changes or drops (null) each
  // person drawn, whoever they belong to. `d.sitting = false` leaves out everyone in a chair.
  { const folk = d.own('folk', () => e.street.folk); e.street.folk = (...a) => { const l = folk.apply(e.street, a), c = globalThis.d.crowd; return c === true ? l : c === false ? [] : l.filter(c) } }
  /** Puts every source of people through `d.cast` and `d.sitting`, the ones the game added since the last call too. */
  d.wrapFolk = () => {
    /** The game's moves carry no `name` (moves.ts), so this finds nobody. */
    type Seen = Person & { move?: { move: Move & { name?: string } } }
    if (!e.folk) return
    const raw = e.folk.from.splice(0).map((f) => f.__raw ?? f)
    for (const f of raw) e.folk.from.push(Object.assign((...a: Parameters<PeopleSource>) => { const s = globalThis.d; let l = f(...a); if (!s.sitting) l = l.filter((p: Seen) => p?.move?.move?.name !== 'sit'); return s.cast ? l.map(s.cast).filter(Boolean) as Person[] : l }, { __raw: f }))
  }
  d.wrapFolk()

  // ── the player ──
  /** Turns the player's own heading and pitch (degrees), apart from the lens; `null` gives it back to the lens. */
  d.face = (yaw, pitch = 0) => { d.aim = yaw === null ? null : { yaw: yaw * RAD, pitch: pitch * RAD } }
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
  d.stand = async ([x, z], yaw) => {
    const eye = d.eye; d.eye = null; d.aim = null; hold()
    if (e.me.on) { e.me.walk(false); await d.frames(3) }
    Object.assign(e.pose, { x, y: d.road(x, z) + 1.7, z, yaw: yaw * RAD, pitch: 0 })
    e.me.walk(true); e.me.view = 'behind'; await d.frames(8); d.face(yaw); d.eye = eye; hold(); await d.frames(4)
  }

  // ── cars ──
  /** Sets a car on the ground at [x, z], leaning with the road. */
  d.lay = (car, [x, z], yaw, deck, lift = 0) => {
    const f: Ground = [Math.sin(yaw * RAD), -Math.cos(yaw * RAD)], q: Ground = [-f[1], f[0]], reach = 1.4
    const rise = (v: Ground) => (d.road(x + v[0] * reach, z + v[1] * reach, deck) - d.road(x - v[0] * reach, z - v[1] * reach, deck)) / (2 * reach)
    const a = rise(f), b = rise(q), n = d.unit([-(f[0] * a + q[0] * b), 1, -(f[1] * a + q[1] * b)])
    const lean = d.unit([n[2], 0, -n[0], 1 + n[1]]), turn = TURN[car.motor.front] - (yaw * RAD - Math.PI / 2), over = car.size[1] / 2 + 0.5 + lift * 10
    e.alive.place(car, [x * 10 + n[0] * over, d.road(x, z, deck) * 10 + n[1] * over, z * 10 + n[2] * over], mul(lean, [0, Math.sin(turn / 2), 0, Math.cos(turn / 2)]))
  }
  /** Puts a car's middle at [x, y, z] in the air: pitch lifts the nose, roll drops its right side (degrees). */
  d.pose = (car, [x, y, z], yaw, pitch = 0, roll = 0) => {
    const turn = TURN[car.motor.front] - (yaw * RAD - Math.PI / 2), c = Math.cos(yaw * RAD), s = Math.sin(yaw * RAD)
    const about = (ax: Vec3, a: number): Quat => { const h = a * RAD / 2, k = Math.sin(h); return [ax[0] * k, ax[1] * k, ax[2] * k, Math.cos(h)] }
    e.alive.place(car, [x * 10, y * 10, z * 10], mul(mul(about([c, 0, s], pitch), about([s, 0, -c], roll)), [0, Math.sin(turn / 2), 0, Math.cos(turn / 2)]))
  }
  /** A car's middle `p` (metres), its `yaw` (degrees) and the way it points `f`; null once it is gone. */
  d.pos = (car) => {
    const w = e.alive.where(car)
    if (!w) return null
    const [x, y, z, k] = w.rot, [a, b, c] = AHEAD[car.motor.front], t = [y * c - z * b, z * a - x * c, x * b - y * a]
    const f: Vec3 = [a + 2 * (k * t[0] + y * t[2] - z * t[1]), b + 2 * (k * t[1] + z * t[0] - x * t[2]), c + 2 * (k * t[2] + x * t[1] - y * t[0])]
    return { p: w.at.map((v) => v / 10) as Vec3, yaw: Math.atan2(f[0], -f[2]) / RAD, f }
  }
  /** Holds a car's lamps at [brake, reverse, head], 0 to 1, and its strobes on. Call it again to change them. */
  d.light = (car, lamps, strobes = false) => {
    car.__film = [...lamps, car.motor.front + 1]
    const pieces = e.alive.pieces(car)
    for (const p of [pieces.body, ...(pieces.worn ?? [])]) { if (!p) continue; Object.defineProperty(p, 'lamps', { configurable: true, get: () => car.__film, set() {} }); if (strobes) p.strobes = true }
    if (strobes) car.strobes = true
  }
  /** A car of `model` at [x, z]: `{ hex, finish, color, deck }`. `await d.dressed()` before filming it. */
  d.car = async (model, at, yaw, o = {}) => {
    const paint = o.hex ? { respray: { colour: null, matte: false, hex: o.hex, finish: o.finish ?? 4 } } : {}
    const car: FilmCar | null = await e.carSummon.remake({ model, color: o.color ?? 'Red', ...paint }, { x: at[0] * 10, y: d.road(...at, o.deck) * 10, z: at[1] * 10, yaw: yaw * RAD }, null, undefined, true)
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
  d.push = (car, yaw, v, up = 0) => e.alive.kick(car, [Math.sin(yaw * RAD) * v * 10, up * 10, -Math.cos(yaw * RAD) * v * 10])
  /** Takes the street's own cars away within `radius` metres of [x, z], or those of them that `test(car)` picks. */
  d.clear = ([x, z], radius, test = () => true) => { for (const c of e.street.snapshot(x * 10, z * 10, radius * 10)) if (!c.living && test(c)) e.street.remove(c.id) }

  // ── the stage ──
  d.frames = (n) => globalThis.take.frames(n)
  d.wait = (ms) => new Promise((r) => setTimeout(r, ms))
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
    if (e.menuPaused) document.querySelector<HTMLElement>('#realm .esc-resume')?.click()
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
    const done = new Promise<void>((ok) => { rec.doneResolve = ok })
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
