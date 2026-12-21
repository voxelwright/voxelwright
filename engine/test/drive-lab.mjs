// The drive lab's own check, and the lab at a prompt (#2017). What it drives with is in lib/drive-lab.mjs.
//
//   node engine/test/drive-lab.mjs                           what a car is told reaches the core, and a replay repeats
//   node engine/test/drive-lab.mjs --table [--car saloon]    every standing drive, the five launch cars or those named
//   node engine/test/drive-lab.mjs --sweep [--kmh 80]        a slide for every length of handbrake
//   node engine/test/drive-lab.mjs --ab B                    the same drives as A and as B, what differs in each. B is a Race
//                                                            Tuner preset (.json, `--a` gives A one too) or another core.wasm
//   node engine/test/drive-lab.mjs --trace tap --car saloon  one drive, frame by frame (CSV)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { CURB, tellMotor, withCurb } from '../page/living/motor.ts'
import { LIVING_DAMAGE_LANES } from '../page/vehicle-damage.ts'
import { read } from '../page/told.ts'
import { numbers } from '../page/living/types.ts'
import { defaultPreset, parsePreset } from '../page/race-tuner.ts'
import { HANDLING } from '../sf/fleet.mjs'
import { controlsOf } from '../page/living/types.ts'
import { KEPT } from '../rules/kept.mjs'
import { airOf, ASPHALT, createLab, crest, DRIVES, driveOn, DT, KMH, hashOf, holdScript, holdSweep, LAUNCH, loadCar, openCore, PAD_Y, replay, rotate, slideOf, SPEC, stopOf, WIDE_PAD } from './lib/drive-lab.mjs'

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1] }
const has = (name) => process.argv.includes(`--${name}`)
const core = openCore(), cars = arg('car')?.split(',') ?? LAUNCH
const full = { go: 1, turn: 1 }
const show = (v) => (Number.isNaN(v) ? 'never' : v.toFixed(2))

if (has('table') || has('ab')) {
  // Same car, same script, same start: only the preset or the core differs.
  const side = (file) => (file?.endsWith('.wasm') ? { module: openCore(file), tune: {} } : { module: core, tune: file ? parsePreset(readFileSync(file, 'utf8')).preset.knobs : defaultPreset().knobs })
  const a = side(arg('a')), b = has('ab') ? side(arg('ab')) : null
  for (const id of cars) {
    const car = loadCar(id)
    console.log(`\n${car.name}`)
    for (const name of arg('drive')?.split(',') ?? Object.keys(DRIVES)) {
      const one = driveOn(a.module, car, name, { tune: a.tune }), two = b && driveOn(b.module, car, name, { tune: b.tune })
      const same = two && hashOf(one.run) === hashOf(two.run)
      console.log(`  ${name.padEnd(8)} ${Object.entries(one.read).map(([what, v]) => `${what} ${show(v)}${two && !same ? ` → ${show(two.read[what])}` : ''}`).join(', ')}${same ? '  (same to the bit)' : ''}`)
    }
  }
  process.exit(0)
}
if (has('sweep')) {
  for (const id of cars) {
    console.log(`\n${id}: ${arg('kmh') ?? 80} km/h, throttle held, full steering 45 frames and let go`)
    console.log('  held ms | peak ° | ° at 1 s | s to catch | swings past ° | snap °/s | full lock s | exit km/h')
    for (const r of holdSweep(core, loadCar(id), { kmh: Number(arg('kmh') ?? 80), device: arg('device') ?? 'keys', after: Number(arg('after') ?? 0), hand: Number(arg('hand') ?? 1) })) {
      console.log(`  ${[Math.round(r.held * 1000 / 60), r.peak.toFixed(1), r.at1s.toFixed(1), show(r.caught), r.over.toFixed(1), r.snap.toFixed(0), r.fullLock.toFixed(2), r.exit.toFixed(0)].map((v, i) => String(v).padStart([7, 6, 8, 10, 13, 8, 11, 9][i])).join(' | ')}`)
    }
  }
  process.exit(0)
}
if (has('trace')) {
  const { run } = driveOn(core, loadCar(cars[0]), arg('trace'))
  console.log(Object.keys(run.rows[0] ?? {}).join())
  for (const r of run.rows) console.log(Object.values(r).map((v) => +v.toFixed(3)).join())
  process.exit(0)
}

