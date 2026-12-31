// The Marconi showroom (#2359, places/sf/showroom.ts) in the city as it is built: its room is fitted in the store's own
// building as the page fits it and cut into the core's world, and then a car standing where the gold one does leaves
// under its own power, by the core's physics:
//
//   - the building holds the room, and the street before its middle pane can be driven;
//   - the pane is solid, the way in beside it lets a person through, and nothing but glass is in the car's way;
//   - at full throttle from a standstill the car goes through the pane (`panesMet`, `shatterEdit`, with the page's delay)
//     and keeps its speed, and the whole sheet is gone before it is touched;
//   - left to the core alone (a car the page does not break glass for) it goes through as well, because the core breaks
//     the glass in its way (#2017, bodies/breach.rs) as it is met, and not because it slips past a sheet that stands;
//   - the check can fail: the same car is stopped by the same glass with the core's breaking through switched off, and by
//     steel in exactly the sheet's cells, and a car that gets out past an unbroken sheet is told from one that broke it.
//
//   node test/sf-showroom.mjs [--dist dist-sf]
import { MATERIALS } from '../../../engine/page/sound/kinds.ts'
import { garageCity } from './lib/garage-city.mjs'
import { resolve } from 'node:path'
import { hasStoreInterior, rawShopToMeta } from '../places/sf/delivery.ts'
import { car as makeCar, numbers } from '../../../engine/page/living.ts'
import { read } from '../../../engine/page/told.ts'
import { roomCells, toRoom, toWorld, wayIn } from '../places/sf/garages.ts'
import { SHOWROOM, fitShowroom, mendEdit, panes, panesMet, shatterEdit, shopFront, showroomEdit, spotOf, standingAt } from '../places/sf/showroom.ts'
import { writeCoreEdits } from '../../../engine/page/wasm.ts'
import { arg, here } from '../../../engine/test/kit.mjs'

const dist = resolve(here, arg('dist', 'dist-sf'))
const { payload, cityAt } = garageCity(dist)
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const city = () => cityAt(SHOWROOM.x, SHOWROOM.z)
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
const GLASS = MATERIALS.indexOf('glass'), STEEL = MATERIALS.indexOf('steel')
const key = (x, y, z) => `${x},${y},${z}`
/** The world cells that an edit empties, of boxes (x0, x1, y0, y1, z0, z1, kind) or of runs (x0, x1, y, z, kind). */
function* emptied(words, boxes) {
  for (let i = 0; i < words.length; i += boxes ? 7 : 5) {
    const [x0, x1, y0, y1, z0, z1, kind] = boxes ? words.subarray(i, i + 7) : [words[i], words[i + 1], words[i + 2], words[i + 2] + 1, words[i + 3], words[i + 3] + 1, words[i + 4]]
    if (kind === 0) for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) yield [x, y, z]
  }
}
/** Every cell of the middle sheet: what the page empties when it shatters it. */
const sheetCells = (room) => [...new Map([...emptied(shatterEdit(room, [1]).words.subarray(2), true)].map((c) => [key(...c), c])).values()]
/** Those of them that a car's body cannot get by: a cell in from its sides, and between its floor and its roof. */
const inTheWay = (room, cells, lx, half) => cells.filter(([x, y, z]) => Math.abs(toRoom(room.fit, x + 0.5, z + 0.5)[0] - lx) < half[1] - 1 && y >= room.fit.floorYCells + 4 && y < room.fit.floorYCells + 9)
/**
 * The gold car's drive out at full throttle: how far it got from the glass (cells, out is positive), when it was 4 m out,
 * and its speed as its nose met the glass, at its slowest in the second after, and at the end of it. And of the glass:
 * the cells of it in the car's way, how many of those the core had told the page it emptied by the time the nose was past
 * the sheet, how many stand at the end (`standing`, and of the whole sheet `whole`), and what the car was told to strike.
 *
 * `glass`: who breaks it. 'page', the page as it is met; 'core', nobody but the physics; 'crash', the car
 * cannot breach the pane (`living_breaks` off), though the crash itself can still damage it after the car stops.
 * 'slips' plants a fault by removing the pane and putting it back unbroken behind the car.
 */
