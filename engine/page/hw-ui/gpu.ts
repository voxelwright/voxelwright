// Layer 1 of the hardware UI (#1360): a DOM-free WebGPU renderer. It takes a primitive list (primitives.ts), a #1351
// build (theme.ts) and, each frame, the scene's pre-tonemap HDR picture, and draws the hardware over the picture the
// glow pass has just written. It knows nothing of pages: a game, Studio or a test harness calls `encode` with its own
// encoder and textures. Nothing here runs at import, so Node can load the module.
//
// Stable panels retain surface color and optical response. Only their cover
// samples live HDR every frame. Direct draws build a scene pyramid, then
// shade contiguous runs of like materials in painter's order. Empty lists
// encode no passes. All passes are labelled for GPU timing.

import { KEY_REST, KEY_STEP, writeKey } from './key-light.ts'
import { RetainedHardware } from './retained.ts'
import { BOARD_ASPECT, consoleBoard } from './board.ts'
import { HW_FLAG, HW_KIND, MAX_PRIMS, PRIM_BYTES, PRIM_LAYOUT, PRIM_WORDS, packPrimitives, type HwPrimitive } from './primitives.ts'
import { THEME_BYTES, themeFromBuild, type HwTheme } from './theme.ts'
import { COVER_TILE, DOWN_VEC4S, DOWN_WGSL, FRAME_VEC4S, KEY_WORD, MATERIALS, materialIndex, uiWgsl } from './wgsl.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from '../pipeline-registry.ts'
import { noteBusy } from '../stall-blame.ts'

const meta = PRIM_LAYOUT.meta.offset / 4
const shape = PRIM_LAYOUT.shape.offset / 4
const state = PRIM_LAYOUT.state.offset / 4

// Exact raster quad margin matching `quadMargin()` in wgsl.ts (+1 px rounding safety)
// so non-overlapping sibling controls batch cleanly without reordering any overlapping quads.
function primPad(words: Uint32Array, floats: Float32Array, off: number): number {
  const kind = words[off + meta]
  const scale = Math.max(0.5, floats[off + state + 2])
  const depth = floats[off + shape + 2]
  switch (kind) {
    case HW_KIND.panel:
    case HW_KIND.paintChip:
    case HW_KIND.knob:
    case HW_KIND.touchGlass:
      return Math.ceil(depth * 2 + 2 * scale) + 1
    case HW_KIND.keycap:
      return Math.ceil(4 * scale) + 1
    case HW_KIND.grooveLed:
    case HW_KIND.pinholeLed:
      return Math.ceil(9 * scale) + 1
    case HW_KIND.metalToggle:
      return Math.ceil(8 * scale) + 1
    case HW_KIND.fader: {
      const short = Math.min(floats[off + 2], floats[off + 3]) * 0.5
      return Math.ceil(Math.max(short * 0.5, 10 * scale) + depth * 1.5) + 1
    }
    default:
      return 2
  }
}

function poweredKey(words: Uint32Array, values: Float32Array, count: number): boolean {
  for (let i = 0; i < count * PRIM_WORDS; i += PRIM_WORDS) {
    if (words[i + meta] !== HW_KIND.keycap) continue
    const flags = words[i + meta + 1]
    if (flags & HW_FLAG.primary || ((flags & HW_FLAG.emitter) && values[i + state + 1] > 0)) return true
  }
  return false
}

function wideHousing(p: HwPrimitive): boolean {
  return p.kind === 'panel' && !!((p.flags ?? 0) & HW_FLAG.rails) && p.w > BOARD_ASPECT * p.h
}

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
  /** Dedicated overlay in the renderer’s storageFormat. Requires canRetain() and replaces every pixel. */
  storage?: boolean
  /** Which way the one light stands, radians clockwise from straight up (key-light.ts); at rest when not given. */
  key?: number
  /** Retain baked surfaces and composite directly onto the main swapchain via scissored blend (#1493). */
  retained?: boolean
}

export interface HwUiStats {
  primitives: number
  dropped: number
  pyramidLevels: number
  translucent: boolean
  /** Thread time of the last `encode`, ms. */
  encodeMs: number
  /** Pipelines compiled so far on this renderer (#1573). */
  compiledPipelines: number
  /** Pipelines queued for lazy async compilation (#1573). */
  pendingPipelines: number
}

export interface HwUiRenderer {
  setTheme(build: unknown): HwTheme
  setPrimitives(list: readonly HwPrimitive[]): void
  readonly storageFormat: GPUTextureFormat
  canRetain(): boolean
  /**
   * Compiles every pipeline the current theme can ask for on either path (retained bake or direct), so a lazy renderer
   * never compiles in play (#1736). Resolves once all are built; a failed one rejects.
   */
  prewarm(): Promise<void>
  /** Records the UI into `encoder`, over `target`; returns whether anything was drawn. */
  encode(encoder: GPUCommandEncoder, scene: HwSceneSource, target: GPUTextureView | (() => GPUTextureView), targetSize: readonly [number, number], frame: HwUiFrame): boolean
  /**
   * Whether the wheel can be drawn this frame. A lazy renderer starts compiling what it lacks. Asked before the picture
   * is tone mapped, so the picture is only softened behind a wheel that will be there.
   */
  wheelReady(): boolean
  /**
   * Whether the parts last set could be drawn in `build` this frame. A lazy renderer starts compiling what it lacks, so
   * a build picked in play goes on once its materials are ready, and the one before it stays drawn until then.
   */
  themeReady(build: unknown): boolean
  /**
   * Records the weapon wheel over `target`, after `encode` in the same encoder: the parts round it stay on the path they
   * were on, and the wheel alone reads the picture's pyramid. Returns whether it was drawn.
   */
  encodeWheel(encoder: GPUCommandEncoder, wheel: HwPrimitive, scene: HwSceneSource, target: GPUTextureView, targetSize: readonly [number, number], frame: HwUiFrame): boolean
  /** Releases screen-sized mip-chain pyramid, guide, and retained surfaces before an orientation refit or background trim (#2114). */
  releaseScreenTargets(): void
  stats(): HwUiStats
  destroy(): void
}

