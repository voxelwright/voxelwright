// #1441. Shop signs, cloth and joinery at real tenant shapes.
import assert from 'node:assert/strict'
import { hue } from '../page/interior-modules.ts'
import { palette } from '../page/palette.ts'

const tenants = ['florist', 'coffee', 'grocery', 'bakery', 'laundry', 'closed']

// A directory board across a residential lintel used to cover its sash.
// Leave the full sign on the same tenant, in the available side band.
const { shopJoinery, roomOf, RUN_FLOATS } = await import('../page/shop-joinery.ts')
function trim(category, form, canopy = 1, enabled = true, title = 'Corner') {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const run = new Float32Array(memory.buffer, 0, RUN_FLOATS)
  run.set([form ? -7 : 0, 100, 0, form ? 15 : 50, 0, 1, 30, canopy, 0, form, form === 17 ? 29 : 35, 0])
  const land = { memory, bay_street_faces_local: () => 0, bay_street_face_count: () => 1, world_kind: () => 9 }
  const signs = [{ id: 'tenant', kind: 'fascia', title, category, at: [0,134,4],
    normal: [0,0,1], hu: [22,0,0], hv: [0,3.9,0], style: {} }]
  const { data } = shopJoinery(land, 0, 0, signs, [], undefined, enabled)
  const fabric = []
  for (let i = 0; i < data.length; i += 20) if ([-6,-7,-8,-22].includes(data[i+3])) fabric.push(data[i+17])
  const rooms = []
  for (let i = 0; i < data.length; i += 20) if (data[i + 3] === -1) rooms.push(data[i + 19])
  return { sign: signs[0], fabric, rooms }
}
// Every window near Clay and Powell had the same shelf of bottles (#2504): the room behind a shop's glass goes by its trade.
{
  const room = Object.fromEntries(['salon', 'grocery', 'bakery', 'boutique', 'books', 'bar'].map(c => [c, trim(c, 0).rooms]))
  assert.ok(Object.values(room).every(r => r.length === 1), 'one pane each')
  assert.equal(trim('corner_store', 0, 1, true, 'Yee Bakery').rooms[0], room.bakery[0], 'a bakery filed as a corner store has a bakery\'s window')
  assert.equal(new Set(Object.values(room).map(r => r[0])).size, 6, `each trade has a room of its own: ${JSON.stringify(room)}`)
  const unnamed = Array.from({ length: 300 }, (_, i) => roomOf(undefined, i * 11))
  assert.ok(new Set(unnamed).size === 5 && !unnamed.includes(1), 'a shop with no name has any room but a salon')
  console.log('shop-props: 6 trades, 6 rooms behind the glass')
}
for (const form of [10, 11, 17]) {
  const { sign } = trim('florist', form)
  assert.ok(sign.at[0] - sign.hu[0] > 4 && sign.at[0] + sign.hu[0] <= 22 && sign.hu[0] >= 8, 'board crosses sash or lintel')
  assert.equal(sign.title, 'Corner')
}
assert.deepEqual(trim('coffee', 0, 0).fabric, [])
const cloth = tenants.map(category => trim(category, 0).fabric)
assert.ok(cloth.every(parts => parts.length === 5 && new Set(parts).size === 1))
assert.ok(new Set(cloth.map(parts => parts[0])).size >= 3, 'same fabric on every tenant')
assert.deepEqual(trim('coffee', 0, 1, false).fabric, [0,0,0,0,0])

console.log('shop-props: sign clearance and fabric passed')

// A protected entrance can consume both halves of a board. Do not leave
// the original behind, or squeeze a long name onto an unreadable plaque.
function layOut(rows, signs) {
  const memory = new WebAssembly.Memory({ initial: 1 })
  new Float32Array(memory.buffer).set(rows.flat())
  const land = { memory, bay_street_faces_local: () => 0, bay_street_face_count: () => rows.length, world_kind: () => 9 }
  return shopJoinery(land, 0, 0, signs, [], undefined, true)
}
const sash = (x, width) => [x, 127, 0, width, 0, 1, 27, 0, 0, 10, 19, 0]
const board = trim('coffee', 10, 1, false).sign
const blade = { ...board, kind: 'blade', id: 'side', at: [10, 156, 10], normal: [1,0,0] }
for (const rows of [[sash(0,20)], [sash(-11,12),sash(11,12)], [sash(0,48)]]) {
  const signs = [board, blade]
  layOut(rows, signs)
  assert.deepEqual(signs, [blade], 'no room for a board beside the sash')
}
const longName = [{ ...board, title: 'The Nursery and Garden Centre' }]
layOut([sash(-7,15)], longName)
assert.deepEqual(longName, [])

// Overlapping trim on the right must leave the same usable gap on the
// left whichever sash the tile returns first.
const market = { ...board, title: 'Market', hu: [31, 0, 0] }
const pair = [sash(0, 14.7), sash(22, 14.7)]
for (const rows of [pair, pair.toReversed()]) {
  const signs = [market]
  layOut(rows, signs)
  assert.equal(signs.length, 1, 'discarded the free side of a two-sash fascia')
  const { at, hu } = signs[0]
  assert.ok(Math.abs(at[0] - hu[0] + 31) < 0.001 && Math.abs(at[0] + hu[0] + 11.35) < 0.001)
}
// A blade in the wider gap still leaves the other side available.
const besideBlade = [market, { ...blade, at: [-21, 134, 8], hu: [0, 0, 4] }]
layOut([sash(1, 14.7)], besideBlade)
assert.equal(besideBlade[0].kind, 'fascia')
assert.ok(besideBlade[0].at[0] > 12)

// The frontage projection supplies a bounded point in the only free gap.
const { fasciaSpec, plainWall, bladePlace } = await import('../page/sign-slots.ts')
const site = { n: 'Florist', c: 'florist', x: 5.05, z: 0, nx: 0, nz: 1, w: 3.1, sw: 3, bl: 1 }
assert.equal(bladePlace(site, plainWall(site)), null)
const signs = [fasciaSpec(site, {}, { ...plainWall(site), centerY: 13.4 })]
const panels = layOut([[19,100,0,17,0,1,31,9,0,17,29,0], [50.5,100,0,31,0,1,30,1,0,0,35,0]], signs)
assert.equal(panels.fascias.size, 1)
assert.equal(signs.length, 1)
assert.equal(signs[0].at[0], 50.5)
assert.ok(signs[0].at[0] - signs[0].hu[0] >= 35 && signs[0].at[0] + signs[0].hu[0] <= 66)

// A projecting blade can cross a window in perspective. Its two brackets
// must share a solid pier even when only the far end of the shop has one.
const awning = [0,100,0,50,0,1,4,1,0,0,35,0]
function bladeAt(...windows) {
  const { data } = layOut([awning, ...windows], [])
  for (let i = 0; i < data.length; i += 20) if (data[i + 3] === -9) return data[i]
}
assert.ok(bladeAt(sash(16, 17)) < -10)
assert.equal(bladeAt(sash(0, 50)), undefined)
console.log('shop-props: projected fascia, blocked boards and blade piers passed')
