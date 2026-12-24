// The pier off Marina Green (#2356) as it stands in the city: Anthropic's headquarters and the Spark, in a built realm's
// cells. The baker's own tests walk the rules (`cargo test` in sf/landmark-baker, src/pier.rs); this one judges where the
// two meet each other and the surveyed shore:
//   1. from the grass by the promenade one walks out under the arch, through the reading room and round to the pool, over
//      the seam between the two landmarks, with no step up or down over two cells of 10 cm and two metres clear overhead;
//   2. the city keeps what it had: the harbour hut, the promenade by it and the road are cell for cell what they are
//      without the two landmarks;
//   3. the pool is built water (POLISHED: no surf, no seawall), a hand under the deck;
//   4. every lamp the page is told to light (`hero_lamp`) is a lamp in the world, and is lit once however often the page
//      reads them: by night all that are near, by day those under a roof to whoever is in there.
//
//   node test/anthropic-hq.mjs [--dist <a built realm>]      (default: engine/dist-sf)
import { createLandmarkLamps } from '../page/landmark-lamps.ts'
import { columnOf, openCity, walk } from './lib/city.mjs'

const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const t0 = Date.now()

const HQ = 22, SPARK = 23, WATER = 5, LAMP = 15, POLISHED = 128
const city = await openCity(arg('dist', 'dist-sf'))
const { heroes, placed } = city
const hq = heroes.find((h) => h.sort === HQ), spark = heroes.find((h) => h.sort === SPARK)
check(!!hq && !!spark, 'both landmarks are in the built realm')
if (!hq || !spark) process.exit(1)
const pier = placed(hq), monument = placed(spark)
const near = [pier.x - 2000, pier.z - 2500, pier.x + 2000, pier.z + 2500]
const now = await city.world(heroes, near), before = await city.world(heroes.filter((h) => h !== hq && h !== spark), near)
/** The world column under (u, w) metres in the pier's frame: out over the bay, and to the east. */
const column = (u, w, p = pier) => columnOf(p, u, w)

// ── 1. The way in.
for (const w of [-60, -20, 0, 20, 70]) {
  const w0 = 125.8 - 0.1671 * w // (the seawall; the road and the green are inland of it)
  const r = walk(now, pier, [[-w0 - 36, w], [-108, w * 0.8], [-101, w * 0.1], [-60, 0], [18, 0], [18, 8], [46, 8], [54.5, 17], [61, 13]])
  check(!r.blocked && r.worst <= 2, `from the grass at w ${w} to the pool: ${r.blocked ? `blocked at ${r.blocked}` : `the highest step is ${r.worst * 10} cm${r.at ? ` at u ${r.at[0].toFixed(1)}, w ${r.at[1].toFixed(1)}` : ''}`}`)
}

// ── 2. What the city keeps.
let same = 0, other = null
for (let x = 494100; x < 495400; x++) for (let z = 654080; z < 654800; z++) {
  const w = (x - pier.x) / 10, u = (pier.z - z) / 10
  const hut = x >= 494760 && x < 494900 && z >= 654150 && z < 654280
  const deck = u > -125.8 + 0.1671 * w - 4.5
  if (deck && !hut) continue
  // (The deck may run in under the hut's bay side, not into it.)
  for (let y = deck ? 31 : 15; y < 90; y++) {
    if (now.world_kind(x, y, z) !== before.world_kind(x, y, z)) other ??= `u ${u.toFixed(1)}, w ${w.toFixed(1)}, ${y / 10} m up`
    else same++
  }
}
check(!other, `the hut, the promenade and the road stay as they were (${other ? `not at ${other}` : `${same} cells`})`)

// ── 3. The pool.
let dry = 0
for (const [u, w] of [[-40, 0], [-15, 9], [15, -9], [2, 20], [-6, -19]]) {
  const [x, z] = column(u, w, monument)
  let top = 40
  while (top > 0 && !now.world_kind(x, top, z)) top--
  const kind = now.world_kind(x, top, z)
  if ((kind & 15) !== WATER || !(kind & POLISHED) || top < 26 || top > 28) { dry++; console.log(`       u ${u}, w ${w}: kind ${kind} at ${top / 10} m`) }
}
check(dry === 0, 'the pool is built water just under the deck')

// ── 4. The lamps.
for (const [p, name, least] of [[pier, 'the headquarters', 30], [monument, 'the Spark', 24]]) {
  let count = 0, dark = null
  for (let i = 0; Number.isFinite(now.hero_lamp(p.sort, i, 0)); i++, count++) {
    const [u, y, w] = [0, 1, 2].map((k) => now.hero_lamp(p.sort, i, k))
    // (A ring of light, 1.4 m from its middle to its middle line, is told by its middle.)
    let lit = false
    for (const off of [0, 13, 14, 15]) {
      const [x, z] = column(u + off * 0.1, w, p)
      for (const up of [0, -1, 1]) lit ||= (now.world_kind(x, Math.floor(y * 10) + p.foot + up, z) & 15) === LAMP
    }
    if (!lit) dark ??= [u, y, w].map((v) => v.toFixed(1)).join(', ')
  }
  check(count >= least && !dark, `${name}: ${count} lamps light what is round them, each where the world has a lamp${dark ? ` (none at ${dark})` : ''}`)
}

const lamps = createLandmarkLamps(), stands = [pier, monument].map((p) => ({ sort: p.sort, foot: [p.x, p.foot, p.z], turn: p.turn * 1e-6 }))
const lit = (dark, u, w) => {
  let n = 0
  const [eyeX, eyeZ] = column(u, w)
  lamps.lights({ dark, eyeX, eyeY: pier.foot + 46, eyeZ, addPoint: () => { n++ }, addSpot: () => { n++ } })
  return n
}
lamps.read(now, stands)
const all = lamps.at.length / 4, night = lit(1, -40, 0)
lamps.read(now, stands)
check(all > 100 && lamps.at.length / 4 === all && lit(1, -40, 0) === night, `read again, as after a lost GPU, they are still ${all}, ${night} of them near the reading room`)
check(lit(0, -40, 0) > 0 && lit(0, 100, 0) === 0, `by day ${lit(0, -40, 0)} light the reading room and none the pool`)

console.log(failures.length ? `anthropic-hq: ${failures.length} FAILED` : `anthropic-hq: ok in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
process.exit(failures.length ? 1 : 0)
