// Every garage in San Francisco (#733, page/garages.ts, page/garage-sites.ts), against the city as it is built: each
// repair and body shop in the places data (`garageSites`, bay/places.json) is fitted for a bay in the release's tiles
// (`fitBay`), as the page fits it, and its bay cut into the core's world (`bayEdit`). Then:
//
//   - every bay's way in is drivable once it is cut (`wayIn`: from 6 m out in the street, through the door, to the
//     stop line, nothing solid as high as a car, no hole, no step a wheel cannot climb);
//   - the check can fail: a block planted in each door is found;
//   - the garages the page opens (page/garage-sites.ts) are exactly the shops that hold such a bay, so every wrench on
//     the map is a shop a car can drive into. `--write` writes that list from what is found.
//
// A shop is left out when its building is too small for a car, its front faces no street a car can come in from, a
// tree or a lamp stands before every door its front has room for, or its room is one another garage's bay is in.
//
//   node test/sf-garage-doors.mjs [--dist dist-sf] [--write]
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { hasStoreInterior, rawShopToMeta } from '../places/sf/delivery.ts'
import { car as makeCar, numbers } from '../../../engine/page/living.ts'
import { read } from '../../../engine/page/told.ts'
import { GARAGES, DELIVERY_GARAGE, bayEdit, fitBay, garageSites, toRoom, toWorld, wayIn } from '../places/sf/garages.ts'
import { boxes, rows } from '../../../engine/page/edits.ts'
import { writeCoreEdits } from '../../../engine/page/wasm.ts'
import { checkBuildingIdentity } from '../../../engine/sf/building-release.mjs'
import { rulesFile } from '../../../engine/sf/place-rules.mjs'
import { arg, has, here } from '../../../engine/test/kit.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const payload = json(join(dist, 'bay/places.json'))
const release = json(join(dist, 'sf/current.json'))
const manifestPath = join(dist, 'sf', release.manifest)
// The pinned release (#1671): the garage list is written against it, so a build of another one says so before any check.
const pin = json(resolve(here, 'sf/pilot/current.json')).release
const rulesPath = join(dist, 'bay', rulesFile(release))
const hasRules = existsSync(rulesPath)
const releaseRules = hasRules ? readFileSync(rulesPath) : null
const measured = checkBuildingIdentity(release, readFileSync(manifestPath), releaseRules, pin)
const releaseNote = measured ? `buildings ${release.release.slice(0, 12)} on pinned survey ${pin.slice(0, 12)}`
  : release.release === pin ? `release ${pin.slice(0, 12)} (the pin)` : `release ${release.release.slice(0, 12)}, but the pin is ${pin.slice(0, 12)}: rebuild ${dist} (node sf/build.mjs --fast --out <dir>) before trusting a failure`
console.log(releaseNote)
const level = json(manifestPath).levels.find((l) => l.level === 0)
let wasm = join(dist, 'page/core.wasm')
if (!existsSync(wasm)) {
  const assets = readdirSync(join(dist, 'assets')).filter(file => /^core-[0-9a-f]{8}\.wasm$/.test(file))
  if (assets.length !== 1) throw new Error('Expected one bundled SF core, found ' + assets.length)
  wasm = join(dist, 'assets', assets[0])
}
const module = new WebAssembly.Module(readFileSync(wasm))
if (!WebAssembly.Module.exports(module).some((e) => e.name === 'world_set_focus')) throw new Error(`${wasm} is a core older than this check (no world_set_focus); ${releaseNote}`)
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const sites = garageSites(payload.shops)
const walkIns = payload.shops.filter((s) => hasStoreInterior(s.c)).map((s) => rawShopToMeta(s, payload))
const tileOf = (v) => Math.floor((v * 10) / level.size)
const overlays = [['bay_marks', 'marks-squares.bin'], ['bay_kerbs', 'kerbs.bin'], ['bay_bridges', 'bridges.bin']].map(([l, f]) => [l, readFileSync(join(dist, 'bay', f))])
/** A core holding the tiles round a place (metres), as the page holds them near it. */
function cityAt(x, z) {
  const core = new WebAssembly.Instance(module, {}).exports
  core.bay_begin()
  const load = (method, bytes) => { const p = core.bay_room(bytes.length); new Uint8Array(core.memory.buffer, p, bytes.length).set(bytes); if (core[method]() < 0) throw new Error(method) }
  for (const [l, b] of overlays) load(l, b)
  if (measured) load('world_rules_load', releaseRules)
  const cx = tileOf(x), cz = tileOf(z)
  for (let i = cx - 1; i <= cx + 1; i++) for (let j = cz - 1; j <= cz + 1; j++) { const t = level.tiles[i + '_' + j]; if (t) load('bay_load', readFileSync(join(dirname(manifestPath), t.path))) }
  return core
}
/** Whether a bay's room (or the pavement before its door) takes ground another's does. */
function overlap(a, b) {
  const inRoom = (bay, x, z) => { const [lx, lz] = toRoom(bay.fit, x, z); return lx >= 0 && lx < bay.fit.widthM * 10 && lz >= -14 && lz < bay.fit.depthM * 10 }
  const [x0, , z0, x1, , z1] = a.box
  for (let x = x0; x < x1; x += 4) for (let z = z0; z < z1; z += 4) if (inRoom(a, x, z) && inRoom(b, x, z)) return true
  return false
}

