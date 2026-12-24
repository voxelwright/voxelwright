// A lamp over a wet road is a streak, not a white sheet, whichever way the frame's lights are summed (#2504).
// A GPU frame of the generated town at 23:00 in the wet: the world frozen and one white lamp at a car's bumper height, 6 m
// ahead and shining at the eye, on and off, drawn by ReSTIR and by the clustered lights. A frame that runs late sheds ReSTIR
// (the governor's `restirOff`), and the Medium and Low presets never have it, so both are what a player sees. Only the
// road in front of the lamp counts. The clustered path gave the lamp's highlight the film's roughness and then added
// the film's gleam (`wetLightSheen`) again: the road went white.
//   - the brightest patch of road under the lamp stays well short of white, either way;
//   - both ways draw it about as bright, or the road flashes each time ReSTIR is shed. Both fail before, for the clustered
//     lights (180 levels up where ReSTIR gives 57), and pass after;
//   - the lamp still draws its streak on the road, either way.
//
//   node test/wet-lamp.mjs   (needs a GPU turn; about 15 s)   WET_LAMP_SHOTS=<dir> saves the frames
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { shotBuffer, start } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { decodePng } from './sf-towers.mjs'

// How far one car lamp may lift a patch of dark wet asphalt, in display levels of 255. The road is at about 40 there: 100 up is
// a bright gleam, the grey of lit pavement; 180 up reads as white.
const GLARE_MAX = 100
// The brighter of the two ways against the other. Twice as bright is a flash nobody misses.
const APART_MAX = 2
// The lift a streak needs to be seen on dark asphalt.
const STREAK_MIN = 15

const { city, check, finish } = await start()
const shots = process.env.WET_LAMP_SHOTS
if (shots) mkdirSync(shots, { recursive: true })

try {
  const p = await city('hour=23&weather=clear&rain=0.6&people=0&at=70,18.4,407&look=90,-22', { dpr: 1, beforeGoto: mirrorPage })
  await p.waitForFunction(() => globalThis.engine?.march?.localLights && engine.pose && engine.tempo && !engine.settling, null, { timeout: 90_000 })
  await p.evaluate(async () => {
    const e = globalThis.engine
    e.tempo.rate = 0
    if (e.recorder) e.recorder.enabled = false
    const L = e.march.localLights, fin = L.finishFrame
    // The town's own lamps give way to the one lamp, so what is measured is one light's.
    L.addStreetLamps = () => {}
    L.finishFrame = function () {
      if (globalThis.__wetLamp) L.addSpot(760, 172, 4070, -1, -0.22, 0, 0.9, 0.9, 0.88, 126, 43, 0.14, 0.72, 0.25, 0, 1.05, 60)
      return fin.call(L)
    }
    for (let i = 0; i < 90; i++) await new Promise(requestAnimationFrame)
  })
  // Only the world: the Make bar would cover the road under the lamp.
  await p.addStyleTag({ content: '*:not(canvas) { visibility: hidden !important } canvas { visibility: visible !important }' })
  const frame = async (restir, on) => {
    const ran = await p.evaluate(async ({ restir, on }) => {
      const e = globalThis.engine
      if (restir) e.off.delete('restir'); else e.off.add('restir')
      globalThis.__wetLamp = on
      // ReSTIR's own shader may still be compiling the first time it is asked for.
      for (const until = performance.now() + 30_000; e.march.restirRan !== restir && performance.now() < until;) await new Promise(requestAnimationFrame)
      for (let i = 0; i < 60; i++) await new Promise(requestAnimationFrame)
      return e.march.restirRan
    }, { restir, on })
    const png = await shotBuffer(p, { requireCanvas: true })
    if (shots) writeFileSync(join(shots, `${restir ? 'restir' : 'clustered'}-${on ? 'on' : 'off'}.png`), png)
    return { ...decodePng(png), ran }
  }
  const at = (f, x, y) => { const k = (y * f.w + x) * 4; return [f.data[k], f.data[k + 1], f.data[k + 2]] }
  const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  /** How far the lamp lifts the middle of the road, at the height where it does so most: tells when the night shader is in. */
  const shown = (on, off) => {
    const strip = (f, y) => { let s = 0; for (let i = -8; i < 8; i++) s += lum(at(f, Math.round(f.w / 2) + i, y)); return s / 16 }
    let most = 0
    for (let y = Math.round(on.h * 0.42); y < on.h * 0.95; y += 8) most = Math.max(most, strip(on, y) - strip(off, y))
    return most
  }
  // The night shader is compiled while the page already draws: wait until the lamp shows, or a cold start measures no lamp.
  const unlit = await frame(false, false)
  for (const until = Date.now() + 60_000; shown(await frame(false, true), unlit) < 10 && Date.now() < until;);

  // The road in front of the lamp, up and down the middle of the frame. The camera stands still, so a few picks say that it
  // is asphalt (a pick waits for the card: one for every patch took half a minute) and the pictures say the rest.
  const road = []
  const peaks = {}
  for (const restir of [true, false]) {
    const off = await frame(restir, false), on = await frame(restir, true), name = restir ? 'ReSTIR' : 'clustered lights'
    if (!road.length) {
      const { w: W, h: H } = on, box = { x0: Math.round(W * 0.43), x1: Math.round(W * 0.57), y0: Math.round(H * 0.42), y1: Math.round(H * 0.95) }
      for (let y = box.y0; y < box.y1; y += 8) for (let x = box.x0; x < box.x1; x += 8) road.push([x, y])
      const kinds = await p.evaluate(async ({ W, H, box }) => {
        const out = []
        for (let j = 0; j < 8; j++) for (let i = 0; i < 5; i++) {
          const x = box.x0 + (box.x1 - box.x0) * (i + 0.5) / 5, y = box.y0 + (box.y1 - box.y0) * (j + 0.5) / 8
          out.push((await globalThis.engine.march.pickDrawn(x / W, y / H))?.material)
        }
        return out
      }, { W, H, box })
      const asphalt = kinds.filter((k) => k === 6).length
      check(asphalt >= 0.9 * kinds.length, `${asphalt} of ${kinds.length} spots in the measured box are asphalt (at least nine in ten)`)
    }
    // How far the lamp lifts a patch of 5 x 5 pixels, so neither a raindrop nor the asphalt's grain counts.
    const lift = ([x, y]) => {
      let s = 0
      for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) s += lum(at(on, x + i, y + j)) - lum(at(off, x + i, y + j))
      return s / 25
    }
    const peak = peaks[name] = Math.max(...road.map(lift))
    check(on.ran === restir, `ReSTIR ${on.ran ? 'ran' : 'did not run'} in the frame drawn by ${name}`)
    check(peak <= GLARE_MAX, `${name}: one lamp lifts the brightest patch of wet road by ${peak.toFixed(1)} levels (at most ${GLARE_MAX})`)
    check(peak >= STREAK_MIN, `${name}: and its streak still shows (at least ${STREAK_MIN})`)
  }
  const [a, b] = Object.values(peaks), apart = Math.max(a, b) / Math.max(1, Math.min(a, b))
  check(apart <= APART_MAX, `the two ways are ${apart.toFixed(2)} times apart (at most ${APART_MAX}): the road does not flash when ReSTIR is shed`)
} catch (e) {
  check(false, `wet-lamp: ${e.message}`)
}
await finish('wet-lamp')
