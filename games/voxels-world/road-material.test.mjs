// Read the same street in two fresh browser processes, keeping one world resident at a time.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { plain } from '../../engine/player/serve.mjs'
import { launchChrome, quiet } from '../../engine/test/kit.mjs'
import { roadMaterial } from './src/road-material.ts'

const output = process.env.SHADER_FRAMES
if (output) mkdirSync(output, { recursive: true })
const release = await quiet()
const site = await plain(resolve(process.argv[2]), '127.0.0.1')
async function capture(enabled) {
  const browser = await launchChrome()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    page.on('pageerror', error => console.error(error))
    page.on('console', m => { if (/WGSL|GPUValidationError/.test(m.text())) console.log(m.text().slice(0,500)) })
    await page.addInitScript(() => {
      const build = GPUDevice.prototype.createRenderPipelineAsync
      GPUDevice.prototype.createRenderPipelineAsync = async function(desc) {
        const start = performance.now()
        const pipeline = await build.call(this, desc)
        if (desc.fragment?.module.label === 'march-shade') window.firstShadeMs ??= performance.now() - start
        return pipeline
      }
    })
    const options = 'taa=0&street=0&fast_shade=0&fly=0&pool=192&grid=8,8,8&workers=1&at=51581,70,66250&look=-9,-32&levels=6&tier=desktop&far=&mirrors=1'
    await page.goto(site.url + '/sf/index.html?' + options + '&roadMaterial=' + Number(enabled))
    await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0, null, { timeout: 120000 })
    const binding = await page.evaluate(() => {
      const e = globalThis.engine
      e.first?.engage()
      e.hour = 12
      e.scale = 1
      e.fov = 65
      Object.assign(e.pose, { x: 51581, z: 66250, y: e.ground(51581, 66250) + 2, yaw: -0.164, pitch: -0.56 })
      return e.world.options.roadMaterial
    })
    assert.equal(binding?.trim(), enabled ? roadMaterial.trim() : undefined)
    await page.waitForTimeout(2500)
    await page.waitForFunction(() => !engine.world.stats.wanted && !engine.world.stats.stale && !engine.march.sun.undrawn && !engine.march.sun.spoiled, null, { timeout: 90000 })
    const report = await page.evaluate(async () => {
      const e = globalThis.engine
      e.off.add('sun')
      e.resting = true
      e.rain = 1
      await e.marchShot(undefined, true)
      await e.passes(3, 24)
      const warm = []
      for (let i = 0; i < 4; i++) warm.push((await e.passes(3, 10))?.march.middle)
      e.resting = true
      const { vendor, architecture, isFallbackAdapter } = (await navigator.gpu.requestAdapter()).info
      return { vendor, architecture, isFallbackAdapter, variant: e.march.shadeDrawn, firstShadeMs: window.firstShadeMs, warm, camera: e.shotCamera() }
    })
    console.log({ enabled, ...report })
    assert.deepEqual(report.camera.canvas, [1280, 800])
    assert.ok(report.variant.wanted && report.variant.mirrors)
    const frames = []
    // Straddle the 250 m release tile edge. Return to the same wet pose.
    for (const [dz, rain, hour] of [[1,0,12],[1,0.5,12],[1,1,12],[0,1,12],[-1,1,12],[1,1,12],[0.001,1,12],[-0.001,1,12],[-1,0.5,17],[-1,0,17],[1,1,22]]) {
      const frame = await page.evaluate(async ({ dz, rain, hour, save }) => {
        const e = globalThis.engine
        const x = 51581 + dz * 0.166, z = 66250 + dz
        Object.assign(e.pose, { x, z, y: e.ground(x, z) + 2, yaw: -0.164, pitch: -0.56 })
        e.hour = hour
        e.rain = rain
        // A cold variant can still be using a fallback with different window lighting.
        // Keep the sun maps fixed, and wait for the actual variant before accepting bytes.
        const mirrors = hour === 22
        let bytes
        for (let attempt = 0; attempt < 5; attempt++) {
          const shot = await e.marchShot(undefined, mirrors)
          e.resting = true
          if (e.march.shadeDrawn.wanted && e.march.shadeDrawn.mirrors === mirrors) {
            bytes = shot.bytes
            break
          }
        }
        if (!bytes) throw Error('Requested shading variant never settled')
        const bgra = navigator.gpu.getPreferredCanvasFormat() === 'bgra8unorm'
        for (let j = 0; j < bytes.length; j += 4) {
          if (bgra) { const r = bytes[j+2]; bytes[j+2] = bytes[j]; bytes[j] = r }
          bytes[j+3] = 255
        }
        const c = document.createElement('canvas')
        c.width = 640
        c.height = 360
        if (save) c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(bytes), 640), 0, 0)
        return { raw: bytes.toBase64(), png: save && c.toDataURL().split(',')[1] }
      }, { dz, rain, hour, save: !!output })
      if (output) writeFileSync(join(output, (enabled ? 'on' : 'off') + frames.length + '.png'), Buffer.from(frame.png, 'base64'))
      frames.push(Buffer.from(frame.raw, 'base64'))
    }
    return frames
  } finally { await browser.close() }
}

function diff(a, b) {
  let changed = 0, paint = 0, moved = 0, wall = 0
  for (let j = 0; j < a.length; j += 4) {
    const delta = Math.max(...[0,1,2].map(k => Math.abs(a[j+k] - b[j+k])))
    // Same visible-change threshold as marchShot. Protected samples below
    // still use exact equality, including a single byte level.
    if (delta > 2) changed++
    const x = (j / 4) % 640, y = Math.floor(j / 2560)
    if (x >= 520 && y < 100 && delta) wall++
    const yellow = y > 160 && b[j] > b[j+2] * 2 && b[j+1] > 32
    const stopBar = x > 310 && x < 400 && y > 343 && b[j] > 40 && b[j+1] > 40
    if (yellow || stopBar) {
      paint++
      if (delta) moved++
    }
  }
  return { changed, paint, moved, wall }
}
try {
  const reverse = process.argv.includes('--reverse')
  const first = await capture(!reverse), second = await capture(reverse)
  const [on, off] = reverse ? [second, first] : [first, second]
  const diffs = on.map((a,i) => diff(a, off[i]))
  const seam = [on, off].map(frames => diff(frames[6], frames[7]).changed)
  console.log({ diffs, repeat: diff(on[2], on[5]), seam })
  assert.ok(diffs.slice(0,10).every(d => !d.wall && !d.moved))
  assert.ok(diffs[10].changed > 0, 'the film is visible in the night reflection pass')
  assert.ok(diff(on[2], off[4]).moved > 50, 'displaced stripe control must fail')
  // The material must not introduce a visible step on a steady surface.
  for (let i = 0; i < on[6].length; i++) {
    if (Math.abs(off[6][i] - off[7][i]) <= 1) {
      assert.ok(Math.abs(on[6][i] - on[7][i]) <= 3, 'rain jumped on a stable texel at the tile edge')
    }
  }
  assert.equal(diffs[0].changed + diffs[9].changed, 0)
  assert.ok(diffs.slice(2,5).every(d => d.changed > 100 && d.paint > 50 && !d.moved))
  assert.equal(diff(on[2], on[5]).changed, 0)
} finally {
  site.stop()
  release()
}
