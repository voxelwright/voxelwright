// The driver sits inside the car (#255): the page draws whoever rides a car in its first seat (main.ts `seated`,
// moves.ts `drive`), and from the chase camera their head showed through the roofline of the red coupe the player
// drives (living.ts `car`, car-sculpt.ts), its top at 1.29 m in a roof of 1.28. Here every build a figure can have
// (200 seeds: 0.93 to 1.05 tall) is posed in that seat as the page poses it, and every part of it over 1 m (what is
// seen through the glass: head, neck, shoulders) must be clear of the car's paint and its black pillars and frames.
//
//   node test/driver-headroom.mjs
import { car } from '../page/living.ts'
import { EACH, figure } from '../page/people.ts'
import { NAMED } from '../page/moves.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const made = car([0, 0, 0]), look = made.fine[0], [W, H, D] = look.size, per = look.per
const kindAt = (x, y, z) => {
  const X = Math.floor(x * per), Y = Math.floor(y * per), Z = Math.floor(z * per)
  return X < 0 || Y < 0 || Z < 0 || X >= W || Y >= H || Z >= D ? 0 : look.cells[X + W * (Z + D * Y)]
}
// The shell: the paint and the gloss black of the pillars and frames (car-sculpt.ts COUPE_KINDS), with its paint's polish.
const tally = new Map()
for (const k of look.cells) if (k) tally.set(k, (tally.get(k) ?? 0) + 1)
// Its paint: the commonest polished kind (the commonest of all is near the cabin's liner, #255).
const paint = [...tally].filter(([k]) => k & 128).sort((a, b) => b[1] - a[1])[0][0]
const SHELL = new Set([paint, 12 | (14 << 8)])
let top = 0, inShell = 0, worst = ''
for (let seed = 0; seed < 200; seed++) {
  // Where the page puts its rider: the first seat (its feet), facing the car's front (+x: yaw a quarter turn).
  const out = new Float32Array(EACH * 400)
  const n = figure({ at: made.seats[0], yaw: Math.PI / 2, seed, time: 10, move: { move: NAMED.drive, t: 10 } }, out, 0, [0, 0, 0])
  for (let b = 0; b < n; b += EACH) {
    const c = [out[b], out[b + 1], out[b + 2]], h = [out[b + 4], out[b + 5], out[b + 6]], r = [out[b + 8], out[b + 9], out[b + 10]], u = [out[b + 12], out[b + 13], out[b + 14]]
    const f = [r[1] * u[2] - r[2] * u[1], r[2] * u[0] - r[0] * u[2], r[0] * u[1] - r[1] * u[0]]
    for (const a of [-0.9, 0, 0.9]) for (const e of [-0.9, 0, 0.9]) for (const g of [-0.9, 0, 0.9]) {
      const q = [0, 1, 2].map((k) => c[k] + r[k] * h[0] * a + u[k] * h[1] * e + f[k] * h[2] * g)
      top = Math.max(top, q[1])
      if (q[1] > 10 && SHELL.has(kindAt(q[0], q[1], q[2]))) { inShell++; worst ||= `seed ${seed} at ${q.map((v) => (v / 10).toFixed(2)).join(', ')} m` }
    }
  }
}
check((paint & 15) === 12 && (paint & 128) !== 0, `the coupe's commonest polished kind is painted steel (${paint})`)
check(inShell === 0, `no driver's head or shoulders inside the roof, pillars or frames (${inShell} points${worst ? `, first: ${worst}` : ''})`)
check(top / 10 < 1.2, `the tallest driver's head top ${(top / 10).toFixed(2)} m, under the 1.2 m liner of a ${(H / per / 10).toFixed(2)} m roof`)

if (failures.length) { console.log(`\n${failures.length} failed`); process.exit(1) }
console.log('\ndriver headroom: every driver sits inside the cabin')
