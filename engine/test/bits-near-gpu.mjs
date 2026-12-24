// What a crash throws at the lens (#2591). Leaves, splinters and glass that flew past the chase camera were drawn at their
// true size a hand's breadth from it: flat pale sheets across the picture.
// The bits' own pass (page/crumbs.ts) over a black picture, forty bits thrown 0.7 m in front of the eye and again 6 m off:
//   - close by they cover next to nothing;
//   - six metres off, where a player watches them, they are still there.
// And a car's window, sixty shards of it (page/debris-shards.ts): glass breaks into bits of a few centimetres, not plates as
// large as bricks. Three metres off they cover under 1 % of the picture, and a metre off next to nothing.
//
//   node test/bits-near-gpu.mjs   (needs a GPU turn; about 8 s)
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()
try {
  const page = await open()
  const at = `${url}/bits-near-gpu.html`
  await page.route(at, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>bits at the lens</title>' }))
  await page.goto(at)
  const seen = await page.evaluate(async () => {
    const [{ openGpu }, { crumbs }, { createDebrisShards }] = await Promise.all([import('/probe/gpu.ts'), import('/page/crumbs.ts'), import('/page/debris-shards.ts')])
    const { device } = await openGpu(), W = 320, H = 180
    device.pushErrorScope('validation')
    let s = 11; Math.random = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296)
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING
    const colour = device.createTexture({ size: [W, H], format: 'rgba8unorm', usage }), depth = device.createTexture({ size: [W, H], format: 'depth32float', usage })
    const stride = Math.ceil(W * 4 / 256) * 256, copy = device.createBuffer({ size: stride * H, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const view = { eye: [0, 100, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1], tanHalf: 0.55 }
    const cover = async (away) => {
      const c = await crumbs(device, 'rgba8unorm')
      await c.warm?.()
      c.light([0.3, 0.8, 0.5], 1, 1)
      for (const kind of [false, true, 'splinter']) c.burst([0, 100, -away], away * 0.35, 14, [0.5, 0.5, 0.5], 0.4, 4, 0.02, kind)
      c.step(1 / 240, () => -1000)
      const encoder = device.createCommandEncoder(), to = { color: colour.createView(), depth: depth.createView(), size: [W, H] }
      encoder.beginRenderPass({ colorAttachments: [{ view: to.color, clearValue: [0, 0, 0, 1], loadOp: 'clear', storeOp: 'store' }], depthStencilAttachment: { view: to.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } }).end()
      c.draw(encoder, to, view)
      encoder.copyTextureToBuffer({ texture: colour }, { buffer: copy, bytesPerRow: stride }, [W, H])
      return lit(encoder, () => c.destroy?.())
    }
    const lit = async (encoder, done) => {
      device.queue.submit([encoder.finish()])
      await copy.mapAsync(GPUMapMode.READ)
      const px = new Uint8Array(copy.getMappedRange()).slice(); copy.unmap(); done()
      let n = 0
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (px[y * stride + x * 4 + 1] > 12) n++
      return +(n / (W * H)).toFixed(4)
    }
    const window = async (away) => {
      const shards = await createDebrisShards(device, { capacity: 256, colorFormat: 'rgba8unorm' })
      shards.emitShardBurst({ center: [0, 100, -away], radius: away * 0.35, count: 60, material: 'glass', speed: 0 })
      const encoder = device.createCommandEncoder()
      const clear = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: depth.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } }); clear.end()
      shards.step(encoder, { dt: 1 / 240, camera: view, viewport: [W, H], sun: [0.3, 0.8, 0.5], day: 1 })
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: colour.createView(), clearValue: [0, 0, 0, 1], loadOp: 'clear', storeOp: 'store' }] })
      shards.draw(pass, { depth: depth.createView() }); pass.end()
      encoder.copyTextureToBuffer({ texture: colour }, { buffer: copy, bytesPerRow: stride }, [W, H])
      return lit(encoder, () => shards.destroy())
    }
    return { glassClose: await window(10), glass: await window(30), close: await cover(7), off: await cover(60), error: (await device.popErrorScope())?.message ?? null }
  })
  const share = (v) => `${(v * 100).toFixed(2)} % of the picture`
  check(!seen.error, `the bits draw without a validation error${seen.error ? `: ${seen.error}` : ''}`)
  check(seen.close <= 0.01, `forty bits 0.7 m before the lens cover next to nothing (${share(seen.close)})`)
  check(seen.off >= 0.0004, `six metres off they are there to be seen (${share(seen.off)})`)
  check(seen.glass >= 0.0005 && seen.glass <= 0.01 && seen.glassClose <= 0.01, `a car's window comes apart in small bits (${share(seen.glass)} at 3 m, ${share(seen.glassClose)} at 1 m)`)
} catch (e) {
  check(false, `bits-near-gpu: ${e.message}`)
}
await finish('bits-near-gpu')
