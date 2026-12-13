import type { BoundTextures } from './textures.ts'
import { createRenderPipelineAsync } from '../page/pipeline-registry.ts'

// A standalone WebGPU stage. Keep render-pass timing independent of pixel transfers.
export const rows = 96
export const width = 896, height = 512
const targets = ['rgba32float', 'rgba16float', 'rgba8unorm-srgb'] as const
const bytes = [16, 8, 4]

export function createFixture(device: GPUDevice) {
  const textures = targets.map(format => device.createTexture({
    size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  }))
  const colorAttachments = textures.map((texture, i): GPURenderPassColorAttachment => ({
    view: texture.createView(), loadOp: 'clear', storeOp: 'store',
    clearValue: i === 2 ? [0.012, 0.017, 0.026, 1] : [0, 0, 0, 0],
  }))
  const stride = bytes.map(n => width * n) // all rows aligned to 256 bytes
  const offsets = [0, stride[0] * height, (stride[0] + stride[1]) * height]
  const read = device.createBuffer({
    size: offsets[2] + stride[2] * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  })
  const scene = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const layout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
  ] })
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
  const uniforms: GPUBuffer[] = []
  async function compile(code: string, data: ArrayBuffer, maps?: BoundTextures) {
    const start = performance.now()
    const module = device.createShaderModule({ code })
    const errors = (await module.getCompilationInfo()).messages.filter(m => m.type === 'error')
    if (errors.length) throw new Error(errors.map(m => `${m.lineNum}:${m.linePos} ${m.message}`).join('\n'))
    const pipeline = await createRenderPipelineAsync(device, {
      layout: maps ? device.createPipelineLayout({ bindGroupLayouts: [layout, maps.layout] }) : pipelineLayout,
      primitive: { topology: 'triangle-strip' },
      vertex: { module, entryPoint: 'vertex' },
      fragment: { module, entryPoint: 'fragment', targets: targets.map(format => ({ format })) },
    }, { warmPhase: 'studio' })
    const compileMs = performance.now() - start
    const params = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    uniforms.push(params)
    device.queue.writeBuffer(params, 0, data)
    const group = device.createBindGroup({ layout, entries: [
      { binding: 0, resource: { buffer: params } }, { binding: 1, resource: { buffer: scene } },
    ] })
    return { pipeline, group, maps, compileMs }
  }

  type Draw = Awaited<ReturnType<typeof compile>>
  function draw(program: Draw, timestampWrites?: GPURenderPassTimestampWrites) {
    const encoder = device.createCommandEncoder()
    const pass = encoder.beginRenderPass({ colorAttachments, timestampWrites })
    pass.setPipeline(program.pipeline)
    pass.setBindGroup(0, program.group)
    if (program.maps) pass.setBindGroup(program.maps.index, program.maps.group)
    pass.draw(2 * (rows + 1))
    pass.end()
    return encoder
  }

  async function capture(program: Draw) {
    const encoder = draw(program)
    textures.forEach((texture, i) => encoder.copyTextureToBuffer({ texture },
      { buffer: read, offset: offsets[i], bytesPerRow: stride[i] }, [width, height]))
    device.queue.submit([encoder.finish()])
    await read.mapAsync(GPUMapMode.READ)
    try {
      const data = read.getMappedRange().slice(0)
      const length = width * height * 4
      return {
        material: new Float32Array(data, offsets[0], length), // linear albedo RGB, roughness
        masks: new Uint16Array(data, offsets[1], length), // half floats: paint/wet, marking, N.V, coverage
        lit: new Uint8ClampedArray(data, offsets[2], length), // sRGB, opaque
      }
    } finally { read.unmap() }
  }

  const querySet = device.features.has('timestamp-query') ? device.createQuerySet({ type: 'timestamp', count: 2 }) : null
  const resolve = querySet && device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
  async function measureCommands(record: (writes?: GPURenderPassTimestampWrites) => GPUCommandEncoder) {
    const start = performance.now()
    const encoder = record(querySet ? { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } : undefined)
    if (querySet && resolve) {
      encoder.resolveQuerySet(querySet, 0, 2, resolve, 0)
      encoder.copyBufferToBuffer(resolve, 0, read, 0, 16)
    }
    device.queue.submit([encoder.finish()])
    if (!querySet) {
      await device.queue.onSubmittedWorkDone()
      return performance.now() - start
    }
    await read.mapAsync(GPUMapMode.READ, 0, 16)
    try {
      const [a, b] = new BigUint64Array(read.getMappedRange(0, 16))
      return Number(b - a) / 1e6
    } finally { read.unmap() }
  }

  return {
    compile, capture, measureCommands,
    measure: (program: Draw) => measureCommands(writes => draw(program, writes)),
    pose(tilt: number, key: [number, number, number]) {
      device.queue.writeBuffer(scene, 0, new Float32Array([...key, tilt]))
    },
    destroy() {
      for (const resource of [...textures, ...uniforms, scene, read, querySet, resolve]) resource?.destroy()
    },
  }
}
