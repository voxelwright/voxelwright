// The player's body read off the picture (#2498): stood in the city and drawn by the real renderer at noon and at night
// under a street lamp, one portrait and one full figure each. The bounds are what a person sees, not what the last frame had:
//   - at noon a cheek is skin: neither burnt nor black, red over green over blue, with a lit side and a shaded side
//   - his hair is hair-dark against that cheek and no black hole; the jacket keeps its dye
//   - at night his face can still be read, and he does not glow in the street he stands in
//
//   node test/character-look.mjs [--out dir] [--pack player-one]
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { arg, shotBuffer, start, still } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'
import { decodePng } from './sf-towers.mjs'

const out = arg('out', join(tmpdir(), `character-look-${Date.now()}`)), pack = arg('pack', 'player-one')
mkdirSync(out, { recursive: true })
const { city, check, failures, finish } = await start()

const lin = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
/** The linear colours in a box given in fractions of the frame, and what is asked of them. */
const box = (img, [x0, y0, x1, y1]) => {
  const rgb = [[], [], []], luma = []
  let burnt = 0
  for (let y = Math.round(y0 * img.h); y < y1 * img.h; y += 2) for (let x = Math.round(x0 * img.w); x < x1 * img.w; x += 2) {
    const o = (y * img.w + x) * 4, c = [0, 1, 2].map((k) => lin(img.data[o + k]))
    c.forEach((v, k) => rgb[k].push(v)); luma.push(0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2])
    if (Math.max(img.data[o], img.data[o + 1], img.data[o + 2]) >= 252) burnt++
  }
  const at = (list, q) => [...list].sort((a, b) => a - b)[Math.floor(q * (list.length - 1))]
  return { rgb: rgb.map((l) => at(l, 0.5)), mid: at(luma, 0.5), low: at(luma, 0.08), high: at(luma, 0.92), burnt: burnt / luma.length }
}
const say = (n) => n.toFixed(3)

