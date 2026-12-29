// The rooms the page cuts out of a building made whole from rules (#2844): a walk-in shop, a garage. Such a building is
// hollow, and `feet_at` answers the ground of its lot, so a fit that went by roof height alone found no building in the
// whole generated city: no garage opened, the showroom was gone, and shops became stalls in somebody's hall or yard.
// Two buildings share a party wall on flat ground. The shipping fits run on the real core.
//
//   node --test games/voxels-world/test/house-rooms.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fitWalkInFootprint, walkInLocalToWorld } from '../../../engine/page/walkin-interiors.ts'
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
