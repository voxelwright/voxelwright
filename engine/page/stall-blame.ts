// What was busy while a frame stalled (#1736). Subsystems note spans of work that can hold the page's thread or the
// GPU's queue (a pipeline or shader compile, a large upload, a worker's message, wasm memory growth); the recorder's
// `frame_stall` asks which spans overlapped its gap, so a report names the culprit instead of only the gap.
// A fixed ring of typed arrays: noting a span allocates nothing.

export type BusyKind = 'compile' | 'shader' | 'upload' | 'worker' | 'wasm-grow' | 'longtask'

const KINDS: readonly BusyKind[] = ['compile', 'shader', 'upload', 'worker', 'wasm-grow', 'longtask']
const RING = 128

const kinds = new Uint8Array(RING)
const starts = new Float64Array(RING)
const ends = new Float64Array(RING)
const names: string[] = new Array<string>(RING).fill('')
let head = 0
let count = 0

export interface StallCulprit {
  readonly kind: BusyKind
  readonly name: string
  /** How long the span ran, ms. */
  readonly ms: number
  /** How much of it fell inside the gap, ms. */
  readonly overlapMs: number
}

/** Notes that `name` of `kind` was busy from `startMs` to `endMs` (`performance.now()` times). */
export function noteBusy(kind: BusyKind, name: string, startMs: number, endMs: number): void {
  if (!(endMs >= startMs) || !Number.isFinite(startMs)) return
  kinds[head] = KINDS.indexOf(kind)
  starts[head] = startMs
  ends[head] = endMs
  names[head] = name
  head = head + 1 === RING ? 0 : head + 1
  if (count < RING) count++
}

/**
 * The spans that overlapped `[fromMs, toMs]`, longest overlap first, at most `max`. Spans under `minMs` of overlap
 * are left out: a 0.2 ms upload does not explain a 300 ms gap.
 */
export function blameWindow(fromMs: number, toMs: number, max = 4, minMs = 1): StallCulprit[] {
  const out: StallCulprit[] = []
  let i = head
  for (let n = 0; n < count; n++) {
    i = i === 0 ? RING - 1 : i - 1
    const s = starts[i], e = ends[i]
    const overlap = Math.min(e, toMs) - Math.max(s, fromMs)
    if (overlap < minMs) continue
    out.push({ kind: KINDS[kinds[i]], name: names[i], ms: Math.round((e - s) * 10) / 10, overlapMs: Math.round(overlap * 10) / 10 })
  }
  out.sort((a, b) => b.overlapMs - a.overlapMs)
  if (out.length > max) out.length = max
  return out
}

/** Forgets every span (tests, and a new session). */
export function clearBusy(): void {
  head = 0
  count = 0
}

let observing = false
/**
 * Where the browser reports long tasks (Chromium's `long-animation-frame`, else `longtask`), notes them as `longtask`
 * spans named by the script that ran longest. Safari has neither: there the compile and upload spans must say it.
 */
export function observeLongTasks(): void {
  if (observing || typeof PerformanceObserver === 'undefined') return
  const types = (PerformanceObserver as unknown as { supportedEntryTypes?: readonly string[] }).supportedEntryTypes ?? []
  const type = types.includes('long-animation-frame') ? 'long-animation-frame' : types.includes('longtask') ? 'longtask' : null
  if (!type) return
  observing = true
  try {
    new PerformanceObserver((list) => {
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
    }).observe({ type, buffered: false })
  } catch { observing = false }
}
