// What shopfronts set out (#2504), on a made street that climbs like Clay St: level, on the pavement, clear of the door,
// of people's way and of one another, and by one rule whatever the shop is called.
//
//   node games/voxels-world/test/street-goods.mjs
import assert from 'node:assert/strict'
import { neighborhoodPropKit } from '../../../engine/page/neighborhood-props.ts'
import { roomOf, RUN, RUN_FLOATS } from '../../../engine/page/shop-joinery.ts'
import { footprintsMeet } from '../../../engine/page/storefront-layout.ts'
import { doorway, goodsKit, keyOf, lettered, setOut, shopFronts, STRAIGHT } from '../src/street-goods.ts'

const board = neighborhoodPropKit().aframe
let passed = 0
const pass = (what) => { passed++; console.log(`  ok   ${what}`) }

/** A street along x: the wall at z = 0 and its shops looking to +z, `wide` cells of pavement, then the road. As on Clay
 *  St, the pavement that is seen lies two cells over the top solid cell `ground_at` gives, and falls smoothly. */
function street({ wide, slope = 0, tree = null, corner = Infinity }) {
  const ground_at = (x) => 2000 + Math.floor(x * slope)
  const world_kind = (x, y, z) => {
    if (y <= ground_at(x)) return z >= wide || (z >= 0 && x > corner) ? 6 : 7
    if (z < 0) return y < ground_at(x) + 60 ? 9 : 0
    return tree && Math.hypot(x - tree[0], z - tree[1]) < 2.5 && y < ground_at(x) + 40 ? 10 : 0
  }
  const surface4_at = (x, z) => Math.round((2000 + x * slope + (z < wide ? 2 : 1)) * 4)
  return { ground_at, surface4_at, world_kind, top_at: (x, z) => world_kind(x, ground_at(x) - 1, z) }
}
const fronts = (n, width, land) => Array.from({ length: n }, (_, i) => {
  const x = 1000 + i * width
  return { key: `${x},0`, x, z: 0, ground: land.ground_at(x), width, nx: 0, nz: 1, seed: 4000 + i * 11 }
})
const areaOf = (g) => ({ x: g.pos[0], z: g.pos[2], cos: Math.cos(g.yaw), sin: Math.sin(g.yaw), halfWidth: g.solid.halfWidth, halfDepth: g.solid.halfDepth })
const cornersOf = (g) => [-1, 1].flatMap(s => [-1, 1].map(t => {
  const a = areaOf(g)
  return [a.x + a.cos * a.halfWidth * s + a.sin * a.halfDepth * t, a.z - a.sin * a.halfWidth * s + a.cos * a.halfDepth * t]
}))

for (const thing of [...goodsKit().crates, ...goodsKit().boxes]) {
  const [w, h, d] = thing.born.size.map(v => v * thing.cell)
  assert.ok(w <= 7 && d <= 6 && h >= 3 && h <= 12, `a thing one person carries (${w} x ${h} x ${d})`)
  assert.ok(thing.born.faces.length > 0 && thing.born.faces.length / 2 < 1500, `${thing.born.faces.length / 2} faces`)
}
pass('crates and boxes are of a size that is carried')

