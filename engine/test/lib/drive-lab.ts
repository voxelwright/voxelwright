// The drive lab (#2017): a car as the game builds it, on made ground, in the real core (`page/core.wasm`), driven by a
// script of inputs. Every run gets its own instance of the core, so a script played twice starts from the same state and
// must give the same trace (`hashOf`). The motor and mass go in through the page's own packing (page/living/motor.ts), and
// a Race Tuner preset changes the inputs and grip as kits/vehicles/living does.
//
// Units are the core's: a cell is 10 cm, speed is cells a second (0.36 km/h), a frame is 1/60 s (two solver steps).
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { curveSteer, DEFAULT_DRIVE_TUNE, driftRise, numbers } from '../../page/living/types.ts'
import { tellMass, tellMotor, withCurb } from '../../page/living/motor.ts'
import { createWheels, readWheels } from '../../page/living/tyres.ts'
import { unrun } from '../../page/runs.ts'
import { createToldScratch, readInto } from '../../page/told.ts'
import type { CoreSubset } from '../../page/core-abi.d.ts'
import type { DriveTune, Motor } from '../../page/living/types.ts'
import type { Wheels } from '../../page/living/tyres.ts'
import type { Model } from '../../page/street-api.ts'
import type { Placed, Told } from '../../page/told.ts'

type DriveCore = CoreSubset<'edits_room' | 'world_forget' | 'bodies_set_env' | 'world_edit' | 'bodies_words' |
  'living_spawn' | 'living_last' | 'living_motor' | 'living_mass' | 'living_drive' | 'living_drive_aux' | 'bodies_advance' |
  'living_spec_ptr' | 'living_damage_get' | 'living_damage_ptr' | 'living_damage_set' | 'living_pilot',
  'living_slides' | 'living_breaks' | 'living_spec_get'>

type DrivenModel = Pick<Model, 'name' | 'body' | 'size'> & { motor: Motor; drive?: { size?: Model['size']; motor?: Motor } }
type LabCar = ReturnType<typeof loadCar>
type Lab = ReturnType<typeof createLab>

export interface LabState extends Pick<Told['live'][number], 'speed' | 'feet' | 'touches'>,
  Partial<Pick<Told['live'][number], 'boosting' | 'wear' | 'wrecked' | 'detachedWheels'>> {
  pos: number[]
  middle: number[]
  rot: Placed['rot']
  steerRad: number
  yawRate: number
  vel: number[]
  wheels?: Wheels
}

interface DriveInput { go?: number; turn?: number; rise?: number; boost?: boolean }
type DriveScript = readonly (readonly [number, DriveInput])[]
interface ReplayOptions {
  boxes?: readonly (readonly number[])[]
  at?: readonly number[]
  approach?: number
  script?: DriveScript | ((frame: number, state: LabState) => DriveInput)
  frames?: number
  rain?: number
  tune?: Partial<DriveTune>
  device?: keyof typeof DEVICES
  setup?: (lab: Lab, id: number) => void
}

interface DriveRow {
  go: number; turn: number; rise: number
  x: number; y: number; z: number
  kmh: number; ahead: number; slip: number; yaw: number; steer: number
  feet: number; touches: number; up: number
}

export type DriveRun = ReturnType<typeof replay>


export const DT = 1 / 60, KMH = 0.36, DEG = 180 / Math.PI
export const PAD_Y = 2400, ASPHALT = 6
/** The five cars Public Release 1 is judged on: Toro Furia 6.0, Hoshi WRT, Valor Duelist, Marconi 3, Caliber Hawk. */
export const LAUNCH = ['toro_furia_60', 'hoshi_wrt', 'valor_duelist', 'saloon', 'caliber_hawk']
export const FLAT_STRIP = [[0, 40000, PAD_Y - 2, PAD_Y, 3800, 4300, ASPHALT]]
export const SKIDPAD = [[0, 5000, PAD_Y - 2, PAD_Y, 2000, 7000, ASPHALT]]
/** Room for a slide that is held for seconds. */
export const WIDE_PAD = [[0, 9000, PAD_Y - 2, PAD_Y, 0, 9000, ASPHALT]]

