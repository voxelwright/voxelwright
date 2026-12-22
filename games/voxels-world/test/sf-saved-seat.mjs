// The Saved Seat (#2378) as it stands on Tank Hill, in a built realm's cells. The baker's own tests judge its rule
// (`cargo test` in sf/landmark-baker, src/seat.rs); this one judges it in the city:
//   1. from the hill one walks up to the free place from either side, with no riser over two cells of 10 cm;
//   2. the free place is free: a seat at the height of a chair where the page sits one down
//      (../places/sf/features/saved-seat.ts), with nothing on it or over it, and someone on the other side;
//   3. who sits there looks out over the city: no hill, wall or tree in the way;
//   4. its lantern is a lamp the page is told to light, and it is one in the world.
//
//   node games/voxels-world/test/sf-saved-seat.mjs [--dist <a built realm>]      (default: engine/dist-sf)
import { columnOf, openCity, walk } from '../../../engine/test/lib/city.mjs'
import { FREE } from '../places/sf/features/saved-seat.ts'

const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const SEAT = 24, LAMP = 15
const city = await openCity(arg('dist', 'dist-sf'))
const hero = city.heroes.find((h) => h.sort === SEAT)
check(!!hero, 'it is in the built realm')
if (!hero) process.exit(1)
const p = city.placed(hero)
const now = await city.world(city.heroes, [p.x - 900, p.z - 900, p.x + 900, p.z + 900])
check(Math.abs(p.turn + Math.PI / 2 * 1e6) < 9000, `it looks north, as the page sits one down (${((p.turn * 1e-6 * 180) / Math.PI).toFixed(2)} degrees)`)

// ── 1. The way up. u is north and w east of the bench's middle, metres.
const free = [FREE.north / 10, FREE.east / 10], front = [free[0] + 0.6, free[1]]
for (const [name, way] of [['the east', [[-14, 6], [-3.4, 4.6], [0.7, 3], front]], ['the west', [[-14, 1], [-3, -0.4], [-1.6, -2.4], [1.2, -2.4], front]], ['the path below', [[2, 12], [0.8, 3], front]]]) {
  const r = walk(now, p, way, p.foot + 10)
  check(!r.blocked && r.worst <= 2, `from ${name} to the free place: ${r.blocked ? `blocked at ${r.blocked}` : `the highest riser is ${r.worst * 10} cm`}`)
  check(r.y === p.foot + FREE.floor - 1, `  and there one stands on the terrace (${(r.y - p.foot) / 10} m)`)
}

// ── 2. The seat. (A cell that any of the bench's quarter cells are in is a cell here.)
const top = (u, w) => { const [x, z] = columnOf(p, u, w); let y = p.foot + 30; while (y > p.foot && !now.world_solid(x, y, z)) y--; return (y + 1 - p.foot - FREE.floor) / 10 }
const places = [-0.25, 0, 0.25].map((off) => top(free[0], free[1] + off))
check(places.every((h) => h >= 0.4 && h <= 0.5), `the free place is a seat ${places.map((h) => h.toFixed(1)).join(', ')} m high with nothing on it`)
check(top(free[0], -free[1]) > 0.9, `and beside it sits someone (${top(free[0], -free[1]).toFixed(1)} m high)`)

// ── 3. What there is to see, from the eyes of someone sitting there.
let hidden = 0, seen = 0
const eye = p.foot + FREE.floor + 12
for (let turn = -35; turn <= 35; turn += 2.5) for (let off = 10; off < 800; off += 4) {
  const [x, z] = columnOf(p, free[0] + Math.cos((turn * Math.PI) / 180) * off * 0.1, free[1] + Math.sin((turn * Math.PI) / 180) * off * 0.1)
  if (now.world_solid(x, eye, z)) hidden++
  else seen++
}
check(hidden === 0, `nothing stands before their eyes for 80 m (${hidden} of ${hidden + seen} cells)`)

// ── 4. The lantern.
const at = [0, 1, 2].map((k) => now.hero_lamp(SEAT, 0, k)), [x, z] = columnOf(p, at[0], at[2])
check(at.every(Number.isFinite) && [-1, 0, 1].some((up) => (now.world_kind(x, p.foot + Math.floor(at[1] * 10) + up, z) & 15) === LAMP), `the lantern is lit (${at.map((v) => v.toFixed(2)).join(', ')})`)

console.log(failures.length ? `sf-saved-seat: ${failures.length} FAILED` : 'sf-saved-seat: ok')
process.exit(failures.length ? 1 : 0)
