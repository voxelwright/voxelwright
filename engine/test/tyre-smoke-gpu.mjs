// Tyre smoke, drawn (#2573). A burnout stood in one flat white disc round the car: every puff alike, thrown nowhere, and a fast
// slide left its puffs behind the eye. The real emitter (page/puffs.ts `tireSmoke`), thrown the way the game throws it
// (kits/vehicles/living/tyre-throw.ts), laid by the game's own rate and drawn over a dark road from behind the car:
//   - a standing burnout rolls back and out past the car's sides, and is uneven: thick lumps in thin haze;
//   - its folds have a lit and a shaded side;
//   - more slip lays more smoke;
//   - a slide at 100 km/h leaves a trail behind the car that is still in front of the eye.
//
//   node test/tyre-smoke-gpu.mjs [--png <folder>]   (needs a GPU turn; about 15 s)
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { start } from './kit.mjs'
import { tyreThrow } from '../../kits/vehicles/living/tyre-throw.ts'

const png = process.argv.indexOf('--png') > 0 ? process.argv[process.argv.indexOf('--png') + 1] : null
const { url, page: open, check, finish } = await start()
try {
  const page = await open()
  const at = `${url}/tyre-smoke-gpu.html`
  await page.route(at, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>tyre smoke</title>' }))
  await page.goto(at)
  // The car runs along -z, its right along x: what each rear tyre throws, left and right.
  const throwOf = (slip, speed, spin) => [-1, 1].map((side) => [...tyreThrow([0, 0, -speed], [0, 0, -1], [1, 0, 0], side, spin, speed, 4.2 + slip * 9)])
  const runs = { burn: [1, 0, 1.8, throwOf(1, 0, 1)], some: [0.4, 0, 1.8, throwOf(0.4, 0, 0.4)], slide: [0.8, 278, 1.2, throwOf(0.8, 278, 0)] }
  const seen = await page.evaluate(async (runs) => {
    const [{ openGpu }, { puffs }] = await Promise.all([import('/probe/gpu.ts'), import('/page/puffs.ts')])
    const { device } = await openGpu(), W = 480, H = 270
    device.pushErrorScope('validation')
    // The same throw of the dice every run.
    let s = 7; Math.random = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296)
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    const colour = device.createTexture({ size: [W, H], format: 'rgba8unorm', usage }), depth = device.createTexture({ size: [W, H], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    const stride = Math.ceil(W * 4 / 256) * 256, copy = device.createBuffer({ size: stride * H, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    // The chase eye: 6.5 m behind the car's middle and 2.4 m up. The car goes along -z; its rear wheels are 13 cells back.
    const pitch = -0.16, view = (z) => ({ eye: [0, 24, z + 65], right: [1, 0, 0], up: [0, Math.cos(pitch), Math.sin(pitch)], forward: [0, Math.sin(pitch), -Math.cos(pitch)], tanHalf: 0.55 })
    const run = async (slip, speed, secs, thrown) => {
      const smoke = await puffs(device, 'rgba8unorm')
      let acc = 0, z = 0
      for (let t = 0; t < secs; t += 1 / 60) {
        z -= speed / 60; acc += (18 + 38 * slip) / 60
        if (acc >= 1) { acc -= Math.floor(acc)
          for (const k of [0, 1]) smoke.tireSmoke([k ? 8 : -8, 1, z + 13], thrown[k], slip, [0.86, 0.87, 0.90]) }
        smoke.step(1 / 60)
      }
      const to = { color: colour.createView(), depth: depth.createView(), size: [W, H] }, encoder = device.createCommandEncoder()
      const clear = encoder.beginRenderPass({ colorAttachments: [{ view: to.color, clearValue: [0.05, 0.05, 0.055, 1], loadOp: 'clear', storeOp: 'store' }], depthStencilAttachment: { view: to.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } })
      clear.end()
      smoke.draw(encoder, to, view(z))
      encoder.copyTextureToBuffer({ texture: colour }, { buffer: copy, bytesPerRow: stride }, [W, H])
      device.queue.submit([encoder.finish()])
      await copy.mapAsync(GPUMapMode.READ)
      const px = new Uint8Array(copy.getMappedRange()).slice(); copy.unmap(); smoke.destroy?.()
      // How bright the smoke is over the road, 0 to 1, a pixel.
      const lum = new Float32Array(W * H)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const o = y * stride + x * 4; lum[y * W + x] = Math.max(0, (0.2126 * px[o] + 0.7152 * px[o + 1] + 0.0722 * px[o + 2]) / 255 - 0.05) }
      let sum = 0, wide = 0, top = 0
      for (let x = 0; x < W; x++) { let most = 0; for (let y = 0; y < H; y++) most = Math.max(most, lum[y * W + x]); if (most > 0.08) wide++ }
      for (const v of lum) { sum += v; top = Math.max(top, v) }
      // Unevenness: in the cloud's body, how much the light changes between patches a fortieth of the picture wide.
      const P = 12, patch = []
      for (let y = 0; y + P <= H; y += P) for (let x = 0; x + P <= W; x += P) { let m = 0; for (let j = 0; j < P; j++) for (let i = 0; i < P; i++) m += lum[(y + j) * W + x + i]; patch.push(m / P / P) }
      const body = patch.filter((v) => v > 0.35 * Math.max(...patch)).sort((a, b) => a - b), q = (k) => body[Math.floor(k * (body.length - 1))]
      const grain = []
      for (let y = P; y + 2 * P <= H; y += P) for (let x = P; x + 2 * P <= W; x += P) { const c = Math.floor(y / P) * Math.floor(W / P) + Math.floor(x / P), v = patch[c]; if (v > 0.35 * Math.max(...patch)) grain.push(Math.abs(v - (patch[c - 1] + patch[c + 1]) / 2) / v) }
      const shot = document.createElement('canvas'); shot.width = W; shot.height = H
      const img = new ImageData(W, H); for (let y = 0; y < H; y++) img.data.set(px.subarray(y * stride, y * stride + W * 4), y * W * 4)
      for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255
      shot.getContext('2d').putImageData(img, 0, 0)
      return { sum: Math.round(sum), wide: +(wide / W).toFixed(3), top: +top.toFixed(3), low: +q(0.1).toFixed(3), high: +q(0.9).toFixed(3), grain: +(grain.reduce((a, b) => a + b, 0) / Math.max(1, grain.length)).toFixed(3), png: shot.toDataURL() }
    }
    return { burn: await run(...runs.burn), some: await run(...runs.some), slide: await run(...runs.slide), error: (await device.popErrorScope())?.message ?? null }
  }, runs)
  const say = ({ png: _, ...o }) => JSON.stringify(o)
  if (png) for (const k of ['burn', 'some', 'slide']) writeFileSync(join(png, `tyre-smoke-${k}.png`), Buffer.from(seen[k].png.split(',')[1], 'base64'))
  check(!seen.error, `the smoke draws without a validation error${seen.error ? `: ${seen.error}` : ''}`)
  const { burn, some, slide } = seen
  check(burn.wide >= 0.45, `a standing burnout rolls out past the car's sides (${say(burn)})`)
  check(burn.high / burn.low >= 1.6 && burn.grain >= 0.08, `the cloud is uneven: its bright patches ${(burn.high / burn.low).toFixed(2)} times its dim ones, neighbours ${burn.grain} apart`)
  check(burn.sum >= 1.8 * some.sum, `more slip lays more smoke (${burn.sum} against ${some.sum} at 0.4)`)
  check(slide.sum >= 0.15 * burn.sum && slide.wide >= 0.12, `a slide at 100 km/h leaves a trail before the eye (${say(slide)})`)
} catch (e) {
  check(false, `tyre-smoke-gpu: ${e.message}`)
}
await finish('tyre-smoke-gpu')
