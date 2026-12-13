// The device, and how the probe times what it draws (#140).
//
// A page's frames are held to the screen's rate, so "60 fps" says nothing about how much room
// is left. The probe therefore draws a batch of frames into a texture nobody shows, waits until
// the GPU has finished them all, and divides: milliseconds a frame at the device's own pace.

export interface GpuLedgerSnapshot {
  bufferBytes: number
  textureBytes: number
  totalBytes: number
  buffers: number
  textures: number
  peakBufferBytes: number
  peakTextureBytes: number
  peakBytes: number
}

export interface GpuLedger {
  snapshot(): GpuLedgerSnapshot
}

export interface SyncCompileOffender {
  label: string
  kind: 'render' | 'compute'
  afterReady: boolean
  allowed: boolean
  atMs: number
}

/** Structured telemetry for any non-tool/non-studio pipeline compiled after loader dismiss (#1611, #1610 hook). */
export interface LatePipelineCompile {
  readonly label: string
  readonly kind: 'render' | 'compute'
  readonly sync: boolean
  readonly atMs: number
  readonly elapsedSinceReadyMs: number
}

export interface PipelineMetrics {
  syncTotal: number
  syncAfterReady: number
  syncAllowed: number
  syncOffenders: SyncCompileOffender[]
  asyncTotal: number
  /** Non-tool/non-studio async pipelines created after `markReady(true)` (#1611). */
  lateAsyncAfterReady: number
  /** Total non-tool/non-studio pipelines (sync + async) compiled after `markReady(true)` (#1611). */
  latePipelineCompiles: number
  /** Bounded list of recent late pipeline compile records after `markReady(true)`. */
  lateCompiles: LatePipelineCompile[]
  inFlight: number
  peakInFlight: number
  peakInFlightPostBoot: number
  postBootQueueActive: boolean
  ready: boolean
  warmed: number
  total: number
}

export interface PipelineTracker {
  readonly peakInFlightPostBoot: number
  readonly latePipelineCompiles: number
  snapshot(): PipelineMetrics
  resetWindow(): void
  setPostBootQueue(on: boolean): void
  declareWarmSet(total: number): void
  markWarmStep(delta?: number): void
  markReady(ready: boolean): void
  isReadbackOrToolLabel(label: string): boolean
  onSyncCompile(fn: (offender: SyncCompileOffender) => void): () => void
  onLateCompile(fn: (compile: LatePipelineCompile) => void): () => void
}

export interface Gpu {
  adapter: GPUAdapter
  device: GPUDevice
  /** Preferred swapchain canvas format (e.g. bgra8unorm). */
  format: GPUTextureFormat
  /** Linear HDR offscreen scene format: rg11b10ufloat when renderable, else rgba16float. */
  sceneFormat: GPUTextureFormat
  /** Whether WGSL shader-f16 is enabled on this device. */
  canF16: boolean
  /** Whether hardware ASTC 2D block texture compression (`texture-compression-astc`) is enabled (#1613). */
  canAstc: boolean
  /** Whether hardware BC block texture compression (`texture-compression-bc`) is enabled (#1613). */
  canBc: boolean
  /** Whether the device can stamp the start and end of a pass with the GPU's own clock. */
  canTime: boolean
  /** Whatever went wrong on the device after it was opened, as text. */
  faults: string[]
  /** Live & peak byte counts of GPU buffers and textures allocated on this device (#255). */
  ledger: GpuLedger
  /** Central pipeline compile tracker, allow-list, and post-boot 1-at-a-time async queue (#935). */
  pipelines: PipelineTracker
  /**
   * Hears the device lost (#81): a GPU reset, a phone that ran short of memory, a tab long in the background. Told
   * once, at once if it is gone already. Nothing drawn with it is drawn again: the page must stop and say so.
   */
  onLost(each: (info: { reason: string; message: string }) => void): void
}

const TEXEL_BYTES: Record<string, number> = {
  r8unorm: 1, r8snorm: 1, r8uint: 1, r8sint: 1, stencil8: 1,
  r16uint: 2, r16sint: 2, r16float: 2, rg8unorm: 2, rg8snorm: 2, rg8uint: 2, rg8sint: 2, depth16unorm: 2,
  r32uint: 4, r32sint: 4, r32float: 4, rg16uint: 4, rg16sint: 4, rg16float: 4,
  rgba8unorm: 4, 'rgba8unorm-srgb': 4, rgba8snorm: 4, rgba8uint: 4, rgba8sint: 4,
  bgra8unorm: 4, 'bgra8unorm-srgb': 4, rgb9e5ufloat: 4, rgb10a2uint: 4, rgb10a2unorm: 4, rg11b10ufloat: 4,
  depth24plus: 4, 'depth24plus-stencil8': 4, depth32float: 4,
  rg32uint: 8, rg32sint: 8, rg32float: 8, rgba16uint: 8, rgba16sint: 8, rgba16float: 8, 'depth32float-stencil8': 8,
  rgba32uint: 16, rgba32sint: 16, rgba32float: 16,
}