/** Compiles a core, the page's own by default. Another build's file makes the B of an A/B. */
export const openCore = (path = new URL('../../page/core.wasm', import.meta.url)) => new WebAssembly.Module(readFileSync(path))

/** A Valet car as the page makes it: its record, with what the record leaves out filled in from its model. */
export function loadCar(id: string, { curb = true } = {}) {
  const rec = JSON.parse(readFileSync(new URL(`../../page/valet/${id}.json`, import.meta.url), 'utf8')) as DrivenModel
  const record = { ...rec, ...rec.drive }
  const [w, h, d] = record.size
  return { id, name: record.name, cells: Int32Array.from(unrun(record.body.runs, w * h * d, record.body.palette)), size: record.size, motor: curb ? withCurb(record.motor, id) : record.motor }
}

export const rotate = ([qx, qy, qz, qw]: readonly [number, number, number, number], [vx, vy, vz]: readonly number[]) => {
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx)
  return [vx + qw * tx + (qy * tz - qz * ty), vy + qw * ty + (qz * tx - qx * tz), vz + qw * tz + (qx * ty - qy * tx)]
}
export const wrapAngle = (a: number) => {
  let d = a
  while (d > Math.PI) d -= Math.PI * 2
  while (d < -Math.PI) d += Math.PI * 2
  return d
}

/** Where a damage record keeps its lost wheels (core `LIVING_DAMAGE_DETACHED_WHEELS`). */
const LOST_WHEELS = 2
/** Names of what `living_spec_get` reads back, in its order (core `Bodies::vehicle_spec`). */
export const SPEC = ['mass', 'comX', 'comY', 'comZ', 'rollMoment', 'yawMoment', 'pitchMoment', 'sport', 'heavy', 'grip', 'power', 'top', 'steer', 'tough', 'front', 'feet', 'drives', 'go', 'turn', 'rise']

