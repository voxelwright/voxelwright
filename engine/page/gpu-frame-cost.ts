// The frame's whole GPU cost (#941): every pass of a frame stamped by the GPU's own clock, where the GPU runs passes
// one after another. The frame clock (main/frame-loop.ts `clock`) times some passes and is the governor's march
// reading; what it does not time (the far model, the overlays, the upscaler's resolve, a dozen small passes) was a
// third to a half of the frame on an AMD APU, so a governor steering on it believed 11 ms of a frame that took more.
//
// One mechanism, at the place passes are begun: while a frame's window is open (`begin` to `resolve`) every command
// encoder the device makes has its `beginRenderPass` and `beginComputePass` shadowed by the two functions below, which
// lend the pass a pair of queries from this frame's set for the length of the call. No pass's own file knows.
// A pass that brings its own `timestampWrites` is left alone (the frame clock's, the pace probe's): a frame the frame
// clock times is not opened here, so the two never share a frame.
//
// Where it is on. A tile-based GPU (Apple's, a phone's) bins every pass and draws them tile by tile, so pass stamps
// overlap (126 ms of spans in a 33 ms frame on an M1 Pro) and say nothing of the frame; Metal also caps the sample
// buffers a pass may have. So it is on only for the adapters known to draw in order (`passesInOrder`: AMD, NVIDIA,
// Intel, by `GPUAdapterInfo.vendor`, and never on an Apple platform), and it checks itself: in order, the passes' times add up to no more than the
// stretch from the first one's start to the last one's end. Readings that add up to more turn it off for the session.
//
// What it costs. On the thread: two property writes an encoder, and a pass's begin wrapped (three number writes and
// one property set and unset on the caller's descriptor, no object made); a `resolveQuerySet` and a
// `copyBufferToBuffer` on the frame's encoder; one `mapAsync` whose answer is read in its own turn (384 words at
// most), never waited for. On the GPU: two stamps a pass and Dawn's resolve of them. engine/test/res-governor.mjs
// times the wrapper on stand-in encoders; guide/engine-page.md has the measured figures.

import { readMappedTimestampBuffer } from '../probe/gpu.ts'

/** Allow a full city frame including debris, smoke and the separate UI submit. */
export const FRAME_COST_PASSES = 192
const PASSES = FRAME_COST_PASSES
/** Readback buffers in flight at once: a reading comes back two or three frames late, so four time every frame. */
const RING = 4
/** Frames of readings kept for the percentiles, and of the trace (`trace`). */
const KEPT = 256, TRACE = 2048

/**
 * Whether this adapter's GPU runs a frame's passes one after another (an immediate-mode renderer), so that pass times
 * add up to the frame's. Only vendors known to: every other one, and an adapter that does not say, is taken as
 * tile-based, where the governor steers on frame intervals instead.
 */
export function passesInOrder(info: { vendor?: string } | null | undefined, platform: string = typeof navigator === 'undefined' ? '' : navigator.userAgent): boolean {
  // (Not on an Apple platform whatever the GPU: query sets beside the frame clock's lost the device on Metal, guide/engine-page.md.)
  if (/Mac|iPhone|iPad/.test(platform)) return false
  const vendor = String(info?.vendor ?? '').toLowerCase()
  return vendor === 'amd' || vendor === 'nvidia' || vendor === 'intel'
}

/**
 * Canonical per-pass GPU timing buckets (#1596).
 * The first 14 keys match the issue's primary breakdown (`marchVis`..`overlays`);
 * the remaining keys capture the other engine passes so `sum(buckets) === totalGpuMs` with no hidden work.
 */
export const GPU_PASS_KEYS = [
  'marchVis',
  'marchShade',
  'gtao',
  'froxelFog',
  'volClouds',
  'water',
  'heroMesh',
  'glow',
  'taa',
  'groundTrails',
  'windField',
  'brickSurface',
  'optics',
  'overlays',
  'gi',
  'restir',
  'dynShadows',
  'clusterLights',
  'skyLut',
  'sun',
  'other',
] as const