const BLOCK_FORMAT: Record<string, readonly [number, number, number]> = {
  'bc1-rgba-unorm': [4, 4, 8], 'bc1-rgba-unorm-srgb': [4, 4, 8],
  'bc2-rgba-unorm': [4, 4, 16], 'bc2-rgba-unorm-srgb': [4, 4, 16],
  'bc3-rgba-unorm': [4, 4, 16], 'bc3-rgba-unorm-srgb': [4, 4, 16],
  'bc4-r-unorm': [4, 4, 8], 'bc4-r-snorm': [4, 4, 8],
  'bc5-rg-unorm': [4, 4, 16], 'bc5-rg-snorm': [4, 4, 16],
  'bc6h-rgb-ufloat': [4, 4, 16], 'bc6h-rgb-float': [4, 4, 16],
  'bc7-rgba-unorm': [4, 4, 16], 'bc7-rgba-unorm-srgb': [4, 4, 16],
  'etc2-rgb8unorm': [4, 4, 8], 'etc2-rgb8unorm-srgb': [4, 4, 8],
  'etc2-rgb8a1unorm': [4, 4, 8], 'etc2-rgb8a1unorm-srgb': [4, 4, 8],
  'etc2-rgba8unorm': [4, 4, 16], 'etc2-rgba8unorm-srgb': [4, 4, 16],
  'eac-r11unorm': [4, 4, 8], 'eac-r11snorm': [4, 4, 8],
  'eac-rg11unorm': [4, 4, 16], 'eac-rg11snorm': [4, 4, 16],
}

/** Estimates GPU backing bytes for a `GPUTextureDescriptor` across mip levels, array layers/3D depth, and MSAA samples. */
export function estimateTextureBytes(desc: GPUTextureDescriptor): number {
  const s = desc.size
  let w = 1, h = 1, d = 1
  if (Array.isArray(s)) {
    w = Math.max(1, Math.floor(Number(s[0]) || 1))
    h = Math.max(1, Math.floor(Number(s[1]) || 1))
    d = Math.max(1, Math.floor(Number(s[2]) || 1))
  } else if (s && typeof s === 'object') {
    const ext = s as GPUExtent3DDict
    w = Math.max(1, Math.floor(Number(ext.width) || 1))
    h = Math.max(1, Math.floor(Number(ext.height) || 1))
    d = Math.max(1, Math.floor(Number(ext.depthOrArrayLayers) || 1))
  }
  const dim = desc.dimension ?? '2d'
  const mips = Math.max(1, Math.floor(Number(desc.mipLevelCount) || 1))
  const samples = Math.max(1, Math.floor(Number(desc.sampleCount) || 1))
  const fmt = String(desc.format ?? 'rgba8unorm')
  let block = BLOCK_FORMAT[fmt]
  if (!block && fmt.startsWith('astc-')) {
    const m = /^astc-(\d+)x(\d+)-/.exec(fmt)
    if (m) block = [Number(m[1]), Number(m[2]), 16] as const
  }
  const bpp = TEXEL_BYTES[fmt] ?? 4
  let total = 0
  for (let m = 0; m < mips; m++) {
    const mw = Math.max(1, w >> m)
    const mh = dim === '1d' ? 1 : Math.max(1, h >> m)
    const md = dim === '3d' ? Math.max(1, d >> m) : d
    if (block) total += Math.ceil(mw / block[0]) * Math.ceil(mh / block[1]) * md * block[2]
    else total += mw * mh * md * bpp * samples
  }
  return total
}

const deviceLedgers = new WeakMap<object, GpuLedger>()
const destroyReleases = new WeakMap<object, () => void>()
const hookedProtos = new WeakSet<object>()
const gcRegistry = typeof FinalizationRegistry === 'function'
  ? new FinalizationRegistry<() => void>((release) => { try { release() } catch { /* ignore */ } })
  : null

function ensureDestroyProtoHook(proto: { destroy?: () => void } | undefined): boolean {
  if (!proto || typeof proto.destroy !== 'function') return false
  if (hookedProtos.has(proto)) return true
  const orig = proto.destroy
  try {
    proto.destroy = function (this: object) {
      const release = destroyReleases.get(this)
      if (release) {
        destroyReleases.delete(this)
        try { gcRegistry?.unregister(this) } catch { /* ignore */ }
        release()
      }
      return orig.call(this)
    }
    hookedProtos.add(proto)
    return true
  } catch {
    return false
  }
}

/**
 * Wraps `createBuffer` / `createTexture` once on `device` (and `destroy` once on the resource prototypes, with an
 * instance fallback for mocks) to maintain a live & peak GPU byte ledger without touching call sites (#255).
 * Holds no strong references to created buffers or textures.
 */
