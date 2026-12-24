// The soft shade beside a car, drawn (#2570). In a street that lay in the houses' shade a car stood as if pasted on the road:
// the shade under it ended at its sills, and a metre out the road was as bright as the open road.
// The pass itself (page/under.ts) over a white floor, seen from above, with the sun map all shade and then all sun:
//   - in shade the road is clearly darker beside the car, darkest against it and nearly black under it, and open again 2 m out;
//   - a road that swells between the corners it is laid at does not break it into specks;
//   - in full sun the road beside it is left to the sun's own shadow of the car, so nothing is darkened twice;
//   - nor is it on a sunlit road that swells past the corners, by the road's own height in the sun map (dark specks, #2591).
//
//   node test/under-shade-gpu.mjs   (needs a GPU turn; about 10 s)
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()
try {
  const page = await open()
  const at = `${url}/under-shade-gpu.html`
  await page.route(at, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>the shade beside a car</title>' }))
  await page.goto(at)
  const seen = await page.evaluate(async () => {
    const [{ openGpu }, { under }, { GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32, SHADOWS, MAX_LEVELS }, { SUN_SIDE }] = await Promise.all([
      import('/probe/gpu.ts'), import('/page/under.ts'), import('/page/march.ts'), import('/page/sun.ts')])
    const { device } = await openGpu(), SIDE = 256, REACH = 100
    device.pushErrorScope('validation')
    const globals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const map = device.createTexture({ size: [SUN_SIDE, SUN_SIDE, MAX_LEVELS], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const all = map.createView({ dimension: '2d-array' })
    const pass = await under(device, 'rgba8unorm', { world: () => ({ globals, sunMap: all }) })
    // The word layout is wgsl-lib.ts GLOBALS: the sun, its two axes, one level of a cell a texel, every tile drawn.
    const f = new Float32Array(GLOBALS_BYTES / 4), u = new Uint32Array(f.buffer), sun = [0.6, 0.8, 0]
    u[15] = 1; f.set(sun, 16); u[19] = SHADOWS; f.set([0, 0, 1], 28); f[31] = 1000; f.set([-0.8, 0.6, 0], 32); u[35] = 1
    f[36 + 3] = 1
    u.fill(0xffffffff, 36 + MAX_LEVELS * 20 + 4, 36 + MAX_LEVELS * 20 + 12)
    f.set([1, 0.95, 0.85, 1], GLOBALS_LIGHT_SUN_F32); f.set([0.6, 0.75, 1, 1], GLOBALS_LIGHT_SUN_F32 + 4)
    device.queue.writeBuffer(globals, 0, f)
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    const colour = device.createTexture({ size: [SIDE, SIDE], format: 'rgba8unorm', usage }), depth = device.createTexture({ size: [SIDE, SIDE], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
    const copy = device.createBuffer({ size: SIDE * SIDE * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const out = {}
    // The last map holds a flat road a few cells up: how far along the sun each of its texels meets it. Its rows run along sunV.
    const road = (up) => (row) => { const v = ((row + SUN_SIDE / 2) % SUN_SIDE) - SUN_SIDE / 2 + 0.5; return 1000 + (up - (2 * REACH + 1) - 0.6 * v) / 0.8 }
    for (const [name, blocker, floor] of [['shade', 1e9, 0], ['sun', 0, 0], ['swell', 1e9, 1.6], ['sunSwell', road(1.6), 1.6], ['farSwell', road(6), 6]]) {
      device.queue.writeTexture({ texture: map }, new Float32Array(SUN_SIDE * SUN_SIDE).map((_, i) => typeof blocker === 'function' ? blocker(Math.floor(i / SUN_SIDE)) : blocker), { bytesPerRow: SUN_SIDE * 4 }, [SUN_SIDE, SUN_SIDE, 1])
      const to = { color: colour.createView(), depth: depth.createView(), size: [SIDE, SIDE] }
      const view = { eye: [0, 2 * REACH + 1, 0], right: [1, 0, 0], up: [0, 0, 1], forward: [0, -1, 0], tanHalf: 0.5 }
      const ready = pass.prepare(to, view, [{ at: [0, 7, 0], yaw: 0, half: [23, 10], high: 14, lift: 0 }], () => 0, 1, sun, undefined, 1, 1, true)
      const encoder = device.createCommandEncoder()
      const p = encoder.beginRenderPass({ colorAttachments: [{ view: to.color, clearValue: [1, 1, 1, 1], loadOp: 'clear', storeOp: 'store' }], depthStencilAttachment: { view: to.depth, depthClearValue: floor ? 1 / (2 * REACH + 1 - floor) : 0, depthLoadOp: 'clear', depthStoreOp: 'discard' } })
      if (ready) pass.record(p)
      p.end()
      encoder.copyTextureToBuffer({ texture: colour }, { buffer: copy, bytesPerRow: SIDE * 4 }, [SIDE, SIDE])
      device.queue.submit([encoder.finish()])
      await copy.mapAsync(GPUMapMode.READ)
      const px = new Uint8Array(copy.getMappedRange()).slice(); copy.unmap()
      // The light left at `cells` from the car's middle, square to its side.
      const left = (cells) => +(px[(Math.round(SIDE / 2 - cells / REACH * SIDE / 2) * SIDE + SIDE / 2) * 4] / 255).toFixed(3)
      out[name] = { under: left(0), side: left(11), half: left(15), metre: left(20), open: left(30) }
    }
    return { ...out, error: (await device.popErrorScope())?.message ?? null }
  })
  const say = (o) => `under ${o.under}, at its side ${o.side}, 0.5 m ${o.half}, 1 m ${o.metre}, 2 m ${o.open}`
  check(!seen.error, `the pass draws without a validation error${seen.error ? `: ${seen.error}` : ''}`)
  const { shade, sun, swell, sunSwell, farSwell } = seen
  check(shade.under <= 0.12 && shade.side <= 0.65 && shade.metre >= 0.6 && shade.metre <= 0.88 && shade.side < shade.half && shade.half < shade.metre && shade.open >= 0.95,
    `in a shaded street the road darkens towards the car, by an eighth or more a metre out, and is open 2 m out (${say(shade)})`)
  check(Math.abs(swell.side - shade.side) < 0.02 && Math.abs(swell.metre - shade.metre) < 0.02,
    `a road that swells 16 cm between the corners it is laid at keeps the whole shade (${say(swell)})`)
  check(sun.under <= 0.12 && sun.metre >= 0.93, `in the sun only the road under it is kept dark (${say(sun)})`)
  check(Math.abs(sunSwell.metre - sun.metre) < 0.03 && Math.abs(sunSwell.half - sun.half) < 0.05, `and a sunlit road that swells is not taken for shade by its own height (${say(sunSwell)})`)
  check(Math.abs(farSwell.metre - sun.metre) < 0.03 && Math.abs(farSwell.half - sun.half) < 0.05, `nor 20 m from the eye, where it may swell 60 cm (${say(farSwell)})`)
} catch (e) {
  check(false, `under-shade-gpu: ${e.message}`)
}
await finish('under-shade-gpu')
