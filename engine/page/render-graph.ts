// Declarative WebGPU Render Graph (#1495):
//   - Typed pass DAG with read/write texture & buffer dependencies, dead-pass culling, and deterministic Kahn topological sort
//   - Lifetime-aliased transient VRAM texture pool (`TransientTexturePool`) reducing peak VRAM / iOS WebKit `phys_footprint`
//   - Automatic merging of adjacent compatible render passes sharing attachments (e.g., overlay-aux, post-overlay, march overlays)
//   - Unified `destroy()` lifecycle for clean `device.lost` recovery without page reload

export type RgTextureHandle = number & { readonly __rgTextureBrand: unique symbol }
export type RgBufferHandle = number & { readonly __rgBufferBrand: unique symbol }
export type RgPassId = number & { readonly __rgPassBrand: unique symbol }

export type RgPassKind = 'render' | 'compute' | 'custom'

export interface RgTransientDesc {
  readonly label: string
  readonly size: readonly [number, number] | readonly [number, number, number]
  readonly format: GPUTextureFormat
  readonly usage: GPUTextureUsageFlags
  readonly dimension?: GPUTextureDimension
  readonly mipLevelCount?: number
  readonly sampleCount?: number
}

export interface RgColorAttachment {
  readonly texture: RgTextureHandle
  readonly loadOp: GPULoadOp
  readonly storeOp: GPUStoreOp
  readonly clearValue?: GPUColor
}

export interface RgDepthAttachment {
  readonly texture: RgTextureHandle
  readonly depthLoadOp?: GPULoadOp
  readonly depthStoreOp?: GPUStoreOp
  readonly depthClearValue?: number
  readonly depthReadOnly?: boolean
}

export interface RgExecutionContext {
  readonly encoder: GPUCommandEncoder
  resolveTexture(handle: RgTextureHandle): GPUTexture
  resolveView(handle: RgTextureHandle): GPUTextureView
}

export interface RgRenderContext extends RgExecutionContext {
  readonly pass: GPURenderPassEncoder
}

export interface RgComputeContext extends RgExecutionContext {
  readonly timestampWrites?: GPUComputePassTimestampWrites
}

export interface RgPassBase {
  readonly name: string
  readonly reads?: readonly RgTextureHandle[]
  /** A write replaces the previous value. Partial updates must also declare a read (attachment load does this). */
  readonly writes?: readonly RgTextureHandle[]
  readonly readBuffers?: readonly RgBufferHandle[]
  readonly writeBuffers?: readonly RgBufferHandle[]
  /** Consume an earlier pass's private result (e.g. a view selected during execution). Does not extend scratch lifetimes. */
  readonly dependsOn?: readonly RgPassId[]
  /** Root for effects outside declared outputs, e.g. advancing private history or filling indirect draw buffers. */
  readonly sideEffect?: boolean
}

export interface RgRenderPassDesc extends RgPassBase {
  readonly kind: 'render'
  readonly colorAttachments: readonly RgColorAttachment[]
  readonly depthStencilAttachment?: RgDepthAttachment | null
  readonly viewport?: readonly [number, number] | readonly [number, number, number, number]
  readonly scissor?: readonly [number, number, number, number]
  readonly timestampWrites?: GPURenderPassTimestampWrites
  /** Defaults to true. Set false on explicit barrier boundaries (e.g. indirect-draw tail split). */
  readonly allowMerge?: boolean
  execute(ctx: RgRenderContext): void
}

export interface RgComputePassDesc extends RgPassBase {
  readonly kind: 'compute'
  readonly timestampWrites?: GPUComputePassTimestampWrites
  execute(ctx: RgComputeContext): void
}

export interface RgCustomPassDesc extends RgPassBase {
  readonly kind: 'custom'
  execute(ctx: RgExecutionContext): void
}

export type RgPassDesc = RgRenderPassDesc | RgComputePassDesc | RgCustomPassDesc

export interface TransientPoolStats {
  readonly virtualCount: number
  readonly virtualBytes: number
  readonly physicalCount: number
  readonly physicalBytes: number
  readonly savedBytes: number
  readonly aliasingRatio: number
  readonly poolTextureCount: number
  readonly poolBytes: number
}

export interface RenderGraphStats extends TransientPoolStats {
  readonly declaredPassCount: number
  readonly compiledPassCount: number
  readonly culledPassCount: number
  readonly renderPassCount: number
  readonly openedRenderPassCount: number
  readonly mergedRenderPassCount: number
}

export interface RgCompiledPlan {
  readonly order: readonly RgPassId[]
  readonly names: readonly string[]
  readonly mergedWithPrev: readonly boolean[]
  readonly lifetimes: ReadonlyMap<RgTextureHandle, readonly [number, number]>
  readonly stats: RenderGraphStats
}

export interface RenderGraphOptions {
  /** True (default) retains every import writer. 'explicit' roots only final importOutput stores,
   * buffer writes (no byte ranges tracked) and sideEffect passes. False records every pass. */
  readonly cullUnused?: boolean | 'explicit'
  /** Auto-merge adjacent render passes sharing identical physical attachments. Default true. */
  readonly mergePasses?: boolean
  /** Allow pooling `rgba16float`/`rgba8unorm` 2D single-sample transients with unified render+storage usage. Default true. */
  readonly promoteCommonUsage?: boolean
}

