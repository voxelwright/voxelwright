// Every mesh car's voxel looks stand on wheels, and a woken one shows exactly one set (#584). A street piece (a parked
// car before it wakes, every traffic car) and the garage's portrait are drawn from a car's outside looks, not its hero
// mesh, and page/wheels.ts draws wheels only for living things: a look whose arches are empty is a car floating on
// nothing. The bake fills each tyre and rim cylinder (`fillTyres`); a woken car empties them (`stripTyres`) before its
// arches are carved, so its tyres are drawn once, by the wheel pass, in the same cylinders.
//
// For each car with `heroWheels`, each outside look (per <= 4: the cabin look is finer) must fill most of each wheel's
// tyre cylinder; and its fine look, woken (stripped and carved as page/living.ts `wear` does), must keep no cell in a
// drawn wheel's cylinder (no doubled tyre) while each foot has a drawn wheel (no gap).
//
//   node test/mesh-car-wheels.mjs                    the fixture (test/fixtures/mesh-car-wheels), then the pinned
//                                                    release's cars in dist-sf when there is a build
//   node test/mesh-car-wheels.mjs <cars dir> ...     those libraries' cars
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { carveWheelWells, fillTyres, stripTyres } from '../page/wheels.ts'
import { tyreKindsOf } from '../sf/bake-mesh.mjs'
import { here } from './kit.mjs'

/** The share of each wheel's tyre cylinder a look must fill. */
const FILLED = 0.5

/** A look's cells as kinds (sf/cars.mjs `runsOf`: LEB128 count, palette index). */
function kindsOf(look) {
  const [w, h, d] = look.size, b = Buffer.from(look.runs, 'base64'), out = new Uint16Array(w * h * d)
  let p = 0, i = 0
  const leb = () => { let v = 0, s = 1, x; do { x = b[p++]; v += (x & 127) * s; s *= 128 } while (x & 128); return v }
  while (p < b.length) { const c = leb(), k = leb(); if (k) out.fill(look.palette[k], i, i + c); i += c }
  return out
}

/** For each wheel, the share of its tyre cylinder (from `heroWheels` and `motor.feet`, body cells) a look fills. */
export function wheelFill(car, look, cells = kindsOf(look)) {
  const [w, h, d] = look.size, per = look.per, alongX = (car.motor.front & 3) < 2
  return car.heroWheels.map((p, i) => {
    const foot = car.motor.feet[i]
    const hubLong = alongX ? foot.at[0] : foot.at[2]
    let n = 0, filled = 0
    for (let y = 0; y < h; y++) for (let a = 0; a < (alongX ? w : d); a++) for (let l = 0; l < (alongX ? d : w); l++) {
      const along = (a + 0.5) / per, up = (y + 0.5) / per, lat = (l + 0.5) / per
      if ((along - hubLong) ** 2 + (up - p.restHubY) ** 2 > (p.radius * 0.9) ** 2 || Math.abs(lat - p.centerLat) > p.width * 0.4) continue
      n++
      if (cells[alongX ? a + w * (l + d * y) : l + w * (a + d * y)]) filled++
    }
    return n ? filled / n : 1
  })
}

/** A woken car's fine look as page/living.ts `wear` makes it: its tyres emptied, then its arches carved. Returns how
 * many cells of it are left in its drawn wheels' cylinders, and how many feet have no drawn wheel. */
export function woken(car, look, cells = kindsOf(look)) {
  const profile = { feet: car.heroWheels }
  const carved = carveWheelWells(stripTyres(cells, look.size, look.per, look.low, car.motor, profile), look.size, look.per, look.low, car.motor, car.size)
  const kinds = carved?.kinds ?? cells, bare = stripTyres(kinds, look.size, look.per, look.low, car.motor, profile)
  let doubled = 0
  for (let i = 0; i < kinds.length; i++) if (kinds[i] && !bare[i]) doubled++
  const gaps = car.motor.feet.length - car.heroWheels.filter((p) => p.radius > 0 && p.width > 0).length
  return { doubled, gaps }
}

const failures = []
/** Checks one car's looks; returns whether every one passed. */
function checkCar(id, car, looks = car.looks.filter((l) => l.per <= 4).map((l) => ({ look: l, cells: kindsOf(l) }))) {
  let ok = true
  for (const { look, cells } of looks) {
    const fill = wheelFill(car, look, cells), good = fill.every((f) => f >= FILLED)
    let line = `tyre cylinders filled ${fill.map((f) => `${Math.round(f * 100)}%`).join(' ')}`
    let awake = true
    if (look.per === 4) {
      const { doubled, gaps } = woken(car, look, cells)
      awake = doubled === 0 && gaps === 0
      line += `; woken: ${doubled} cells left in the drawn wheels, ${gaps} feet without one`
    }
    console.log(`  ${good && awake ? 'ok  ' : 'FAIL'} ${id} look per ${look.per}: ${line}`)
    if (!good || !awake) { failures.push(`${id} per ${look.per}`); ok = false }
  }
  return ok
}

const dirs = process.argv.slice(2).filter((a) => !a.startsWith('--'))
if (!dirs.length) {
  // The fixture: the Interceptor's looks as the release had them, arches empty. The check must fail on them as they
  // are, and pass once the bake's own `fillTyres` fills them; filling must add cells only where the woken car empties.
  const car = JSON.parse(gunzipSync(readFileSync(join(here, 'test/fixtures/mesh-car-wheels/patrol-empty-arches.json.gz'))))
  const old = car.looks.map((l) => ({ look: l, cells: kindsOf(l) }))
  const before = old.map(({ look, cells }) => wheelFill(car, look, cells))
  assert.ok(before.every((f) => f.every((s) => s < FILLED)), `the fixture's empty arches read as empty (${before.map((f) => f.map((s) => s.toFixed(2)).join(' ')).join(' | ')})`)
  console.log(`  ok   fixture as released: ${before.length} looks read 0% filled, the fault the check exists for`)
  const kinds = tyreKindsOf(car.motor.wheels, 0), profile = { feet: car.heroWheels }
  const tyred = old.map(({ look, cells }) => {
    const out = cells.slice()
    fillTyres(out, look.size, look.per, look.low, car.motor, profile, kinds.tyre, kinds.rim, kinds.rimShare)
    const a = stripTyres(out, look.size, look.per, look.low, car.motor, profile), b = stripTyres(cells, look.size, look.per, look.low, car.motor, profile)
    assert.ok(a.every((k, i) => k === b[i]), `per ${look.per}: filling added cells outside the cylinders a woken car empties`)
    return { look, cells: out }
  })
  checkCar('patrol (fixture, filled)', car, tyred) || failures.push('fixture')
  const dist = resolve(here, 'dist-sf', 'sf'), pin = join(dist, 'current.json')
  if (existsSync(pin)) dirs.push(join(dist, JSON.parse(readFileSync(pin, 'utf8')).manifest, '..', 'cars'))
  else console.log('  (no dist-sf build: the pinned release\'s cars are not checked; pass a cars folder)')
}
for (const dir of dirs) {
  for (const { id, path } of JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).cars) {
    const car = JSON.parse(readFileSync(join(dir, path), 'utf8'))
    if (car.heroWheels && car.motor) checkCar(id, car)
  }
}
console.log(failures.length ? `${failures.length} looks float on empty arches or double their wheels: ${failures.join(', ')}` : 'every mesh car look has its wheels, once')
process.exit(failures.length ? 1 : 0)