/** A fresh core with its ground laid (`[x0, x1, y0, y1, z0, z1, kind]` boxes) and nothing in it. */
export function createLab(module: WebAssembly.Module, boxes: readonly (readonly number[])[], { rain = 0 } = {}) {
  const { exports: core } = new WebAssembly.Instance(module, {}) as WebAssembly.Instance & { exports: DriveCore }
  const scratch = createToldScratch(), state = new Map<number, LabState>(), broken = new Set<number>()
  const writeInts = (values: ArrayLike<number>) => { const at = core.edits_room(values.length); new Int32Array(core.memory.buffer, at, values.length).set(values) }
  core.world_forget()
  core.bodies_set_env(0, 0, rain)
  writeInts([5, boxes.length, ...boxes.flat()])
  core.world_edit(-1)

  const ingest = (count: number) => {
    const told = readInto(new Uint32Array(core.memory.buffer, core.bodies_words(), count), scratch)
    for (const b of told.born) {
      const middle = b.low.map((v, a) => v + b.com[a]), s = state.get(b.id)
      // Born again (told its mass, or a bumper gone): the same car about another middle. It has not moved.
      if (s) { const by = rotate(s.rot, middle.map((v, a) => v - s.middle[a])); s.pos = s.pos.map((v, a) => v + by[a]); s.middle = middle }
      else state.set(b.id, { pos: [...middle], middle, rot: [0, 0, 0, 1], speed: 0, feet: 0, touches: 0, steerRad: 0, yawRate: 0, vel: [0, 0, 0] })
    }
    for (const m of told.moves) {
      const s = state.get(m.id)
      if (!s) continue
      const was = s.pos, before = rotate(s.rot, [1, 0, 0])
      s.pos = [...m.pos]; s.rot = [...m.rot]
      s.vel = s.pos.map((v, a) => (v - was[a]) / DT)
      const now = rotate(s.rot, [1, 0, 0])
      s.yawRate = wrapAngle(Math.atan2(now[2], now[0]) - Math.atan2(before[2], before[0])) / DT
    }
    for (const l of told.live) {
      const s = state.get(l.id)
      if (s) Object.assign(s, { speed: l.speed, boosting: l.boosting, feet: l.feet, touches: l.touches, steerRad: l.frame[0], wear: l.wear, wrecked: l.wrecked, detachedWheels: l.detachedWheels })
    }
    for (const w of told.wheels) { const s = state.get(w.id); if (s) readWheels(w.words, s.wheels ??= createWheels()) }
    for (const id of told.broke) broken.add(id)
    return told
  }

  /** Puts a car's low corner at `low`, facing +x. `grip` is a tuner's multiplier, told as the page tells it. */
  const spawn = (car: LabCar, low: readonly number[], { grip = 1 } = {}) => {
    const [w, h, d] = car.size
    writeInts(car.cells)
    ingest(core.living_spawn(w, h, d, low[0], low[1], low[2], 0))
    const id = core.living_last()
    if (!id) throw new Error(`living_spawn failed for ${car.id}`)
    if (!tellMotor(core, id, numbers(car.motor))) throw new Error(`living_motor failed for ${car.id}`)
    if (car.motor.mass && !tellMass(core, id, car.motor.mass)) throw new Error(`living_mass failed for ${car.id}`)
    if (grip !== 1) tellMotor(core, id, numbers({ ...car.motor, grip: car.motor.grip * grip }))
    return id
  }
  const drive = (id: number, go: number, turn = 0, rise = 0, boost = false) => {
    core.living_drive(id, go, turn, rise, 0, 0)
    if (boost) core.living_drive_aux(id, 1, NaN, NaN)
  }
  const advance = (dt = DT) => ingest(core.bodies_advance(dt))
  const step = (id: number, go: number, turn = 0, rise = 0, boost = false) => { drive(id, go, turn, rise, boost); advance(); return state.get(id) }
  const settle = (id: number, secs = 1) => { for (let i = 0; i < Math.round(secs / DT); i++) step(id, 0); return state.get(id) }
  /** What the core holds of a car (`SPEC`), read back from it. */
  const spec = (id: number) => {
    // Spec readback is used only with the full test core, or after replay checks the export.
    const count = core.living_spec_get!(id)
    if (count !== SPEC.length) throw new Error(`living_spec_get gave ${count} floats, not ${SPEC.length}`)
    const floats = new Float32Array(core.memory.buffer, core.living_spec_ptr(), count)
    return Object.fromEntries(SPEC.map((name, i) => [name, floats[i]]))
  }
  /** Knocks wheel `i` off, as a crash does. */
  const loseWheel = (id: number, i: number) => {
    const count = core.living_damage_get(id), words = [...new Int32Array(core.memory.buffer, core.living_damage_ptr(), count)]
    words[LOST_WHEELS] |= 1 << i
    writeInts(words)
    if (!core.living_damage_set(id, count)) throw new Error(`living_damage_set failed for wheel ${i}`)
  }
  /** Has the core drive it along a line of `[x, z]` points at `speed` cells a second, or with no line lets it go. */
  const pilot = (id: number, line: readonly (readonly [number, number])[], speed = -1) => {
    writeInts([...new Int32Array(Float32Array.from(line.flat()).buffer)])
    if (!core.living_pilot(id, line.length * 2, 0, speed)) throw new Error('living_pilot failed')
  }
  return { core, spawn, drive, advance, step, settle, spec, loseWheel, pilot, get: (id: number) => state.get(id), isBroken: (id: number) => broken.has(id) }
}

/** The signed angle (degrees) from where a car points to where it goes: 0 rolling straight, up to 180. Under 1 m/s, 0. */
export function sideslip(s: Pick<LabState, 'rot' | 'vel'>) {
  const [x, , z] = rotate(s.rot, [1, 0, 0]), [vx, , vz] = s.vel
  return Math.hypot(vx, vz) < 10 ? 0 : Math.atan2(x * vz - z * vx, x * vx + z * vz) * DEG
}

/**
 * How each kind of control reaches what a script asks for. A key is there at once. A stick and a trigger travel, and a
 * thumb on glass more slowly: full travel in 100 ms and 150 ms.
 */
export const DEVICES = { keys: 1, pad: 1 / 6, touch: 1 / 9 }

/**
 * Plays a script on a car from a standing start and returns its trace, one row a frame.
 *
 * `approach` km/h is reached first at full throttle, then the script's frames run: `script(frame, state)` gives
 * `{ go, turn, rise, boost }`, or is a list of `[frames, { go, turn, rise, boost }]`.
 */
