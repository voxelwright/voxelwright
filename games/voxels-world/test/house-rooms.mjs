// The rooms the page cuts out of a building made whole from rules (#2844): a walk-in shop, a garage. Such a building is
// hollow, and `feet_at` answers the ground of its lot, so a fit that went by roof height alone found no building in the
// whole generated city: no garage opened, the showroom was gone, and shops became stalls in somebody's hall or yard.
// Two buildings share a party wall on flat ground. The shipping fits run on the real core.
//
//   node --test games/voxels-world/test/house-rooms.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fallenFittings } from '../../../engine/page/fitting-wire.ts'
import { read } from '../../../engine/page/told.ts'
import { buildWalkInShellEdit, fitWalkInFootprint, walkInLocalToWorld } from '../../../engine/page/walkin-interiors.ts'
import { houseLotsNear } from '../../../engine/page/whole-houses.ts'
import { writeWorldEdit } from '../../../engine/page/wasm.ts'
import { encodeHouses, give } from '../../../engine/sf/houses.mjs'
import { placeRulesBin } from '../../../engine/sf/place-rules.mjs'
import { bayEdit, fitBay } from '../places/sf/garages.ts'
import { createCoreHandle } from '../places/sf/main/boot.ts'
import { walkInLand } from '../places/sf/main/play-features.ts'

const module = new WebAssembly.Module(readFileSync(new URL('../../../engine/page/core.wasm', import.meta.url)))
const GROUND = 100, ROOF = 300, YARD = 6
/** Outlines (cells: x0, z0, x1, z1) with their fronts on z = 200: two buildings side by side, and one too small for a shop. */
const WEST = [100, 200, 260, 400], EAST = [260, 200, 420, 400], TINY = [440, 200, 480, 270]
const LOTS = [WEST, EAST, TINY]

/** Flat ground and the surveyed buildings, as a tile of the bake's own shape. */
function tile() {
  const gw = 65, tw = 128, out = Buffer.alloc(64 + gw * gw * 2 + tw * tw * 4 + LOTS.length * (24 + 48))
  let at = 0
  const i32 = (...v) => { for (const n of v) at = out.writeInt32LE(n, at) }
  i32(0x31594142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, LOTS.length, 4 * LOTS.length, 0, 0)
  for (let i = 0; i < gw * gw; i++) at = out.writeInt16LE(GROUND, at)
  for (let z = 0; z < tw * 5; z += 5) for (let x = 0; x < tw * 5; x += 5) {
    at = out.writeInt16LE(LOTS.some(([x0, z0, x1, z1]) => x >= x0 && x < x1 && z >= z0 && z < z1) ? ROOF : -32768, at)
  }
  out.fill(YARD, at, at += tw * tw)
  out.fill(3, at, at += tw * tw)
  LOTS.forEach((_, i) => i32(4 * i, 4, 7 | 6 << 8, 9 | 1 << 8, 35 | 40 << 8 | (7 + i) << 24, GROUND))
  for (const [x0, z0, x1, z1] of LOTS) i32(x0, z0, 3, x1, z0, 1, x1, z1, 1, x0, z1, 5)
  assert.equal(at, out.length)
  return out
}
const FLAT = Array(9).fill(0)
const house = ([x0, z0, x1, z1], id, over) => ({
  id, replaces: [x0, z0, x1, z1], corner: [x0, z0], toward: [x1, z0], depth: z1 - z0, style: 'BrickCommercial', floors: 3,
  streets: ['front'], trade: 'cafe', seed: 7, scheme: 0, foot: GROUND + 1, ground: { front: FLAT, left: FLAT, right: FLAT, back: FLAT }, ...over,
})
const RULES = Buffer.concat([placeRulesBin(), encodeHouses([house(WEST, 'west'), house(EAST, 'east', { trade: 'garages', seed: 11 }), house(TINY, 'tiny', { floors: 1 })])])
const TILE = tile()
function city() {
  const c = new WebAssembly.Instance(module).exports
  c.bay_begin()
  give(c, RULES, c.world_rules_load, 'rules')
  const at = c.bay_room(TILE.length)
  new Uint8Array(c.memory.buffer, at, TILE.length).set(TILE)
  assert.equal(c.bay_load(), 1)
  return c
}
/** Whose lot a column is on. */
const houseAt = (c, x, z) => houseLotsNear(c, x, z, 1)(x, z)
/** The core as the page's features see it. */
const landOf = (c) => walkInLand(createCoreHandle(c).core, true)
const place = (x, over = {}) => ({ id: 'shop', name: 'shop', category: 'pizza', x, z: 20, nx: 0, nz: -1, widthM: 9, ...over })
const lotOf = (c, fit) => {
  const ids = new Set()
  for (let lx = 0; lx <= fit.widthM; lx += 0.2) for (let lz = 0.2; lz <= fit.depthM; lz += 0.2) {
    const [x, , z] = walkInLocalToWorld(fit, lx, 0, lz)
    ids.add(houseAt(c, Math.floor(x), Math.floor(z)))
  }
  return [...ids]
}

test('a column is on the lot of the building that stands there, and the street is on none', () => {
  const c = city()
  assert.deepEqual([houseAt(c, 180, 300), houseAt(c, 259, 300), houseAt(c, 260, 300), houseAt(c, 180, 195), houseAt(c, 180, 405)].map((i, _, all) => i < 0 ? -1 : all.indexOf(i)), [0, 0, 2, -1, -1])
  assert.equal(houseAt({}, 180, 300), -1, 'a core with no such buildings')
})

