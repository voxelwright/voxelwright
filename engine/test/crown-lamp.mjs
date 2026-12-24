// A tree under a street lamp is a tree, not a lantern (#2504).
// A GPU frame of the generated town at 23:00: one tree on open ground, the world frozen, and one street lamp of the
// game's own kind (`addStreetLamps`, at full night) put beside the crown, on and off. Only leaves and only ground count:
// each sampled pixel is asked what the frame drew there (`march.pickDrawn`).
//   - with the lamp on, the crown stays darker than the ground the lamp lights. Lit as a solid wall of its own paint a crown
//     took all of a near lamp's light and was the brightest thing in a night street. Fails before, passes after;
//   - the lamp still shows on the crown: it lifts the leaves, or the tree would look cut out of the lit street.
//
//   node test/crown-lamp.mjs   (needs a GPU turn; about 30 s)   CROWN_LAMP_SHOTS=<dir> saves the frames
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { shotBuffer, start } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { decodePng } from './sf-towers.mjs'

const LEAF = 13
// The crown's bright end against the lit ground's, in display levels (ratio of p90s).
const CROWN_MAX = 0.8
// How much the lamp has to lift the crown's bright end, in levels of 255.
const LIFT_MIN = 4
/** The tree's trunk, and the lamp's head: 3.5 m to the eye's side of it and 6.5 m up (cells). */
const TREE = [1050, 165, 4200], LAMP = [TREE[0] - 35, TREE[1] + 65, TREE[2]]

const { city, check, finish } = await start()
const shots = process.env.CROWN_LAMP_SHOTS
if (shots) mkdirSync(shots, { recursive: true })

try {
  const p = await city('hour=23&weather=clear&people=0&at=92,19.5,420&look=90,-6', { dpr: 1, beforeGoto: mirrorPage })
  await p.waitForFunction(() => globalThis.engine?.march?.localLights && engine.pose && engine.tempo && !engine.settling, null, { timeout: 90_000 })
  await p.evaluate(async (lamp) => {
    const e = globalThis.engine
    e.tempo.rate = 0
    if (e.recorder) e.recorder.enabled = false
    // The town's own lamps give way to the one lamp, so what is measured is one light's.
    const L = e.march.localLights, add = L.addStreetLamps, fin = L.finishFrame
    L.addStreetLamps = () => {}
    L.finishFrame = function () {
      if (globalThis.__crownLamp) add.call(L, lamp, 3, 1)
      return fin.call(L)
    }
    for (let i = 0; i < 90; i++) await new Promise(requestAnimationFrame)
  }, LAMP)

  const frame = async (on) => {
    await p.evaluate(async (on) => {
      globalThis.__crownLamp = on
      for (let i = 0; i < 60; i++) await new Promise(requestAnimationFrame)
    }, on)
    const png = await shotBuffer(p, { requireCanvas: true })
    if (shots) writeFileSync(join(shots, `lamp-${on ? 'on' : 'off'}.png`), png)
    return decodePng(png)
  }

  /** A pixel's luminance in display levels, the mean of 3 x 3. */
  const lum = (f, [x, y]) => {
    let s = 0
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const k = ((y + dy) * f.w + x + dx) * 4
      s += 0.2126 * f.data[k] + 0.7152 * f.data[k + 1] + 0.0722 * f.data[k + 2]
    }
    return s / 9
  }
  // The night shader (lamps, lit windows) is compiled while the page already draws: wait until the lamp shows on the ground
  // below it, or a cold start would measure a street without lamps.
  const under = (f) => lum(f, [Math.round(f.w * 0.5), Math.round(f.h * 0.75)])
  const unlit = under(await frame(false))
  let on = await frame(true)
  for (const until = Date.now() + 60_000; under(on) < unlit + 20 && Date.now() < until;) on = await frame(true)
  const off = await frame(false)
  on = await frame(true)
  const { w: W, h: H } = on

  // (A pick waits for the card, about 24 ms: at every tenth pixel they took minutes beside another check.)
  const STEP = 14
  const samples = await p.evaluate(async ({ W, H, STEP }) => {
    const out = []
    for (let y = STEP; y < H - STEP; y += STEP) for (let x = Math.round(W * 0.25); x < W * 0.75; x += STEP) {
      const hit = await globalThis.engine.march.pickDrawn((x + 0.5) / W, (y + 0.5) / H)
      if (hit && hit.t < 260) out.push([x, y, hit.material])
    }
    return out
  }, { W, H, STEP })
  const p90 = (xs) => xs.length ? xs.sort((a, b) => a - b)[Math.floor(0.9 * (xs.length - 1))] : 0
  const leaves = samples.filter((s) => s[2] === LEAF), ground = samples.filter((s) => s[2] !== LEAF && s[1] > H / 2)
  const crownOn = p90(leaves.map((s) => lum(on, s))), crownOff = p90(leaves.map((s) => lum(off, s)))
  const groundOn = p90(ground.map((s) => lum(on, s))), groundOff = p90(ground.map((s) => lum(off, s)))
  console.log(`  ${leaves.length} leaf and ${ground.length} ground samples; p90 with the lamp off and on: crown ${crownOff.toFixed(1)} -> ${crownOn.toFixed(1)}, ground ${groundOff.toFixed(1)} -> ${groundOn.toFixed(1)}`)

  check(leaves.length >= 30 && ground.length >= 200, `the frame shows ${leaves.length} leaf samples (at least 30) and ${ground.length} ground samples (at least 200)`)
  check(groundOn >= groundOff + 20, `the lamp lights the ground by ${(groundOn - groundOff).toFixed(1)} levels (at least 20): the lamp is really on`)
  check(crownOn <= CROWN_MAX * groundOn, `the lit crown is ${(crownOn / groundOn).toFixed(2)} of the lit ground (at most ${CROWN_MAX}): a tree does not outshine the street`)
  check(crownOn >= crownOff + LIFT_MIN, `the lamp lifts the crown by ${(crownOn - crownOff).toFixed(1)} levels (at least ${LIFT_MIN}): it still shows on the leaves`)
} catch (e) {
  check(false, `crown-lamp: ${e.message}`)
}
await finish('crown-lamp')