// #763: the page cuts Pacific Auto Repair before the driver gets there. The phone mover must keep
// the opening even if its shorter edit budget retires distant rubble that the renderer still has.
function checkPacificPhoneDoor() {
  const site = GARAGES.find((s) => s.id === 'pacific-auto-repair')
  const core = cityAt(site.x, site.z)
  const bay = fitBay(site, core, walkIns.filter((w) => Math.hypot(w.x - site.x, w.z - site.z) < 52))
  check(!!bay, 'Pacific Auto Repair holds a bay')
  if (!bay) return
  const { fit, door, lane } = bay
  const solid = (x, y, z) => core.world_solid(x, y, z) !== 0
  const x = Math.round(site.x * 10), z = Math.round(site.z * 10)
  const [doorX, doorZ] = toWorld(fit, lane, 2)
  const [jambX, jambZ] = toWorld(fit, door.left - 1, 0)
  const y = fit.floorYCells + 10
  check(solid(doorX, y, doorZ), 'the original facade is solid where the door is cut')
  core.world_budget(2, 32, 64, 64)
  core.world_set_focus(x + 2000, z)
  writeCoreEdits(core, bayEdit(bay).words)
  check(!solid(doorX, y, doorZ), 'the approach opens the Pacific garage door before edit pressure')
  // Just over 1 MiB of recent row edits near the driver, enough to trigger solver pruning.
  const debris = []
  for (let py = 0; py < 210; py++) for (let pz = z; pz < z + 250; pz++) debris.push(x + 2000, x + 2001, py, pz, 7)
  writeCoreEdits(core, rows(debris, [x + 2000, 0, z, x + 2001, 210, z + 250]).words)
  core.world_set_focus(x, z)
  const way = wayIn(bay, solid)
  check(!way, `the phone mover keeps Pacific Auto Repair's drive through open after edit pressure (${way ? `${way.why} at ${way.at}` : 'clear'})`)
  check(solid(jambX, y, jambZ), 'the jamb beside the door still collides')

  const car = makeCar([0, 0, 0])
  const [startX, startZ] = toWorld(fit, lane, -45)
  const startY = core.feet_at(startX, startZ)
  const write = (data) => {
    const ptr = core.edits_room(data.length)
    new data.constructor(core.memory.buffer, ptr, data.length).set(data)
  }
  write(car.cells)
  core.living_spawn(...car.size, startX, startY + 1, startZ, 0)
  const id = core.living_last()
  const motor = numbers(car.motor)
  write(motor)
  const yaw = Math.atan2(fit.nz, -fit.nx)
  if (!id || !core.living_motor(id, motor.length) || !core.living_place(id, startX, startY + 7, startZ, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2))) {
    throw new Error('could not spawn the car for the Pacific Auto Repair drive')
  }
  let depth = -45, speed = 0
  for (let i = 0; i < 480 && depth < 30; i++) {
    core.living_drive(id, i < 45 ? 0 : speed < 20 ? 0.45 : 0, 0, 0, 0, 0)
    const count = core.bodies_advance(1 / 60)
    const state = read(new Uint32Array(core.memory.buffer, core.bodies_words(), count))
    const move = state.moves.find((m) => m.id === id)
    if (move) depth = toRoom(fit, move.pos[0], move.pos[2])[1]
    speed = state.live.find((l) => l.id === id)?.speed ?? speed
  }
  check(depth >= 30, `a car drives 3 m into Pacific Auto Repair after edit pressure (reached ${(depth / 10).toFixed(1)} m)`)
}

