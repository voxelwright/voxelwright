// Parked cars clear of street furniture (#1740):
//
//   node ../kits/test/sf-parked-clear.mjs [--dist dist-sf] [--core page/core.wasm] [--square 551.7_4183.5] [--list 10] [--min 0.5]
//   (from engine/; a kit test, because it reads the street kit's `parkedClear`, which engine/ may not import)
//
// On Columbus Ave by 417 Columbus a parked car stood against a bollard and a bench. Parked-car places come from the
// street graph (sf/life.py, the release's `life` squares) and know nothing of what the tiles hold; the street kit's
// spawn asks the land with `parkedClear` (kits/open-world/street/geometry.ts) before it parks a car there. Two parts:
//
// A square's level-0 tiles are loaded into page/core.wasm (cooked, as a worker does), and for every place in it, a 46 x 19
// cell car (the fleet's common size): what the kit would park (its `parkedClear`, a call into the core's footprint walk,
// engine/core/src/footprint.rs) this measures again on its own in JS, every world cell in the rotated footprint's
// bounding box within 0.5 m, every height from 0.3 to 1.3 m above the ground. The two must agree on every place, and
// on the same places turned (yaw + 0.79, a cell over) in every fourth: rotating a grid of unit steps and rounding missed a
// one-cell post at offset (1, 1) at yaw 0.79. The core's own walk is held on single posts by `cargo test footprint`. With no `parkedClear` (before #1740) every place is
//    parked, and 222 of the 2066 in North Beach's square fail. It also fails if the kit parks nothing, or under --min of
//    the places: a gate that rejects every slot proves nothing.
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { arg, here } from '../../engine/test/kit.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const square = arg('square', '551.7_4183.5'), list = Number(arg('list', '10')), minShare = Number(arg('min', '0.5'))
const geometry = await import('../open-world/street/geometry.ts')
const LONG = 46, WIDE = 19, CLEAR = 5
if (!geometry.parkedClear) { console.log('FAIL the street kit has no parkedClear'); process.exit(1) }

/** What is solid within CLEAR cells of a car's rectangle, from 0.3 to 1.3 m above the ground: the first cell found, or null.
 * Written apart from the kit: every world cell in the rotated rectangle's bounding box, every height, nothing rounded. */
const solidNear = (land, x, z, yaw) => {
  const c = Math.cos(yaw), s = Math.sin(yaw), halfLong = LONG / 2 + CLEAR, halfWide = WIDE / 2 + CLEAR
  const reachX = halfLong * Math.abs(c) + halfWide * Math.abs(s), reachZ = halfLong * Math.abs(s) + halfWide * Math.abs(c)
  for (let pz = Math.ceil(z - reachZ); pz <= Math.floor(z + reachZ); pz++) {
    for (let px = Math.ceil(x - reachX); px <= Math.floor(x + reachX); px++) {
      const along = (px - x) * c + (pz - z) * s, across = -(px - x) * s + (pz - z) * c
      if (Math.abs(along) > halfLong + 1e-9 || Math.abs(across) > halfWide + 1e-9) continue
      const g = land.ground_at(px, pz)
      for (let h = 3; h <= 13; h++) if (land.world_kind(px, g + h, pz)) return [px, pz, h, land.world_kind(px, g + h, pz) & 15]
    }
  }
  return null
}

const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(resolve(here, arg('core', 'page/core.wasm')))))).exports
api.bay_begin()
api.bay_style(1)
const load = (method, file) => {
  const bytes = readFileSync(file)
  const ptr = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
  if (method === 'bay_load') {
    const length = api.bay_cook(0)
    if (length < 0) throw Error('Could not cook ' + file)
    const dest = api.bay_room(length)
    new Uint8Array(api.memory.buffer, dest, length).set(new Uint8Array(api.memory.buffer, api.bay_cooked(), length))
  }
  if (api[method]() < 0) throw Error('Rejected ' + file)
}
load('bay_kerbs', join(dist, 'bay/kerbs.bin'))
const manifest = join(dist, 'sf', JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8')).manifest)
const release = JSON.parse(readFileSync(manifest, 'utf8'))
const level = release.levels.find((l) => l.level === 0)
const entry = release.life.objects[square]
if (!entry) throw Error(`no street life for square ${square}`)
const park = JSON.parse(readFileSync(join(dirname(manifest), entry.path), 'utf8')).park
// The square's south-west corner (sf/street-shots.mjs `inPilot`): x = (e - 500) km, z = (4250 - n) km, in cells.
const [e, n] = square.split('_').map(Number)
const x0 = Math.round((e - 500) * 10000), z1 = Math.round((4250 - n) * 10000), z0 = z1 - 10000
const size = level.size
for (let tx = Math.floor((x0 - size) / size); tx <= Math.floor((x0 + 10000 + size) / size); tx++) {
  for (let tz = Math.floor((z0 - size) / size); tz <= Math.floor((z1 + size) / size); tz++) {
    const tile = level.tiles[`${tx}_${tz}`]
    if (tile) load('bay_load', join(dirname(manifest), tile.path))
  }
}
let places = 0, parked = 0, differ = 0
const bad = [], askedMs = []
for (let i = 0; i < park.length; i += 4) {
  const [x, z, yaw100] = park.slice(i, i + 3)
  if (api.ground_at(x, z) <= -25) continue
  places++
  const slot = { x, z, yaw: yaw100 / 100, long: LONG, wide: WIDE }
  const t0 = performance.now()
  const free = geometry.parkedClear(api, slot)
  askedMs.push(performance.now() - t0)
  const hit = solidNear(api, x, z, slot.yaw)
  if (free !== (hit === null)) differ++
  if (places % 4 === 0) {
    const turned = { x: x + 1, z: z + 1, yaw: slot.yaw + 0.79, long: LONG, wide: WIDE }
    if (geometry.parkedClear(api, turned) !== (solidNear(api, turned.x, turned.z, turned.yaw) === null)) differ++
  }
  if (!free) continue
  parked++
  if (hit) bad.push([x, z, ...hit])
}
const sorted = askedMs.slice().sort((a, b) => a - b), at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]
console.log(`parkedClear cost a place: median ${at(0.5).toFixed(3)} ms, p95 ${at(0.95).toFixed(3)} ms, max ${sorted.at(-1).toFixed(3)} ms over ${sorted.length} (the street kit asks at most 4 ms of them a frame)`)
console.log(`kit and independent walk disagree on ${differ}`)
console.log(`parked places in ${square}: ${places}, parked by the kit's test: ${parked}, rejected: ${places - parked}, within 0.5 m of something solid: ${bad.length}`)
for (const [x, z, px, pz, h, k] of bad.slice(0, list)) console.log(`  car at cell ${x}, ${z}: material ${k} at ${px}, ${pz}, ${h * 10} cm up`)
if (!places) { console.log('FAIL no parked places were checked'); process.exit(1) }
if (!parked) { console.log('FAIL the kit parked no car: the check exercised nothing'); process.exit(1) }
if (parked < places * minShare) { console.log(`FAIL the kit parked only ${parked} of ${places} places (under ${minShare}): the check rejects almost everything`); process.exit(1) }
if (differ) { console.log('FAIL the kit and the independent walk disagree'); process.exit(1) }
if (bad.length) { console.log('FAIL a parked car stands against furniture'); process.exit(1) }
console.log('ok   every parked car keeps 0.5 m from furniture, walls and planting')