export interface HwUiOptions {
  /** Swapchain format the UI draws into. */
  format: GPUTextureFormat
  /** WGSL defining `fn displayColor(x: vec3f) -> vec3f`; the engine passes glow.ts `DISPLAY_TRANSFORM_WGSL`. */
  display?: string
  /**
   * When true, compiles only the pipelines actually needed by the active theme/path, sequentially (max 1 in-flight)
   * on demand, returning `false` from `encode` until ready so CSS hardware stays visible with zero boot stall (#1573).
   */
  lazy?: boolean
}

/** Vertex attributes of one instance, from the shared layout table. */
export const PRIM_ATTRIBUTES: GPUVertexAttribute[] = Object.values(PRIM_LAYOUT).map(a => ({
  shaderLocation: a.location, offset: a.offset, format: a.format,
}))

/**
 * Converts `RetainedHardware.cover` (up to two tile-space AABBs) into pairwise-disjoint pixel scissor rects
 * `[sx, sy, sw, sh]` whose exact union covers the same pixels without double-blending overlapping translucent regions.
 */
export function disjointCoverRects(cover: ArrayLike<number>, targetW: number, targetH: number, unit = COVER_TILE): [number, number, number, number][] {
  const rects: [number, number, number, number][] = []
  let r0x0 = 0, r0y0 = 0, r0x1 = 0, r0y1 = 0, has0 = false
  let r1x0 = 0, r1y0 = 0, r1x1 = 0, r1y1 = 0, has1 = false
  if (cover[2] > cover[0] && cover[3] > cover[1]) {
    r0x0 = Math.max(0, Math.floor(cover[0] * unit))
    r0y0 = Math.max(0, Math.floor(cover[1] * unit))
    r0x1 = Math.min(targetW, Math.ceil(cover[2] * unit))
    r0y1 = Math.min(targetH, Math.ceil(cover[3] * unit))
    has0 = r0x1 > r0x0 && r0y1 > r0y0
  }
  if (cover[6] > cover[4] && cover[7] > cover[5]) {
    r1x0 = Math.max(0, Math.floor(cover[4] * unit))
    r1y0 = Math.max(0, Math.floor(cover[5] * unit))
    r1x1 = Math.min(targetW, Math.ceil(cover[6] * unit))
    r1y1 = Math.min(targetH, Math.ceil(cover[7] * unit))
    has1 = r1x1 > r1x0 && r1y1 > r1y0
  }
  if (!has0 && !has1) return rects
  if (has0 && !has1) { rects.push([r0x0, r0y0, r0x1 - r0x0, r0y1 - r0y0]); return rects }
  if (!has0 && has1) { rects.push([r1x0, r1y0, r1x1 - r1x0, r1y1 - r1y0]); return rects }

  // Disjoint fast path: emit both as-is.
  if (r0x1 <= r1x0 || r1x1 <= r0x0 || r0y1 <= r1y0 || r1y1 <= r0y0) {
    rects.push([r0x0, r0y0, r0x1 - r0x0, r0y1 - r0y0])
    rects.push([r1x0, r1y0, r1x1 - r1x0, r1y1 - r1y0])
    return rects
  }

  // Keep the larger rect whole and subtract its overlap from the smaller rect (0..4 strictly disjoint strips).
  const area0 = (r0x1 - r0x0) * (r0y1 - r0y0)
  const area1 = (r1x1 - r1x0) * (r1y1 - r1y0)
  const [ax0, ay0, ax1, ay1, bx0, by0, bx1, by1] = area0 >= area1
    ? [r0x0, r0y0, r0x1, r0y1, r1x0, r1y0, r1x1, r1y1]
    : [r1x0, r1y0, r1x1, r1y1, r0x0, r0y0, r0x1, r0y1]

  rects.push([ax0, ay0, ax1 - ax0, ay1 - ay0])
  const ix0 = Math.max(ax0, bx0), iy0 = Math.max(ay0, by0)
  const ix1 = Math.min(ax1, bx1), iy1 = Math.min(ay1, by1)
  if (by0 < iy0) rects.push([bx0, by0, bx1 - bx0, iy0 - by0])
  if (iy1 < by1) rects.push([bx0, iy1, bx1 - bx0, by1 - iy1])
  if (bx0 < ix0 && iy1 > iy0) rects.push([bx0, iy0, ix0 - bx0, iy1 - iy0])
  if (ix1 < bx1 && iy1 > iy0) rects.push([ix1, iy0, bx1 - ix1, iy1 - iy0])
  return rects
}

/** Pyramid levels for a target: a quarter of it, halved until a side would drop under 2 px, six at most. */
export function pyramidSize(target: readonly [number, number]): { width: number; height: number; levels: number } {
  const width = Math.max(1, Math.ceil(target[0] / 4))
  const height = Math.max(1, Math.ceil(target[1] / 4))
  const levels = Math.max(1, Math.min(6, Math.floor(Math.log2(Math.max(1, Math.min(width, height))))))
  return { width, height, levels }
}

async function compiled(device: GPUDevice, label: string, code: string): Promise<GPUShaderModule> {
  const began = performance.now()
  const module = device.createShaderModule({ label, code })
  const info = await module.getCompilationInfo()
  noteBusy('shader', label, began, performance.now())
  const errors = info.messages.filter(m => m.type === 'error')
  if (errors.length) throw new Error(`${label}: ${errors.map(m => `${m.lineNum}:${m.linePos} ${m.message}`).join('; ')}`)
  return module
}