console.log(`${sites.length} repair and body shops in the places data`)
const t0 = performance.now()
const kept = [], left = []
let planted = 0, caught = 0
for (const group of Map.groupBy(sites, (s) => tileOf(s.x) + '_' + tileOf(s.z)).values()) {
  const core = cityAt(group[0].x, group[0].z), solid = (x, y, z) => core.world_solid(x, y, z) !== 0
  for (const s of group) {
    const bay = fitBay(s, core, walkIns.filter((w) => Math.hypot(w.x - s.x, w.z - s.z) < 52))
    if (!bay) { left.push(`${s.name} (${s.street}): no bay`); continue }
    const other = kept.find((k) => overlap(bay, k.bay) || overlap(k.bay, bay))
    if (other) { left.push(`${s.name} (${s.street}): in ${other.site.name}'s bay`); continue }
    writeCoreEdits(core, bayEdit(bay).words)
    const way = wayIn(bay, solid)
    if (way) { left.push(`${s.name} (${s.street}): way in ${way.why} at ${way.at} once cut`); failures.push(`${s.name}: its way in is ${way.why} once its bay is cut`); continue }
    kept.push({ site: s, bay })
    // A block planted in the door, as high as a bumper: the way in is no longer drivable, and that is seen.
    const [ax, az] = toWorld(bay.fit, bay.lane, 0), y = bay.fit.floorYCells + 1, box = [ax - 2, y, az - 2, ax + 3, y + 7, az + 3]
    writeCoreEdits(core, boxes(Int32Array.of(ax - 2, ax + 3, y, y + 7, az - 2, az + 3, 12), box).words)
    planted++
    if (wayIn(bay, solid)) caught++
    writeCoreEdits(core, boxes(Int32Array.of(ax - 2, ax + 3, y, y + 7, az - 2, az + 3, 0), box).words)
  }
}
const ms = performance.now() - t0
console.log(`\n${kept.length} hold a bay a car drives into (${(ms / 1000).toFixed(1)} s); left out:`)
for (const l of left) console.log(`  - ${l}`)
console.log('')
check(failures.length === 0, `every bay cut has a drivable way in (${kept.length})`)
check(planted > 0 && caught === planted, `a block planted in a door is found every time (${caught} of ${planted})`)
check(kept.length >= 60, `garages all over the city (${kept.length} of ${sites.length} shops)`)

// The list the page opens: written from what was found, or held to it.
const line = (g) => `  { id: ${JSON.stringify(g.id)}, name: ${JSON.stringify(g.name)}, street: ${JSON.stringify(g.street)}, x: ${g.x}, z: ${g.z}, nx: ${g.nx}, nz: ${g.nz}, widthM: ${g.widthM} },`
if (has('write')) {
  writeFileSync(join(here, '../games/voxels-world/places/sf/garage-sites.ts'), `// The garages (#733): every repair and body shop in San Francisco's places data (bay/places.json, garages.ts
// \`garageSites\`) whose building holds a bay a car drives into, in the release's tiles. Written by
// \`node test/sf-garage-doors.mjs --write\`, which fails when this differs from what the city holds. Do not edit.
import type { GarageSite } from './garages.ts'

export const GARAGE_SITES: readonly GarageSite[] = [
${kept.map((k) => line(k.site)).join('\n')}
]
`)
  console.log(`  wrote ${kept.length} garages to page/garage-sites.ts`)
} else {
  const want = new Map(kept.map((k) => [k.site.id, k.site])), have = new Set(GARAGES.map((g) => g.id))
  const extra = [...have].filter((id) => !want.has(id)), missing = [...want.keys()].filter((id) => !have.has(id))
  check(!extra.length && !missing.length, `the page opens exactly these (${extra.length ? `pinned with no bay: ${extra.join(', ')}; ` : ''}${missing.length ? `not pinned: ${missing.join(', ')}; ` : ''}node test/sf-garage-doors.mjs --write writes them; ${releaseNote})`)
  const moved = GARAGES.filter((g) => want.has(g.id) && line(want.get(g.id)) !== line(g))
  check(!moved.length, `each where the places data has it (${moved.map((g) => g.id).join(', ') || 'all'})`)
}
check(kept.some((k) => k.site.id === DELIVERY_GARAGE), `the K3 is delivered to one of them (${DELIVERY_GARAGE})`)
checkPacificPhoneDoor()
if (failures.length) { console.log(`\n${failures.length} failed:\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nsf-garage-doors: all passed')
