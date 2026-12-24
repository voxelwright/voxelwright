// Chinatown's tall sign cabinets (#2504, page/cabinet-signs.ts): which shops have one, that each hangs on a wall high
// enough for it with a pavement's headroom under it, that its box is closed and its arms reach the wall, and that its
// letters read from their enamel by day and its tubes are the part that lights by night.
//
//   node test/cabinet-signs.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildPlaces } from '../sf/places.mjs'
import { bladePlace, bladeSpec, plainWall, settleSlots, shopSeed } from '../page/sign-slots.ts'
import { CABINET_FACE, CABINET_GLOW, CABINET_PAINT, CABINET_PARTS, cabinetHeights, cabinetParts, cabinetWidth, inChinatown, linearOf, tradeOf } from '../page/cabinet-signs.ts'
import { neonPick } from '../page/shop-joinery.ts'
import { SHOP_SHADING } from '../page/shop-shading.ts'

const { data } = buildPlaces()
const style = { bg: '#000', ink: '#fff', accent: '#fff', trim: '#000', font: 'clean', glow: false }
const placed = data.shops.map((s) => ({ s, m: plainWall(s), at: bladePlace(s, plainWall(s)) })).filter((p) => p.at)
const tall = placed.filter((p) => p.at.tall)

// ── Where they hang ──
assert.ok(tall.length > 150, `${tall.length} cabinets in the quarter`)
for (const [name, x, z, least] of [['Powell and Clay', 51984.6, 66892.3, 3], ['Clay below Stockton', 52150, 66865, 8], ['Stockton and Clay', 52128.9, 66868.4, 8], ['Grant and Clay', 52269.3, 66845.2, 15], ['Grant and Washington', 52253, 66747.4, 15]]) {
  const near = tall.filter(({ s }) => Math.hypot(s.x - x, s.z - z) < 70)
  assert.ok(near.length >= least, `${near.length} by ${name}`)
  assert.ok(new Set(near.map(({ s }) => shopSeed(s) >>> 9).map((k) => k % CABINET_PAINT.length)).size >= Math.min(4, near.length - 1), `${name} is not all one colour`)
}
assert.ok(tall.every(({ s }) => inChinatown(s.x, s.z)), 'none outside Chinatown')
assert.ok(!inChinatown(52125, 66340) && !inChinatown(52560, 66845), 'Columbus Avenue and the Financial District keep their own')
for (const { s, m, at } of tall) {
  assert.ok(at.y - at.tall / 2 >= m.groundM + 3.8 - 1e-9, `${s.n} hangs clear of a bus`)
  assert.ok(at.y + at.tall / 2 <= m.groundM + m.bldgH - 0.3, `${s.n} ends under its roof`)
}
// Where a tall one does not fit, the shop keeps the blade it had.
const small = { n: 'Low', c: 'coffee', t: '', x: 52269, z: 66845, nx: 1, nz: 0, w: 8, sw: 4, h: 5.2, s: 0, p: 'none', bl: 2 }
assert.equal(bladePlace(small, plainWall(small))?.tall, undefined)
assert.deepEqual(bladePlace(small, plainWall(small)), bladePlace({ ...small, bl: 1 }, plainWall(small)))
assert.ok(bladePlace(small, plainWall(small)), 'and it has one')
// In the world (`solid`): a bay window beside it, or no wall behind an arm, and the box is a shorter one or none.
{
  const { s, m, at } = tall.find((p) => p.at.tall > 3 && p.s.sw >= 1.5 && p.m.bldgH > 12)
  const [rx, rz] = [s.nz, -s.nx]
  const world = (bayFrom, holeFrom, holeTo) => (x, y, z) => {
    const out = (x - s.x) * s.nx + (z - s.z) * s.nz, u = (x - s.x) * rx + (z - s.z) * rz
    if (y > holeFrom && y < holeTo) return false
    return out <= 0 && out > -0.8 || out > 0 && out < 0.9 && y > bayFrom && Math.abs(u - at.along) < 0.8
  }
  const foot = at.y - at.tall / 2
  assert.deepEqual(bladePlace(s, m, world(99, 99, 99)), at, 'a plain wall takes the tallest')
  const under = bladePlace(s, m, world(foot + 2.7, 99, 99))
  assert.ok(under.tall < at.tall && under.y + under.tall / 2 <= foot + 2.7, 'a bay window over it: a shorter one')
  assert.equal(bladePlace(s, m, world(foot + 1, 99, 99)).tall, undefined, 'a bay window beside it: an ordinary blade')
  assert.equal(bladePlace(s, m, world(99, foot - 1, foot + 1)).tall, undefined, 'its lower arm shot away: no cabinet hangs there')
}
// The word goes by the name over the door where the directory's category contradicts it.
for (const [name, filed, trade] of [
  ['G & Y Bakery Cafe', 'corner_store', 'bakery'], ['Lun Ting Cafe', 'restaurant', 'restaurant'], ['Sweetheart Cafe', 'ice_cream', 'ice_cream'], ['Corner Cafe', 'grocery', 'coffee'], ['Geary Salon', 'bar', 'salon'], ['The Café', 'bar', 'coffee'],
  ['Wa Li Bakery & Cafe', 'bakery', 'bakery'], ['Nova Bar & Restaurant', 'bar', 'bar'], ['Cafe & Market', 'corner_store', 'corner_store'],
  ['Osher Salon', 'cinema', 'cinema'], ['The Dog Barber', 'boutique', 'boutique'], ['Wycen Foods', 'grocery', 'grocery'],
]) assert.equal(tradeOf(name, filed), trade, name)
const renamed = data.shops.filter((s) => tradeOf(s.n, s.c) !== s.c).length
assert.ok(renamed > 30 && renamed < 90, `${renamed} shops go by their name`)
// The small line under the name says the same trade as the word and the window.
const line = JSON.parse(readFileSync(new URL('../sf/brands.json', import.meta.url))).categories
for (const s of data.shops) if (tradeOf(s.n, s.c) !== s.c) assert.equal(s.t, line[tradeOf(s.n, s.c)].label, s.n)
assert.equal(data.shops.find((s) => s.n === 'G & Y Bakery Cafe').t, 'BAKERY')
// Settled with no quarter at all, the same shops have a blade: no shop paid for a neighbour's tall sign with its own.
const away = settleSlots(data.shops.map((s) => ({ ...s, x: s.x + 100_000, bl: s.bl ? 1 : 0 })))
const before = away.filter((s) => bladePlace(s, plainWall(s))).length
assert.ok(placed.length >= before, `${placed.length} blades, ${before} with none tall`)