export function replay(module: WebAssembly.Module, car: LabCar, { boxes = WIDE_PAD, at = [1800, PAD_Y + 3, 4000], approach = 0, script, frames, rain = 0, tune = {}, device = 'keys', setup }: ReplayOptions = {}) {
  const t = { ...DEFAULT_DRIVE_TUNE, ...tune }
  const lab = createLab(module, boxes, { rain }), id = lab.spawn(car, at, { grip: t.tireGrip })
  if (t.slideHold < 0.5) lab.core.living_slides?.(id, 0)
  if (t.breakThrough < 0.5) lab.core.living_breaks?.(id, 0)
  if (t.weightBalance < 0.5 && car.motor.mass?.front !== undefined) { const { front: _, ...mass } = car.motor.mass; tellMass(lab.core, id, mass) }
  // Spawn ingests BORN for this id, and the lab retains its last state even after it breaks.
  let s = lab.settle(id) as LabState
  setup?.(lab, id)
  for (let i = 0; i < 1200 && s.speed * KMH < approach; i++) s = lab.step(id, 1) as LabState
  if (s.speed * KMH < approach) throw new Error(`${car.id} never reached ${approach} km/h`)
  const entry = s.speed * KMH, start = [...s.pos], spec = lab.core.living_spec_get ? lab.spec(id) : null, ask = typeof script === 'function' ? script : scripted(script as DriveScript)
  const total = frames ?? (typeof script === 'function' ? 0 : (script as DriveScript).reduce((n, [f]) => n + f, 0))
  if (!total) throw new Error('a script that is a function needs `frames`')
  const held = { go: approach > 0 ? 1 : 0, turn: 0, rise: 0 }, rate = DEVICES[device], rows: DriveRow[] = [], wheels: Wheels[] = []
  if (!rate) throw new Error(`no device ${device}`)
  for (let i = 0; i < total; i++) {
    const want = ask(i, s)
    for (const axis of ['go', 'turn', 'rise'] as const) held[axis] += Math.max(-rate, Math.min(rate, (want[axis] ?? 0) - held[axis]))
    const turn = curveSteer(held.turn, t.steerCurve), rise = driftRise(held.rise, turn, held.go, s.speed * KMH, t.driftBias)
    s = lab.step(id, held.go, turn, rise, want.boost) as LabState
    if (lab.isBroken(id)) break
    rows.push({ go: held.go, turn, rise, x: s.pos[0], y: s.pos[1], z: s.pos[2], kmh: Math.hypot(s.vel[0], s.vel[2]) * KMH, ahead: s.speed * KMH, slip: sideslip(s), yaw: s.yawRate * DEG, steer: s.steerRad * DEG, feet: s.feet, touches: s.touches, up: rotate(s.rot, [0, 1, 0])[1] })
    if (s.wheels) wheels.push(structuredClone(s.wheels))
  }
  return { car: car.id, entry, start, rows, wheels, broken: lab.isBroken(id), spec }
}
const scripted = (script: DriveScript) => {
  const ends: [number, DriveInput][] = []
  let at = 0
  for (const [n, input] of script) ends.push([at += n, input])
  // The helper is used only when the script supplies at least one segment.
  return (i: number) => (ends.find(([end]) => i < end) ?? ends.at(-1))![1]
}

/** A trace's fingerprint, to the last bit: two runs that differ anywhere differ here. */
export const hashOf = (run: DriveRun) => createHash('sha256').update(Float64Array.from(run.rows.flatMap((r) => Object.values(r)))).digest('hex').slice(0, 16)

/** A run's last frame, and its first. A car wrecked in its first frame has neither, and every number of it is unknown. */
const NONE = { kmh: NaN, yaw: NaN, slip: NaN, z: NaN }
const endOf = (run: DriveRun) => run.rows.at(-1) ?? NONE, startOf = (run: DriveRun) => run.rows[0] ?? NONE

