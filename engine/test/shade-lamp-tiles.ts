// The day's lamp tiles (#2855). CPU only.
//
//   node --test engine/test/shade-lamp-tiles.ts
//
//   1. No pixel a lamp adds light to is in a tile the day set draws.
//   2. The two sets' spans cover each tile once, a lit tile by the night set.
//   3. The WGSL has the tests the CPU mirrors have, and the shade pass has no light the split would lose.
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  LAMP_FAR, LAMP_REACH_CELLS, LAMP_REACH_SUN, LAMP_TILE_BIT, LAMP_TILES_WGSL, lampReachesTile, lampReachSlack, lampTileSpans, type LampSphere,
} from '../page/march-shade/lamp-tiles.ts'
import {
  SHADE_TILE_ARGS_STRIDE_U32, SHADE_TILE_BUCKETS, coalesceShadeTileSpans, shadeTileSpanDrawnBy, unpackShadeTileSpan,
} from '../page/march-shade/tile-lists.ts'

const page = (path: string): string => readFileSync(new URL(`../page/${path}`, import.meta.url), 'utf8')

/** The same numbers in every run. */
function dice(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0
    return ((s ^ (s >>> 13)) >>> 0) / 2 ** 32
  }
}

type Vec = readonly [x: number, y: number, z: number]

/** Where the shader lights a hit from (`select(p, at, bwSmooth)`): the hit, or a smoothed brick's point, which a quarter-cell hit moves toward the sun. */
function litFrom(p: Vec, n: Vec, sun: Vec, cell: number, smooth: boolean, quarter: boolean): Vec {
  if (!smooth) return p
  const out = NORMAL_OFFSET * cell, up = quarter ? SUN_OFFSET : 0
  return [p[0] + n[0] * out + sun[0] * up, p[1] + n[1] * out + sun[1] * up, p[2] + n[2] * out + sun[2] * up]
}

/** The two offsets as the shader's source has them, so that a larger one there fails here. */
const offset = (path: string, line: RegExp): number => {
  const found = [...page(path).matchAll(line)]
  assert.equal(found.length, 1, `${path} moves the lit point once: ${line}`)
  return Number(found[0]?.[1])
}
const NORMAL_OFFSET = offset('march-shade/surface.ts', /\bat = p \+ n \* \((\d+\.\d+) \* lvInvScale\); bwSmooth = true;/g)
const SUN_OFFSET = offset('march-shade/lit-primary.ts', /\bat \+= g\.sun \* \((\d+\.\d+) \* f32\(\(hit\.kind >> 6u\) & 1u\)\)/g)

test('a tile with any pixel in a lamp\'s range is lit, a smoothed brick\'s raised point included', () => {
  const roll = dice(2855)
  let lit = 0, unlit = 0
  for (let k = 0; k < 4000; k++) {
    const at = [roll() * 400 - 200, roll() * 60, roll() * 400 - 200] as const
    const spread = 0.5 + roll() * 30
    const cell = 2 ** Math.floor(roll() * 4)
    const points = Array.from({ length: 24 }, () =>
      [at[0] + (roll() - 0.5) * spread, at[1] + (roll() - 0.5) * spread, at[2] + (roll() - 0.5) * spread, lampReachSlack(cell)] as const)
    const way = (): Vec => {
      const y = roll() * 2 - 1, turn = roll() * 2 * Math.PI, flat = Math.sqrt(1 - y * y)
      return [flat * Math.cos(turn), y, flat * Math.sin(turn)]
    }
    const sun = way()
    const lamps: LampSphere[] = Array.from({ length: 6 }, () => [roll() * 400 - 200, roll() * 60, roll() * 400 - 200, 10 + roll() * 60])
    const shaded = points.some(([x, y, z]) => {
      const from = litFrom([x, y, z], roll() < 0.3 ? sun : way(), sun, cell, roll() < 0.8, roll() < 0.5)
      return lamps.some((l) => Math.hypot(l[0] - from[0], l[1] - from[1], l[2] - from[2]) < l[3])
    })
    const reached = lampReachesTile(points, lamps)
    if (shaded) assert.ok(reached, `case ${k}: a lit pixel is in a tile the day set would draw`)
    if (reached) lit++
    else unlit++
  }
  assert.ok(lit > 200 && unlit > 200, `both kinds are tried (${lit} lit, ${unlit} not)`)
  assert.equal(lampReachesTile([], [[0, 0, 0, 1e6]]), false, 'a tile of sky is never lit')
})

test('both offsets of a smoothed quarter-cell hit are allowed for, at every level', () => {
  // The review's case (#3003): ground at Y = 0 with the sun straight above lights from Y = 3.3, 9.2 cells from the lamp.
  const up: Vec = [0, 1, 0], lamp: LampSphere = [0, 12.5, 0, 10]
  const from = litFrom([0, 0, 0], up, up, 1, true, true)
  assert.ok(Math.abs(from[1] - 3.3) < 1e-9 && lamp[1] - from[1] < lamp[3], 'the shader lights it')
  assert.equal(lampReachesTile([[0, 0, 0, 2]], [lamp]), false, 'the old slack lost it')
  assert.equal(lampReachesTile([[0, 0, 0, lampReachSlack(1)]], [lamp]), true)
  assert.ok(lampReachSlack(1) >= 3.5)
  for (let level = 0; level < 10; level++) assert.ok(lampReachSlack(2 ** level) > NORMAL_OFFSET * 2 ** level + SUN_OFFSET, `level ${level}`)
})

