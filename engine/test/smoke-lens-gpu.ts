// The smoke plume with the eye inside it, drawn (#3196). The real shader (page/smoke-grid.ts) marches made-up smoke in front
// of a flat surface, once white and once black: the difference left is how much of the surface's contrast the picture keeps
// (never under 4%, the shader's own floor), and what is seen over black is the smoke's own light.
// Behind a player on foot, 47 cells (4.7 m) from the eye:
//   - in thick even smoke they keep at least a third of their contrast (4% before), and at most three quarters: still in smoke;
//   - the same smoke hides what is well past them;
//   - smoke that starts 66 cells out, a blast seen from the street, is as strong as Beer-Lambert says, within 0.02;
//   - a hot core between is dimmed too but still burns, and the reactive mask is that of the smoke drawn.
// With the eye pushed in to 15 cells, the smoke past them is whole. With the eye 120 off, no more than the first 64 cells is
// thinned. With nobody to keep clear (first person, riding, free flight) the smoke and the fire at the lens are whole.
// A thin sheet of smoke moved out from the lens comes back to its full strength in small steps, straight ahead and off to
// the side, and it does not matter how far off what stands behind it is: no edge, ring or bubble.
//
//   node engine/heavy.ts gpu -- node engine/test/smoke-lens-gpu.ts   (needs a GPU turn; about 5 s)
import { start } from './kit.mjs'

const THICK = 0.8, THIN = 0.25, PLAYER = 47, CLOSE = 15, AWAY = 120, WALL = 150, EYE_Z = 42, CELL = 8, N = 32
const STREET = 14 // the first smoke cell of the street view: its blend with the clear cell before it starts 66 cells from the eye
const PAST = 9 // and of the smoke past a player 15 cells off: 26 from the eye
const { url, page: open, check, finish } = await start()

/** What a wall `far` cells off keeps behind even smoke from cell `first` on if none is thinned: the shader's own extinction, summed finely. */
function beerLambert(first: number, far: number): number {
  const at = (i: number) => i >= first ? THIN : 0
  let depth = 0
  const step = 0.05
  for (let t = 1 + step / 2; t < far; t += step) {
    const c = (EYE_Z + t) / CELL - 0.5, i = Math.floor(c), dens = at(i) + (at(i + 1) - at(i)) * (c - i)
    const near = Math.min(1, (far - t) / 6)
    if (dens > 0.015) depth += dens * 0.145 * near * near * (3 - 2 * near) * step
  }
  return Math.exp(-depth)
}

