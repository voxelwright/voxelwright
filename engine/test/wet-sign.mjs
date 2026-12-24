// A lit sign stands in the wet road as the shop window beside it does (#2504).
// Signs are meshes drawn after the march, and the road's mirror traces the march's cells, so a neon blade over a soaked
// street had no streak: `wetLitSigns` (lamp-reflections.ts) tests their faces along the same reflected ray.
// A GPU frame of the generated town at 23:00 in the wet, the world frozen: one violet blade of the game's own size, 16 m
// ahead over the road, on and off, with ReSTIR and with the clustered lights. Only its face is given, not its light, so what
// is measured is the mirror.
//   - it draws a streak, either way. Fails before: there is nothing to give a face to;
//   - the streak is the sign's violet and has no white core;
//   - a blade turned edge on, and a board seen from behind, draw none.
//
//   node test/wet-sign.mjs   (needs a GPU turn; about 20 s)   WET_SIGN_SHOTS=<dir> saves the frames
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { shotBuffer, start } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { decodePng } from './sf-towers.mjs'

// The lift a streak needs to be seen on dark asphalt, in display levels of 255, and what counts as none: the rain alone moves
// the brightest patch by 5 to 7 from one frame to the next, and nobody sees 10.
const STREAK_MIN = 15, NONE_MAX = 10
// The least of the three channels against the most, in what the sign adds: 1 is white. The sign's own is 0.2, and the
// picture's grade and the road's grey lift it.
const WHITE_MAX = 0.6
const VIOLET = [1.5, 0.48, 2.4]

const { city, check, finish } = await start()
const shots = process.env.WET_SIGN_SHOTS
if (shots) mkdirSync(shots, { recursive: true })

try {
  const p = await city('hour=23&weather=clear&rain=0.6&people=0&at=70,18.4,407&look=90,-22', { dpr: 1, beforeGoto: mirrorPage })
  await p.waitForFunction(() => globalThis.engine?.march?.localLights && engine.pose && engine.tempo && !engine.settling, null, { timeout: 90_000 })
  await p.evaluate(async () => {
    const e = globalThis.engine
    e.tempo.rate = 0
    if (e.recorder) e.recorder.enabled = false
    const L = e.march.localLights, fin = L.finishFrame
    // The town's own lamps and signs give way, so what is measured is one sign's.
    L.addStreetLamps = () => {}
    const face = L.addSignFace
    L.addSignFace = () => {}
    L.finishFrame = function () {
      if (globalThis.__wetSign) face?.call(L, ...globalThis.__wetSign)
      return fin.call(L)
    }
    for (let i = 0; i < 90; i++) await new Promise(requestAnimationFrame)
  })
  // Only the world: the Make bar would cover the road under the lamp.
  await p.addStyleTag({ content: '*:not(canvas) { visibility: hidden !important } canvas { visibility: visible !important }' })
  const frame = async (restir, sign, name) => {
    const ran = await p.evaluate(async ({ restir, sign }) => {
      const e = globalThis.engine
      if (restir) e.off.delete('restir'); else e.off.add('restir')
      globalThis.__wetSign = sign
      // ReSTIR's own shader may still be compiling the first time it is asked for.
      for (const until = performance.now() + 30_000; e.march.restirRan !== restir && performance.now() < until;) await new Promise(requestAnimationFrame)
      for (let i = 0; i < 60; i++) await new Promise(requestAnimationFrame)
      return e.march.restirRan
    }, { restir, sign })
    const png = await shotBuffer(p, { requireCanvas: true })
    if (shots) writeFileSync(join(shots, `${restir ? 'restir' : 'clustered'}-${name}.png`), png)
    return { ...decodePng(png), ran }
  }
  // The night's shaders are compiled while the page already draws: wait until two frames running are alike.
  const same = (a, b) => { let s = 0, n = 0; for (let k = 0; k < a.data.length; k += 404) { s += Math.abs(a.data[k] - b.data[k]); n++ } return s / n }
  let was = await frame(false, null, 'off')
  for (const until = Date.now() + 60_000; Date.now() < until;) { const now = await frame(false, null, 'off'); const d = same(was, now); was = now; if (d < 0.5) break }

  const place = [860, 201, 4070], half = [4.5, 9.5]
  const SIGNS = { blade: [...place, 0, 1, ...half, ...VIOLET], edge: [...place, 1, 0, ...half, ...VIOLET], back: [...place, 0, 1, ...half, ...VIOLET, 1, 0] }
  /** What a sign adds to the road ahead: the mean of its brightest patch, 16 x 8 pixels. */
  const added = (on, off) => {
    let best = [0, 0, 0]
    for (let y = Math.round(on.h * 0.2); y < on.h * 0.9; y += 4) for (let x = Math.round(on.w * 0.44); x < on.w * 0.56; x += 4) {
      const sum = [0, 0, 0]
      for (let j = 0; j < 8; j++) for (let i = 0; i < 16; i++) {
        const k = ((y + j) * on.w + x + i) * 4
        for (let c = 0; c < 3; c++) sum[c] += (on.data[k + c] - off.data[k + c]) / 128
      }
      if (Math.max(...sum) > Math.max(...best)) best = sum
    }
    return best
  }
  for (const restir of [true, false]) {
    const way = restir ? 'ReSTIR' : 'clustered lights', off = await frame(restir, null, 'off')
    const blade = await frame(restir, SIGNS.blade, 'blade'), [r, g, b] = added(blade, off), most = Math.max(r, g, b)
    check(blade.ran === restir, `ReSTIR ${blade.ran ? 'ran' : 'did not run'} in the frame drawn by ${way}`)
    check(most >= STREAK_MIN, `${way}: the blade's streak lifts the road by ${[r, g, b].map((v) => v.toFixed(0)).join(', ')} (red, green, blue; one of them at least ${STREAK_MIN})`)
    check(b > r && r > g && Math.min(r, g, b) <= WHITE_MAX * most, `${way}: and it is violet, not white (least against most ${(Math.min(r, g, b) / Math.max(1, most)).toFixed(2)}, at most ${WHITE_MAX})`)
    if (restir) continue
    for (const [name, what] of [['edge', 'a blade edge on'], ['back', 'a board from behind']]) {
      const none = Math.max(...added(await frame(restir, SIGNS[name], name), off))
      check(none <= NONE_MAX, `${what} draws no streak (${none.toFixed(1)} levels, at most ${NONE_MAX})`)
    }
  }
} catch (e) {
  check(false, `wet-sign: ${e.message}`)
}
await finish('wet-sign')
