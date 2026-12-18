// What was busy while a frame stalled (#1736). Subsystems note spans of work that can hold the page's thread or the
// GPU's queue (a pipeline or shader compile, a large upload, a worker's message, wasm memory growth); the recorder's
// `frame_stall` asks which spans overlapped its gap, so a report names the culprit instead of only the gap.
// A fixed ring of typed arrays: noting a span allocates nothing.

export type BusyKind = 'compile' | 'async-compile' | 'shader' | 'upload' | 'worker' | 'wasm-grow' | 'longtask' | 'edit'

const KINDS: readonly BusyKind[] = ['compile', 'async-compile', 'shader', 'upload', 'worker', 'wasm-grow', 'longtask', 'edit']
const RING = 128

/** The browser can stamp a refresh while the preceding callback is still running. Keep actual
 * lap intervals per loop so each gap gets just its share, even across two delayed callbacks.
 * Separate from busy spans so a burst of worker replies cannot evict the frame's own laps. */
export class FrameTimeline {
  private readonly names = new Array<string>(RING)
  private readonly starts = new Float64Array(RING)
  private readonly ends = new Float64Array(RING)
  private head = 0
  private count = 0
  private mark = 0

  begin(now: number): void { this.mark = now }

  end(name: string, now: number): void {
    if (now <= this.mark) return
    this.names[this.head] = name
    this.starts[this.head] = this.mark
    this.ends[this.head] = now
    this.mark = now
    this.head = (this.head + 1) % RING
    if (this.count < RING) this.count++
  }

  /** Read on a stall only. Gaps between callbacks deliberately have no lap. */
  read(from: number, to: number): Record<string, number> {
    const laps: Record<string, number> = {}
    let i = this.head
    for (let n = 0; n < this.count; n++) {
      i = i === 0 ? RING - 1 : i - 1
      if (this.ends[i] <= from) break
      const ms = Math.min(to, this.ends[i]) - Math.max(from, this.starts[i])
      const name = this.names[i]
      if (ms > 0) laps[name] = (laps[name] ?? 0) + ms
    }
    return laps
  }
}

/** A `steer` lap over this carries its parts in the stall's laps, ms. */
export const STEER_DETAIL_MS = 15

export interface FrameSample {
  readonly rawCpuMs?: number
  readonly laps?: Readonly<Record<string, number>>
  readonly timeline?: FrameTimeline
  /** The parts of a long `steer` lap (#1658), kept apart so that they split no lap. */
  readonly steerParts?: FrameTimeline
}

const kinds = new Uint8Array(RING)
const starts = new Float64Array(RING)
const ends = new Float64Array(RING)
const names: string[] = new Array<string>(RING).fill('')
// Of a span that handles a worker's answer: what the worker says it ran, and how long the ask was out. NaN elsewhere.
const workerTimes = new Float64Array(RING)
const waitTimes = new Float64Array(RING)
let head = 0
let count = 0

export interface StallCulprit {
  readonly kind: BusyKind
  readonly name: string
  /** How long the span ran, ms. */
  readonly ms: number
  /** How much of it fell inside the gap, ms. */
  readonly overlapMs: number
  /** For a `worker` span, which is the page's thread handling an answer: how long the worker itself ran for it, ms. */
  readonly workerMs?: number
  /** For the answer to a step: from the step being asked to its answer being read, ms. Far over `workerMs`, it sat unread. */
  readonly waitedMs?: number
}

/** What a report calls a culprit. A `worker` span is the page's thread handling a worker's answer, and never the worker
 *  running (which blocks no frame): one that says what the worker ran is named so, not to be read as the worker's time. */
export function culpritName(c: { readonly kind: string; readonly name: string; readonly workerMs?: number }): string {
  return c.kind === 'worker' && c.workerMs !== undefined ? `main-thread ${c.name} answer` : `${c.kind} ${c.name}`
}

// Optional lossless observer for a measured impact sequence. The ordinary
// recorder deliberately keeps only a short ring and rounds reported spans.
let editObserver: ((name: string, start: number, end: number) => void) | undefined
export function observeEdits(fn: typeof editObserver): () => void {
  editObserver = fn
  return () => { if (editObserver === fn) editObserver = undefined }
}

/** Largest individual span or total main-thread edit work within one frame.
 * Count overlapping parent/child spans once. The first and last partial
 * frames include callbacks outside the recorded ticks. */
export function worstEditTime(spans: readonly { start: number; ms: number }[], ticks: readonly number[]): number {
  let worst = 0, frame = 0, total = 0, covered = -Infinity
  for (const { start, ms } of [...spans].sort((a, b) => a.start - b.start)) {
    worst = Math.max(worst, ms)
    const end = start + ms
    let from = Math.max(covered, start)
    while (from < end) {
      const boundary = ticks[frame] ?? Infinity
      if (from >= boundary) { frame++; total = 0; continue }
      const to = Math.min(boundary, end)
      total += to - from
      worst = Math.max(worst, total)
      from = to
    }
    covered = Math.max(covered, end)
  }
  return worst
}

// An impact can start a lazy GPU effect. Its promise may span many frames.
// Count and time the actual continuation, never the wait between frames.
let pendingEffects = 0
export const effectsPending = () => pendingEffects
export function afterEffect(name: string, ready: Promise<void>, run: () => void): void {
  pendingEffects++
  void ready.then(() => {
    const start = performance.now()
    try { run() } finally { noteBusy('edit', name, start, performance.now()) }
  }).finally(() => { pendingEffects-- })
}

/** Notes that `name` of `kind` was busy from `startMs` to `endMs` (`performance.now()` times). `workerMs` and `waitedMs`
 *  are `StallCulprit`'s, for a span that handles a worker's answer. */