for (const wide of [21, 35, 46]) for (const slope of [0, 0.16, -0.2]) for (const width of [28, 38, 52]) {
  const land = street({ wide, slope }), all = fronts(80, width, land), ways = all.map(doorway).filter(Boolean)
  const out = [], kinds = { crates: 0, boxes: 0, board: 0 }
  for (const f of all) {
    const goods = setOut(f, roomOf(undefined, f.seed), { land, board, taken: a => ways.some(w => footprintsMeet(w, a)) || out.some(g => footprintsMeet(areaOf(g), a)) })
    out.push(...goods)
    for (const g of new Map(goods.map(g => [g.group, g])).values()) kinds[g.kind]++
  }
  const where = `${wide / 10} m of pavement, ${slope * 100}% slope, ${width / 10} m fronts`
  for (const g of out) {
    const area = areaOf(g), corners = cornersOf(g), seen = corners.map(([x, z]) => land.surface4_at(Math.floor(x), Math.floor(z)) / 4)
    assert.ok(corners.every(([, z]) => z > 0.4 && z < wide - 1), `${where}: ${g.kind} stands on the pavement`)
    assert.ok(g.pos[1] <= Math.min(...seen) && g.pos[1] >= Math.max(...seen) - 1, `${where}: ${g.kind} has no corner in the air and none over 10 cm in the pavement`)
    assert.ok(ways.every(w => !footprintsMeet(w, area)), `${where}: ${g.kind} leaves the doors free`)
    assert.ok(out.every(q => q === g || !footprintsMeet(areaOf(q), area)), `${where}: ${g.kind} is in nothing else`)
  }
  // Somebody walks the whole street, 1.2 m of it to themselves, past whatever stands at each place.
  for (let x = 1000; x < all.at(-1).x; x += 5) {
    const spans = out.filter(g => Math.abs(g.pos[0] - x) < g.solid.halfWidth + 1.5).map(g => { const z = cornersOf(g).map(c => c[1]); return [Math.min(...z), Math.max(...z)] }).sort((a, b) => a[0] - b[0])
    let free = 0, at = 0
    for (const [a, b] of [...spans, [wide, wide]]) { free = Math.max(free, a - at); at = Math.max(at, b) }
    assert.ok(free >= 11.5, `${where}: ${(free / 10).toFixed(1)} m left to walk at ${x}`)
  }
  // A delivery is left at the kerb wherever people still get past behind it.
  const boxes = out.filter(g => g.kind === 'boxes'), atKerb = boxes.filter(g => wide - g.pos[2] < 6.5)
  assert.ok(wide < 23 || atKerb.length > boxes.length * 0.6, `${where}: ${atKerb.length} of ${boxes.length} deliveries are at the kerb`)
  // (Steeper than Clay St, 16%, a board does not stand level.)
  assert.ok(kinds.crates >= 6 && kinds.boxes >= 6 && (kinds.board >= 6 || slope === -0.2), `${where}: every kind is set out (${JSON.stringify(kinds)})`)
  if (width === 38 && slope >= 0) console.log(`       ${where}: of 80 fronts ${kinds.crates} crates, ${kinds.boxes} boxes, ${kinds.board} boards; ${out.length} pieces`)
}
pass('on the pavement, level, clear of doors and of one another, with 1.2 m to walk')

