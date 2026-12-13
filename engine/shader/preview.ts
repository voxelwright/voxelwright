// One live surface on one device. Keep the portable revision separate from its
// GPU resources so a replacement device never sees an old handle.
import { compileShader } from './compile.ts'
import { emitWgsl, packParams } from './emit-wgsl.ts'
import type { Material } from './material.ts'
import { bindTextures } from './textures.ts'
import type { CompileResult, Diagnostic, ShaderIr, Span } from './types.ts'

export interface PreviewEdit {
  readonly material: Material
  readonly instance: string
  readonly revision: string
  /** Package paths to tightly packed, base-level texels. Replace the dictionary to change pixels. */
  readonly assets?: Readonly<Record<string, { width: number; height: number; data: Uint8Array<ArrayBuffer> }>>
}
export type PreviewResult =
  | { status: 'applied'; revision: string }
  | { status: 'cancelled' }
  | { status: 'error'; diagnostics: readonly Diagnostic[] }

type Program = Extract<CompileResult, { ok: true }>
export interface PreviewAdapter<T> {
  readonly meshLayouts: readonly GPUBindGroupLayout[]
  surface(ir: ShaderIr): string
  pipelines(module: GPUShaderModule, layout: GPUPipelineLayout): Promise<T>
}

export function diagnostic(span: Span, message: string): Diagnostic {
  return { severity: 'error', code: 'E400', span, message }
}

// Never hold a device-wide error scope across a yield to the renderer.
export async function checked<T>(device: GPUDevice, create: () => T): Promise<T> {
  device.pushErrorScope('out-of-memory')
  device.pushErrorScope('internal')
  device.pushErrorScope('validation')
  try { return create() } finally {
    const errors = await Promise.all([device.popErrorScope(), device.popErrorScope(), device.popErrorScope()])
    const error = errors.find(Boolean)
    if (error) throw new Error(error.message)
  }
}

async function bindings(device: GPUDevice, first: number, ir: ShaderIr, edit: PreviewEdit, bytes: ArrayBuffer, signal: AbortSignal) {
  const owned: (GPUBuffer | GPUTexture)[] = []
  const destroy = () => {
    for (const resource of owned) resource.destroy()
    owned.length = 0
  }
  signal.addEventListener('abort', destroy, { once: true })
  try {
    const inputs: Record<string, GPUTexture> = Object.create(null)
    const { buffer, layout, group } = await checked(device, () => {
      const buffer = device.createBuffer({ label: 'preview-params', size: bytes.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      owned.push(buffer)
      device.queue.writeBuffer(buffer, 0, bytes)
      const layout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { minBindingSize: bytes.byteLength } },
      ] })
      const group = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer } }] })
      for (const map of ir.textures) {
        const { width, height, data } = edit.assets![edit.material.resources[map.name]]
        const size = [width, height]
        const texture = device.createTexture({ label: 'preview-' + map.name, size, format: map.format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        owned.push(texture)
        device.queue.writeTexture({ texture }, data, { bytesPerRow: data.byteLength / height }, size)
        inputs[map.name] = texture
      }
      return { buffer, layout, group }
    })
    signal.throwIfAborted()
    const maps = await bindTextures(device, ir.textures, inputs, first + 1)
    return {
      buffer, destroy, layouts: maps ? [layout, maps.layout] : [layout],
      bind(pass: GPURenderPassEncoder) {
        pass.setBindGroup(first, group)
        if (maps) pass.setBindGroup(maps.index, maps.group)
      },
    }
  } catch (error) {
    destroy()
    throw error
  }
}

function validateResources(device: GPUDevice, ir: ShaderIr, edit: PreviewEdit, size: number) {
  if (size > device.limits.maxUniformBufferBindingSize) throw new Error('Parameter buffer exceeds device limit')
  // Leave room for the previous set while validating its replacement.
  let remaining = 32 << 20
  for (const map of ir.textures) {
    const path = edit.material.resources[map.name]
    const image = edit.assets?.[path]
    if (!image || !(image.data instanceof Uint8Array)) throw diagnostic(map.span, 'Missing texture ' + map.name)
    const { width, height, data } = image
    const limit = device.limits.maxTextureDimension2D
    if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= limit)
        || data.byteLength !== width * height * (map.format === 'r8unorm' ? 1 : 4)) {
      throw diagnostic(map.span, 'Expected a 2D ' + map.format + ' image for ' + map.name)
    }
    remaining -= data.byteLength
    if (remaining < 0) throw diagnostic(map.span, 'Preview textures exceed 32 MiB')
  }
}

// Each preview owns one device and a fixed adapter. Share in-flight builds,
// bound retained revisions and allow retry after a failed compilation.
export function previewPipelineCache<T>() {
  const cache = new Map<string, Promise<T>>()
  return {
    get(key: string, build: () => Promise<T>) {
      let pipeline = cache.get(key)
      if (!pipeline) {
        pipeline = build()
        cache.set(key, pipeline)
        if (cache.size > 6) cache.delete(cache.keys().next().value!)
        pipeline.catch(() => { if (cache.get(key) === pipeline) cache.delete(key) })
      }
      return pipeline
    },
    clear() { cache.clear() },
  }
}

