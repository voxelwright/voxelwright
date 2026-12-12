// Exercise the production shader against controlled HDR light. Read back the
// target texture itself so a CSS fallback cannot make a broken pass look lit.
import { start } from '../engine/test/kit.mjs'

const { page, url, check, finish } = await start()
const p = await page()
try {
  await p.route(url + '/optics', route => route.fulfill({ contentType: 'text/html', body: '<title>Hardware optics</title>' }))
  await p.goto(url + '/optics')
  const result = await p.evaluate(async () => {
    const { createHwUiRenderer } = await import('/page/hw-ui/gpu.ts')
    const { HARDWARE_PRESETS } = await import('/kit/src/core/hardware-theme.js')
    const adapter = await navigator.gpu.requestAdapter()
    const device = await adapter.requestDevice()
    const size = [256, 128]
    const renderer = await createHwUiRenderer(device, { format: 'rgba8unorm' })
    const hdr = device.createTexture({ size, format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const out = device.createTexture({ size, format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const read = device.createBuffer({ size: 256 * 128 * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const scene = { color: hdr.createView(), size }
    const view = out.createView()
    const plate = { kind: 'panel', x: 48, y: 12, w: 160, h: 104, radius: 6 }
    const groove = { kind: 'grooveLed', x: 102, y: 46, w: 5, h: 36, radius: 2 }
    const build = HARDWARE_PRESETS['atomic-jade'].build
    async function draw(side, led, power = true) {
      // Half floats. A strip outside the case reflects off the nearest rim.
      const light = new Uint16Array(256 * 128 * 4)
      for (let i = 0; i < light.length; i += 4) {
        const x = (i / 4) % 256
        const lit = side === 'left' ? x < 48 : x >= 208
        light[i] = light[i + 1] = light[i + 2] = lit ? 0x4400 : 0x2800 // 4 and 1/32
        light[i + 3] = 0x3c00
      }
      device.queue.writeTexture({ texture: hdr }, light, { bytesPerRow: 2048 }, size)
      renderer.setTheme({ ...build, lightingMode: power ? 'steady' : 'off' })
      renderer.setPrimitives([plate, { ...groove, led }])
      const cmd = device.createCommandEncoder()
      cmd.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] }).end()
      renderer.encode(cmd, scene, view, size, { time: 0, exposure: 1, scale: 1 })
      cmd.copyTextureToBuffer({ texture: out }, { buffer: read, bytesPerRow: 1024 }, size)
      device.queue.submit([cmd.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const data = new Uint8Array(read.getMappedRange()).slice()
      read.unmap()
      const sum = (x, w) => {
        let total = 0
        for (let y = 50; y < 78; y++) for (let u = x; u < x + w; u++) {
          const i = (y * 256 + u) * 4
          total += data[i] + data[i + 1] + data[i + 2]
        }
        return total
      }
      return { left: sum(48, 4), right: sum(204, 4), lens: sum(103, 3), wall: sum(108, 2), far: sum(128, 4) }
    }
    try {
      return { left: await draw('left', 0), right: await draw('right', 0), on: await draw('left', 1), off: await draw('left', 1, false) }
    } finally { renderer.destroy(); hdr.destroy(); out.destroy(); read.destroy(); device.destroy() }
  })
  const { left, right, on, off } = result
  check(left.left > right.left && right.right > left.right, 'each rim brightens as the HDR light moves alongside it')
  check(left.lens > 0 && on.lens > left.lens && off.lens === left.lens, 'the unlit fitting stays visible and cutting power extinguishes its emitter')
  check(on.wall > left.wall && on.far === left.far, 'the groove lights its immediate wall without washing out the plate')
} catch (e) { check(false, e.message) }
finally { await p.context().close(); await finish('studio-optics') }