export interface PooledTexture {
  readonly texture: GPUTexture
  readonly view: GPUTextureView
  readonly width: number
  readonly height: number
  readonly depth: number
  readonly format: GPUTextureFormat
  readonly usage: GPUTextureUsageFlags
  readonly bytes: number
  readonly slotId: number
}

export interface TransientTexturePool {
  beginFrame(): void
  /** Clears current-frame interval reservations and stats without advancing frameIndex (for recompiling an unexecuted plan). */
  resetReservations(): void
  allocateInterval(desc: RgTransientDesc, firstPass: number, lastPass: number): PooledTexture
  trim(maxIdleFrames?: number): number
  /** Immediately destroys all pooled transient textures while keeping the pool reusable for future frames (#1733). */
  releaseAll(): number
  stats(): TransientPoolStats
  destroy(): void
  readonly destroyed: boolean
}

export interface RenderGraph {
  readonly pool: TransientTexturePool
  readonly destroyed: boolean
  beginFrame(): void
  importTexture(label: string, texture: GPUTexture | null, view: GPUTextureView, format?: GPUTextureFormat): RgTextureHandle
  /** Import a target whose final value escapes this graph (presentation, history, readback or a later stage). */
  importOutput(label: string, texture: GPUTexture | null, view: GPUTextureView): RgTextureHandle
  createTransient(desc: RgTransientDesc): RgTextureHandle
  importBuffer(label: string, buffer: GPUBuffer): RgBufferHandle
  addPass(pass: RgPassDesc): RgPassId
  compile(): RgCompiledPlan
  execute(encoder: GPUCommandEncoder): RenderGraphStats
  resolveTexture(handle: RgTextureHandle): GPUTexture
  resolveView(handle: RgTextureHandle): GPUTextureView
  stats(): RenderGraphStats
  trim(maxIdleFrames?: number): number
  /** Immediately destroys all pooled transient textures without tearing down the graph (#1733). */
  releaseAll(): number
  destroy(): void
}

/** Shared canonical usage for half-res/full-res transient `rgba16float` targets shared across compute and render passes. */
export const RG_TRANSIENT_RGBA16F_USAGE =
  (typeof GPUTextureUsage !== 'undefined'
    ? GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
    : 29) as GPUTextureUsageFlags

/** Returns bytes per texel for common WebGPU texture formats. */
export function bytesPerTexel(format: GPUTextureFormat): number {
  switch (format) {
    case 'r8unorm':
    case 'r8snorm':
    case 'r8uint':
    case 'r8sint':
    case 'stencil8':
      return 1
    case 'r16float':
    case 'r16uint':
    case 'r16sint':
    case 'rg8unorm':
    case 'rg8snorm':
    case 'rg8uint':
    case 'rg8sint':
    case 'depth16unorm':
      return 2
    case 'r32float':
    case 'r32uint':
    case 'r32sint':
    case 'rg16float':
    case 'rg16uint':
    case 'rg16sint':
    case 'rgba8unorm':
    case 'rgba8unorm-srgb':
    case 'rgba8snorm':
    case 'rgba8uint':
    case 'rgba8sint':
    case 'bgra8unorm':
    case 'bgra8unorm-srgb':
    case 'rgb10a2unorm':
    case 'rgb10a2uint':
    case 'rg11b10ufloat':
    case 'rgb9e5ufloat':
    case 'depth32float':
      return 4
    case 'depth32float-stencil8':
    case 'rg32float':
    case 'rg32uint':
    case 'rg32sint':
    case 'rgba16float':
    case 'rgba16uint':
    case 'rgba16sint':
      return 8
    case 'rgba32float':
    case 'rgba32uint':
    case 'rgba32sint':
      return 16
    default:
      return 4
  }
}

/** Estimates GPU VRAM footprint in bytes for a texture descriptor. */
export function estimateTextureBytes(desc: RgTransientDesc): number {
  const w = Math.max(1, Math.round(desc.size[0]))
  const h = Math.max(1, Math.round(desc.size[1]))
  const d = Math.max(1, Math.round(desc.size[2] ?? 1))
  const mips = Math.max(1, desc.mipLevelCount ?? 1)
  const samples = Math.max(1, desc.sampleCount ?? 1)
  const bpt = bytesPerTexel(desc.format)
  const is3d = desc.dimension === '3d'
  let total = 0
  let mw = w
  let mh = h
  let md = d
  for (let m = 0; m < mips; m++) {
    total += mw * mh * md * bpt * samples
    mw = Math.max(1, mw >> 1)
    mh = Math.max(1, mh >> 1)
    if (is3d) md = Math.max(1, md >> 1)
  }
  return total
}

interface PoolEntry {
  slotId: number
  key: string
  width: number
  height: number
  depth: number
  format: GPUTextureFormat
  usage: GPUTextureUsageFlags
  dimension: GPUTextureDimension
  mipLevelCount: number
  sampleCount: number
  bytes: number
  texture: GPUTexture
  view: GPUTextureView
  busyUntil: number
  lastUsedFrame: number
  usedThisFrame: boolean
}

/**
 * Pool of physical `GPUTexture`s shared across non-overlapping transient pass lifetimes.
 * Deterministic first-fit interval coloring guarantees zero steady-state allocations and stable
 * `GPUTextureView` identities so downstream bind-group caches stay warm across frames.
 */
