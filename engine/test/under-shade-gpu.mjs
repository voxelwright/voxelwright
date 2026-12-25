// The soft shade beside a car, drawn (#2570), plus Step 2 GPU behavioral verification:
//   - in shade the road is clearly darker beside the car, darkest against it and nearly black under it, and open again 2 m out;
//   - a road that swells between the corners it is laid at does not break it into specks (even with reduced 0.65-cell lift);
//   - in full sun the road beside it is left to the sun's own shadow of the car, so nothing is darkened twice;
//   - nor is it on a sunlit road that swells past the corners, by the road's own height in the sun map (dark specks, #2591);
//   - 4-tire contact lobes darken the shaded road right beneath each wheel, fade as a wheel lifts, disappear when detached,
//     and pass through `skyShare` so sunlit asphalt beside the tire is never double-darkened;
//   - steep SF hill crests (up-slope and cross-slope) render continuously with zero holes/specks on the 5×4 grid.
//
//   node engine/heavy.mjs gpu -- node engine/test/under-shade-gpu.mjs   (needs a GPU turn; about 10 s)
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
    const writeMap = (blocker) => {
      device.queue.writeTexture({ texture: map }, new Float32Array(SUN_SIDE * SUN_SIDE).map((_, i) => typeof blocker === 'function' ? blocker(Math.floor(i / SUN_SIDE)) : blocker), { bytesPerRow: SUN_SIDE * 4 }, [SUN_SIDE, SUN_SIDE, 1])
    }
    const view = { eye: [0, 2 * REACH + 1, 0], right: [1, 0, 0], up: [0, 0, 1], forward: [0, -1, 0], tanHalf: 0.5 }
    const renderOne = async (shadeObj, groundFn, floor) => {
      const to = { color: colour.createView(), depth: depth.createView(), size: [SIDE, SIDE] }
      const ready = pass.prepare(to, view, [shadeObj], groundFn, 1, sun, undefined, 1, 1, true)
      const encoder = device.createCommandEncoder()
      const p = encoder.beginRenderPass({ colorAttachments: [{ view: to.color, clearValue: [1, 1, 1, 1], loadOp: 'clear', storeOp: 'store' }], depthStencilAttachment: { view: to.depth, depthClearValue: floor ? 1 / (2 * REACH + 1 - floor) : 0, depthLoadOp: 'clear', depthStoreOp: 'discard' } })
      if (ready) pass.record(p)
      p.end()
      encoder.copyTextureToBuffer({ texture: colour }, { buffer: copy, bytesPerRow: SIDE * 4 }, [SIDE, SIDE])
      device.queue.submit([encoder.finish()])
      await copy.mapAsync(GPUMapMode.READ)
      const px = new Uint8Array(copy.getMappedRange()).slice(); copy.unmap()
      return px
    }
    const pxAt = (px, xCells, zCells) => {
      const col = Math.round(SIDE / 2 + (xCells / REACH) * (SIDE / 2))
      const row = Math.round(SIDE / 2 - (zCells / REACH) * (SIDE / 2))
      return +(px[(row * SIDE + col) * 4] / 255).toFixed(3)
    }

    for (const [name, blocker, floor] of [['shade', 1e9, 0], ['sun', 0, 0], ['swell', 1e9, 1.6], ['sunSwell', road(1.6), 1.6], ['farSwell', road(6), 6]]) {
      writeMap(blocker)
      const px = await renderOne({ at: [0, 7, 0], yaw: 0, half: [23, 10], high: 14, lift: 0 }, () => 0, floor)
      out[name] = { under: pxAt(px, 0, 0), side: pxAt(px, 0, 11), half: pxAt(px, 0, 15), metre: pxAt(px, 0, 20), open: pxAt(px, 0, 30) }
    }

    // ── Tire contact lobes GPU verification (real wheel coords, lift fade, detach removal, skyShare compliance) ──
    const fourWheels = [
      { lx: -15, lz: -9.5, rx: 3.1, rz: 1.9, weight: 1.0 },
      { lx: -15, lz: 9.5, rx: 3.1, rz: 1.9, weight: 1.0 },
      { lx: 15, lz: -9.5, rx: 3.1, rz: 1.9, weight: 1.0 },
      { lx: 15, lz: 9.5, rx: 3.1, rz: 1.9, weight: 1.0 },
    ]
    const liftedFL = fourWheels.map((w, i) => (i === 3 ? { ...w, weight: 0.45 } : w))
    const detachedFL = fourWheels.slice(0, 3)

    writeMap(1e9)
    const pxNoW = await renderOne({ at: [0, 7, 0], yaw: 0, half: [23, 10], high: 14, lift: 0 }, () => 0, 0)
    const px4W = await renderOne({ at: [0, 7, 0], yaw: 0, half: [23, 10], high: 14, lift: 0, wheels: fourWheels }, () => 0, 0)
    const pxLift = await renderOne({ at: [0, 7, 0], yaw: 0, half: [23, 10], high: 14, lift: 0, wheels: liftedFL }, () => 0, 0)
    const pxDet = await renderOne({ at: [0, 7, 0], yaw: 0, half: [23, 10], high: 14, lift: 0, wheels: detachedFL }, () => 0, 0)

    writeMap(0)
    const pxSunNoW = await renderOne({ at: [0, 7, 0], yaw: 0, half: [23, 10], high: 14, lift: 0 }, () => 0, 0)
    const pxSun4W = await renderOne({ at: [0, 7, 0], yaw: 0, half: [23, 10], high: 14, lift: 0, wheels: fourWheels }, () => 0, 0)

    // Probe directly on the front-right tire's outer edge (x=+15, z=+10.2) where bodyHidden < 0.5 and tire lobe peaks!
    out.tires = {
      shadeNoW: pxAt(pxNoW, 15, 10.2),
      shade4W: pxAt(px4W, 15, 10.2),
      shadeLift: pxAt(pxLift, 15, 10.2),
      shadeDet: pxAt(pxDet, 15, 10.2),
      shadeRear4W: pxAt(px4W, -15, 10.2),
      shadeRearDet: pxAt(pxDet, -15, 10.2),
      sunNoW: pxAt(pxSunNoW, 15, 10.2),
      sun4W: pxAt(pxSun4W, 15, 10.2),
    }

    // ── Steep SF crest GPU verification (up-slope & cross-slope with real per-pixel depth buffer) ──
    // Render a real curved hill crest (y = -0.015 * x^2, ~6 cells crown over 40 cells) into depth buffer first,
    // then overlay under.ts and confirm 0 bright unshaded speckles anywhere under the car footprint!
    const crestShader = device.createShaderModule({ code: /* wgsl */ `
      @vertex fn vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
        let p = array<vec2f, 6>(vec2f(-1,-1), vec2f(1,-1), vec2f(1,1), vec2f(-1,-1), vec2f(1,1), vec2f(-1,1))[vid];
        return vec4f(p, 0.0, 1.0);
      }
      @fragment fn fs(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {
        let wx = ((pos.x / ${SIDE}.0) * 2.0 - 1.0) * ${REACH}.0;
        let wz = (1.0 - (pos.y / ${SIDE}.0) * 2.0) * ${REACH}.0;
        let gy = -0.015 * wx * wx - 0.004 * wz * wz;
        let dist = ${(2 * REACH + 1).toFixed(1)} - gy;
        return 1.0 / max(dist, 1.0);
      }
    ` })
    const crestDepthPipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: crestShader, entryPoint: 'vs' },
      fragment: { module: crestShader, entryPoint: 'fs', targets: [] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
    })
    const crestGround = (x, _y, z) => -0.015 * x * x - 0.004 * z * z
    writeMap(1e9)
    out.crest = {}
    for (const [label, yaw] of [['upSlope', 0], ['crossSlope', Math.PI / 2]]) {
      const to = { color: colour.createView(), depth: depth.createView(), size: [SIDE, SIDE] }
      const ready = pass.prepare(to, view, [{ at: [0, 7, 0], yaw, half: [23, 10], high: 14, lift: 0, wheels: fourWheels }], crestGround, 1, sun, undefined, 1, 1, true)
      const enc = device.createCommandEncoder()
      const dp = enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: to.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } })
      dp.setPipeline(crestDepthPipe)
      dp.draw(6)
      dp.end()
      const cp = enc.beginRenderPass({ colorAttachments: [{ view: to.color, clearValue: [1, 1, 1, 1], loadOp: 'clear', storeOp: 'store' }], depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'discard' } })
      if (ready) pass.record(cp)
      cp.end()
      enc.copyTextureToBuffer({ texture: colour }, { buffer: copy, bytesPerRow: SIDE * 4 }, [SIDE, SIDE])
      device.queue.submit([enc.finish()])
      await copy.mapAsync(GPUMapMode.READ)
      const px = new Uint8Array(copy.getMappedRange()).slice(); copy.unmap()
      // Check every pixel strictly inside the car footprint for specks (should all be dark <= 0.25, 0 bright specks > 0.5).
      let maxUnder = 0, specks = 0, total = 0
      const hx = yaw === 0 ? 18 : 6, hz = yaw === 0 ? 6 : 18
      for (let gx = -hx; gx <= hx; gx += 2) {
        for (let gz = -hz; gz <= hz; gz += 2) {
          const val = pxAt(px, gx, gz)
          maxUnder = Math.max(maxUnder, val)
          if (val > 0.5) specks++
          total++
        }
      }
      out.crest[label] = { maxUnder, specks, total }
    }

    return { ...out, error: (await device.popErrorScope())?.message ?? null }
  })
  const say = (o) => `under ${o.under}, at its side ${o.side}, 0.5 m ${o.half}, 1 m ${o.metre}, 2 m ${o.open}`
  check(!seen.error, `the pass draws without a validation error${seen.error ? `: ${seen.error}` : ''}`)
  const { shade, sun, swell, sunSwell, farSwell, tires, crest } = seen
  check(shade.under <= 0.12 && shade.side <= 0.65 && shade.metre >= 0.6 && shade.metre <= 0.88 && shade.side < shade.half && shade.half < shade.metre && shade.open >= 0.95,
    `in a shaded street the road darkens towards the car, by an eighth or more a metre out, and is open 2 m out (${say(shade)})`)
  check(Math.abs(swell.side - shade.side) < 0.02 && Math.abs(swell.metre - shade.metre) < 0.02,
    `a road that swells 16 cm between the corners it is laid at keeps the whole shade (${say(swell)})`)
  check(sun.under <= 0.12 && sun.metre >= 0.93, `in the sun only the road under it is kept dark (${say(sun)})`)
  check(Math.abs(sunSwell.metre - sun.metre) < 0.03 && Math.abs(sunSwell.half - sun.half) < 0.05, `and a sunlit road that swells is not taken for shade by its own height (${say(sunSwell)})`)
  check(Math.abs(farSwell.metre - sun.metre) < 0.03 && Math.abs(farSwell.half - sun.half) < 0.05, `nor 20 m from the eye, where it may swell 60 cm (${say(farSwell)})`)

  // Step 2 tire contact lobes & skyShare checks
  check(tires.shade4W < tires.shadeNoW - 0.15, `4-tire contact lobe visibly darkens shaded tire patch (${tires.shade4W} vs no-wheels ${tires.shadeNoW})`)
  check(tires.shadeLift > tires.shade4W + 0.05 && tires.shadeLift < tires.shadeNoW - 0.04, `lifted wheel fades its contact lobe smoothly (${tires.shadeLift} between ${tires.shade4W} and ${tires.shadeNoW})`)
  check(Math.abs(tires.shadeDet - tires.shadeNoW) < 0.01 && Math.abs(tires.shadeRearDet - tires.shadeRear4W) < 0.01, `detached wheel removes its lobe cleanly (${tires.shadeDet} == ${tires.shadeNoW}) while other wheels stay unchanged (${tires.shadeRearDet} == ${tires.shadeRear4W})`)
  check(tires.sun4W >= 0.80 && tires.sunNoW - tires.sun4W < 0.12, `tire outer rim passes through skyShare in full sun without double-darkening (${tires.sun4W} vs no-wheels ${tires.sunNoW})`)

  // Step 2 steep hill crest checks
  check(crest.upSlope.specks === 0 && crest.upSlope.maxUnder <= 0.25, `up-slope steep crest renders with 0 specks (${crest.upSlope.specks}/${crest.upSlope.total}, max=${crest.upSlope.maxUnder})`)
  check(crest.crossSlope.specks === 0 && crest.crossSlope.maxUnder <= 0.25, `cross-slope steep crest renders with 0 specks (${crest.crossSlope.specks}/${crest.crossSlope.total}, max=${crest.crossSlope.maxUnder})`)
} catch (e) {
  check(false, `under-shade-gpu: ${e.message}`)
}
await finish('under-shade-gpu')
