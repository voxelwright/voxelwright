// What a driver hears, feels and sees of the tyres (#2017): the real core drives a launch car, the page's own living()
// rides it, and every sound, rumble, mark, puff and thump it asks for is written down. Nothing is drawn or played.
// `--both` prints each drive beside the old guess (the Race Tuner's `tyreCues` at 0).
//
//   node ../kits/test/drive-feedback.mjs
import { crest, createLab, loadCar, openCore, PAD_Y, WIDE_PAD } from '../../engine/test/lib/drive-lab.mjs'
import { createTyres, feelTyres, hearTyres, WHEELS_WORDS } from '../../engine/page/living/tyres.ts'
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
const { living } = await import('../vehicles/living/controller.ts')

const core = openCore(), KMH = 0.36
const none = () => createToldScratch().told
const said = (more) => ({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, ...more })

/**
 * Drives `car` from a standing start to `approach` km/h, then plays `script` ([frames, keys held] rows) through the page:
 * its keys in, its `drive` asks to the core, the core's answer back to it. A row for each frame.
 */
const play = async (car, { boxes = WIDE_PAD, at = [1800, PAD_Y + 3, 4000], rain = 0, approach = 0, cues = 1, script, during }) => {
  const lab = createLab(core, boxes, { rain }), id = lab.spawn(car, at)
  let s = lab.settle(id)
  let keys = [], row = null
  const asks = []
  const piece = { pos: s.pos, rot: s.rot, cell: 1, born: { id, cells: 1, low: [...at], size: [...car.size], com: s.middle.map((v, a) => v - at[a]), faces: new Uint32Array(0) }, destroy() {} }
  const alive = living({
    body: () => null, kind: (_x, y) => (y < PAD_Y ? 6 : 0), send: (ask) => asks.push(ask), wake() {}, piece: () => piece,
    input: {
      held: (code) => keys.includes(code), turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left',
      rumble: (v) => { if (row) row.rumble = v }, pulse: (kind, strength) => row?.pulses.push([kind, strength]),
    },
    hud: { panel: element, cue: () => ({ remove() {} }), card() {}, notice() {} },
    pose: { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 }, ground: () => PAD_Y / 10,
    audio: { drive: (v) => { if (row) row.sound = v }, event: (kind, force) => row?.events.push([kind, force]), horn() {} },
    fx: {
      day: () => 1, rain: () => rain, surface: () => 6, sparks() {}, exhaust() {}, engine() {}, crash() {}, lift() {},
      track: (i, _p, strength) => { if (row) row.marks[i] = strength }, smoke: (p, _v, strength) => row?.smoke.push([p, strength]),
      rubber: (i) => { if (row) row.rubber[i] = 1 }, rubberLift() {},
    },
  })
  alive.tune.tyreCues = cues
  const coming = alive.spawn({ name: car.name, cells: car.cells, size: car.size, low: at, motor: car.motor, controls: 'drive', powertrain: 'combustion' })
  alive.heard(said({ spawned: id }), none())
  const thing = await coming
  alive.mount(thing)
  const rows = []
  const frame = (answers = 1) => {
    row = { sound: null, rumble: null, events: [], pulses: [], marks: [0, 0, 0, 0], smoke: [], rubber: [0, 0, 0, 0] }
    alive.frame(1 / 60)
    for (const ask of asks.splice(0)) if (ask.drive) lab.drive(id, ask.drive.go, ask.drive.turn, ask.drive.rise, ask.drive.boost)
    for (let k = 0; k < answers; k++) {
      const told = lab.advance()
      s = lab.get(id)
      piece.pos = s.pos; piece.rot = s.rot
      alive.heard(said({ step: 1 }), told)
    }
    return { ...row, kmh: Math.hypot(s.vel[0], s.vel[2]) * KMH, feet: s.feet, wheels: s.wheels && structuredClone(s.wheels), gear: alive.telemetry?.gear, rpm: alive.telemetry?.rpm, drifting: alive.telemetry?.drifting, rims: alive.wheelDrive?.rims ? [...alive.wheelDrive.rims] : null }
  }
  keys = ['KeyW']
  for (let i = 0; i < 1500 && s.speed * KMH < approach; i++) frame()
  let i = 0
  for (const [n, held] of script) for (let k = 0; k < n; k++, i++) { keys = held; during?.({ alive, thing, lab, id, i }); rows.push(frame()) }
  return { rows, alive, thing, lab, id, frame }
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
if (process.argv.includes('--both')) {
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
}

console.log('A wheel that slides is heard, seen and felt, and only that wheel:')
{
  const r = now('burnout'), let_go = r.slice(95)
  check(Math.min(...r.slice(20).map(rear)) > 0.5 && most(r, front) === 0, 'a burnout marks under the rear wheels and not the front')
  check(Math.min(...let_go.map(slip)) > 0.8 && most(was('burnout').slice(95), slip) < 0.7, 'the handbrake let go, the wheels still spin and are still heard')
  check(Math.min(...let_go.map((f) => f.rpm)) > 0.9 && let_go.every((f) => f.gear === 1), 'the engine turns with them, in first gear')
  check(let_go.every((f) => Math.min(f.rims[2], f.rims[3]) > 3 * (f.kmh / KMH)), 'the drawn rear wheels go round faster than the road')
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

console.log('A landing is heard once, when it happens and as hard as it is:')
{
  const r = now('hill'), hits = thumps(r), touch = r.findIndex((f, i) => i > 0 && r.slice(0, i).some((g) => g.feet === 0) && f.feet >= 2)
  check(hits.length === 1 && hits[0].i - touch >= 0 && hits[0].i - touch <= 1, `over an 18% hill at 90 km/h, one thump, ${hits[0]?.i - touch} frames after the wheels come down`)
  const low = await play(saloon, { boxes: crest(0.08), at: [2000, PAD_Y + 3, 4040], approach: 120, script: [[200, ['KeyW']]] }), soft = thumps(low.rows)
  check(soft.length <= 1 && (soft[0]?.force ?? 0) < hits[0].force, `a low hill lands softer (${soft[0]?.force.toFixed(2) ?? 'nothing'} against ${hits[0].force.toFixed(2)})`)
}

console.log('Nothing of before is heard after:')
{
  const run = await play(saloon, { ...DRIVES.lock, script: [[40, ['Space']]] })
  check(slip(run.rows.at(-1)) > 0.6, '(it is sliding)')
  run.alive.place?.(run.thing, [1800, PAD_Y + 10, 4000], [0, 0, 0, 1])
  run.alive.mount(null)
  run.alive.mount(run.thing)
  const first = run.frame(0)
  check(slip(first) === 0 && Math.max(...first.marks) === 0, 'got out of and into again, a car starts silent')
}
{
  // The wheels' words, by hand: one wheel, then the next answer before any frame, then frames with no answer.
  const words = (slide, over, land) => { const w = new Uint32Array(WHEELS_WORDS); w[0] = 1; w[1] = 4; for (let i = 0; i < 4; i++) { w[2 + i * 3] = (63 << 16) | (1 << 24); w[3 + i * 3] = (slide << 16) | (land << 24); w[4 + i * 3] = Math.round(over * 32) } return w }
  const feet = Array.from({ length: 4 }, (_, i) => ({ steers: i < 2, drives: i > 1 })), t = createTyres()
  hearTyres(t, words(200, 3, 50)); hearTyres(t, words(0, 0, 0))
  feelTyres(t, feet, 1 / 60)
  check(t.slip > 0.4 && t.land === 50, 'two answers between frames: the slide and the landing in the first are kept')
  feelTyres(t, feet, 1 / 60)
  check(t.land === 0 && t.slip > 0.4, 'a frame with no answer of its own does not land again, and the slide goes on')
  hearTyres(t, words(0, 0, 0))
  for (let i = 0; i < 30; i++) feelTyres(t, feet, 1 / 60)
  check(t.slip < 0.01, 'once the tyre grips it dies away')
}

console.log(failures.length ? `drive-feedback: ${failures.length} FAILED` : 'drive-feedback: ok')
process.exit(failures.length ? 1 : 0)