export function attachGpuLedger(device: GPUDevice): GpuLedger {
  const existing = deviceLedgers.get(device)
  if (existing) return existing

  const bufProtoHooked = typeof GPUBuffer !== 'undefined' && ensureDestroyProtoHook(GPUBuffer.prototype)
  const texProtoHooked = typeof GPUTexture !== 'undefined' && ensureDestroyProtoHook(GPUTexture.prototype)

  let bufferBytes = 0, textureBytes = 0, buffers = 0, textures = 0
  let peakBufferBytes = 0, peakTextureBytes = 0, peakBytes = 0

  const track = (obj: object, kind: 'buffer' | 'texture', bytes: number, useProto: boolean) => {
    if (!obj || typeof obj !== 'object') return
    const n = Math.max(0, Math.round(bytes))
    if (kind === 'buffer') {
      bufferBytes += n; buffers++
      if (bufferBytes > peakBufferBytes) peakBufferBytes = bufferBytes
    } else {
      textureBytes += n; textures++
      if (textureBytes > peakTextureBytes) peakTextureBytes = textureBytes
    }
    const total = bufferBytes + textureBytes
    if (total > peakBytes) peakBytes = total

    let alive = true
    const release = () => {
      if (!alive) return
      alive = false
      if (kind === 'buffer') {
        bufferBytes = Math.max(0, bufferBytes - n)
        buffers = Math.max(0, buffers - 1)
      } else {
        textureBytes = Math.max(0, textureBytes - n)
        textures = Math.max(0, textures - 1)
      }
    }

    if (useProto) {
      destroyReleases.set(obj, release)
    } else {
      const rec = obj as { destroy?: () => void }
      const origDestroy = rec.destroy
      if (typeof origDestroy === 'function') {
        try {
          rec.destroy = function () {
            try { gcRegistry?.unregister(this) } catch { /* ignore */ }
            release()
            return origDestroy.call(this)
          }
        } catch { /* non-writable destroy: GC registry still reclaims */ }
      }
    }
    try { gcRegistry?.register(obj, release, obj) } catch { /* ignore */ }
  }

  const origCreateBuffer = device.createBuffer
  if (typeof origCreateBuffer === 'function') {
    device.createBuffer = function (this: GPUDevice, desc: GPUBufferDescriptor) {
      const buf = origCreateBuffer.call(this, desc)
      const bytes = Math.max(0, Number(buf?.size ?? desc?.size) || 0)
      const isNative = bufProtoHooked && typeof GPUBuffer !== 'undefined' && buf instanceof GPUBuffer
      track(buf, 'buffer', bytes, isNative)
      return buf
    }
  }

  const origCreateTexture = device.createTexture
  if (typeof origCreateTexture === 'function') {
    device.createTexture = function (this: GPUDevice, desc: GPUTextureDescriptor) {
      const tex = origCreateTexture.call(this, desc)
      const bytes = estimateTextureBytes(desc)
      const isNative = texProtoHooked && typeof GPUTexture !== 'undefined' && tex instanceof GPUTexture
      track(tex, 'texture', bytes, isNative)
      return tex
    }
  }

  const ledger: GpuLedger = {
    snapshot: () => ({
      bufferBytes,
      textureBytes,
      totalBytes: bufferBytes + textureBytes,
      buffers,
      textures,
      peakBufferBytes,
      peakTextureBytes,
      peakBytes,
    }),
  }
  deviceLedgers.set(device, ledger)
  return ledger
}

const MAX_SYNC_OFFENDERS = 64
const READBACK_OR_TOOL_RE = /(?:^|[-_/\s])(readback|pick|count|tool|probe|fsids|far-ids)(?:$|[-_/\s])|(?:^|[-_/\s])(buffer-qa|shader-probe|oracle-|podium-|probe-|studio-|preview-)/i
const devicePipelineTrackers = new WeakMap<object, PipelineTracker>()

export function getPipelineTracker(device: GPUDevice): PipelineTracker | undefined {
  return devicePipelineTrackers.get(device)
}

/**
 * Wraps `GPUDevice` sync/async render and compute pipeline creation once to track sync compile offenders,
 * enforce readback/tool allow-lists, and serialize post-boot async compiles 1-at-a-time (#935).
 */
