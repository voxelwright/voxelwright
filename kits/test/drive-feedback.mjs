// What a driver hears, feels and sees of the tyres (#2017): the real core drives a launch car, the page's own living()
// rides it, and every sound, rumble, mark, puff and thump it asks for is written down. Nothing is drawn or played.
// Crashes too: one answer to each, as hard as what it took of the car.
// `--both` prints each drive beside the old guess (the Race Tuner's `tyreCues` at 0) and each crash beside the old answers (`crashFeel` at 0).
//
//   node ../kits/test/drive-feedback.mjs
import { crest, createLab, FLAT_STRIP, LAUNCH, loadCar, openCore, PAD_Y, WIDE_PAD } from '../../engine/test/lib/drive-lab.mjs'
import { tellMass } from '../../engine/page/living/motor.ts'
import { createTyres, feelTyres, hearTyres, restTyres, WHEELS_WORDS } from '../../engine/page/living/tyres.ts'
import { blowTo, pushOn } from '../../engine/page/living/blows.ts'
import { cockpit } from '../../engine/page/cockpit.ts'
import { playerImpactSpeed } from '../../engine/page/damage-events.ts'
import { WORLD } from '../../engine/page/sound/kinds.ts'
import { hearing } from '../../engine/page/sound/world.ts'
import { createToldScratch } from '../../engine/page/told.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const element = () => ({
  hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '',
  style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  append() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, checkVisibility: () => true,
  querySelector: () => element(), querySelectorAll: () => Array.from({ length: 12 }, element), firstChild: { data: '' },
})
globalThis.document = { documentElement: element(), head: element(), body: element(), createElement: element, getElementById: () => null, querySelector: () => null, addEventListener() {}, removeEventListener() {}, hidden: false }
globalThis.window = globalThis
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.addEventListener = () => {}
globalThis.innerWidth = 1280
globalThis.innerHeight = 720
// One clock for the world and for what listens to it, so that what is heard does not hang on how fast this runs.
let clock = 0
Object.defineProperty(globalThis, 'performance', { value: { now: () => clock * 1000 }, configurable: true })
const { living } = await import('../vehicles/living/controller.ts')

const core = openCore(), KMH = 0.36
const none = () => createToldScratch().told
const said = (more) => ({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, ...more })

/**
 * Drives `car` from a standing start to `approach` km/h, then plays `script` ([frames, keys held] rows) through the page:
 * its keys in, its `drive` asks to the core, the core's answer back to it. A row for each frame.
 */
const play = async (car, { tune = {}, boxes = WIDE_PAD, at = [1800, PAD_Y + 3, 4000], rain = 0, approach = 0, cues = 1, felt = 1, cars = [], carsFirst = false, powertrain = 'combustion', shared = false, rate = 1, script, during }) => {
  clock += 60
  const lab = createLab(core, boxes, { rain }), early = carsFirst ? cars : []
  for (const low of early) lab.spawn(car, low)
  const id = lab.spawn(car, at)
  if (!carsFirst) for (const low of cars) lab.spawn(car, low)
  let s = lab.settle(id)
  let keys = [], row = null
  const asks = [], switches = [], pose = { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 }
  const piece = { pos: s.pos, rot: s.rot, cell: 1, born: { id, cells: 1, low: [...at], size: [...car.size], com: s.middle.map((v, a) => v - at[a]), faces: new Uint32Array(0) }, destroy() {} }
  const alive = living({
    body: () => null, kind: (_x, y) => (y < PAD_Y ? 6 : 0), send: (ask) => asks.push(ask), wake() {}, piece: () => piece,
    input: {
      held: (code) => keys.includes(code), turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left',
      rumble: (v) => { if (row) row.rumble = v }, pulse: (kind, strength) => row?.pulses.push([kind, strength]),
    },
    hud: { panel: element, cue: () => ({ remove() {} }), card() {}, notice() {} },
    pose, ground: () => PAD_Y / 10, rate: () => rate,
    audio: { drive: (v) => { if (row) row.sound = v }, event: (kind, force) => row?.events.push([kind, force]), horn() {} },
    fx: {
      day: () => 1, rain: () => rain, surface: () => 6, sparks: (_at, strength) => row?.sparks.push(strength), exhaust() {}, engine() {}, crash() {}, lift() {},
      track: (i, _p, strength) => { if (row) row.marks[i] = strength }, smoke: (p, _v, strength) => row?.smoke.push([p, strength]),
      rubber: (i) => { if (row) row.rubber[i] = 1 }, rubberLift() {},
    },
  })
  alive.tune.tyreCues = cues
  alive.tune.crashFeel = felt
  Object.assign(alive.tune, tune)
  const context = { currentTime: 0 }
  const voice = { context, play(p, how) { row?.played.push([p, how.force]); return true }, set() {}, hear: () => ({ gain: 1, pan: 0, lp: 20000, late: 0, far: 2 }), listen() {}, flush() {}, hold: () => 0, release() {}, glide() {}, place: () => 0, forget() {}, hush() {}, running: true, told: null, spent: 0, out: null }
  const world = hearing(voice, { ground: () => 0, paving: () => 8, rain: () => 0, under: () => false, flames: () => new Float32Array(0), bodies: () => 0, hour: () => 12, making: () => false, kind: () => 0, crashFelt: () => alive.tune.crashFeel >= 0.5 }, { music: false })
  const coming = alive.spawn({ name: car.name, cells: car.cells, size: car.size, low: at, motor: car.motor, controls: 'drive', powertrain })
  alive.heard(said({ spawned: id }), none())
  const thing = await coming
  alive.mount(thing)
  const rows = []
  const frame = (answers = 1) => {
    const wheels = s.wheels && structuredClone(s.wheels), was = s.pos // what the page has heard, and goes by in this frame
    row = { sound: null, rumble: null, events: [], pulses: [], sparks: [], played: [], struck: [], scrapes: [], marks: [0, 0, 0, 0], smoke: [], rubber: [0, 0, 0, 0] }
    alive.frame(1 / 60)
    const t = alive.telemetry, out = { gear: t?.gear, rpm: t?.rpm, drifting: t?.drifting, rims: alive.wheelDrive?.rims ? [...alive.wheelDrive.rims] : null, road: s.speed }
    for (const ask of asks.splice(0)) {
      if (ask.drive) lab.drive(id, ask.drive.go, ask.drive.turn, ask.drive.rise, ask.drive.boost)
      if (ask.breaks) { lab.core.living_breaks(ask.breaks.id, ask.breaks.on ? 1 : 0); switches.push([ask.breaks.id, ask.breaks.on]) }
      if (ask.weigh) { tellMass(lab.core, ask.weigh.id, ask.weigh.mass); switches.push([ask.weigh.id, ask.weigh.mass.front]) }
    }
    for (let k = 0; k < answers; k++) {
      const told = lab.advance(rate / 60), steps = lab.core.bodies_last_steps()
      s = lab.get(id)
      piece.pos = s.pos; piece.rot = s.rot
      row.struck.push(...structuredClone(told.struck))
      row.scrapes.push(...structuredClone(told.scrapes))
      context.currentTime += 1 / 60; clock += 1 / 60
      world.told(told, new Map())
      // (Someone else's server says what its world did, and not that it took a step: link.ts.)
      alive.heard(said(shared ? {} : { step: true, steps }), told)
    }
    return { ...row, at: was, yaw: pose.yaw, eye: [pose.x - was[0] / 10, pose.y - was[1] / 10, pose.z - was[2] / 10], kmh: Math.hypot(s.vel[0], s.vel[2]) * KMH, feet: s.feet, wheels, ...out }
  }
  keys = ['KeyW']
  for (let i = 0; i < 1500 && s.speed * KMH < approach; i++) frame()
  let i = 0
  for (const [n, held] of script) for (let k = 0; k < n; k++, i++) { keys = held; during?.({ alive, thing, lab, id, i, pace: (r) => { rate = r } }); rows.push(frame()) }
  return { rows, alive, thing, lab, id, frame, switches }
}
const most = (rows, of) => Math.max(...rows.map(of)), slip = (r) => r.sound?.slip ?? 0
const front = (r) => Math.max(r.marks[0], r.marks[1]), rear = (r) => Math.max(r.marks[2], r.marks[3])

