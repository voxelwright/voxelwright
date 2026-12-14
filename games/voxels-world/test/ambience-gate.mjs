// The world is not heard behind the loader or on the first view, and birdsong is a thing that comes now and then (#1271).
// The owner heard the city's beds, mostly birds, while the loading screen was still up. In Node, with the real
// `hearing()` and `environmentSound()` over a voice that only writes down what it is told.
//
//   node test/ambience-gate.mjs
import { readFileSync } from 'node:fs'
import { SET } from '../../../engine/page/sound/dsp.ts'
import { BIRDS_MOST, environmentSound } from '../../../engine/page/sound/environment.ts'
import { hearing } from '../../../engine/page/sound/world.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

globalThis.addEventListener ??= () => {}
globalThis.removeEventListener ??= () => {}

// ── The gate ────────────────────────────────────────────────────────────
const sets = new Map()
let ambience = null
const voice = {
  running: true,
  context: { currentTime: 0, state: 'running' },
  set: (which, value) => sets.set(which, value),
  play: () => true,
  listen: () => {},
  flush: () => {},
  hold: () => 0,
  release: () => {},
  hear: () => ({ gain: 1, pan: 0, lp: 20000, late: 0, far: 0 }),
  ai: new Proxy({ setAmbience: (levels) => { ambience = { ...levels } }, hasSample: () => false, hasBed: () => false, ready: Promise.resolve(false), stats: { activeBeds: [] } },
    { get: (t, k) => (k in t ? t[k] : () => {}) }),
}

let entered = false, under = false
const GRASS = 3
const ears = hearing(voice, {
  entered: () => entered,
  ground: () => 0, top: () => GRASS, paving: () => 0, rain: () => 0.2, under: () => under,
  flames: () => new Float32Array(), bodies: () => 0, hour: () => 12, making: () => false, kind: () => 0,
}, { music: false })
const run = (seconds) => { for (let i = 0; i < seconds * 10; i++) ears.frame([0, 20, 0], 0, 0.1) }
const loud = () => Object.values(ambience ?? {}).filter((v) => v > 0).length

run(5)
check(sets.get(SET.worldHush) === 1, `while loading, the world's bus is shut (hush ${sets.get(SET.worldHush)})`)
check(loud() === 0, `while loading, no ambience bed is asked for (${loud()} asked)`)
check(!sets.get(SET.rain) && !sets.get(SET.wind), `while loading, no rain or wind bed (rain ${sets.get(SET.rain)}, wind ${sets.get(SET.wind)})`)

entered = true
run(3)
check(sets.get(SET.worldHush) === 0, `once in, the world's bus is open (hush ${sets.get(SET.worldHush)})`)
check(loud() > 0 && sets.get(SET.rain) > 0, `once in, the surroundings are heard (${loud()} ambience beds, rain ${sets.get(SET.rain)})`)

entered = false
run(1)
check(sets.get(SET.worldHush) === 1 && loud() === 0, `back on the first view, it is quiet again (hush ${sets.get(SET.worldHush)}, ${loud()} beds)`)

// Left under water: the filter over the ears goes with the world, or the radio stays muffled on the first view.
entered = true; under = true
run(1)
const dived = sets.get(SET.muffle)
entered = false
run(1)
check(dived < 1000 && sets.get(SET.muffle) === 20000 && sets.get(SET.under) === 0 && sets.get(SET.cover) === 0, `back on the first view from under water, nothing muffles the radio (${dived} Hz, then ${sets.get(SET.muffle)} Hz)`)
under = false

const wiring = readFileSync(new URL('../places/sf/main/deferred-sound.ts', import.meta.url), 'utf8')
check(/entered:\s*\(\)\s*=>\s*loaderGone\s*&&\s*deps\.getFirst\(\)\?\.engaged !== false/.test(wiring), 'the page says it is in only once the loader has gone and the first view is left')

// ── The birds ───────────────────────────────────────────────────────────
// Ten minutes of a sunny day, standing: in a park, and on a street with a few trees along it.
const birds = (greenShare) => {
  let level = 0, n = 0
  const env = environmentSound({ play: () => false, ai: { setAmbience: (l) => { level = l.amb_park }, hasSample: () => false } }, {
    riding: () => false, under: () => false, afoot: () => true, kind: () => 0, rain: () => 0, paving: () => 0, hour: () => 12,
    // (Every n-th column probed is leaves, the rest is road.)
    top: () => (n++ % 16 < greenShare * 16 ? GRASS : 6),
  })
  let on = 0, most = 0, spell = 0, longest = 0, spells = 0
  const STEPS = 1200
  for (let i = 0; i < STEPS; i++) {
    env.frame([0, 0, 0], 0.5, false, false, 0, 1)
    most = Math.max(most, level)
    if (level > 0) { on++; if (!spell) spells++; spell += 0.5; longest = Math.max(longest, spell) }
    else spell = 0
  }
  return { share: on / STEPS, most, longest, spells }
}
const park = birds(1)
check(park.share > 0.05 && park.share < 0.3, `in a park the birds sing some of the time, not all of it (${(park.share * 100).toFixed(0)}% of ten minutes)`)
check(park.longest <= 17, `a spell is short (${park.longest} s at most)`)
check(park.spells <= 12, `and comes no more than about once a minute (${park.spells} in ten minutes)`)
check(park.most > 0 && park.most <= BIRDS_MOST && BIRDS_MOST <= 0.4, `and never at full (${park.most.toFixed(2)} of 1)`)
const street = birds(0.25)
check(street.share === 0, `a street with a few trees has no birdsong (${(street.share * 100).toFixed(0)}%)`)

if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nall passed')
process.exit(0)