test('a shop in a generated building gets a whole room, in that building alone and under its first ceiling', () => {
  const c = city(), land = landOf(c)
  assert.ok(c.feet_at(180, 300) <= GROUND + 2, 'the lot reads as open ground, which is what hid the building')
  for (const x of [18, 25, 34]) {
    const fit = fitWalkInFootprint(place(x), land)
    assert.ok(fit && !fit.compact, `a room at ${x} m`)
    assert.ok(fit.widthM >= 3.2 && fit.depthM >= 5 && fit.heightM >= 2.8, `${fit.widthM} by ${fit.depthM} by ${fit.heightM} m`)
    assert.deepEqual(lotOf(c, fit), [houseAt(c, x * 10, 300)], 'no room runs through the party wall')
    const [mx, , mz] = walkInLocalToWorld(fit, fit.widthM / 2, 0, fit.depthM / 2).map(Math.floor)
    let ceiling = fit.floorYCells + 20
    while (!c.world_kind(mx, ceiling, mz)) ceiling++
    assert.ok(fit.floorYCells + fit.heightM * 10 <= ceiling, `the shop ends under the storey above (${fit.heightM} m, ceiling at ${ceiling - fit.floorYCells} cells)`)
  }
})

/** Lays a shop's room as the page does. */
const THEME = { floor: 'checker', wallKind: 9, wainscotKind: 9, floorKindA: 7, floorKindB: 7, ceilingKind: 9, accentKind: 9, trimKind: 12 }
const open = (c, fit) => writeWorldEdit(c, { ...buildWalkInShellEdit({ theme: THEME }, fit), walkInShell: true })
/** Every cell from the ground to over the first storey in a block of columns. */
const block = (c, x0, x1, z0, z1, y0 = GROUND + 1, y1 = GROUND + 60) => {
  const out = []
  for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) for (let y = y0; y < y1; y++) out.push(c.world_kind(x, y, z))
  return out
}

test('a shop under a low ceiling is as low, though part of its floor is open further up, and the storey over it stays', () => {
  const c = city(), land = landOf(c), y = GROUND + 31
  // The floor of the storey above steps down to 3 m over the west half of the room.
  writeWorldEdit(c, { words: Int32Array.of(5, 1, 104, 188, y, y + 3, 204, 396, 9), box: [104, y, 204, 188, y + 3, 396] })
  const fit = fitWalkInFootprint(place(18), land), over = block(c, 104, 188, 204, 396, y, y + 3)
  assert.ok(fit && !fit.compact && fit.heightM > 2.5, 'there is a shop all the same')
  open(c, fit)
  assert.ok(fit.floorYCells + Math.round(fit.heightM * 10) <= y, `${fit.heightM} m high under ${y - fit.floorYCells} cells`)
  assert.deepEqual(block(c, 104, 188, 204, 396, y, y + 3), over)
})

test('a shopfront at an angle to the party wall cuts nothing next door', () => {
  for (const x of [22, 23, 24, 25]) for (const turn of [0.5, 0.6, 0.75]) {
    const c = city(), fit = fitWalkInFootprint(place(x, { nx: Math.sin(turn), nz: -Math.cos(turn) }), landOf(c)), before = block(c, 260, 330, 200, 300)
    assert.ok(fit && !fit.compact, `a room at ${x} m, turned ${turn}`)
    open(c, fit)
    assert.deepEqual(block(c, 260, 330, 200, 300), before, `at ${x} m, turned ${turn}`)
  }
})

test('what hung where a room now opens is taken down, though nothing had asked for the cells of its building', () => {
  // The solver's core: the page tells it of a tall door, and it has never made this house.
  const c = city(), door = [110, 160, GROUND + 1, GROUND + 38, 190, 230]
  writeWorldEdit(c, { words: Int32Array.of(5, 1, ...door, 0), box: [110, GROUND + 1, 190, 160, GROUND + 38, 230] })
  assert.ok(c.bodies_count() > 0, 'it has something to look at')
  const n = c.bodies_advance(1 / 60), felled = read(new Uint32Array(c.memory.buffer, c.bodies_words(), n)).felled.filter((f) => fallenFittings.owns(f))
  assert.deepEqual(felled.map((f) => f.id), [0], 'the board over that shop alone, and it does not fall on the pavement')
})

test('a garage opens in one, and leaves the storeys over it and the building next door as they were', () => {
  const c = city(), site = { id: 'g', name: 'g', street: '', x: 34, z: 20, nx: 0, nz: -1, widthM: 14 }
  const bay = fitBay(site, landOf(c))
  assert.ok(bay, 'a bay a car drives into')
  assert.deepEqual(lotOf(c, bay.fit), [houseAt(c, 340, 300)])
  const top = bay.fit.floorYCells + Math.round(bay.fit.heightM * 10)
  const cells = () => {
    const out = []
    for (let z = 200; z < 400; z += 2) {
      for (let x = 260; x < 420; x += 2) for (let y = top + 1; y < top + 40; y += 3) out.push(c.world_kind(x, y, z))
      for (let x = 100; x < 260; x += 2) for (let y = GROUND + 1; y < top + 40; y += 3) out.push(c.world_kind(x, y, z))
    }
    return out
  }
  const before = cells()
  assert.ok(before.some(Boolean), 'both stand')
  writeWorldEdit(c, { ...bayEdit(bay), walkInShell: true })
  const [dx, dz] = [340, 200].map((v, i) => Math.round((i ? bay.fit.doorZ : bay.fit.doorX) * 10))
  assert.equal(c.world_solid(dx, bay.fit.floorYCells + 10, dz + 1), 0, 'the door is open')
  assert.deepEqual(cells(), before)
})

test('no stall is put up inside a building too small for a shop', () => {
  const c = city(), fit = fitWalkInFootprint(place(46, { widthM: 4 }), landOf(c))
  if (fit?.compact) assert.deepEqual(lotOf(c, fit), [-1])
})
