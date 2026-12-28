#!/usr/bin/env node
// The lamps in the rooms of a building made whole from rules (#2580, page/landmark-lamps.ts), on the CPU.
//
//   node engine/test/house-lamps.mjs
//
// Seen from a dark street a lit home is as amber as the city's other windows, and one where nobody is in stays dark, also
// to somebody on the pavement under it. On its floor the lamps come on. By day only the near rooms are lit, as before.
import { createLandmarkLamps } from '../page/landmark-lamps.ts'
import { WINDOW_AMBER } from '../page/style.ts'
import { houseStands } from '../page/whole-houses.ts'
import { encodeHouses, give, openCore } from '../sf/houses.mjs'
import { placeRulesBin } from '../sf/place-rules.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** Two rooms 9 m over the street, one lit and one out, a shop's lamp at 3 m and one of a tower's hall. */
const LIT = [0, 9, 0, 3], OUT = [6, 9, 0, 5], SHOP = [0, 3, 0, 2.5], HALL = [20, 4, 0, 6.5]
const lamps = createLandmarkLamps()
lamps.read({ hero_lamp: (_, i, which) => [LIT, OUT, SHOP, HALL][i]?.[which] ?? NaN }, [{ sort: 1, foot: [0, 0, 0], turn: 0 }])
let through = 0
/** What each of the four gives to an eye at a place, metres: its colour, or null. */
const seen = (dark, x, y, z) => {
  const got = []
  lamps.lights({
    dark, eyeX: x * 10, eyeY: y * 10, eyeZ: z * 10, addPoint: () => { through++ },
    addSpot: (px, py, _z, _dx, _dy, _dz, r, g, b, _range, _half, cosOuter, _inner, _focus, shadow) => { if (cosOuter > -1.5 || !shadow) through++; got.push([px, py, r, g, b]) },
  })
  return [LIT, OUT, SHOP, HALL].map((l) => got.find((g) => g[0] === l[0] * 10 && g[1] === l[1] * 10)?.slice(2) ?? null)
}

const across = seen(1, 0, 1.7, 30), under = seen(1, 3, 1.7, 5), within = seen(1, 3, 9, 1), day = seen(0, 0, 1.7, 30), looking = seen(0, 0, 1.7, 8), upstairs = seen(0, 0, 9, 8)
check(across[0] !== null && across[1] === null, 'by night from across the street one room is lit and the other is not')
check(under[0] !== null && under[1] === null, 'to somebody on the pavement under them as well')
check(within[1] !== null, 'and on their floor both are')
const [r, g, b] = across[0]
check(b / r < 0.4 && Math.abs(g / r - WINDOW_AMBER[1]) < 0.15, `a home's window is amber: ${[r, g, b].map((v) => v.toFixed(2)).join(', ')}`)
check(r > within[0][0] * 1.8, `and ${(r / within[0][0]).toFixed(1)} times as strong as its lamp is in the room`)
check(across[2][2] / across[2][0] > b / r + 0.2, 'a shop\'s light is whiter than a home\'s')
check(across[3][0] > across[2][0] * 1.2 && seen(1, 20, 1.7, 90)[3] !== null && seen(1, 20, 1.7, 130)[3] === null, 'a tower\'s hall is brighter than a shop, and is seen lit from down the street')
check(day.every((l) => l === null) && looking[2] !== null && upstairs[0] !== null && upstairs[1] !== null, 'by day a room is lit to somebody on its floor who is near enough to look in')
check(looking[0] === null && looking[1] === null, 'and those over the street cost nothing to somebody down there')
let jump = 0
for (let z = 1; z < 40; z += 0.1) {
  const [a, c] = [seen(1, 0, 9, z)[0], seen(1, 0, 9, z + 0.1)[0]]
  jump = Math.max(jump, Math.abs(a[0] - c[0]) / a[0])
}
check(jump < 0.05, `no lamp jumps as one comes nearer (${(jump * 100).toFixed(1)}% in 10 cm at most)`)

check(through === 0, 'every one shines all round, and a wall stops it')

// A corner house of three storeys over a shop, on two steep streets. Over 40 lights in a frame turn on the night's lighting
// (restir.ts), a millisecond and more at 3384 by 1289, and it stays on over 24: so somebody who walks about there by day has
// fewer than that.
const HOUSE = {
  id: 'corner', replaces: [0, 0, 225, 240], corner: [12, 55], toward: [189, 25], depth: 210, style: 'Edwardian', floors: 3, streets: ['front', 'left'],
  trade: 'grocery', seed: 1909, scheme: 0, foot: 543,
  ground: {
    front: [300, 280, 250, 210, 180, 150, 110, 80, 40], left: [330, 360, 380, 410, 440, 460, 480, 500, 530],
    right: [40, 70, 90, 120, 150, 170, 190, 210, 240], back: [530, 510, 480, 440, 410, 380, 340, 310, 270],
  },
}
const core = openCore(new URL('../page/core.wasm', import.meta.url).pathname)
give(core, Buffer.concat([placeRulesBin(), encodeHouses([HOUSE])]), core.world_rules_load, 'the rules')
const house = createLandmarkLamps(), stands = houseStands(core)
house.read(core, stands)
const lit = (dark, a, y, o) => {
  const [{ foot, turn }] = stands, [c, s] = [Math.cos(turn), Math.sin(turn)]
  let n = 0
  house.lights({ dark, eyeX: foot[0] + (a * c - o * s) * 10, eyeY: foot[1] + y * 10, eyeZ: foot[2] + (a * s + o * c) * 10, addPoint: () => n++, addSpot: () => n++ })
  return n
}
const walk = []
for (const y of [1.7, 2.7, 3.9, 5, 7.3, 8.6, 10, 11.7, 13.3, 15]) for (let a = -10; a < 28; a += 2) for (let o = -10; o < 28; o += 2) walk.push(lit(0, a, y, o))
check(house.at.length / 4 > 50 && stands.length === 1, `it hangs ${house.at.length / 4} lamps`)
check(Math.max(...walk) > 5 && Math.max(...walk) <= 24, `and by day ${Math.max(...walk)} of them are lit at most, wherever one stands`)

// Streaming two distant houses builds zero at load and only the one near the eye (#2580).
const FAR_HOUSE = {
  ...HOUSE,
  id: 'far_corner',
  replaces: [40000, 0, 40225, 240],
  corner: [40012, 55],
  toward: [40189, 25],
}
const streamCore = openCore(new URL('../page/core.wasm', import.meta.url).pathname)
give(streamCore, Buffer.concat([placeRulesBin(), encodeHouses([HOUSE, FAR_HOUSE])]), streamCore.world_rules_load, 'two houses')
check(streamCore.core_mem_stat(22) === 0, 'loading two houses builds zero houses up front')
const streamed = createLandmarkLamps()
streamed.trackHouses(streamCore)
check(streamCore.core_mem_stat(22) === 0, 'trackHouses builds zero houses until the eye is near one')
let nearCount = 0
streamed.lights({ dark: 1, eyeX: 120, eyeY: 570, eyeZ: 550, addPoint: () => nearCount++, addSpot: () => nearCount++ })
check(nearCount > 0 && streamCore.core_mem_stat(22) === 1, `eye near first house lights ${nearCount} lamps and builds only 1 of 2 houses (built=${streamCore.core_mem_stat(22)})`)

console.log(failures.length ? `house-lamps: ${failures.length} FAILED` : 'house-lamps: ok')
process.exit(failures.length ? 1 : 0)