export function createPreview<T>(device: GPUDevice, adapter: PreviewAdapter<T>) {
  type Resources = Awaited<ReturnType<typeof bindings>>
  let live: { program: Program; key: string; resources: Resources; pipelines: T; edit: PreviewEdit; assets: PreviewEdit['assets'] } | undefined
  let generation = 0
  let building: AbortController | undefined
  const first = adapter.meshLayouts.length
  function cancel() {
    generation++
    building?.abort()
    building = undefined
  }
  let closed = false
  // The adapter fixes vertex layouts, attachment formats and all pass states
  // for this device. Only emitted code and binding layouts vary between edits.
  const cache = previewPipelineCache<T>()

  async function build(program: Program, layouts: GPUBindGroupLayout[]) {
    const { ir } = program
    const source = ir.textures.length ? emitWgsl(ir, first + 1) : program.wgsl
    const code = source + adapter.surface(ir)
    device.pushErrorScope('validation')
    let module: GPUShaderModule
    let error: GPUError | null
    try { module = device.createShaderModule({ label: 'preview-material', code }) }
    finally { error = await device.popErrorScope() }
    const bad = (await module.getCompilationInfo()).messages.find(m => m.type === 'error')
    if (bad) {
      const lines = bad.offset >= source.length ? [] : source.slice(0, bad.offset).split('\n')
      const layer = lines.reverse().find(line => line.startsWith('  // layer '))
      throw diagnostic(ir.layers.find(l => layer === '  // layer ' + l.name)?.span ?? ir.span, bad.message)
    }
    if (error) throw new Error(error.message)
    const layout = await checked(device, () => device.createPipelineLayout({ bindGroupLayouts: [...adapter.meshLayouts, ...layouts] }))
    return adapter.pipelines(module, layout)
  }

  async function apply(input: PreviewEdit): Promise<PreviewResult> {
    cancel()
    const ticket = generation
    if (closed) return { status: 'cancelled' }
    let span: Span = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } }
    try {
      const { material, instance, revision, assets } = input
      const program = live?.edit.material.source === material.source ? live.program : compileShader(material.source)
      if (!program.ok) return { status: 'error', diagnostics: program.diagnostics }
      const ir = program.ir
      span = ir.span
      if (!Object.hasOwn(material.instances, instance)) throw new Error('Unknown instance ' + instance)
      const controls = material.instances[instance]
      for (const name of Object.keys(controls)) {
        if (!ir.params.some(p => p.name === name)) throw new Error('Unknown parameter ' + name)
      }
      const bytes = packParams(ir, controls)
      const key = program === live?.program ? live.key : JSON.stringify([program.wgsl, bytes.byteLength,
        ir.inputLayout.fields, ir.outputLayout.fields,
        ir.textures.map(m => [m.format, m.filter, m.binding, m.samplerBinding])])
      const same = live && key === live.key && (!ir.textures.length || assets === live.assets) &&
        ir.textures.every(m => material.resources[m.name] === live!.edit.material.resources[m.name])
      const edit = { material: structuredClone(material), instance, revision }
      if (live && same) {
        device.queue.writeBuffer(live.resources.buffer, 0, bytes)
        live.program = program
        live.edit = { ...edit, assets: live.edit.assets }
      } else {
        validateResources(device, ir, input, bytes.byteLength)
        const snapshot = { ...edit, assets: Object.fromEntries(ir.textures.map(m => {
          const path = material.resources[m.name]
          const image = assets![path]
          return [path, { width: image.width, height: image.height, data: new Uint8Array(image.data) }]
        })) }
        building = new AbortController()
        const pending = await bindings(device, first, ir, snapshot, bytes, building.signal)
        if (ticket !== generation) return { status: 'cancelled' }
        const pipelines = await cache.get(key, () => build(program, pending.layouts))
        if (ticket !== generation) return { status: 'cancelled' }
        const old = live
        live = { program, key, edit: snapshot, assets, resources: pending, pipelines }
        building = undefined
        old?.resources.destroy()
      }
      return { status: 'applied', revision }
    } catch (error) {
      if (ticket !== generation) return { status: 'cancelled' }
      const issue = error && typeof error === 'object' && 'span' in error ? error as Diagnostic : diagnostic(span, String(error))
      return { status: 'error', diagnostics: [issue] }
    } finally {
      if (ticket === generation && building) cancel()
    }
  }

  function destroy() {
    closed = true
    cancel()
    live?.resources.destroy()
    live = undefined
    cache.clear()
  }
  return {
    apply, destroy,
    cancel,
    get current() { return live },
  }
}