export function installPipelineChokepoint(device: GPUDevice): PipelineTracker {
  const existing = devicePipelineTrackers.get(device)
  if (existing) return existing

  let syncTotal = 0
  let syncAfterReady = 0
  let syncAllowed = 0
  const syncOffenders: SyncCompileOffender[] = []
  let asyncTotal = 0
  let lateAsyncAfterReady = 0
  const lateCompiles: LatePipelineCompile[] = []
  let readyAtMs = 0
  let inFlight = 0
  let peakInFlight = 0
  let peakInFlightPostBoot = 0
  let postBootQueueActive = false
  let ready = false
  let warmed = 0
  let total = 0

  let queueTail: Promise<void> = Promise.resolve()
  const bootActive = new Set<Promise<void>>()
  const syncListeners = new Set<(offender: SyncCompileOffender) => void>()
  const lateListeners = new Set<(compile: LatePipelineCompile) => void>()

  const isReadbackOrToolLabel = (label: string): boolean => READBACK_OR_TOOL_RE.test(label)

  const recordLate = (kind: 'render' | 'compute', label: string, sync: boolean, atMs: number) => {
    const ev: LatePipelineCompile = {
      label,
      kind,
      sync,
      atMs,
      elapsedSinceReadyMs: readyAtMs > 0 ? Math.max(0, Math.round(atMs - readyAtMs)) : 0,
    }
    if (lateCompiles.length >= MAX_SYNC_OFFENDERS) lateCompiles.shift()
    lateCompiles.push(ev)
    for (const fn of lateListeners) {
      try { fn(ev) } catch { /* listener failure must not break pipeline creation */ }
    }
  }

  const recordSync = (kind: 'render' | 'compute', desc: { label?: string } | undefined) => {
    const label = typeof desc?.label === 'string' && desc.label.length > 0 ? desc.label : '(unlabeled)'
    const allowed = isReadbackOrToolLabel(label)
    const afterReady = ready
    const atMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
    syncTotal++
    if (allowed) {
      syncAllowed++
    } else if (afterReady) {
      syncAfterReady++
      recordLate(kind, label, true, atMs)
    }
    const offender: SyncCompileOffender = {
      label,
      kind,
      afterReady,
      allowed,
      atMs,
    }
    if (!allowed) {
      if (syncOffenders.length >= MAX_SYNC_OFFENDERS) syncOffenders.shift()
      syncOffenders.push(offender)
      for (const fn of syncListeners) {
        try { fn(offender) } catch { /* listener failure must not break pipeline creation */ }
      }
    }
  }

  const wrapAsync = <D extends { label?: string } | undefined, P>(kind: 'render' | 'compute', orig: (this: GPUDevice, desc: D) => Promise<P>) => {
    return function (this: GPUDevice, desc: D): Promise<P> {
      asyncTotal++
      if (ready) {
        const label = typeof desc?.label === 'string' && desc.label.length > 0 ? desc.label : '(unlabeled)'
        if (!isReadbackOrToolLabel(label)) {
          lateAsyncAfterReady++
          const atMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
          recordLate(kind, label, false, atMs)
        }
      }
      if (!postBootQueueActive) {
        inFlight++
        if (inFlight > peakInFlight) peakInFlight = inFlight
        let raw: Promise<P>
        try {
          raw = Promise.resolve(orig.call(this, desc))
        } catch (err) {
          inFlight = Math.max(0, inFlight - 1)
          return Promise.reject(err)
        }
        const tracked = raw.finally(() => {
          inFlight = Math.max(0, inFlight - 1)
        })
        const done = tracked.then(() => { bootActive.delete(done) }, () => { bootActive.delete(done) })
        bootActive.add(done)
        return tracked
      }
      const self = this
      const run = async (): Promise<P> => {
        inFlight++
        if (inFlight > peakInFlight) peakInFlight = inFlight
        if (postBootQueueActive && inFlight > peakInFlightPostBoot) peakInFlightPostBoot = inFlight
        try {
          return await orig.call(self, desc)
        } finally {
          inFlight = Math.max(0, inFlight - 1)
        }
      }
      const result = queueTail.then(run, run)
      queueTail = result.then(() => undefined, () => undefined)
      return result
    }
  }

  const origCreateRenderPipeline = device.createRenderPipeline
  if (typeof origCreateRenderPipeline === 'function') {
    device.createRenderPipeline = function (this: GPUDevice, desc: GPURenderPipelineDescriptor) {
      recordSync('render', desc)
      return origCreateRenderPipeline.call(this, desc)
    }
  }

  const origCreateComputePipeline = device.createComputePipeline
  if (typeof origCreateComputePipeline === 'function') {
    device.createComputePipeline = function (this: GPUDevice, desc: GPUComputePipelineDescriptor) {
      recordSync('compute', desc)
      return origCreateComputePipeline.call(this, desc)
    }
  }

  const origCreateRenderPipelineAsync = device.createRenderPipelineAsync
  if (typeof origCreateRenderPipelineAsync === 'function') {
    device.createRenderPipelineAsync = wrapAsync('render', origCreateRenderPipelineAsync)
  }

  const origCreateComputePipelineAsync = device.createComputePipelineAsync
  if (typeof origCreateComputePipelineAsync === 'function') {
    device.createComputePipelineAsync = wrapAsync('compute', origCreateComputePipelineAsync)
  }

  const tracker: PipelineTracker = {
    get peakInFlightPostBoot() {
      return peakInFlightPostBoot
    },
    get latePipelineCompiles() {
      return syncAfterReady + lateAsyncAfterReady
    },
    snapshot: () => ({
      syncTotal,
      syncAfterReady,
      syncAllowed,
      syncOffenders: syncOffenders.slice(),
      asyncTotal,
      lateAsyncAfterReady,
      latePipelineCompiles: syncAfterReady + lateAsyncAfterReady,
      lateCompiles: lateCompiles.slice(),
      inFlight,
      peakInFlight,
      peakInFlightPostBoot,
      postBootQueueActive,
      ready,
      warmed,
      total,
    }),
    resetWindow: () => {
      syncTotal = 0
      syncAfterReady = 0
      syncAllowed = 0
      syncOffenders.length = 0
      asyncTotal = 0
      lateAsyncAfterReady = 0
      lateCompiles.length = 0
      peakInFlight = inFlight
      peakInFlightPostBoot = postBootQueueActive ? inFlight : 0
    },
    setPostBootQueue: (on: boolean) => {
      const next = Boolean(on)
      if (next && !postBootQueueActive && bootActive.size > 0) {
        const pending = [...bootActive]
        queueTail = queueTail.then(() => Promise.allSettled(pending).then(() => undefined))
      }
      postBootQueueActive = next
    },
    declareWarmSet: (n: number) => {
      total = Math.max(0, Math.floor(Number(n) || 0))
      if (warmed > total) warmed = total
    },
    markWarmStep: (delta = 1) => {
      const d = Math.max(0, Math.floor(Number(delta) || 0))
      warmed += d
      if (total > 0 && warmed > total) warmed = total
    },
    markReady: (r: boolean) => {
      const next = Boolean(r)
      if (next && !ready) readyAtMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
      else if (!next) readyAtMs = 0
      ready = next
    },
    isReadbackOrToolLabel,
    onSyncCompile: (fn: (offender: SyncCompileOffender) => void) => {
      syncListeners.add(fn)
      return () => { syncListeners.delete(fn) }
    },
    onLateCompile: (fn: (compile: LatePipelineCompile) => void) => {
      lateListeners.add(fn)
      return () => { lateListeners.delete(fn) }
    },
  }

  devicePipelineTrackers.set(device, tracker)
  return tracker
}

