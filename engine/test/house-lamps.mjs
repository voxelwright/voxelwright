#!/usr/bin/env node
// The lamps in the rooms of a building made whole from rules (#2580, page/landmark-lamps.ts), on the CPU.
//
//   node engine/test/house-lamps.mjs
//
// Seen from a dark street a lit home is as amber as the city's other windows, and one where nobody is in stays dark, also
// to somebody on the pavement under it. On its floor the lamps come on. By day only the near rooms are lit, as before.
import { createLandmarkLamps } from '../page/landmark-lamps.ts'
import { WINDOW_AMBER } from '../page/style.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** Two rooms 9 m over the street, one lit and one out, and a shop's lamp at 3 m. */
const LIT = [0, 9, 0, 3], OUT = [6, 9, 0, 5], SHOP = [0, 3, 0, 2.5]
const lamps = createLandmarkLamps()
lamps.read({ hero_lamp: (_, i, which) => [LIT, OUT, SHOP][i]?.[which] ?? NaN }, [{ sort: 1, foot: [0, 0, 0], turn: 0 }])
let through = 0
/** What each of the three gives to an eye at a place, metres: its colour, or null. */
const seen = (dark, x, y, z) => {
  const got = []
  lamps.lights({
    dark, eyeX: x * 10, eyeY: y * 10, eyeZ: z * 10, addPoint: () => { through++ },
    addSpot: (px, py, _z, _dx, _dy, _dz, r, g, b, _range, _half, cosOuter, _inner, _focus, shadow) => { if (cosOuter > -1.5 || !shadow) through++; got.push([px, py, r, g, b]) },
  })
  return [LIT, OUT, SHOP].map((l) => got.find((g) => g[0] === l[0] * 10 && g[1] === l[1] * 10)?.slice(2) ?? null)
}

const across = seen(1, 0, 1.7, 30), under = seen(1, 3, 1.7, 5), within = seen(1, 3, 9, 1), day = seen(0, 0, 1.7, 30), looking = seen(0, 0, 1.7, 8), upstairs = seen(0, 0, 9, 8)
check(across[0] !== null && across[1] === null, 'by night from across the street one room is lit and the other is not')
check(under[0] !== null && under[1] === null, 'to somebody on the pavement under them as well')
check(within[1] !== null, 'and on their floor both are')
const [r, g, b] = across[0]
check(b / r < 0.4 && Math.abs(g / r - WINDOW_AMBER[1]) < 0.15, `a home's window is amber: ${[r, g, b].map((v) => v.toFixed(2)).join(', ')}`)
check(r > within[0][0] * 1.8, `and ${(r / within[0][0]).toFixed(1)} times as strong as its lamp is in the room`)
check(across[2][2] / across[2][0] > b / r + 0.2, 'a shop\'s light is whiter than a home\'s')
check(day.every((l) => l === null) && looking[2] !== null && upstairs[0] !== null && upstairs[1] !== null, 'by day a room is lit to somebody on its floor who is near enough to look in')
check(looking[0] === null && looking[1] === null, 'and those over the street cost nothing to somebody down there')
let jump = 0
for (let z = 1; z < 40; z += 0.1) {
  const [a, c] = [seen(1, 0, 9, z)[0], seen(1, 0, 9, z + 0.1)[0]]
  jump = Math.max(jump, Math.abs(a[0] - c[0]) / a[0])
}
check(jump < 0.05, `no lamp jumps as one comes nearer (${(jump * 100).toFixed(1)}% in 10 cm at most)`)

check(through === 0, 'every one shines all round, and a wall stops it')

console.log(failures.length ? `house-lamps: ${failures.length} FAILED` : 'house-lamps: ok')
process.exit(failures.length ? 1 : 0)