// ── The box ──
const len = (v) => Math.hypot(...v)
let parts = 0
for (const { s, m, at } of tall) {
  const spec = bladeSpec(s, style, m, at), out = new Float64Array(CABINET_PARTS * 20)
  const n = cabinetParts(out, 0, spec, 0, 0, [0, 0, 1, 1], 0)
  assert.ok(n <= CABINET_PARTS, `${n} sides`)
  parts = Math.max(parts, n)
  const sides = Array.from({ length: n }, (_, i) => out.subarray(i * 20, i * 20 + 20))
  const faces = sides.filter((q) => q[3] === CABINET_FACE)
  assert.equal(faces.length, 2)
  // Two painted faces a hand apart, back to back, four times as high as wide: the shape of their slot.
  const gap = len([0, 1, 2].map((k) => faces[0][k] - faces[1][k]))
  assert.ok(gap > 1.5 && gap < 3.5, `the box is ${gap / 10} m deep`)
  assert.ok(Math.abs(faces[0][12] + faces[1][12]) < 1e-9 && Math.abs(faces[0][14] + faces[1][14]) < 1e-9)
  assert.ok(Math.abs(len(faces[0].subarray(8, 11)) / len(faces[0].subarray(4, 7)) - 4) < 0.02)
  let deepest = Infinity, low = Infinity, high = -Infinity, far = -Infinity
  for (const q of sides) {
    assert.ok(q.every(Number.isFinite))
    assert.ok(Math.abs(len(q.subarray(12, 15)) - 1) < 1e-6, 'a side has a unit normal')
    for (const v of [q.subarray(4, 7), q.subarray(8, 11)]) assert.ok(Math.abs(v[0] * q[12] + v[1] * q[13] + v[2] * q[14]) < 1e-6, 'and lies in its plane')
    const out0 = (q[0] - s.x * 10) * s.nx + (q[2] - s.z * 10) * s.nz
    const reach = Math.abs(q[4] * s.nx + q[6] * s.nz) + Math.abs(q[8] * s.nx + q[10] * s.nz)
    deepest = Math.min(deepest, out0 - reach); far = Math.max(far, out0 + reach)
    low = Math.min(low, q[1] - Math.abs(q[5]) - Math.abs(q[9])); high = Math.max(high, q[1] + Math.abs(q[5]) + Math.abs(q[9]))
  }
  assert.ok(deepest <= 0, `${s.n}'s arms reach its wall (${deepest})`)
  assert.ok(far <= (m.outOffsetM + 1.15) * 10, `${s.n} stays over its pavement (${far})`)
  // All of it is inside the span its slot was checked with.
  assert.ok(low >= (at.y - at.tall / 2) * 10 - 1e-3 && high <= (at.y + at.tall / 2) * 10 + 1e-3)
}
assert.equal(parts, CABINET_PARTS, 'the buffer is as big as the biggest')
for (const t of cabinetHeights(0)) assert.ok(cabinetWidth(t) < 0.9, 'a face is narrower than its reach')