let failures = 0, checked = 0
const check = (ok, what) => { checked++; if (!ok) failures++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`) }
const near = (a, b, by = 1e-4) => Math.abs(a - b) <= Math.max(by, Math.abs(b) * by)

console.log('What a car is told reaches the core:')
for (const id of LAUNCH) {
  const car = loadCar(id), lab = createLab(core, WIDE_PAD), thing = lab.spawn(car, [1800, PAD_Y + 3, 4000])
  lab.drive(thing, 0.6, -0.3, 0.25)
  const spec = lab.spec(thing), m = car.motor, table = HANDLING[id]
  check(near(spec.mass, CURB[id].mass, 1e-3) && spec.yawMoment > spec.rollMoment, `${id} weighs ${spec.mass.toFixed(0)} kg (yaw moment ${spec.yawMoment.toFixed(0)} kg·m²)`)
  check(near(spec.sport, m.sport) && near(spec.heavy, m.heavy) && m.sport !== undefined && m.heavy !== undefined, `${id} traits sport ${spec.sport.toFixed(2)}, heavy ${spec.heavy.toFixed(2)}`)
  check(['grip', 'power', 'top', 'steer', 'tough', 'front'].every((k) => near(spec[k], m[k])) && spec.feet === m.feet.length && spec.drives === m.feet.filter((f) => f.drives).length, `${id} motor: grip ${spec.grip.toFixed(2)}, power ${spec.power}, top ${spec.top}, steer ${spec.steer.toFixed(2)}, ${spec.drives} driven wheels`)
  check(near(spec.go, 0.6) && near(spec.turn, -0.3) && near(spec.rise, 0.25), `${id} holds the controls it was told`)
  for (let i = 0; i < 80; i++) lab.advance()
  const later = lab.spec(thing)
  check(later.go === 0 && later.turn === 0 && later.rise === 0, `${id} lets go of them a second after it was last told`)
  // The tuner tells the whole motor again for a new grip: what it weighs and its traits must outlive that.
  tellMotor(lab.core, thing, numbers({ ...m, grip: m.grip * 0.8 }))
  const tuned = lab.spec(thing)
  if (m.mass.front !== undefined) {
    const xs = m.feet.map((f) => f.at[0]), [rear, ahead] = [Math.min(...xs), Math.max(...xs)], on = (q) => (q.comX - rear) / (ahead - rear)
    check(near(on(spec), m.mass.front, 2e-3) && near(on(tuned), m.mass.front, 2e-3), `${id} carries ${(on(spec) * 100).toFixed(1)} in 100 of its weight on its front axle, also under a tuned grip`)
    const nose = Math.asin(rotate(lab.settle(thing, 2).rot, [1, 0, 0])[1]) * 180 / Math.PI
    check(Math.abs(nose) < 0.3, `${id} stands level on it (nose up ${nose.toFixed(2)}°)`)
  }
  check(near(tuned.grip, m.grip * 0.8) && tuned.mass === spec.mass && tuned.sport === spec.sport && tuned.heavy === spec.heavy, `${id} keeps its mass and traits under a tuned grip`)
  if (table) check(table.mass === CURB[id].mass && table.sport === CURB[id].sport && table.heavy === CURB[id].heavy, `${id} agrees with the handling table`)
}
for (const [id, curb] of Object.entries(CURB)) {
  const table = HANDLING[id]
  if (table && !LAUNCH.includes(id)) check(table.mass === curb.mass && table.sport === curb.sport && table.heavy === curb.heavy, `${id} agrees with the handling table`)
}
{
  const motor = loadCar('saloon', { curb: false }).motor, told = { ...motor, sport: 0.1, heavy: 0.2, mass: { mass: 900 } }
  check(withCurb(told, 'saloon') === told, 'what a record says is kept over the table')
  const toro = loadCar('toro_furia_60', { curb: false }).motor, { mass, front } = CURB.toro_furia_60, filled = (m) => withCurb({ ...toro, mass: m }, 'toro_furia_60').mass
  check(filled({ mass })?.front === front && filled({ mass: 900 }).mass === 900, 'a car saved with its weight and not where that is, is told where')
  check([{ mass, front: 0.6 }, { mass, com: [20, 5, 11] }].every((m) => filled(m) === m), 'one that says where keeps that')
  check(filled({ front: 0.6 }).mass === mass && filled({ front: 0.6 }).front === 0.6 && filled({ com: [20, 5, 11] }).mass === mass, 'one that says where and not how much weighs what its model does')
  const moments = [700, 2800, 2200]
  check(filled({ mass }).moments[1] === CURB.toro_furia_60.yawMoment && filled({ mass, moments }).moments === moments
    && !filled({ mass: 900 }).moments, 'Toro yaw inertia applies only to stock ballast')
  const back = controlsOf(JSON.parse(JSON.stringify({ scheme: 'drive', motor: withCurb(toro, 'toro_furia_60') })))
  check(back?.motor.mass?.front === front && back.motor.mass.com === undefined, 'where its weight is comes through a shared world')
  check([0, 1, -0.2, 'x', null].every((bad) => controlsOf({ scheme: 'drive', motor: { ...toro, mass: { mass, front: bad } } })?.motor.mass.front === undefined), 'a share that is none is not taken')
  check(withCurb(motor, 'no-such-car') === motor && withCurb(motor, undefined) === motor && withCurb(motor, 'constructor') === motor, 'a car no table names is left as it is')
  const legacyToro = { ...toro, power: 165, top: 625, grip: 1.45, steer: 0.56, sport: 1, heavy: 0.05 }
  const upToro = withCurb(legacyToro, 'toro_furia_60')
  for (const key of ['power', 'top', 'grip', 'steer']) {
    check(toro[key] === HANDLING.toro_furia_60[key] && upToro[key] === toro[key], `delivered and upgraded Toro ${key} agree with HANDLING`)
  }
  const customToro = { ...legacyToro, grip: 1.2, mass: { mass: 1590, front: 0.46 } }
  check(withCurb(customToro, 'toro_furia_60') === customToro, 'custom or Race-Tuner Toro motor is kept untouched')
  const hawkMotor = loadCar('caliber_hawk', { curb: false }).motor
  const legacyHawk = { ...hawkMotor, power: 150, top: 600, grip: 1.3, steer: 0.58, sport: 0.85, heavy: 0.1 }
  const upHawk = withCurb(legacyHawk, 'caliber_hawk')
  const upPatrolHawk = withCurb(legacyHawk, 'caliber_hawk_patrol')
  check(upHawk.power === HANDLING.caliber_hawk.power && upHawk.top === HANDLING.caliber_hawk.top && upHawk.grip === HANDLING.caliber_hawk.grip && upHawk.sport === HANDLING.caliber_hawk.sport && upHawk.heavy === HANDLING.caliber_hawk.heavy, 'pinned pre-tuning Hawk record upgrades to HANDLING')
  check(upPatrolHawk.power === HANDLING.caliber_hawk.power && upPatrolHawk.grip === HANDLING.caliber_hawk.grip && upPatrolHawk.sport === HANDLING.caliber_hawk.sport && upPatrolHawk.heavy === HANDLING.caliber_hawk.heavy, 'pinned pre-tuning marked patrol Hawk record upgrades to match civilian Hawk')
  const customHawkTough = { ...legacyHawk, tough: 600, mass: { mass: 1780 } }
  const customHawkBallast = { ...legacyHawk, mass: { mass: 2200 } }
  check(withCurb(customHawkTough, 'caliber_hawk') === customHawkTough && controlsOf({ scheme: 'drive', motor: customHawkTough, husk: { id: 'caliber_hawk' } })?.motor.power === 150, 'old Hawk with custom toughness is not retuned')
  check(withCurb(customHawkBallast, 'caliber_hawk') === customHawkBallast && controlsOf({ scheme: 'drive', motor: customHawkBallast, husk: { id: 'caliber_hawk' } })?.motor.grip === 1.3, 'old Hawk with custom ballast is not retuned')
}

{
  // A car a shared world saved before cars were told their weight, and the cars a rule brings with no page between.
  const motor = loadCar('saloon', { curb: false }).motor, saved = { scheme: 'drive', motor, husk: { id: 'saloon' } }
  check(controlsOf(saved)?.motor.mass?.mass === CURB.saloon.mass, 'a saved car that names its model is told its weight')
  check(controlsOf({ scheme: 'drive', motor })?.motor.mass === undefined, 'a saved thing that names none weighs its cells')
  check(KEPT.kart(0).motor.mass?.mass === CURB.kart.mass && KEPT.car(0).motor.mass?.mass === CURB.coupe.mass, "a rule's kart and car weigh what a summoned one does")
}

console.log('The measures read what they say:')
{
  const row = (r) => ({ x: 0, z: 0, kmh: 50, ahead: 50, slip: 0, yaw: 0, steer: 0, feet: 4, touches: 0, ...r })
  const back = { start: [0, 0, 0], rows: [row({ x: 200, ahead: 20 }), row({ x: 250, ahead: 0 }), row({ x: 100, ahead: -20 })] }
  check(stopOf(back) === 25, 'a stop is read where it first stands still, not where it backs up to')
  check(airOf({ rows: [row({ feet: 0 }), row({ feet: 0, touches: 3 }), row({})] }) === 1 / 60, 'a car sliding on its roof is not in the air')
  check(near(slideOf({ rows: [row({ slip: 1 }), row({ slip: -1 })] }, 1).snap, 120), 'a slide that swings through straight is read through it')
  // A car wrecked before the measured part, or at once: its numbers are unknown, and nothing throws.
  const cut = slideOf({ broken: true, rows: Array.from({ length: 30 }, () => row({ slip: 12 })) }, 45), gone = { broken: true, start: [0, 0, 0], rows: [], wheels: [] }
  check(cut.peak === 12 && cut.exit === 50 && Number.isNaN(cut.at1s) && Number.isNaN(cut.snap), 'a car wrecked mid-slide says what it did until then, and nothing of after')
  const said = Object.entries(DRIVES).flatMap(([name, d]) => Object.entries(d.read(gone)).filter(([what, v]) => !Number.isNaN(v) && what !== 's aloft').map(([what]) => `${name} ${what}`))
  check(said.length === 0, `a car wrecked at once has no numbers (${said.join() || 'none'})`)
  for (const held of [0, 21, 45]) check(holdScript(held).slice(0, -1).reduce((n, [f]) => n + f, 0) === 45 && holdScript(held).reduce((n, [f, c]) => n + (c.rise ? f : 0), 0) === held, `a hold of ${held} frames is ${held} frames of 45`)
  // Into a wall its bumper goes and it is born again, and a weak enough car is a wreck. Neither may read as a jump.
  const wall = [[0, 6000, PAD_Y - 2, PAD_Y, 3000, 5000, WIDE_PAD[0][6]], [4000, 4040, PAD_Y, PAD_Y + 60, 3000, 5000, WIDE_PAD[0][6]]], saloon = loadCar('saloon')
  for (const [tough, wrecked] of [[saloon.motor.tough, false], [40, true]]) {
    const run = replay(core, { ...saloon, motor: { ...saloon.motor, tough } }, { boxes: wall, at: [100, PAD_Y + 3, 4000], approach: 160, script: [[600, { go: 1 }]] })
    const top = Math.max(...run.rows.map((r) => r.kmh))
    check(run.broken === wrecked && (run.rows.length === 600) === !wrecked && top < 200 && near(run.spec.mass, CURB.saloon.mass, 1e-3), `a saloon that takes ${tough} into a wall at 160 km/h ${wrecked ? `is a wreck, and its trace ends there (${run.rows.length} frames` : `lives, and is read to the end (${run.rows.length} frames`}, at most ${top.toFixed(0)} km/h)`)
  }
}

console.log('The wheels tell what they do:')
{
  const car = loadCar('saloon'), top = (run, of) => Math.max(...run.wheels.map((w) => Math.max(...w[of])))
  const grips = replay(core, car, { approach: 100, script: [[60, { go: 0.4 }]] }), brakes = replay(core, car, { approach: 100, script: [[60, { go: -1 }]] }), locks = replay(core, car, { approach: 80, script: [[60, { rise: 1 }]] })
  check(top(grips, 'over') < 0.1 && top(grips, 'slide') < 2, `a car that grips does not slide (${top(grips, 'over').toFixed(2)} of its best slip)`)
  check(top(brakes, 'over') > 0.6 && top(brakes, 'over') < 1 && brakes.wheels.some((w) => w.abs[0]), `ABS holds the tyres under what they grip best at (${top(brakes, 'over').toFixed(2)})`)
  check(locks.wheels.slice(10).every((w) => w.over[2] > 2 && w.slide[2] > 80 && w.over[0] < 0.5), 'the handbrake locks the rear wheels and leaves the front ones rolling')
  // Dropped a metre on the flat it lands at what it falls at. Down a hill the road falls away under it, and it lands softer.
  const lab = createLab(core, WIDE_PAD), id = lab.spawn(car, [1800, PAD_Y + 13, 4000])
  let hit = 0, fell = 0
  for (let i = 0; i < 60 && !hit; i++) { const was = lab.get(id).vel[1]; lab.step(id, 0); hit = Math.max(...lab.get(id).wheels.land); if (!hit) fell = Math.min(fell, was, lab.get(id).vel[1]) }
  check(Math.abs(hit + fell) < 6, `dropped, it lands at ${hit} where it fell at ${(-fell).toFixed(0)} cells/s`)
  const over = replay(core, car, { boxes: crest(0.08), at: [2000, PAD_Y + 3, 4040], approach: 120, frames: 200, script: () => ({ go: 0.6 }) })
  const down = over.rows.findIndex((r, i) => i > 3 && over.rows[i - 1].feet === 0 && r.feet > 0), falls = -(over.rows[down - 1].y - over.rows[down - 2].y) * 60, road = 0.08 * over.rows[down - 1].kmh / 0.36
  check(down > 0 && Math.abs(Math.max(...over.wheels[down].land) - (falls - road)) < 12, `over a hill it falls at ${falls.toFixed(0)}, the road at ${road.toFixed(0)}, and it lands at ${Math.max(...over.wheels[down].land)}`)
}

{
  // Who tells its wheels: a car someone has driven, from its first order, with nothing of what a pilot did before.
  const car = loadCar('saloon'), lab = createLab(core, WIDE_PAD), id = lab.spawn(car, [1800, PAD_Y + 3, 4000])
  const quiet = Array.from({ length: 30 }, () => lab.advance().wheels.length)
  lab.pilot(id, [[1000, 4000], [8000, 4000]], 280)
  for (let i = 0; i < 300; i++) { if (i === 150) lab.drive(id, 1); quiet.push(lab.advance().wheels.length) } // (An order while the pilot steers takes nothing.)
  const fast = lab.get(id).speed
  lab.pilot(id, [])
  lab.core.living_place(id, 1800, PAD_Y + 20, 4000, 0, 0, 0, 1)
  for (let i = 0; i < 120; i++) quiet.push(lab.advance().wheels.length)
  check(quiet.every((n) => n === 0) && fast > 200, `nobody at the wheel, or a pilot (${(fast * KMH).toFixed(0)} km/h): not a word`)
  const s = lab.step(id, 0.2)
  check(s.wheels && Math.max(...s.wheels.slide) < 20 && Math.max(...s.wheels.land) === 0, `taken over standing, its first word is of now (slide ${s.wheels && Math.max(...s.wheels.slide)}, landing ${s.wheels && Math.max(...s.wheels.land)})`)
  // Asleep it says nothing, and woken it has nothing to say until a step has run.
  let still = 0
  for (let i = 0; i < 1200 && still < 5; i++) still = lab.advance().live.length ? 0 : still + 1
  lab.core.living_kick(id, 20, 0, 0)
  const woken = lab.advance(0).wheels.length, moved = lab.advance().wheels.length
  check(still === 5 && woken === 0 && moved === 1, `pushed awake, it speaks once it has moved and not before (${woken}, then ${moved})`)
}
{
  // Slow motion: most answers move nothing, and those must not say that a spinning wheel grips.
  const car = loadCar('saloon'), lab = createLab(core, WIDE_PAD), id = lab.spawn(car, [1800, PAD_Y + 3, 4000])
  lab.settle(id)
  for (let i = 0; i < 60; i++) lab.step(id, 1, 0, 1)
  const slides = []
  let answers = 0
  for (let i = 0; i < 120; i++) { lab.drive(id, 1, 0, 1); answers++; const told = lab.advance(DT * 0.15); if (told.wheels.length) slides.push(lab.get(id).wheels.slide[2]) }
  check(slides.length > 10 && slides.length < answers && Math.min(...slides) > 60, `a burnout at 0.15 of the speed: ${slides.length} of ${answers} answers tell, the rear slide never under ${Math.min(...slides)}`)
}

console.log('A slide is the driver\'s to hold, steer and catch:')
for (const id of LAUNCH) {
  const car = loadCar(id), holds = [6, 9, 12, 15, 18, 21, 24, 27, 30, 33, 36, 39, 42, 45]
  // Throttle held, full steering 45 frames with the handbrake for the first so many, then the wheel let go or put over.
  const at1s = (kmh, after, device) => holds.map((held) => { const s = slideOf(replay(core, car, { approach: kmh, device, script: holdScript(held, { after, tail: 75 }) }), 45); return Number.isNaN(s.at1s) ? 180 : s.at1s })
  const jump = (v) => Math.max(...v.slice(1).map((x, i) => Math.abs(x - v[i])))
  const off = Object.fromEntries([50, 80, 120].map((kmh) => [kmh, at1s(kmh, 0)])), over = Object.fromEntries([80, 120].map((kmh) => [kmh, at1s(kmh, -1)]))
  const jumps = [...Object.values(off), at1s(80, 0, 'pad'), at1s(80, 0, 'touch')].map(jump)
  check(Math.max(...jumps) < 15, `${id}: 50 ms more of handbrake never decides it, on keys, stick or glass (${Math.max(...jumps).toFixed(0)}° at most)`)
  const worse = Math.max(...[80, 120].flatMap((kmh) => over[kmh].map((x, i) => x - Math.max(off[kmh][i], 10))))
  check(worse < 5, `${id}: opposite lock never ends worse than letting go (${Math.max(0, worse).toFixed(0)}° worse at most)`)
  // Steering and throttle held on after the hand comes off: the slide stays, at an angle, for as long as they are.
  const held = (pull, kmh, turn = 1, rain = 0) => {
    const run = replay(core, car, { approach: kmh, rain, script: [[pull, { ...full, rise: 1 }], [220, { go: 1, turn }]] }), end = run.rows.slice(-80).map((r) => Math.abs(r.slip))
    return { mean: end.reduce((a, b) => a + b, 0) / end.length, span: Math.max(...end) - Math.min(...end), most: Math.max(...run.rows.map((r) => Math.abs(r.slip))) }
  }
  const kept = [60, 80, 100].flatMap((kmh) => [15, 24, 36].map((pull) => held(pull, kmh)))
  check(kept.every((k) => k.mean > 12 && k.mean < 45 && k.span < 15 && k.most < 75), `${id}: steering and throttle hold it, after a short pull or a long one, from 60 to 100 km/h (${Math.min(...kept.map((k) => k.mean)).toFixed(0)} to ${Math.max(...kept.map((k) => k.mean)).toFixed(0)}°)`)
  const far = [held(24, 80, 1, 0.5), held(24, 80, 1, 1), held(24, 150)]
  check(far.every((k) => k.mean > 12 && k.mean < 45 && k.most < 75), `${id}: in rain, in a downpour and from 150 km/h too (${far.map((k) => k.mean.toFixed(0)).join(', ')}°)`)
  const half = held(24, 80, 0.5), whole = held(24, 80)
  check(whole.mean > half.mean + 3, `${id}: half the steering, less of a slide (${half.mean.toFixed(0)}° against ${whole.mean.toFixed(0)}°)`)
  // A pull of a second, at any speed and throttle: the car comes round no further than side on, and is caught. The wheels
  // never jump to do it, nor when a pull of two seconds does take the car round.
  const most = (rows) => Math.max(...rows.map((r) => Math.abs(r.slip))), rack = (rows) => Math.max(...rows.slice(1).map((r, i) => Math.abs(r.steer - rows[i].steer)))
  const pulled = (frames) => [60, 110, 160].flatMap((kmh) => [0, 0.5, 1].map((go) => replay(core, car, { approach: kmh, script: [[frames, { go, turn: 1, rise: 1 }], [150, full]] }).rows))
  const [second, two] = [pulled(60), pulled(120)]
  check(second.every((r) => most(r) < 85 && most(r.slice(-40)) < 45), `${id}: a pull of a second from 60 to 160 km/h is caught short of side on, whatever the throttle (${Math.max(...second.map(most)).toFixed(0)}° at most)`)
  check([...second, ...two].every((r) => rack(r) < 7), `${id}: its wheels turn at the pace they can, also as it goes round (${Math.max(...[...second, ...two].map(rack)).toFixed(1)}° in a frame at most)`)
  // Steered through the middle in the pull, what was held one way is not handed to the other.
  const [centred, crossed] = [0, -0.001].map((turn) => most(replay(core, car, { approach: 80, script: [[22, { ...full, rise: 1 }], [1, { go: 1, rise: 1 }], [1, { go: 1, turn, rise: 1 }], [220, { go: 1, turn: -1 }]] }).rows.slice(-40)))
  check(Math.abs(centred - crossed) < 3, `${id}: a hair of steering the other way in the pull decides nothing (${centred.toFixed(1)}° without, ${crossed.toFixed(1)}° with)`)
  // Without the handbrake there is no new slide: not in the next bend, nor by lifting off in this one.
  const bend = (before) => most(replay(core, car, { approach: 80, script: [...before, [60, { go: 1 }], [200, { go: 1, turn: -1 }]] }).rows.slice(-160))
  const [next, fresh] = [bend([[24, { ...full, rise: 1 }], [60, full]]), bend([])]
  check(next < fresh + 4, `${id}: straightened for a second, the next bend is a bend (${next.toFixed(1)}° against ${fresh.toFixed(1)}° fresh)`)
  const eased = Math.abs(replay(core, car, { approach: 80, script: [[24, { ...full, rise: 1 }], [60, full], [75, { turn: 1 }]] }).rows.at(-1).slip)
  check(eased < 12, `${id}: lifted off with the wheel still turned, it comes in (${eased.toFixed(1)}° after 1.25 s)`)
  const [none, hair] = [0, 0.001].map((go) => replay(core, car, { approach: 80, script: [[24, { go, turn: 1, rise: 1 }], [220, full]] }).rows.slice(-40).reduce((n, r) => n + Math.abs(r.slip) / 40, 0))
  check(Math.abs(none - hair) < 3, `${id}: a hair of throttle in the pull decides nothing (${none.toFixed(1)}° without, ${hair.toFixed(1)}° with)`)
  const lift = replay(core, car, { approach: 80, script: [[24, { ...full, rise: 1 }], [60, full], [75, {}]] })
  check(Math.abs(lift.rows.at(-1).slip) < 4 && Math.abs(lift.rows.at(-1).yaw) < 8, `${id}: let go of everything and it straightens (${Math.abs(lift.rows.at(-1).slip).toFixed(1)}° after 1.25 s)`)
}

{
  // Only a slide and the handbrake are driven differently: the rest is the same to the bit with the Race Tuner's `slideHold` on and off.
  const plain = Object.keys(DRIVES).filter((name) => !['tap', 'slide', 'catch'].includes(name))
  for (const id of LAUNCH) {
    const car = loadCar(id), other = plain.filter((name) => hashOf(driveOn(core, car, name).run) !== hashOf(driveOn(core, car, name, { tune: { slideHold: 0 } }).run))
    const slid = [{}, { tune: { slideHold: 0 } }].map((options) => hashOf(driveOn(core, car, 'slide', options).run))
    check(slid[0] !== slid[1], `${id}: and a slide is not`)
    check(plain.length === 8 && other.length === 0, `${id}: ${plain.length} drives without a slide are the same with slide control off${other.length ? ` (not ${other})` : ''}`)
  }
}

console.log('A car with its engine behind its driver carries its weight there:')
for (const id of ['toro_furia_60', 'furia']) {
  const car = loadCar(id), { front: _, ...mass } = car.motor.mass, plain = { ...car, motor: { ...car.motor, mass } }, even = { tune: { weightBalance: 0 } }
  const apart = Object.keys(DRIVES).filter((name) => hashOf(driveOn(core, car, name, even).run) !== hashOf(driveOn(core, plain, name).run))
  check(apart.length === 0, `${id}: with the tuner's switch off it drives as if it were never told${apart.length ? ` (not ${apart})` : ''}`)
  // What is on the rear wheels is what they can push with. (How it does beside another car is not for a check to say.)
  // Three frames sooner is the least that counts. Its stop may be longer by less than a frame's way at 100 km/h (0.46 m).
  for (const rain of [0, 1]) {
    const [now, then] = [{}, even].map((o) => driveOn(core, car, 'launch', { ...o, rain }).read['s to 100'])
    check(now < then - 0.05, `${id}: it gets away better for it${rain ? ' in rain' : ''} (${now.toFixed(2)} s to 100 km/h against ${then.toFixed(2)})`)
  }
  const [now, then] = [{}, even].map((o) => driveOn(core, car, 'brake', o).read['m to stop'])
  check(now < then + 0.3, `${id}: and stops as short (${now.toFixed(1)} m against ${then.toFixed(1)})`)
}
{
  console.log('The five launch cars separate clearly by personality:')
  const toro = loadCar('toro_furia_60'), hoshi = loadCar('hoshi_wrt'), hawk = loadCar('caliber_hawk'), saloon = loadCar('saloon'), valor = loadCar('valor_duelist')
  const tLaunch = driveOn(core, toro, 'launch').read['s to 100']
  const hLaunch = driveOn(core, hoshi, 'launch').read['s to 100']
  const kLaunch = driveOn(core, hawk, 'launch').read['s to 100']
  const sLaunch = driveOn(core, saloon, 'launch').read['s to 100']
  const vLaunch = driveOn(core, valor, 'launch').read['s to 100']
  const tSlalom = driveOn(core, toro, 'slalom').read['peak yaw/s']
  const hSlalom = driveOn(core, hoshi, 'slalom').read['peak yaw/s']
  const kBrake = driveOn(core, hawk, 'brake').read['m to stop']
  const sBrake = driveOn(core, saloon, 'brake').read['m to stop']
  check(tLaunch < hLaunch - 0.25, `Toro Furia 6.0 unmistakably beats Hoshi WRT 0–100 km/h (${tLaunch.toFixed(2)} s vs ${hLaunch.toFixed(2)} s)`)
  check(tSlalom > hSlalom + 2.0, `Toro Furia 6.0 turns in crisper than Hoshi WRT in slalom (${tSlalom.toFixed(1)}°/s vs ${hSlalom.toFixed(1)}°/s)`)
  check(kLaunch > hLaunch + 0.2 && kLaunch < sLaunch && sLaunch < vLaunch && kBrake < sBrake, `Caliber Hawk sits cleanly in pursuit tier (0–100 ${kLaunch.toFixed(2)} s between Hoshi ${hLaunch.toFixed(2)} s and Marconi ${sLaunch.toFixed(2)} s; brake ${kBrake.toFixed(1)} m < ${sBrake.toFixed(1)} m; Valor ${vLaunch.toFixed(2)} s)`)
}
{
  // The page's own worker, with the real core behind it: it passes the share on as a car is made, and again when the tuner asks.
  const { exports } = new WebAssembly.Instance(core, {}), posted = [], fetched = globalThis.fetch
  globalThis.fetch = () => Promise.resolve(new Response(new Uint8Array(0)))
  WebAssembly.instantiateStreaming = async () => ({ instance: { exports } })
  globalThis.self = { onmessage: null, addEventListener() {}, postMessage: (m) => posted.push(m), close() {} }
  await import('../page/mover.ts')
  const ask = async (data) => {
    const from = posted.length
    self.onmessage({ data })
    for (let i = 0; i < 400; i++) {
      const answer = posted.slice(from).find((m) => m.words)
      if (answer) return answer
      await new Promise((then) => setTimeout(then, 5))
    }
    throw new Error(`the worker never answered ${Object.keys(data)}`)
  }
  const car = loadCar('toro_furia_60'), { front, ...even } = car.motor.mass, ahead = (car.motor.feet.filter((f) => f.steers).reduce((n, f) => n + f.at[0], 0) / 2), behind = car.motor.feet.filter((f) => !f.steers).reduce((n, f) => n + f.at[0], 0) / 2
  const { spawned: id } = await ask({ spawn: { cells: car.cells, size: car.size, low: [1800, PAD_Y + 3, 4000], motor: numbers(car.motor), mass: car.motor.mass } })
  const share = () => { const n = exports.living_spec_get(id), com = new Float32Array(exports.memory.buffer, exports.living_spec_ptr(), n)[SPEC.indexOf('comX')]; return (com - behind) / (ahead - behind) }
  const made = share()
  await ask({ tick: 0, weigh: { id, mass: even } })
  const off = share()
  await ask({ tick: 0, weigh: { id, mass: car.motor.mass } })
  check(Math.abs(made - front) < 2e-3 && off > front + 0.03 && Math.abs(share() - front) < 2e-3, `the page's worker tells it as the car is made, and by the tuner's switch (${[made, off, share()].map((v) => (v * 100).toFixed(1)).join(', ')} in 100 ahead)`)
  // What changes of its body in the core is told to the page, or the car is drawn beside where it is and with the hole it had.
  const middle = () => { const n = exports.living_spec_get(id); return [...new Float32Array(exports.memory.buffer, exports.living_spec_ptr(), n)].slice(SPEC.indexOf('comX'), SPEC.indexOf('comX') + 3) }
  const hears = async (what, data, moves) => {
    const was = middle(), born = read((await ask({ tick: 0, ...data })).words).born.filter((b) => b.id === id), now = middle()
    const moved = Math.hypot(...now.map((v, i) => v - was[i])), off = born.length ? Math.hypot(...now.map((v, i) => v - born.at(-1).com[i])) : NaN
    check((moved > 0.02) === moves && born.length === 1 && off < 1e-4, `the page hears of it when ${what} (its middle moved ${(moved * 10).toFixed(1)} cm, told ${born.length} time${born.length === 1 ? '' : 's'}${born.length ? `, ${(off * 10).toFixed(1)} cm off` : ''})`)
  }
  const n = exports.living_damage_get(id), damage = new Uint32Array(exports.memory.buffer, exports.living_damage_ptr(), n).slice()
  damage[LIVING_DAMAGE_LANES.detachedPanels] |= 1
  new Uint32Array(exports.memory.buffer, exports.edits_room(n), n).set(damage)
  assert.equal(exports.living_damage_set(id, n), 1)
  await ask({ tick: 0 })
  await hears('Repair puts a bumper back', { repair: id }, false)
  await hears('its wheels are moved', { motor: { id, numbers: numbers({ ...car.motor, feet: car.motor.feet.map((f) => ({ ...f, at: [f.at[0] - 1, f.at[1], f.at[2]] })) }) } }, true)
  globalThis.fetch = fetched
}

