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
// `copyBufferToBuffer` on the frame's encoder; one `mapAsync` whose answer is read in its own turn (192 words at
// most), never waited for. On the GPU: two stamps a pass and Dawn's resolve of them. engine/test/res-governor.mjs
// times the wrapper on stand-in encoders; guide/engine-page.md has the measured figures.

import { readMappedTimestampBuffer } from '../probe/gpu.ts'

/** Passes a frame may have stamped (the chase has about 41; the rest are counted in `missed`). */
const PASSES = 96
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
  /** Readings whose passes added up to more than their span (they overlapped: not a GPU that draws in order). */
  readonly overlapped: number
}

export interface FrameCost {
  readonly on: boolean
  /**
   * Every frame, before any of its passes: counts the frame and, unless `skip` (the frame clock times this one) or
   * no buffer is free, opens its window. Returns whether the frame is stamped.
   */
  begin(skip: boolean): boolean
  /** On the frame's last encoder, after its last pass, with the render scale it drew at: resolves the stamps and copies them for reading; closes the window. */
  resolve(encoder: GPUCommandEncoder, scale: number): void
  /** After the frame's submit: asks for the stamps (the answer comes in its own turn). */
  submitted(): void
  /** The frame just drawn, for the trace: the interval that ended at its start, the thread's own work and its wait to present, ms. */
  note(gapMs: number, workMs: number, presentMs: number): void
  state(budgetMs: number): FrameCostState
  /** The last frames (up to 2048), oldest first, each `[gapMs, workMs, presentMs, sumMs]` to a tenth of a ms (sum -1: not stamped). */
  trace(): number[][]
}

interface Entry {
  readonly set: GPUQuerySet
  readonly resolved: GPUBuffer
  readonly read: GPUBuffer
  busy: boolean
  n: number
  frame: number
  scale: number
  opts: Parameters<typeof readMappedTimestampBuffer>[0] | null
}

/**
 * `onCost(scale, sumMs, spanMs)`: a frame's reading (its passes added up, and its first pass's start to its last one's end), with the render scale it was drawn at. `onOff(why)`: it turned
 * itself off (the governor then has no whole cost and steers as on a tile-based GPU).
 */
