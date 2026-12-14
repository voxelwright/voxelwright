// Parked cars clear of street furniture (#1740):
//
//   node sf/check-parked-clear.mjs [--dist dist-sf] [--core page/core.wasm] [--square 551.7_4183.5] [--list 10]
//
// On Columbus Ave by 417 Columbus a parked car stood against a bollard and a bench. Parked-car places come from the
// street graph (sf/life.py, the release's `life` squares) and know nothing of what the tiles hold; the street kit's
// spawn asks the land with `parkedClear` (kits/open-world/street/geometry.ts) before it parks a car there. This loads
// a square's level-0 tiles into page/core.wasm (cooked, as a worker does) and, for every place in it, a 4.6 x 1.9 m
// car (the fleet's common size, in cells): what the kit would park, it measures again on its own, every cell around
// the car within 0.5 m from 0.3 to 1.3 m above the ground, and fails if anything solid is there. With no
// `parkedClear` (before #1740) every place is parked, and 222 of the 2066 in North Beach's square fail.
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { arg, here } from '../test/kit.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const square = arg('square', '551.7_4183.5'), list = Number(arg('list', '10'))
const geometry = await import('../../kits/open-world/street/geometry.ts')
const LONG = 46, WIDE = 19, CLEAR = 5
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
const solidNear = (x, z, yaw) => {
  const fx = Math.cos(yaw), fz = Math.sin(yaw), rx = -fz, rz = fx
  for (let a = -LONG / 2 - CLEAR; a <= LONG / 2 + CLEAR; a++) {
    for (let b = -WIDE / 2 - CLEAR; b <= WIDE / 2 + CLEAR; b++) {
      const px = Math.round(x + fx * a + rx * b), pz = Math.round(z + fz * a + rz * b), g = api.ground_at(px, pz)
      for (let h = 3; h <= 13; h++) if (api.world_kind(px, g + h, pz)) return [px, pz, h, api.world_kind(px, g + h, pz) & 15]
    }
  }
  return null
}
let places = 0, parked = 0
const bad = []
for (let i = 0; i < park.length; i += 4) {
  const [x, z, yaw100] = park.slice(i, i + 3)
  if (api.ground_at(x, z) <= -25) continue
  places++
  const slot = { x, z, yaw: yaw100 / 100, long: LONG, wide: WIDE }
  if (geometry.parkedClear && !geometry.parkedClear(api, slot)) continue
  parked++
  const hit = solidNear(x, z, slot.yaw)
  if (hit) bad.push([x, z, ...hit])
}
console.log(`parked places in ${square}: ${places}, parked by the kit's test: ${parked}${geometry.parkedClear ? '' : ' (no parkedClear: every place)'}, within 0.5 m of something solid: ${bad.length}`)
for (const [x, z, px, pz, h, k] of bad.slice(0, list)) console.log(`  car at cell ${x}, ${z}: material ${k} at ${px}, ${pz}, ${h * 10} cm up`)
if (!places) { console.log('FAIL no parked places were checked'); process.exit(1) }
if (bad.length) { console.log('FAIL a parked car stands against furniture'); process.exit(1) }
console.log('ok   every parked car keeps 0.5 m from furniture, walls and planting')
