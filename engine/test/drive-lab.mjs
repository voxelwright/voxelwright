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
import { numbers } from '../page/living/types.ts'
import { defaultPreset, parsePreset } from '../page/race-tuner.ts'
import { HANDLING } from '../sf/fleet.mjs'
import { createLab, DRIVES, driveOn, hashOf, holdSweep, LAUNCH, loadCar, openCore, PAD_Y, replay, WIDE_PAD } from './lib/drive-lab.mjs'

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1] }
const has = (name) => process.argv.includes(`--${name}`)
const core = openCore(), cars = arg('car')?.split(',') ?? LAUNCH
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
  console.log(Object.keys(run.rows[0]).join())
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
  // The tuner tells the whole motor again for a new grip: what it weighs and its traits must outlive that.
  tellMotor(lab.core, thing, numbers({ ...m, grip: m.grip * 0.8 }))
  const tuned = lab.spec(thing)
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
  check(withCurb(motor, 'no-such-car') === motor && withCurb(motor, undefined) === motor && withCurb(motor, 'constructor') === motor, 'a car no table names is left as it is')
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