/** How a slide went, from frame `from` (the wheel let go, or the correction begun) to the end of the trace. */
export function slideOf(run: DriveRun, from: number) {
  const slip = run.rows.map((r) => Math.abs(r.slip)), way = Math.sign(run.rows[from]?.slip || 1)
  const peak = slip.length ? Math.max(...slip) : NaN, after = run.rows.slice(from)
  // Wrecked before the part that is measured: there is nothing to say of it.
  if (!after.length) return { peak, at1s: NaN, caught: NaN, over: NaN, snap: NaN, exit: endOf(run).kmh, fullLock: NaN }
  // Caught: the first frame from which it stays under 5 degrees and 10 degrees a second.
  let caught = after.length
  while (caught > 0 && Math.abs(after[caught - 1].slip) < 5 && Math.abs(after[caught - 1].yaw) < 10) caught--
  return {
    peak,
    at1s: run.broken && after.length < 60 ? NaN : Math.abs(after[Math.min(59, after.length - 1)].slip),
    caught: caught === after.length ? NaN : caught * DT,
    /** How far it swung past straight to the other side, and how fast it came back at most. */
    over: Math.max(0, ...after.map((r) => -way * r.slip)),
    // The fastest turn back towards straight, through it too. Under 10 km/h a slip angle is a slow car turning about.
    snap: after.reduce((top, r, i) => {
      const was = i ? after[i - 1] : run.rows[from - 1]
      return was && Math.min(was.kmh, r.kmh) > 10 ? Math.max(top, (-Math.sign(was.slip) * wrapAngle((r.slip - was.slip) / DEG) * DEG) / DT) : top
    }, 0),
    exit: endOf(run).kmh,
    fullLock: after.filter((r) => Math.abs(r.steer) > 30).length * DT,
  }
}

/** A street that climbs `grade` for `run` cells, goes level for `flat`, and falls away again: a San Francisco cross street. */
export function crest(grade: number, run = 400, flat = 60, from = 3000) {
  const boxes = [[0, from, PAD_Y - 2, PAD_Y, 3800, 4300, ASPHALT]], rise = Math.round(run * grade), top = PAD_Y + rise
  for (let k = 1; k <= rise; k++) {
    const a = Math.round((k - 1) / grade), b = Math.round(k / grade)
    boxes.push([from + a, from + b, PAD_Y - 2, PAD_Y + k, 3800, 4300, ASPHALT], [from + 2 * run + flat - b, from + 2 * run + flat - a, PAD_Y - 2, PAD_Y + k, 3800, 4300, ASPHALT])
  }
  boxes.push([from + run, from + run + flat, PAD_Y - 2, top, 3800, 4300, ASPHALT], [from + 2 * run + flat, from + 2 * run + flat + 4000, PAD_Y - 2, PAD_Y, 3800, 4300, ASPHALT])
  return boxes
}

const hold = (kmh: number) => (s: LabState) => Math.max(-1, Math.min(1, (kmh - s.speed * KMH) * 0.15))
const most = (rows: readonly DriveRow[], of: (row: DriveRow) => number) => (rows.length ? Math.max(...rows.map((r) => Math.abs(of(r)))) : NaN)
/** Metres from where the brakes went on to where it first stands still. Held longer, the same pedal backs it up. */
export const stopOf = (run: DriveRun) => { const r = run.rows.find((f) => f.ahead <= 0.2); return r ? Math.hypot(r.x - run.start[0], r.z - run.start[2]) / 10 : NaN }
/** Seconds in the air: no wheel down and nothing else of it touching either. On its roof it is not flying. */
export const airOf = (run: DriveRun) => run.rows.filter((r) => r.feet === 0 && r.touches === 0).length * DT
const reaches = (run: DriveRun, kmh: number) => { const i = run.rows.findIndex((r) => r.kmh >= kmh); return i < 0 ? NaN : (i + 1) * DT }
const full = { go: 1, turn: 1 }
/**
 * The standing set of drives: each a script and what is read off its trace. `go` is held through the slides, as a player
 * does, so what lets a slide go is the steering and not the throttle.
 */