{
  // A gift shop had a coffee cup on its board: the cup is for cafés and bakeries, the others' board says OPEN.
  const looks = (asset) => {
    const seen = new Map(), { faces } = asset.born
    for (let i = 0; i < faces.length; i += 2) for (let n = 0; n < (faces[i + 1] & 255); n++) {
      const key = faces[i] + n * ((faces[i + 1] >> 8 & 3) === 0 ? 1 << 20 : 1)
      seen.set(`${key} ${faces[i + 1] >> 8 & 7}`, faces[i + 1] >>> 16)
    }
    return seen
  }
  const cup = looks(board), open = looks(lettered(board))
  assert.deepEqual([...open.keys()].sort(), [...cup.keys()].sort(), 'the same board, side for side')
  const repainted = [...open].filter(([key, ink]) => cup.get(key) !== ink).map(([key]) => (Number(key.split(' ')[0]) >> 10 & 1023) >> 1)
  assert.ok(repainted.length > 200 && Math.min(...repainted) >= 26 && Math.max(...repainted) <= 35, 'only where the cup is')
  // Read from either side: the front as it is seen, and the back.
  const [w, , d] = board.born.size
  for (const front of [true, false]) {
    const rows = Array.from({ length: 9 }, (_, i) => 35 - i).map(up => Array.from({ length: 38 }, (_, i) => {
      const x = front ? i + 5 : w - 1 - (i + 5)
      for (let z = 0; z < d; z++) if ((z * 2 > d) === front && open.get(`${x + ((up * 2) << 10) + z * (1 << 20)} ${2 | (front ? 4 : 0)}`) === (9 | 2 << 8)) return '#'
      return '.'
    }).join(''))
    const blank = (i) => rows.every(row => row[i] === '.'), gaps = []
    for (let i = 0; i < 38; i++) if (blank(i)) { if (i && blank(i - 1)) gaps[gaps.length - 1]++; else gaps.push(1) }
    assert.deepEqual(gaps, [4, 4, 4], 'four letters, twice as far apart as the holes in them are wide')
    assert.deepEqual([rows[0], rows[4], rows[8]], ['######....######....######....##....##', '##..##....######....#####.....##.##.##', '######....##........######....##....##'], front ? 'from the front' : 'from behind')
  }
  const land = street({ wide: 46 })
  for (const [room, own] of [[3, board], [0, lettered(board)], [1, lettered(board)], [4, lettered(board)]]) {
    const boards = fronts(80, 38, land).flatMap(f => setOut(f, room, { land, board, taken: () => false })).filter(g => g.kind === 'board')
    assert.ok(boards.length > 4 && boards.every(g => g.asset === own), `room ${room} has its own board`)
  }
  pass('a cup on the board of a café or a bakery, and OPEN on the others')
}
{
  const land = street({ wide: 46 }), [f] = fronts(1, 52, land), free = { land, board, taken: () => false }
  assert.deepEqual(setOut(f, 2, free), setOut(f, 2, free), 'the same every time')
  assert.ok(setOut(f, 2, free).some(g => g.kind === 'crates'))
  assert.equal(setOut(f, 2, { ...free, land: street({ wide: 16 }) }).length, 0, 'nothing where nobody could pass')
  assert.equal(setOut(f, 2, { ...free, land: street({ wide: 46, slope: 0.7 }) }).length, 0, 'nor on a slope too steep to stand on')
  assert.equal(setOut(f, 2, { ...free, keepClear: () => true }).length, 0, 'nor before a garage')
  assert.equal(setOut(f, 2, { ...free, taken: () => true }).length, 0)
  const tree = [f.x, 5], beside = setOut(f, 2, { ...free, land: street({ wide: 46, tree }) })
  assert.ok(beside.length && beside.every(g => Math.hypot(g.pos[0] - tree[0], g.pos[2] - tree[1]) > 4), 'and beside a tree, not in it')
  // By a corner the kerb turns away. There are the crossing's ramp and the red paint, so a delivery goes to the wall.
  let kerb = 0, wall = 0
  for (let corner = 2000; corner < 4000; corner += 104) {
    const land = street({ wide: 46, corner }), near = fronts(80, 52, land).filter(q => Math.abs(q.x - corner) < 300)
    for (const g of near.flatMap(q => setOut(q, roomOf(undefined, q.seed), { ...free, land }))) if (g.kind === 'boxes') {
      const by = corner - g.pos[0]
      if (g.pos[2] > 35) { kerb++; assert.ok(by > STRAIGHT - 15, `a delivery ${(by / 10).toFixed(1)} m from the corner`) } else if (by < STRAIGHT - 15) wall++
    }
  }
  assert.ok(kerb > 20 && wall > 5, `${kerb} at the kerb, and ${wall} at the wall by the corner`)
  pass('steady, and nowhere it cannot stand')
}
{
  // The core lists a front in floats from wherever the player is: one on the line between two cells rounds to either.
  const from = (originX) => { const runs = new Float32Array(RUN_FLOATS); runs[RUN.x] = 520000.5 - originX + (originX === 520100 ? -1e-4 : 0); runs[RUN.width] = 40; runs[RUN.nz] = 1; return shopFronts(runs, originX, 668000)[0] }
  const a = from(520000), b = from(520100)
  assert.notEqual(a.key, b.key)
  assert.equal(keyOf(b, new Set([a.key])), a.key, 'so what it set out is not set out twice')
  assert.equal(keyOf(b, new Set(['520040,668000'])), b.key, 'but the shop next door is another')
  pass('one front keeps one name wherever it is listed from')
}

console.log(`PASS street goods: ${passed} of 5`)
assert.equal(passed, 5)