const DRIVES = {
  cruise: { approach: 90, script: [[60, ['KeyW']]] },
  burnout: { script: [[90, ['KeyW', 'Space']], [40, ['KeyW']]] },
  lock: { approach: 80, script: [[60, ['Space']]] },
  brakes: { approach: 100, script: [[90, ['KeyS']]] },
  slide: { approach: 80, script: [[36, ['KeyW', 'KeyD', 'Space']], [60, ['KeyW', 'KeyD']]] },
  hill: { boxes: crest(0.18), at: [2000, PAD_Y + 3, 4040], approach: 90, script: [[330, ['KeyW']]] },
}
// Crashes. The car is doing about 85 km/h when it gets there.
const Z = 4000, X = 2400, wide = loadCar('saloon').size[2], WALL = [X, X + 30, PAD_Y, PAD_Y + 40, 3700, 4300, 2], parked = (x, z = Z) => [x, PAD_Y + 3, z]
// Releasing throttle shortly after wall impact (`f=55`, 0.1 s past the f=49 hit) tests one crash + aftermath rather
// than holding full throttle for 1.7 s after #2677 kept the car upright on all 4 wheels (which drives across the
// 0.86 m rebound+crush gap for a genuine second 13.5 km/h hit 0.87 s later).
const CRASHES = {
  'head on into a wall': { boxes: [...WIDE_PAD, WALL], script: [[55, ['KeyW']], [95, []]] },
  'clipping a parked car': { cars: [parked(X, Z + wide - 3)] },
  'into three parked cars': { cars: [parked(X), parked(X + 60), parked(X + 120)] },
  'rubbing along a wall': { boxes: [...WIDE_PAD, [1800, 8000, PAD_Y, PAD_Y + 30, Z + wide + 6, Z + wide + 16, 2]], script: [[8, ['KeyW', 'KeyD']], [150, ['KeyW']]] },
}
// Two things met one after the other, each a crash of its own, and one met in two steps of the solver, which is one.
// Place parked(X, Z + 11) beside a wall edge at Z + 9 (10.5-cell frontal overlap) so the car clips the parked car and
// squarely hits the wall behind it instead of glancing past the outer corner.
const CLIPPED = { 'a car met in two steps': { cars: [parked(X + 37)] }, 'a car met softly, then hard': { cars: [parked(X + 44)] }, 'a car clipped, then the wall behind it': { cars: [parked(X, Z + 11)], boxes: [...WIDE_PAD, [X + 19, X + 49, PAD_Y, PAD_Y + 40, 3700, Z + 9, 2]] } }
Object.assign(CRASHES, CLIPPED)
const crash = (name, felt, car = loadCar('saloon'), more = {}) => play(car, { at: [1800, PAD_Y + 3, Z], approach: 80, script: [[150, ['KeyW']]], ...CRASHES[name], felt, ...more })
/** The crashes a driver was told of: rumble, sparks and bangs, each [frame, how hard]. */
const answers = (rows) => ({
  pulses: rows.flatMap((r, i) => r.pulses.filter(([kind]) => kind === 'crash').map(([, hard]) => [i, hard])),
  sparks: rows.flatMap((r, i) => r.sparks.map((hard) => [i, hard])),
  bangs: rows.flatMap((r, i) => r.played.filter(([p]) => p === WORLD.carBump).map(([, hard]) => [i, hard])),
})
if (process.argv.includes('--both')) {
  const list = (a) => a.map(([i, hard]) => `${(i / 60).toFixed(2)}s ${hard.toFixed(2)}`).join(', ') || 'none'
  for (const name of [...Object.keys(CRASHES), 'over the hill']) for (const felt of [0, 1]) {
    const a = answers((name in CRASHES ? await crash(name, felt) : await play(loadCar('saloon'), { ...DRIVES.hill, felt })).rows)
    console.log(`${name}, ${felt ? 'now   ' : 'before'}  rumble ${list(a.pulses)}\n    bangs ${list(a.bangs)}`)
  }
  // (The guess only ever marks under the rear pair, and numbers them first.)
  for (const [name, options] of Object.entries(DRIVES)) for (const cues of [0, 1]) {
    const { rows } = await play(loadCar('saloon'), { ...options, cues }), at = (of) => Array.from({ length: 10 }, (_, k) => of(rows[Math.floor((k + 0.5) * rows.length / 10)]).toFixed(2)).join(' ')
    console.log(`${name} ${cues ? 'measured' : 'guessed '}  slip ${at(slip)}\n                  rpm  ${at((r) => r.rpm ?? 0)}\n                  gear ${at((r) => r.gear ?? 0)}\n                  load ${at((r) => r.sound?.load ?? 0)}\n                  marks front ${at(cues ? front : () => 0)}  rear ${at(cues ? rear : front)}\n                  thumps ${rows.flatMap((r, i) => r.events.filter(([k]) => k === 'thump').map(([, f]) => `${(i / 60).toFixed(2)}s ${f.toFixed(2)}`)).join(', ') || 'none'}`)
  }
  process.exit(0)
}