console.log('Over a hill of 18 in 100 it comes down on its wheels, and straight, wherever on a tread it lands:')
for (const id of LAUNCH) {
  // The hill begins at four places of a tread of 5 or 6 cells. At 60 and 90 km/h nobody steers: a car alike on both sides
  // has little to turn it, and in the 500 m to the end it does not come as far as the next lane (3.5 m). At 120 km/h somebody
  // holds the wheel, lightly, and the car (2 m wide) stays inside its own.
  const car = loadCar(id)
  for (const kmh of [60, 90, 120]) {
    const runs = [0, 2, 4, 8].map((on) => {
      const at = [2000, PAD_Y + 3, 4040], mid = at[2] + car.size[2] / 2
      const lane = (s) => { const [x, , z] = rotate(s.rot, [1, 0, 0]), to = Math.max(-0.1, Math.min(0.1, (mid - s.pos[2]) / 200)); return Math.max(-0.35, Math.min(0.35, (to - Math.atan2(z, x)) * 2)) }
      return replay(core, car, { boxes: crest(0.18, 400, 60, 6000 + on), at, approach: kmh, frames: Math.round(5200 / (kmh / KMH / 60)) + 240, script: (_i, s) => ({ go: Math.max(-1, Math.min(1, (kmh - s.speed * KMH) * 0.15)), turn: kmh < 100 ? 0 : lane(s) }) }).rows
    })
    const aside = runs.map((rows) => (kmh < 100 ? Math.abs(rows.at(-1).z - rows[0].z) : Math.max(...rows.map((r) => Math.abs(r.z - rows[0].z)))) / 10), least = Math.min(...runs.flat().map((r) => r.up))
    const whole = runs.every((rows) => rows.some((r) => r.feet === 0) && rows.at(-1).x > 7000 && rows.at(-1).feet === 4 && rows.at(-1).kmh > 0.9 * kmh)
    const straight = Math.max(...aside) < (kmh < 100 ? 3.5 : 0.75)
    check(whole && least > 0.9 && straight, `${id}: at ${kmh} km/h${kmh < 100 ? '' : ', steered'} (${aside.map((m) => m.toFixed(1)).join(', ')} m aside${least > 0.9 ? '' : ', rolled over'}${whole ? '' : ', not at its speed on four wheels'})`)
  }
}