export function createTransientTexturePool(
  device: GPUDevice,
  options: { readonly promoteCommonUsage?: boolean } = {},
): TransientTexturePool {
  const promoteCommon = options.promoteCommonUsage !== false
  const buckets = new Map<string, PoolEntry[]>()
  let nextSlotId = 1
  let frameIndex = 0
  let dead = false

  let virtualCount = 0
  let virtualBytes = 0
  let physicalCount = 0
  let physicalBytes = 0

  const resolveUsage = (desc: RgTransientDesc): GPUTextureUsageFlags => {
    const dim = desc.dimension ?? '2d'
    const mips = desc.mipLevelCount ?? 1
    const samples = desc.sampleCount ?? 1
    if (
      promoteCommon &&
      dim === '2d' &&
      mips === 1 &&
      samples === 1 &&
      (desc.size[2] ?? 1) === 1 &&
      (desc.format === 'rgba16float' || desc.format === 'rgba8unorm')
    ) {
      return (desc.usage | RG_TRANSIENT_RGBA16F_USAGE) as GPUTextureUsageFlags
    }
    return desc.usage
  }

  const keyFor = (
    w: number,
    h: number,
    d: number,
    format: GPUTextureFormat,
    usage: GPUTextureUsageFlags,
    dim: GPUTextureDimension,
    mips: number,
    samples: number,
  ): string => `${w}x${h}x${d}:${format}:${usage}:${dim}:${mips}:${samples}`

  const poolTotals = (): { count: number; bytes: number } => {
    let count = 0
    let bytes = 0
    for (const list of buckets.values()) {
      for (let i = 0; i < list.length; i++) {
        count++
        bytes += list[i].bytes
      }
    }
    return { count, bytes }
  }

  return {
    get destroyed() {
      return dead
    },
    beginFrame() {
      if (dead) throw new Error('render-graph: TransientTexturePool used after destroy()')
      frameIndex++
      virtualCount = 0
      virtualBytes = 0
      physicalCount = 0
      physicalBytes = 0
      for (const list of buckets.values()) {
        for (let i = 0; i < list.length; i++) {
          list[i].busyUntil = -1
          list[i].usedThisFrame = false
        }
      }
    },
    resetReservations() {
      if (dead) throw new Error('render-graph: TransientTexturePool used after destroy()')
      virtualCount = 0
      virtualBytes = 0
      physicalCount = 0
      physicalBytes = 0
      for (const list of buckets.values()) {
        for (let i = 0; i < list.length; i++) {
          list[i].busyUntil = -1
          list[i].usedThisFrame = false
        }
      }
    },
    allocateInterval(desc, firstPass, lastPass) {
      if (dead) throw new Error('render-graph: TransientTexturePool used after destroy()')
      const w = Math.max(1, Math.round(desc.size[0]))
      const h = Math.max(1, Math.round(desc.size[1]))
      const d = Math.max(1, Math.round(desc.size[2] ?? 1))
      const dim: GPUTextureDimension = desc.dimension ?? '2d'
      const mips = Math.max(1, desc.mipLevelCount ?? 1)
      const samples = Math.max(1, desc.sampleCount ?? 1)
      const usage = resolveUsage(desc)
      const bytes = estimateTextureBytes({ ...desc, size: [w, h, d], dimension: dim, mipLevelCount: mips, sampleCount: samples })
      const key = keyFor(w, h, d, desc.format, usage, dim, mips, samples)

      virtualCount++
      virtualBytes += bytes

      let list = buckets.get(key)
      if (!list) {
        list = []
        buckets.set(key, list)
      }

      let chosen: PoolEntry | null = null
      for (let i = 0; i < list.length; i++) {
        if (list[i].busyUntil < firstPass) {
          chosen = list[i]
          break
        }
      }

      if (!chosen) {
        const slotId = nextSlotId++
        const texture = device.createTexture({
          label: `rg-pool-${slotId}-${desc.format}-${w}x${h}`,
          size: d > 1 ? [w, h, d] : [w, h],
          format: desc.format,
          usage,
          dimension: dim,
          mipLevelCount: mips,
          sampleCount: samples,
        })
        chosen = {
          slotId,
          key,
          width: w,
          height: h,
          depth: d,
          format: desc.format,
          usage,
          dimension: dim,
          mipLevelCount: mips,
          sampleCount: samples,
          bytes,
          texture,
          view: texture.createView(),
          busyUntil: -1,
          lastUsedFrame: frameIndex,
          usedThisFrame: false,
        }
        list.push(chosen)
      }

      chosen.busyUntil = lastPass
      chosen.lastUsedFrame = frameIndex
      if (!chosen.usedThisFrame) {
        chosen.usedThisFrame = true
        physicalCount++
        physicalBytes += chosen.bytes
      }
      return chosen
    },
    trim(maxIdleFrames = 120) {
      if (dead) return 0
      let freed = 0
      for (const [key, list] of buckets) {
        let keep = 0
        for (let i = 0; i < list.length; i++) {
          const entry = list[i]
          if (!entry.usedThisFrame && frameIndex - entry.lastUsedFrame > maxIdleFrames) {
            try { entry.texture.destroy() } catch { /* already destroyed or device lost */ }
            freed++
          } else {
            list[keep++] = entry
          }
        }
        list.length = keep
        if (keep === 0) buckets.delete(key)
      }
      return freed
    },
    releaseAll() {
      if (dead) return 0
      let freed = 0
      for (const list of buckets.values()) {
        for (let i = 0; i < list.length; i++) {
          try { list[i].texture.destroy() } catch { /* already destroyed or device lost */ }
          freed++
        }
      }
      buckets.clear()
      virtualCount = 0
      virtualBytes = 0
      physicalCount = 0
      physicalBytes = 0
      return freed
    },
    stats() {
      const totals = poolTotals()
      const savedBytes = Math.max(0, virtualBytes - physicalBytes)
      return {
        virtualCount,
        virtualBytes,
        physicalCount,
        physicalBytes,
        savedBytes,
        aliasingRatio: virtualBytes > 0 ? physicalBytes / virtualBytes : 1,
        poolTextureCount: totals.count,
        poolBytes: totals.bytes,
      }
    },
    destroy() {
      if (dead) return
      dead = true
      for (const list of buckets.values()) {
        for (let i = 0; i < list.length; i++) {
          try { list[i].texture.destroy() } catch { /* already destroyed or device lost */ }
        }
      }
      buckets.clear()
      virtualCount = 0
      virtualBytes = 0
      physicalCount = 0
      physicalBytes = 0
    },
  }
}