/** The limits the probe's work depends on. Asked for by name: a device opened with none has the specification's lowest. */
const LIMITS = ['maxTextureDimension2D', 'maxTextureDimension3D', 'maxBufferSize', 'maxStorageBufferBindingSize', 'maxUniformBufferBindingSize'] as const

/**
 * Records a WebGPU fault into `faults` while deduplicating identical messages with repeat counts and capping
 * unique entries so a per-frame validation error cannot grow unboundedly or flood the event ring (#392).
 */
export function pushGpuFault(
  faults: string[],
  seen: Map<string, { index: number; count: number }>,
  entry: string,
  maxUnique = 64,
): boolean {
  const prev = seen.get(entry)
  if (prev) {
    prev.count++
    if (prev.index >= 0 && prev.index < faults.length) {
      faults[prev.index] = `${entry} (x${prev.count})`
    }
    return false
  }
  if (seen.size >= maxUnique) {
    const over = seen.get('__overflow__')
    if (over) {
      over.count++
      faults[over.index] = `error: ${over.count} additional unique WebGPU faults omitted`
    } else {
      const idx = faults.push('error: 1 additional unique WebGPU faults omitted') - 1
      seen.set('__overflow__', { index: idx, count: 1 })
    }
    return false
  }
  const index = faults.push(entry) - 1
  seen.set(entry, { index, count: 1 })
  return true
}

/**
 * Safely maps and reads a `u64` GPU timestamp staging buffer, guarding against WebKit/Safari throwing
 * synchronously inside `getMappedRange()` when the device is lost or an IPC stream wait times out (#431).
 * Suppresses duplicate errors on device loss (`gpu.onLost` reports loss once) while surfacing genuine live-device
 * faults and always releasing `busy` state via `onDone` so frame timing recovers cleanly.
 */
export function readMappedTimestampBuffer(opts: {
  buffer: Pick<GPUBuffer, 'mapAsync' | 'getMappedRange' | 'unmap'>
  device: Pick<GPUDevice, 'lost'>
  isLost: () => boolean
  faults: string[]
  onWords: (words: BigUint64Array) => void
  onDone: () => void
  into?: BigUint64Array
  lostGraceMs?: number
}): Promise<void> {
  const { buffer, device, isLost, faults, onWords, onDone, into, lostGraceMs = 250 } = opts
  const readMode = typeof GPUMapMode !== 'undefined' ? GPUMapMode.READ : 1
  const handleError = (stage: 'mapAsync' | 'getMappedRange', err: unknown) => {
    if (isLost()) return
    void Promise.race([
      device.lost.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), lostGraceMs)),
    ]).then((wasLost) => {
      if (!wasLost && !isLost()) {
        if (stage === 'getMappedRange') { try { buffer.unmap() } catch { /* already unmapped */ } }
        onDone()
        faults.push(`clock ${stage}: ${err instanceof Error ? err.message : String(err)}`)
      }
    })
  }
  return buffer.mapAsync(readMode).then(() => {
    if (isLost()) {
      try { buffer.unmap() } catch { /* already unmapped */ }
      return
    }
    let words: BigUint64Array
    try {
      const mapped = buffer.getMappedRange()
      if (into && mapped.byteLength === into.byteLength) {
        into.set(new BigUint64Array(mapped))
        words = into
      } else {
        words = new BigUint64Array(mapped.slice(0))
      }
      buffer.unmap()
    } catch (err) {
      handleError('getMappedRange', err)
      return
    }
    onDone()
    onWords(words)
  }, (err) => {
    handleError('mapAsync', err)
  })
}

export class WebGpuUnavailable extends Error {}