const saloon = loadCar('saloon'), told = {}
for (const [name, options] of Object.entries(DRIVES)) told[name] = [await play(saloon, { ...options, cues: 0 }), await play(saloon, options)]
const now = (name) => told[name][1].rows, was = (name) => told[name][0].rows
const thumps = (rows) => rows.flatMap((r, i) => r.events.filter(([k]) => k === 'thump').map(([, force]) => ({ i, force })))

console.log('A car that grips is quiet:')
// (The synthesiser plays nothing under 0.008, sound/dsp.ts.)
check(most(now('cruise'), slip) < 0.008 && most(now('cruise'), (r) => Math.max(...r.marks)) === 0, 'cruising makes no tyre sound and no marks')
{
  const r = now('brakes'), moving = r.slice(3).filter((f) => f.kmh > 30) // (The sound takes three frames to come up.)
  check(Math.min(...moving.map(slip)) > 0.03 && most(moving, slip) < 0.2, `hard braking with ABS scrubs, no more (slip ${most(moving, slip).toFixed(2)}, the guess was ${most(was('brakes'), slip).toFixed(2)})`)
  check(most(r, (f) => Math.max(...f.marks)) === 0 && most(was('brakes'), (f) => Math.max(...f.marks)) > 0, 'and lays no rubber, where the guess laid two lines')
  for (const id of LAUNCH) {
    const { rows } = await play(loadCar(id), { boxes: FLAT_STRIP, at: [200, PAD_Y + 3, 4040], approach: 165, script: [[270, ['KeyS']]] }), stop = rows.findIndex((f) => f.kmh < 1), held = rows.slice(0, stop)
    check(held.filter((f) => f.wheels.abs[0]).length > 30 && most(held, (f) => Math.max(...f.marks)) === 0, `${id} braking from 165 km/h to a stop lays none either (${held.length} frames, ${held.filter((f) => f.wheels.abs[0]).length} with ABS)`)
  }
}

console.log('A wheel that slides is heard, seen and felt, and only that wheel:')
{
  const r = now('burnout'), let_go = r.slice(95)
  check(Math.min(...r.slice(20).map(rear)) > 0.5 && most(r, front) === 0, 'a burnout marks under the rear wheels and not the front')
  check(Math.min(...let_go.map(slip)) > 0.8 && most(was('burnout').slice(95), slip) < 0.7, 'the handbrake let go, the wheels still spin and are still heard')
  check(Math.min(...let_go.map((f) => f.rpm)) > 0.9 && let_go.every((f) => f.gear === 1), 'the engine turns with them, in first gear')
  check(let_go.every((f) => Math.min(f.rims[2], f.rims[3]) > 3 * (f.kmh / KMH)), 'the drawn rear wheels go round faster than the road')
  check(r.slice(10).filter((f) => f.smoke.length).length > 20 && most(now('cruise'), (f) => f.smoke.length) === 0, 'and they smoke, where a cruise does not')
  const { rows } = await play(saloon, { ...DRIVES.burnout, powertrain: 'electric' }), spun = rows.slice(60, 90)
  check(Math.min(...spun.map((f) => f.rpm)) > 0.25 && most(spun, (f) => f.kmh) < 10, `an electric motor is heard to spin up with them too (${Math.min(...spun.map((f) => f.rpm)).toFixed(2)} at ${most(spun, (f) => f.kmh).toFixed(0)} km/h)`)
}
{
  const r = now('lock').slice(15)
  check(Math.min(...r.map(slip)) > 0.6 && most(was('lock').slice(15), slip) < 0.3, `locked rear wheels howl (${Math.min(...r.map(slip)).toFixed(2)}, the guess was ${most(was('lock').slice(15), slip).toFixed(2)})`)
  check(Math.min(...r.map(rear)) > 0.6 && most(r, front) === 0 && r.every((f) => Math.max(...f.rumble ? [f.rumble.slip] : [0]) > 0.6), 'they mark, the front ones do not, and the pad shakes with them')
  check(r.every((f) => Math.abs(f.rims[2]) < 0.3 * (f.kmh / KMH) && f.rims[0] > 0.7 * (f.kmh / KMH)), 'they are drawn stopped while the front ones roll')
}
{
  const r = now('slide')
  check(most(r, (f) => Math.max(...f.rubber)) === 1 && most(now('lock'), (f) => Math.max(...f.rubber)) === 0, 'a slide sideways lays rubber that lasts; locked wheels in a straight line do not')
  const sliding = r.filter((f) => f.drifting)
  check(sliding.length > 30 && new Set(sliding.map((f) => f.gear)).size === 1, `the gear is held through a slide (${[...new Set(sliding.map((f) => f.gear))]}, the guess went through ${[...new Set(was('slide').map((f) => f.gear))]})`)
}

console.log('The road a slide goes to is in the picture:')
for (const id of ['toro_furia_60', 'hoshi_wrt', 'valor_duelist', 'saloon', 'caliber_hawk']) {
  // From the eye to where the car will be a second on, off the middle of the picture. Its half width is 45 degrees on a desk, 21 on a phone held upright.
  const { rows } = await play(loadCar(id), { ...DRIVES.slide, script: [[36, ['KeyW', 'KeyD', 'Space']], [200, ['KeyW', 'KeyD']]] })
  const off = rows.slice(0, -60).map((f, i) => { const to = rows[i + 60].at.map((v, k) => v / 10 - f.at[k] / 10 - f.eye[k]), a = Math.atan2(to[0], -to[2]) - f.yaw; return Math.abs(a - 2 * Math.PI * Math.round(a / 2 / Math.PI)) * 180 / Math.PI })
  check(rows.filter((f) => f.drifting).length > 60 && Math.max(...off) < 25, `${id} in a held slide: where it is in a second is ${Math.max(...off).toFixed(0)} degrees off the middle at the most`)
}