export function createFrameCost(opts: {
  device: GPUDevice
  isLost: () => boolean
  faults: string[]
  onCost: (scale: number, sumMs: number, spanMs: number) => void
  onOff: (why: string) => void
}): FrameCost {
  const { device, isLost, faults, onCost, onOff } = opts
  let on = true, offWhy = ''
  const words = new BigUint64Array(PASSES * 2), u32 = new Uint32Array(words.buffer)
  const ring: Entry[] = []
  let open: Entry | null = null, sent: Entry | null = null
  let frame = 0, read = 0, missed = 0, overlapped = 0, lastSpan = 0, lastSum = 0, lastPasses = 0
  /** The latest end stamp read, ns (as a double: good to the microsecond for a century): an older start is a stale slot. */
  let latestEnd = 0, staleRun = 0
  const sums = new Float32Array(KEPT)
  const tGap = new Float32Array(TRACE), tWork = new Float32Array(TRACE), tPresent = new Float32Array(TRACE), tSum = new Float32Array(TRACE).fill(-1)

  const turnOff = (why: string) => {
    if (!on) return
    on = false; offWhy = why; open = null
    onOff(why)
  }

  const take = (e: Entry) => {
    // Each stamp is two 32-bit halves: differences of halves are exact, where a 64-bit count as one double is not.
    let sum = 0, first = 0, last = 0, refLo = 0, refHi = 0, got = 0, newest = latestEnd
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
      got++
    }
    latestEnd = newest
    // Every stamp older than the latest end read, eight frames running: it is the mark that is wrong (one wild stamp
    // read far ahead, or the GPU's clock begun again), not the frames. It is let go and the next frame sets it.
    if (got === 0) { if (e.n > 0 && ++staleRun >= 8) { latestEnd = 0; staleRun = 0 } return }
    staleRun = 0
    const spanMs = (last - first) / 1e6, sumMs = sum / 1e6
    lastSpan = spanMs; lastSum = sumMs; lastPasses = got
    sums[read % KEPT] = sumMs
    read++
    if (frame - e.frame < TRACE) tSum[e.frame % TRACE] = sumMs
    // In order, passes cannot add up to more than the stretch they lie in (half a ms and 5% for the stamps' rounding).
    if (sumMs > spanMs * 1.05 + 0.5 && ++overlapped >= 8 && overlapped * 4 > read) { turnOff('pass times overlap: this GPU does not draw passes in order'); return }
    if (on) onCost(e.scale, sumMs, spanMs)
  }

  for (let i = 0; i < RING; i++) {
    const e: Entry = {
      set: device.createQuerySet({ label: 'frame-cost', type: 'timestamp', count: PASSES * 2 }),
      resolved: device.createBuffer({ label: 'frame-cost-resolved', size: PASSES * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
      read: device.createBuffer({ label: 'frame-cost-read', size: PASSES * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
      busy: false, n: 0, frame: 0, scale: 1, opts: null,
    }
    e.opts = { buffer: e.read, device, isLost, faults, into: words, onDone: () => { e.busy = false }, onWords: () => take(e) }
    ring.push(e)
  }

  // The stamps lent to a pass: one object, rewritten for each (the browser reads the descriptor during the call).
  const stamp: GPURenderPassTimestampWrites = { querySet: ring[0].set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 }
  const bare: GPUComputePassDescriptor = {}
  const beginRender = GPUCommandEncoder.prototype.beginRenderPass, beginCompute = GPUCommandEncoder.prototype.beginComputePass
  const lend = (e: Entry, d: { timestampWrites?: unknown }): boolean => {
    if (d.timestampWrites || e.n >= PASSES || !Object.isExtensible(d)) { missed++; return false }
    stamp.querySet = e.set
    stamp.beginningOfPassWriteIndex = e.n * 2
    stamp.endOfPassWriteIndex = e.n * 2 + 1
    e.n++
    d.timestampWrites = stamp
    return true
  }
  function stampedRenderPass(this: GPUCommandEncoder, d: GPURenderPassDescriptor): GPURenderPassEncoder {
    const e = open
    if (!e) { if (on) missed++; return beginRender.call(this, d) }
    if (!lend(e, d)) return beginRender.call(this, d)
    try { return beginRender.call(this, d) } finally { d.timestampWrites = undefined }
  }
  function stampedComputePass(this: GPUCommandEncoder, given?: GPUComputePassDescriptor): GPUComputePassEncoder {
    const e = open
    if (!e) { if (on) missed++; return beginCompute.call(this, given) }
    const d = given ?? bare
    if (!lend(e, d)) return beginCompute.call(this, given)
    try { return beginCompute.call(this, d) } finally { d.timestampWrites = undefined }
  }
  // Every encoder this device makes while a window is open begins its passes through the two above.
  const make = device.createCommandEncoder
  device.createCommandEncoder = function (this: GPUDevice, d?: GPUCommandEncoderDescriptor): GPUCommandEncoder {
    const encoder = make.call(this, d)
    if (open) { encoder.beginRenderPass = stampedRenderPass; encoder.beginComputePass = stampedComputePass }
    return encoder
  }

  return {
    get on() { return on },
    begin(skip: boolean): boolean {
      frame++
      tSum[frame % TRACE] = -1
      open = null
      if (!on || skip) return false
      for (let i = 0; i < RING; i++) {
        const e = ring[i]
        if (e.busy) continue
        e.n = 0; e.frame = frame
        open = e
        return true
      }
      return false
    },
    resolve(encoder: GPUCommandEncoder, scale: number): void {
      const e = open
      open = null
      sent = null
      if (!e || e.n === 0) return
      e.scale = scale
      encoder.resolveQuerySet(e.set, 0, e.n * 2, e.resolved, 0)
      encoder.copyBufferToBuffer(e.resolved, 0, e.read, 0, e.n * 16)
      sent = e
    },
    submitted(): void {
      const e = sent
      sent = null
      if (!e || !e.opts) return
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
        overShare: n ? r(over / n) : 0, budgetMs: r(budgetMs), passes: lastPasses, missed, overlapped,
      }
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
  }
}
