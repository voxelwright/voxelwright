// The kept saloon's and SUV's cabins as the driver sees them (#257, sf/cabin.mjs), read from the library sf/cars.mjs
// writes, without a page. A reviewer called the seat view a heap of coarse cubes and a dashboard of grey mush with no
// steering wheel and no screen; each of these failed on that library:
//
//   - a steering wheel: a ring 30 to 40 cm across, open in its middle, stands before the driver's seat, tilted as a
//     real one is (8 to 40 degrees from upright), its upper middle open, its middle under the eye;
//   - nothing of the cabin stands in the driver's line of sight to the road: rays from the eye straight ahead and 12
//     degrees to either side, down to the road 6 to 40 m off, meet the car's skin (the hood) or nothing before any
//     cell of the cabin;
//   - the dash is one clean form: of its cells that have three or more neighbours, under 1 in 100 differ from all
//     but one of them (a speckle), and four kinds or fewer make 95 in 100 of it;
//   - a screen stands over the dash in the middle (the Marconi 3's one, the Richter K3's display): over the middle 24 cm of the
//     car, from 4 to 11 cm over the dash's top, most of what lies between half a metre and 90 cm before the eye is filled;
//   - nothing of the cabin comes within two cells of the skin's outside (sf/sculpt-cars.mjs `clipInteriorToShell`
//     finds nothing to cut).
//
//   node test/car-cabin.mjs [--lib <dir>]   without --lib, the library is built from this machine's shelf
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { clipInteriorToShell } from '../sf/sculpt-cars.mjs'
import { arg, here } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const GLASS = 11

const unrun = (runs, palette, n) => {
  const b = Buffer.from(runs, 'base64'), c = new Uint16Array(n)
  let i = 0, at = 0
  const leb = () => { let v = 0, s = 1, x; do { x = b[i++]; v += (x & 127) * s; s *= 128 } while (x & 128); return v }
  while (i < b.length) { const cnt = leb(), which = leb(); c.fill(palette[which], at, at + cnt); at += cnt }
  return c
}