test('the day set and the night set together draw each tile once, and the grid keeps its buckets', () => {
  const roll = dice(16)
  for (const [cols, rows, stride] of [[1, 1, 1], [20, 12, 240], [212, 81, 212 * 81], [37, 9, 900]] as const) {
    // Runs, as a street has them, and not noise alone.
    let bucket = 0, lamp = 0
    const buckets = new Uint32Array(cols * rows)
    const marked = buckets.map((_, i) => {
      if (roll() < 0.3) bucket = Math.floor(roll() * SHADE_TILE_BUCKETS)
      if (roll() < 0.2) lamp = roll() < 0.4 ? LAMP_TILE_BIT : 0
      buckets[i] = bucket
      return bucket | lamp
    })
    const { args, lists, grid } = lampTileSpans(marked, cols, rows, stride)
    assert.deepEqual(Array.from(grid), Array.from(buckets), 'the lamp bit is taken out again for the grid\'s other readers')
    const drawn = new Uint8Array(cols * rows)
    for (let b = 0; b < SHADE_TILE_BUCKETS; b++) {
      const count = args[b * SHADE_TILE_ARGS_STRIDE_U32 + 1] ?? 0
      assert.ok(count <= stride)
      for (let i = 0; i < count; i++) {
        const word = lists[b * stride + i] ?? 0
        const [tx0, length, ty] = unpackShadeTileSpan(word)
        const night = shadeTileSpanDrawnBy(word, true)
        assert.notEqual(shadeTileSpanDrawnBy(word, false), night, 'one set or the other')
        for (let tx = tx0; tx < tx0 + length; tx++) {
          const tile = ty * cols + tx
          drawn[tile] = (drawn[tile] ?? 0) + 1
          assert.equal(marked[tile], b | (night ? LAMP_TILE_BIT : 0), `tile ${tx},${ty}`)
        }
      }
    }
    assert.ok(drawn.every((n) => n === 1), 'each tile once')
    // On every other frame no span is marked, and either set draws them all.
    const plain = coalesceShadeTileSpans(buckets, cols, rows)
    assert.ok(plain.lists.every((word) => shadeTileSpanDrawnBy(word, true) && shadeTileSpanDrawnBy(word, false)))
  }
})

test('the WGSL keeps to the mirrors, and to the light the shade pass takes from the lamps', () => {
  assert.match(LAMP_TILES_WGSL, /dot\(away, away\) < range \* range/)
  assert.match(LAMP_TILES_WGSL, /lampGrid\[row \+ tx - 1u\] &= 7u;/)
  const lights = page('march-shade/lights.ts'), lit = page('march-shade/lit-primary.ts'), finish = page('march-shade/finish.ts')
  assert.equal(lights.match(/if \(d2 >= (?:r2|range \* range) \|\| d2 <= 1e-6\) \{ continue; \}/g)?.length, 2, 'both walks over the lamps end at their range')
  assert.ok(LAMP_TILES_WGSL.includes(`let slack = ${LAMP_REACH_CELLS}.0 / g.level[min((packed >> 16u) & 15u, `), 'the slack of the level')
  assert.ok(LAMP_TILES_WGSL.includes(`.scale + ${LAMP_REACH_SUN};`), 'and of the sun')
  // Both calls light from the hit, or from the point `litFrom` has, and end where the tiles' test does. Nothing moves
  // that point again after the surface but the step toward the sun.
  assert.equal(lit.match(/evalClusteredLocalLights\(select\(p, at, bwSmooth\)|retroLocalLights\(select\(p, at, bwSmooth\)/g)?.length, 2)
  assert.equal(page('march-shade/surface.ts').match(/(?<![\w.])at [+*-]?= /g)?.length, 2, 'the hit\'s own point, then a smoothed brick\'s')
  assert.equal(lit.slice(lit.indexOf('at = surface.at;') + 16).match(/(?<![\w.])at [+*-]?= /g)?.length, 1)
  assert.equal(LAMP_FAR, 4000)
  assert.equal(lit.match(/hit\.t < 4000\.0\) \{\n\s+let (?:localAdd|retroAdd)/g)?.length, 2)
  assert.match(finish, /t < 4000\.0\) \{\n\s+let linZ = [^\n]+\n\s+col \+= evalClusteredLocalLights\(p, n, rd/)
  // Whatever else NIGHT adds asks for the city's own lamps or for a picture on the windows. A new use must be one of
  // these, or `lampSplit` (march/draw.ts) has to learn of it.
  const uses = [...`${lit}\n${finish}`.matchAll(/^.*\bNIGHT\b.*$/gm)].map((m) => m[0].trim()).filter((line) => !line.startsWith('//'))
  const known = [
    /NIGHT && \(?g\.(?:weather|air)\.z > 0\.0/, /NIGHT && USE_RESTIR &&/, /^if \(NIGHT && stuff != 5u\) \{$/, /^if \(NIGHT\) \{$/, /UNDERWATER && NIGHT/,
    /NIGHT && pCi >= 254u && lamp1 > 0\.0/, /NIGHT && wetNight > 0\.0/, /NIGHT && isWater && g\.weather\.z > 0\.0/, /let ours = drawnBy/,
  ]
  assert.deepEqual(uses.filter((line) => !known.some((re) => re.test(line))), [])
  assert.ok(uses.length >= 12)
})