export async function openGpu(): Promise<Gpu> {
  if (!navigator.gpu) throw new WebGpuUnavailable('this browser has no WebGPU')
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).catch((cause) => {
    throw new WebGpuUnavailable('WebGPU could not open an adapter', { cause })
  })
  if (!adapter) throw new WebGpuUnavailable('WebGPU gave no adapter')
  const requiredLimits: Record<string, number> = {}
  for (const name of LIMITS) requiredLimits[name] = adapter.limits[name]
  const canTime = adapter.features.has('timestamp-query')
  const canRg11b10 = adapter.features.has('rg11b10ufloat-renderable')
  const canF16 = adapter.features.has('shader-f16')
  const canAstc = adapter.features.has('texture-compression-astc')
  const canBc = adapter.features.has('texture-compression-bc')
  const requiredFeatures: GPUFeatureName[] = []
  if (canTime) requiredFeatures.push('timestamp-query')
  if (canRg11b10) requiredFeatures.push('rg11b10ufloat-renderable')
  if (canF16) requiredFeatures.push('shader-f16')
  if (canAstc) requiredFeatures.push('texture-compression-astc')
  if (canBc) requiredFeatures.push('texture-compression-bc')
  // The hardware overlay can write directly into the native canvas format.
  if (adapter.features.has('bgra8unorm-storage')) requiredFeatures.push('bgra8unorm-storage')
  const device = await adapter.requestDevice({ requiredLimits, requiredFeatures }).catch((cause) => {
    throw new WebGpuUnavailable('WebGPU could not open a device', { cause })
  })
  const ledger = attachGpuLedger(device)
  const pipelines = installPipelineChokepoint(device)
  const faults: string[] = []
  const faultCounts = new Map<string, { index: number; count: number }>()
  device.addEventListener('uncapturederror', (e) => {
    pushGpuFault(faults, faultCounts, `error: ${(e as GPUUncapturedErrorEvent).error.message}`)
  })
  let gone: { reason: string; message: string } | null = null
  const hearing = new Set<(info: { reason: string; message: string }) => void>()
  void device.lost.then((info) => {
    pushGpuFault(faults, faultCounts, `lost: ${info.reason} ${info.message}`)
    gone = { reason: String(info.reason ?? 'unknown'), message: String(info.message ?? '') }
    for (const each of hearing) try { each(gone) } catch (e) { console.error(e) }
    hearing.clear()
  })
  const onLost = (each: (info: { reason: string; message: string }) => void) => { if (gone) each(gone); else hearing.add(each) }
  const sceneFormat: GPUTextureFormat = canRg11b10 ? 'rg11b10ufloat' : 'rgba16float'
  return { adapter, device, format: navigator.gpu.getPreferredCanvasFormat(), sceneFormat, canF16, canAstc, canBc, canTime, faults, ledger, pipelines, onLost }
}

/** Validates a shader module's compilation info and throws formatted WGSL errors if any. */
export async function checkShader(module: GPUShaderModule, label: string): Promise<GPUShaderModule> {
  const info = await module.getCompilationInfo()
  const errors = info.messages.filter((m) => m.type === 'error')
  if (errors.length) throw new Error(`${label}: ${errors.map((m) => `${m.lineNum}:${m.linePos} ${m.message}`).join('; ')}`)
  return module
}

/** A shader module, or an error that says what the compiler said. */
export function shader(device: GPUDevice, label: string, code: string): Promise<GPUShaderModule> {
  return checkShader(device.createShaderModule({ label, code }), label)
}

/**
 * Starts `build(module)` immediately without waiting for the `getCompilationInfo()` IPC round-trip first,
 * while still running `checkShader` concurrently so any WGSL syntax/type error surfaces with line numbers.
 */
export async function withShader<T>(device: GPUDevice, label: string, code: string, build: (module: GPUShaderModule) => Promise<T>): Promise<T> {
  const module = device.createShaderModule({ label, code })
  const check = checkShader(module, label)
  const [result] = await Promise.all([
    build(module).catch(async (err) => { await check; throw err }),
    check,
  ])
  return result
}

/** Somewhere to draw: a colour texture and a depth texture, with an active viewport sub-rect (`size`) inside `allocSize`. */
export interface Target {
  color: GPUTextureView
  depth: GPUTextureView
  /** Active render viewport dimensions `[width, height]`. */
  size: readonly [number, number]
  /** Backing GPU texture dimensions `[width, height]` (grow-only when resized). Defaults to `size`. */
  readonly allocSize?: readonly [number, number]
  /** Ratio `[size[0] / allocSize[0], size[1] / allocSize[1]]` for UV sampling from a persistent target. Defaults to `[1, 1]`. */
  readonly uvScale?: readonly [number, number]
  /** Colour attachment texture format, when known. */
  readonly format?: GPUTextureFormat
}
export interface Offscreen extends Target {
  readonly texture: GPUTexture
  readonly allocSize: readonly [number, number]
  readonly uvScale: readonly [number, number]
  readonly format: GPUTextureFormat
  /**
   * Updates the active render viewport to `size`. Backing textures grow only when `size` exceeds `allocSize`,
   * avoiding GPU allocation churn during dynamic resolution scaling (`steer`). Returns true if backing textures
   * were reallocated.
   */
  resize(size: readonly [number, number]): boolean
  destroy(): void
}