function cabin(lib, id) {
  const r = JSON.parse(readFileSync(join(lib, `${id}.json`), 'utf8'))
  const looks = r.looks.map((l) => ({ ...l, kinds: unrun(l.runs, l.palette, l.size[0] * l.size[1] * l.size[2]) }))
  const outside = looks.find((l) => l.per === 4), inside = looks.find((l) => l.per === 8)
  console.log(id)
  if (!inside || !outside || !r.eye || !r.seats) { check(false, `${id} has an inside look, an eye and seats`); return }
  // Metres in the body's frame; a look's kind at a point.
  const at = (l, X, Y, Z) => {
    const x = Math.floor((X * 10 - l.low[0]) * l.per), y = Math.floor((Y * 10 - l.low[1]) * l.per), z = Math.floor((Z * 10 - l.low[2]) * l.per)
    return x < 0 || y < 0 || z < 0 || x >= l.size[0] || y >= l.size[1] || z >= l.size[2] ? 0 : l.kinds[x + l.size[0] * (z + l.size[2] * y)]
  }
  const [ex, ey, ez] = r.eye.map((v) => v / 10), ground = outside.low[1] / 10, middle = (outside.low[2] + outside.size[2] / outside.per / 2) / 10
  const near = (X, Y, Z) => { for (const d of [0, -0.007, 0.007]) if (at(inside, X + d, Y, Z) || at(inside, X, Y + d, Z) || at(inside, X, Y, Z + d)) return true; return false }

  // A steering wheel: the best ring of 60 points round a circle of 15 to 19 cm before the driver, over every tilt.
  let best = { on: 0 }
  for (let tilt = 8; tilt <= 40; tilt += 4) {
    const t = (tilt * Math.PI) / 180, up = [Math.sin(t), Math.cos(t)]
    for (let dx = 0.3; dx <= 0.7; dx += 0.0125) for (let dy = -0.5; dy <= -0.15; dy += 0.0125) for (let dz = -0.05; dz <= 0.05; dz += 0.025) for (const R of [0.15, 0.165, 0.18]) {
      let on = 0, hollow = 0
      for (let s = 0; s < 60; s++) {
        const a = (s / 60) * 2 * Math.PI, c = Math.cos(a), b = Math.sin(a)
        if (near(ex + dx + c * R * up[0], ey + dy + c * R * up[1], ez + dz + b * R)) on++
        if (c > 0.3 && !at(inside, ex + dx + c * 0.6 * R * up[0], ey + dy + c * 0.6 * R * up[1], ez + dz + b * 0.6 * R)) hollow++
      }
      if (on > best.on || (on === best.on && hollow > best.hollow)) best = { on, hollow, tilt, dx, dy, R }
    }
  }
  check(best.on >= 56 && best.hollow >= 22, `a steering wheel before the driver: a ring ${(best.R * 200 + 4).toFixed(0)} cm across, ${best.on} of 60 points round it filled, its upper half open at ${best.hollow} of its inner points, ${best.tilt ?? '-'} degrees from upright, ${((best.dx ?? 0) * 100).toFixed(0)} cm before the eye and ${(-(best.dy ?? 0) * 100).toFixed(0)} cm under it`)

  // The line of sight to the road.
  let rays = 0, blocked = 0
  for (let yaw = -12; yaw <= 12; yaw += 2) for (const off of [6, 8, 10, 14, 20, 30, 40]) {
    const pitch = Math.atan2(ey - ground, off), dir = [Math.cos(pitch) * Math.cos((yaw * Math.PI) / 180), -Math.sin(pitch), Math.cos(pitch) * Math.sin((yaw * Math.PI) / 180)]
    // (A ray the car's own skin stops, its bonnet or its scuttle, is no sight of the road, whatever of the cabin it
    // passes first.)
    let open = true
    for (let s = 0.05; s < 3 && open; s += 0.004) { const o = at(outside, ex + dir[0] * s, ey + dir[1] * s, ez + dir[2] * s); if (o && (o & 15) !== GLASS) open = false }
    if (!open) continue
    rays++
    for (let s = 0.05; s < 3; s += 0.004) if (at(inside, ex + dir[0] * s, ey + dir[1] * s, ez + dir[2] * s)) { blocked++; break }
  }
  check(rays >= 40 && blocked === 0, `nothing of the cabin in the driver's line of sight to the road: ${blocked} of the ${rays} rays the car's skin lets by met it first`)

  // The dash: what lies 55 cm to 1.1 m before the eye, 10 to 50 cm under it, across the car but away from the wheel.
  const [w, h, d] = inside.size, kinds = new Map()
  let cells = 0, speckles = 0, counted = 0
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const k = inside.kinds[x + w * (z + d * y)]
    if (!k) continue
    const X = (inside.low[0] + (x + 0.5) / 8) / 10, Y = (inside.low[1] + (y + 0.5) / 8) / 10, Z = (inside.low[2] + (z + 0.5) / 8) / 10
    if (X < ex + 0.55 || X > ex + 1.1 || Y < ey - 0.5 || Y > ey - 0.1 || Math.abs(Z - middle) > 0.6 || Math.hypot(Z - ez, Y - ey + 0.33) < 0.26) continue
    cells++; kinds.set(k, (kinds.get(k) ?? 0) + 1)
    let n = 0, same = 0
    for (const [a, b, c] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const xx = x + a, yy = y + b, zz = z + c
      if (xx < 0 || yy < 0 || zz < 0 || xx >= w || yy >= h || zz >= d) continue
      const q = inside.kinds[xx + w * (zz + d * yy)]
      if (q) { n++; if (q === k) same++ }
    }
    if (n >= 3) { counted++; if (same <= 1) speckles++ }
  }
  const top4 = [...kinds.values()].sort((a, b) => b - a).slice(0, 4).reduce((a, b) => a + b, 0)
  check(cells > 1000 && speckles / Math.max(1, counted) < 0.01, `the dash is clean: ${speckles} of ${counted} cells speckle (${((100 * speckles) / Math.max(1, counted)).toFixed(1)}%), of ${cells}`)
  check(cells > 1000 && top4 / cells >= 0.95, `the dash is a few flat colours: four kinds make ${((100 * top4) / Math.max(1, cells)).toFixed(1)}% of it (${kinds.size} kinds)`)

  // A screen over the dash in the middle.
  let spots = 0, filled = 0
  for (let Z = middle - 0.12; Z <= middle + 0.12; Z += 0.0125) for (let Y = ey - 0.175; Y <= ey - 0.105; Y += 0.0125) {
    spots++
    for (let X = ex + 0.5; X <= ex + 0.9; X += 0.006) if (at(inside, X, Y, Z)) { filled++; break }
  }
  check(filled / spots >= 0.8, `a screen stands over the dash in the middle: ${filled} of ${spots} places over it filled`)

  // Within the skin.
  const clipped = clipInteriorToShell(inside, outside).clipped
  check(clipped === 0, `nothing of the cabin within two cells of the skin's outside: ${clipped} cells`)
}

const given = arg('lib', '')
let lib = given, dir = ''
const shelf = join(homedir(), '.village', 'engine', 'kept-cars', 'shelf')
if (!lib) {
  if (!['1cb43f52cfc96e74e974e0a7', '3fa7e950af55009f59480a4c'].every((hash) => existsSync(join(shelf, `${hash}.json`)))) {
    console.log(`the kept saloon and SUV are not on this machine (${shelf}): left out`)
    process.exit(0)
  }
  dir = lib = mkdtempSync(join(tmpdir(), 'car-cabin-'))
  const built = spawnSync(process.execPath, ['sf/cars.mjs', dir], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) { console.log(built.stdout, built.stderr); process.exit(1) }
}
try {
  for (const id of ['saloon', 'suv']) cabin(lib, id)
} finally { if (dir) rmSync(dir, { recursive: true, force: true }) }
if (failures.length) { console.log(`\n${failures.length} failed`); process.exit(1) }
console.log('\nall held')