export type GpuPassKey = (typeof GPU_PASS_KEYS)[number]
export type GpuPassMode = 'full' | 'clock' | 'none'

const B_MARCH_VIS = 0
const B_MARCH_SHADE = 1
const B_GTAO = 2
const B_FROXEL_FOG = 3
const B_VOL_CLOUDS = 4
const B_WATER = 5
const B_HERO_MESH = 6
const B_GLOW = 7
const B_TAA = 8
const B_GROUND_TRAILS = 9
const B_WIND_FIELD = 10
const B_BRICK_SURFACE = 11
const B_OPTICS = 12
const B_OVERLAYS = 13
const B_GI = 14
const B_RESTIR = 15
const B_DYN_SHADOWS = 16
const B_CLUSTER_LIGHTS = 17
const B_SKY_LUT = 18
const B_SUN = 19
const B_OTHER = 20
const BUCKET_COUNT = GPU_PASS_KEYS.length

/** Only full mode accounts for every bucket. In clock and none modes null means unmeasured. */
export interface GpuPassBreakdown extends Record<GpuPassKey, number | null> {
  /** Whether WebGPU `timestamp-query` is supported on this device. */
  supported: boolean
  /** Active profiling mode: `'full'` (all passes stamped), `'clock'` (round-robin clock subset), or `'none'`. */
  mode: GpuPassMode
  /** Total GPU time across all instrumented passes, ms (finite, >= 0, >= marchMs). */
  totalGpuMs: number
  /** Primary raymarch span (`marchVis`..`marchShade`), ms (finite, >= 0). */
  marchMs: number
  /** GPU wall span from first stamped pass begin to last stamped pass end, ms (0 when unavailable). */
  spanMs: number
  /** Count of passes stamped in the latest completed GPU frame (0 when unavailable). */
  stampedPasses: number
  /** Clock-only combined beam, visibility and shading span, including nested passes. Never add to buckets. */
  marchSpan: number | null
  /** Submission to fence callback, including browser scheduling. Independent of GPU timestamp support. */
  queueWaitMs: number | null
  gpuInFlight: number
}

export function createGpuPassBreakdown(supported = false, mode: GpuPassMode = 'none'): GpuPassBreakdown {
  const initial = mode === 'full' ? 0 : null
  return {
    supported,
    mode,
    totalGpuMs: 0,
    marchMs: 0,
    spanMs: 0,
    stampedPasses: 0,
    marchSpan: null,
    queueWaitMs: null,
    gpuInFlight: 0,
    marchVis: initial,
    marchShade: initial,
    gtao: initial,
    froxelFog: initial,
    volClouds: initial,
    water: initial,
    heroMesh: initial,
    glow: initial,
    taa: initial,
    groundTrails: initial,
    windField: initial,
    brickSurface: initial,
    optics: initial,
    overlays: initial,
    gi: initial,
    restir: initial,
    dynShadows: initial,
    clusterLights: initial,
    skyLut: initial,
    sun: initial,
    other: initial,
  }
}

/**
 * Zero-allocation prefix classifier mapping a WebGPU pass descriptor `label` to its `GPU_PASS_KEYS` bucket index.
 * Dispatches on first character code to stay under ~25 ns per pass (< 0.002 ms for a 60-pass frame).
 */