interface TextureRecord {
  id: RgTextureHandle
  label: string
  imported: boolean
  output?: boolean
  desc: RgTransientDesc | null
  texture: GPUTexture | null
  view: GPUTextureView | null
  firstPass: number
  lastPass: number
}

interface BufferRecord {
  id: RgBufferHandle
  label: string
  buffer: GPUBuffer
}

function collectRenderGroupHazards(
  group: readonly RgRenderPassDesc[],
  next: RgRenderPassDesc,
  resolveView: (h: RgTextureHandle) => GPUTextureView,
  resolveBuffer: (h: RgBufferHandle) => GPUBuffer,
): boolean {
  // Check storage/buffer hazards and non-attachment texture hazards across the ENTIRE merged group,
  // using physical resolved handles so transient aliases cannot hide a pass boundary.
  const nextReadViews = new Set<GPUTextureView>()
  if (next.reads) for (let i = 0; i < next.reads.length; i++) nextReadViews.add(resolveView(next.reads[i]))
  const nextWriteViews = new Set<GPUTextureView>()
  if (next.writes) for (let i = 0; i < next.writes.length; i++) nextWriteViews.add(resolveView(next.writes[i]))
  const nextReadBufs = new Set<GPUBuffer>()
  if (next.readBuffers) for (let i = 0; i < next.readBuffers.length; i++) nextReadBufs.add(resolveBuffer(next.readBuffers[i]))
  const nextWriteBufs = new Set<GPUBuffer>()
  if (next.writeBuffers) for (let i = 0; i < next.writeBuffers.length; i++) nextWriteBufs.add(resolveBuffer(next.writeBuffers[i]))

  for (let g = 0; g < group.length; g++) {
    const prev = group[g]
    // Attachment writes vs next reads
    if (nextReadViews.size > 0) {
      for (let c = 0; c < prev.colorAttachments.length; c++) {
        if (nextReadViews.has(resolveView(prev.colorAttachments[c].texture))) return true
      }
      const da = prev.depthStencilAttachment ?? null
      if (da && !da.depthReadOnly && nextReadViews.has(resolveView(da.texture))) return true
    }
    // Non-attachment texture writes vs reads/writes
    if (prev.writes) {
      for (let w = 0; w < prev.writes.length; w++) {
        const wv = resolveView(prev.writes[w])
        if (nextReadViews.has(wv) || nextWriteViews.has(wv)) return true
      }
    }
    if (prev.reads && nextWriteViews.size > 0) {
      for (let r = 0; r < prev.reads.length; r++) {
        if (nextWriteViews.has(resolveView(prev.reads[r]))) return true
      }
    }
    // Storage/buffer RAW, WAW, and WAR hazards require a pass boundary
    if (prev.writeBuffers) {
      for (let w = 0; w < prev.writeBuffers.length; w++) {
        const wb = resolveBuffer(prev.writeBuffers[w])
        if (nextReadBufs.has(wb) || nextWriteBufs.has(wb)) return true
      }
    }
    if (prev.readBuffers && nextWriteBufs.size > 0) {
      for (let r = 0; r < prev.readBuffers.length; r++) {
        if (nextWriteBufs.has(resolveBuffer(prev.readBuffers[r]))) return true
      }
    }
  }
  return false
}

