// A blast's core keeps sculpted folds and dark contrast (#414): ~0.77 s after a full-page city blast
// (with billows, puffs, flames, debris, bloom and the default SDR tone mapping), the fireball core must not blow out
// into flat clipped white-yellow that washes out its folds and foreground debris cubes.
//
//   node engine/test/blast-core.mjs          (BLAST_FRAMES=<dir> [BLAST_TAG=<tag>] writes <dir>/blast-core-<tag>.png)
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { start, still } from './kit.mjs'

const frameDir = process.env.BLAST_FRAMES ?? null
const frameTag = process.env.BLAST_TAG ?? 'head'

const { city, check, finish } = await start()

try {
  const page = await city('scale=1&people=0&cars=0&sound=0&hour=12', { size: [1280, 720], dpr: 1 })
  await page.evaluate(() => globalThis.engine.spells)
  await page.evaluate(() => {
    const p = globalThis.engine.pose
    p.y -= 10.2
    p.yaw = 0.28
    p.pitch = 0.04
  })
  await still(page)
  await page.evaluate(async () => {
    for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r))
    let a = 1
    Math.random = () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  })

  const res = await page.evaluate(async () => {
    const snap = async () => {
      await new Promise((r) => requestAnimationFrame(r))
      const canvas = document.querySelector('body > canvas') ?? document.querySelector('canvas')
      const url = canvas.toDataURL('image/png')
      return url.slice(url.indexOf(',') + 1)
    }
    const load = async (b64) => {
      const bin = atob(b64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      const c = new OffscreenCanvas(bmp.width, bmp.height)
      const g = c.getContext('2d')
      g.drawImage(bmp, 0, 0)
      return { w: bmp.width, h: bmp.height, data: g.getImageData(0, 0, bmp.width, bmp.height).data }
    }

    const beforeB64 = await snap()
    const e = globalThis.engine
    await e.blast(12)
    const c0 = e.billows.clock
    const deadline = performance.now() + 15_000
    while (performance.now() < deadline && (e.billows.clock - c0) < 0.77) {
      await new Promise((r) => requestAnimationFrame(r))
    }
    const dtWorld = e.billows.clock - c0
    const stats = { ...e.billows.stats, smokeLive: e.smoke.live }
    const canvas = document.querySelector('body > canvas') ?? document.querySelector('canvas')
    const afterUrl = canvas.toDataURL('image/png')
    const afterB64 = afterUrl.slice(afterUrl.indexOf(',') + 1)

    const A = await load(beforeB64), B = await load(afterB64)
    const { w, h } = B
    let x0 = w, x1 = -1, y0 = h, y1 = -1, diffPx = 0
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      if (Math.abs(B.data[i] - A.data[i]) + Math.abs(B.data[i + 1] - A.data[i + 1]) + Math.abs(B.data[i + 2] - A.data[i + 2]) < 28) continue
      diffPx++
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
    const measure = (bx0, by0, bx1, by1) => {
      let n = 0, sum = 0, sum2 = 0, clipped = 0, dark35 = 0
      for (let y = by0; y <= by1; y++) for (let x = bx0; x <= bx1; x++) {
        const i = (y * w + x) * 4
        const r = B.data[i] / 255, g = B.data[i + 1] / 255, b = B.data[i + 2] / 255
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
        n++; sum += l; sum2 += l * l
        if (r >= 0.98 || g >= 0.98 || b >= 0.98) clipped++
        if (l <= 0.35) dark35++
      }
      const mean = sum / Math.max(1, n)
      const spread = Math.sqrt(Math.max(0, sum2 / Math.max(1, n) - mean * mean))
      return { n, mean, clipped: clipped / Math.max(1, n), dark35: dark35 / Math.max(1, n), spread }
    }
    const cx0 = Math.round(x0 + (x1 - x0) * 0.25), cx1 = Math.round(x0 + (x1 - x0) * 0.75)
    const cy0 = Math.round(y0 + (y1 - y0) * 0.25), cy1 = Math.round(y0 + (y1 - y0) * 0.75)
    return {
      dtWorld,
      stats,
      diffPx,
      core: x1 >= x0 ? measure(cx0, cy0, cx1, cy1) : null,
      fire: measure(480, 120, 800, 480),
      afterB64,
    }
  })

  if (frameDir) {
    mkdirSync(frameDir, { recursive: true })
    const outPath = join(frameDir, `blast-core-${frameTag}.png`)
    writeFileSync(outPath, Buffer.from(res.afterB64, 'base64'))
    console.log(`  frame ${outPath}`)
  }

  const { core, fire, stats } = res
  check(
    stats.billowInstances === 84 && res.diffPx > 50_000 && !!core,
    `full-page blast rendered at dtWorld=${res.dtWorld.toFixed(2)}s (billows=${stats.billowInstances}, tongues=${stats.tongueInstances}, smoke=${stats.smokeLive}, diffPx=${res.diffPx})`,
  )
  check(
    fire.clipped < 0.12 && core.clipped < 0.04,
    `blast core is not clipped white-yellow (fireball clipped ${(fire.clipped * 100).toFixed(1)}% < 12%, core box clipped ${(core.clipped * 100).toFixed(1)}% < 4%)`,
  )
  check(
    fire.mean >= 0.45 && fire.mean <= 0.70,
    `blast fireball luminance stays balanced (mean ${fire.mean.toFixed(3)} in 0.45..0.70, core mean ${core.mean.toFixed(3)})`,
  )
  check(
    fire.dark35 >= 0.03 && fire.spread >= 0.12,
    `blast fireball keeps sculpted dark folds and contrast (dark<=0.35 ${(fire.dark35 * 100).toFixed(1)}% >= 3%, spread ${fire.spread.toFixed(3)} >= 0.12)`,
  )
} catch (e) {
  check(false, `blast-core threw: ${e.stack ?? e}`)
}
await finish('blast-core')