console.log('A landing is heard once, when it happens and as hard as it is:')
{
  const r = now('hill'), hits = thumps(r), touch = r.findIndex((f, i) => i > 0 && r.slice(0, i).some((g) => g.feet === 0) && f.feet >= 2)
  check(hits.length === 1 && hits[0].i - touch >= 0 && hits[0].i - touch <= 1, `over an 18% hill at 90 km/h, one thump, ${hits[0]?.i - touch} frames after the wheels come down`)
  const low = await play(saloon, { boxes: crest(0.08), at: [2000, PAD_Y + 3, 4040], approach: 120, script: [[200, ['KeyW']]] }), soft = thumps(low.rows)
  check(soft.length <= 1 && (soft[0]?.force ?? 0) < hits[0].force, `a low hill lands softer (${soft[0]?.force.toFixed(2) ?? 'nothing'} against ${hits[0].force.toFixed(2)})`)
}

{
  // The whole flight between two frames, as after a hitch: it was never seen in the air, and still lands.
  const r = now('hill'), up = r.findIndex((f) => f.feet === 0), down = r.findIndex((f, i) => i > up && f.feet >= 2)
  const run = await play(saloon, { ...DRIVES.hill, script: [[up - 2, ['KeyW']]] })
  run.frame(down - up + 6)
  const after = [run.frame(), run.frame(), run.frame()], hits = thumps(after)
  check(up > 0 && run.rows.every((f) => f.feet > 0) && hits.length === 1 && hits[0].i === 0, `a hitch from take-off to touchdown (${down - up + 6} answers) still gives one thump (${hits.map((h) => h.force.toFixed(2))})`)
}

console.log('The engine goes by the wheels that drive:')
{
  // Let go at top speed, it rolls for longer than a timer would guess. The wheels follow the road to the end.
  const { rows } = await play(saloon, { boxes: FLAT_STRIP, at: [200, PAD_Y + 3, 4040], approach: 165, script: [[2400, []]] }), rolls = rows.filter((f) => f.road > 20), off = most(rolls, (f) => Math.abs(f.rims[0] - f.road) / f.road)
  check(off < 0.1 && rolls.length > 12 * 60, `coasting for ${(rolls.length / 60).toFixed(0)} s the drawn wheels keep to the road (${(off * 100).toFixed(0)} % off at most)`)
  const end = rows.at(-1)
  check(end.road < 1 && Math.max(...end.rims.map(Math.abs)) < 1 && end.rpm < 0.2, `stopped, they stand and the engine idles (${end.rpm.toFixed(2)})`)
}
{
  const lost = (i) => ({ lab, id, i: at }) => { if (at === 0) lab.loseWheel(id, i) }
  const whole = await play(saloon, { approach: 90, script: [[40, ['KeyW']]] }), three = await play(saloon, { approach: 90, script: [[40, ['KeyW']]], during: lost(2) })
  const gap = most(three.rows.slice(5), (f) => Math.abs(f.rpm - whole.rows[three.rows.indexOf(f)].rpm))
  check(three.rows.at(-1).wheels.gone[2] === 1 && gap < 0.15, `a driven wheel gone, the engine goes by the other (${gap.toFixed(2)} off at most)`)
}
for (const [powertrain, idle, most_, reach] of [['combustion', 0.22, 0.68, 0.35], ['electric', 0.14, 0.62, 0.45]]) {
  // Backing up with the handbrake on, the wheels turn slower than the road goes by. By the road alone it would rev higher.
  const { rows } = await play(saloon, { powertrain, script: [[150, ['KeyS']], [40, ['KeyS', 'Space']]] }), top = saloon.motor.top
  const byRoad = (f) => idle + Math.min(most_, Math.abs(f.road) / (top * reach)), under = most(rows.slice(155), (f) => (f.gear === -1 ? byRoad(f) - f.rpm : 0))
  check(rows[149].gear === -1 && Math.abs(byRoad(rows[149]) - rows[149].rpm) < 0.05 && under > 0.2, `${powertrain}, backing up with the rear wheels held, it revs ${under.toFixed(2)} under what the road alone would say`)
}

console.log('Nothing of before is heard after:')
{
  const run = await play(saloon, { ...DRIVES.lock, script: [[40, ['Space']]] })
  check(slip(run.rows.at(-1)) > 0.6, '(it is sliding)')
  run.alive.mount(null)
  run.alive.mount(run.thing)
  const first = run.frame(0)
  check(slip(first) === 0 && Math.max(...first.marks) === 0, 'got out of and into again, a car starts silent')
  const set = await play(saloon, { ...DRIVES.lock, script: [[40, ['Space']]] })
  set.alive.place(set.thing, [1800, PAD_Y + 10, 4000], [0, 0, 0, 1])
  const put = set.frame(0)
  check(slip(set.rows.at(-1)) > 0.6 && slip(put) === 0 && Math.max(...put.marks) === 0, 'put down elsewhere, it is silent too')
  // A retry puts the car down elsewhere, facing another way.
  const off = (f, yaw) => Math.abs(Math.atan2(Math.sin(f.yaw - yaw), Math.cos(f.yaw - yaw))), quarter = [0, Math.SQRT1_2, 0, Math.SQRT1_2]
  const ride = await play(saloon, { approach: 90, script: [[40, ['KeyW']]] }), turned = ride.rows.at(-1).yaw - Math.PI / 2
  ride.alive.place(ride.thing, [1800, PAD_Y + 10, 2500], quarter)
  const cut = ride.frame(0)
  check(off(ride.rows.at(-1), turned) > 1.5 && off(cut, turned) < 0.1, `put down far off facing another way, the view is behind it in the first frame (${(off(cut, turned) * 57.3).toFixed(0)} degrees off)`)
}
{
  // The wheels' words, by hand: one wheel, then the next answer before any frame, then frames with no answer.
  const words = (slide, over, land, on = 4) => { const w = new Uint32Array(WHEELS_WORDS); w[0] = 1; w[1] = 4 | (on << 8); for (let i = 0; i < 4; i++) { w[2 + i * 3] = (63 << 16) | ((i < on ? 1 : 0) << 24); w[3 + i * 3] = (slide << 16) | (land << 24); w[4 + i * 3] = Math.round(over * 32) } return w }
  const feet = Array.from({ length: 4 }, (_, i) => ({ steers: i < 2, drives: i > 1 })), t = createTyres()
  hearTyres(t, words(0, 0, 0, 0)); hearTyres(t, words(200, 3, 50)); hearTyres(t, words(0, 0, 0))
  feelTyres(t, feet, 1 / 60)
  check(t.slip > 0.4 && t.land === 50, 'in the air, down and rolling on between two frames: the slide and the landing are kept')
  feelTyres(t, feet, 1 / 60)
  check(t.land === 0 && t.slip > 0.4, 'a frame with no answer of its own does not land again, and the slide goes on')
  hearTyres(t, words(0, 0, 0))
  for (let i = 0; i < 30; i++) feelTyres(t, feet, 1 / 60)
  check(t.slip < 0.01, 'once the tyre grips it dies away')
  // It comes to rest on its roof, and is put right later: the fall it never landed from is over.
  hearTyres(t, words(0, 0, 0, 0)); hearTyres(t, words(0, 0, 50, 1)); restTyres(t); hearTyres(t, words(0, 0, 0))
  feelTyres(t, feet, 1 / 60)
  check(t.land === 0, 'asleep before it landed, it does not land when it wakes')
}

