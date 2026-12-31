// The sky of a storm at dusk (#2591): steel blue overhead, paler and bluer where it meets the roofs, and the towers that
// stand back in it take the same tone (page/march/wgsl-lib.ts `stormSky`). It was one flat dark violet-grey, against which
// the town had no outline. Read from the shader, no GPU:
//   - overhead red is taken out and blue put in; by the roofs it is at least half as bright again, and still bluer than red;
//   - it falls from one to the other within the third of the sky a driver sees, with no step;
//   - a dry sky, and any sky by day, is left as it was;
//   - the sky and the air in front of the far town are toned by the one function, so no tower is cut out against it.
//
//   node test/storm-sky.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { AIR } from '../page/march/wgsl-lib.ts'
import { STORM_SKY_FALL, STORM_SKY_HIGH, STORM_SKY_LOW } from '../page/style.ts'

const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
const at = (up) => STORM_SKY_HIGH.map((h, i) => h + (STORM_SKY_LOW[i] - h) * Math.exp(-STORM_SKY_FALL * up))
assert.ok(at(1)[0] < 1 && at(1)[2] / at(1)[0] > 1.4, `overhead is bluer than the plain sky: ${at(1).map((v) => v.toFixed(2))}`)
assert.ok(at(0)[2] / at(0)[0] > 1.4, `so is the sky at the roofs: ${at(0).map((v) => v.toFixed(2))}`)
assert.ok(lum(at(0)) > 1.5 * lum(at(1)), 'and it is paler there')
assert.ok(lum(at(0.33)) < lum(at(1)) + 0.3 * (lum(at(0)) - lum(at(1))), 'a third of the way up most of that is gone')
for (let up = 0; up < 1; up += 0.01) assert.ok(lum(at(up)) >= lum(at(up + 0.01)), `never paler higher up (${up.toFixed(2)})`)
const body = AIR.match(/fn stormSky\(up: f32\) -> vec3f \{([\s\S]*?)\n\}/)?.[1]
assert.ok(body, 'the shader has the storm\'s tone')
assert.match(body, /return mix\(vec3f\(1\.0\), [\s\S]*, g\.weather\.x \* clamp\(1\.0 - g\.day \/ 0\.35, 0\.0, 1\.0\)\);/, 'nothing of it in a dry sky, or by day')
assert.match(AIR, /fn hazeColour\([^\n]*\* stormSky\(rd\.y\)/, 'the air before the far town has it')
assert.match(readFileSync(new URL('../page/march-shade/sun-sky.ts', import.meta.url), 'utf8'), /shape \* stormSky\(rd\.y\)/, 'and the sky behind it')
console.log('storm-sky: ok')