try {
  const page = await open()
  const at = `${url}/smoke-lens-gpu.html`
  await page.route(at, (route: { fulfill(o: object): unknown }) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>smoke at the lens</title>' }))
  await page.goto(at)
  const seen = await page.evaluate(async ({ THICK, THIN, PLAYER, CLOSE, AWAY, WALL, EYE_Z, CELL, N, STREET, PAST }: Record<string, number>) => {
    const gpuUrl = '/probe/gpu.ts', smokeUrl = '/page/smoke-grid.ts'
    const [{ openGpu, shader, NEAR }, { GPU_SMOKE_RENDER_WGSL }] = await Promise.all([import(gpuUrl), import(smokeUrl)])
    const device: GPUDevice = (await openGpu()).device, SIDE = 64, PATCH = 16
    device.pushErrorScope('validation')
    const module: GPUShaderModule = await shader(device, 'smoke-lens', GPU_SMOKE_RENDER_WGSL)
    const blend: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } }
    const pipe = (entryPoint: string, mask: boolean) => device.createRenderPipelineAsync({
      layout: 'auto', vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint, targets: [{ format: 'rgba16float', blend }, ...(mask ? [{ format: 'r8unorm' as const }] : [])] },
    })
    const plain = await pipe('fs', false), react = await pipe('fs_react', true)
    const target = (format: GPUTextureFormat, usage: number) => device.createTexture({ size: [SIDE, SIDE], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | usage })
    const colour = target('rgba16float', GPUTextureUsage.COPY_SRC), mask = target('r8unorm', GPUTextureUsage.COPY_SRC), depth = target('depth32float', GPUTextureUsage.TEXTURE_BINDING)
    const copy = device.createBuffer({ size: SIDE * SIDE * 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const copyMask = device.createBuffer({ size: SIDE * 256, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const uniform = device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
    const span = N * CELL
    const volume = (dens: (z: number) => number, heat = 0) => {
      const texture = device.createTexture({ size: [N, N, N], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      const cells = new Float16Array(N * N * N * 4)
      for (let i = 0; i < N * N * N; i++) { const d = dens(Math.floor(i / (N * N))); cells[i * 4] = d; cells[i * 4 + 1] = d ? heat : 0 }
      device.queue.writeTexture({ texture }, cells, { bytesPerRow: N * 8, rowsPerImage: N }, [N, N, N])
      return texture.createView()
    }
    interface Shot { runner: number; eyeZ?: number; wide?: number; pipeline?: GPURenderPipeline }
    /** One picture over a ground of one brightness: the middle of it, its left edge, and the mask, a mean of each. */
    const draw = async (smoke: GPUTextureView, far: number, ground: number, { runner, eyeZ = EYE_Z, wide = 0.1, pipeline = plain }: Shot) => {
      // The struct SmokeRenderU, a row a vec4f: the eye in the volume, looking along +z, 32 steps as the page asks for.
      device.queue.writeBuffer(uniform, 0, new Float32Array([
        span / 2, span / 2, eyeZ, wide, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 1, 0, 1, 0, NEAR,
        0, 0, 0, 1 / span, span, span, span, CELL, SIDE, SIDE, 32, runner, 1, 1, 1, 0, 0.5, 0.5, 0.5, 0]))
      const encoder = device.createCommandEncoder()
      encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: depth.createView(), depthClearValue: NEAR / far, depthLoadOp: 'clear', depthStoreOp: 'store' } }).end()
      const pass = encoder.beginRenderPass({ colorAttachments: [
        { view: colour.createView(), clearValue: [ground, ground, ground, 1], loadOp: 'clear', storeOp: 'store' },
        ...(pipeline === react ? [{ view: mask.createView(), loadOp: 'clear' as const, storeOp: 'store' as const }] : [])] })
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: depth.createView() }, { binding: 2, resource: smoke }, { binding: 3, resource: sampler }] }))
      pass.draw(3); pass.end()
      encoder.copyTextureToBuffer({ texture: colour }, { buffer: copy, bytesPerRow: SIDE * 8 }, [SIDE, SIDE])
      encoder.copyTextureToBuffer({ texture: mask }, { buffer: copyMask, bytesPerRow: 256 }, [SIDE, SIDE])
      device.queue.submit([encoder.finish()])
      await Promise.all([copy.mapAsync(GPUMapMode.READ), copyMask.mapAsync(GPUMapMode.READ)])
      const px = new Float16Array(copy.getMappedRange()), react8 = new Uint8Array(copyMask.getMappedRange())
      const mean = (x0: number, of: (x: number, y: number) => number) => { let sum = 0; for (let y = 0; y < PATCH; y++) for (let x = 0; x < PATCH; x++) sum += of(x0 + x, (SIDE - PATCH) / 2 + y); return sum / PATCH / PATCH }
      const green = (x: number, y: number) => px[(y * SIDE + x) * 4 + 1]
      const out = { mid: mean((SIDE - PATCH) / 2, green), side: mean(0, green), mask: mean((SIDE - PATCH) / 2, (x, y) => react8[y * 256 + x] / 255) }
      copy.unmap(); copyMask.unmap()
      return out
    }
    const kept = async (smoke: GPUTextureView, far: number, shot: Shot) => {
      const white = await draw(smoke, far, 1, shot), black = await draw(smoke, far, 0, shot)
      return { mid: white.mid - black.mid, side: white.side - black.side, light: black.mid, mask: black.mask }
    }
    const from = (first: number, dens: number) => volume((z) => z >= first ? dens : 0), sheet = (first: number, cells: number, dens: number, heat = 0) => volume((z) => z >= first && z < first + cells ? dens : 0, heat)
    const even = volume(() => THIN), thick = volume(() => THICK), past = from(PAST, THIN), street = from(STREET, THIN)
    const foot = { runner: PLAYER }, nobody = { runner: 0 }
    const hotNear = sheet(7, 2, THICK, 2.4), hotFar = sheet(15, 2, THICK, 2.4)
    // The sheet stands at cell 14 and the eye backs away from it: how much of its strength is left, against the same with nobody to keep clear.
    const one = sheet(14, 1, THICK), steps: { off: number; mid: number; side: number }[] = []
    for (let off = 16; off <= 84; off += 2) {
      const shot = { eyeZ: 14.5 * CELL - off, wide: 0.7 }
      const thinned = await kept(one, WALL, { ...shot, ...foot }), whole = await kept(one, WALL, { ...shot, ...nobody })
      steps.push({ off, mid: Math.log(thinned.mid) / Math.log(whole.mid), side: Math.log(thinned.side) / Math.log(whole.side) })
    }
    const at20 = { eyeZ: 14.5 * CELL - 20, ...foot }
    const masked = await kept(thick, PLAYER, { ...foot, pipeline: react })
    const out = {
      clear: (await kept(volume(() => 0), PLAYER, foot)).mid, player: (await kept(thick, PLAYER, foot)).mid, masked: masked.mid, mask: masked.mask,
      hidden: (await kept(thick, WALL, foot)).mid, street: (await kept(street, WALL, foot)).mid, away: (await kept(street, WALL, { runner: AWAY })).mid,
      close: (await kept(past, 90, { runner: CLOSE })).mid, nobody: (await kept(even, PLAYER, nobody)).mid,
      hotNobody: (await kept(hotNear, WALL, nobody)).light, hotFoot: (await kept(hotNear, WALL, foot)).light, hotFar: (await kept(hotFar, WALL, foot)).light,
      before: (await kept(one, PLAYER, at20)).mid, beforeWall: (await kept(one, WALL, at20)).mid, steps,
    }
    return { ...out, error: (await device.popErrorScope())?.message ?? null }
  }, { THICK, THIN, PLAYER, CLOSE, AWAY, WALL, EYE_Z, CELL, N, STREET, PAST })
  const f = (v: number) => v.toFixed(3)
  const whole = (got: number, want: number, what: string) => check(want > 0.06 && want < 0.3 && Math.abs(got - want) <= 0.02, `${what} (${f(got)} of the contrast behind it kept, ${f(want)} by Beer-Lambert)`)
  check(!seen.error, `the smoke draws without a validation error${seen.error ? `: ${seen.error}` : ''}`)
  check(Math.abs(seen.clear - 1) < 0.01, `with no smoke the surface keeps all its contrast (${f(seen.clear)})`)
  check(seen.player >= 0.33, `a player 4.7 m into thick smoke keeps at least a third of their contrast (${f(seen.player)})`)
  check(seen.player <= 0.75, `they are still in smoke, not in a clean room (${f(seen.player)}, at most 0.75)`)
  check(seen.hidden <= 0.05, `the same smoke hides a wall 15 m away (${f(seen.hidden)} left, at most 0.05)`)
  whole(seen.street, beerLambert(STREET, WALL), 'smoke from 66 cells out is whole')
  whole(seen.away, beerLambert(STREET, WALL), 'and as whole with the player 12 m off')
  whole(seen.close, beerLambert(PAST, 90), 'with the eye 15 cells from the player, smoke from 26 cells out is whole (thinning ends at 1.36 times their distance, 20.4)')
  whole(seen.nobody, beerLambert(0, PLAYER), 'with nobody to keep clear, smoke at the lens is whole')
  const fire = seen.hotNobody / seen.hotFar
  check(seen.hotFar > 1 && fire > 0.95 && fire < 1.05, `with nobody to keep clear, a hot core at the lens is as bright as one far off (${f(seen.hotNobody)} against ${f(seen.hotFar)})`)
  check(seen.hotFoot / seen.hotFar <= 0.5, `before a player it is at most half as bright (${f(seen.hotFoot)}): thinner smoke also hides less of its own fire`)
  check(seen.hotFoot / seen.hotFar >= 0.25, `and still burns, at least a quarter as bright (${f(seen.hotFoot / seen.hotFar)})`)
  check(Math.abs(seen.masked - seen.player) <= 0.005, `with the reactive mask it is the same smoke (${f(seen.masked)} against ${f(seen.player)})`)
  check(Math.abs(seen.mask - Math.min(0.92, (1 - seen.masked) * 1.1)) <= 0.02, `and the mask is 1.1 times its cover (${f(seen.mask)} for ${f(1 - seen.masked)})`)
  for (const way of ['mid', 'side'] as const) {
    const s = seen.steps.map((v) => v[way]), most = Math.max(...s.slice(1).map((v, i) => Math.abs(v - s[i])))
    check(s[0] <= 0.25 && Math.abs(s[s.length - 1] - 1) <= 0.02 && most <= 0.12, `a sheet of smoke moved out ${way === 'mid' ? 'straight ahead' : 'to the side'} comes back evenly: ${f(s[0])} to ${f(s[s.length - 1])}, at most ${f(most)} in 20 cm (bound 0.12)`)
  }
  check(Math.abs(seen.before - seen.beforeWall) <= 0.02, `smoke before the player is as thin over a far wall as over them (${f(seen.beforeWall)} against ${f(seen.before)})`)
} catch (e) {
  check(false, `smoke-lens-gpu: ${(e as Error).message}`)
}
await finish('smoke-lens-gpu')