{
  // A lorry whose driven wheels are past the four told, and a kerb: one wheel down hard while the others never left.
  const words = new Uint32Array(WHEELS_WORDS), t = createTyres()
  words[0] = 1; words[1] = 4 | (6 << 8)
  for (let i = 0; i < 4; i++) words[3 + i * 3] = 60 << 24
  hearTyres(t, words)
  feelTyres(t, Array.from({ length: 6 }, (_, i) => ({ steers: i < 2, drives: i > 3 })), 1 / 60)
  check(!t.geared && t.land === 0, 'six wheels: with no driven one told, the engine is left to the road speed, and a kerb is no landing')
}

console.log('A crash is answered once, as hard as what it took of the car:')
{
  const hardest = (list) => Math.max(0, ...list.map(([, hard]) => hard))
  const told = {}
  for (const name of Object.keys(CRASHES)) { const run = await crash(name, 1); told[name] = { run, now: answers(run.rows), was: answers((await crash(name, 0)).rows) } }
  const wall = told['head on into a wall'], clip = told['clipping a parked car'], row = told['into three parked cars'], rub = told['rubbing along a wall']
  check(wall.now.pulses.length === 1 && wall.now.bangs.length === 1 && hardest(wall.now.pulses) === 1, `a wall is one jolt and one bang (${wall.now.pulses.length} and ${wall.now.bangs.length}, before ${wall.was.pulses.length} and ${wall.was.bangs.length})`)
  check(wall.now.pulses[0]?.[0] === wall.now.bangs[0]?.[0] && wall.now.sparks[0]?.[0] === wall.now.pulses[0]?.[0], 'felt, seen and heard in the same frame')
  check(clip.now.pulses.length >= 1 && clip.now.pulses.length <= 2 && hardest(clip.now.pulses) < 0.75 * hardest(wall.now.pulses), `clipping a parked car is softer than a wall (${hardest(clip.now.pulses).toFixed(2)}, before ${hardest(clip.was.pulses).toFixed(2)})`)
  check(row.now.pulses.length === 3 && row.now.pulses.length <= row.was.pulses.length, `a row of three cars transfers three chain jolts to the driver (${row.now.pulses.length}, before ${row.was.pulses.length})`)
  check(hardest(rub.now.pulses) < 0.3, `rubbing along a wall is no crash (${hardest(rub.now.pulses).toFixed(2)} at most)`)
  {
    // It goes on for as long as the core says that the body rubs: one stretch, with a start and an end.
    const rows = rub.run.rows, on = rows.map((f, i) => [i, f.scrapes.length]).filter(([, n]) => n).map(([i]) => i), from = on[0], to = on.at(-1)
    const felt = rows.map((f) => f.rumble?.scrape ?? 0), clips = rows.flatMap((f, i) => f.played.filter(([p]) => p === WORLD.carScrape).map(() => i)), sparks = rows.flatMap((f, i) => f.sparks.map(() => i))
    const gap = (at) => Math.max(...at.slice(1).map((i, k) => i - at[k]))
    check(to - from > 45 && on.length > 0.8 * (to - from), `a rub goes on: told for ${on.length} of ${to - from + 1} frames`)
    check(Math.min(...felt.slice(from + 4, to)) > 0.1 && Math.max(...felt.slice(0, from + 1)) === 0 && Math.max(0, ...felt.slice(to + 20)) === 0, `the pad buzzes with it from start to end and not after (${Math.min(...felt.slice(from + 4, to)).toFixed(2)} to ${Math.max(...felt).toFixed(2)})`)
    check(clips.length > 2 && gap(clips) <= 24 && clips[0] - from <= 1 && clips.at(-1) <= to + 1, `it is heard as one sound: ${clips.length} stretches of the clip, ${gap(clips)} frames apart at most`)
    check(sparks.length > 10 && sparks.at(-1) <= to + 1, `and sparks all along (${sparks.length})`)
    const before = (await crash('rubbing along a wall', 0)).rows
    check(before.every((f) => !(f.rumble?.scrape) && !f.played.some(([p]) => p === WORLD.carScrape)), 'the old answers have none of it')
    const clipsOf = (rs) => rs.flatMap((f) => f.played.filter(([p]) => p === WORLD.carScrape).map(([, hard]) => hard)), fast = Math.max(...clipsOf(rows))
    check(now('cruise').every((f) => !f.rumble?.scrape && !f.scrapes.length) && clipsOf(now('cruise')).length === 0, 'the open road does not scrape')
    const along = (more) => play(loadCar('saloon'), { at: [1800, PAD_Y + 3, Z], approach: 80, ...CRASHES['rubbing along a wall'], ...more })
    const buzzes = (rs) => rs.filter((f) => (f.rumble?.scrape ?? 0) > 0.1).length, flown = (rs) => rs.reduce((n, f) => n + f.sparks.length, 0)
    const slow = Math.max(0, ...clipsOf((await along({ approach: 20, script: [[8, ['KeyW', 'KeyD']], [60, []]] })).rows))
    check(slow > 0.1 && slow < 0.6 * fast, `at 20 km/h it scrapes softly (${slow.toFixed(2)}, at 85 km/h ${fast.toFixed(2)})`)
    const theirs = (await along({ shared: true })).rows
    check(buzzes(theirs) > 45 && flown(theirs) > 10, `in a shared world it buzzes and sparks too (${buzzes(theirs)} frames, ${flown(theirs)} sparks)`)
    // At a quarter of the speed most answers move nothing. The same rub lasts four times as long.
    let drop = 0
    const slowly = (await along({ during: ({ i, pace }) => pace(i < 8 ? 1 : 0.25), script: [[8, ['KeyW', 'KeyD']], [400, ['KeyW']]] })).rows, told4 = slowly.map((f, i) => [i, f.scrapes.length]).filter(([, n]) => n).map(([i]) => i)
    for (const f of slowly.slice(told4[0] + 12, told4.at(-1))) if (!((f.rumble?.scrape ?? 0) > 0.1)) drop++
    check(told4.length > 45 && drop === 0 && flown(slowly) > 10, `in slow motion it goes on between steps too (${drop} of ${told4.at(-1) - told4[0] - 12} frames without it, ${flown(slowly)} sparks)`)
    // What the core said last is over once it says no more: the world goes quiet, or a pilot has the wheel. Time that stands still ends nothing.
    const rubbing = (more) => along({ script: [[8, ['KeyW', 'KeyD']], [60, ['KeyW']]], ...more }), scrape = (f) => f.rumble?.scrape ?? 0
    for (const shared of [false, true]) {
      const lost = await rubbing({ shared }), had = scrape(lost.rows.at(-1)), after = Array.from({ length: 60 }, () => lost.frame(0))
      check(had > 0.1 && scrape(after[8]) > 0.1 && after.slice(36).every((f) => scrape(f) < 0.03 && !f.sparks.length && slip(f) < 0.03), `with no answer ${shared ? 'of a shared world ' : ''}for half a second, neither scrape nor tyres go on (${scrape(after.at(-1)).toFixed(2)}, was ${had.toFixed(2)})`)
    }
    const flown_ = await rubbing(), line = new Float32Array([1000, 4000, 9000, 4000]), core = flown_.lab.core, room = core.edits_room(line.length)
    new Float32Array(core.memory.buffer, room, line.length).set(line)
    core.living_pilot(flown_.id, line.length, 0, 200)
    const piloted = Array.from({ length: 60 }, () => flown_.frame())
    check(scrape(flown_.rows.at(-1)) > 0.1 && piloted.slice(36).every((f) => scrape(f) < 0.03 && !f.sparks.length), `nor once a pilot has the wheel (${scrape(piloted.at(-1)).toFixed(2)})`)
    let pace
    const still = await rubbing({ during: (d) => { pace = d.pace } })
    pace(0)
    for (let i = 0; i < 60; i++) still.frame()
    pace(1)
    check(scrape(still.frame()) > 0.1, 'and paused in the middle of one for a second, it goes on after')
    const off = await crash('rubbing along a wall', 1, undefined, { script: [[8, ['KeyW', 'KeyD']], [60, ['KeyW']]] }), was = off.rows.at(-1).rumble?.scrape ?? 0
    off.alive.tune.crashFeel = 0
    const next = off.frame(0)
    check(was > 0.1 && next.rumble?.scrape === 0 && !next.sparks.length, 'switched off in the middle of one, it stops at once')
    const left = await crash('rubbing along a wall', 1)
    left.alive.mount(null); left.alive.mount(left.thing)
    const first = left.frame(0)
    check(!first.rumble?.scrape && !first.sparks.length, 'got out of and into again, it starts without')
  }
  {
    // Where the eye outside is thrown, against the same drive with the tuner's crash camera at 0. (It drives along +x, its right is +z.)
    const shaken = { tune: { chaseJolt: 0 } }, thrown = (a, b) => a.map((f, i) => f.eye.map((v, k) => v - b[i].eye[k])), far = (list) => list.reduce((top, o) => (Math.hypot(...o) > Math.hypot(...top) ? o : top))
    const ways = thrown(wall.run.rows, (await crash('head on into a wall', 1, undefined, shaken)).rows), met = wall.now.pulses[0][0], on = far(ways)
    check(on[0] > 0.35 && on[0] < 0.66 && Math.abs(on[2]) < 0.1, `into a wall the eye goes on ahead by ${on[0].toFixed(2)} m`)
    check(ways.slice(0, met).every((o) => Math.hypot(...o) < 1e-9) && Math.hypot(...ways[met + 45]) < 0.1 * on[0], 'not before it, and it is back within three quarters of a second')
    const hill = DRIVES.hill, down = far(thrown(now('hill'), (await play(saloon, { ...hill, ...shaken })).rows))
    check(down[1] < -0.03 && down[1] > -0.4, `coming down off a hill it dips (${down[1].toFixed(2)} m)`)
    // A bus throws the car back by itself, to its left: no contact of the core's tells it.
    const bus = (by, tune) => play(saloon, { ...DRIVES.cruise, tune, during: ({ alive, thing, i }) => { if (i === 10) alive.hit(thing, [0, 0, 0], [0, 0, 1], 60, 7200, by) } })
    const [hit, flat, before] = [await bus([0, 0, -75]), await bus([0, 0, -75], { chaseJolt: 0 }), await bus()], side = far(thrown(hit.rows, flat.rows)), felt = answers(hit.rows)
    check(felt.pulses.length === 1 && felt.pulses[0][1] > 0.3 && side[2] > 0.1 && Math.abs(side[0]) < 0.05, `thrown left by a bus, the pad jolts and the eye goes right by ${side[2].toFixed(2)} m`)
    check(answers(before.rows).pulses.length === 0, '(a shot at the bodywork is not felt as a crash)')
    const still = await play(saloon, { ...DRIVES.cruise, tune: { chaseJolt: 0 }, during: ({ alive, thing, i }) => { if (i === 10) alive.hit(thing, [0, 0, 0], [0, 0, 1], 60, 7200) } })
    check(far(thrown(flat.rows, still.rows)).every((v) => Math.abs(v) < 1e-9), 'and with the tuner at 0 a bus moves the eye no more than it did')
    // Blows told by hand while it cruises: [frame, the way it is pushed, how much of its speed that takes, where].
    const tell = ({ alive, id, lab }, way, took, off = [0, 0, 0], by = 0) => alive.heard(said({ step: true, steps: 2 }), { ...none(), struck: [{ a: id, b: by, at: lab.get(id).pos.map((v, k) => v + off[k]), speed: took, push: took * 1500, kindA: 12, kindB: 8, flags: 1, took: [took, 0], way }] })
    const cruising = (during) => play(saloon, { ...DRIVES.cruise, during }), calm = await cruising()
    const blows = async (list) => far(thrown((await cruising((d) => { for (const [i, way, took, off, by] of list) if (d.i === i) tell(d, way, took, off, by) })).rows, calm.rows))
    const [second, corner] = [await blows([[15, [-1, 0, 0], 120]]), await blows([[10, [0, 0, -1], 97], [15, [-1, 0, 0], 120]])]
    check(corner[0] > 0.9 * second[0] && corner[0] < 1.1 * second[0], `into a second wall five frames after the first, it is thrown on by all of that one (${corner[0].toFixed(2)} m, ${second[0].toFixed(2)} by it alone)`)
    const [whole, loaded] = [await blows([[10, [-1, 0, 0], 120]]), await blows([[10, [-1, 0, 0], 60], [12, [-1, 0, 0], 120]])]
    check(loaded[0] > 0.8 * whole[0] && loaded[0] < 1.02 * whole[0], `one wall that loads up over two frames is one (${loaded[0].toFixed(2)} m, ${whole[0].toFixed(2)} at once)`)
    // Thrown up by one thing and then by another is two pushes: only the road under it is the landing's.
    const [once, twice, road] = [await blows([[10, [0, 1, 0], 72, , 901]]), await blows([[10, [0, 1, 0], 72, , 901], [13, [0, 1, 0], 72, , 902]]), await blows([[10, [0, 1, 0], 72], [13, [0, 1, 0], 72, [0, -20, 0]]])]
    check(twice[1] < 1.3 * once[1] && Math.abs(road[1] - once[1]) < 0.02, `thrown up by two things it dips ${(-twice[1]).toFixed(2)} m, by one ${(-once[1]).toFixed(2)}, and by the road told twice ${(-road[1]).toFixed(2)}`)
    // Down hard enough for the hull to meet the road after the wheels: told twice, and one landing.
    const thrownUp = (tune) => play(saloon, { ...DRIVES.cruise, approach: 40, tune, script: [[260, ['KeyW']]], during: ({ lab, id, i }) => { if (i === 5) lab.core.living_kick(id, 0, 142, 0) } })
    const [landed, level] = [await thrownUp(), await thrownUp({ chaseJolt: 0 })], dips = thrown(landed.rows, level.rows), dip = far(dips), both = landed.rows.flatMap((f, i) => f.struck.filter((s) => s.way[1] > 0.9 && s.took[0] > 50).map(() => i))
    check(both.length > 0 && landed.rows[both[0] - 1].events.some(([kind]) => kind === 'thump') && dip[1] < -0.2 && dip[1] > -0.36, `a landing that the wheels tell and then the hull dips it ${(-dip[1]).toFixed(2)} m, as one`)
    // Put somewhere: what was under way is over, and an answer that was on its way does not bring it back.
    const put = (before, after) => cruising((d) => {
      if (before && d.i === 9) tell(d, [-1, 0, 0], 200)
      if (d.i === 11) { const at = d.lab.get(d.id); d.alive.place(d.thing, at.pos, at.rot); if (after) tell(d, [-1, 0, 0], 200) }
    })
    const placed = (await put(false, false)).rows
    for (const [name, before, after] of [['before it was put down', true, false], ['told after, and from before', false, true]]) {
      const rows = (await put(before, after)).rows, off = far(thrown(rows.slice(12), placed.slice(12)))
      check(Math.hypot(...off) < 1e-6, `a crash ${name} does not throw it there (${Math.hypot(...off).toFixed(3)} m)`)
      // (It may be one there as well: hit while it was being put down.)
      if (after) { const { pulses, sparks } = answers(rows); check(pulses.length === 1 && sparks.length === 1, `but it is felt in the pad and seen (${pulses.length} and ${sparks.length})`) }
    }
  }
  for (const [name, { now: a }] of Object.entries(told)) {
    if (name === 'a car clipped, then the wall behind it' || name === 'into three parked cars') continue // (Multiple impacts in a chain.)
    const soonAfter = a.pulses.filter(([i, hard], k) => a.pulses.some(([j, harder], m) => m < k && i - j < 15 && harder >= hard))
    check(soonAfter.length === 0, `${name}: no second jolt within a quarter second, unless it is harder`)
  }
  {
    // A fence of boards (kind 10), the width of the street. It is gone through, and told as one knock of what it took.
    const fence = { boxes: [...WIDE_PAD, [X, X + 1, PAD_Y, PAD_Y + 12, 3900, 4200, 10]], script: [[150, ['KeyW']]] }, through = await crash('head on into a wall', 1, undefined, fence), a = answers(through.rows), met = a.pulses[0]?.[0] ?? -1
// (Half a second on and later the car may catch up with a board that lies there: a knock of its own, and no jolt.)
    const broke = a.bangs.filter(([i]) => i < met + 30)
    check(a.pulses.length === 1 && broke.length === 1 && broke[0][0] === met && a.bangs.length <= 2 && hardest(a.pulses) < 0.6 * hardest(wall.now.pulses) && hardest(a.bangs) < hardest(wall.now.bangs), `a board fence is one jolt and one bang, softer than a wall (${hardest(a.pulses).toFixed(2)} against ${hardest(wall.now.pulses).toFixed(2)})`)
    check(through.rows.slice(met).every((f) => f.kmh > 70) && through.rows.every((f) => !(f.rumble?.scrape > 0.1)), `the car goes on at ${Math.min(...through.rows.slice(met).map((f) => f.kmh)).toFixed(0)} km/h and rubs on nothing`)
    // The tuner's switch reaches the core by the page, and a car that is left has its own way back.
    const stopped = await crash('head on into a wall', 1, undefined, { ...fence, during: ({ alive, i }) => { if (i === 0) alive.tune.breakThrough = 0 } })
    check(Math.min(...stopped.rows.map((f) => f.kmh)) < 40 && stopped.switches.length === 1 && stopped.switches[0][1] === false, `switched off in the tuner, the fence takes it down to ${Math.min(...stopped.rows.map((f) => f.kmh)).toFixed(0)} km/h`)
    stopped.alive.mount(null)
    stopped.frame()
    check(stopped.switches.length === 2 && stopped.switches[1][0] === stopped.id && stopped.switches[1][1] === true && through.switches.length === 0, 'and the car got out of is as it was')
  }
  {
    // Where its weight is, by the same switch: told once, told back when the car is left, and only to a car that says where.
    const off = { script: [[30, ['KeyW']]], tune: { weightBalance: 0 } }, toro = loadCar('toro_furia_60'), run = await play(toro, off), even = run.lab.spec(run.id).comX
    run.alive.mount(null)
    run.frame()
    const own = run.lab.spec(run.id).comX, other = await play(saloon, off)
    check(run.switches.length === 2 && run.switches[0][1] === undefined && run.switches[1][1] === toro.motor.mass.front && even - own > 0.8, `the balance switch reaches the core, and goes back when the car is left (${even.toFixed(1)}, then ${own.toFixed(1)})`)
    check(other.switches.length === 0, 'a car that says nothing of its balance is told nothing')
  }
  const hill = [await play(saloon, { ...DRIVES.hill, felt: 0 }), await play(saloon, DRIVES.hill)].map((r) => answers(r.rows).pulses)
  check(hill[1].length <= 1 && hill[0].length > hill[1].length, `a landing is not a string of crashes (${hill[1].length}, before ${hill[0].length})`)

  {
    // It loads up over two frames. The second raises the answer to the whole of it: the shake and the sparks add up to one crash.
    const run = told['a car met softly, then hard'].now, first = run.pulses[0][0], soon = (list) => list.filter(([i]) => i <= first + 5)
    const pulses = soon(run.pulses), sparks = soon(run.sparks), bangs = soon(run.bangs), all = hardest(pulses), sum = sparks.reduce((n, [, hard]) => n + hard, 0)
    check(pulses.length === 2 && pulses[1][0] - pulses[0][0] <= 2 && pulses[0][1] < 0.5 * all && all > 0.5 && Math.abs(sum - all) < 1e-6, `a crash that loads up over two frames is raised to the whole of it, and no second one (${pulses.map(([i, hard]) => `${hard.toFixed(2)} in frame ${i}`).join(', ')}, sparks and shake ${sum.toFixed(2)} in all)`)
    check(bangs.length === 2 && bangs[1][0] - bangs[0][0] <= 2 && bangs[0][1] < 0.6 * bangs[1][1], 'and its two bangs, a frame apart, are one to the ear')
  }
  const twice = told['a car met in two steps'], both = told['a car clipped, then the wall behind it']
  check(twice.now.pulses.length === 1 && twice.now.bangs.length === 1, `a car met in two steps of the solver is one jolt and one bang (${twice.now.pulses.length} and ${twice.now.bangs.length})`)
  const hard2 = both.now.pulses.filter(([, hard]) => hard > 0.5)
  check(hard2.length === 2 && hard2[1][0] - hard2[0][0] < 15 && hard2.every(([i]) => both.now.bangs.some(([j]) => j === i)), `a car clipped and the wall behind it are two (${both.now.pulses.map(([i, hard]) => `${hard.toFixed(2)} in frame ${i}`).join(', ')})`)
  {
    // A row of cars sounds the same whichever of them came into the world first.
    const other = answers((await play(saloon, { at: [1800, PAD_Y + 3, Z], approach: 80, script: [[150, ['KeyW']]], ...CRASHES['into three parked cars'], carsFirst: true })).rows).bangs.map(([i]) => i), one = row.now.bangs.map(([i]) => i)
    check(one.length > 1 && one.join() === other.join(), `a row of cars is heard car by car, in whatever order they were made (frames ${one}, ${other})`)
  }

  // What it costs: the driver is hurt by what the car lost.
  const id = (r) => r.run.id, cost = (r, felt) => Math.max(...r.run.rows.map((f) => playerImpactSpeed(f.struck, id(r), 0, felt)))
  check(cost(clip, true) < 0.6 * cost(clip, false) && cost(wall, true) > 0.85 * cost(wall, false), `clipping a car hurts less than the wall, which hurts as before (${cost(clip, true).toFixed(0)} and ${cost(wall, true).toFixed(0)}, before ${cost(clip, false).toFixed(0)} and ${cost(wall, false).toFixed(0)} cells a second)`)

  // Which way: the ridden car is thrown back, the parked one ahead.
  const first = (r, who) => r.run.rows.flatMap((f) => f.struck).find((s) => blowTo(s, who) > 8), other = row.run.rows.flatMap((f) => f.struck).find((s) => s.a && s.b)
  const back = pushOn(first(wall, id(wall)), id(wall), [1, 0, 0], [0, 1, 0]), ahead = pushOn(other, other.a === id(row) ? other.b : other.a, [1, 0, 0], [0, 1, 0])
  const roof = pushOn({ a: 1, b: 0, way: [0, 0, 1] }, 1, [1, 0, 0], [0, -1, 0]), wheels = pushOn({ a: 1, b: 0, way: [0, 0, 1] }, 1, [1, 0, 0], [0, 1, 0])
  check(wheels[1] === 1 && roof[1] === -1, 'on its roof, a push to the right is a push to the left of who sits in it')
  check(pushOn({ a: 1, b: 0, way: [0, 0, 0] }, 1, [1, 0, 0], [0, 1, 0]) === undefined, 'told by an old server without a way, it has none')
  check(back[0] < -0.8 && ahead[0] > 0.8, `the one that drove into it is pushed back (${back[0].toFixed(2)}), the one it hit ahead (${ahead[0].toFixed(2)})`)
}
{
  // The head goes the other way from the push: into the windscreen, into the seat, or over to the door.
  const still = { active: true, dt: 1 / 60, longAcc: 0, latSpeed: 0, fwdSpeed: 0, vertVel: 0, steer: 0, rough: 0, rain: 0, day: 1, rpm: 0, drifting: false, reducedMotion: false, isDrive: true, topSpeed: 500 }
  const thrown = (push, more = {}) => { const c = cockpit({ panel: element }); c.frame(still); c.jolt('hit', 1, push); let pose; for (let i = 0; i < 7; i++) pose = { ...c.frame({ ...still, ...more }) }; return pose }
  const wall = thrown([-1, 0]), behind = thrown([1, 0]), left = thrown([0, 1]), right = thrown([0, -1])
  check(wall.fwd > 0.1 && behind.fwd < -0.1 && Math.abs(wall.lat) < 0.01, `into a wall the head goes forward (${wall.fwd.toFixed(2)}), hit from behind back (${behind.fwd.toFixed(2)})`)
  check(left.lat < -0.1 && left.roll < 0 && right.lat > 0.1 && right.roll > 0, `hit on the left side it goes left (${left.lat.toFixed(2)}), on the right, right (${right.lat.toFixed(2)})`)
  const calm = thrown([0, 1], { reducedMotion: true })
  check(Object.values(calm).every((v) => v === 0), 'and with reduced motion it stays still')
}

console.log(failures.length ? `drive-feedback: ${failures.length} FAILED` : 'drive-feedback: ok')
process.exit(failures.length ? 1 : 0)