/** What a Target's depth tells apart, cells: infinite reversed-Z (`NEAR / d`), 1 at NEAR, 0 at infinity/sky. */
export const NEAR = 1, FAR = 100000
/** What a Target's depth is kept as: unified reversed-Z float depth (`depthClearValue = 0`, `depthCompare = 'greater'`). */
export const DEPTH: GPUTextureFormat = 'depth32float'
/** Clear value for unified reversed-Z depth targets (0 = infinity / sky). */
export const DEPTH_CLEAR = 0
/** Exposed linear HDR luminance threshold above which the bloom pass extracts glow (glow.ts). */
export const GLOWS_OVER = 1.0
/**
 * Daytime bloom extraction (#810), after exposure; night is 1.10 for everything (`mix(day, 1.10, nightMask)`).
 * Lamps, emissives, glossy paint and the sky (the horizon's warm Mie glow at golden hour) bloom from `BLOOM_DAY_OVER`
 * with a wide soft knee, so a car's tail lamps and a low sun get a gentle halation. Matte surfaces in the
 * albedo-preserving pass are judged by their light, not their colour, against `BLOOM_DAY_MATTE_OVER` with the narrow
 * knee they always had, so a sunlit pastel wall or midday concrete does not glow; so is every pixel of the plain
 * `bright` pass, which cannot tell a wall from a lamp.
 */
export const BLOOM_DAY_OVER = GLOWS_OVER * 1.9
export const BLOOM_DAY_KNEE = 0.48
export const BLOOM_DAY_MATTE_OVER = GLOWS_OVER * 2.35
export const BLOOM_MATTE_KNEE = 0.35
export const BLOOM_NIGHT_OVER = 1.10

export const depthFor = (device: GPUDevice, size: readonly [number, number]) => device.createTexture({ size: [size[0], size[1]], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })

export function offscreen(gpu: Gpu, size: readonly [number, number], format: GPUTextureFormat = gpu.format): Offscreen {
  const allocate = (dim: readonly [number, number]) => {
    const w = Math.max(1, dim[0]), h = Math.max(1, dim[1])
    const tex = gpu.device.createTexture({ size: [w, h], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING })
    const dep = depthFor(gpu.device, [w, h])
    return { tex, dep, color: tex.createView(), depth: dep.createView(), alloc: [w, h] as readonly [number, number] }
  }
  let state = allocate(size)
  let active: readonly [number, number] = [Math.max(1, size[0]), Math.max(1, size[1])]
  let uv: readonly [number, number] = [active[0] / state.alloc[0], active[1] / state.alloc[1]]
  return {
    get texture() { return state.tex },
    get color() { return state.color },
    get depth() { return state.depth },
    get size() { return active },
    get allocSize() { return state.alloc },
    get uvScale() { return uv },
    format,
    resize(next) {
      const w = Math.max(1, next[0]), h = Math.max(1, next[1])
      let reallocated = false
      if (w > state.alloc[0] || h > state.alloc[1]) {
        const grown: readonly [number, number] = [Math.max(w, state.alloc[0]), Math.max(h, state.alloc[1])]
        state.tex.destroy()
        state.dep.destroy()
        state = allocate(grown)
        reallocated = true
      }
      active = [w, h]
      uv = [w / state.alloc[0], h / state.alloc[1]]
      return reallocated
    },
    destroy() { state.tex.destroy(); state.dep.destroy() },
  }
}

/** Draws one frame. `timing`, when given, goes on the pass that does the work. */
export type Draw = (encoder: GPUCommandEncoder, to: Target, timing?: GPURenderPassTimestampWrites) => void

/** Waits until everything submitted has been drawn: the queue says so, and a pixel of the last frame is read back. */
async function settle(gpu: Gpu, from: Offscreen, pixel: GPUBuffer) {
  const encoder = gpu.device.createCommandEncoder()
  encoder.copyTextureToBuffer({ texture: from.texture }, { buffer: pixel }, [1, 1])
  gpu.device.queue.submit([encoder.finish()])
  await gpu.device.queue.onSubmittedWorkDone()
  await pixel.mapAsync(GPUMapMode.READ)
  pixel.unmap()
}

/**
 * Milliseconds a frame, at the device's own pace: batches of frames drawn back to back into
 * `to`, each batch bigger until one takes `budget` ms. The time includes writing the commands.
 */
export async function pace(gpu: Gpu, to: Offscreen, draw: Draw, budget = 160): Promise<{ ms: number; frames: number }> {
  const pixel = gpu.device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const batch = async (frames: number) => {
    const t0 = performance.now()
    for (let i = 0; i < frames; i++) {
      const encoder = gpu.device.createCommandEncoder()
      draw(encoder, to)
      gpu.device.queue.submit([encoder.finish()])
    }
    await settle(gpu, to, pixel)
    return performance.now() - t0
  }
  await batch(2)
  let frames = 2, ms = 0
  for (;;) {
    const took = await batch(frames)
    ms = took / frames
    if (took >= budget || frames >= 512) break
    frames = Math.min(512, Math.ceil(frames * Math.min(8, Math.max(1.5, (budget * 1.2) / Math.max(took, 1)))))
  }
  pixel.destroy()
  return { ms, frames }
}

