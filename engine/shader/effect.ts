// A separable image filter. Authors own the tap function and its resource
// edges. Only the adapter can load or store texels and choose dispatch sizes.
import type { RenderGraph, RgTextureHandle } from '../render/index.ts'
import { shaderBundle } from './bundle.ts'
import { packParams, wgslNames } from './emit-wgsl.ts'
import { formatDiagnostic } from './index.ts'
import { checked, previewPipelineCache } from './preview.ts'
import { createComputePipelineAsync } from '../page/pipeline-registry.ts'

interface Kernel {
  readonly name: string
  readonly axis: 'x' | 'y'
  readonly read: string
  readonly write: string
}

export interface ImageEffect {
  readonly shader: string
  readonly format: GPUTextureFormat
  readonly input: string
  readonly output: string
  readonly kernels: readonly Kernel[]
}

const tile = 8
const slot = { params: 0, read: 1, write: 2 } as const

export function compileEffect(files: ReadonlyMap<string, string>, effect: ImageEffect) {
  const { input, output, format, shader, kernels } = structuredClone(effect)
  if (typeof shader !== 'string' || Object.keys(effect).some(key => !['shader', 'input', 'output', 'format', 'kernels'].includes(key))) {
    throw new Error('Expected an image effect with one shared shader')
  }
  if (format !== 'rgba8unorm') throw new Error('Expected linear rgba8unorm')
  if (!Array.isArray(kernels) || kernels.length !== 2) throw new Error('Expected two kernels')
  if (kernels.some(k => !k || Object.keys(k).some(key => !['name', 'axis', 'read', 'write'].includes(key)))) {
    throw new Error('A kernel declares only name, axis, read and write')
  }
  const names = [input, output, ...kernels.flatMap(k => [k.name, k.read, k.write])]
  if (names.some(n => typeof n !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(n))) {
    throw new Error('Expected an image or kernel identifier')
  }
  if (input === output || kernels.some(k => k.read === k.write || k.write === input)) {
    throw new Error('Overlapping image reads and writes')
  }
  const x = kernels.find(k => k.axis === 'x')
  const y = kernels.find(k => k.axis === 'y')
  if (!x || !y || x.name === y.name) throw new Error('Expected distinct x and y kernels')
  if (x.read === y.write && y.read === x.write) throw new Error('Cyclic image dependency')
  if (x.read !== input || y.write !== output || x.write !== y.read) {
    throw new Error('Expected input → x → y → output')
  }

  const program = shaderBundle(files).compile(shader, 'compute')
  if (!program.ok) throw new Error(program.diagnostics.map(d => formatDiagnostic(files, d)).join('\n'))
  const { ir } = program
  const [radius] = ir.params
  if (ir.inputs.length !== 2 || ir.inputs[0].name !== 'texel' || ir.inputs[0].type !== 'vec4' ||
      ir.inputs[1].name !== 'offset' || ir.inputs[1].type !== 'float' ||
      ir.outputs.length !== 1 || ir.outputs[0].name !== 'contribution' || ir.outputs[0].type !== 'vec4') {
    throw new Error('Expected (texel: vec4, offset: float) → contribution: vec4')
  }
  if (ir.params.length !== 1 || radius.name !== 'radius' || radius.type !== 'float' ||
      radius.defaultValue.kind !== 'scalar' || !Number.isInteger(radius.defaultValue.value) ||
      !radius.range || radius.range.min < 1 || radius.range.max > 16) {
    throw new Error('Expected a bounded integer radius within 1..16')
  }
  const fn = wgslNames(ir)
  const code = program.wgsl + `
@group(0) @binding(${slot.params}) var<uniform> controls: ${fn.params};
@group(0) @binding(${slot.read}) var sourceImage: texture_2d<f32>;
@group(0) @binding(${slot.write}) var resultImage: texture_storage_2d<${format}, write>;

fn filterLine(pos: vec2i, axis: vec2i) {
  let size = vec2i(textureDimensions(sourceImage));
  if (all(pos < size)) {
    let r = i32(controls.radius);
    var total = vec4f(0);
    for (var i = -r; i <= r; i++) {
      let at = clamp(pos + axis * i, vec2i(0), size - vec2i(1));
      let texel = textureLoad(sourceImage, at, 0);
      total += ${fn.evaluate}(${fn.input}(texel, f32(i)), controls).contribution;
    }
    textureStore(resultImage, pos, total);
  }
}
` + kernels.map(k => `
@compute @workgroup_size(${tile}, ${tile})
fn kernel_${k.name}(@builtin(global_invocation_id) id: vec3u) {
  filterLine(vec2i(id.xy), vec2i(${k.axis === 'x' ? '1, 0' : '0, 1'}));
}
`).join('')
  return { code, format, input, output, intermediate: x.write, kernels,
    radius: radius.defaultValue.value, bytes: packParams(ir) }
}

type Program = ReturnType<typeof compileEffect>

