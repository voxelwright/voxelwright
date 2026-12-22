// The Marconi showroom (#2359, places/sf/showroom.ts) in the city as it is built: its room is fitted in the store's own
// building as the page fits it and cut into the core's world, and then a car standing where the gold one does leaves
// under its own power, by the core's physics:
//
//   - the building holds the room, and the street before its middle pane can be driven;
//   - the pane is solid, the way in beside it lets a person through, and nothing but glass is in the car's way;
//   - at full throttle from a standstill the car goes through the pane (`panesMet`, `shatterEdit`, with the page's delay)
//     and keeps its speed;
//   - the check can fail: with the glass left to the core alone the same car is stopped by it, as #2359 first found.
//
//   node test/sf-showroom.mjs [--dist dist-sf]
import { MATERIALS } from '../../../engine/page/sound/kinds.ts'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { hasStoreInterior, rawShopToMeta } from '../places/sf/delivery.ts'
import { car as makeCar, numbers } from '../../../engine/page/living.ts'
import { read } from '../../../engine/page/told.ts'
import { roomCells, toRoom, toWorld, wayIn } from '../places/sf/garages.ts'
import { SHOWROOM, fitShowroom, panesMet, shatterEdit, shopFront, showroomEdit, spotOf, standingAt } from '../places/sf/showroom.ts'
import { writeCoreEdits } from '../../../engine/page/wasm.ts'
import { arg, here } from '../../../engine/test/kit.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const payload = json(join(dist, 'bay/places.json'))
const release = json(join(dist, 'sf/current.json'))
const manifestPath = join(dist, 'sf', release.manifest)
const level = json(manifestPath).levels.find((l) => l.level === 0)
let wasm = join(dist, 'page/core.wasm')
if (!existsSync(wasm)) wasm = join(dist, 'assets', readdirSync(join(dist, 'assets')).find((f) => /^core-[0-9a-f]{8}\.wasm$/.test(f)))
const module = new WebAssembly.Module(readFileSync(wasm))
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const tileOf = (v) => Math.floor((v * 10) / level.size)
/** A core holding the tiles round the showroom, as the page holds them near it. */
function city() {
  const core = new WebAssembly.Instance(module, {}).exports
  core.bay_begin()
  const load = (method, bytes) => { const p = core.bay_room(bytes.length); new Uint8Array(core.memory.buffer, p, bytes.length).set(bytes); if (core[method]() < 0) throw new Error(method) }
  for (const [l, f] of [['bay_marks', 'marks-squares.bin'], ['bay_kerbs', 'kerbs.bin'], ['bay_bridges', 'bridges.bin']]) load(l, readFileSync(join(dist, 'bay', f)))
  const cx = tileOf(SHOWROOM.x), cz = tileOf(SHOWROOM.z)
  for (let i = cx - 1; i <= cx + 1; i++) for (let j = cz - 1; j <= cz + 1; j++) { const t = level.tiles[i + '_' + j]; if (t) load('bay_load', readFileSync(join(dirname(manifestPath), t.path))) }
  return core
}
const walkIns = payload.shops.filter((s) => hasStoreInterior(s.c)).map((s) => rawShopToMeta(s, payload)).filter((w) => Math.hypot(w.x - SHOWROOM.x, w.z - SHOWROOM.z) < 52)

/** The showroom cut into a fresh city, with more cells over it (a planted fault). */
function built(extra) {
  const core = city(), room = fitShowroom(core, walkIns)
  if (!room) return { core, room }
  writeCoreEdits(core, showroomEdit(room).words)
  if (extra) writeCoreEdits(core, roomCells(room, extra(room)).words)
  return { core, room }
}

/** Frames between the page seeing the car meet the glass and the cells being gone from the physics' world: a message each way and a step. */
const LATE = 3
/** The gold car's drive out at full throttle: how far it got from the glass (cells, out is positive), when it was 4 m out, and its speed as its nose met the glass, at its slowest in the second after, and at the end of it. */
function driveOut({ core, room }, shatters = true) {
  const at = standingAt(room, 'gold'), car = makeCar([0, 0, 0])
  const write = (data) => { const ptr = core.edits_room(data.length); new data.constructor(core.memory.buffer, ptr, data.length).set(data) }
  write(car.cells)
  core.living_spawn(...car.size, at.x, at.y + 2, at.z, 0)
  const id = core.living_last(), motor = numbers(car.motor), half = [car.size[0] / 2, car.size[2] / 2]
  write(motor)
  // (The bare car's front is along +x: turned to face the street.)
  const yaw = Math.atan2(-room.fit.nz, room.fit.nx)
  if (!id || !core.living_motor(id, motor.length) || !core.living_place(id, at.x, at.y + 8, at.z, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2))) throw new Error('could not put the car in the showroom')
  let out = -Infinity, seconds = null, met = null, before = 0, after = null, was = null, slowest = Infinity
  for (let i = 0; i < 420; i++) {
    core.living_drive(id, i < 60 ? 0 : 1, 0, 0, 0, 0)
    const count = core.bodies_advance(1 / 60), state = read(new Uint32Array(core.memory.buffer, core.bodies_words(), count))
    const move = state.moves.find((m) => m.id === id), speed = state.live.find((l) => l.id === id)?.speed ?? 0
    if (move) {
      out = -toRoom(room.fit, move.pos[0], move.pos[2])[1]
      const v = was ? move.pos.map((p, a) => (p - was[a]) * 60) : [0, 0, 0]
      was = move.pos
      const panes = met === null ? panesMet(room, move.pos, v, [room.fit.nx, 0, room.fit.nz], half) : []
      if (panes.length) { met = { i, panes }; before = speed }
    }
    if (met && shatters && i === met.i + LATE) writeCoreEdits(core, shatterEdit(room, met.panes).words)
    if (met && i > met.i && i <= met.i + 60) slowest = Math.min(slowest, speed)
    if (met && i === met.i + 60) after = speed
    if (seconds === null && out > 40) seconds = (i - 60) / 60
  }
  return { out, seconds, before, after, slowest, panes: met?.panes }
}