function canMergeIntoRenderGroup(
  group: readonly RgRenderPassDesc[],
  b: RgRenderPassDesc,
  resolveView: (h: RgTextureHandle) => GPUTextureView,
  resolveBuffer: (h: RgBufferHandle) => GPUBuffer,
): boolean {
  const a = group[group.length - 1]
  // A private result may need the preceding GPU pass to finish before it can be consumed.
  if (a.allowMerge === false || b.allowMerge === false || b.dependsOn?.length) return false

  // Timestamp compatibility across the COMPLETE group:
  // - Once any pass in the group writes endOfPassWriteIndex, no further pass may merge.
  // - No merged successor may write beginningOfPassWriteIndex (the GPU pass already began).
  // - If both the group and `b` carry timestampWrites, they must target the same GPUQuerySet.
  let groupQuerySet: GPUQuerySet | null = null
  for (let g = 0; g < group.length; g++) {
    const ts = group[g].timestampWrites
    if (!ts) continue
    if (ts.endOfPassWriteIndex !== undefined) return false
    if (groupQuerySet && groupQuerySet !== ts.querySet) return false
    groupQuerySet = ts.querySet
  }
  if (b.timestampWrites) {
    if (b.timestampWrites.beginningOfPassWriteIndex !== undefined) return false
    if (groupQuerySet && groupQuerySet !== b.timestampWrites.querySet) return false
  }

  // Viewport / scissor inheritance guard: if any earlier pass in the group set a custom viewport or scissor,
  // a successor that omits it would inherit the narrowed rect instead of full-attachment defaults.
  let groupHasViewport = false
  let groupHasScissor = false
  for (let g = 0; g < group.length; g++) {
    if (group[g].viewport) groupHasViewport = true
    if (group[g].scissor || (group[g].viewport && group[g].viewport!.length === 2)) groupHasScissor = true
  }
  if (groupHasViewport && !b.viewport) return false
  if (groupHasScissor && !b.scissor && !(b.viewport && b.viewport.length === 2)) return false

  if (a.colorAttachments.length !== b.colorAttachments.length) return false
  for (let i = 0; i < a.colorAttachments.length; i++) {
    const ca = a.colorAttachments[i]
    const cb = b.colorAttachments[i]
    if (ca.storeOp !== 'store' || cb.loadOp !== 'load') return false
    if (resolveView(ca.texture) !== resolveView(cb.texture)) return false
  }
  const da = a.depthStencilAttachment ?? null
  const db = b.depthStencilAttachment ?? null
  if ((da === null) !== (db === null)) return false
  if (da && db) {
    if (resolveView(da.texture) !== resolveView(db.texture)) return false
    if (Boolean(da.depthReadOnly) !== Boolean(db.depthReadOnly)) return false
    if (!da.depthReadOnly) {
      if (da.depthStoreOp === 'discard' || db.depthLoadOp === 'clear') return false
    }
  }
  if (collectRenderGroupHazards(group, b, resolveView, resolveBuffer)) return false
  return true
}

function applyViewportScissor(
  pass: GPURenderPassEncoder,
  viewport: readonly [number, number] | readonly [number, number, number, number] | undefined,
  scissor: readonly [number, number, number, number] | undefined,
): void {
  if (viewport) {
    if (viewport.length === 2) {
      pass.setViewport?.(0, 0, viewport[0], viewport[1], 0, 1)
      if (!scissor) pass.setScissorRect?.(0, 0, viewport[0], viewport[1])
    } else {
      pass.setViewport?.(viewport[0], viewport[1], viewport[2], viewport[3], 0, 1)
    }
  }
  if (scissor) {
    pass.setScissorRect?.(scissor[0], scissor[1], scissor[2], scissor[3])
  }
}

/**
 * Creates a typed declarative WebGPU Render Graph bound to a single `GPUDevice`.
 * Call `beginFrame()` -> `importTexture()`/`createTransient()` -> `addPass()` -> `execute(encoder)` each frame,
 * and `destroy()` on teardown or `device.lost`.
 */