async function build(device: GPUDevice, { code, format, kernels, bytes }: Program) {
  const visibility = GPUShaderStage.COMPUTE
  const module = await checked(device, () => device.createShaderModule({ code }))
  const error = (await module.getCompilationInfo()).messages.find(m => m.type === 'error')
  if (error) throw new Error(error.message)
  const layout = await checked(device, () => device.createPipelineLayout({ bindGroupLayouts: [
    device.createBindGroupLayout({ entries: [
      { binding: slot.params, visibility, buffer: { minBindingSize: bytes.byteLength } },
      { binding: slot.read, visibility, texture: {} },
      { binding: slot.write, visibility, storageTexture: { format } },
    ] }),
  ] }))
  return Promise.all(kernels.map(k => createComputePipelineAsync(device, {
    label: k.name, layout, compute: { module, entryPoint: 'kernel_' + k.name },
  }, { warmPhase: 'studio' })))
}

export function createEffectPreview(device: GPUDevice) {
  const cache = previewPipelineCache<GPUComputePipeline[]>()
  // Immutable controls let two recorded graphs use different radii even
  // before either is submitted. At most 16 tiny buffers per preview.
  const controls = new Map<number, GPUBuffer>()
  let generation = 0
  let closed = false
  let live: { program: Program; passes: ReturnType<typeof bindPass>[] } | undefined

  function bindPass(pipeline: GPUComputePipeline, buffer: GPUBuffer) {
    const layout = pipeline.getBindGroupLayout(0)
    let last: { read: GPUTextureView; write: GPUTextureView; group: GPUBindGroup } | undefined
    function bind(read: GPUTextureView, write: GPUTextureView) {
      if (!last || last.read !== read || last.write !== write) {
        const group = device.createBindGroup({ layout, entries: [
          { binding: slot.params, resource: { buffer } },
          { binding: slot.read, resource: read },
          { binding: slot.write, resource: write },
        ] })
        last = { read, write, group }
      }
      return last.group
    }
    return { pipeline, bind }
  }

  async function apply(files: ReadonlyMap<string, string>, effect: ImageEffect) {
    if (closed) throw new Error('Effect preview destroyed')
    const ticket = ++generation
    const program = compileEffect(files, effect)
    const pipelines = await cache.get(program.code, () => build(device, program))
    if (ticket !== generation) return false
    const { radius, bytes } = program
    let buffer = controls.get(radius)
    if (!buffer) {
      let pending: GPUBuffer | undefined
      try {
        buffer = await checked(device, () => {
          pending = device.createBuffer({ size: bytes.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
          device.queue.writeBuffer(pending, 0, bytes)
          return pending
        })
        if (ticket !== generation) return false
        controls.set(radius, buffer)
        pending = undefined
      } finally { pending?.destroy() }
    }
    live = { program, passes: pipelines.map(p => bindPass(p, buffer)) }
    return true
  }

  // The host imports whole images once per frame, using their default views.
  function schedule(graph: RenderGraph, input: RgTextureHandle, output: RgTextureHandle, enabled: boolean, timing?: GPUComputePassTimestampWrites) {
    if (!enabled || !live) return input
    const { program, passes } = live
    const source = graph.resolveTexture(input)
    const target = graph.resolveTexture(output)
    if (source === target || graph.resolveView(input) === graph.resolveView(output)) throw new Error('Overlapping images')
    const { width, height } = source
    const { format, intermediate } = program
    for (const image of [source, target]) {
      // An sRGB input view decodes to linear on textureLoad. Both storage
      // writes, including the graph intermediate, stay linear rgba8unorm.
      const decoded = image === source && image.format === 'rgba8unorm-srgb'
      if ((!decoded && image.format !== format) || image.dimension !== '2d' || image.depthOrArrayLayers !== 1 ||
          image.mipLevelCount !== 1 || image.sampleCount !== 1 || image.width !== width || image.height !== height) {
        throw new Error('Expected equally sized single-level 2D ' + format + ' images')
      }
    }
    if (!(source.usage & GPUTextureUsage.TEXTURE_BINDING) || !(target.usage & GPUTextureUsage.STORAGE_BINDING)) {
      throw new Error('Expected a readable input and storage output')
    }
    const scratch = graph.createTransient({ label: intermediate, size: [width, height], format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING })
    for (const [i, kernel] of program.kernels.entries()) {
      const read = kernel.read === program.input ? input : scratch
      const write = kernel.write === program.output ? output : scratch
      const { pipeline, bind } = passes[i]
      graph.addPass({
        kind: 'compute', name: kernel.name, reads: [read], writes: [write],
        timestampWrites: timing && (kernel.axis === 'x'
          ? { querySet: timing.querySet, beginningOfPassWriteIndex: timing.beginningOfPassWriteIndex }
          : { querySet: timing.querySet, endOfPassWriteIndex: timing.endOfPassWriteIndex }),
        execute({ encoder, resolveView, timestampWrites }) {
          const group = bind(resolveView(read), resolveView(write))
          const pass = encoder.beginComputePass({ label: kernel.name, timestampWrites })
          pass.setPipeline(pipeline)
          pass.setBindGroup(0, group)
          pass.dispatchWorkgroups(Math.ceil(width / tile), Math.ceil(height / tile))
          pass.end()
        },
      })
    }
    return output
  }

  return {
    apply, schedule,
    destroy() {
      closed = true
      generation++
      live = undefined
      cache.clear()
      for (const buffer of controls.values()) buffer.destroy()
      controls.clear()
    },
  }
}