export function classifyGpuPassLabel(label: string | undefined): number {
  if (!label) return B_OTHER
  const len = label.length
  if (len === 0) return B_OTHER
  switch (label.charCodeAt(0)) {
    case 97: // 'a'
      if (label.startsWith('atmosphere-')) return B_OPTICS
      if (label.startsWith('ambient-air') || label.startsWith('avbd-')) return B_OVERLAYS
      return B_OTHER
    case 98: // 'b'
      if (label.startsWith('brick-surface-')) return B_BRICK_SURFACE
      if (label.startsWith('billows-')) return B_OVERLAYS
      return B_OTHER
    case 99: // 'c'
      if (label.startsWith('combat-ads-') || label.startsWith('combat-optics-')) return B_OPTICS
      if (label === 'catenary-wire-sim' || label === 'cloth-banners-sim') return B_WIND_FIELD
      if (label.startsWith('catenary-wire-shadows')) return B_DYN_SHADOWS
      if (
        label.startsWith('car-refl')
        || label.startsWith('char-')
        || label.startsWith('combat-tools')
        || label.startsWith('cleave')
        || label.startsWith('clear-world-panes')
        || label.startsWith('crumbs-')
        || label.startsWith('catenary-')
        || label.startsWith('cloth-banners-')
      ) return B_OVERLAYS
      return B_OTHER
    case 100: // 'd'
      if (label === 'dynamic-sbv-sun-overlay') return B_DYN_SHADOWS
      if (label.startsWith('dynamic-sbv-') || label.startsWith('debris-shards-')) return B_OVERLAYS
      if (label.startsWith('driving-anamorphic-') || label.startsWith('driving-optics-')) return B_OPTICS
      if (label.startsWith('dynamic-shadows-') || label.startsWith('dyn-shadow')) return B_DYN_SHADOWS
      return B_OTHER
    case 101: // 'e'
      if (label.startsWith('env-probe-')) return B_MARCH_SHADE
      if (label.startsWith('egg-sky')) return B_OVERLAYS
      return B_OTHER
    case 102: // 'f'
      if (label.startsWith('froxel-')) return B_FROXEL_FOG
      if (label.startsWith('fsr-')) return B_TAA
      if (label === 'far' || label.startsWith('far ') || label === 'fog') return B_OVERLAYS
      return B_OTHER
    case 103: // 'g'
      if (label.startsWith('gtao-')) return B_GTAO
      if (label.startsWith('glow')) return B_GLOW
      if (label.startsWith('ground-trails-')) return B_GROUND_TRAILS
      if (label.startsWith('gi-')) return B_GI
      if (label === 'gpu-indirect-cull') return B_HERO_MESH
      if (label.startsWith('grass-') || label.startsWith('gpu-')) return B_OVERLAYS
      return B_OTHER
    case 104: // 'h'
      if (label.startsWith('hero-') || label.startsWith('husk-')) return B_HERO_MESH
      if (label.startsWith('hiz-') || label.startsWith('hw-ui')) return B_OVERLAYS
      return B_OTHER
    case 108: // 'l'
      if (label.startsWith('lights-cluster-')) return B_CLUSTER_LIGHTS
      if (label === 'letterlight') return B_OVERLAYS
      return B_OTHER
    case 109: // 'm'
      if (label.startsWith('march-vis') || label === 'march-beam') return B_MARCH_VIS
      if (label.startsWith('march-sun')) return B_SUN
      if (label.startsWith('march-')) return B_MARCH_SHADE
      if (label === 'map-pass') return B_OVERLAYS
      return B_OTHER
    case 111: // 'o'
      if (label.startsWith('overlay-')) return B_OVERLAYS
      return B_OTHER
    case 112: // 'p'
      if (label.startsWith('paged-predict-')) return B_BRICK_SURFACE
      if (label.startsWith('phase6-')) return B_GI
      if (label === 'post-froxel-fog') return B_FROXEL_FOG
      if (label === 'post-shallow-water') return B_WATER
      if (label.startsWith('podium-refl')) return B_HERO_MESH
      if (
        label.startsWith('post-')
        || label.startsWith('pieces')
        || label === 'puffs'
        || label.startsWith('people-aux')
        || label === 'portal'
        || label.startsWith('planet')
      ) return B_OVERLAYS
      return B_OTHER
    case 114: // 'r'
      if (label.startsWith('restir-')) return B_RESTIR
      if (label.startsWith('road-runoff') || label.startsWith('racing-') || label.startsWith('rewind')) return B_OVERLAYS
      return B_OTHER
    case 115: // 's'
      if (label.startsWith('span-fog') || label.startsWith('street-trees-')) return B_OVERLAYS
      if (label.startsWith('shallow-water-')) return B_WATER
      if (label.startsWith('sky-')) return B_SKY_LUT
      if (label.startsWith('sun-')) return B_SUN
      if (
        label.startsWith('screens-')
        || label.startsWith('skyline-')
        || label.startsWith('source-aux')
        || label.startsWith('space')
        || label.startsWith('smoke-grid')
        || label.startsWith('sdf-sculpt')
      ) return B_OVERLAYS
      return B_OTHER
    case 116: // 't'
      if (label === 'taa' || label.startsWith('taa-') || label.startsWith('tsr-')) return B_TAA
      return B_OTHER
    case 117: // 'u'
      if (label === 'under') return B_OVERLAYS
      return B_OTHER
    case 118: // 'v'
      if (label.startsWith('vol-clouds-')) return B_VOL_CLOUDS
      return B_OTHER
    case 119: // 'w'
      if (label.startsWith('warmup-')) return B_OVERLAYS
      if (label.startsWith('water-')) return B_WATER
      if (label.startsWith('wind-field-')) return B_WIND_FIELD
      if (label.startsWith('world-decals')) return B_MARCH_SHADE
      if (label === 'wheels' || label === 'wand') return B_OVERLAYS
      return B_OTHER
    default:
      return B_OTHER
  }
}