console.log('A thin fence is gone through, a wall is not:')
{
  const X = 3000, BRICK = 8, WOOD = 10, floor = [0, 40000, PAD_Y - 2, PAD_Y, 3800, 4300, ASPHALT]
  // It holds 50 km/h up to what stands in its way, and then a little throttle for a second.
  const meet = (car, kind, thick, tune) => {
    const at = X - car.size[0] / 2, rows = replay(core, car, { boxes: [floor, [X, X + thick, PAD_Y, PAD_Y + 12, 3900, 4200, kind]], at: [1800, PAD_Y + 3, 4040], frames: 720, tune, script: (_i, s) => ({ go: s.pos[0] > at - 30 ? 0.3 : Math.max(-1, Math.min(1, (50 - s.speed * KMH) * 0.15)) }) }).rows
    const there = rows.findIndex((r) => r.x > at - 30), after = rows.slice(there, there + 60)
    return { came: rows[there].kmh, least: Math.min(...after.map((r) => r.kmh)), past: (rows.at(-1).x - at) / 10 }
  }
  for (const id of LAUNCH) {
    const car = loadCar(id), boards = meet(car, WOOD, 1), before = meet(car, WOOD, 1, { breakThrough: 0 }), wall = meet(car, BRICK, 2)
    check(boards.least > 0.8 * boards.came && boards.least < boards.came - 0.3 && boards.past > 5, `${id}: boards at ${boards.came.toFixed(1)} km/h leave it ${boards.least.toFixed(1)}`)
    check(before.least < 0.35 * before.came, `${id}: with the tuner's switch off they leave it ${before.least.toFixed(0)}, as before`)
    check(wall.least < 10 && wall.past < 1, `${id}: a wall of whole bricks stops it (${wall.least.toFixed(0)} km/h, ${wall.past.toFixed(1)} m past its face)`)
    const other = Object.keys(DRIVES).filter((name) => hashOf(driveOn(core, car, name).run) !== hashOf(driveOn(core, car, name, { tune: { breakThrough: 0 } }).run))
    check(other.length === 0, `${id}: with nothing in the way the switch changes nothing${other.length ? ` (but ${other})` : ''}`)
  }
}

console.log('A replay repeats:')
for (const id of LAUNCH) {
  const car = loadCar(id), once = driveOn(core, car, 'slide').run, again = driveOn(core, car, 'slide').run
  check(hashOf(once) === hashOf(again), `${id} slides the same twice (${hashOf(once)})`)
  assert.equal(once.broken, false)
}
{
  const car = loadCar('saloon'), plain = driveOn(core, car, 'tap').run
  const off = driveOn(core, car, 'tap', { tune: parsePreset({ tireGrip: 0.9 }).preset.knobs }).run
  check(hashOf(plain) === hashOf(driveOn(core, car, 'tap', { tune: defaultPreset().knobs }).run), "the tuner's defaults change nothing")
  check(hashOf(plain) !== hashOf(off), 'a tuned grip does')
  const pad = replay(core, car, { ...DRIVES.tap.options, device: 'pad' })
  check(pad.rows[0].turn > 0 && pad.rows[0].turn < 1 && pad.rows[8].turn === 1, 'a stick travels, a key does not')
}
console.log(failures ? `\ndrive-lab: ${failures} of ${checked} failed` : `\ndrive-lab: ${checked} checks passed`)
process.exit(failures ? 1 : 0)
