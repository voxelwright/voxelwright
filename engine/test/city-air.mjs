// The air over the town (#2591): how far the aerial table is asked for a face so far off (page/march-shade-wgsl.ts
// `cityAirKm`) and what colour a town's haze has. A clean day's air left the end of a street as crisp as its start, as did
// twice as much of it; nine times, as blue as the table has it, painted downtown sky blue. Read from the shader, no GPU:
//   - a street's end asks for 3 to 6 times its real distance at 300 and 500 m, and 3 to 5 times at a kilometre;
//   - the hills over the bay (20 km and more) ask for at most an eighth more than their own, so they are not lost;
//   - further is never less air, or a tower would stand out before a nearer house;
//   - the added haze is greyed most near by and hardly at 20 km;
//   - cells, fitted signs and the distant city all ask through the one function, so nothing changes tone at a handover.
//
//   node test/city-air.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { SURFACE_AIR_WGSL } from '../page/march-shade-wgsl.ts'

const read = (what, body) => { assert.ok(body && /^[\d\s.()+*\-/a-z]+$/.test(body), `the shader says ${what}: ${body}`); return new Function('km', `const exp = Math.exp; return ${body}`) }
const air = read('how far it asks', SURFACE_AIR_WGSL.match(/fn cityAirKm\(km: f32\) -> f32 \{ return ([^;]+);/)?.[1])
const grey = read('how grey the haze is', SURFACE_AIR_WGSL.match(/0\.0722\)\)\), ([\d.]+ \* exp\(-[\d.]+ \* km\))\)/)?.[1])
for (const [km, least, most] of [[0.3, 3, 6], [0.5, 3, 6], [1, 3, 5]]) assert.ok(air(km) >= least * km && air(km) <= most * km, `${km} km asks for ${air(km).toFixed(2)} km`)
for (const km of [20, 32]) assert.ok(air(km) >= km && air(km) <= 1.125 * km, `${km} km asks for ${air(km).toFixed(2)} km`)
for (let km = 0, was = -1; km < 40; km += 0.05) { assert.ok(air(km) > was, `no less air at ${km.toFixed(2)} km`); was = air(km) }
assert.ok(grey(0.5) >= 0.5 && grey(0.5) <= 0.8 && grey(20) <= 0.05, `grey at the end of a street ${grey(0.5).toFixed(2)}, over the bay ${grey(20).toFixed(2)}`)
assert.equal(SURFACE_AIR_WGSL.match(/sampleAerialPerspective\(/g)?.length, 1, 'every reading of the table goes through it')
const text = (f) => readFileSync(new URL(`../page/${f}`, import.meta.url), 'utf8')
for (const f of ['far.ts', 'storefront-signs.ts', 'march-shade.ts']) assert.match(text(f), /\$\{SURFACE_AIR_WGSL\}/, `${f} takes the same air`)
console.log('city-air: ok')