export interface FrameCostState {
  /** Whether passes are being stamped now (false: tile-based, no `timestamp-query`, or turned off by its own check). */
  readonly on: boolean
  /** Why it is off, when it is. */
  readonly off: string
  /** Frames read so far. */
  readonly frames: number
  /** The last frame read, ms: first pass's start to last pass's end, and the passes added up. */
  readonly spanMs: number
  readonly sumMs: number
  /** Of the frames kept (the last 256 read), by their passes added up: the usual one, the slow one in twenty, and the share over `budgetMs`. */
  readonly p50: number
  readonly p95: number
  readonly overShare: number
  readonly budgetMs: number
  /** Passes stamped in the last frame read; passes of all frames so far that got no stamp (own stamps, over the cap, begun after the window). */
  readonly passes: number
  readonly missed: number
  /** Pass counts refer to instrumented windows only. A busy reader skips an entire frame. */
  readonly misses: { overflow: number; owned: number; immutable: number; outside: number }
  /** Windows superseded without a draw resolve, e.g. uploads behind the loader. Overflow is a subset of misses. */
  readonly unresolved: { windows: number; peakPasses: number; overflow: number }
  readonly capacity: number
  readonly peakPasses: number
  readonly overflowFrames: number
  readonly busyFrames: number
  readonly skippedFrames: number
  /** Query pairs read back empty, stale, backwards or outside the valid duration range. */
  readonly invalidStamps: number
  /** Readings whose passes added up to more than their span (they overlapped: not a GPU that draws in order). */
  readonly overlapped: number
}

export interface FrameCost {
  readonly on: boolean
  /** Whether at least one stamped frame has completed readback. */
  readonly hasReading: boolean
  /** Latest frame's summed GPU pass time, ms. */
  readonly sumMs: number
  /** EMA-smoothed total GPU pass time, ms (exact sum of smoothed pass buckets). */
  readonly smoothSumMs: number
  /** Latest frame's GPU span (first pass begin to last pass end), ms. */
  readonly spanMs: number
  /** Count of passes stamped in the latest completed frame. */
  readonly passes: number
  /**
   * Every frame, before any of its passes: counts the frame and, unless `skip` (the frame clock times this one) or
   * no buffer is free, opens its window. Returns whether the frame is stamped.
   */
  begin(skip: boolean): boolean
  /** Resolve after the last pass, with the scale and governor decision used to draw this frame. */
  resolve(encoder: GPUCommandEncoder, scale: number, origin?: number): void
  /** After the frame's submit: asks for the stamps (the answer comes in its own turn). */
  submitted(): void
  /** The frame just drawn, for the trace: the interval that ended at its start, the thread's own work and its wait to present, ms. */
  note(gapMs: number, workMs: number, presentMs: number): void
  state(budgetMs: number): FrameCostState
  /** Copies the latest EMA-smoothed per-pass GPU breakdown (ms) into `out` (or a new object), zero-alloc when `out` is supplied. */
  passBreakdown(out?: GpuPassBreakdown): GpuPassBreakdown
  /** The last frames (up to 2048), oldest first, each `[gapMs, workMs, presentMs, sumMs]` to a tenth of a ms (sum -1: not stamped). */
  trace(): number[][]
  /** Releases query sets/buffers and restores `device.createCommandEncoder`. */
  destroy(): void
}

