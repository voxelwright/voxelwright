// Layer 1 of the hardware UI (#1360): a DOM-free WebGPU renderer. It takes a primitive list (primitives.ts), a #1351
// build (theme.ts) and, each frame, the scene's pre-tonemap HDR picture, and draws the hardware over the picture the
// glow pass has just written. It knows nothing of pages: a game, Studio or a test harness calls `encode` with its own
// encoder and textures. Nothing here runs at import, so Node can load the module.
//
// Per frame, when there is something to draw: one compute pass builds the scene pyramid (a quarter of the
// target, then halves), and one pass draws every primitive as an instanced quad. With nothing to draw it records no
// pass at all. Passes are labelled `hw-ui-*`, so the frame-cost stamps (gpu-frame-cost.ts) time them by name.

import { MAX_PRIMS, PRIM_BYTES, PRIM_LAYOUT, PRIM_WORDS, packPrimitives, type HwPrimitive } from './primitives.ts'
import { THEME_BYTES, themeFromBuild, type HwTheme } from './theme.ts'
import { DOWN_VEC4S, DOWN_WGSL, FRAME_VEC4S, uiWgsl } from './wgsl.ts'

/** The scene picture the pass reads: the HDR texture before tone mapping and the part of it in use. */
export interface HwSceneSource {
  readonly color: GPUTextureView
  /** Size of the drawn part, px. */
  readonly size: readonly [number, number]
  /** Size of the texture it sits in (grow-only allocations), px; defaults to `size`. */
  readonly allocSize?: readonly [number, number]
}

export interface HwUiFrame {
  /** Seconds, for the spectrum lighting mode. */
  time: number
  /** The exposure the picture was mapped with this frame (glow.ts `exposure()`). */
  exposure: number
  /** CSS px to target px. */
  scale: number
  /** A dedicated transparent UI layer can clear in the same tile pass. */
  clear?: boolean
}

export interface HwUiStats {
  primitives: number
  dropped: number
  pyramidLevels: number
  translucent: boolean
  /** Thread time of the last `encode`, ms. */
  encodeMs: number
}

export interface HwUiRenderer {
  setTheme(build: unknown): HwTheme
  setPrimitives(list: readonly HwPrimitive[]): void
  /** Records the pyramid and the UI pass into `encoder`, over `target`; returns whether anything was drawn. */
  encode(encoder: GPUCommandEncoder, scene: HwSceneSource, target: GPUTextureView, targetSize: readonly [number, number], frame: HwUiFrame): boolean
  stats(): HwUiStats
  destroy(): void
}

export interface HwUiOptions {
  /** Swapchain format the UI draws into. */
  format: GPUTextureFormat
  /** WGSL defining `fn displayColor(x: vec3f) -> vec3f`; the engine passes glow.ts `DISPLAY_TRANSFORM_WGSL`. */
  display?: string
}

/** Vertex attributes of one instance, from the shared layout table. */
export const PRIM_ATTRIBUTES: GPUVertexAttribute[] = Object.values(PRIM_LAYOUT).map(a => ({
  shaderLocation: a.location, offset: a.offset, format: a.format,
}))

/** Pyramid levels for a target: a quarter of it, halved until a side would drop under 2 px, six at most. */
export function pyramidSize(target: readonly [number, number]): { width: number; height: number; levels: number } {
  const width = Math.max(1, Math.ceil(target[0] / 4))
  const height = Math.max(1, Math.ceil(target[1] / 4))
  const levels = Math.max(1, Math.min(6, Math.floor(Math.log2(Math.max(1, Math.min(width, height))))))
  return { width, height, levels }
}

async function compiled(device: GPUDevice, label: string, code: string): Promise<GPUShaderModule> {
  const module = device.createShaderModule({ label, code })
  const info = await module.getCompilationInfo()
  const errors = info.messages.filter(m => m.type === 'error')
  if (errors.length) throw new Error(`${label}: ${errors.map(m => `${m.lineNum}:${m.linePos} ${m.message}`).join('; ')}`)
  return module
}