try {
  const page = await city('quality=ultra&scale=1&fire=0&people=0&rest=0&vol_clouds=0', { size: [1280, 720], dpr: 1, beforeGoto: (p) => mirrorPage(p.context()) })
  await page.waitForFunction(() => typeof globalThis.engine?.ground === 'function' && !!globalThis.engine.avatar)
  await page.evaluate(() => { const e = globalThis.engine; e.hour = 13.5; e.pose.x = 76; e.pose.z = 408.3; e.pose.y = e.ground(76, 408.3) + 1.7; e.pose.yaw = Math.PI / 2; e.pose.pitch = 0 })
  await still(page)
  await page.evaluate(async (pack) => {
    const e = globalThis.engine, v = e.view(), x = v.eye[0] + v.forward[0] * 45, z = v.eye[2] + v.forward[2] * 45
    await e.avatar.setNpc(2498, `/characters/${pack}.chr?shipped=1`)
    globalThis.who = { seed: 2498, at: [x, e.feet(x, z), z], yaw: 0, walking: 0, running: 0, pace: 0 }
    e.folk.from.push(() => [globalThis.who])
  }, pack)
  await page.waitForFunction(() => globalThis.engine.avatar.status().drawnInstances >= 1, null, { timeout: 60_000 })
  // The boxes below read the picture, not the toolbar over it.
  await page.addStyleTag({ content: 'body > *:not(canvas), body > * *:not(canvas) { visibility: hidden !important }' })
  /** Round him by `turn`, `far` cells off, looking from `up` at `aim` cells above his feet through a lens of `lens` degrees. */
  const shot = async (name, hour, turn, far, up, aim, lens) => {
    await page.evaluate(([hour, turn, far, up, aim, lens]) => {
      const e = globalThis.engine, p = globalThis.who.at, x = p[0] + Math.sin(turn) * far, z = p[2] - Math.cos(turn) * far
      e.hour = hour
      e.pose.x = x / 10; e.pose.z = z / 10; e.pose.y = (p[1] + up) / 10
      e.pose.yaw = Math.atan2(p[0] - x, z - p[2]); e.pose.pitch = Math.atan2(aim - up, far)
      e.film.lens = { p: [x / 10, (p[1] + up) / 10, z / 10], yaw: e.pose.yaw, pitch: e.pose.pitch, fov: lens }
    }, [hour, turn, far, up, aim, lens])
    await page.evaluate(async () => { for (let i = 0; i < 40; i++) await new Promise(requestAnimationFrame) })
    await still(page)
    const png = await shotBuffer(page, { requireCanvas: true })
    writeFileSync(join(out, `${name}.png`), png)
    return decodePng(png)
  }
  const FACE = [30, 16, 15.7, 6.2], BODY = [34, 10, 8.8, 32]
  // Where things are in the portrait: his right cheek, the hair over his brow, the front panel of the jacket.
  const CHEEK = [0.395, 0.30, 0.455, 0.43], HEAD = [0.40, 0.14, 0.58, 0.50], HAIR = [0.36, 0.0, 0.58, 0.035], CHEST = [0.33, 0.90, 0.37, 0.98]
  const day = await shot('face', 13.5, 0.15, ...FACE)
  await shot('body', 13.5, 0.15, ...BODY)
  const cheek = box(day, CHEEK), head = box(day, HEAD), hair = box(day, HAIR), chest = box(day, CHEST)
  check(cheek.mid > 0.10 && cheek.mid < 0.62 && head.burnt < 0.01, `at noon his cheek reads ${say(cheek.mid)} of white (0.10 to 0.62) and ${(head.burnt * 100).toFixed(1)}% of the face is burnt out (under 1%)`)
  const [r, g, b] = cheek.rgb
  check(r > g * 1.15 && g > b * 1.1 && r < g * 3, `it is skin: red ${say(r)} over green ${say(g)} over blue ${say(b)}`)
  check(head.high > head.low * 2.5, `light gives the face its form: ${say(head.high)} on its bright side against ${say(head.low)} in its hollows (2.5 times or more)`)
  check(hair.mid < cheek.mid * 0.3 && hair.high > 0.004, `the hair is dark against it (${say(hair.mid)}, under 0.3 of the cheek) and no hole (its bright strands ${say(hair.high)})`)
  check(chest.rgb[1] > chest.rgb[0] * 1.8 && chest.rgb[2] > chest.rgb[0] * 1.8, `the jacket keeps its teal: ${chest.rgb.map(say).join(', ')}`)
  // At night, by the lamp the light check stands people at (character-light.mjs `lamp`).
  await page.evaluate(() => { const e = globalThis.engine, x = 700, z = 4083; globalThis.who.at = [x, e.feet(x, z), z] })
  const night = await shot('night-face', 22, 0.15, ...FACE), street = await shot('night-body', 22, 0.15, ...BODY)
  const dark = box(night, CHEEK), face = box(night, HEAD), ground = box(street, [0.1, 0.9, 0.35, 0.98])
  check(dark.mid > 0.008 && face.high > face.low * 1.8, `at night his face can be read: the cheek ${say(dark.mid)} (0.008 or more), ${say(face.high)} against ${say(face.low)} across the face`)
  check(dark.high < 4 * Math.max(ground.mid, 0.02) + 0.03, `and it does not glow: ${say(dark.high)} beside a street of ${say(ground.mid)}`)
  // No frame reaches the copy in a hundredth of a millisecond: the camera says so, and does not hand over an older picture.
  const late = await shotBuffer(page, { requireCanvas: true, within: 0.01 }).then(() => '', (e) => String(e.message))
  check(/no new frame/.test(late), `a picture that did not come in time is refused${late ? '' : ', but an older one was handed over'}`)
  const error = await page.evaluate(() => globalThis.engine.avatar.status().lastError)
  check(!error, `the body is drawn without an error${error ? `: ${error}` : ''}`)
} catch (e) {
  failures.push(String(e.stack ?? e))
}
console.log(`  frames in ${out}`)
await finish('character-look')
