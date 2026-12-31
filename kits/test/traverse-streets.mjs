// Going on foot through streets nobody drew (#2498): blocks, shelves and gaps at random, keys pressed at random, at four frame
// rates, with the moves as recorded and drawn with a ruler. The chest is never in anything, nobody is flung, and nobody lets go
// and catches hold again without end. `--seconds 120 --seed 5` looks at others, for as long as it is told.
import assert from 'node:assert/strict'
import { RULED, course } from './motion/course.mjs'

const arg = (name, or) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? or : Number(process.argv[i + 1]) }
/** The first three looped, or threw somebody half a metre, before their fixes. */
const SEEDS = [1520571583, 2068650868, 4117658726, ...Array.from({ length: 45 }, (_, i) => i * 7919 + 1)]
let seed = arg('seed', 0)
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }, int = (a, b) => a + Math.floor(rnd() * (b - a + 1))
const until = Date.now() + arg('seconds', 0) * 1000, endless = arg('seconds', 0) > 0, found = []
let moves = 0, streets = 0
for (let n = 0; endless ? Date.now() < until : n < SEEDS.length; n++) {
  if (!endless) seed = SEEDS[n]
  const from = seed, fps = [20, 30, 60, 144][int(0, 3)], own = rnd() < 0.5, takes = rnd() < 0.5 ? RULED : true, blocks = []
  let z = 60
  for (let i = int(2, 5); i--;) {
    z += int(4, 60)
    const high = int(3, 60), deep = int(1, 40)
    blocks.push([-60, 0, z, 60, high, z + deep])
    if (rnd() < 0.5) { const y = int(8, 50), out = int(1, 12); blocks.push([-60, y, z - out, 60, y + int(1, 6), z]) }
    if (rnd() < 0.3) { const x = int(-20, 20); blocks.push([x, 0, z - int(3, 25), x + int(3, 30), int(4, 30), z]) }
    z += deep
  }
  const c = course({ fps, own, takes, blocks, floor: rnd() < 0.3 ? int(100, 300) : 700 })
  let was = null, inside = 0, lost = 0, held = []
  for (let i = 0; i < 8 * fps; i++) {
    if (i % Math.ceil(fps * 0.5) === 0) held = [rnd() < 0.85 ? 'KeyW' : ['KeyA', 'KeyD', 'KeyS'][int(0, 2)], ...(rnd() < 0.5 ? ['ShiftLeft'] : []), ...(rnd() < 0.7 ? ['Space'] : []), ...(rnd() < 0.1 ? ['KeyC'] : [])]
    const s = c.step(held), [x, y, f] = s.at, says = (what) => found.push(`${what}: seed ${from}, ${fps} Hz, ${own ? 'shared' : 'alone'}, ${takes === RULED ? 'ruled' : 'recorded'}, at ${s.t.toFixed(2)} s, ${was?.take} then ${s.take}, ${s.at.map((v) => v.toFixed(1))}`)
    if (!s.at.every(Number.isFinite)) { says('nowhere'); break }
    if (y < -80) break
    // (A roll and a slide are lower than a standing chest.)
    const low = s.take === 'slide' || s.take === 'dropRoll' || s.take === 'landHeavy'
    const shut = s.take && !low && blocks.some(([x0, y0, z0, x1, y1, z1]) => x > x0 + 0.6 && x < x1 - 0.6 && f > z0 + 0.6 && f < z1 - 0.6 && y + 15 > y0 + 0.6 && y + 11 < y1 - 0.6)
    inside = shut ? inside + 1 : 0
    if (inside === Math.max(2, Math.ceil(fps / 20))) says('inside something')
    // (A climb that ends says its feet are up there: the body as drawn goes on without a jump, character-moves.mjs.)
    const far = was ? Math.hypot(...s.at.map((v, a) => v - was.at[a])) : 0, up = was?.take && !s.take ? 3.3 : 0
    if (s.t > 0.3 && far > 230 / fps + 1 + up) says(`thrown ${(far / 10).toFixed(2)} m in a frame`)
    if (was?.take && !s.take) lost++
    if (s.take && s.take !== was?.take) moves++
    was = s
  }
  if (lost > 14) found.push(`lets go ${lost} times in eight seconds: seed ${from}, ${fps} Hz, ${own ? 'shared' : 'alone'}, ${takes === RULED ? 'ruled' : 'recorded'}`)
  streets++
}
console.log(`traverse-streets: ${moves} moves in ${streets} streets, ${found.length} of them wrong`)
assert.deepEqual(found, [])
