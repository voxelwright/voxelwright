// #1441. Compare occupied window cells, ignoring paint, names and the hidden kickboard.
import assert from 'node:assert/strict'
import { dressWindow, hue } from '../page/interior-modules.ts'
import { palette } from '../page/palette.ts'
import { stockWindow } from '../page/shop-display.ts'
import { dressShopWindow } from '../page/shop-props.ts'
import { walkInWorldToLocal } from '../page/walkin-interiors.ts'

function slot(category, width, id = 'unit', lo = 4) {
  return { place: { id, category, name: category, x: 0, z: 0 },
    lo, hi: lo + width, depth: 12, height: 24, doorLo: 4 + width + 2, doorHi: 4 + width + 21, seed: 66 }
}
function dress(s) {
  const boxes = []
  dressShopWindow(boxes, s)
  return boxes
}
function streetFace(s) {
  const cells = new Map()
  for (const [a,b,c,d,z,,kind] of dress(s)) {
    for (let x=a; x<b; x++) for (let y=Math.max(c,7); y<d; y++) {
      const key = (x - s.lo) * 24 + y
      if ((cells.get(key)?.z ?? Infinity) >= z) cells.set(key, { z, paint: kind >> 8 })
    }
  }
  return cells
}
function silhouette(s) {
  return new Set(streetFace(s).keys())
}
const tenants = ['florist', 'coffee', 'grocery', 'bakery', 'laundry', 'closed']
for (const width of [9, 16, 28, 47]) {
  const views = tenants.map(c => silhouette(slot(c, width)))
  for (const [i, view] of views.entries()) for (let j=0;j<i;j++) {
    const different = view.symmetricDifference(views[j]).size
    assert.ok(different >= width * 3, `${tenants[i]} and ${tenants[j]} differ by only ${different} visible cells at width ${width}`)
  }
}

const examples = [...tenants, 'service', 'restaurant', 'ice_cream']
let layouts = 0
for (const category of examples) for (let width = 1; width <= 100; width++) for (const left of [false, true]) {
  const s = slot(category, width, 'shop-' + width, left ? 3 : 26)
  s.doorLo = left ? s.hi + 2 : 5
  s.doorHi = s.doorLo + 19
  const boxes = dress(s)
  if (width >= 4) {
    const front = []
    stockWindow(front, s)
    assert.deepEqual(front, boxes, category + ' runtime display at width ' + width)
  }
  assert.deepEqual(dress({ ...s, seed: s.seed + 1, place: { ...s.place, x: 12 } }), boxes, category + ' moved map pin')
  assert.equal(boxes.length > 0, width >= 4, category + ' width ' + width)
  for (const box of boxes) {
    const [a,b,c,d,e,f,k] = box
    assert.ok(box.every(Number.isSafeInteger) && k > 0 && k <= 65535 &&
      a >= s.lo && b <= s.hi && (b <= s.doorLo || a >= s.doorHi) &&
      c >= 1 && d <= s.height && e >= 1 && f <= s.depth && a < b && c < d && e < f,
    JSON.stringify({ box, s }))
  }
  layouts++
}
const clear = slot('coffee', 22)
for (const change of [{ depth: 6 }, { height: 12 }, { doorLo: clear.hi - 1 }]) {
  assert.deepEqual(dress({ ...clear, ...change }), [])
}
console.log('shop-props:', layouts, 'deterministic layouts,', tenants.length, 'distinct tenants')

// A corner can skip a one-cell leg or stem. Sample the same world-cell centres
// as the angled shell and flood from the floor, using only face neighbours.
function supportedShelf(s, degrees, shift) {
  const radians = degrees * Math.PI / 180
  const fit = { doorX: shift, doorZ: 0.05, doorLocalX: s.doorLo / 10,
    nx: Math.sin(radians), nz: Math.cos(radians) }
  const boxes = dress(s)
  const stock = new Set(), pending = []
  const shelf = new Map()
  const key = (x,y,z) => x + 256*z + 65536*y
  for (let x = -50; x <= 50; x++) for (let z = -50; z <= 50; z++) {
    const [u,v] = walkInWorldToLocal(fit, (x+0.5)/10, (z+0.5)/10)
    const lx = Math.floor(u*10), lz = Math.floor(v*10)
    if (lx < s.lo || lx >= s.hi || lz < 1 || lz >= s.depth) continue
    for (const [a,b,c,d,e,f,kind] of boxes) if (lx >= a && lx < b && lz >= e && lz < f) {
      for (let y=c; y<d; y++) stock.add(key(x,y,z))
      if (c === 1) pending.push(key(x,1,z))
      if (c <= 15 && d > 15 && lz <= (shelf.get(lx)?.z ?? Infinity)) shelf.set(lx, { z: lz, kind })
    }
  }
  assert.ok(stock.size > 0)
  while (pending.length) {
    const p = pending.pop()
    if (!stock.delete(p)) continue
    for (const delta of [-1,1,-256,256,-65536,65536]) if (stock.has(p + delta)) pending.push(p + delta)
  }
  assert.equal(stock.size, 0, `${s.place.category} at ${degrees}°, shift ${shift}, width ${s.hi-s.lo} has ${stock.size} floating cells`)
  return shelf
}
const angles = [0, 9, 35, 45, 59, 73, 128, 221, 273], shifts = [0, 0.043]
let corners = 0
for (const category of examples) for (const width of [4,6,7,11,15,16,23,34]) {
  for (const degrees of angles) for (const shift of shifts) {
    supportedShelf(slot(category, width), degrees, shift)
    corners++
  }
}
console.log('shop-props:', corners, 'supported projections')