const { core, room } = built()
check(!!room, `the store's building holds the showroom${room ? ` (${room.fit.widthM} by ${room.fit.depthM} by ${room.fit.heightM} m)` : ''}`)
if (room) {
  const solid = (x, y, z) => core.world_solid(x, y, z) !== 0, front = shopFront(room), y = room.fit.floorYCells
  const cell = (lx, up, lz) => { const [x, z] = toWorld(room.fit, lx, lz); return core.world_kind(x, y + up, z) & 15 }
  const mid = Math.round((front.walk[0] + front.walk[1]) / 2)
  check(cell(room.lane, 10, -0.5) === 11 || cell(room.lane, 10, 0) === 11 || cell(room.lane, 10, -1) === 11, 'glass stands in the middle pane')
  let shut = 0
  for (let lz = -14; lz < 20; lz++) for (let up = 2; up < 20; up++) for (const off of [-3, 0, 3]) { const [x, z] = toWorld(room.fit, mid + off, lz); if (solid(x, y + up, z)) shut++ }
  check(shut === 0, `a person can walk in beside it (${shut} cells in the way)`)
  // The window from the street: no tree before it, the pavement whole, and a dark band over the glass with none of the wall through it.
  const bare = city(), growth = (c, lx, up, lz) => { const [x, z] = toWorld(room.fit, lx, lz); return ['wood', 'leaves'].includes(MATERIALS[c.world_kind(x, y + up, z) & 15]) }
  let before = 0, stands = 0, others = [0, 0], dug = 0
  for (let lz = -70; lz < -3; lz++) for (let lx = -20; lx < 124; lx++) {
    for (let up = 1; up < 110; up++) { const here = lx > 26; if (growth(bare, lx, up, lz)) { if (here) before++; else others[0]++ } if (growth(core, lx, up, lz)) { if (here) stands++; else others[1]++ } }
    const [x, z] = toWorld(room.fit, lx, lz)
    if (lz < -15 && core.world_solid(x, y - 1, z) !== bare.world_solid(x, y - 1, z)) dug++
  }
  check(before > 5000 && stands === 0, `the tree before the window is gone (${before} cells of it, ${stands} left)`)
  check(others[0] > 5000 && others[1] === others[0], `and no other is touched (${others[1]} cells of ${others[0]})`)
  check(dug === 0, `the pavement is whole (${dug} cells)`)
  let through = 0
  const H = Math.round(room.fit.heightM * 10), W = Math.round(room.fit.widthM * 10)
  for (let lx = 4; lx < W - 4; lx++) for (let up = front.high + 1; up < H; up++) for (let lz = -14; lz <= 2; lz++) { const [x, z] = toWorld(room.fit, lx, lz), k = core.world_kind(x, y + up, z); if (!k) continue; if (MATERIALS[k & 15] !== 'plaster' || k >> 8 !== 13) through++; break } // (13: the band's near-black)
  check(through === 0, `the band over the glass is one piece (${through} cells of the old wall in it)`)
  let hidden = 0
  const gold = spotOf(room, 'gold')
  for (const from of [gold.lx - 40, gold.lx, gold.lx + 40]) for (const to of [-8, 0, 8]) for (let t = 0; t < 1; t += 0.004) { const lz = -180 + t * (180 + gold.lz - 26), lx = from + t * (gold.lx + to - from), m = cell(lx, 17 - t * 7, lz); if (m !== 0 && m !== 11) hidden++ }
  check(hidden === 0, `the gold car is seen from across the lanes (${hidden} cells in the way)`)
  // Nothing but glass between the car and the street.
  let hard = 0
  for (let lz = -14; lz < spotOf(room, 'gold').lz; lz++) for (let lx = room.lane - 12; lx <= room.lane + 12; lx++) for (let up = 2; up < 19; up++) { const m = cell(lx, up, lz); if (m !== 0 && m !== 11) hard++ }
  check(hard === 0, `nothing but glass is in the gold car's way (${hard} other cells)`)
  const lane = built((r) => [r.door.left - 1, r.door.right + 1, 1, r.door.high, -2, 2, 0])
  const blocked = wayIn(lane.room, (x, yy, z) => lane.core.world_solid(x, yy, z) !== 0, spotOf(room, 'gold').lz - 26)
  check(!blocked, `the street before the pane can be driven (${blocked ? `${blocked.why} at ${blocked.at}` : 'clear'})`)
  const run = driveOut({ core, room })
  const told = (r) => `${(r.before / 10).toFixed(1)} m/s into the glass, slowest after ${(r.slowest / 10).toFixed(1)}, ${r.after === null ? '-' : (r.after / 10).toFixed(1)} a second later, 4 m out after ${r.seconds === null ? 'never' : r.seconds.toFixed(1) + ' s'}`
  check(run.panes?.join() === '1', `the gold car meets the middle pane and no other (${run.panes?.join() ?? 'none'})`)
  check(run.seconds !== null && run.seconds < 2.5 && run.slowest > run.before * 0.8, `it goes through and keeps its speed (${told(run)})`)
  const left = driveOut(built(), false)
  check(left.slowest < left.before * 0.3, `with the glass left to the core the same car is stopped (${told(left)})`)
}
if (failures.length) { console.log(`\nsf-showroom: ${failures.length} FAILED:\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nsf-showroom: all checks passed')