// ── Read at noon and at dusk ──
const luma = (hex) => linearOf(hex).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
for (const [i, p] of CABINET_PAINT.entries()) {
  const contrast = (luma(p.ink) + 0.05) / (luma(p.bg) + 0.05)
  assert.ok(contrast >= 5, `paint ${i}: letters ${contrast.toFixed(1)} to 1 on their enamel`)
  assert.ok(luma(p.bg) < CABINET_GLOW[0] && luma(p.trim) < CABINET_GLOW[0], `paint ${i}: enamel does not glow`)
  assert.ok(luma(p.ink) > CABINET_GLOW[1] && luma(p.accent) > CABINET_GLOW[1], `paint ${i}: letters and tube do`)
}
// ── Shops with no name in the directory ──
// Their neon blades were all one picture in two colours, and three gilt pictures went round their fascias. The hash and
// the counts are read from the shader's own text; a building's shopfronts have seeds 11 apart (street_faces.rs).
const hash = new Function('x', `const fract = (v) => v - Math.floor(v); ${SHOP_SHADING.match(/fn shopHash\(x: f32\) -> f32 \{([^}]*)\}/)[1]}`)
const [, salt, gilt] = SHOP_SHADING.match(/switch \(u32\(shopHash\(seed \+ ([\d.]+)\) \* ([\d.]+)\)\)/).map(Number)
assert.ok(gilt >= 7)
for (const [what, kinds, pick] of [['neon blades', 25, neonPick], ['fascia pictures', gilt, (seed) => Math.floor(hash(seed + salt) * gilt)]]) {
  const tally = new Map()
  let same = 0, pairs = 0
  for (let base = 0; base < 1000; base++) {
    const of = (k) => pick(base + 11 * k)
    for (let k = 0; k < 4; k++) { tally.set(of(k), (tally.get(of(k)) ?? 0) + 1); pairs++; if (of(k) === of(k + 1)) same++ }
  }
  assert.equal(tally.size, kinds)
  assert.ok(Math.max(...tally.values()) < (2 * 4000) / kinds, `no one of the ${what} is seen twice as often as its share`)
  assert.ok(same / pairs < 0.25, `${what}: ${same} of ${pairs} neighbours alike`)
}
console.log(`cabinet-signs: ${tall.length} cabinets of ${placed.length} blades, ${parts} sides each, ${CABINET_PAINT.length} paints, ${renamed} shops of ${data.shops.length} go by their name`)
