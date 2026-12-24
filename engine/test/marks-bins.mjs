// The road's markings are filed twice (page/marks.ts `grid`): by squares of 25.6 m, and near the eye by bins of 3.2 m, so a
// pixel walks only what can reach it (#2591). What a small bin leaves out would be a line, a wear track or a repair that
// stops dead at an invisible square's edge. On a made-up town, no GPU:
//   - every record within reach of a point is in the point's small bin, whatever its kind, and none is there twice;
//   - lane wear and repairs come last in a bin: the fast shade, which draws neither, stops at the first;
//   - the small bins are for every preset, and a phone's file has none;
//   - the shader's crack noise is left out only where the crack cannot lie (page/asphalt-look.ts `asphSeam`).
//
//   node test/marks-bins.mjs
import assert from 'node:assert/strict'
import { asphaltCrackMask } from '../page/asphalt-look.ts'
import { MARKS, STYLES, grid } from '../page/marks.ts'

let seed = 7
const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n }
// A town of 400 m by a lot of records, some long, some dots, far from the world's corner as San Francisco is.
const X = 516_000, Z = 664_000, SIZE = 4000, N = 1500, kinds = Object.values(STYLES), words = [0x4b52414d, 0, N]
for (let i = 0; i < N; i++) {
  const x = X + rnd(SIZE), z = Z + rnd(SIZE), long = i % 3 ? 300 : 6
  words.push(x, z, x + rnd(2 * long) - long, z + rnd(2 * long) - long, kinds[i % kinds.length] | 90 << 24)
}
const g = grid(new Int32Array(words).buffer), lean = grid(new Int32Array(words).buffer, undefined, false)
const [gx, gz, nx, nz, head, refs, data, count, pages] = g
assert.equal(count, N); assert.ok(pages > 0, 'there are small bins'); assert.equal(lean[8], 0, 'a phone has none')
/** How far a mark reaches from its segment (cells), but for its footprint: REACH less the 4 the shader keeps for that. */
const REACH = 24, bare = (k) => k === STYLES.laneWear || k === STYLES.repair
const list = (from, to) => Array.from(g.subarray(refs + from, refs + to))
let walked = 0, large = 0
for (let i = 0; i < 20_000; i++) {
  const x = X + rnd(SIZE), z = Z + rnd(SIZE), sx = (x >> 8) - gx, sz = (z >> 8) - gz
  if (sx < 0 || sz < 0 || sx >= nx || sz >= nz) continue
  const square = sz * nx + sx, all = list(g[head + square], g[head + square + 1])
  const k = g[pages + square] + ((z >> 5) & 7) * 8 + ((x >> 5) & 7), near = list(g[k], g[k + 1])
  assert.equal(new Set(near).size, near.length, `no record twice at ${x}, ${z}`)
  const reach = (id) => { const [ax, az, bx, bz] = g.subarray(data + id * 5, data + id * 5 + 4), dx = bx - ax, dz = bz - az, t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1))); return Math.hypot(x - ax - dx * t, z - az - dz * t) }
  for (let id = 0; id < N; id++) if (i < 400 && reach(id) <= REACH) assert.ok(near.includes(id), `record ${id} reaches ${x}, ${z} and is not in its bin`)
  for (const id of all) if (reach(id) <= REACH) assert.ok(near.includes(id), `record ${id} is in the square of ${x}, ${z} and not in its bin`)
  const order = near.map((id) => bare(g[data + id * 5 + 4] & 15))
  assert.ok(!order.some((b, j) => b && order[j + 1] === false), `wear and repairs last at ${x}, ${z}`)
  walked += near.length; large += all.length
}
assert.ok(walked < 0.4 * large, `a small bin is a short list: ${walked} records walked where the squares hold ${large}`)
assert.match(MARKS, /let small = marks\[8\] != 0u && 0\.5 \* along <= 4\.0;/, 'every preset reads the small bins')
// A seam lies within 8.9 cells of its lane's middle, and only there does the shader ask for its noise.
for (let i = 0; i < 60_000; i++) {
  const x = rnd(2048), z = rnd(2048), fx = rnd(100) / 100, fz = rnd(100) / 100
  const off = (c, f) => Math.abs((c & 63) + f - 32) < 8.9
  if (!off(x, fx) && !off(z, fz)) assert.equal(asphaltCrackMask(x, z, fx, fz), 0, `no crack at ${x + fx}, ${z + fz}`)
}
console.log(`marks-bins: ok (${(walked / large * 100).toFixed(0)}% of a square's records walked)`)