function driveOut({ core, room }, glass = 'page') {
  const at = standingAt(room, 'gold'), car = makeCar([0, 0, 0])
  const write = (data) => { const ptr = core.edits_room(data.length); new data.constructor(core.memory.buffer, ptr, data.length).set(data) }
  write(car.cells)
  core.living_spawn(...car.size, at.x, at.y + 2, at.z, 0)
  const id = core.living_last(), motor = numbers(car.motor), half = [car.size[0] / 2, car.size[2] / 2]
  write(motor)
  // (The bare car's front is along +x: turned to face the street.)
  const yaw = Math.atan2(-room.fit.nz, room.fit.nx)
  if (!id || !core.living_motor(id, motor.length) || !core.living_place(id, at.x, at.y + 8, at.z, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2))) throw new Error('could not put the car in the showroom')
  if (glass === 'crash' && !core.living_breaks(id, 0)) throw new Error('could not switch off breaking through')
  const sheet = sheetCells(room), told = new Set(), stand = (cells) => cells.filter((c) => core.world_solid(...c) !== 0).length
  let out = -Infinity, seconds = null, met = null, before = 0, after = null, was = null, slowest = Infinity
  let way = [], broke = null, struck = null, back = false
  for (let i = 0; i < 420; i++) {
    core.living_drive(id, i < 60 ? 0 : 1, 0, 0, 0, 0)
    const count = core.bodies_advance(1 / 60), state = read(new Uint32Array(core.memory.buffer, core.bodies_words(), count))
    const move = state.moves.find((m) => m.id === id), speed = state.live.find((l) => l.id === id)?.speed ?? 0
    for (const edit of state.edits) for (const c of emptied(edit.runs, edit.boxes)) told.add(key(...c))
    if (move) {
      const [lx, lz] = toRoom(room.fit, move.pos[0], move.pos[2])
      out = -lz
      const v = was ? move.pos.map((p, a) => (p - was[a]) * 60) : [0, 0, 0]
      was = move.pos
      const panes = met === null ? panesMet(room, move.pos, v, [room.fit.nx, 0, room.fit.nz], half) : []
      if (panes.length) { met = { i, panes }; before = speed; way = inTheWay(room, sheet, lx, half) }
      // (The sheet is one cell thick, from 0 to 1 out.)
      if (met && broke === null && out + half[0] > 2) broke = way.filter((c) => told.has(key(...c))).length
    }
    if (met && struck === null && broke === null) struck = state.struck.find((s) => s.a === id && s.b === 0 && s.at[1] > room.fit.floorYCells + 2)?.kindB ?? null
    if (met && (glass === 'page' || glass === 'slips') && i === met.i + LATE) writeCoreEdits(core, shatterEdit(room, met.panes).words)
    if (glass === 'slips' && !back && out - half[0] > 4) { back = true; writeCoreEdits(core, mendEdit(room, met.panes).words) }
    if (met && i > met.i && i <= met.i + 60) slowest = Math.min(slowest, speed)
    if (met && i === met.i + 60) after = speed
    if (seconds === null && out > 40) seconds = (i - 60) / 60
  }
  return { out, seconds, before, after, slowest, panes: met?.panes, struck: struck === null ? null : struck & 15, way: way.length, broke, standing: stand(way), whole: stand(sheet), sheet: sheet.length }
}
/** It is out in time and never lost its speed. */
const passes = (r) => r.seconds !== null && r.seconds < 2.5 && r.before > 0 && Number.isFinite(r.slowest) && r.slowest > r.before * 0.8
/** It struck glass, and every cell of it in its way was broken by the core before the car was past it, and stays gone. */
const breaksGlass = (r) => r.struck === GLASS && r.way >= 60 && r.broke === r.way && r.standing === 0
/** It lost its speed at the sheet, and never got out. */
const stopped = (r) => r.slowest < r.before * 0.3 && r.seconds === null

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
  const lost = (r) => `struck ${r.struck === null ? 'nothing' : MATERIALS[r.struck]}, ${r.broke ?? 0} of the ${r.way} cells in its way broken by the core as it passed, ${r.standing} of them and ${r.whole} of the sheet's ${r.sheet} standing after`
  check(run.panes?.join() === '1', `the gold car meets the middle pane and no other (${run.panes?.join() ?? 'none'})`)
  check(passes(run), `it goes through and keeps its speed (${told(run)})`)
  check(run.struck === null && run.whole === 0, `and the page has the whole sheet out before it is touched (${lost(run)})`)
  // Without the page (`mayLay` says no, or it is not the player's car) the core breaks what the car meets.
  const left = driveOut(built(), 'core')
  check(left.panes?.join() === '1' && passes(left), `with the glass left to the core the same car goes through as well (${told(left)})`)
  check(breaksGlass(left), `because the core breaks the glass in its way as it is met (${lost(left)})`)
  // What the two checks before this one would say of a car that is stopped, or of one that goes through without breaking anything.
  const held = driveOut(built(), 'crash')
  check(stopped(held) && !passes(held) && held.struck === GLASS, `the same glass stops the same car when it may not break through (${told(held)}, ${held.whole} of ${held.sheet} cells still stand after the crash)`)
  const [a, b] = panes(room)[1], steel = built((r) => [a, b, 1, shopFront(r).high + 1, -1, 0, STEEL])
  const filled = sheetCells(steel.room).filter(([x, yy, z]) => (steel.core.world_kind(x, yy, z) & 15) === STEEL).length
  const wall = driveOut(steel, 'core')
  check(filled === wall.sheet && stopped(wall) && !passes(wall) && !breaksGlass(wall) && wall.struck === STEEL && wall.standing > wall.way * 0.9, `steel in the sheet's own cells stops it (${filled} cells of ${wall.sheet}; ${told(wall)}; ${lost(wall)})`)
  const slips = driveOut(built(), 'slips')
  check(passes(slips) && !breaksGlass(slips) && slips.whole === slips.sheet, `and a car that is out as fast past a sheet it never broke is found out (${told(slips)}; ${lost(slips)})`)
}
if (failures.length) { console.log(`\nsf-showroom: ${failures.length} FAILED:\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nsf-showroom: all checks passed')