interface Entry {
  readonly set: GPUQuerySet
  readonly resolved: GPUBuffer
  readonly read: GPUBuffer
  readonly buckets: Uint8Array
  busy: boolean
  n: number
  frame: number
  scale: number
  origin: number
  opts: Parameters<typeof readMappedTimestampBuffer>[0] | null
}

/**
 * `onCost(scale, sumMs, spanMs, origin)`: a frame's reading with the render scale it was drawn at.
 * The decision serial is zero for unknown, incomplete or overlapping samples. `onOff(why)`: it turned
 * itself off (the governor then has no whole cost and steers as on a tile-based GPU).
 */
export function createFrameCost(opts: {
  device: GPUDevice
  isLost: () => boolean
  faults: string[]
  onCost: (scale: number, sumMs: number, spanMs: number, origin: number) => void
  onOff: (why: string) => void
}): FrameCost {
  const { device, isLost, faults, onCost, onOff } = opts
  let on = true, offWhy = ''
  const words = new BigUint64Array(PASSES * 2), u32 = new Uint32Array(words.buffer)
  const ring: Entry[] = []
  let open: Entry | null = null, sent: Entry | null = null
  const misses = { overflow: 0, owned: 0, immutable: 0, outside: 0 }
  const unresolved = { windows: 0, peakPasses: 0, overflow: 0 }
  let offered = 0, peakPasses = 0, overflow = 0, overflowFrames = 0, busyFrames = 0, skippedFrames = 0, invalidStamps = 0
  let frame = 0, read = 0, overlapped = 0, lastSpan = 0, lastSum = 0, smoothSumMs = 0, lastPasses = 0
  /** The latest end stamp read, ns (as a double: good to the microsecond for a century): an older start is a stale slot. */
  let latestEnd = 0, staleRun = 0
  const sums = new Float32Array(KEPT)
  const tGap = new Float32Array(TRACE), tWork = new Float32Array(TRACE), tPresent = new Float32Array(TRACE), tSum = new Float32Array(TRACE).fill(-1)
  const passNs = new Float64Array(BUCKET_COUNT)
  const passSmoothMs = new Float64Array(BUCKET_COUNT)

  const turnOff = (why: string) => {
    if (!on) return
    on = false; offWhy = why; open = null
    onOff(why)
  }

  const take = (e: Entry) => {
    // Each stamp is two 32-bit halves: differences of halves are exact, where a 64-bit count as one double is not.
    let sum = 0, first = 0, last = 0, refLo = 0, refHi = 0, got = 0, newest = latestEnd
    passNs.fill(0)
    for (let i = 0; i < e.n; i++) {
      const bLo = u32[i * 4], bHi = u32[i * 4 + 1], eLo = u32[i * 4 + 2], eHi = u32[i * 4 + 3]
      if ((bLo | bHi) === 0 || (eLo | eHi) === 0) continue
      const took = (eHi - bHi) * 4294967296 + (eLo - bLo)
      // (A pass whose commands were never submitted keeps the stamps of the frame that last used its slots.)
      if (!(took >= 0 && took < 1e9) || bHi * 4294967296 + bLo < latestEnd) continue
      if (got === 0) { refLo = bLo; refHi = bHi }
      const b = (bHi - refHi) * 4294967296 + (bLo - refLo), end = b + took
      if (got === 0 || b < first) first = b
      if (got === 0 || end > last) last = end
      newest = Math.max(newest, eHi * 4294967296 + eLo)
      sum += took
      passNs[e.buckets[i]] += took
      got++
    }
    invalidStamps += e.n - got
    latestEnd = newest
    // Every stamp older than the latest end read, eight frames running: it is the mark that is wrong (one wild stamp
    // read far ahead, or the GPU's clock begun again), not the frames. It is let go and the next frame sets it.
    if (got === 0) { if (e.n > 0 && ++staleRun >= 8) { latestEnd = 0; staleRun = 0 } return }
    staleRun = 0
    const spanMs = (last - first) / 1e6, sumMs = sum / 1e6
    lastSpan = spanMs; lastSum = sumMs; lastPasses = got
    const firstReading = read === 0
    sums[read % KEPT] = sumMs
    read++
    if (frame - e.frame < TRACE) tSum[e.frame % TRACE] = sumMs
    // In order, passes cannot add up to more than the stretch they lie in (half a ms and 5% for the stamps' rounding).
    const overlap = sumMs > spanMs * 1.05 + 0.5
    if (overlap && ++overlapped >= 8 && overlapped * 4 > read) { turnOff('pass times overlap: this GPU does not draw passes in order'); return }
    // Linear 0.2 EMA across every bucket (ms = 0 when a pass skipped this frame) so `sum(passSmoothMs) === smoothSumMs`
    // holds identically even for amortized/intermittent passes (sun tiles, sky LUT, GI cascades, env probe).
    if (firstReading) {
      smoothSumMs = sumMs
      for (let k = 0; k < BUCKET_COUNT; k++) passSmoothMs[k] = passNs[k] / 1e6
    } else {
      smoothSumMs += (sumMs - smoothSumMs) * 0.2
      for (let k = 0; k < BUCKET_COUNT; k++) {
        const ms = passNs[k] / 1e6
        passSmoothMs[k] += (ms - passSmoothMs[k]) * 0.2
      }
    }
    if (on) onCost(e.scale, sumMs, spanMs, got === e.n && !overlap ? e.origin : 0)
  }

  let destroyed = false
  const isLostOrDestroyed = () => destroyed || isLost()
  for (let i = 0; i < RING; i++) {
    const e: Entry = {
      set: device.createQuerySet({ label: 'frame-cost', type: 'timestamp', count: PASSES * 2 }),
      resolved: device.createBuffer({ label: 'frame-cost-resolved', size: PASSES * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
      read: device.createBuffer({ label: 'frame-cost-read', size: PASSES * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
      buckets: new Uint8Array(PASSES),
      busy: false, n: 0, frame: 0, scale: 1, origin: 0, opts: null,
    }
    e.opts = { buffer: e.read, device, isLost: isLostOrDestroyed, faults, into: words, onDone: () => { e.busy = false }, onWords: () => take(e) }
    ring.push(e)
  }

  // The stamps lent to a pass: one object, rewritten for each (the browser reads the descriptor during the call).
  const stamp: GPURenderPassTimestampWrites = { querySet: ring[0].set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 }
  const bare: GPUComputePassDescriptor = {}
  const beginRender = GPUCommandEncoder.prototype.beginRenderPass, beginCompute = GPUCommandEncoder.prototype.beginComputePass
  const lend = (e: Entry, d: { label?: string; timestampWrites?: unknown }): boolean => {
    offered++
    if (d.timestampWrites) { misses.owned++; return false }
    if (!Object.isExtensible(d)) { misses.immutable++; return false }
    if (e.n >= PASSES) { misses.overflow++; overflow++; return false }
    const slot = e.n
    stamp.querySet = e.set
    stamp.beginningOfPassWriteIndex = slot * 2
    stamp.endOfPassWriteIndex = slot * 2 + 1
    e.buckets[slot] = classifyGpuPassLabel(d.label)
    e.n = slot + 1
    d.timestampWrites = stamp
    return true
  }
  function stampedRenderPass(this: GPUCommandEncoder, d: GPURenderPassDescriptor): GPURenderPassEncoder {
    const e = open
    if (!e) { if (on) misses.outside++; return beginRender.call(this, d) }
    if (!lend(e, d)) return beginRender.call(this, d)
    try { return beginRender.call(this, d) } finally { d.timestampWrites = undefined }
  }
  function stampedComputePass(this: GPUCommandEncoder, given?: GPUComputePassDescriptor): GPUComputePassEncoder {
    const e = open
    if (!e) { if (on) misses.outside++; return beginCompute.call(this, given) }
    const d = given ?? bare
    if (!lend(e, d)) return beginCompute.call(this, given)
    try { return beginCompute.call(this, d) } finally { d.timestampWrites = undefined }
  }
  // Every encoder this device makes while a window is open begins its passes through the two above.
  const hadOwnMake = Object.prototype.hasOwnProperty.call(device, 'createCommandEncoder')
  const make = device.createCommandEncoder
  const wrappedCreateEncoder = function (this: GPUDevice, d?: GPUCommandEncoderDescriptor): GPUCommandEncoder {
    const encoder = make.call(this, d)
    if (open) { encoder.beginRenderPass = stampedRenderPass; encoder.beginComputePass = stampedComputePass }
    return encoder
  }
  device.createCommandEncoder = wrappedCreateEncoder

  const r3 = (v: number): number => (Number.isFinite(v) && v > 0 ? Math.round(v * 1000) / 1000 : 0)

  return {
    get on() { return on },
    get hasReading() { return read > 0 },
    get sumMs() { return lastSum },
    get smoothSumMs() { return smoothSumMs },
    get spanMs() { return lastSpan },
    get passes() { return lastPasses },
    begin(skip: boolean): boolean {
      frame++
      tSum[frame % TRACE] = -1
      if (open) {
        unresolved.windows++
        unresolved.peakPasses = Math.max(unresolved.peakPasses, offered)
        unresolved.overflow += overflow
      }
      open = null
      if (!on || destroyed) return false
      if (skip) { skippedFrames++; return false }
      offered = 0; overflow = 0
      for (let i = 0; i < RING; i++) {
        const e = ring[i]
        if (e.busy) continue
        e.n = 0; e.frame = frame
        open = e
        return true
      }
      busyFrames++
      return false
    },
    resolve(encoder: GPUCommandEncoder, scale: number, origin = 0): void {
      const e = open
      open = null
      sent = null
      if (!e) return
      peakPasses = Math.max(peakPasses, offered)
      // Never steer on a prefix that omits the end of a busy frame.
      if (overflow) { overflowFrames++; return }
      if (e.n === 0) return
      e.scale = scale
      e.origin = offered === e.n ? origin : 0
      encoder.resolveQuerySet(e.set, 0, e.n * 2, e.resolved, 0)
      encoder.copyBufferToBuffer(e.resolved, 0, e.read, 0, e.n * 16)
      sent = e
    },
    submitted(): void {
      const e = sent
      sent = null
      if (!e || !e.opts || destroyed) return
      e.busy = true
      void readMappedTimestampBuffer(e.opts)
    },
    note(gapMs: number, workMs: number, presentMs: number): void {
      const at = frame % TRACE
      tGap[at] = gapMs; tWork[at] = workMs; tPresent[at] = presentMs
    },
    state(budgetMs: number): FrameCostState {
      const n = Math.min(read, KEPT)
      const kept = Array.from(sums.subarray(0, n)).sort((a, b) => a - b)
      const r = (v: number) => Math.round(v * 100) / 100
      let over = 0
      for (const v of kept) if (v > budgetMs) over++
      return {
        on, off: offWhy, frames: read, spanMs: r(lastSpan), sumMs: r(lastSum),
        p50: n ? r(kept[n >> 1]) : 0, p95: n ? r(kept[Math.min(n - 1, Math.floor(n * 0.95))]) : 0,
        overShare: n ? r(over / n) : 0, budgetMs: r(budgetMs), passes: lastPasses, overlapped,
        missed: misses.overflow + misses.owned + misses.immutable + misses.outside, misses: { ...misses },
        capacity: PASSES, peakPasses, overflowFrames, unresolved: { ...unresolved }, busyFrames, skippedFrames, invalidStamps,
      }
    },
    passBreakdown(out: GpuPassBreakdown = createGpuPassBreakdown(true, on ? 'full' : 'none')): GpuPassBreakdown {
      const marchVis = r3(passSmoothMs[B_MARCH_VIS])
      const marchShade = r3(passSmoothMs[B_MARCH_SHADE])
      const gtao = r3(passSmoothMs[B_GTAO])
      const froxelFog = r3(passSmoothMs[B_FROXEL_FOG])
      const volClouds = r3(passSmoothMs[B_VOL_CLOUDS])
      const water = r3(passSmoothMs[B_WATER])
      const heroMesh = r3(passSmoothMs[B_HERO_MESH])
      const glow = r3(passSmoothMs[B_GLOW])
      const taa = r3(passSmoothMs[B_TAA])
      const groundTrails = r3(passSmoothMs[B_GROUND_TRAILS])
      const windField = r3(passSmoothMs[B_WIND_FIELD])
      const brickSurface = r3(passSmoothMs[B_BRICK_SURFACE])
      const optics = r3(passSmoothMs[B_OPTICS])
      const overlays = r3(passSmoothMs[B_OVERLAYS])
      const gi = r3(passSmoothMs[B_GI])
      const restir = r3(passSmoothMs[B_RESTIR])
      const dynShadows = r3(passSmoothMs[B_DYN_SHADOWS])
      const clusterLights = r3(passSmoothMs[B_CLUSTER_LIGHTS])
      const skyLut = r3(passSmoothMs[B_SKY_LUT])
      const sun = r3(passSmoothMs[B_SUN])
      const other = r3(passSmoothMs[B_OTHER])
      let total = 0
      for (let k = 0; k < BUCKET_COUNT; k++) {
        const v = passSmoothMs[k]
        if (Number.isFinite(v) && v > 0) total += v
      }
      const marchCore = passSmoothMs[B_MARCH_VIS] + passSmoothMs[B_MARCH_SHADE] + passSmoothMs[B_GTAO] + passSmoothMs[B_GI] + passSmoothMs[B_RESTIR]
      out.supported = true
      out.mode = on ? 'full' : 'none'
      out.marchSpan = null
      out.marchVis = marchVis
      out.marchShade = marchShade
      out.gtao = gtao
      out.froxelFog = froxelFog
      out.volClouds = volClouds
      out.water = water
      out.heroMesh = heroMesh
      out.glow = glow
      out.taa = taa
      out.groundTrails = groundTrails
      out.windField = windField
      out.brickSurface = brickSurface
      out.optics = optics
      out.overlays = overlays
      out.gi = gi
      out.restir = restir
      out.dynShadows = dynShadows
      out.clusterLights = clusterLights
      out.skyLut = skyLut
      out.sun = sun
      out.other = other
      out.marchMs = r3(marchCore)
      out.totalGpuMs = r3(Math.max(total, marchCore))
      out.spanMs = r3(lastSpan)
      out.stampedPasses = lastPasses
      return out
    },
    trace(): number[][] {
      const rows: number[][] = []
      const t = (v: number) => Math.round(v * 10) / 10
      for (let f = Math.max(1, frame - TRACE + 1); f <= frame; f++) {
        const at = f % TRACE
        rows.push([t(tGap[at]), t(tWork[at]), t(tPresent[at]), t(tSum[at])])
      }
      return rows
    },
    destroy(): void {
      if (destroyed) return
      destroyed = true
      on = false
      open = null
      sent = null
      if (device.createCommandEncoder === wrappedCreateEncoder) {
        if (hadOwnMake) device.createCommandEncoder = make
        else delete (device as { createCommandEncoder?: unknown }).createCommandEncoder
      }
      for (let i = 0; i < ring.length; i++) {
        const e = ring[i]
        try { e.set.destroy() } catch { /* ignore */ }
        try { e.resolved.destroy() } catch { /* ignore */ }
        try { e.read.destroy() } catch { /* ignore */ }
      }
    },
  }
}