// A 31-cell frontage with a full doorway leaves a nine-cell stock span.
// Count the nearest occupied cells at bottle height after rasterisation.
const narrow = { ...slot('grocery', 9, 'small-market', 1), doorLo: 11, doorHi: 30 }
for (const degrees of angles) for (const shift of shifts) {
  const shelf = supportedShelf(narrow, degrees, shift)
  const glass = [...shelf.values()].filter(({ kind }) => (kind & 15) === 11)
  assert.ok(glass.length >= 2, `expected at least two glass columns at y=15 on a ${degrees}° wall, got ${glass.length}`)
}
console.log('shop-props: narrow grocery retains visible glass in', angles.length * shifts.length, 'projections')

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

// Tenant IDs must affect the shape itself. Keep the tested label and neck
// layout of the old deli as well as its pigments in a compact window.
for (const category of tenants.filter(c => c !== 'closed')) {
  const shapes = new Set()
  for (let i = 0; i < 16; i++) shapes.add(JSON.stringify(dress(slot(category, 16, String(i))).map(b => b.slice(0, 6))))
  assert.ok(shapes.size > 1, category + ' has only one layout')
}
const service = slot('service', 16)
service.place.name = 'Spin Cycle Coin Wash'
assert.deepEqual(dress(service), dress(slot('laundry', 16)))
for (const name of ['Launderland', 'Laundropalooza', 'Wash Mart Coin-Op', 'Fluff and Fold']) {
  service.place.name = name
  assert.deepEqual(dress(service), dress(slot('laundry', 16)))
}
service.place.name = 'Tailor'
assert.ok(dress(service).length)
for (const category of ['salon', 'fitness', 'bank', 'books', 'boutique', 'hardware', 'pharmacy', 'cinema', 'urgent_care']) {
  assert.deepEqual(dress(slot(category, 16)), dress(service))
}
for (const category of ['bodega', 'convenience_store']) assert.deepEqual(dress(slot(category, 16)), dress(slot('grocery', 16)))
for (const category of examples) assert.deepEqual(dress(slot(category, 5)), dress(slot('service', 5)))
const stock = []
const deli = slot('grocery', 16)
dressWindow(stock, 'proc:' + deli.place.id, deli.lo, deli.hi)
assert.deepEqual(dress(deli).slice(0, stock.length), stock)
console.log('shop-props: sign clearance, fabric, layout variation, service classification and compact deli passed')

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

// The Columbus street view lost dark stock against the unlit back wall.
// A bright fixture hidden behind a shelf does not help. Read the nearest
// surface after all overpainting, only in the exposed part of the window.
const rgb = palette()
const value = i => 0.2126 * rgb[4*i] + 0.7152 * rgb[4*i+1] + 0.0722 * rgb[4*i+2]
let swatches = 0
for (const category of ['coffee','restaurant','grocery','florist']) for (let width = 7; width <= 36; width++) {
  const cells = streetFace(slot(category, width, 'tenant-' + width))
  const lit = new Set()
  for (const [key, { paint }] of cells) {
    if (value(paint) >= value(hue(3, 2)) && rgb[4*paint] > rgb[4*paint+2]) lit.add(key)
  }
  // A warm patch at least 30 cm across and 20 cm tall above the counter
  // survives downsampling better than a line of single-cell pinpoints.
  assert.ok([...lit].some(k => k % 24 >= 13 && [1,24,25,48,49].every(d => lit.has(k+d))),
    category + ' lacks a street-facing warm highlight at width ' + width)
  swatches++
}
// Neighbours of the same trade need a different profile even from dead
// ahead, where moving a table deeper or changing upholstery is invisible.
for (const category of ['coffee', 'restaurant']) {
  const shapes = Array.from({ length: 12 }, (_, n) => silhouette(slot(category, 16, String(n))))
  const changed = Math.max(...shapes.map(s => s.symmetricDifference(shapes[0]).size))
  assert.ok(changed >= 16, category + ' has less than a row of visible variation: ' + changed)
}
console.log('shop-props:', swatches, 'visible warm accents and distinct profiles for neighbouring cafés and restaurants')
