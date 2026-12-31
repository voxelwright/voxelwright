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
import { MAT, materialOfKind } from '../../../engine/page/ray-hit.ts'
import { read } from '../../../engine/page/told.ts'
import { HANGS } from '../../../engine/page/traverse.ts'
import { buildWalkInShellEdit, fitWalkInFootprint, walkInLocalToWorld } from '../../../engine/page/walkin-interiors.ts'
import { houseLotsNear } from '../../../engine/page/whole-houses.ts'
import { writeWorldEdit } from '../../../engine/page/wasm.ts'
import { encodeHouses, give } from '../../../engine/sf/houses.ts'
import { placeRulesBin } from '../../../engine/sf/place-rules.ts'
import { windowEntry } from '../../../kits/characters/window-entry.ts'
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
/** The rules alone: nothing has asked for a building's cells yet. */
function untold(rules = RULES) {
  const c = new WebAssembly.Instance(module).exports
  c.bay_begin()
  give(c, rules, c.world_rules_load, 'rules')
  return c
}
function city(rules) {
  const c = untold(rules)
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

/** That these cells are as they were. (Counted: the difference of two such lists, written out, takes all the memory there is.) */
const same = (now, was, what = 'cells changed') => assert.equal(now.reduce((n, k, i) => n + (k !== was[i]), 0) + Math.abs(now.length - was.length), 0, what)

// Hang from the projecting stone sill on the third storey of the west building, facing +Z.
const cafeEntry = (c, x) => windowEntry(c, [x, 181 - HANGS.under, 199 - HANGS.out], [0, 1])

test('the wooden sash still blocks entry after the lower café pane breaks', () => {
  const c = city()
  const pane = () => block(c, 144, 149, 201, 202, 182, 190)
  assert.equal(materialOfKind(c.world_kind(147, 180, 199)), MAT.CONCRETE)
  assert.ok(pane().every(k => materialOfKind(k) === MAT.GLASS))
  assert.equal(c.world_stops(146, 186, 201), 1)
  assert.equal(cafeEntry(c, 147).state, 'low')

  c.bodies_blast(146, 186, 201, 2, -1, 0)
  assert.ok(pane().every(k => k === 0))
  // The floor six cells below the sill has room for the whole descent.
  for (let x = 145; x < 149; x++) for (let z = 202; z < 206; z++) {
    assert.equal(materialOfKind(c.world_kind(x, 174, z)), MAT.WOOD)
    assert.equal(c.world_stops(x, 174, z), 1)
    for (let y = 175; y < 195; y++) assert.equal(c.world_stops(x, y, z), 0)
  }
  for (const y of [181, 190]) {
    assert.ok(block(c, 145, 149, 201, 202, y, y + 1).every(k => materialOfKind(k) === MAT.WOOD))
  }
  assert.equal(cafeEntry(c, 147).state, 'low', 'the middle rail still spans the opening')
  assert.equal(materialOfKind(c.world_kind(150, 181, 200)), MAT.CONCRETE)
  assert.equal(cafeEntry(c, 149).state, 'narrow', 'one shoulder meets the stone divider')
})

test('one hit through both café panes and the middle sash leaves room over the bottom rail', () => {
  const c = city()
  assert.deepEqual([188, 190, 195].map(y => materialOfKind(c.world_kind(147, y, 201))), [MAT.GLASS, MAT.WOOD, MAT.GLASS])
  assert.equal(cafeEntry(c, 147).state, 'low')
  c.bodies_blast(147, 188, 201, 3, -1, 0)
  for (let frame = 1; frame <= 90; frame++) {
    c.bodies_advance(1 / 60)
    if (frame !== 1 && frame !== 90) continue
    for (let x = 145; x < 149; x++) {
      assert.equal(materialOfKind(c.world_kind(x, 181, 201)), MAT.WOOD)
      assert.equal(c.world_stops(x, 180, 201), 1)
      for (let z = 202; z < 206; z++) assert.equal(c.world_stops(x, 174, z), 1)
    }
    assert.ok(block(c, 145, 149, 199, 202, 182, 196).every(k => k === 0))
    assert.deepEqual(cafeEntry(c, 147), {
      state: 'open', sill: [147, 181, 199], crossingY: 182, depth: 3, landing: [147, 175, 204],
    }, `frame ${frame}`)
    assert.equal(cafeEntry(c, 149).state, 'narrow')
  }
})

test('a shop under a low ceiling is as low, though part of its floor is open further up, and the storey over it stays', () => {
  const c = city(), land = landOf(c), y = GROUND + 31
  // The floor of the storey above steps down to 3 m over the west half of the room.
  writeWorldEdit(c, { words: Int32Array.of(5, 1, 104, 188, y, y + 3, 204, 396, 9), box: [104, y, 204, 188, y + 3, 396] })
  const fit = fitWalkInFootprint(place(18), land), over = block(c, 104, 188, 204, 396, y, y + 3)
  assert.ok(fit && !fit.compact && fit.heightM > 2.5, 'there is a shop all the same')
  open(c, fit)
  assert.ok(fit.floorYCells + Math.round(fit.heightM * 10) <= y, `${fit.heightM} m high under ${y - fit.floorYCells} cells`)
  same(block(c, 104, 188, 204, 396, y, y + 3), over)
})

test('a room that everything round it was arranged for stays at its pin, through a half floor', () => {
  const y = GROUND + 20, half = { words: Int32Array.of(5, 1, 104, 256, y, y + 3, 260, 396, 9), box: [104, y, 260, 256, y + 3, 396] }
  const at = (pinned) => { const c = city(); writeWorldEdit(c, half); return fitWalkInFootprint(place(18, { pinned }), landOf(c)) }
  assert.equal(at(true)?.doorX, 18)
  assert.ok(at(true).depthM > 8 && at(true).heightM > 3.4)
  // Though it is over most of the room.
  const most = city()
  writeWorldEdit(most, { words: Int32Array.of(5, 1, 104, 256, y, y + 3, 230, 396, 9), box: [104, y, 230, 256, y + 3, 396] })
  const kept = fitWalkInFootprint(place(18, { pinned: true }), landOf(most))
  assert.deepEqual([kept?.doorX, kept?.widthM, kept?.depthM], [18, at(true).widthM, at(true).depthM])
  // Any other shop ends before that floor, to the cell.
  const c = city()
  writeWorldEdit(c, half)
  const fit = fitWalkInFootprint(place(18), landOf(c)), before = block(c, 104, 256, 260, 396, y, y + 3)
  assert.ok(fit && !fit.compact && fit.doorX === 18 && fit.depthM > 5 && fit.depthM <= 6, `${fit?.depthM} m deep`)
  open(c, fit)
  same(block(c, 104, 256, 260, 396, y, y + 3), before)
})

test('a half floor is found at any height and any angle, and no more of it goes than a stair would take', () => {
  // The floor is 0.2 to 2.2 m over the shop's and starts 6 m behind the front, over the whole back of the house. A house's
  // own floors are boards on a plaster ceiling (`floors` in engine/core/src/houses/common.rs).
  for (const y of [GROUND + 3, GROUND + 6, GROUND + 16, GROUND + 18, GROUND + 20, GROUND + 22]) for (const boards of [9, 10]) for (const turn of [0, 0.4, 0.75, -0.75]) {
    const c = city()
    writeWorldEdit(c, { words: Int32Array.of(5, 2, 104, 256, y, y + 1, 260, 396, 9, 104, 256, y + 1, y + 3, 260, 396, boards), box: [104, y, 260, 256, y + 3, 396] })
    const fit = fitWalkInFootprint(place(18, { nx: Math.sin(turn), nz: -Math.cos(turn) }), landOf(c)), slab = () => block(c, 104, 256, 260, 396, y, y + 3).filter(Boolean).length, before = slab()
    assert.ok(fit && !fit.compact, `a room, slab at ${y - GROUND}, turned ${turn}`)
    open(c, fit)
    const gone = (before - slab()) / 300
    assert.ok(gone <= (turn ? 2.5 : 0), `${gone} m² of the floor, slab at ${y - GROUND}, turned ${turn}, room ${fit.widthM} by ${fit.depthM} m`)
  }
})

test('a shop finds no room under a half floor in front, and takes none next door instead', () => {
  // (A slanted front looks across the party wall a few metres in: its pin is still on the west house.)
  for (const [x, turn] of [[19, 0], [25, -0.2]]) {
    const c = city(), pin = place(x, { nx: Math.sin(turn), nz: -Math.cos(turn) })
    assert.deepEqual(lotOf(c, fitWalkInFootprint(pin, landOf(c))).filter((lot) => lot >= 0), [houseAt(c, 180, 300)])
    writeWorldEdit(c, { words: Int32Array.of(5, 1, 104, 256, GROUND + 18, GROUND + 21, 230, 396, 9), box: [104, GROUND + 18, 230, 256, GROUND + 21, 396] })
    const beside = fitWalkInFootprint(pin, landOf(c)), next = block(c, 260, 420, 200, 400)
    if (beside) open(c, beside)
    same(block(c, 260, 420, 200, 400), next, `the building next door, at ${x} m`)
  }
  // A pin at the party wall itself is on both, though a slanted front has only one of them right beside the pin.
  const w = city(), corner = place(25.3, { nx: Math.sin(-0.5), nz: -Math.cos(-0.5) })
  writeWorldEdit(w, { words: Int32Array.of(5, 1, 104, 256, GROUND + 18, GROUND + 21, 200, 396, 9), box: [104, GROUND + 18, 200, 256, GROUND + 21, 396] })
  assert.deepEqual(lotOf(w, fitWalkInFootprint(corner, landOf(w))).filter((lot) => lot >= 0), [houseAt(w, 300, 300)])
  // Neither does it stand back from the front, where clearing the way in would take the floor over it.
  const d = city(), porch = () => block(d, 104, 256, 204, 216, GROUND + 18, GROUND + 21).filter(Boolean).length
  writeWorldEdit(d, { words: Int32Array.of(5, 1, 104, 256, GROUND + 18, GROUND + 21, 204, 216, 9), box: [104, GROUND + 18, 204, 256, GROUND + 21, 216] })
  const before = porch(), back = fitWalkInFootprint(place(18), landOf(d))
  if (back) open(d, back)
  assert.equal(porch(), before)
})

test('desks, shelves and the raised ground of a slope take no room away', () => {
  const c = city(), empty = fitWalkInFootprint(place(18), landOf(c))
  // Tops 0.2 m thick at two heights over the whole floor, and ground 0.6 m over the street from 3 m in.
  writeWorldEdit(c, { words: Int32Array.of(5, 3, 104, 256, GROUND + 9, GROUND + 11, 204, 230, 9, 104, 256, GROUND + 19, GROUND + 21, 204, 396, 9, 104, 256, GROUND + 1, GROUND + 7, 230, 396, 7), box: [104, GROUND + 1, 204, 256, GROUND + 21, 396] })
  const fit = fitWalkInFootprint(place(18), landOf(c))
  assert.deepEqual([fit?.widthM, fit?.depthM, fit?.compact], [empty.widthM, empty.depthM, undefined])
})

test('a shopfront at an angle to the party wall cuts nothing next door', () => {
  for (const x of [22, 23, 24, 25]) for (const turn of [0.5, 0.6, 0.75]) {
    const c = city(), fit = fitWalkInFootprint(place(x, { nx: Math.sin(turn), nz: -Math.cos(turn) }), landOf(c)), before = block(c, 260, 330, 200, 300)
    assert.ok(fit && !fit.compact, `a room at ${x} m, turned ${turn}`)
    open(c, fit)
    same(block(c, 260, 330, 200, 300), before, `at ${x} m, turned ${turn}`)
  }
})

test('a front across a narrow alley keeps its wall', () => {
  // The clearing before a front reaches 1.2 m out, and a garage's 1.4 m.
  const FAR = house([182, 411, 410, 620], 'at an angle', { corner: [182, 411], toward: [282, 511], depth: 128 }), across = city(Buffer.concat([placeRulesBin(), encodeHouses([house(WEST, 'west'), FAR])]))
  const back = fitWalkInFootprint(place(18, { z: 39.86, nz: 1 }), landOf(across)), corner = block(across, 90, 420, 400, 600), at = houseLotsNear(across, 182, 411, 40)
  assert.ok(at(182, 414) >= 0 && at(182, 414) !== at(180, 300), 'its corner is just over the way')
  if (back) open(across, back)
  same(block(across, 90, 420, 400, 600).filter((_, i) => corner[i] !== 0), corner.filter(Boolean), 'the corner of a house at an angle')
  // A garage's writer rounds its door to whole cells, so at the far edge of its clearing a wall is still in reach.
  for (const z0 of [412, 413, 414, 415]) {
    const c = city(Buffer.concat([placeRulesBin(), encodeHouses([house(WEST, 'west', { trade: 'garages', seed: 11 }), house([196, z0, 385, 620], 'over the way')])]))
    const bay = fitBay({ id: 'g', name: 'g', street: '', x: 18, z: 39.86, nx: 0, nz: 1, widthM: 14 }, landOf(c)), before = block(c, 196, 385, z0, z0 + 6)
    assert.ok(before.some(Boolean))
    if (bay) writeWorldEdit(c, { ...bayEdit(bay), walkInShell: true })
    same(block(c, 196, 385, z0, z0 + 6), before, `a garage, wall at ${z0}`)
  }
  for (const gap of [11, 13]) {
    const c = city(Buffer.concat([placeRulesBin(), encodeHouses([house(WEST, 'west'), house([100, 20, 260, 200 - gap], 'over the way')])]))
    const fit = fitWalkInFootprint(place(18), landOf(c)), before = block(c, 100, 260, 160, 200 - gap)
    assert.ok(before.some(Boolean))
    if (fit) open(c, fit)
    same(block(c, 100, 260, 160, 200 - gap), before, `${gap / 10} m`)
  }
})

test('what hung where a room now opens is taken down, though nothing had asked for the cells of its building', () => {
  // The solver's core: the page tells it of a tall door, and it has never made this house.
  const door = [110, 160, GROUND + 1, GROUND + 38, 190, 230], tell = (c, box) => writeWorldEdit(c, { words: Int32Array.of(5, 1, ...box, 0), box: [box[0], box[2], box[4], box[1], box[3], box[5]] })
  const fell = (c) => { const n = c.bodies_advance(1 / 60); return read(new Uint32Array(c.memory.buffer, c.bodies_words(), n)).felled.filter((f) => fallenFittings.owns(f)).map((f) => f.id) }
  const c = untold()
  tell(c, door)
  assert.ok(c.bodies_count() > 0, 'it has something to look at')
  assert.deepEqual(fell(c), [0], 'the board over that shop alone, and it does not fall on the pavement')
  // A saved world's edits come all at once, and their places are looked at a few a step. None is left out.
  const saved = untold(), all = []
  for (let i = 0; i < 5000; i++) tell(saved, [-9000 + 64 * (i % 50), -8990 + 64 * (i % 50), 300, 310, 9000 + 64 * Math.floor(i / 50 % 4), 9010 + 64 * Math.floor(i / 50 % 4)])
  tell(saved, door)
  for (let i = 0; i < 80 && saved.bodies_count() > 0; i++) all.push(...fell(saved))
  assert.deepEqual(all, [0])
  assert.equal(saved.bodies_count(), 0, 'and then there is nothing left to look at')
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
  same(cells(), before)
})

test('no stall is put up inside a building too small for a shop', () => {
  const c = city(), fit = fitWalkInFootprint(place(46, { widthM: 4 }), landOf(c))
  if (fit?.compact) assert.deepEqual(lotOf(c, fit), [-1])
})