export const DRIVES = {
  launch: { options: { script: [[480, { go: 1 }]] }, read: (r) => ({ 's to 50': reaches(r, 50), 's to 100': reaches(r, 100) }) },
  brake: { options: { approach: 100, script: [[180, { go: -1 }]] }, read: (r) => ({ 'm to stop': stopOf(r) }) },
  slalom: {
    options: { approach: 70, frames: 300, script: (i, s) => ({ go: hold(70)(s), turn: Math.floor(i / 36) % 2 ? -1 : 1 }) },
    read: (r) => ({ 'peak slip': most(r.rows, (f) => f.slip), 'peak yaw/s': most(r.rows, (f) => f.yaw), 'exit km/h': endOf(r).kmh }),
  },
  lane: {
    options: { approach: 110, script: [[21, { go: 0.6, turn: 0.6 }], [21, { go: 0.6, turn: -0.6 }], [60, { go: 0.6 }]] },
    read: (r) => ({ 'm across': Math.abs(endOf(r).z - startOf(r).z) / 10, 'peak slip': most(r.rows, (f) => f.slip), 'left yaw/s': Math.abs(endOf(r).yaw) }),
  },
  release: { options: { approach: 150, script: [[60, full], [60, { go: 1 }]] }, read: (r) => ({ 'peak slip': most(r.rows, (f) => f.slip), 'left yaw/s': Math.abs(endOf(r).yaw) }) },
  lift: { options: { approach: 100, script: [[30, full], [45, { go: 0, turn: 1 }], [45, {}]] }, read: (r) => ({ 'peak slip': most(r.rows, (f) => f.slip), 'left slip': Math.abs(endOf(r).slip) }) },
  wet: { options: { approach: 90, rain: 1, script: [[60, full], [60, { go: 1 }]] }, read: (r) => ({ 'peak slip': most(r.rows, (f) => f.slip), 'left slip': Math.abs(endOf(r).slip) }) },
  tap: { options: { approach: 80, script: [[15, { ...full, rise: 1 }], [30, full], [120, { go: 1 }]] }, read: (r) => slideRead(r, 45) },
  slide: { options: { approach: 80, script: [[36, { ...full, rise: 1 }], [144, full], [150, { go: 1 }]] }, read: (r) => ({ 'held slip': mean(r.rows.slice(100, 180).map((f) => Math.abs(f.slip))), ...slideRead(r, 180) }) },
  catch: { options: { approach: 80, script: [[36, { ...full, rise: 1 }], [24, full], [30, { go: 1, turn: -1 }], [120, { go: 1 }]] }, read: (r) => slideRead(r, 60) },
  crest: {
    options: { boxes: crest(0.18), at: [2400, PAD_Y + 3, 4040], approach: 90, frames: 480, script: (i, s) => ({ go: hold(90)(s) }) },
    read: (r) => ({ 's aloft': airOf(r), 'least up': r.rows.length ? Math.min(...r.rows.map((f) => f.up)) : NaN, 'm aside': Math.abs(endOf(r).z - startOf(r).z) / 10, 'exit km/h': endOf(r).kmh }),
  },
} satisfies Record<string, { options: ReplayOptions; read: (run: DriveRun) => Record<string, number> }>
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length
const slideRead = (run: DriveRun, from: number) => { const s = slideOf(run, from); return { 'peak slip': s.peak, 's to catch': s.caught, 'swings past': s.over, 'snap °/s': s.snap, 'exit km/h': s.exit } }
export const driveOn = (module: WebAssembly.Module, car: LabCar, name: keyof typeof DRIVES, options: ReplayOptions = {}) => { const run = replay(module, car, { ...DRIVES[name].options, ...options }); return { run, read: DRIVES[name].read(run) } }

/** Throttle held, full steering for `turnFor` frames with the handbrake on for the first `held`, then the wheel to `after`. */
export const holdScript = (held: number, { turnFor = 45, after = 0, tail = 180, hand = 1 } = {}) =>
  ([[held, { ...full, rise: hand }], [turnFor - held, full], [tail, { go: 1, turn: after }]] as DriveScript).filter(([n]) => n > 0)
/** Where a small change of the handbrake's hold changes how a slide ends: `holdScript`, one row for every length of hold. */
export function holdSweep(module: WebAssembly.Module, car: LabCar, { kmh = 80, turnFor = 45, step = 3, after = 0, tail = 180, hand = 1, device = 'keys', ...options }: ReplayOptions & { kmh?: number; turnFor?: number; step?: number; after?: number; tail?: number; hand?: number } = {}) {
  const rows: (ReturnType<typeof slideOf> & { held: number })[] = []
  for (let held = 0; held <= turnFor; held += step) {
    rows.push({ held, ...slideOf(replay(module, car, { approach: kmh, script: holdScript(held, { turnFor, after, tail, hand }), device, ...options }), turnFor) })
  }
  return rows
}
