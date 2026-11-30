// The coupe's cabin is lined, not painted, inside (#255): through its glass, from the chase camera, the underside of
// the red roof read as pink streaks over the driver's head. Every cell of the coupe's skin that faces the air inside
// it, above the door's shoulder (what the glass shows), must not be its paint. The look is sculpted as the page
// sculpts it (car-sculpt.ts, its Rust twin in core/src/fine.rs when the page has the core).
//
//   node test/coupe-liner.mjs
import { car } from '../page/living.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const look = car([0, 0, 0]).fine[0], [W, H, D] = look.size, per = look.per, cells = look.cells, n = W * H * D
const tally = new Map()
for (const k of cells) if (k) tally.set(k, (tally.get(k) ?? 0) + 1)
// Its paint: the commonest polished kind (the commonest of all is near the cabin's liner, #255).
const paint = [...tally].filter(([k]) => k & 128).sort((a, b) => b[1] - a[1])[0][0]
// What can be seen: every empty cell reached from the box's faces, through empty cells and through glass. The cabin
// is what of that is reached only through glass (the sealed hollow inside a panel is never seen, nor drawn).
const at = (x, y, z) => x + W * (z + D * y)
const flood = (through) => {
  const seen = new Uint8Array(n), queue = []
  for (let y = 0; y < H; y++) for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
    const i = at(x, y, z)
    if ((x === 0 || y === 0 || z === 0 || x === W - 1 || y === H - 1 || z === D - 1) && through(cells[i])) { seen[i] = 1; queue.push(i) }
  }
  while (queue.length) {
    const i = queue.pop(), x = i % W, z = Math.floor(i / W) % D, y = Math.floor(i / (W * D))
    for (const [a, b, c] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const X = x + a, Y = y + b, Z = z + c
      if (X < 0 || Y < 0 || Z < 0 || X >= W || Y >= H || Z >= D) continue
      const j = at(X, Y, Z)
      if (!seen[j] && through(cells[j])) { seen[j] = 1; queue.push(j) }
    }
  }
  return seen
}
const out = flood((k) => !k), seen = flood((k) => !k || (k & 15) === 11)
let cabin = 0, painted = 0
const belt = Math.round(0.75 * 10 * per)
for (let y = belt; y < H; y++) for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
  const i = at(x, y, z)
  if (cells[i] || out[i] || !seen[i]) continue
  cabin++
  for (const j of [i - 1, i + 1, i - W, i + W, i - W * D, i + W * D]) if (cells[j] === paint) painted++
}
check(cabin > 10_000, `the cabin over the shoulder line: ${cabin} cells of air`)
check(painted === 0, `no paint faces the cabin there (${painted} faces)`)

if (failures.length) { console.log(`\n${failures.length} failed`); process.exit(1) }
console.log('\ncoupe liner: the cabin is lined inside')