/** The GPU's own time for the pass that does the work, ms: the middle of five frames. Null where the device cannot say. */
export async function passTime(gpu: Gpu, to: Offscreen, draw: Draw): Promise<number | null> {
  if (!gpu.canTime) return null
  const { device } = gpu
  const querySet = device.createQuerySet({ type: 'timestamp', count: 2 })
  const resolved = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
  const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const times: number[] = []
  for (let i = 0; i < 5; i++) {
    const encoder = device.createCommandEncoder()
    draw(encoder, to, { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 })
    encoder.resolveQuerySet(querySet, 0, 2, resolved, 0)
    encoder.copyBufferToBuffer(resolved, 0, read, 0, 16)
    device.queue.submit([encoder.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const [start, end] = new BigUint64Array(read.getMappedRange().slice(0))
    read.unmap()
    if (end > start) times.push(Number(end - start) / 1e6)
  }
  querySet.destroy(); resolved.destroy(); read.destroy()
  if (!times.length) return null
  times.sort((a, b) => a - b)
  return times[times.length >> 1]
}

// ── A camera ────────────────────────────────────────────────────────────────

export type V3 = readonly [number, number, number]
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const unit = (a: V3): V3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l] }

export interface Camera {
  eye: V3
  forward: V3
  right: V3
  up: V3
  /** Tangent of half the upright field of view. */
  tanHalf: number
}
export function camera(eye: V3, target: V3, fovY = 60): Camera {
  const forward = unit(sub(target, eye))
  const refUp: V3 = Math.abs(forward[1]) > 0.999 ? [0, 0, -1] : [0, 1, 0]
  const right = unit(cross(forward, refUp))
  const up = cross(right, forward)
  return { eye, forward, right, up, tanHalf: Math.tan((fovY * Math.PI) / 360) }
}
/** World to clip space, 16 numbers column by column, infinite reversed-Z depth 1 (near) to 0 (infinity). */
export function viewProjection(c: Camera, aspect: number, near: number, _far: number): Float32Array {
  const f = 1 / c.tanHalf, back: V3 = [-c.forward[0], -c.forward[1], -c.forward[2]]
  const view = [c.right[0], c.up[0], back[0], 0, c.right[1], c.up[1], back[1], 0, c.right[2], c.up[2], back[2], 0, -dot(c.right, c.eye), -dot(c.up, c.eye), -dot(back, c.eye), 1]
  const proj = [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, 0, -1, 0, 0, near, 0]
  const out = new Float32Array(16)
  for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) {
    let sum = 0
    for (let k = 0; k < 4; k++) sum += proj[k * 4 + row] * view[col * 4 + k]
    out[col * 4 + row] = sum
  }
  return out
}

/** A whole number from 0 to 1 for two whole numbers and a seed: the same everywhere. */
export function chance(x: number, z: number, seed: number): number {
  let h = (Math.imul(x, 73856093) ^ Math.imul(z, 83492791) ^ Math.imul(seed, 2654435761)) >>> 0
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296
}

/** The shading every piece of work shares, so a lit pixel costs the same in each: a shade for each cell, one sun, the air. */
export const SHADE = /* wgsl */ `
const SUN = vec3f(0.5088, 0.7632, 0.3976);
fn hash3(p: vec3f) -> f32 {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
fn sky(rd: vec3f) -> vec3f {
  let up = clamp(rd.y * 1.6 + 0.1, 0.0, 1.0);
  let glow = pow(max(dot(rd, SUN), 0.0), 64.0);
  return mix(vec3f(0.78, 0.86, 0.96), vec3f(0.24, 0.45, 0.85), up) + vec3f(1.0, 0.9, 0.7) * glow;
}
// A cell's colour lit by the sun: cell is which cell, n the face, light how much sun reaches it, dist how far away it is in metres.
fn lit(paint: vec3f, cell: vec3f, n: vec3f, rd: vec3f, light: f32, dist: f32) -> vec3f {
  let own = hash3(cell);
  let blot = hash3(floor(cell / 4.0) + 7.0);
  let albedo = paint * (0.82 + 0.26 * own + 0.12 * blot);
  let hv = normalize(SUN - rd);
  let shine = pow(max(dot(n, hv), 0.0), 32.0) * 0.25 * light;
  let direct = max(dot(n, SUN), 0.0) * light;
  let above = 0.5 + 0.5 * n.y;
  var col = albedo * (direct * 1.25 + mix(vec3f(0.16, 0.15, 0.14), vec3f(0.3, 0.36, 0.46), above)) + shine;
  col = mix(col, sky(rd), 1.0 - exp(-dist * 0.0012));
  return col;
}
fn tone(col: vec3f) -> vec3f {
  let c = col / (col + 0.6) * 1.35;
  return pow(clamp(c, vec3f(0.0), vec3f(1.0)), vec3f(0.4545));
}
`
