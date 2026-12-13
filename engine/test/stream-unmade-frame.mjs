// A sector column still being made beside the eye must not change the picture ahead (#1616). The eye stands at the far
// edge of its sector looking down the street, and the two columns either side of its own are held unmade (as a worker
// that has not answered yet leaves them): `whole` (the box in which every sector is made) is then one sector wide, a
// strip down the middle of the street. The march walks the whole box and draws only those two columns (out of view,
// beside and behind the eye) from the next coarser box, so the street ahead must look as it did with everything made.
//
// It fails when the march is clipped to `whole` again (the street ahead goes to the coarser box), and when shading's
// neighbour probes keep to `whole` (every cell of the road past it is bevelled into cobbles, `sectorOf`).
//
//   node test/stream-unmade-frame.mjs
import { writeFileSync } from 'node:fs'
import { shotBuffer, start, still } from './kit.mjs'

// Share of pixels (at 320 x 180) whose brightness moves by more than DIFF when the columns are held unmade.
// Measured (M1 Pro): 0.6% with the fix, 7.9% with the march clipped to whole (main before #1616), 2.5% with shading's
// probes kept to whole; two pictures of the settled view, 0.1 to 0.3%.
const DIFF = 0.1, MOST = Number(process.env.MOST ?? 0.015)
const { city, check, finish } = await start()
try {
  const page = await city('scale=1&fire=0&taa=0&people=0&cars=0')
  await still(page)
  const place = await page.evaluate(() => {
    // Ahead is (sin yaw, -cos yaw): yaw a quarter turn looks down +x, along the cross street at z 407. The eye stands
    // 0.3 m short of its sector's +x side, so the columns beside its own reach no further ahead than that.
    const e = globalThis.engine, z = 407, x = Math.floor(80 / 6.4) * 6.4 + 6.1
    Object.assign(e.pose, { x, y: e.ground(x, z) + 1.8, z, yaw: Math.PI / 2, pitch: -0.08 })
    return [+x.toFixed(1), z]
  })
  await page.waitForTimeout(3000)
  await still(page, { sun: true })
  await page.waitForTimeout(1000)
  const shrink = (png) => page.evaluate(async (png) => {
    const picture = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob())
    const paper = new OffscreenCanvas(320, 180).getContext('2d')
    paper.drawImage(picture, 0, 0, 320, 180)
    const d = paper.getImageData(0, 0, 320, 180).data, out = []
    for (let i = 0; i < d.length; i += 4) out.push((d[i] + d[i + 1] + d[i + 2]) / 765)
    return out
  }, png.toString('base64'))
  const shots = process.env.SHOTS, shoot = async (name) => { const b = await shotBuffer(page); if (shots) writeFileSync(`${shots}/${name}.png`, b); return b }
  const before = await shrink(await shoot('made'))
  const again = await shrink(await shotBuffer(page))
  const held = await page.evaluate(() => {
    const w = globalThis.engine.world, L = w.levels[0], e = w.lastEye, S = 64
    const ex = Math.floor(e[0] / S), ez = Math.floor(e[2] / S)
    let n = 0
    for (const [dx, dz] of [[0, 1], [0, -1]]) for (let sy = L.origin[1]; sy < L.origin[1] + L.grid[1]; sy++) {
      const s = L.slot(ex + dx, sy, ez + dz)
      // FLYING, asked under an id no worker will answer: unmade until the check ends.
      if (L.state[s] >= 3) { L.state[s] = 2; L.asked[s] = -7; L.show(s, 0, 0); n++ }
    }
    w.flush()
    const span = (a) => L.whole.high[a] - L.whole.low[a]
    return { n, whole: [span(0), span(1), span(2)], grid: L.grid }
  })
  await page.waitForTimeout(1500)
  const after = await shrink(await shoot('unmade'))
  const share = (a, b) => a.filter((v, i) => Math.abs(v - b[i]) > DIFF).length / a.length
  const noise = share(before, again), moved = share(before, after)
  check(held.n > 0 && held.whole[0] * held.whole[2] < held.grid[0] * held.grid[2] / 4, `holding ${held.n} slots in the two columns beside the eye's unmade cuts whole to ${held.whole.join(' x ')} sectors of ${held.grid.join(' x ')} (else this check proves nothing)`)
  check(noise <= MOST / 3, `two pictures of the same settled view differ in ${(noise * 100).toFixed(2)}% of pixels (the check can see a change)`)
  check(moved <= MOST, `with those columns unmade the view at ${place.join(', ')} differs in ${(moved * 100).toFixed(2)}% of pixels from the made one (at most ${(MOST * 100).toFixed(0)}%)`)
} finally {
  await finish()
}