export function createRenderGraph(device: GPUDevice, options: RenderGraphOptions = {}): RenderGraph {
  const cullUnused = options.cullUnused ?? true
  const mergePasses = options.mergePasses !== false
  const pool = createTransientTexturePool(device, { promoteCommonUsage: options.promoteCommonUsage })

  const textures: TextureRecord[] = []
  const buffers: BufferRecord[] = []
  const passes: RgPassDesc[] = []
  let compiled: RgCompiledPlan | null = null
  let lastStats: RenderGraphStats = {
    declaredPassCount: 0,
    compiledPassCount: 0,
    culledPassCount: 0,
    renderPassCount: 0,
    openedRenderPassCount: 0,
    mergedRenderPassCount: 0,
    virtualCount: 0,
    virtualBytes: 0,
    physicalCount: 0,
    physicalBytes: 0,
    savedBytes: 0,
    aliasingRatio: 1,
    poolTextureCount: 0,
    poolBytes: 0,
  }

  // Reusable scratch arrays for compile() / execute() to avoid steady-state GC churn.
  const orderScratch: RgPassId[] = []
  const namesScratch: string[] = []
  const mergedScratch: boolean[] = []
  const lifetimesScratch = new Map<RgTextureHandle, readonly [number, number]>()
  const colorAttachScratch: GPURenderPassColorAttachment[] = []
  const depthAttachScratch: GPURenderPassDepthStencilAttachment = {
    view: null as unknown as GPUTextureView,
    depthLoadOp: 'load',
    depthStoreOp: 'store',
    depthClearValue: 0,
  }

  const assertAlive = () => {
    if (pool.destroyed) throw new Error('render-graph: RenderGraph used after destroy()')
  }

  const resolveTexture = (handle: RgTextureHandle): GPUTexture => {
    const rec = textures[handle]
    if (!rec || !rec.texture) throw new Error(`render-graph: texture handle ${handle} is not resolved`)
    return rec.texture
  }

  const resolveView = (handle: RgTextureHandle): GPUTextureView => {
    const rec = textures[handle]
    if (!rec || !rec.view) throw new Error(`render-graph: texture view handle ${handle} is not resolved`)
    return rec.view
  }

  const collectPassIO = (
    p: RgPassDesc,
    outReads: Set<RgTextureHandle>,
    outWrites: Set<RgTextureHandle>,
  ): void => {
    outReads.clear()
    outWrites.clear()
    if (p.reads) for (let i = 0; i < p.reads.length; i++) outReads.add(p.reads[i])
    if (p.writes) for (let i = 0; i < p.writes.length; i++) outWrites.add(p.writes[i])
    if (p.kind === 'render') {
      for (let i = 0; i < p.colorAttachments.length; i++) {
        const ca = p.colorAttachments[i]
        outWrites.add(ca.texture)
        if (ca.loadOp === 'load') outReads.add(ca.texture)
      }
      if (p.depthStencilAttachment) {
        const da = p.depthStencilAttachment
        if (da.depthReadOnly) {
          outReads.add(da.texture)
        } else {
          outWrites.add(da.texture)
          if (da.depthLoadOp !== 'clear') outReads.add(da.texture)
        }
      }
    }
  }

  const registerImport = (label: string, texture: GPUTexture | null, view: GPUTextureView, output: boolean) => {
    assertAlive()
    const id = textures.length as RgTextureHandle
    textures.push({ id, label, imported: true, output, desc: null, texture, view, firstPass: -1, lastPass: -1 })
    compiled = null
    return id
  }

  const compile = (): RgCompiledPlan => {
    assertAlive()
    if (compiled) return compiled

    const n = passes.length
    const passReads: Set<RgTextureHandle>[] = new Array(n)
    const passWrites: Set<RgTextureHandle>[] = new Array(n)
    for (let i = 0; i < n; i++) {
      passReads[i] = new Set<RgTextureHandle>()
      passWrites[i] = new Set<RgTextureHandle>()
      collectPassIO(passes[i], passReads[i], passWrites[i])
    }

    // Only real inputs propagate liveness. Add ordering constraints after pruning so an
    // intervening dead overwrite cannot break the chain between surviving readers and writers.
    const rev: Set<number>[] = Array.from({ length: n }, () => new Set<number>())
    // Early transient reads depend on the first writer other than the reader itself.
    const texWriters = new Map<RgTextureHandle, number[]>()
    for (let i = 0; i < n; i++) {
      for (const w of passWrites[i]) {
        let list = texWriters.get(w)
        if (!list) { list = []; texWriters.set(w, list) }
        list.push(i)
      }
    }

    const lastTexWriter = new Map<RgTextureHandle, number>()
    const lastBufWriter = new Map<RgBufferHandle, number>()

    for (let i = 0; i < n; i++) {
      const p = passes[i]
      if (p.dependsOn) for (const producer of p.dependsOn) {
        if (!Number.isInteger(producer) || producer < 0 || producer >= i) {
          throw new Error(`render-graph: ${p.name} must depend on an earlier pass, got ${producer}`)
        }
        rev[i].add(producer)
      }
      // Texture RAW / out-of-order producer edges
      for (const r of passReads[i]) {
        const prevW = lastTexWriter.get(r)
        if (prevW !== undefined) {
          rev[i].add(prevW)
        } else if (!textures[r]?.imported) {
          // Bind out-of-order transient reads to the first (initializing) writer only so a later overwrite
          // gets a WAR edge (reader -> overwrite) instead of creating a false cycle.
          const allW = texWriters.get(r)
          if (allW) {
            for (let k = 0; k < allW.length; k++) {
              if (allW[k] !== i) {
                rev[i].add(allW[k])
                break
              }
            }
          }
        }
      }
      for (const w of passWrites[i]) lastTexWriter.set(w, i)
      // Buffers are imported. Early reads consume the pre-existing value.
      if (p.readBuffers) for (const b of p.readBuffers) {
        const writer = lastBufWriter.get(b)
        if (writer !== undefined) rev[i].add(writer)
      }
      if (p.writeBuffers) for (const b of p.writeBuffers) lastBufWriter.set(b, i)
    }

    // Dead-pass culling: keep passes reachable backward from sinks (imported resource writers or sideEffect).
    const live = new Uint8Array(n)
    if (!cullUnused) {
      live.fill(1)
    } else {
      const stack: number[] = []
      for (let i = 0; i < n; i++) {
        const p = passes[i]
        let isSink = Boolean(p.sideEffect)
        if (!isSink) {
          for (const w of passWrites[i]) {
            const target = textures[w]
            if (cullUnused === 'explicit' ? target?.output && lastTexWriter.get(w) === i : target?.imported) {
              isSink = true
              break
            }
          }
        }
        if (!isSink && p.writeBuffers && p.writeBuffers.length > 0) isSink = true
        if (isSink) {
          live[i] = 1
          stack.push(i)
        }
      }
      while (stack.length > 0) {
        const cur = stack.pop()!
        for (const dep of rev[cur]) {
          if (!live[dep]) {
            live[dep] = 1
            stack.push(dep)
          }
        }
      }
    }

    // RAW and private inputs, then WAW and WAR over live versions only. A load/modify/store
    // already retained its previous writer through the read. A clear only has to wait for it.
    const adj: Set<number>[] = Array.from({ length: n }, () => new Set<number>())
    const texReaders = new Map<RgTextureHandle, number[]>()
    const bufReaders = new Map<RgBufferHandle, number[]>()
    lastTexWriter.clear()
    lastBufWriter.clear()
    const orderAccess = <H extends number>(
      i: number, reads: Iterable<H> | undefined, writes: Iterable<H> | undefined,
      readers: Map<H, number[]>, writers: Map<H, number>, imported: (h: H) => boolean,
    ) => {
      if (reads) for (const r of reads) {
        let pending = readers.get(r)
        if (!pending) { pending = []; readers.set(r, pending) }
        pending.push(i)
      }
      if (writes) for (const w of writes) {
        const prev = writers.get(w)
        if (prev !== undefined && prev !== i) adj[prev].add(i)
        const pending = readers.get(w)
        // Early transient readers consume the first write. Protect them until the next one.
        if (pending && (prev !== undefined || imported(w))) {
          for (const reader of pending) if (reader !== i) adj[reader].add(i)
          pending.length = 0
        }
        writers.set(w, i)
      }
    }
    const importedTexture = (h: RgTextureHandle) => textures[h]?.imported
    const importedBuffer = () => true
    for (let i = 0; i < n; i++) {
      if (!live[i]) continue
      for (const producer of rev[i]) adj[producer].add(i)
      orderAccess(i, passReads[i], passWrites[i], texReaders, lastTexWriter, importedTexture)
      const p = passes[i]
      if (p.readBuffers || p.writeBuffers) orderAccess(i, p.readBuffers, p.writeBuffers, bufReaders, lastBufWriter, importedBuffer)
    }

    // Deterministic Kahn topological sort over live passes (lowest declaration index wins ties).
    const indeg = new Int32Array(n)
    let liveCount = 0
    for (let i = 0; i < n; i++) {
      if (!live[i]) continue
      liveCount++
      for (const next of adj[i]) {
        if (live[next]) indeg[next]++
      }
    }

    const ready: number[] = []
    for (let i = 0; i < n; i++) {
      if (live[i] && indeg[i] === 0) ready.push(i)
    }

    orderScratch.length = 0
    namesScratch.length = 0
    while (ready.length > 0) {
      // Pick minimum declaration index for deterministic ordering.
      let bestPos = 0
      for (let i = 1; i < ready.length; i++) {
        if (ready[i] < ready[bestPos]) bestPos = i
      }
      const cur = ready[bestPos]
      ready.splice(bestPos, 1)
      orderScratch.push(cur as RgPassId)
      namesScratch.push(passes[cur].name)
      for (const next of adj[cur]) {
        if (!live[next]) continue
        if (--indeg[next] === 0) ready.push(next)
      }
    }

    if (orderScratch.length !== liveCount) {
      const stuck: string[] = []
      for (let i = 0; i < n; i++) {
        if (live[i] && indeg[i] > 0) stuck.push(passes[i].name)
      }
      throw new Error(`render-graph: dependency cycle detected involving passes [${stuck.join(', ')}]`)
    }

    // Compute exact transient texture lifetimes [firstPass, lastPass] in compiled order.
    lifetimesScratch.clear()
    for (let t = 0; t < textures.length; t++) {
      textures[t].firstPass = -1
      textures[t].lastPass = -1
    }
    for (let orderIdx = 0; orderIdx < orderScratch.length; orderIdx++) {
      const passIdx = orderScratch[orderIdx]
      for (const h of passReads[passIdx]) {
        const rec = textures[h]
        if (!rec || rec.imported) continue
        if (rec.firstPass < 0) rec.firstPass = orderIdx
        rec.lastPass = orderIdx
      }
      for (const h of passWrites[passIdx]) {
        const rec = textures[h]
        if (!rec || rec.imported) continue
        if (rec.firstPass < 0) rec.firstPass = orderIdx
        rec.lastPass = orderIdx
      }
    }

    // Reset any prior unexecuted plan reservations before allocating intervals for this plan.
    pool.resetReservations()
    // Allocate transient textures in deterministic ascending firstPass order so interval aliasing is optimal & stable.
    const liveTransients: TextureRecord[] = []
    for (let t = 0; t < textures.length; t++) {
      const rec = textures[t]
      if (!rec.imported && rec.firstPass >= 0 && rec.desc) {
        liveTransients.push(rec)
        lifetimesScratch.set(rec.id, [rec.firstPass, rec.lastPass])
      }
    }
    liveTransients.sort((a, b) => (a.firstPass - b.firstPass) || (a.id - b.id))
    for (let i = 0; i < liveTransients.length; i++) {
      const rec = liveTransients[i]
      const pooled = pool.allocateInterval(rec.desc!, rec.firstPass, rec.lastPass)
      rec.texture = pooled.texture
      rec.view = pooled.view
    }

    // Compute adjacent render-pass auto-merging groups.
    const resolveBuffer = (handle: RgBufferHandle): GPUBuffer => {
      const rec = buffers[handle]
      if (!rec) throw new Error(`render-graph: buffer handle ${handle} is out of range`)
      return rec.buffer
    }
    mergedScratch.length = orderScratch.length
    let renderPassCount = 0
    let openedRenderPassCount = 0
    let mergedRenderPassCount = 0
    const activeGroup: RgRenderPassDesc[] = []
    for (let i = 0; i < orderScratch.length; i++) {
      const p = passes[orderScratch[i]]
      mergedScratch[i] = false
      if (p.kind !== 'render') {
        activeGroup.length = 0
        continue
      }
      renderPassCount++
      if (mergePasses && activeGroup.length > 0 && canMergeIntoRenderGroup(activeGroup, p, resolveView, resolveBuffer)) {
        mergedScratch[i] = true
        activeGroup.push(p)
        mergedRenderPassCount++
        continue
      }
      activeGroup.length = 0
      activeGroup.push(p)
      openedRenderPassCount++
    }

    const poolStats = pool.stats()
    lastStats = {
      declaredPassCount: n,
      compiledPassCount: orderScratch.length,
      culledPassCount: n - orderScratch.length,
      renderPassCount,
      openedRenderPassCount,
      mergedRenderPassCount,
      ...poolStats,
    }
    compiled = {
      order: orderScratch.slice(),
      names: namesScratch.slice(),
      mergedWithPrev: mergedScratch.slice(),
      lifetimes: new Map(lifetimesScratch),
      stats: lastStats,
    }
    return compiled
  }

  return {
    pool,
    get destroyed() {
      return pool.destroyed
    },
    beginFrame() {
      assertAlive()
      textures.length = 0
      buffers.length = 0
      passes.length = 0
      compiled = null
      pool.beginFrame()
    },
    importTexture(label, texture, view) {
      return registerImport(label, texture, view, false)
    },
    importOutput(label, texture, view) {
      return registerImport(label, texture, view, true)
    },
    createTransient(desc) {
      assertAlive()
      const id = textures.length as RgTextureHandle
      textures.push({ id, label: desc.label, imported: false, desc, texture: null, view: null, firstPass: -1, lastPass: -1 })
      compiled = null
      return id
    },
    importBuffer(label, buffer) {
      assertAlive()
      const id = buffers.length as RgBufferHandle
      buffers.push({ id, label, buffer })
      compiled = null
      return id
    },
    addPass(pass) {
      assertAlive()
      const id = passes.length as RgPassId
      passes.push(pass)
      compiled = null
      return id
    },
    compile,
    execute(encoder) {
      const plan = compile()
      const execCtx: RgExecutionContext = { encoder, resolveTexture, resolveView }
      const len = plan.order.length
      let i = 0
      while (i < len) {
        const p = passes[plan.order[i]]
        if (p.kind === 'render') {
          // Find the contiguous merged group [i .. endGroup].
          let endGroup = i
          while (endGroup + 1 < len && plan.mergedWithPrev[endGroup + 1]) endGroup++
          const lastPass = passes[plan.order[endGroup]] as RgRenderPassDesc

          colorAttachScratch.length = p.colorAttachments.length
          for (let c = 0; c < p.colorAttachments.length; c++) {
            const ca = p.colorAttachments[c]
            colorAttachScratch[c] = {
              view: resolveView(ca.texture),
              loadOp: ca.loadOp,
              storeOp: lastPass.colorAttachments[c].storeOp,
              ...(ca.clearValue !== undefined ? { clearValue: ca.clearValue } : {}),
            }
          }
          let depthAttachment: GPURenderPassDepthStencilAttachment | undefined
          if (p.depthStencilAttachment) {
            const da = p.depthStencilAttachment
            const lastDa = lastPass.depthStencilAttachment!
            depthAttachScratch.view = resolveView(da.texture)
            if (da.depthReadOnly) {
              depthAttachScratch.depthReadOnly = true
              depthAttachScratch.depthLoadOp = undefined
              depthAttachScratch.depthStoreOp = undefined
              depthAttachScratch.depthClearValue = undefined
            } else {
              depthAttachScratch.depthReadOnly = false
              depthAttachScratch.depthLoadOp = da.depthLoadOp ?? 'load'
              depthAttachScratch.depthStoreOp = lastDa.depthStoreOp ?? 'store'
              depthAttachScratch.depthClearValue = da.depthClearValue ?? 0
            }
            depthAttachment = depthAttachScratch
          }

          let tsWrites: GPURenderPassTimestampWrites | undefined = p.timestampWrites
          if (endGroup > i && lastPass.timestampWrites) {
            tsWrites = {
              querySet: (p.timestampWrites ?? lastPass.timestampWrites).querySet,
              ...(p.timestampWrites?.beginningOfPassWriteIndex !== undefined
                ? { beginningOfPassWriteIndex: p.timestampWrites.beginningOfPassWriteIndex }
                : {}),
              ...(lastPass.timestampWrites.endOfPassWriteIndex !== undefined
                ? { endOfPassWriteIndex: lastPass.timestampWrites.endOfPassWriteIndex }
                : {}),
            }
          }

          const label = endGroup > i ? `${p.name}+${endGroup - i}` : p.name
          const rp = encoder.beginRenderPass({
            label,
            colorAttachments: colorAttachScratch,
            ...(depthAttachment ? { depthStencilAttachment: depthAttachment } : {}),
            ...(tsWrites ? { timestampWrites: tsWrites } : {}),
          })
          const renderCtx: RgRenderContext = { encoder, pass: rp, resolveTexture, resolveView }
          for (let g = i; g <= endGroup; g++) {
            const gp = passes[plan.order[g]] as RgRenderPassDesc
            applyViewportScissor(rp, gp.viewport, gp.scissor)
            gp.execute(renderCtx)
          }
          rp.end()
          i = endGroup + 1
        } else if (p.kind === 'compute') {
          p.execute({ encoder, resolveTexture, resolveView, timestampWrites: p.timestampWrites })
          i++
        } else {
          p.execute(execCtx)
          i++
        }
      }
      return plan.stats
    },
    resolveTexture,
    resolveView,
    stats() {
      const ps = pool.stats()
      return {
        ...lastStats,
        poolTextureCount: ps.poolTextureCount,
        poolBytes: ps.poolBytes,
      }
    },
    trim(maxIdleFrames?: number) {
      return pool.trim(maxIdleFrames)
    },
    releaseAll() {
      textures.length = 0
      buffers.length = 0
      passes.length = 0
      compiled = null
      return pool.releaseAll()
    },
    destroy() {
      pool.destroy()
      textures.length = 0
      buffers.length = 0
      passes.length = 0
      compiled = null
    },
  }
}
