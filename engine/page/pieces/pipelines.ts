import { DEPTH, shader } from '../../probe/gpu.ts'
import { VELOCITY_FORMAT } from '../march.ts'
import type { PieceIndirectCuller } from '../pieces-indirect.ts'
import { createRenderPipeline, createRenderPipelineAsync } from '../pipeline-registry.ts'
import { CODE, pieceCode, PIECE_INDIRECT_WGSL } from './shader.ts'

// A pass always uses a complete set: opaque, nearest glass depth, tint, glint.
export type Pipes = readonly GPURenderPipeline[]

export function createPiecePipelines(
  device: GPUDevice, format: GPUTextureFormat, own: GPUBindGroupLayout, shared: GPUBindGroupLayout,
  layout: GPUPipelineLayout, indirectLayout: GPUPipelineLayout, indirectCuller: PieceIndirectCuller,
  options?: { warmVelocity?: boolean; warmReflection?: boolean },
) {
  const drawnIndirect = (mod: GPUShaderModule, entryPoint: string, glass?: GPUBlendComponent, near = false, writeVel = false, velWriteMask = true, targetFormat = format): GPURenderPipelineDescriptor => ({
    label: `pieces-indirect ${entryPoint}`,
    layout: indirectLayout,
    vertex: {
      module: mod,
      entryPoint: 'vs',
      ...(glass || near ? { constants: { SOLID_CULL: 0 } } : {}),
      buffers: [],
    },
    fragment: {
      module: mod,
      entryPoint,
      targets: [
        { format: targetFormat, ...(near ? { writeMask: 0 } : glass ? { blend: { color: glass, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } } } : {}) },
        ...(writeVel ? [{ format: VELOCITY_FORMAT, ...(velWriteMask ? {} : { writeMask: 0 }) }] : []),
      ],
    },
    primitive: { topology: 'triangle-strip', cullMode: glass || near ? 'none' : 'back' },
    depthStencil: { format: DEPTH, depthWriteEnabled: !glass || near, depthCompare: glass && !near ? 'greater-equal' : 'greater' },
  })
  const drawn = (mod: GPUShaderModule, entryPoint: string, glass?: GPUBlendComponent, near = false, writeVel = false, velWriteMask = true, targetFormat = format, ghost = false): GPURenderPipelineDescriptor => ({
    label: `pieces ${entryPoint}${ghost ? ' ghost' : ''}`, layout,
    vertex: {
      module: mod,
      entryPoint: 'vs',
      ...(glass || near ? { constants: { SOLID_CULL: 0 } } : {}),
      buffers: [{ arrayStride: 24, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'uint32' }, { shaderLocation: 1, offset: 4, format: 'uint32' }, { shaderLocation: 2, offset: 8, format: 'uint32x4' }] }],
    },
    fragment: {
      module: mod,
      entryPoint,
      ...(ghost ? { constants: { GHOST: 1 } } : {}),
      targets: [
        { format: targetFormat, ...(near ? { writeMask: 0 } : glass ? { blend: { color: glass, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } } } : {}) },
        ...(writeVel ? [{ format: VELOCITY_FORMAT, ...(velWriteMask ? {} : { writeMask: 0 }) }] : []),
      ],
    },
    primitive: { topology: 'triangle-strip', cullMode: glass || near ? 'none' : 'back' },
    // The glass after everything solid: its nearest pane's depth laid (near), then tinted and lit at that depth only.
    depthStencil: { format: DEPTH, depthWriteEnabled: !glass || near, depthCompare: glass && !near ? 'greater-equal' : 'greater' },
  })
  let piecesMod: GPUShaderModule | null = null
  let ghostPipeline: GPURenderPipeline | null = null
  let ghostPipelineVel: GPURenderPipeline | null = null
  let ghostAlphaPipeline: GPURenderPipeline | null = null
  const ensureGhostPipe = (writeVel: boolean, alpha: boolean): GPURenderPipeline | null => {
    if (!piecesMod) return null
    if (alpha) return (ghostAlphaPipeline ??= createRenderPipeline(device, drawn(piecesMod, 'fs', undefined, false, false, true, 'rgba16float', true), { warmPhase: 'first5m', allowSync: true }))
    if (writeVel) return (ghostPipelineVel ??= createRenderPipeline(device, drawn(piecesMod, 'fs_vel', undefined, false, true, true, format, true), { warmPhase: 'first5m', allowSync: true }))
    return (ghostPipeline ??= createRenderPipeline(device, drawn(piecesMod, 'fs', undefined, false, false, true, format, true), { warmPhase: 'first5m', allowSync: true }))
  }
  let colour: Pipes | undefined, velocity: Pipes | undefined, alphaPipes: Pipes | undefined
  let indirectColour: Pipes | undefined, indirectVelocity: Pipes | undefined
  let colourWarm: Promise<void> | undefined, velocityWarm: Promise<void> | undefined, reflectionWarm: Promise<void> | undefined
  let directModule: Promise<GPUShaderModule> | undefined, indirectModule: Promise<GPUShaderModule> | undefined
  const specs = [
    ['fs', undefined, false, true],
    ['fs_near', undefined, true, true],
    ['fs_tint', { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, false, false],
    ['fs_glint', { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, false, false],
  ] as const
  const inBrowser = typeof requestAnimationFrame === 'function'
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent ?? '') : ''
  const isWebKitBrowser = inBrowser && /AppleWebKit/i.test(ua) && !/(?:Chrome|Chromium|Edg|OPR|Firefox)\//i.test(ua)
  const yieldPieceCompile = (): Promise<void> => new Promise<void>((resolve) => {
    if (!inBrowser) { resolve(); return }
    requestAnimationFrame(() => setTimeout(resolve, 16))
  })
  const buildSet = async (indirect: boolean, writeVel: boolean, targetFormat = format): Promise<Pipes> => {
    const mod = indirect
      ? await (indirectModule ??= shader(device, 'pieces-indirect', PIECE_INDIRECT_WGSL))
      : await (directModule ??= shader(device, 'pieces', CODE).catch((err) => { directModule = undefined; throw err }))
    if (!indirect) piecesMod = mod
    const describe = indirect ? drawnIndirect : drawn
    const compile = ([ep, glass, near, mask]: typeof specs[number]) =>
      createRenderPipelineAsync(device, describe(mod, writeVel ? ep + '_vel' : ep, glass, near, writeVel, mask, targetFormat), { warmPhase: 'first5m' })
    if (isWebKitBrowser) {
      const pipes = []
      for (const spec of specs) {
        if (pipes.length) await yieldPieceCompile()
        pipes.push(await compile(spec))
      }
      return pipes
    }
    return Promise.all(specs.map(compile))
  }
  // A mode change during boot can ask for a second set before the first
  // finishes. Keep the same one-at-a-time Metal limit across those requests.
  let serial: Promise<unknown> = Promise.resolve()
  const compileSet = (...args: Parameters<typeof buildSet>): Promise<Pipes> => {
    if (!isWebKitBrowser) return buildSet(...args)
    const next = serial.then(() => buildSet(...args))
    serial = next.catch(() => {})
    return next
  }
  let retryReflectionAt = 0
  const warmReflection = (): Promise<void> => {
    if (format === 'rgba16float' || alphaPipes || performance.now() < retryReflectionAt) return Promise.resolve()
    return reflectionWarm ??= compileSet(false, false, 'rgba16float').then((ap) => { alphaPipes = ap }, (e) => {
      reflectionWarm = undefined
      retryReflectionAt = performance.now() + 5000
      console.error('pieces reflection pipeline failed', e)
    })
  }
  const warmMode = (writeVel: boolean): Promise<void> => {
    const skipIndirect = isWebKitBrowser
    const directP = compileSet(false, writeVel).then((pipes) => {
      if (writeVel) velocity = pipes
      else colour = pipes
    })
    if (skipIndirect) return directP
    const indirectP = Promise.all([compileSet(true, writeVel), indirectCuller.warm()]).then(([pipes]) => {
      if (writeVel) indirectVelocity = pipes
      else indirectColour = pipes
    }, (e) => { console.warn('pieces indirect pipeline failed, keeping direct fallback', e) })
    return Promise.all([directP, indirectP]).then(() => undefined)
  }
  let retryVelocityAt = 0
  const warmVelocity = () => velocityWarm ??= warmMode(true).catch((e) => {
    velocityWarm = undefined
    retryVelocityAt = performance.now() + 5000
    console.error('pieces velocity pipeline failed, keeping colour', e)
  })
  const ensureVelocity = () => {
    if (velocity) return true
    if (!velocityWarm && performance.now() >= retryVelocityAt) void warmVelocity()
    return false
  }
  const warm = (): Promise<void> => colourWarm ??= (async () => {
    await Promise.all([warmMode(false), options?.warmVelocity !== false ? warmVelocity() : undefined])
    if (options?.warmReflection !== false) void warmReflection()
  })().catch((e) => { colourWarm = undefined; console.error('pieces pipeline failed', e) })

  // Lazily initialized workbench shader probe pipelines (zero compile cost outside `workbench.pick`).
  let probeBgl2: GPUBindGroupLayout | null = null
  let probeSolidPipe: GPURenderPipeline | null = null
  let probeGlassPipe: GPURenderPipeline | null = null
  const ensureProbePipelines = () => {
    if (probeSolidPipe) return
    const pMod = device.createShaderModule({ label: 'pieces-probe', code: pieceCode(true) })
    probeBgl2 = device.createBindGroupLayout({
      label: 'pieces-probe-bgl2',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      ],
    })
    const pLayout = device.createPipelineLayout({ bindGroupLayouts: [own, shared, probeBgl2] })
    const vState: GPUVertexState = {
      module: pMod,
      entryPoint: 'vs',
      buffers: [{ arrayStride: 24, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'uint32' }, { shaderLocation: 1, offset: 4, format: 'uint32' }, { shaderLocation: 2, offset: 8, format: 'uint32x4' }] }],
    }
    const makeProbe = (entryPoint: string, glass: boolean) => createRenderPipeline(device, {
      label: `pieces-probe-${entryPoint}`,
      layout: pLayout,
      vertex: glass ? { ...vState, constants: { SOLID_CULL: 0 } } : vState,
      fragment: {
        module: pMod,
        entryPoint,
        targets: [{ format, writeMask: 0 }],
      },
      primitive: { topology: 'triangle-strip', cullMode: glass ? 'none' : 'back' },
    }, { warmPhase: 'studio', allowSync: true })
    probeSolidPipe = makeProbe('fs', false)
    probeGlassPipe = makeProbe('fs_probe_glass', true)
  }

  return {
    warm, warmReflection, ensureVelocity, ensureGhostPipe, ensureProbePipelines,
    get colour() { return colour },
    get velocity() { return velocity },
    get alphaPipes() { return alphaPipes },
    get indirectColour() { return indirectColour },
    get indirectVelocity() { return indirectVelocity },
    get probeBgl2() { return probeBgl2 },
    get probeSolidPipe() { return probeSolidPipe },
    get probeGlassPipe() { return probeGlassPipe },
  }
}

export type PiecePipelines = ReturnType<typeof createPiecePipelines>