export async function createHwUiRenderer(device: GPUDevice, options: HwUiOptions): Promise<HwUiRenderer> {
  const storageFormat = options.format === 'bgra8unorm' && device.features?.has('bgra8unorm-storage') ? 'bgra8unorm' : 'rgba8unorm'
  const lazy = Boolean(options.lazy)
  let downModule: GPUShaderModule | null = null
  const uiModule = lazy
    ? await compiled(device, 'hw-ui', uiWgsl(options.display, storageFormat))
    : (await Promise.all([
        compiled(device, 'hw-ui-down', DOWN_WGSL).then((m) => { downModule = m; return m }),
        compiled(device, 'hw-ui', uiWgsl(options.display, storageFormat)),
      ]))[1]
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
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ],
  })
  // Explicit layouts: the opaque variant drops the glass code, and its bind groups must still fit.
  const downPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [downLayout] })
  const uiPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [uiLayout] })
  const blend: GPUBlendState = {
    color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  }
  const layer = { format: 'rgba8unorm' as const, blend }
  const compute = GPUShaderStage.COMPUTE
  const coverLayout = device.createBindGroupLayout({ label: 'hw-ui-cover', entries: [
    { binding: 0, visibility: compute, buffer: { type: 'uniform' } },
    { binding: 1, visibility: compute, buffer: { type: 'uniform' } },
    { binding: 2, visibility: compute, texture: { sampleType: 'float' } },
    { binding: 4, visibility: compute, sampler: { type: 'filtering' } },
    { binding: 5, visibility: compute, texture: { sampleType: 'float' } },
    { binding: 6, visibility: compute, texture: { sampleType: 'float' } },
    { binding: 7, visibility: compute, storageTexture: { format: storageFormat } },
  ] })
  const coverPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [coverLayout] })
  // Main-swapchain retained composite (#1493): shares baked surfaces without needing a storage overlay canvas.
  const frag = GPUShaderStage.FRAGMENT
  const coverBlendLayout = device.createBindGroupLayout({ label: 'hw-ui-cover-blend', entries: [
    { binding: 0, visibility: frag, buffer: { type: 'uniform' } },
    { binding: 1, visibility: frag, buffer: { type: 'uniform' } },
    { binding: 2, visibility: frag, texture: { sampleType: 'float' } },
    { binding: 4, visibility: frag, sampler: { type: 'filtering' } },
    { binding: 5, visibility: frag, texture: { sampleType: 'float' } },
    { binding: 6, visibility: frag, texture: { sampleType: 'float' } },
  ] })
  const coverBlendPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [coverBlendLayout] })
  // Sum only incident light here. Each material samples it before its
  // own shading, so a dark gasket, metal fastener or solid key can mask it.
  const guideLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
  ] })
  const guidePipeLayout = device.createPipelineLayout({ bindGroupLayouts: [guideLayout] })
  const add: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'add' }

  const uiKey = (translucent: boolean, bake: boolean, family: number) =>
    `ui:${bake ? 'bake' : 'direct'}:${translucent ? 'glass' : 'opaque'}:${family}`
  const bakeDepth: GPUDepthStencilState = { format: 'depth16unorm', depthWriteEnabled: false, depthCompare: 'greater-equal' }
  const makeUiPipe = (translucent: boolean, bake: boolean, family: number): Promise<GPURenderPipeline> => {
    const name = MATERIALS[family]
    return createRenderPipelineAsync(device, {
      label: `hw-ui-${bake ? 'bake-' : ''}${translucent ? 'glass' : 'opaque'}-${name}`,
      layout: uiPipeLayout,
      vertex: {
        module: uiModule, entryPoint: 'vsUi',
        constants: { BAKE: bake ? 1 : 0 },
        buffers: [{ arrayStride: PRIM_BYTES, stepMode: 'instance', attributes: PRIM_ATTRIBUTES }],
      },
      fragment: { module: uiModule, entryPoint: (bake ? 'bake' : 'fs') + name, targets: bake ? [layer, layer] : [{ format: options.format, blend }], constants: { TRANSLUCENT: translucent ? 1 : 0, BAKE: bake ? 1 : 0 } },
      ...(bake ? { depthStencil: bakeDepth } : {}),
      primitive: { topology: 'triangle-strip' },
    }, { warmPhase: 'boot' })
  }
  const makeWheelPipe = (): Promise<GPURenderPipeline> => createRenderPipelineAsync(device, {
    label: 'hw-ui-wheel', layout: uiPipeLayout,
    vertex: { module: uiModule, entryPoint: 'vsUi', buffers: [{ arrayStride: PRIM_BYTES, stepMode: 'instance', attributes: PRIM_ATTRIBUTES }] },
    fragment: { module: uiModule, entryPoint: 'fsWheel', targets: [{ format: options.format, blend }] },
    primitive: { topology: 'triangle-strip' },
  }, { warmPhase: 'boot' })
  const makeDownPipe = async (): Promise<GPUComputePipeline> => {
    const mod = downModule ?? (downModule = await compiled(device, 'hw-ui-down', DOWN_WGSL))
    return createComputePipelineAsync(device, {
      label: 'hw-ui-down',
      layout: downPipeLayout,
      compute: { module: mod, entryPoint: 'down' },
    }, { warmPhase: 'boot' })
  }
  const makeWipePipe = (): Promise<GPURenderPipeline> => createRenderPipelineAsync(device, {
    label: 'hw-ui-wipe', layout: uiPipeLayout,
    vertex: { module: uiModule, entryPoint: 'vsCover' },
    fragment: { module: uiModule, entryPoint: 'wipe', targets: [{ format: layer.format }, { format: layer.format }] },
    depthStencil: { format: 'depth16unorm', depthWriteEnabled: false, depthCompare: 'always' },
  }, { warmPhase: 'boot' })
  const makeOccludePipe = (): Promise<GPURenderPipeline> => createRenderPipelineAsync(device, {
    label: 'hw-ui-occlude', layout: uiPipeLayout,
    vertex: {
      module: uiModule, entryPoint: 'vsOcclude',
      buffers: [{ arrayStride: PRIM_BYTES, stepMode: 'instance', attributes: PRIM_ATTRIBUTES }],
    },
    fragment: {
      module: uiModule, entryPoint: 'fsOcclude',
      targets: [{ format: layer.format, writeMask: 0 }, { format: layer.format, writeMask: 0 }],
    },
    depthStencil: { format: 'depth16unorm', depthWriteEnabled: true, depthCompare: 'greater' },
    primitive: { topology: 'triangle-strip' },
  }, { warmPhase: 'boot' })
  const makeCoverPipe = (): Promise<GPUComputePipeline> => createComputePipelineAsync(device, {
    label: 'hw-ui-cover', layout: coverPipeLayout,
    compute: { module: uiModule, entryPoint: 'resolveCover' },
  }, { warmPhase: 'boot' })
  const makeCoverBlendPipe = (): Promise<GPURenderPipeline> => createRenderPipelineAsync(device, {
    label: 'hw-ui-cover-blend',
    layout: coverBlendPipeLayout,
    vertex: { module: uiModule, entryPoint: 'vsCover' },
    fragment: { module: uiModule, entryPoint: 'fsCover', targets: [{ format: options.format, blend }] },
  }, { warmPhase: 'boot' })
  const guideFormat: GPUTextureFormat = device.features?.has?.('rg11b10ufloat-renderable') ? 'rg11b10ufloat' : 'rgba16float'
  const makeGuidePipe = (): Promise<GPURenderPipeline> => createRenderPipelineAsync(device, {
    label: 'hw-ui-guides',
    layout: guidePipeLayout,
    vertex: { module: uiModule, entryPoint: 'vsGuide',
      buffers: [{ arrayStride: PRIM_BYTES, stepMode: 'instance', attributes: PRIM_ATTRIBUTES }] },
    fragment: { module: uiModule, entryPoint: 'fsGuide',
      targets: [{ format: guideFormat, blend: { color: add, alpha: add } }] },
    primitive: { topology: 'triangle-strip' },
  }, { warmPhase: 'boot' })

  const renderPipes = new Map<string, GPURenderPipeline>()
  const computePipes = new Map<string, GPUComputePipeline>()
  const queuedKeys = new Set<string>()
  const compileQueue: string[] = []
  let compilingQueue = false
  let destroyed = false
  let lazyCompileError: unknown = null

  // One build a key at a time: the prewarm and the lazy queue share it, so neither compiles a pipeline twice (#1736).
  const building = new Map<string, Promise<void>>()
  const buildByKey = (key: string): Promise<void> => {
    let p = building.get(key)
    if (!p) {
      p = buildOnce(key).finally(() => { building.delete(key) })
      building.set(key, p)
    }
    return p
  }
  const buildOnce = async (key: string): Promise<void> => {
    if (destroyed || renderPipes.has(key) || computePipes.has(key)) return
    if (key === 'down') {
      const p = await makeDownPipe()
      if (!destroyed) computePipes.set(key, p)
    } else if (key === 'cover') {
      const p = await makeCoverPipe()
      if (!destroyed) computePipes.set(key, p)
    } else if (key === 'wipe') {
      const p = await makeWipePipe()
      if (!destroyed) renderPipes.set(key, p)
    } else if (key === 'occlude') {
      const p = await makeOccludePipe()
      if (!destroyed) renderPipes.set(key, p)
    } else if (key === 'coverBlend') {
      const p = await makeCoverBlendPipe()
      if (!destroyed) renderPipes.set(key, p)
    } else if (key === 'guide') {
      const p = await makeGuidePipe()
      if (!destroyed) renderPipes.set(key, p)
    } else if (key === 'wheel') {
      const p = await makeWheelPipe()
      if (!destroyed) renderPipes.set(key, p)
    } else if (key.startsWith('ui:')) {
      const [, mode, trans, fam] = key.split(':')
      const p = await makeUiPipe(trans === 'glass', mode === 'bake', Number(fam))
      if (!destroyed) renderPipes.set(key, p)
    }
  }

  const inBrowser = typeof requestAnimationFrame === 'function'
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent ?? '') : ''
  const isWebKitBrowser = inBrowser && /AppleWebKit/i.test(ua) && !/(?:Chrome|Chromium|Edg|OPR|Firefox)\//i.test(ua)
  const yieldStep = (): Promise<void> => new Promise<void>((resolve) => {
    if (!inBrowser) { resolve(); return }
    requestAnimationFrame(() => {
      if (isWebKitBrowser) setTimeout(resolve, 32)
      else resolve()
    })
  })

  const drainQueue = () => {
    if (compilingQueue || destroyed || !compileQueue.length) return
    compilingQueue = true
    void (async () => {
      try {
        while (compileQueue.length && !destroyed) {
          const key = compileQueue.shift()!
          try {
            await buildByKey(key)
          } catch (e) {
            lazyCompileError ??= e
          } finally {
            queuedKeys.delete(key)
          }
          if (compileQueue.length && !destroyed) await yieldStep()
        }
      } finally {
        compilingQueue = false
        if (compileQueue.length && !destroyed) drainQueue()
      }
    })()
  }

  const ensurePipelines = (keys: readonly string[]): boolean => {
    if (lazyCompileError) throw lazyCompileError
    let ready = true
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      if (renderPipes.has(k) || computePipes.has(k)) continue
      ready = false
      if (!queuedKeys.has(k)) {
        queuedKeys.add(k)
        compileQueue.push(k)
      }
    }
    if (!ready) drainQueue()
    return ready
  }

  if (!lazy) {
    const uiPipes = (translucent: boolean, bake: boolean) => Promise.all(
      MATERIALS.map((_, family) => makeUiPipe(translucent, bake, family).then((p) => { renderPipes.set(uiKey(translucent, bake, family), p); return p })),
    )
    const [downPipe, , , , , wipePipe, occludePipe, coverPipe, coverBlendPipe, guidePipe, wheelPipe] = await Promise.all([
      makeDownPipe(),
      uiPipes(false, false), uiPipes(true, false), uiPipes(false, true), uiPipes(true, true),
      makeWipePipe(), makeOccludePipe(), makeCoverPipe(), makeCoverBlendPipe(), makeGuidePipe(), makeWheelPipe(),
    ])
    computePipes.set('down', downPipe)
    computePipes.set('cover', coverPipe)
    renderPipes.set('wipe', wipePipe)
    renderPipes.set('occlude', occludePipe)
    renderPipes.set('coverBlend', coverBlendPipe)
    renderPipes.set('guide', guidePipe)
    renderPipes.set('wheel', wheelPipe)
  }

  const instances = device.createBuffer({ label: 'hw-ui-prims', size: MAX_PRIMS * PRIM_BYTES, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const staging = new ArrayBuffer(MAX_PRIMS * PRIM_BYTES)
  const f32 = new Float32Array(staging), u32 = new Uint32Array(staging)
  // Pre-allocated scratch buffers for painter's-order-exact material batching (zero per-frame allocs).
  const batchStaging = new ArrayBuffer(MAX_PRIMS * PRIM_BYTES)
  const batchU32 = new Uint32Array(batchStaging)
  const batchPlaced = new Uint8Array(MAX_PRIMS)
  const batchFamily = new Uint8Array(MAX_PRIMS)
  const batchBoxes = new Float32Array(MAX_PRIMS * 4)

  // Groups non-overlapping primitives of the same material family into contiguous instanced draws
  // without ever reordering any overlapping pair (exact painter's order).
  function batchInstances(n: number): Uint32Array {
    if (n <= 2) return u32
    for (let i = 0; i < n; i++) {
      const off = i * PRIM_WORDS
      batchPlaced[i] = 0
      batchFamily[i] = materialIndex(u32[off + meta])
      const pad = primPad(u32, f32, off)
      const x = f32[off], y = f32[off + 1], w = f32[off + 2], h = f32[off + 3]
      const b = i * 4
      batchBoxes[b] = x - pad
      batchBoxes[b + 1] = y - pad
      batchBoxes[b + 2] = x + w + pad
      batchBoxes[b + 3] = y + h + pad
    }
    let outIdx = 0
    let firstUnplaced = 0
    while (outIdx < n) {
      while (firstUnplaced < n && batchPlaced[firstUnplaced]) firstUnplaced++
      const fam = batchFamily[firstUnplaced]
      for (let i = firstUnplaced; i < n; i++) {
        if (batchPlaced[i] || batchFamily[i] !== fam) continue
        const bi = i * 4
        const ax0 = batchBoxes[bi], ay0 = batchBoxes[bi + 1], ax1 = batchBoxes[bi + 2], ay1 = batchBoxes[bi + 3]
        let blocked = false
        for (let k = firstUnplaced; k < i; k++) {
          if (batchPlaced[k]) continue
          const bk = k * 4
          if (ax0 < batchBoxes[bk + 2] && ax1 > batchBoxes[bk] && ay0 < batchBoxes[bk + 3] && ay1 > batchBoxes[bk + 1]) {
            blocked = true
            break
          }
        }
        if (blocked) continue
        batchPlaced[i] = 1
        const srcOff = i * PRIM_WORDS
        const dstOff = outIdx * PRIM_WORDS
        batchU32.set(u32.subarray(srcOff, srcOff + PRIM_WORDS), dstOff)
        batchU32[dstOff + PRIM_WORDS - 1] = outIdx
        outIdx++
      }
    }
    return batchU32
  }
  let drawU32: Uint32Array = u32
  const frameBuf = device.createBuffer({ label: 'hw-ui-frame', size: FRAME_VEC4S * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  let board: GPUTexture | undefined
  let boardView: GPUTextureView | undefined
  let triedBoard = false
  const frameData = new Float32Array(FRAME_VEC4S * 4)
  const themeBuf = device.createBuffer({ label: 'hw-ui-theme', size: THEME_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })

  // The wheel's own instance and frame: the retained HUD's frame is at the studio's exposure, and the wheel's is the picture's.
  const wheelInstance = device.createBuffer({ label: 'hw-ui-wheel-prim', size: PRIM_BYTES, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
  const wheelFrameBuf = device.createBuffer({ label: 'hw-ui-wheel-frame', size: FRAME_VEC4S * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const wheelStaging = new ArrayBuffer(PRIM_BYTES)
  const wheelF32 = new Float32Array(wheelStaging), wheelU32 = new Uint32Array(wheelStaging)
  const WHEEL_PIPES = ['down', 'wheel'] as const
  const wheelOnly: HwPrimitive[] = []
  let bakedKey = KEY_REST

  const guideGroup = device.createBindGroup({ layout: guideLayout, entries: [
    { binding: 0, resource: { buffer: frameBuf } }, { binding: 1, resource: { buffer: themeBuf } },
  ] })
  const unlit = device.createTexture({ label: 'hw-ui-dark', size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
  const unlitView = unlit.createView()
  let theme = themeFromBuild()
  device.queue.writeBuffer(themeBuf, 0, theme.data)
  let list: readonly HwPrimitive[] = []
  let count = 0, dropped = 0, encodeMs = 0

  // Only the direct renderer needs the mip chain.
  interface Pyramid {
    texture: GPUTexture
    full: GPUTextureView
    levels: GPUTextureView[]
    uniforms: GPUBuffer[]
    /** Level k > 0 reads level k - 1. */
    groups: GPUBindGroup[]
    /** Level 0 reads the scene, whose view may change from frame to frame (TAA on or off). */
    sceneGroups: WeakMap<GPUTextureView, GPUBindGroup>
    levelCount: number
  }
  interface Surfaces {
    key: string
    direct?: Pyramid
    uiGroups: WeakMap<GPUTextureView, GPUBindGroup>
    wheelGroups: WeakMap<GPUTextureView, GPUBindGroup>
    /** Cached `coverLayout` bind groups keyed by `(scene.color, outputView)` (#1493). */
    coverGroups: WeakMap<GPUTextureView, WeakMap<GPUTextureView, GPUBindGroup>>
    /** Cached `coverBlendLayout` bind groups keyed by `scene.color` (#1493). */
    coverBlendGroups: WeakMap<GPUTextureView, GPUBindGroup>
    retained?: RetainedHardware
    guides?: GPUTexture
    guideView?: GPUTextureView
    illuminated: boolean
  }
  let surfaces: Surfaces | null = null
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
      texture, full: texture.createView(), levels: views, uniforms, groups,
      sceneGroups: new WeakMap(), levelCount: levels,
    }
  }

  /** The encoder the picture's pyramid was last built in: the wheel reads the HUD's when there is one. */
  let pyramidIn: GPUCommandEncoder | null = null
  function releaseSurfaces() {
    surfaces?.direct?.texture.destroy()
    for (const b of surfaces?.direct?.uniforms ?? []) b.destroy()
    surfaces?.guides?.destroy()
    surfaces?.retained?.destroy()
    surfaces = null
    pyramidIn = null
  }

  const surfacesFor = (targetSize: readonly [number, number]): Surfaces => {
    const key = `${targetSize[0]}x${targetSize[1]}`
    if (surfaces?.key !== key) {
      releaseSurfaces()
      surfaces = { key, uiGroups: new WeakMap(), wheelGroups: new WeakMap(), coverGroups: new WeakMap(), coverBlendGroups: new WeakMap(), illuminated: false }
    }
    return surfaces
  }

  // The active part of the scene's texture, in uv: how much of it, and half a texel inside each end.
  const sceneUv = { maxX: 1, maxY: 1, hiX: 1, hiY: 1, loX: 0, loY: 0 }
  const measureScene = (scene: HwSceneSource) => {
    const alloc = scene.allocSize ?? scene.size
    const ax = Math.max(1, alloc[0]), ay = Math.max(1, alloc[1])
    sceneUv.maxX = scene.size[0] / ax; sceneUv.maxY = scene.size[1] / ay
    sceneUv.loX = 0.5 / ax; sceneUv.loY = 0.5 / ay
    sceneUv.hiX = Math.max(sceneUv.loX, sceneUv.maxX - sceneUv.loX); sceneUv.hiY = Math.max(sceneUv.loY, sceneUv.maxY - sceneUv.loY)
  }

  const buildPyramid = (encoder: GPUCommandEncoder, layers: Surfaces, scene: HwSceneSource, targetSize: readonly [number, number]): Pyramid => {
    const py = layers.direct ??= makePyramid(targetSize)
    if (pyramidIn === encoder) return py
    pyramidIn = encoder
    downData.set([sceneUv.maxX, sceneUv.maxY, sceneUv.hiX, sceneUv.hiY, sceneUv.loX, sceneUv.loY, sceneUv.loX * 2, sceneUv.loY * 2])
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
    reduce.setPipeline(computePipes.get('down')!)
    for (let k = 0; k < py.levelCount; k++) {
      reduce.setBindGroup(0, k === 0 ? g0 : py.groups[k])
      reduce.dispatchWorkgroups(Math.ceil((py.texture.width >> k) / 8), Math.ceil((py.texture.height >> k) / 8))
    }
    reduce.end()
    return py
  }

  const writeFrame = (targetSize: readonly [number, number], frame: HwUiFrame, exposure: number, lods: number, caseTop: number, caseHeight: number, key: number) => {
    const live = Number.isFinite(frame.exposure) && frame.exposure > 0 ? frame.exposure : 1
    frameData.set([
      targetSize[0], targetSize[1], 1 / targetSize[0], 1 / targetSize[1],
      sceneUv.maxX, sceneUv.maxY, sceneUv.hiX, sceneUv.hiY,
      sceneUv.loX, sceneUv.loY, exposure, frame.time % 3600,
      lods, Number.isFinite(frame.scale) && frame.scale > 0 ? frame.scale : 1,
      caseTop, caseHeight,
      live, 1 / live, 0, 0,
    ])
    writeKey(key, frameData, KEY_WORD)
  }

  const downPass: GPUComputePassDescriptor = { label: 'hw-ui-pyramid' }
  const guideAttachment: GPURenderPassColorAttachment = { view: unlitView, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' }
  const guidePass: GPURenderPassDescriptor = { label: 'hw-ui-guides', colorAttachments: [guideAttachment] }
  const uiAttachment: GPURenderPassColorAttachment = { view: null as unknown as GPUTextureView, loadOp: 'load', clearValue: [0, 0, 0, 0], storeOp: 'store' }
  const wheelAttachment: GPURenderPassColorAttachment = { view: null as unknown as GPUTextureView, loadOp: 'load', storeOp: 'store' }
  const wheelPass: GPURenderPassDescriptor = { label: 'hw-ui-wheel', colorAttachments: [wheelAttachment] }
  const uiPass: GPURenderPassDescriptor = { label: 'hw-ui', colorAttachments: [uiAttachment] }

  function drawParts(pass: GPURenderPassEncoder, group: GPUBindGroup, translucent: boolean, bake: boolean) {
    pass.setBindGroup(0, group)
    pass.setVertexBuffer(0, instances, 0, count * PRIM_BYTES)
    let first = 0
    while (first < count) {
      const family = materialIndex(drawU32[first * PRIM_WORDS + meta])
      let end = first + 1
      while (end < count && materialIndex(drawU32[end * PRIM_WORDS + meta]) === family) end++
      pass.setPipeline(renderPipes.get(uiKey(translucent, bake, family))!)
      pass.draw(4, end - first, 0, first)
      first = end
    }
  }

  // Keep materials with moving or complex probes on the direct path.
  function canRetain(worn: HwTheme = theme) {
    return worn.build.lightingMode !== 'spectrum' && list.every(p => {
      if ((p.flags ?? 0) & (HW_FLAG.spectrum | HW_FLAG.ring | HW_FLAG.glass)) return false
      switch (p.kind) {
        case 'panel': case 'cavity': case 'keycap': case 'grooveLed':
        case 'pinholeLed': case 'aperture': case 'fader': return true
        default: return false
      }
    })
  }

  return {
    setTheme(build) {
      const next = themeFromBuild(build)
      if (next.data.some((v, i) => v !== theme.data[i])) surfaces?.retained?.invalidate()
      theme = next
      device.queue.writeBuffer(themeBuf, 0, theme.data)
      return theme
    },
    storageFormat,
    canRetain: () => canRetain(),
    themeReady(build) {
      if (!lazy) return true
      const next = themeFromBuild(build)
      const bake = canRetain(next)
      const now = new Set(list.map((p) => uiKey(next.translucent, bake, materialIndex(HW_KIND[p.kind]))))
      const ready = ensurePipelines([...now, 'guide', ...bake ? ['coverBlend', 'wipe', 'occlude'] : ['down']])
      // The rest of its materials follow, so closing a panel or meeting a new part does not wait for them.
      if (ready) ensurePipelines(MATERIALS.flatMap((_, family) => [uiKey(next.translucent, true, family), uiKey(next.translucent, false, family)]))
      return ready
    },
    prewarm() {
      // (`cover` is the storage overlay's, which the page's mount never asks for.)
      const keys = ['down', 'guide', 'coverBlend', 'wipe', 'occlude', 'wheel']
      for (let family = 0; family < MATERIALS.length; family++) {
        keys.push(uiKey(theme.translucent, false, family), uiKey(theme.translucent, true, family))
      }
      // Every build settles before this does, so a failure never leaves others in flight for the lazy queue to repeat.
      return Promise.allSettled(keys.map((k) => buildByKey(k))).then((results) => {
        const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
        if (failed) throw failed.reason
      })
    },
    setPrimitives(next) { list = next },
    encode(encoder, scene, target, targetSize, frame) {
      const began = performance.now()
      count = packPrimitives(list, f32, u32, targetSize, frame.scale)
      dropped = Math.max(0, list.length - count)
      // Over the cap, nothing is drawn: the caller strips the CSS from every root it drew, so a cut list would leave
      // the omitted parts with no paint at all.
      if (count === 0 || list.length > MAX_PRIMS || targetSize[0] < 1 || targetSize[1] < 1) { encodeMs = performance.now() - began; return false }
      const layers = surfacesFor(targetSize)
      const housing = theme.translucent && list.find(wideHousing)
      if (housing && !triedBoard) {
        triedBoard = true
        board = consoleBoard(device)
        boardView = board?.createView()
        if (boardView) layers.uiGroups = new WeakMap()
      }

      const retain = Boolean(frame.storage || frame.retained)
      if (retain && !canRetain()) throw new Error('Live hardware requires a render target')
      if (!retain && layers.retained) {
        layers.retained.destroy()
        layers.retained = undefined
        layers.coverGroups = new WeakMap()
        layers.coverBlendGroups = new WeakMap()
      }
      const cache = retain ? (layers.retained ??= new RetainedHardware(device, targetSize)) : undefined
      let key = frame.key ?? KEY_REST
      if (cache) {
        // The baked HUD turns its highlights in steps, and holds still between them.
        if (Math.abs(key - bakedKey) > KEY_STEP * 0.75 || (key === KEY_REST && bakedKey !== KEY_REST)) {
          bakedKey = KEY_REST + Math.round((key - KEY_REST) / KEY_STEP) * KEY_STEP
          cache.invalidate()
        }
        key = bakedKey
      }
      const dirty = !cache || cache.update(u32, f32, count)
      const illuminated = dirty && theme.transmitsLight && poweredKey(u32, f32, count)
      const needGuidesPass = illuminated && (!cache || cache.guidesDirty || !layers.guides)
      if (lazy) {
        const needed: string[] = []
        if (cache) {
          needed.push(frame.storage ? 'cover' : 'coverBlend')
          if (dirty) {
            if (!cache.full) needed.push('wipe')
            if (count > 1) needed.push('occlude')
            if (needGuidesPass) needed.push('guide')
            let mask = 0
            for (let i = 0; i < count; i++) {
              const fam = materialIndex(u32[i * PRIM_WORDS + meta])
              if (!(mask & (1 << fam))) {
                mask |= 1 << fam
                needed.push(uiKey(theme.translucent, true, fam))
              }
            }
          }
        } else {
          needed.push('down')
          if (illuminated) needed.push('guide')
          let mask = 0
          for (let i = 0; i < count; i++) {
            const fam = materialIndex(u32[i * PRIM_WORDS + meta])
            if (!(mask & (1 << fam))) {
              mask |= 1 << fam
              needed.push(uiKey(theme.translucent, false, fam))
            }
          }
        }
        if (!ensurePipelines(needed)) {
          // Keep retained cache dirty so the first frame after lazy compilation bakes every surface.
          if (dirty) cache?.invalidate()
          encodeMs = performance.now() - began
          return false
        }
      }
      if (dirty) {
        drawU32 = batchInstances(count)
        device.queue.writeBuffer(instances, 0, drawU32.buffer as ArrayBuffer, 0, count * PRIM_WORDS * 4)
      }
      measureScene(scene)
      const py = cache ? undefined : buildPyramid(encoder, layers, scene, targetSize)
      const exposure = Number.isFinite(frame.exposure) && frame.exposure > 0 ? frame.exposure : 1
      writeFrame(targetSize, frame, cache ? 1 : exposure, py?.levelCount ?? 1, housing && boardView ? housing.y : 0, housing && boardView ? housing.h : 0, key)
      if (cache) frameData.set(cache.cover, frameData.length - cache.cover.length)
      device.queue.writeBuffer(frameBuf, 0, frameData)
      let ug: GPUBindGroup | undefined
      if (dirty) {
        if (illuminated !== layers.illuminated) {
          layers.illuminated = illuminated
          layers.uiGroups = new WeakMap()
        }
        if (needGuidesPass) {
          if (!layers.guides) {
            const { width, height } = pyramidSize(targetSize)
            layers.guides = device.createTexture({
              label: 'hw-ui-incident', size: [width, height], format: guideFormat,
              usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
            })
            layers.guideView = layers.guides.createView()
          }
          guideAttachment.view = layers.guideView!
          const lights = encoder.beginRenderPass(guidePass)
          lights.setPipeline(renderPipes.get('guide')!)
          lights.setBindGroup(0, guideGroup)
          lights.setVertexBuffer(0, instances, 0, count * PRIM_BYTES)
          lights.draw(4, count)
          lights.end()
        }
        // Static layers never sample the street. A neutral black input
        // leaves the studio light on, and resolveCover adds the live response.
        ug = layers.uiGroups.get(cache ? unlitView : scene.color)
        if (!ug) {
          ug = device.createBindGroup({ layout: uiLayout, entries: [
            { binding: 0, resource: { buffer: frameBuf } }, { binding: 1, resource: { buffer: themeBuf } },
            { binding: 2, resource: cache ? unlitView : scene.color }, { binding: 3, resource: py?.full ?? unlitView },
            { binding: 4, resource: sampler }, { binding: 5, resource: boardView ?? unlitView },
            { binding: 6, resource: illuminated ? layers.guideView! : unlitView },
          ] })
          layers.uiGroups.set(cache ? unlitView : scene.color, ug)
        }
      }
      const view = typeof target === 'function' ? target() : target
      if (cache && ug) {
        const loadOp = cache.full ? 'clear' : 'load'
        const bake = encoder.beginRenderPass({
          label: 'hw-ui-bake',
          colorAttachments: [
            { view: cache.colorView, loadOp, storeOp: 'store' },
            { view: cache.opticsView, loadOp, storeOp: 'store' },
          ],
          depthStencilAttachment: {
            view: cache.depthView,
            depthClearValue: 0,
            depthLoadOp: 'clear',
            depthStoreOp: 'discard',
          },
        })
        if (cache.full) {
          if (count > 1) {
            bake.setBindGroup(0, ug)
            bake.setPipeline(renderPipes.get('occlude')!)
            bake.setVertexBuffer(0, instances, 0, count * PRIM_BYTES)
            bake.draw(4, count)
          }
          drawParts(bake, ug, theme.translucent, true)
        } else {
          for (let r = 0; r < cache.damageRects.length; r++) {
            const [dx, dy, dw, dh] = cache.damageRects[r]
            bake.setScissorRect(dx, dy, dw, dh)
            bake.setPipeline(renderPipes.get('wipe')!)
            bake.setBindGroup(0, ug)
            bake.draw(3)
            if (count > 1) {
              bake.setPipeline(renderPipes.get('occlude')!)
              bake.setVertexBuffer(0, instances, 0, count * PRIM_BYTES)
              bake.draw(4, count)
            }
            drawParts(bake, ug, theme.translucent, true)
          }
        }
        bake.end()
      }
      if (cache && frame.storage) {
        // Cache `coverLayout` bind groups by `(scene.color, view)` so reused swapchain views avoid per-frame allocations (#1493).
        let byView = layers.coverGroups.get(scene.color)
        if (!byView) {
          byView = new WeakMap()
          layers.coverGroups.set(scene.color, byView)
        }
        let group = byView.get(view)
        if (!group) {
          group = device.createBindGroup({ layout: coverLayout, entries: [
            { binding: 0, resource: { buffer: frameBuf } }, { binding: 1, resource: { buffer: themeBuf } },
            { binding: 2, resource: scene.color }, { binding: 4, resource: sampler },
            { binding: 5, resource: cache.colorView }, { binding: 6, resource: cache.opticsView },
            { binding: 7, resource: view },
          ] })
          byView.set(view, group)
        }
        const pass = encoder.beginComputePass({ label: 'hw-ui' })
        pass.setPipeline(computePipes.get('cover')!)
        pass.setBindGroup(0, group)
        pass.dispatchWorkgroups(Math.ceil(targetSize[0] / COVER_TILE), Math.ceil(targetSize[1] / COVER_TILE))
        pass.end()
      } else if (cache) {
        // Main-swapchain retained composite (#1493): blends only the scissored HUD cover boxes straight onto `target`,
        // avoiding a second full-screen WebGPU canvas and caching the bind group by `scene.color` alone.
        let group = layers.coverBlendGroups.get(scene.color)
        if (!group) {
          group = device.createBindGroup({ layout: coverBlendLayout, entries: [
            { binding: 0, resource: { buffer: frameBuf } }, { binding: 1, resource: { buffer: themeBuf } },
            { binding: 2, resource: scene.color }, { binding: 4, resource: sampler },
            { binding: 5, resource: cache.colorView }, { binding: 6, resource: cache.opticsView },
          ] })
          layers.coverBlendGroups.set(scene.color, group)
        }
        uiAttachment.view = view
        uiAttachment.loadOp = frame.clear ? 'clear' : 'load'
        const pass = encoder.beginRenderPass(uiPass)
        pass.setViewport(0, 0, targetSize[0], targetSize[1], 0, 1)
        pass.setPipeline(renderPipes.get('coverBlend')!)
        pass.setBindGroup(0, group)
        const scissors = disjointCoverRects(cache.coverPx, targetSize[0], targetSize[1], 1)
        for (let i = 0; i < scissors.length; i++) {
          const [sx, sy, sw, sh] = scissors[i]
          pass.setScissorRect(sx, sy, sw, sh)
          pass.draw(3)
        }
        pass.end()
      } else {
        uiAttachment.view = view
        uiAttachment.loadOp = frame.clear ? 'clear' : 'load'
        const pass = encoder.beginRenderPass(uiPass)
        pass.setViewport(0, 0, targetSize[0], targetSize[1], 0, 1)
        drawParts(pass, ug!, theme.translucent, false)
        pass.end()
      }
      encodeMs = performance.now() - began
      return true
    },
    wheelReady: () => lazy ? ensurePipelines(WHEEL_PIPES) : true,
    encodeWheel(encoder, wheel, scene, target, targetSize, frame) {
      if (targetSize[0] < 1 || targetSize[1] < 1) return false
      if (lazy && !ensurePipelines(WHEEL_PIPES)) return false
      wheelOnly[0] = wheel
      if (!packPrimitives(wheelOnly, wheelF32, wheelU32, targetSize, frame.scale)) return false
      device.queue.writeBuffer(wheelInstance, 0, wheelStaging)
      const layers = surfacesFor(targetSize)
      measureScene(scene)
      const py = buildPyramid(encoder, layers, scene, targetSize)
      writeFrame(targetSize, frame, Number.isFinite(frame.exposure) && frame.exposure > 0 ? frame.exposure : 1, py.levelCount, 0, 0, frame.key ?? KEY_REST)
      device.queue.writeBuffer(wheelFrameBuf, 0, frameData)
      let group = layers.wheelGroups.get(scene.color)
      if (!group) {
        group = device.createBindGroup({ layout: uiLayout, entries: [
          { binding: 0, resource: { buffer: wheelFrameBuf } }, { binding: 1, resource: { buffer: themeBuf } },
          { binding: 2, resource: scene.color }, { binding: 3, resource: py.full },
          { binding: 4, resource: sampler }, { binding: 5, resource: unlitView }, { binding: 6, resource: unlitView },
        ] })
        layers.wheelGroups.set(scene.color, group)
      }
      wheelAttachment.view = target
      const pass = encoder.beginRenderPass(wheelPass)
      pass.setViewport(0, 0, targetSize[0], targetSize[1], 0, 1)
      pass.setPipeline(renderPipes.get('wheel')!)
      pass.setBindGroup(0, group)
      pass.setVertexBuffer(0, wheelInstance)
      pass.draw(4)
      pass.end()
      return true
    },
    releaseScreenTargets: releaseSurfaces,
    stats: () => ({
      primitives: count,
      dropped,
      pyramidLevels: surfaces?.retained ? 0 : surfaces?.direct?.levelCount ?? 0,
      translucent: theme.translucent,
      encodeMs,
      compiledPipelines: renderPipes.size + computePipes.size,
      pendingPipelines: queuedKeys.size,
    }),
    destroy() {
      destroyed = true
      compileQueue.length = 0
      queuedKeys.clear()
      board?.destroy()
      unlit.destroy()
      releaseSurfaces()
      instances.destroy(); frameBuf.destroy(); wheelInstance.destroy(); wheelFrameBuf.destroy(); themeBuf.destroy()
    },
  }
}