export async function createHwUiRenderer(device: GPUDevice, options: HwUiOptions): Promise<HwUiRenderer> {
  const [downModule, uiModule] = await Promise.all([
    compiled(device, 'hw-ui-down', DOWN_WGSL),
    compiled(device, 'hw-ui', uiWgsl(options.display)),
  ])
  const sampler = device.createSampler({ label: 'hw-ui', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' })

  const downLayout = device.createBindGroupLayout({
    label: 'hw-ui-down',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: 'rgba16float' } },
    ],
  })
  const uiLayout = device.createBindGroupLayout({
    label: 'hw-ui',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      // The vertex stage reads the pyramid's top for the scene's mean light.
      { binding: 3, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  })
  // Explicit layouts: the opaque variant drops the glass code, and its bind groups must still fit.
  const downPipe = await device.createComputePipelineAsync({
    label: 'hw-ui-down',
    layout: device.createPipelineLayout({ bindGroupLayouts: [downLayout] }),
    compute: { module: downModule, entryPoint: 'down' },
  })
  const uiPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [uiLayout] })
  const blend: GPUBlendState = {
    color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  }
  const uiPipe = (translucent: boolean) => device.createRenderPipelineAsync({
    label: translucent ? 'hw-ui-glass' : 'hw-ui-opaque',
    layout: uiPipeLayout,
    vertex: {
      module: uiModule, entryPoint: 'vsUi',
      buffers: [{ arrayStride: PRIM_BYTES, stepMode: 'instance', attributes: PRIM_ATTRIBUTES }],
    },
    fragment: { module: uiModule, entryPoint: 'fsUi', targets: [{ format: options.format, blend }], constants: { TRANSLUCENT: translucent ? 1 : 0 } },
    primitive: { topology: 'triangle-strip' },
  })
  const [opaquePipe, glassPipe] = await Promise.all([uiPipe(false), uiPipe(true)])

  const instances = device.createBuffer({ label: 'hw-ui-prims', size: MAX_PRIMS * PRIM_BYTES, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const staging = new ArrayBuffer(MAX_PRIMS * PRIM_BYTES)
  const f32 = new Float32Array(staging), u32 = new Uint32Array(staging)
  const frameBuf = device.createBuffer({ label: 'hw-ui-frame', size: FRAME_VEC4S * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const frameData = new Float32Array(FRAME_VEC4S * 4)
  const themeBuf = device.createBuffer({ label: 'hw-ui-theme', size: THEME_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })

  let theme = themeFromBuild()
  device.queue.writeBuffer(themeBuf, 0, theme.data)
  let list: readonly HwPrimitive[] = []
  let count = 0, dropped = 0, encodeMs = 0

  // The pyramid, remade when the target's size changes.
  interface Pyramid {
    key: string
    texture: GPUTexture
    full: GPUTextureView
    levels: GPUTextureView[]
    uniforms: GPUBuffer[]
    /** Level k > 0 reads level k - 1. */
    groups: GPUBindGroup[]
    /** Level 0 reads the scene, whose view may change from frame to frame (TAA on or off). */
    sceneGroups: WeakMap<GPUTextureView, GPUBindGroup>
    uiGroups: WeakMap<GPUTextureView, GPUBindGroup>
    levelCount: number
  }
  let pyramid: Pyramid | null = null
  const downData = new Float32Array(DOWN_VEC4S * 4)

  const makePyramid = (targetSize: readonly [number, number]): Pyramid => {
    const { width, height, levels } = pyramidSize(targetSize)
    const texture = device.createTexture({
      label: 'hw-ui-pyramid', size: [width, height], format: 'rgba16float', mipLevelCount: levels,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    })
    const views = Array.from({ length: levels }, (_, k) => texture.createView({ baseMipLevel: k, mipLevelCount: 1 }))
    const uniforms = Array.from({ length: levels }, (_, k) => device.createBuffer({ label: `hw-ui-down-${k}`, size: DOWN_VEC4S * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }))
    const groups: GPUBindGroup[] = []
    for (let k = 1; k < levels; k++) {
      const sw = Math.max(1, width >> (k - 1)), sh = Math.max(1, height >> (k - 1))
      // A whole source level: 4 taps a texel apart make a 4x4 tent, a little wider than the halving.
      downData.set([1, 1, 1 - 0.5 / sw, 1 - 0.5 / sh, 0.5 / sw, 0.5 / sh, 1 / sw, 1 / sh])
      device.queue.writeBuffer(uniforms[k], 0, downData)
      groups[k] = device.createBindGroup({ layout: downLayout, entries: [
        { binding: 0, resource: views[k - 1] }, { binding: 1, resource: sampler }, { binding: 2, resource: { buffer: uniforms[k] } },
        { binding: 3, resource: views[k] },
      ] })
    }
    return {
      key: `${targetSize[0]}x${targetSize[1]}`, texture, full: texture.createView(), levels: views, uniforms, groups,
      sceneGroups: new WeakMap(), uiGroups: new WeakMap(), levelCount: levels,
    }
  }

  const downPass: GPUComputePassDescriptor = { label: 'hw-ui-pyramid' }
  const uiAttachment: GPURenderPassColorAttachment = { view: null as unknown as GPUTextureView, loadOp: 'load', clearValue: [0, 0, 0, 0], storeOp: 'store' }
  const uiPass: GPURenderPassDescriptor = { label: 'hw-ui', colorAttachments: [uiAttachment] }

  return {
    setTheme(build) {
      theme = themeFromBuild(build)
      device.queue.writeBuffer(themeBuf, 0, theme.data)
      return theme
    },
    setPrimitives(next) { list = next },
    encode(encoder, scene, target, targetSize, frame) {
      const began = performance.now()
      count = packPrimitives(list, f32, u32, targetSize, frame.scale)
      dropped = Math.max(0, list.length - count)
      // Over the cap, nothing is drawn: the caller strips the CSS from every root it drew, so a cut list would leave
      // the omitted parts with no paint at all.
      if (count === 0 || list.length > MAX_PRIMS || targetSize[0] < 1 || targetSize[1] < 1) { encodeMs = performance.now() - began; return false }
      const key = `${targetSize[0]}x${targetSize[1]}`
      if (!pyramid || pyramid.key !== key) { pyramid?.texture.destroy(); for (const b of pyramid?.uniforms ?? []) b.destroy(); pyramid = makePyramid(targetSize) }
      const py = pyramid
      device.queue.writeBuffer(instances, 0, staging, 0, count * PRIM_WORDS * 4)

      // Level 0 from the scene's active part.
      const alloc = scene.allocSize ?? scene.size
      const ax = Math.max(1, alloc[0]), ay = Math.max(1, alloc[1])
      const uvMaxX = scene.size[0] / ax, uvMaxY = scene.size[1] / ay
      const hiX = Math.max(0.5 / ax, uvMaxX - 0.5 / ax), hiY = Math.max(0.5 / ay, uvMaxY - 0.5 / ay)
      downData.set([uvMaxX, uvMaxY, hiX, hiY, 0.5 / ax, 0.5 / ay, 1 / ax, 1 / ay])
      device.queue.writeBuffer(py.uniforms[0], 0, downData)
      let g0 = py.sceneGroups.get(scene.color)
      if (!g0) {
        g0 = device.createBindGroup({ layout: downLayout, entries: [
          { binding: 0, resource: scene.color }, { binding: 1, resource: sampler }, { binding: 2, resource: { buffer: py.uniforms[0] } },
          { binding: 3, resource: py.levels[0] },
        ] })
        py.sceneGroups.set(scene.color, g0)
      }
      // Each dispatch reads the previous mip and writes only the next one.
      // A single compute pass keeps all levels in order without reopening attachments.
      const reduce = encoder.beginComputePass(downPass)
      reduce.setPipeline(downPipe)
      for (let k = 0; k < py.levelCount; k++) {
        reduce.setBindGroup(0, k === 0 ? g0 : py.groups[k])
        reduce.dispatchWorkgroups(Math.ceil((py.texture.width >> k) / 8), Math.ceil((py.texture.height >> k) / 8))
      }
      reduce.end()

      frameData.set([
        targetSize[0], targetSize[1], 1 / targetSize[0], 1 / targetSize[1],
        uvMaxX, uvMaxY, hiX, hiY,
        0.5 / ax, 0.5 / ay, Number.isFinite(frame.exposure) && frame.exposure > 0 ? frame.exposure : 1, frame.time % 3600,
        py.levelCount, Number.isFinite(frame.scale) && frame.scale > 0 ? frame.scale : 1, 0, 0,
      ])
      device.queue.writeBuffer(frameBuf, 0, frameData)
      let ug = py.uiGroups.get(scene.color)
      if (!ug) {
        ug = device.createBindGroup({ layout: uiLayout, entries: [
          { binding: 0, resource: { buffer: frameBuf } }, { binding: 1, resource: { buffer: themeBuf } },
          { binding: 2, resource: scene.color }, { binding: 3, resource: py.full }, { binding: 4, resource: sampler },
        ] })
        py.uiGroups.set(scene.color, ug)
      }
      uiAttachment.view = target
      uiAttachment.loadOp = frame.clear ? 'clear' : 'load'
      const pass = encoder.beginRenderPass(uiPass)
      pass.setViewport(0, 0, targetSize[0], targetSize[1], 0, 1)
      pass.setPipeline(theme.translucent ? glassPipe : opaquePipe)
      pass.setBindGroup(0, ug)
      pass.setVertexBuffer(0, instances, 0, count * PRIM_BYTES)
      pass.draw(4, count)
      pass.end()
      encodeMs = performance.now() - began
      return true
    },
    stats: () => ({ primitives: count, dropped, pyramidLevels: pyramid?.levelCount ?? 0, translucent: theme.translucent, encodeMs }),
    destroy() {
      pyramid?.texture.destroy()
      for (const b of pyramid?.uniforms ?? []) b.destroy()
      pyramid = null
      instances.destroy(); frameBuf.destroy(); themeBuf.destroy()
    },
  }
}
