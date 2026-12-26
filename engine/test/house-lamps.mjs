#!/usr/bin/env node
// The lamps in the rooms of a building made whole from rules (#2580, page/landmark-lamps.ts), on the CPU.
//
//   node engine/test/house-lamps.mjs
//
// Seen from a dark street a lit home is as amber as the city's other windows, and one where nobody is in stays dark, also
// to somebody on the pavement under it. On its floor the lamps come on. By day only the near rooms are lit, as before.
import { createLandmarkLamps } from '../page/landmark-lamps.ts'
import { sunOf } from '../page/main/atmosphere.ts'
import { lampsLit } from '../page/march/globals.ts'
import { decodeUpperRoom } from '../page/upper-window.ts'
import { WINDOW_AMBER, WINDOW_GAIN } from '../page/style.ts'
import { houseStands, nearbyHouses } from '../page/whole-houses.ts'
import { encodeHouses, give, openCore } from '../sf/houses.mjs'
import { placeRulesBin } from '../sf/place-rules.mjs'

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
// A pale return wall 3.5 m from the lamp, seen through a clear sash. Compare diffuse irradiance
// after transmission to the dimmest warm surveyed room (upperRoomParallax, bottom of the wall).
// localLightAttenuation uses a windowed inverse square, with half-distance squared baked into RGB.
const dusk = lampsLit(sunOf(18.4).day, 0.7, 0, 0)
const surveyed = decodeUpperRoom(0, 1).lampPower * WINDOW_GAIN * dusk * 1.08
const returns = []
lamps.lights({
  dark: dusk, eyeX: 0, eyeY: 17, eyeZ: 300,
  addSpot(x, y, _z, _dx, _dy, _dz, r, g, b, range, half) {
    if (y !== 90) return
    const attenuation = Math.max(0, 1 - (35 / range) ** 4) ** 2 / (1 + (35 / half) ** 2)
    // Oblique return (N.L = 0.6), 75% transmission including mirror and glass tint.
    returns.push({ x, rgb: [r, g, b].map(c => c * attenuation * 0.6 ** 0.72 * 0.75) })
  },
})
check(returns.length === 1 && returns[0].x === 0, 'rainy dusk lights only the occupied upper room from the street')
const [red, green, blue] = returns[0].rgb
check(red >= surveyed && red < 2 * surveyed && green / red >= 0.5 && blue / red < 0.35,
  `warm return through glass at 18.4, rain 0.7 (red ${red.toFixed(2)}, surveyed ${surveyed.toFixed(2)})`)
check(seen(1 / 3, 0, 1.7, 30)[0][0] >= r * 0.95, 'the street sees the lamp at full strength when surveyed panes finish fading in')
check(Math.abs(within[0][0] - 2.025) < 1e-5, 'the walk-in lamp retains its interior power')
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

// The same rules are loaded on every core. Only the page requests room lights.
const reads = []
const spatial = {
  whole_house(i, k) { return i < 1000 ? [i + 1, 3000 * i, 0, 0, 0, 120, 180][k] : NaN },
  hero_lamp(id, i, k) { reads.push(id); return i ? NaN : LIT[k] },
}
const moving = createLandmarkLamps()
moving.read(spatial, [], nearbyHouses(spatial))
check(!reads.length, 'reading 1,000 lots at boot constructs no rooms')
const visit = (eyeX) => {
  const lit = []
  moving.lights({ dark: dusk, eyeX, eyeY: 17, eyeZ: 0, addSpot: (x) => lit.push(x) })
  return lit
}
check(visit(0).join() === '0' && reads.every(id => id === 1), 'only the nearby house supplies its occupied upper lamp at dusk')
reads.length = 0
visit(80)
check(!reads.length, 'overlapping windows reuse collected lamps')
check(visit(3000).join() === '3000' && reads.every(id => id === 2), 'moving to the next district drops old lamps and reads only new rooms')
moving.read(spatial, [])
check(!visit(3000).length, 'disabling landmarks clears the moving light source')

// Register far to near. A stationary view must finish the queue, and the
// nearest light must stay active on every intervening frame.
const queue = [], frames = []
const dense = {
  whole_house(i, k) { return i < 5 ? [i + 1, 720 - i * 180, 0, 0, 0, 120, 180, -50, -50, 170, 230][k] : NaN },
  hero_lamp(id, i, k) { if (!i && !k) queue.push(id); return i ? NaN : LIT[k] },
  bay_house_warm(id) { frames.push(id); return 1 },
}
moving.read(dense, [], nearbyHouses(dense))
check(visit(0).join() === '0,180' && queue.join() === '5,4', 'two nearest houses first, regardless of wire order')
check(visit(0).join() === '0,180,360,540' && queue.join() === '5,4,3,2', 'previous lights stay on while new rooms arrive')
check(visit(0).length === 5 && frames.join() === '5,4,3,2,1,0', 'the last room shares its frame with one fitting build')
check(moving.builds === 6 && moving.buildMs >= 0, 'lamp and fitting cache misses count toward the same timed budget')
moving.read(dense, [], nearbyHouses(dense))
visit(0)
queue.length = 0
visit(5000)
check(!queue.length && !moving.at.length, 'a camera jump cancels the obsolete queue and releases old rooms')

console.log(failures.length ? `house-lamps: ${failures.length} FAILED` : 'house-lamps: ok')
process.exit(failures.length ? 1 : 0)
