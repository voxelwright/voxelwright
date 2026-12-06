// Every mesh car's voxel looks stand on wheels (#584). A street piece (a parked car before it wakes, every traffic car)
// and the garage's portrait are drawn from a car's outside looks, not its hero mesh, and page/wheels.ts draws wheels
// only for living things: a look whose arches are empty is a car floating on nothing. For each car with
// `heroWheels`, each outside look (per <= 4: the cabin look is finer) must fill most of each wheel's tyre cylinder.
//
//   node test/mesh-car-wheels.mjs [cars dir ...]     (default: the pinned release's cars in dist-sf)
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { here } from './kit.mjs'

/** The share of each wheel's tyre cylinder a look must fill. */
const FILLED = 0.5

function unrun(runs, n) {
  const b = Buffer.from(runs, 'base64'), out = new Uint8Array(n)
  let p = 0, i = 0
  const leb = () => { let v = 0, s = 1, x; do { x = b[p++]; v += (x & 127) * s; s *= 128 } while (x & 128); return v }
  while (p < b.length) { const c = leb(), k = leb(); if (k) out.fill(1, i, i + c); i += c }
  return out
}

/** For each wheel, the share of its tyre cylinder (from `heroWheels` and `motor.feet`, body cells) a look fills. */
export function wheelFill(car, look) {
  const [w, h, d] = look.size, per = look.per, cells = unrun(look.runs, w * h * d), alongX = (car.motor.front & 3) < 2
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

const dirs = process.argv.slice(2).filter((a) => !a.startsWith('--'))
if (!dirs.length) {
  const dist = resolve(here, 'dist-sf', 'sf'), pin = join(dist, 'current.json')
  if (!existsSync(pin)) { console.log('mesh-car-wheels: no dist-sf build; pass a cars folder'); process.exit(0) }
  dirs.push(join(dist, JSON.parse(readFileSync(pin, 'utf8')).manifest, '..', 'cars'))
}
const failures = []
for (const dir of dirs) {
  for (const { id, path } of JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).cars) {
    const car = JSON.parse(readFileSync(join(dir, path), 'utf8'))
    if (!car.heroWheels || !car.motor) continue
    for (const look of car.looks.filter((l) => l.per <= 4)) {
      const fill = wheelFill(car, look), ok = fill.every((f) => f >= FILLED)
      console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${id} look per ${look.per}: tyre cylinders filled ${fill.map((f) => `${Math.round(f * 100)}%`).join(' ')}`)
      if (!ok) failures.push(`${id} per ${look.per}`)
    }
  }
}
console.log(failures.length ? `${failures.length} looks float on empty arches: ${failures.join(', ')}` : 'every mesh car look has its wheels')
process.exit(failures.length ? 1 : 0)
