// A car's beam reads as light at night, and the moon does not draw hard edges across lit streets (#948).
// A GPU frame of the city at 23:00 from a fixed camera above a road, the world frozen, one car's head lamps added to
// the frame's lights (the same `addVehicle` the street calls for its traffic), and the moon's light switched by its
// own setter, so each difference below is one light's and nothing else's. Only asphalt counts: each sampled pixel is
// asked what the frame drew there (`march.pickDrawn`, material 6), so walls, pavements and lines never enter.
//   - the moon's rise on open asphalt (moon on minus moon off, beams off) is small. That rise is exactly the step a
//     building's moon shadow draws on the road, so it bounds the hard edge. Before #948 it was about 17 levels (blue-grey
//     asphalt against the lamps' brown, brighter than a street lamp); after, about 6. Fails before, passes after;
//   - the beam's pool (beam on minus beam off, moon on) lifts the asphalt it falls on, at the pool's peak (the brightest 3 %
//     of sampled asphalt), at least three times the moon's step, so a beam reads where the moon falls.
//
//   node test/beam-pool.mjs   (needs a GPU turn; about 30 s)   BEAM_POOL_SHOTS=<dir> saves the frames
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { start } from './kit.mjs'
import { decodePng } from './sf-towers.mjs'

// Between the step after #948 (5.7 to 6.0) and the one before (16.9).
const MOON_STEP_MAX = 10
const { city, check, finish } = await start()
const shots = process.env.BEAM_POOL_SHOTS
if (shots) mkdirSync(shots, { recursive: true })

try {
  // Above a road in the generated town, looking along it; the car stands on the road ahead, its beam pointing away.
  const p = await city('hour=23&weather=clear&people=0&at=70,27.4,407&look=80,-30', { dpr: 1 })
  await p.waitForFunction(() => globalThis.engine?.march?.localLights && engine.pose && !engine.settling, null, { timeout: 90_000 })
  await p.evaluate(async () => {
    const e = globalThis.engine
    e.tempo.rate = 0
    if (e.recorder) e.recorder.enabled = false
    const L = e.march.localLights
    const fin = L.finishFrame
    // The car is added as the frame closes, after the street (none in this town) and the lamps have been added.
    L.finishFrame = function () {
      const b = globalThis.__beamPool
      if (b) {
        const ch = Math.cos(b.h), sh = Math.sin(b.h)
        L.addVehicle(b.x, b.y, b.z, ch, 0, sh, -sh, 0, ch, 0, 1, 0, 23, 9.2, 16, 1, 0, 0, 0, 0, false, undefined, null)
      }
      return fin.call(L)
    }
    globalThis.__wholeMoon = e.march.moon
    for (let i = 0; i < 90; i++) await new Promise(requestAnimationFrame)
  })

  // Only the world: the HUD is hidden so a screenshot is the canvas as drawn (a WebGPU canvas read back by drawImage can
  // come back black between presents).
  await p.addStyleTag({ content: '*:not(canvas) { visibility: hidden !important } canvas { visibility: visible !important }' })
  /** The frame once the temporal filter has settled on the state given: { w, h, data } RGBA, 8 bits. */
  const frame = async (name, { beam, moon }) => {
    await p.evaluate(async ({ beam, moon }) => {
      const e = globalThis.engine
      // The car stands in the road's right lane 10 m ahead of the eye (cells), heading down the road away from it.
      globalThis.__beamPool = beam ? { x: 800, y: 166, z: 4062, h: 0 } : null
      e.march.moon = { ...globalThis.__wholeMoon, light: moon ? globalThis.__wholeMoon.light : 0 }
      for (let i = 0; i < 40; i++) await new Promise(requestAnimationFrame)
    }, { beam, moon })
    const png = await p.screenshot({ type: 'png' })
    if (shots) writeFileSync(join(shots, `${name}.png`), png)
    const { w, h, data } = decodePng(png)
    return { width: w, height: h, data }
  }

  const dark = await frame('moon-off-beam-off', { beam: false, moon: false })
  const moonOnly = await frame('moon-on-beam-off', { beam: false, moon: true })
  const both = await frame('moon-on-beam-on', { beam: true, moon: true })
  const { width: W, height: H } = moonOnly
  const lum = (f, i) => 0.2126 * f.data[i] + 0.7152 * f.data[i + 1] + 0.0722 * f.data[i + 2]
  const pct = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0 }

  // Asphalt only, picked by what the frame itself drew there: the engine's own visibility readback (`pickDrawn`) says
  // what surface each sampled pixel shows (material 6 is asphalt), so a wall, a pavement or a painted line never counts,
  // whatever the box or the car's pose. Sampled on a grid over the lower road half of the frame (1280 x 720 at dpr 1).
  const STEP = 16
  const samples = await p.evaluate(async ({ W, H, STEP }) => {
    const out = []
    for (let y = Math.round(H * 0.3); y < Math.round(H * 0.88); y += STEP) for (let x = Math.round(W * 0.2); x < Math.round(W * 0.95); x += STEP) {
      const hit = await globalThis.engine.march.pickDrawn((x + 0.5) / W, (y + 0.5) / H)
      if (hit && hit.material === 6) out.push([x, y])
    }
    return out
  }, { W, H, STEP })
  // A pixel's difference between two frames, box-blurred over 5 x 5 px so the asphalt's own grain (which the light
  // multiplies) does not count; every sample's window stays inside the frame by the grid's margins.
  const rise = (a, b, [x, y]) => {
    let s = 0
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const k = ((y + dy) * W + x + dx) * 4; s += lum(a, k) - lum(b, k) }
    return s / 25
  }

  // The moon's rise on asphalt: moonlit asphalt against shadowed asphalt (which the moon does not reach) is exactly the
  // step a building's moon shadow draws on a road, so the bright end of this is that step. Beams are off.
  const moonRise = samples.map((s) => rise(moonOnly, dark, s))
  const moonStep = pct(moonRise, 0.9)
  // The beam's rise on the same asphalt, moon already on: the road in front of the car.
  const beamRise = samples.map((s) => rise(both, moonOnly, s))
  const beamPeak = pct(beamRise, 0.97)
  const lit = beamRise.filter((r) => r > 6).length
  console.log(`  asphalt samples ${samples.length}; moon step (p90 of moon-on minus moon-off) ${moonStep.toFixed(1)}; beam rise peak (p97 of asphalt samples) ${beamPeak.toFixed(1)} (max ${Math.max(...beamRise).toFixed(1)}), moon p50 ${pct(moonRise, 0.5).toFixed(1)} p98 ${pct(moonRise, 0.98).toFixed(1)}, ${lit} samples lifted by over 6`)

  check(samples.length >= 150, `the frame shows ${samples.length} asphalt samples (at least 150): the measure reads road, not walls`)
  check(moonStep <= MOON_STEP_MAX, `the moon lifts open asphalt by ${moonStep.toFixed(1)} levels (p90, at most ${MOON_STEP_MAX}): a building's moon shadow draws no hard edge across a lit street`)
  check(lit >= 8, `the beam lifts ${lit} asphalt samples by over 6 levels (at least 8)`)
  check(beamPeak >= 3 * Math.max(moonStep, 1), `the beam's peak rise on asphalt (p97, ${beamPeak.toFixed(1)}) is at least 3x the moon's step (${moonStep.toFixed(1)}): the beam reads where the moon falls`)
} catch (e) {
  check(false, `beam-pool: ${e.message}`)
}
await finish('beam-pool')