export function noteBusy(kind: BusyKind, name: string, startMs: number, endMs: number, workerMs = NaN, waitedMs = NaN): void {
  if (!(endMs >= startMs) || !Number.isFinite(startMs)) return
  if (kind === 'edit') editObserver?.(name, startMs, endMs)
  kinds[head] = KINDS.indexOf(kind)
  starts[head] = startMs
  ends[head] = endMs
  names[head] = name
  workerTimes[head] = workerMs
  waitTimes[head] = waitedMs
  head = head + 1 === RING ? 0 : head + 1
  if (count < RING) count++
}

/**
 * Notes that the page's wasm memory grew from `prevBytes` to `bytes`, seen at `atMs`. Its cost is not measured, so it
 * is an observation (a zero-length span): a stall names it only when nothing measured overlapped the gap.
 */
export function noteWasmGrowth(prevBytes: number, bytes: number, atMs: number): void {
  if (!(prevBytes > 0 && bytes > prevBytes)) return
  const kib = (bytes - prevBytes) / 1024
  noteBusy('wasm-grow', `page wasm +${kib >= 1024 ? `${Math.round(kib / 1024)} MB` : `${Math.round(kib)} KiB`}`, atMs, atMs)
}

/**
 * The spans that overlapped `[fromMs, toMs]`, longest overlap first, at most `max`. Spans under `minMs` of overlap
 * are left out: a 0.2 ms upload does not explain a 300 ms gap. Observations (zero-length spans) inside the window
 * come after every measured span.
 */
export function blameWindow(fromMs: number, toMs: number, max = 4, minMs = 1): StallCulprit[] {
  const out: StallCulprit[] = []
  let i = head
  for (let n = 0; n < count; n++) {
    i = i === 0 ? RING - 1 : i - 1
    const s = starts[i], e = ends[i]
    if (s === e) {
      if (s >= fromMs && s <= toMs) out.push({ kind: KINDS[kinds[i]], name: names[i], ms: 0, overlapMs: 0 })
      continue
    }
    const overlap = Math.min(e, toMs) - Math.max(s, fromMs)
    if (overlap < minMs) continue
    const worker = workerTimes[i], waited = waitTimes[i]
    out.push({
      kind: KINDS[kinds[i]], name: names[i], ms: Math.round((e - s) * 10) / 10, overlapMs: Math.round(overlap * 10) / 10,
      ...(Number.isFinite(worker) ? { workerMs: Math.round(worker * 10) / 10 } : {}),
      ...(Number.isFinite(waited) ? { waitedMs: Math.round(waited * 10) / 10 } : {}),
    })
  }
  out.sort((a, b) => b.overlapMs - a.overlapMs)
  if (out.length > max) out.length = max
  return out
}

// Pipelines a pass set for the first time (#1658), apart from the spans so that worker replies cannot evict them.
const USES = 32
const useNames: string[] = new Array<string>(USES).fill('')
const useAt = new Float64Array(USES).fill(-Infinity)
let useHead = 0

/** Notes that the pipeline `name` was set for the first time at `atMs`: a GPU may build it only then. */
export function noteFirstUse(name: string, atMs: number): void {
  useNames[useHead] = name
  useAt[useHead] = atMs
  useHead = useHead + 1 === USES ? 0 : useHead + 1
}

/** The pipelines first set in `[fromMs, toMs]`, oldest first. */
export function firstUsesIn(fromMs: number, toMs: number): string[] {
  const out: string[] = []
  for (let n = 0, i = useHead; n < USES; n++, i = i + 1 === USES ? 0 : i + 1) {
    if (useAt[i] >= fromMs && useAt[i] <= toMs) out.push(useNames[i])
  }
  return out
}

/** Forgets every span (tests, and a new session). */
export function clearBusy(): void {
  head = 0
  count = 0
  useAt.fill(-Infinity)
}

let observer: PerformanceObserver | null = null
let observers = 0
/**
 * Where the browser reports long tasks (Chromium's `long-animation-frame`, else `longtask`), notes them as `longtask`
 * spans named by the script that ran longest. Safari has neither: there the compile and upload spans must say it.
 * Counted across recorders: call the returned function to stop; the observer disconnects when the last one stops.
 */
export function observeLongTasks(): () => void {
  let released = false
  const release = () => {
    if (released) return
    released = true
    observers = Math.max(0, observers - 1)
    if (observers === 0 && observer) {
      try { observer.disconnect() } catch { /* already gone */ }
      observer = null
    }
  }
  observers++
  if (observer || typeof PerformanceObserver === 'undefined') return release
  const types = (PerformanceObserver as unknown as { supportedEntryTypes?: readonly string[] }).supportedEntryTypes ?? []
  const type = types.includes('long-animation-frame') ? 'long-animation-frame' : types.includes('longtask') ? 'longtask' : null
  if (!type) return release
  try {
    const next = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const scripts = (entry as unknown as { scripts?: readonly { duration: number; sourceURL?: string; sourceFunctionName?: string; invoker?: string }[] }).scripts
        let name = entry.name || type
        if (scripts && scripts.length) {
          let top = scripts[0]
          for (const s of scripts) if (s.duration > top.duration) top = s
          const file = (top.sourceURL ?? '').split('/').pop() ?? ''
          name = [top.invoker, top.sourceFunctionName, file].filter(Boolean).join(' ').slice(0, 80) || name
        }
        noteBusy('longtask', name, entry.startTime, entry.startTime + entry.duration)
      }
    })
    next.observe({ type, buffered: false })
    observer = next
  } catch { observer = null }
  return release
}

/** How many recorders hold the long-task observer, and whether it is connected (tests). */
export function longTaskObserverState(): { holders: number; connected: boolean } {
  return { holders: observers, connected: observer !== null }
}
