// The smoke plume with the eye inside it, drawn (#3196). The real shader (page/smoke-grid.ts) marches a made-up volume
// in front of a flat surface, once white and once black: the difference left is how much of the surface shows through.
//   - in thick even smoke a player 47 cells (4.7 m) from the eye keeps at least a third of their contrast (4% before, the least it ever leaves);
//   - they are still in smoke: at most three quarters is left;
//   - the same smoke hides what is well past them;
//   - smoke that starts 66 cells out, a blast seen from the street, is as strong as Beer-Lambert says, within 0.02;
//   - both ways the page draws it, with and without the reactive mask, agree.
//
//   node engine/heavy.ts gpu -- node engine/test/smoke-lens-gpu.ts   (needs a GPU turn; about 5 s)
import { start } from './kit.mjs'

const THICK = 0.8, STREET = 0.25, PLAYER = 47, WALL = 150, EYE_Z = 42, CELL = 8, N = 32
const FIRST = 14 // the first smoke cell of the street view: its blend with the clear cell before it starts 66 cells from the eye
const { url, page: open, check, finish } = await start()

/** What a wall keeps behind the street smoke if no smoke is thinned: the shader's own extinction, summed finely. */
function beerLambert(): number {
  const at = (i: number) => i >= FIRST ? STREET : 0
  let depth = 0
  const step = 0.05
  for (let t = step / 2; t < WALL; t += step) {
    const c = (EYE_Z + t) / CELL - 0.5, i = Math.floor(c), dens = at(i) + (at(i + 1) - at(i)) * (c - i)
    const near = Math.min(1, (WALL - t) / 6)
    if (dens > 0.015) depth += dens * 0.145 * near * near * (3 - 2 * near) * step
  }
  return Math.exp(-depth)
}

try {
  const page = await open()
  const at = `${url}/smoke-lens-gpu.html`
  await page.route(at, (route: { fulfill(o: object): unknown }) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>smoke at the lens</title>' }))
  await page.goto(at)
  const seen = await page.evaluate(async ({ THICK, STREET, PLAYER, WALL, EYE_Z, CELL, N, FIRST }: Record<string, number>) => {
    const gpuUrl = '/probe/gpu.ts', smokeUrl = '/page/smoke-grid.ts'
    const [{ openGpu, shader, NEAR }, { GPU_SMOKE_RENDER_WGSL }] = await Promise.all([import(gpuUrl), import(smokeUrl)])
    const device: GPUDevice = (await openGpu()).device, SIDE = 64
    device.pushErrorScope('validation')
    const module: GPUShaderModule = await shader(device, 'smoke-lens', GPU_SMOKE_RENDER_WGSL)
    const blend: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } }
    const pipe = (entryPoint: string, mask: boolean) => device.createRenderPipelineAsync({
      layout: 'auto', vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint, targets: [{ format: 'rgba16float', blend }, ...(mask ? [{ format: 'r8unorm' as const }] : [])] },
    })
    const plain = await pipe('fs', false), react = await pipe('fs_react', true)
    const colour = device.createTexture({ size: [SIDE, SIDE], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const mask = device.createTexture({ size: [SIDE, SIDE], format: 'r8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT })
    const depth = device.createTexture({ size: [SIDE, SIDE], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    const copy = device.createBuffer({ size: SIDE * SIDE * 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const uniform = device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    // The struct SmokeRenderU, a row a vec4f: the eye in the volume, looking along +z, 32 steps as the page asks for.
    const span = N * CELL
    device.queue.writeBuffer(uniform, 0, new Float32Array([
      span / 2, span / 2, EYE_Z, 0.1, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 1, 0, 1, 0, NEAR,
      0, 0, 0, 1 / span, span, span, span, CELL, SIDE, SIDE, 32, 0, 1, 1, 1, 0, 0.5, 0.5, 0.5, 0]))
    const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
    const volume = (dens: (z: number) => number) => {
      const texture = device.createTexture({ size: [N, N, N], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      const cells = new Float16Array(N * N * N * 4)
      for (let i = 0; i < N * N * N; i++) cells[i * 4] = dens(Math.floor(i / (N * N)))
      device.queue.writeTexture({ texture }, cells, { bytesPerRow: N * 8, rowsPerImage: N }, [N, N, N])
      return texture.createView()
    }
    const draw = async (pipeline: GPURenderPipeline, smoke: GPUTextureView, far: number, ground: number) => {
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
      device.queue.submit([encoder.finish()])
      await copy.mapAsync(GPUMapMode.READ)
      const px = new Float16Array(copy.getMappedRange()); let sum = 0
      for (let i = 0; i < SIDE * SIDE; i++) sum += px[i * 4 + 1]
      copy.unmap()
      return sum / (SIDE * SIDE)
    }
    const kept = async (smoke: GPUTextureView, far: number, pipeline = plain) => await draw(pipeline, smoke, far, 1) - await draw(pipeline, smoke, far, 0)
    const none = volume(() => 0), thick = volume(() => THICK), street = volume((z) => z >= FIRST ? STREET : 0)
    const out = { clear: await kept(none, PLAYER), player: await kept(thick, PLAYER), masked: await kept(thick, PLAYER, react), past: await kept(thick, WALL), street: await kept(street, WALL) }
    return { ...out, error: (await device.popErrorScope())?.message ?? null }
  }, { THICK, STREET, PLAYER, WALL, EYE_Z, CELL, N, FIRST })
  const f = (v: number) => v.toFixed(3), whole = beerLambert()
  check(!seen.error, `the smoke draws without a validation error${seen.error ? `: ${seen.error}` : ''}`)
  check(Math.abs(seen.clear - 1) < 0.01, `with no smoke the surface keeps all its contrast (${f(seen.clear)})`)
  check(seen.player >= 0.33, `a player 4.7 m into thick smoke keeps at least a third of their contrast (${f(seen.player)})`)
  check(seen.player <= 0.75, `they are still in smoke, not in a clean room (${f(seen.player)}, at most 0.75)`)
  check(seen.past <= 0.05, `the same smoke hides a wall 15 m away (${f(seen.past)} left, at most 0.05)`)
  check(whole > 0.02 && whole < 0.3 && Math.abs(seen.street - whole) <= 0.02, `smoke from 66 cells out is whole (${f(seen.street)} of the wall left, ${f(whole)} by Beer-Lambert)`)
  check(Math.abs(seen.masked - seen.player) <= 0.005, `with the reactive mask it is the same smoke (${f(seen.masked)} against ${f(seen.player)})`)
} catch (e) {
  check(false, `smoke-lens-gpu: ${(e as Error).message}`)
}
await finish('smoke-lens-gpu')
