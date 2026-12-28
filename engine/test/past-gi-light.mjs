#!/usr/bin/env node
// Walls keep their light past the reach of the voxel GI (#2580).
//
//   node engine/test/past-gi-light.mjs [--out <folder>] [--without]
//
// The voxel GI lights what is nearer than about 390 m. Past it a wall in shade had only the sky model, a third to a half as
// bright and blue, so a city seen from a hill went dark at a line. `openAir` (march/wgsl-lib.ts) gives it the light GI finds
// in the open. This looks at the same rows of houses, walls in shade, from inside GI's reach and from past it, the lens
// drawn in so that they are as large on the picture, and holds the two pictures against each other, by the hour.
// `--without` leaves the open air's light out, as it was: the check then fails.
import { join } from 'node:path'
import { arg, realmShot, shotBuffer, start, still } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'

const out = arg('out', null), without = process.argv.includes('--without')
const { city, check, failures, finish } = await start()

/** What is looked at (metres), and how far off the eye stands: inside GI's whole weight (320 m), and past its last (390 m). */
const AT = { x: 330, z: 760 }
const NEAR = 250, FAR = 460, UP = 60, LENS = 14
/** The picture's middle, a share of it. */
const BOX = [0.2, 0.3, 0.8, 0.7]

/** The middle colour (linear) of the box's pixels. */
const middle = async (page) => {
  const png = (await shotBuffer(page)).toString('base64')
  return page.evaluate(async ([png, box]) => {
    const picture = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob())
    const w = picture.width, h = picture.height, paper = new OffscreenCanvas(w, h).getContext('2d')
    paper.drawImage(picture, 0, 0)
    const x = Math.floor(box[0] * w), y = Math.floor(box[1] * h)
    const d = paper.getImageData(x, y, Math.ceil((box[2] - box[0]) * w), Math.ceil((box[3] - box[1]) * h)).data
    const linear = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
    return [0, 1, 2].map((c) => { const all = new Float32Array(d.length / 4); for (let i = 0; i < all.length; i++) all[i] = linear(d[4 * i + c]); return all.sort()[all.length >> 1] })
  }, [png, BOX])
}

try {
  const page = await city('fire=0&gi=1', { size: [1280, 720], dpr: 1, beforeGoto: mirrorPage })
  await page.waitForFunction(() => { const e = globalThis.engine; return e?.gi && e.sunRoom && e.march }, null, { timeout: 90000 })
  await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over, #realm, #boards { display: none }' })
  await page.evaluate(() => { const e = globalThis.engine; e.sunRoom.fixed = 16; e.rain = 0; e.march.fog = 0; e.scale = 1; e.gi.enabled = true; e.resting = false })
  // (The air between is left out: it veils the farther picture in blue, which is no light on a wall.)
  await page.evaluate((without) => globalThis.engine.march.reshade((code) => {
    const cut = code.replace('const SHADE_CUT: u32 = 0u;', 'const SHADE_CUT: u32 = 128u;')
    return without ? cut.replaceAll('if (pastGi > 0.0)', 'if (false)') : cut
  }), without)
  for (const hour of [0, 9, 14]) {
    const seen = []
    // (The first look of a page is thrown away: GI has not filled its box yet.)
    const first = hour === 0
    for (const off of first ? [NEAR] : [NEAR, FAR]) {
      await page.evaluate(([at, off, up, lens, hour]) => {
        const e = globalThis.engine, y = e.ground(at.x, at.z)
        e.hour = hour
        e.fov = lens
        Object.assign(e.pose, { x: at.x, y: y + up, z: at.z - Math.sqrt(off * off - up * up), yaw: Math.PI, pitch: -Math.asin((up - 5) / off) })
      }, [AT, off, UP * off / NEAR, 2 * Math.atan(Math.tan(LENS * Math.PI / 360) * NEAR / off) * 180 / Math.PI, first ? 9 : hour])
      await page.waitForTimeout(500)
      await still(page, { sun: true })
      await page.waitForTimeout(4000)
      if (first) continue
      // (Beside other checks the page draws few pictures a second, and GI fills by the picture: wait until it stands still.)
      let now = await middle(page)
      for (let i = 0, same = 0; i < 20 && same < 2; i++) {
        await page.waitForTimeout(1000)
        const next = await middle(page)
        same = next.every((v, c) => Math.abs(v - now[c]) < 0.02 * v + 0.001) ? same + 1 : 0
        now = next
      }
      seen.push(now)
      if (out) await realmShot(page, join(out, `past-gi-${hour}-${off}.png`))
    }
    if (first) continue
    const [near, far] = seen
    const said = near.map((v, c) => `${'rgb'[c]} ${v.toFixed(3)} / ${far[c].toFixed(3)}`).join(', ')
    console.log(`  ${hour}:00, ${NEAR} m / ${FAR} m: ${said}`)
    check(await page.evaluate(() => globalThis.engine.gi.active), `GI draws at ${hour}:00`)
    check(near.every((v, c) => far[c] > 0.8 * v && far[c] < 1.25 * v), `at ${hour}:00 the same walls are as bright past GI's reach as inside it: ${said}`)
  }
} catch (e) {
  failures.push(String(e?.stack ?? e))
}
await finish('past-gi-light')
