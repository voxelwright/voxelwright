// The day's lamp tiles, and what the shade pass holds in registers (#2855). CPU only.
//
//   node --test engine/test/shade-lamp-tiles.ts
//
//   1. No pixel a lamp adds light to is in a tile the day set draws.
//   2. The two sets' spans cover each tile once, a lit tile by the night set.
//   3. The WGSL has the tests the CPU mirrors have, and the shade pass has no light the split would lose.
//   4. The order of reads that keeps values from waiting through the longest walks. Nothing in a picture shows it when
//      one goes back: `node engine/perf/shader-isa.mjs --pass marchShade` does, on a machine with the driver.
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  LAMP_FAR, LAMP_REACH_CELLS, LAMP_TILE_BIT, LAMP_TILES_WGSL, lampReachesTile, lampTileSpans, type LampSphere,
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

/** `text` holds each of `parts`, one after another. */
function inOrder(text: string, ...parts: string[]): void {
  let at = 0
  for (const part of parts) {
    const next = text.indexOf(part, at)
    assert.ok(next >= 0, `${part} is missing, or no longer after what must come before it`)
    at = next + part.length
  }
}

test('a tile with any pixel in a lamp\'s range is lit, a smoothed brick\'s raised point included', () => {
  const roll = dice(2855)
  let lit = 0, unlit = 0
  for (let k = 0; k < 4000; k++) {
    const at = [roll() * 400 - 200, roll() * 60, roll() * 400 - 200] as const
    const spread = 0.5 + roll() * 30
    const cell = 2 ** Math.floor(roll() * 4)
    const points = Array.from({ length: 24 }, () =>
      [at[0] + (roll() - 0.5) * spread, at[1] + (roll() - 0.5) * spread, at[2] + (roll() - 0.5) * spread, LAMP_REACH_CELLS * cell] as const)
    const lamps: LampSphere[] = Array.from({ length: 6 }, () => [roll() * 400 - 200, roll() * 60, roll() * 400 - 200, 10 + roll() * 60])
    // The shader lights from the hit, or from 1.5 cells off it along the normal, where `d2 < range * range`.
    const shaded = points.some(([x, y, z]) => {
      const up = 1.5 * cell * roll(), out = (1.5 * cell - up) * (roll() < 0.5 ? -1 : 1)
      return lamps.some((l) => Math.hypot(l[0] - x - out, l[1] - y - up, l[2] - z) < l[3] || Math.hypot(l[0] - x, l[1] - y, l[2] - z) < l[3])
    })
    const reached = lampReachesTile(points, lamps)
    if (shaded) assert.ok(reached, `case ${k}: a lit pixel is in a tile the day set would draw`)
    if (reached) lit++
    else unlit++
  }
  assert.ok(lit > 200 && unlit > 200, `both kinds are tried (${lit} lit, ${unlit} not)`)
  assert.equal(lampReachesTile([], [[0, 0, 0, 1e6]]), false, 'a tile of sky is never lit')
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
  // Both calls light from the hit, or from the point `LAMP_REACH_CELLS` allows for, and end where the tiles' test does.
  assert.equal(lit.match(/evalClusteredLocalLights\(select\(p, at, bwSmooth\)|retroLocalLights\(select\(p, at, bwSmooth\)/g)?.length, 2)
  assert.match(page('march-shade/surface.ts'), /at = p \+ n \* \(1\.5 \* lvInvScale\)/)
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

test('what can be read late is, so that nothing waits in registers through the longest walks', () => {
  const surface = page('march-shade/surface.ts')
  // The probes of the tree come before the surface's own numbers, and what they remember is dropped after each group.
  inOrder(surface, 'tileTrim = autotileAsk(', 'nearForget();', 'primaryWater = surfaceWater(', 'pagedUnpackSurface(pagedHit.x)', 'autotilePaint(albedo, paintKind, tileTrim)', 'nearForget();', 'var asphRough = -1.0;')
  inOrder(page('march-shade/lit-primary.ts'), 'let surface = surfaceOf(', 'nearForget();', 'evalClusteredLocalLights(')
  // The paints and the wear, after both walks over a square's lines.
  const marked = page('marks.ts')
  inOrder(marked.slice(marked.indexOf('fn marked(')), 'for (var i = first; i < last; i++)', 'for (var i = first; i < last; i++)', 'let white = ', 'let yellow = ', 'markWear(at, fr, across)')
  // The pane's share for the panes target, and the material, after the lighting.
  inOrder(page('march-shade/finish.ts'), 'paneSeen = true;', 'let lp = litPrimary(', 'let scale = g.level[hit.level].scale;', 'let m = looks.material[stuff];', 'let seenThrough = select(vec4f(0.0), vec4f(keep, first), paneSeen);')
})
