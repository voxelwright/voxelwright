// #1867. The far model may win the race to cover a column, leaving a skipped sector,
// or lose it, leaving an opaque lot where a detailed arcade has air under its roof.
// Force both orders through the live GPU voxelizer. No city download or page streaming.
import { start } from './kit.mjs'

const { page: open, url, check, failures, finish } = await start()
try {
  const page = await open()
  await page.route('**/gi-mass', route => route.fulfill({ contentType: 'text/html', body: '<title>GI mass</title>' }))
  await page.goto(url + '/gi-mass')
  const rows = await page.evaluate(async () => {
    const { createWorldVoxelizer } = await import('/page/gi-world.ts')
    const { GLOBALS, sunlitText } = await import('/page/march/wgsl-lib.ts')
    const { GLOBALS_BYTES, EDITS_AT, EDITS, LIT_LETTERS } = await import('/page/march/config.ts')
    const { device } = await (await import('/probe/gpu.ts')).openGpu()
    const buffer = (size, usage) => device.createBuffer({ size, usage })
    const uniform = size => buffer(size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
    // One 4³ supersector per level. At the origin two walls (x < 0, z < 0)
    // meet under a deck (y >= 0). Each surface coincides with a sector boundary.
    const levels = Array.from({ length: 8 }, () => ({ grid: [4, 4, 4] }))
    const stride = 64 + 2 + 16 + 1, top = new Uint32Array(stride * levels.length)
    const world = {
      options: {}, levels, stride, farFrom: 5,
      topBuffer: buffer(top.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST),
      poolBuffer: buffer(16, GPUBufferUsage.STORAGE),
    }
    const globals = uniform(GLOBALS_BYTES), f = new Float32Array(GLOBALS_BYTES / 4), i = new Int32Array(f.buffer)
    i[15] = levels.length
    for (let l = 0; l < levels.length; l++) {
      const at = 36 + l * 20
      f.set([256, 256, 256], at + 4)
      i.set([-128, -128, -128], at + 12)
    }
    device.queue.writeBuffer(globals, 0, f)
    const sunMap = device.createTexture({ size: [1, 1, 1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
    const vox = await createWorldVoxelizer(device, world, { GLOBALS, sunlitText, LIT_LETTERS, EDITS },
      { globals, looks: uniform(EDITS_AT + EDITS * 32), sunMap: sunMap.createView({ dimension: '2d-array' }) }, [8, 8, 8])
    const module = device.createShaderModule({ code: /* wgsl */ `
      @group(0) @binding(0) var grid: texture_3d<f32>;
      @group(0) @binding(1) var<storage, read_write> solid: array<u32>;
      @compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) p: vec3u) {
        solid[p.x + 8u * (p.y + 8u * p.z)] = u32(textureLoad(grid, p, 0).a >= 0.5);
      }` })
    const pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
    const bytes = 512 * 4, out = buffer(bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC)
    const back = buffer(3 * bytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST)
    // Also exercise a shorter far reach and the landmark limit with no far model.
    const rows = []
    for (const farFrom of [5, 4, Infinity]) for (const filled of [false, true]) {
      world.farFrom = farFrom
      for (let l = 0; l < levels.length; l++) {
        const base = stride * l
        top.fill(0xffffffff, base + 64, base + 66)
        for (let j = 0; j < 64; j++) {
          const detailed = (j & 2) === 0 || (j & 8) === 0 || (j & 32) !== 0
          top[base + j] = (l >= Math.min(farFrom, 5) ? filled : detailed) ? 0x8000000e : 0
        }
      }
      device.queue.writeBuffer(world.topBuffer, 0, top)
      const enc = device.createCommandEncoder()
      const grids = vox.voxelize(enc, { cameraPosCells: [0, 0, 0], anchor: [0, 0, 0], day: 1, dark: 0, forceFull: true })
      for (let c = 0; c < 3; c++) {
        const pass = enc.beginComputePass()
        pass.setPipeline(pipe)
        pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
          { binding: 0, resource: grids[c].albedoOpacity }, { binding: 1, resource: { buffer: out } },
        ] }))
        pass.dispatchWorkgroups(1, 1, 8)
        pass.end()
        enc.copyBufferToBuffer(out, 0, back, c * bytes, bytes)
      }
      device.queue.submit([enc.finish()])
      await back.mapAsync(GPUMapMode.READ)
      const data = new Uint32Array(back.getMappedRange())
      for (let c = 0; c < 3; c++) {
        let blocked = 0, holes = 0
        for (let j = 0; j < 512; j++) {
          const solid = data[c * 512 + j]
          if ((j & 4) === 0 || (j & 32) !== 0 || (j & 256) === 0) holes += 1 - solid
          else blocked += solid
        }
        rows.push({ farFrom, filled, c, blocked, holes })
      }
      back.unmap()
    }
    vox.destroy()
    device.destroy()
    return rows
  })
  for (const r of rows) check(!r.blocked && !r.holes,
    `far from ${r.farFrom}, ${r.filled ? 'filled' : 'skipped'}, cascade ${r.c}: ${r.blocked}/64 air cells blocked, ${r.holes}/448 wall or deck cells missing`)
} catch (error) {
  failures.push(String(error))
} finally {
  await finish('gi-mass')
}
