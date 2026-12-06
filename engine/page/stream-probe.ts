// The stream probe (#704): what streaming did between one drawn frame and the next, and what kept a late frame
// waiting. The frame-pace probe (pace-probe.ts) times the frame's own work and calls everything else `gapMs`; sectors
// are taken in `Worker.onmessage` (world.ts `take`) and far tiles are uploaded in promise continuations (far.ts), so
// all of streaming's main-thread work falls in that gap, with the wait for vsync, garbage collection and a GPU that is
// behind. This probe splits the gap.
//
//   ?stream=1      turns it on (main.ts `streamProbe.start`). Off, every hook is one boolean test and nothing is
//                  allocated. On, each drawn frame asks the queue when its work was done (one promise a frame), so
//                  a race measured with `?pace=1` alone runs exactly as it did before this probe.
//   Studio         the extension `stream` offers `status`, `dump` and `reset` (MCP `game_ext_stream_*`);
//                  scripts/stream-bench.mjs reads the dump and judges it with `analyseStream` below.
//
// A row is one drawn frame, and holds what happened from the last drawn frame's start to this one's (the interval the
// pace probe's `presentDtMs` measures, so the two rings line up row for row when both are reset together):
//   rafDtMs       this frame's rAF timestamp less the last drawn frame's (pace-probe's presentDtMs)
//   rafTicks      rAF callbacks the page got in the interval, this one included (the pacer lets most go by)
//   rafHoleMs     the longest step between two rAF timestamps in the interval: a refresh the browser never offered
//   rafLateMs     the longest a callback ran after its own timestamp: the main thread was busy when the frame was due
//   gpuDoneMs     from this frame's last submit to `queue.onSubmittedWorkDone`: how far behind the GPU process and
//                 the GPU were (it resolves on this thread, so a busy thread lengthens it too)
//   takeMs ...    sectors taken in (world.ts): handler ms, answers, words written to the pool, evictions, flushes
//   makeMs        what the makers spent making those answers, on their own threads (worker.ts `ms`): the stream's CPU
//   farMs ...     far tiles uploaded (far.ts): ms, tiles, bytes
//   update        `World.update`'s own parts, ms (it runs inside the frame, in the pace probe's `tileUnpackMs`): `move`
//                 (the boxes' origins, what they let go, the watchdogs), `plan` (`replan`), `send` (asks handed to the
//                 makers, with `reach` and `tidy` inside it: a column's edits gathered, and merged), `flush`
//   held          the longest the page's thread was held at once by each of its own handlers of other threads'
//                 answers (`HELD_BY`, `streamHeld`), ms: the mover's answer (and inside it, its edits and its births),
//                 the smoother's, the shadow's, and the page core taking a tile (bay.ts). Named whatever their length,
//                 where the browser names only scripts of 5 ms in frames of 50 ms or more (#704)
//   asks          columns asked of the makers
//   moved         which boxes' origins moved (bit per level): each re-ages that level's sun maps (sun.ts `age`)
//   sunTiles      sun map tiles drawn in this frame
//   aheadM        moving, how far ahead of the eye the two finest boxes are whole across the road (world.ts `wholeAhead`)
//   wanted,flying sectors not yet here and being made, at the frame's start: the stream's queue
//   heapMB        the JS heap in use at the frame's start (Chrome `performance.memory`; a drop is a collection)
//   eye           where the eye was, metres
// Beside the ring it keeps the browser's own long tasks and long animation frames (`PerformanceObserver`), which name
// the script that held the thread.
//
// Strictly erasable TypeScript (Node strips the types): engine/test/stream-probe.mjs imports it as it is.
import type { StudioExtension } from './studio/types.ts'
import { registerWhenStudio } from './pace-probe.ts'

export const STREAM_SCHEMA = 'voxelwright.stream-ring/1'
/** Frames the ring holds unless asked for more (`?pace-frames=`, shared with the pace ring so both hold the same run). */
export const STREAM_FRAMES = 3600
export const STREAM_FRAMES_MAX = 36_000
/** `World.update`'s parts (`streamUpdate`): `reach` and `tidy` are inside `send`. */
export const UPDATE_PARTS = ['move', 'plan', 'send', 'flush', 'reach', 'tidy'] as const
const NU = UPDATE_PARTS.length
/**
 * The page's own handlers of other threads' answers, timed by themselves (`streamHeld`, #704): `mover` is the mover's
 * whole answer (main.ts `mover.onmessage`), `mover edits` and `mover born` the edits it carried (put in the world and
 * the page's core) and the bodies born in it (drawn), `mover living` its living things (living.ts `heard`: a car
 * spawned and its look worn, crash damage clipped from a look); `smoother` a look's smooth faces, `shadow` the shadow mover's
 * answer, `bay take` the page's core taking a tile in (bay.ts `take`).
 */
export const HELD_BY = ['mover', 'mover edits', 'mover born', 'mover living', 'smoother', 'shadow', 'bay take'] as const
const NH = HELD_BY.length
export const HELD = Object.fromEntries(HELD_BY.map((n, i) => [n, i])) as { readonly [K in (typeof HELD_BY)[number]]: number }
/** Long tasks and long animation frames kept (the newest). */
const LONG_KEPT = 512
const CELLS_PER_M = 10

export interface StreamRing {
  readonly size: number
  count: number
  readonly startMs: Float64Array
  readonly rafDtMs: Float32Array
  readonly rafTicks: Uint16Array
  readonly rafHoleMs: Float32Array
  readonly rafLateMs: Float32Array
  readonly gpuDoneMs: Float32Array
  readonly takeMs: Float32Array
  readonly takes: Uint16Array
  readonly takeWords: Uint32Array
  readonly evicts: Uint16Array
  readonly takeFlushes: Uint16Array
  readonly makeMs: Float32Array
  /** `size * UPDATE_PARTS.length`, row-major. */
  readonly update: Float32Array
  /** `size * HELD_BY.length`, row-major: each handler's longest single hold in the interval. */
  readonly held: Float32Array
  readonly farMs: Float32Array
  readonly farTiles: Uint16Array
  readonly farBytes: Uint32Array
  readonly asks: Uint16Array
  readonly moved: Uint8Array
  readonly sunTiles: Uint8Array
  /** `size * 2`: the finest box and the next, metres; NaN standing. */
  readonly aheadM: Float32Array
  readonly wanted: Uint16Array
  readonly flying: Uint16Array
  readonly heapMB: Float32Array
  readonly eye: Float32Array
  /** Which frame each row holds, so a late `onSubmittedWorkDone` lands only on its own row. */
  readonly serial: Uint32Array
}

export function createStreamRing(size = STREAM_FRAMES): StreamRing {
  return {
    size, count: 0,
    startMs: new Float64Array(size), rafDtMs: new Float32Array(size), rafTicks: new Uint16Array(size), rafHoleMs: new Float32Array(size), rafLateMs: new Float32Array(size),
    gpuDoneMs: new Float32Array(size).fill(NaN),
    takeMs: new Float32Array(size), takes: new Uint16Array(size), takeWords: new Uint32Array(size), evicts: new Uint16Array(size), takeFlushes: new Uint16Array(size), makeMs: new Float32Array(size), update: new Float32Array(size * NU), held: new Float32Array(size * NH),
    farMs: new Float32Array(size), farTiles: new Uint16Array(size), farBytes: new Uint32Array(size),
    asks: new Uint16Array(size), moved: new Uint8Array(size), sunTiles: new Uint8Array(size), aheadM: new Float32Array(size * 2).fill(NaN), wanted: new Uint16Array(size), flying: new Uint16Array(size),
    heapMB: new Float32Array(size).fill(NaN), eye: new Float32Array(size * 3), serial: new Uint32Array(size),
  }
}

/** A long task or long animation frame as the browser reported it (ms on the page's `performance.now()` clock). */
export interface LongEntry {
  kind: 'longtask' | 'loaf'
  startMs: number
  ms: number
  /** A long animation frame's blocking time, and how long before its rendering began (tasks, not the frame). */
  blockingMs?: number
  beforeRenderMs?: number
  /** Its scripts, longest first: who called (`Worker.onmessage`, `FrameRequestCallback`, ...), where, and for how long. */
  scripts?: { invoker: string; source: string; ms: number }[]
}

let on = false
let ring: StreamRing | null = null
let row = -1
let serial = 0
let startedAt = ''
/** The last rAF timestamp seen [0] and the last drawn frame's [1]: typed, so a store boxes nothing (pace-probe.ts). */
const clocks = new Float64Array([NaN, NaN])
/** What the interval has gathered so far: written to the row its drawn frame opens. Typed for the same reason. */
const acc = new Float64Array(13 + NU + NH)
const A_TICKS = 0, A_HOLE = 1, A_LATE = 2, A_TAKE_MS = 3, A_TAKES = 4, A_WORDS = 5, A_EVICTS = 6, A_FLUSHES = 7, A_FAR_MS = 8, A_FAR_TILES = 9, A_FAR_BYTES = 10, A_ASKS = 11, A_MAKE_MS = 12, A_UPDATE = 13, A_HELD = 13 + NU
let movedBits = 0
/** How far ahead the two finest boxes were whole at the interval's update (`streamAhead`); NaN: standing. */
const aheadNow = new Float32Array([NaN, NaN])
const long: LongEntry[] = []
let observers: PerformanceObserver[] = []

/** Whether the probe is recording (world.ts and far.ts read the clock only then). */
export const streamOn = (): boolean => on

/** A sector answer taken in (world.ts): the handler's ms, the words it wrote to the pool, what it evicted and flushed, and the ms its maker spent on it. */
export function streamTake(ms: number, words: number, evicts: number, flushes: number, makeMs: number): void {
  if (!on) return
  acc[A_TAKE_MS] += ms; acc[A_TAKES]++; acc[A_WORDS] += words; acc[A_EVICTS] += evicts; acc[A_FLUSHES] += flushes; acc[A_MAKE_MS] += makeMs
}

/** One `World.update` (world.ts): its parts' ms, in `UPDATE_PARTS` order. */
export function streamUpdate(move: number, plan: number, send: number, flush: number, reach: number, tidy: number): void {
  if (!on) return
  acc[A_UPDATE] += move; acc[A_UPDATE + 1] += plan; acc[A_UPDATE + 2] += send; acc[A_UPDATE + 3] += flush; acc[A_UPDATE + 4] += reach; acc[A_UPDATE + 5] += tidy
}

/** One of the page's handlers (`HELD`) held the thread `ms` at once: the interval keeps each one's longest. */
export function streamHeld(by: number, ms: number): void {
  if (on && ms > acc[A_HELD + by]) acc[A_HELD + by] = ms
}

/** Moving, how far ahead of the eye the finest box and the next are whole, metres (world.ts `wholeAhead`). */
export function streamAhead(finest: number, next: number): void {
  if (on) { aheadNow[0] = finest; aheadNow[1] = next }
}

/** A far tile uploaded (far.ts): the upload's ms and bytes. */
export function streamFar(ms: number, bytes: number): void {
  if (!on) return
  acc[A_FAR_MS] += ms; acc[A_FAR_TILES]++; acc[A_FAR_BYTES] += bytes
}

/** A column asked of a maker (world.ts `send`). */
export function streamAsk(): void {
  if (on) acc[A_ASKS]++
}

/** A box whose origin moved (world.ts `update`). */
export function streamMoved(level: number): void {
  if (on) movedBits |= 1 << Math.min(7, level)
}

const sat16 = (v: number): number => (v > 65535 ? 65535 : v)

function watchLong(): void {
  if (typeof PerformanceObserver !== 'function') return
  const types = PerformanceObserver.supportedEntryTypes ?? []
  const keep = (e: LongEntry) => { long.push(e); if (long.length > LONG_KEPT) long.shift() }
  const base = (url: string) => { const cut = url.split(/[?#]/)[0]; return cut.slice(cut.lastIndexOf('/') + 1) }
  if (types.includes('long-animation-frame')) {
    const o = new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as { startTime: number; duration: number; blockingDuration: number; renderStart: number; scripts?: { invoker: string; sourceURL: string; sourceFunctionName: string; sourceCharPosition?: number; duration: number }[] }[]) {
        // An unnamed function (a handler set as `w.onmessage = (e) => ...`) is named by where it starts in its file (#704):
        // `main.js@123456`, which the build's per-module file (not minified) shows as the handler's own line.
        const scripts = (e.scripts ?? []).map((s) => ({ invoker: s.invoker, source: `${base(s.sourceURL ?? '')}${s.sourceFunctionName ? ` ${s.sourceFunctionName}` : (s.sourceCharPosition ?? -1) >= 0 ? `@${s.sourceCharPosition}` : ''}`, ms: Math.round(s.duration * 10) / 10 })).sort((a, b) => b.ms - a.ms).slice(0, 4)
        keep({ kind: 'loaf', startMs: e.startTime, ms: e.duration, blockingMs: e.blockingDuration, beforeRenderMs: e.renderStart > 0 ? e.renderStart - e.startTime : e.duration, scripts })
      }
    })
    o.observe({ type: 'long-animation-frame', buffered: false })
    observers.push(o)
  }
  if (types.includes('longtask')) {
    const o = new PerformanceObserver((list) => { for (const e of list.getEntries()) keep({ kind: 'longtask', startMs: e.startTime, ms: e.duration }) })
    o.observe({ type: 'longtask', buffered: false })
    observers.push(o)
  }
}

export function streamStatus() {
  return { on, frames: ring ? Math.min(ring.count, ring.size) : 0, capacity: ring?.size ?? 0, framesRecorded: ring?.count ?? 0, long: long.length, startedAt }
}

/** Empties the ring and what the interval had gathered (the next frame starts a fresh interval). */
export function streamReset(): void {
  if (ring) { ring.count = 0; ring.gpuDoneMs.fill(NaN); ring.heapMB.fill(NaN); ring.serial.fill(0) }
  clocks[0] = NaN; clocks[1] = NaN; row = -1; acc.fill(0); movedBits = 0; long.length = 0; aheadNow.fill(NaN)
}

export interface StreamStart {
  /** Whether the page was asked for the probe (`?stream=1`). */
  readonly on: boolean
  readonly frames?: number
}
/** What `frameStart` reads of world.ts `WorldStats`. */
export interface StreamQueue { readonly wanted: number; readonly flying: number }

/** The probe's entry points; main.ts calls each at its one place. */
export const streamProbe = {
  start(opts: StreamStart): void {
    if (!opts.on || on) return
    on = true
    startedAt = new Date().toISOString()
    ring = createStreamRing(opts.frames && opts.frames > 0 ? Math.min(Math.floor(opts.frames), STREAM_FRAMES_MAX) : STREAM_FRAMES)
    watchLong()
    registerWhenStudio(streamExtension())
  },

  /** Every rAF callback, drawn or let go by: `now` is its timestamp. */
  raf(now: number): void {
    if (!on) return
    acc[A_TICKS]++
    const hole = now - clocks[0], late = performance.now() - now
    if (hole > acc[A_HOLE]) acc[A_HOLE] = hole
    if (late > acc[A_LATE]) acc[A_LATE] = late
    clocks[0] = now
  },

  /** A frame the pacer let through: opens its row with what the interval gathered. */
  frameStart(now: number, queue: StreamQueue): void {
    if (!on) return
    const r = ring!
    row = r.count % r.size
    r.count++
    r.serial[row] = ++serial
    r.startMs[row] = performance.now()
    r.rafDtMs[row] = now - clocks[1]
    clocks[1] = now
    r.rafTicks[row] = sat16(acc[A_TICKS]); r.rafHoleMs[row] = acc[A_HOLE]; r.rafLateMs[row] = acc[A_LATE]
    r.takeMs[row] = acc[A_TAKE_MS]; r.takes[row] = sat16(acc[A_TAKES]); r.takeWords[row] = acc[A_WORDS]; r.evicts[row] = sat16(acc[A_EVICTS]); r.takeFlushes[row] = sat16(acc[A_FLUSHES]); r.makeMs[row] = acc[A_MAKE_MS]
    for (let k = 0; k < NU; k++) r.update[row * NU + k] = acc[A_UPDATE + k]
    for (let k = 0; k < NH; k++) r.held[row * NH + k] = acc[A_HELD + k]
    r.farMs[row] = acc[A_FAR_MS]; r.farTiles[row] = sat16(acc[A_FAR_TILES]); r.farBytes[row] = acc[A_FAR_BYTES]
    r.asks[row] = sat16(acc[A_ASKS])
    r.moved[row] = movedBits
    r.aheadM[row * 2] = aheadNow[0]; r.aheadM[row * 2 + 1] = aheadNow[1]; aheadNow[0] = NaN; aheadNow[1] = NaN
    r.sunTiles[row] = 0
    r.wanted[row] = sat16(queue.wanted); r.flying[row] = sat16(queue.flying)
    r.gpuDoneMs[row] = NaN
    const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
    r.heapMB[row] = mem ? mem.usedJSHeapSize / 1048576 : NaN
    acc.fill(0); movedBits = 0
  },

  /** After the frame's last submit: where the eye is, the sun tiles drawn, and a question to the queue. */
  frameEnd(queue: { onSubmittedWorkDone(): Promise<undefined> } | null, eye: readonly [number, number, number], sunTiles: number): void {
    if (!on || row < 0) return
    const r = ring!, at = row, id = r.serial[at]
    r.eye[at * 3] = eye[0] / CELLS_PER_M; r.eye[at * 3 + 1] = eye[1] / CELLS_PER_M; r.eye[at * 3 + 2] = eye[2] / CELLS_PER_M
    r.sunTiles[at] = sunTiles > 255 ? 255 : sunTiles
    if (!queue) return
    const t = performance.now()
    void queue.onSubmittedWorkDone().then(() => { if (r.serial[at] === id) r.gpuDoneMs[at] = performance.now() - t }, () => {})
  },
}

/** The Studio extension scripts/stream-bench.mjs and agents (MCP `game_ext_stream_*`) read the ring through. */
export function streamExtension(): StudioExtension {
  return {
    id: 'stream',
    title: 'Stream work',
    gameTools: [
      { name: 'status', access: 'observe', description: 'Stream probe (?stream=1): whether it records and how many frames it holds.', schema: { type: 'object', properties: {} }, run: () => streamStatus() },
      { name: 'dump', access: 'observe', description: 'The stream ring (oldest frame first) as columns: per drawn frame, the rAF ticks, holes and lateness of its interval, the GPU queue\'s done time, sectors taken and far tiles uploaded (ms, counts, bytes), boxes moved, the stream queue, the JS heap; and the browser\'s long tasks. scripts/stream-bench.mjs reads it.', schema: { type: 'object', properties: {} }, run: () => streamDump() },
      { name: 'reset', access: 'act', description: 'Empties the stream ring so a measurement starts now.', schema: { type: 'object', properties: {} }, run: () => { streamReset(); return streamStatus() } },
    ],
  }
}

export interface StreamDump {
  schema: typeof STREAM_SCHEMA
  meta: Record<string, unknown>
  frames: number
  startMs: number[]
  rafDtMs: (number | null)[]
  rafTicks: number[]
  rafHoleMs: (number | null)[]
  rafLateMs: number[]
  gpuDoneMs: (number | null)[]
  takeMs: number[]
  takes: number[]
  takeWords: number[]
  evicts: number[]
  takeFlushes: number[]
  /** Absent in dumps made before the makers' time was recorded. */
  makeMs?: number[]
  /** `World.update`'s parts, ms, by name (`UPDATE_PARTS`). Absent in dumps made before they were recorded. */
  update?: Record<string, number[]>
  /** Each handler's longest hold in the interval, ms, by name (`HELD_BY`). Absent in dumps made before it was recorded. */
  held?: Record<string, number[]>
  farMs: number[]
  farTiles: number[]
  farBytes: number[]
  asks: number[]
  moved: number[]
  sunTiles: number[]
  /** Per frame, [the finest box, the next]: metres ahead of the eye whole, null standing. Absent in older dumps. */
  aheadM?: [number | null, number | null][]
  wanted: number[]
  flying: number[]
  heapMB: (number | null)[]
  eye: [number, number, number][]
  long: LongEntry[]
}

const num = (v: number): number | null => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null)

/** The ring as columns, oldest first (allocates: for tools, never per frame). */
export function dumpStreamRing(r: StreamRing, meta: Record<string, unknown> = {}, longs: readonly LongEntry[] = []): StreamDump {
  const n = Math.min(r.count, r.size), first = r.count - n
  const out: StreamDump = { schema: STREAM_SCHEMA, meta, frames: n, startMs: [], rafDtMs: [], rafTicks: [], rafHoleMs: [], rafLateMs: [], gpuDoneMs: [], takeMs: [], takes: [], takeWords: [], evicts: [], takeFlushes: [], makeMs: [], update: {}, held: {}, farMs: [], farTiles: [], farBytes: [], asks: [], moved: [], sunTiles: [], aheadM: [], wanted: [], flying: [], heapMB: [], eye: [], long: longs.map((e) => ({ ...e, startMs: Math.round(e.startMs * 10) / 10, ms: Math.round(e.ms * 10) / 10 })) }
  for (const name of UPDATE_PARTS) out.update![name] = []
  for (const name of HELD_BY) out.held![name] = []
  for (let j = 0; j < n; j++) {
    const i = (first + j) % r.size
    for (let k = 0; k < NU; k++) out.update![UPDATE_PARTS[k]].push(num(r.update[i * NU + k]) ?? 0)
    for (let k = 0; k < NH; k++) out.held![HELD_BY[k]].push(num(r.held[i * NH + k]) ?? 0)
    out.startMs.push(Math.round(r.startMs[i] * 10) / 10)
    out.rafDtMs.push(num(r.rafDtMs[i])); out.rafTicks.push(r.rafTicks[i]); out.rafHoleMs.push(num(r.rafHoleMs[i])); out.rafLateMs.push(num(r.rafLateMs[i]) ?? 0)
    out.gpuDoneMs.push(num(r.gpuDoneMs[i]))
    out.takeMs.push(num(r.takeMs[i]) ?? 0); out.takes.push(r.takes[i]); out.takeWords.push(r.takeWords[i]); out.evicts.push(r.evicts[i]); out.takeFlushes.push(r.takeFlushes[i]); out.makeMs!.push(num(r.makeMs[i]) ?? 0)
    out.farMs.push(num(r.farMs[i]) ?? 0); out.farTiles.push(r.farTiles[i]); out.farBytes.push(r.farBytes[i])
    out.asks.push(r.asks[i]); out.moved.push(r.moved[i]); out.sunTiles.push(r.sunTiles[i]); out.wanted.push(r.wanted[i]); out.flying.push(r.flying[i])
    out.heapMB.push(num(r.heapMB[i]))
    out.aheadM!.push([num(r.aheadM[i * 2]), num(r.aheadM[i * 2 + 1])])
    out.eye.push([num(r.eye[i * 3]) ?? 0, num(r.eye[i * 3 + 1]) ?? 0, num(r.eye[i * 3 + 2]) ?? 0])
  }
  return out
}

export function streamDump(): StreamDump {
  return dumpStreamRing(ring ?? createStreamRing(1), streamStatus(), long)
}

// ---------------------------------------------------------------------------------------------------------------
// Judging a dump (scripts/stream-bench.mjs and engine/test/stream-probe.mjs share this one copy)

/** A hold of the page's thread over a budget (`stallsOver`): who, how long, in which row, and where the eye was. */
export interface Stall { frame: number; by: string; ms: number; at: [number, number, number] }

/**
 * Every hold of the page's thread over `budgetMs` a dump shows (#704's budget is 8 ms), by who held it: each of the
 * page's own handlers (`held`, one hold each), `World.update` (`update`, its parts summed: one call a frame), and the
 * stream's handlers (`sectors taken`, `far tiles`: the interval's sum of several, so over the budget only together).
 * The browser's long tasks are not here: they say a task was long, not whose.
 */
export function stallsOver(d: StreamDump, budgetMs: number): Stall[] {
  const out: Stall[] = []
  for (let i = 0; i < d.frames; i++) {
    const at = d.eye[i]
    for (const name of HELD_BY) { const v = d.held?.[name]?.[i] ?? 0; if (v > budgetMs && !name.startsWith('mover ')) out.push({ frame: i, by: name, ms: v, at }) }
    let up = 0
    for (const name of UPDATE_PARTS) if (name !== 'reach' && name !== 'tidy') up += d.update?.[name]?.[i] ?? 0
    if (up > budgetMs) out.push({ frame: i, by: 'world.update', ms: Math.round(up * 10) / 10, at })
    if (d.takeMs[i] > budgetMs) out.push({ frame: i, by: 'sectors taken', ms: d.takeMs[i], at })
    if (d.farMs[i] > budgetMs) out.push({ frame: i, by: 'far tiles', ms: d.farMs[i], at })
  }
  return out
}

/**
 * What kept a late frame waiting, from the interval's own rows:
 *   main-thread  a rAF callback ran `rafLateMs` after its timestamp, by most of the time no refresh was offered for:
 *                something held the thread when the frame was due.
 *                `by` names it: `sectors` or `far` (the stream's handlers, by their measured ms; `sectors (tidy)` when
 *                most of it was merging a column's edits as a maker was asked again), a script the browser
 *                named (a long animation frame overlapping the interval), `gc?` (the heap fell by 8 MB or more and
 *                nothing else was measured), or `unknown`.
 *   no-refresh   the thread was free but the browser offered no refresh for `rafHoleMs`: the GPU process or the
 *                compositor was behind. `by` is `gpu-queue` when the frame before was slow to be done on the GPU for
 *                this run (over the run's 90th percentile, and at least six tenths of the hole), else `compositor`:
 *                a queue that is always a frame deep is the run's ordinary state and explains no one late frame.
 *   frame-work   the frame before spent the excess in its own work (the pace probe's CPU buckets name the lap).
 *   pacer        refreshes were offered on time and let go by: the pacer's slot, or several small slips.
 */
export type LateClass = 'main-thread' | 'no-refresh' | 'frame-work' | 'pacer'

export interface LateFrame {
  frame: number
  dtMs: number
  overMs: number
  class: LateClass
  by: string
  /** The measured parts of the interval, ms. */
  rafLateMs: number
  rafHoleMs: number
  rafTicks: number
  gpuDoneBeforeMs: number | null
  takeMs: number
  farMs: number
  takes: number
  farTiles: number
  uploadKB: number
  moved: number
  heapDropMB: number
  workBeforeMs: number | null
  /** `World.update`'s longest part in the interval, when it took 5 ms or more: `send (tidy) 41.2`. */
  update: string | null
  /** The page's handler that held the thread longest in the interval, when 5 ms or more: `mover (edits) 96.4`. */
  held: string | null
  at: [number, number, number]
}

export interface StreamReport {
  schema: 'voxelwright.stream-report/1'
  frames: number
  seconds: number
  targetMs: number
  /** Intervals of 1.5 and 2.5 targets or more, and each a second. */
  late: number
  late25: number
  latePerMin: number
  dtMs: { p50: number | null; p95: number | null; p99: number | null; max: number | null }
  /** Late frames by what kept them waiting. */
  classes: Record<string, number>
  by: Record<string, number>
  /** The stream's work over the run: per second, and per interval. */
  stream: {
    /** The makers' threads: ms spent making what was taken, and how many of them that kept busy on average (ms made a ms of the run). */
    makeMs: number; makersBusy: number
    takes: number; takesPerS: number; takeMB: number; takeMs: { p50: number | null; p99: number | null; max: number | null; total: number }
    farTiles: number; farMB: number; farMs: { p99: number | null; max: number | null; total: number }
    asks: number; evicts: number; boxMoves: number; sunTiles: number
    /** Share of frames with sectors still wanted (holes round the eye), and the deepest queue. */
    wantedPct: number; wantedMax: number; flyingMax: number
    /**
     * Moving, how far ahead of the eye the finest box and the next were whole across the road, metres: the 5th
     * percentile and the median of the frames, and the 5th percentile as seconds of travel at the eye's own speed.
     */
    aheadM: { p5: number | null; p50: number | null; p5S: number | null }[]
    /** The most uploaded in one interval, KB (sectors and far tiles). */
    uploadKBMax: number
    /** `World.update`'s parts over the run, ms an interval: the 99th percentile and the most. */
    update: Record<string, { p99: number | null; max: number | null }>
    /**
     * The page's handlers over the run: each one's longest single hold an interval, its 99th percentile and the most,
     * and how many intervals held the thread 8 ms or more at once (#704's budget). The stall budget reads `max`.
     */
    held: Record<string, { p99: number | null; max: number | null; over8: number }>
  }
  gpuDoneMs: { p50: number | null; p95: number | null; p99: number | null; max: number | null }
  /** The GPU queue's done time for the frame before each late frame (its median), beside the run's median above. */
  gpuDoneBeforeLate: { frames: number; p50: number | null }
  /**
   * The GPU queue's done time by what the frame's interval sent it: `uploads` (sectors or far tiles written), `sun`
   * (sun map tiles drawn in the frame), `quiet` (neither). A stream that costs the GPU shows as a gap between them.
   */
  gpuDoneBy: Record<'quiet' | 'uploads' | 'sun', { frames: number; p50: number | null; p95: number | null }>
  rafLateMs: { p99: number | null; max: number | null }
  /** Late-frame rates with and without stream work in the interval: equal rates say the stream is not the cause. */
  lateWithStream: { intervals: number; late: number; pct: number | null }
  lateWithoutStream: { intervals: number; late: number; pct: number | null }
  /**
   * Late-frame rates by how many makers the interval kept busy (the makers' ms for what was taken in it, over the
   * interval): none, under one, one to three, three or more. Makers run on their own threads, so a rate that climbs
   * with them says their CPU is taken from the frame (the GPU process and the compositor want cores too).
   */
  lateByMakers: { makers: string; intervals: number; late: number; pct: number | null }[]
  /**
   * Late-frame rates by how fast the eye was going over the half second before (m/s). The stream's work grows with
   * speed (a box's origin moves a sector at a time), so a rate that does not climb with speed is not the stream's.
   */
  lateBySpeed: { mps: string; intervals: number; late: number; pct: number | null }[]
  longTasks: number
  heapMB: { min: number | null; max: number | null; drops8MB: number }
  lates: LateFrame[]
}

const pct = (values: readonly number[], p: number): number | null => {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return null
  return v[Math.min(v.length, Math.max(1, Math.ceil((p / 100) * v.length))) - 1]
}
const r1 = (v: number | null): number | null => (v === null ? null : Math.round(v * 10) / 10)

export interface AnalyseStreamOptions {
  /** The interval frames are meant to be drawn at, ms (the pacer's lock; the median interval when not given). */
  targetMs?: number
  /** The display's refresh period, ms (the smallest rAF hole seen when not given). */
  periodMs?: number
  /** Per frame, the frame's own main-thread work, ms (the pace ring's CPU buckets less `gapMs`), row for row. */
  workMs?: readonly (number | null)[]
  /** Late frames listed (the longest first). */
  top?: number
}

/** Judges a stream dump: how much the stream did, how many frames were late, and what kept each waiting. */
export function analyseStream(d: StreamDump, opts: AnalyseStreamOptions = {}): StreamReport {
  const n = d.frames
  const dts = d.rafDtMs.map((v) => (v === null ? NaN : v))
  const valid = dts.filter((v) => Number.isFinite(v))
  const targetMs = opts.targetMs && opts.targetMs > 0 ? opts.targetMs : pct(valid, 50) ?? 0
  const holes = d.rafHoleMs.filter((v): v is number => v !== null && v > 3)
  const periodMs = opts.periodMs && opts.periodMs > 0 ? opts.periodMs : pct(holes, 5) ?? targetMs
  const medianWork = opts.workMs ? pct(opts.workMs.filter((v): v is number => v !== null), 50) ?? 0 : 0
  const dones = d.gpuDoneMs.filter((v): v is number => v !== null), doneP90 = pct(dones, 90) ?? Infinity
  const doneBeforeLate: number[] = []
  const lates: LateFrame[] = []
  const classes: Record<string, number> = {}, by: Record<string, number> = {}
  let late25 = 0, withN = 0, withLate = 0, withoutN = 0, withoutLate = 0, drops = 0
  const makerBins = [{ makers: '0', under: 1e-9, intervals: 0, late: 0 }, { makers: 'under 1', under: 1, intervals: 0, late: 0 }, { makers: '1 to 3', under: 3, intervals: 0, late: 0 }, { makers: '3 or more', under: Infinity, intervals: 0, late: 0 }]
  const speedBins = [{ mps: 'under 1', under: 1, intervals: 0, late: 0 }, { mps: '1 to 5', under: 5, intervals: 0, late: 0 }, { mps: '5 to 10', under: 10, intervals: 0, late: 0 }, { mps: '10 to 20', under: 20, intervals: 0, late: 0 }, { mps: '20 to 40', under: 40, intervals: 0, late: 0 }, { mps: '40 or more', under: Infinity, intervals: 0, late: 0 }]
  /** Row index half a second (by the rows' own start times) before row i, at least one row back. */
  let back = 0
  for (let i = 1; i < n; i++) {
    const dt = dts[i]
    if (!Number.isFinite(dt)) continue
    while (back < i - 1 && d.startMs[i - 1] - d.startMs[back + 1] >= 500) back++
    if (i - 1 > back) {
      const a = d.eye[back], b = d.eye[i - 1], secs = (d.startMs[i - 1] - d.startMs[back]) / 1000
      const mps = secs > 0 ? Math.hypot(b[0] - a[0], b[2] - a[2]) / secs : 0
      const sb = speedBins.find((q) => mps < q.under)!
      sb.intervals++; if (targetMs > 0 && dt >= 1.5 * targetMs) sb.late++
    }
    const streamed = d.takes[i] > 0 || d.farTiles[i] > 0
    const isLate = targetMs > 0 && dt >= 1.5 * targetMs
    if (streamed) { withN++; if (isLate) withLate++ } else { withoutN++; if (isLate) withoutLate++ }
    const busy = (d.makeMs?.[i] ?? 0) / dt, bin = makerBins.find((b) => busy < b.under)!
    bin.intervals++; if (isLate) bin.late++
    const heapDrop = d.heapMB[i - 1] !== null && d.heapMB[i] !== null ? (d.heapMB[i - 1] as number) - (d.heapMB[i] as number) : 0
    if (heapDrop >= 8) drops++
    if (!isLate) continue
    if (dt >= 2.5 * targetMs) late25++
    const over = dt - targetMs
    const lateMs = d.rafLateMs[i], hole = d.rafHoleMs[i] ?? 0
    // The refresh time the browser never offered. A thread held for X ms shows as a callback X late and a hole of
    // X and a refresh: lateness that does not account for the hole (a callback 10 ms late beside a refresh that never
    // came) is the browser's own delay under a busy GPU, not something holding the thread.
    const missing = Math.max(0, hole - periodMs)
    const workBefore = opts.workMs ? opts.workMs[i - 1] ?? null : null
    const workOver = workBefore === null ? 0 : Math.max(0, workBefore - medianWork)
    const gpuBefore = d.gpuDoneMs[i - 1]
    // The page's own handler that held the thread longest in the interval (its mover's edits or births inside the mover's).
    let heldName = '', heldMs = 0
    for (const name of HELD_BY) { const v = d.held?.[name]?.[i] ?? 0; if (v > heldMs && !name.startsWith('mover ')) { heldMs = v; heldName = name } }
    if (heldName === 'mover') {
      let part = '', partMs = 0
      for (const name of HELD_BY) { const v = d.held?.[name]?.[i] ?? 0; if (name.startsWith('mover ') && v > partMs) { partMs = v; part = name.slice(6) } }
      if (partMs >= heldMs / 2) heldName = `mover (${part})`
    }
    let cls: LateClass, who: string
    if (lateMs >= 0.4 * over && lateMs >= 0.7 * missing) {
      cls = 'main-thread'
      // A script the browser named, if a long animation frame overlaps the interval.
      const t0 = d.startMs[i - 1], t1 = d.startMs[i]
      const loaf = d.long.filter((e) => e.kind === 'loaf' && e.startMs < t1 && e.startMs + e.ms > t0).sort((a, b) => b.ms - a.ms)[0]
      const script = loaf?.scripts?.[0]
      if (workOver >= 0.5 * lateMs) { cls = 'frame-work'; who = 'the frame before' }
      else if (d.takeMs[i] >= 0.5 * lateMs && d.takeMs[i] >= d.farMs[i]) who = (d.update?.tidy?.[i] ?? 0) >= 0.5 * d.takeMs[i] && (d.update?.send?.[i] ?? 0) < (d.update?.tidy?.[i] ?? 0) ? 'sectors (tidy)' : 'sectors'
      else if (d.farMs[i] >= 0.5 * lateMs) who = 'far'
      else if (heldMs >= 0.5 * lateMs) who = heldName
      else if (script && script.ms >= 0.3 * lateMs) who = `${script.invoker} ${script.source}`.trim()
      else if (heapDrop >= 8) who = 'gc?'
      else who = 'unknown'
    } else if (missing >= 0.4 * over) {
      cls = 'no-refresh'
      who = gpuBefore !== null && gpuBefore >= 0.6 * hole && gpuBefore > doneP90 ? 'gpu-queue' : 'compositor'
    } else if (workOver >= 0.4 * over) {
      cls = 'frame-work'; who = 'the frame before'
    } else {
      cls = 'pacer'; who = 'refreshes let go by'
    }
    if (gpuBefore !== null) doneBeforeLate.push(gpuBefore)
    // `World.update`'s longest part in the interval (it ran in the frame before this one began).
    let upName = '', upMs = 0
    for (const name of UPDATE_PARTS) { const v = d.update?.[name]?.[i] ?? 0; if (v > upMs && name !== 'reach' && name !== 'tidy') { upMs = v; upName = name } }
    if (upName === 'send') { const reach = d.update?.reach?.[i] ?? 0, tidy = d.update?.tidy?.[i] ?? 0; if (Math.max(reach, tidy) >= upMs / 2) upName = `send (${tidy >= reach ? 'tidy' : 'reach'})` }
    const update = upMs >= 5 ? `${upName} ${r1(upMs)}` : null
    if (cls === 'frame-work' && update && upMs >= 0.5 * workOver) who = `world.update ${upName}`
    classes[cls] = (classes[cls] ?? 0) + 1
    by[`${cls}: ${who}`] = (by[`${cls}: ${who}`] ?? 0) + 1
    lates.push({
      frame: i, dtMs: r1(dt)!, overMs: r1(over)!, class: cls, by: who, rafLateMs: r1(lateMs)!, rafHoleMs: r1(hole)!, rafTicks: d.rafTicks[i], gpuDoneBeforeMs: r1(gpuBefore),
      takeMs: r1(d.takeMs[i])!, farMs: r1(d.farMs[i])!, takes: d.takes[i], farTiles: d.farTiles[i], uploadKB: Math.round((d.takeWords[i] * 4 + d.farBytes[i]) / 1024), moved: d.moved[i],
      heapDropMB: r1(heapDrop)!, workBeforeMs: r1(workBefore), update, held: heldMs >= 5 ? `${heldName} ${r1(heldMs)}` : null, at: d.eye[i - 1],
    })
  }
  const sum = (a: readonly number[]) => a.reduce((x, y) => x + y, 0)
  const doneOf = (keep: (i: number) => boolean) => { const v: number[] = []; for (let i = 0; i < n; i++) { const g = d.gpuDoneMs[i]; if (g !== null && keep(i)) v.push(g) } return { frames: v.length, p50: r1(pct(v, 50)), p95: r1(pct(v, 95)) } }
  const seconds = sum(valid) / 1000
  const upload = d.takeWords.map((w, i) => (w * 4 + d.farBytes[i]) / 1024)
  const heaps = d.heapMB.filter((v): v is number => v !== null)
  let boxMoves = 0
  for (const m of d.moved) for (let b = m; b; b &= b - 1) boxMoves++
  lates.sort((a, b) => b.dtMs - a.dtMs)
  return {
    schema: 'voxelwright.stream-report/1',
    frames: n, seconds: r1(seconds)!, targetMs: Math.round(targetMs * 1000) / 1000,
    late: lates.length, late25, latePerMin: seconds > 0 ? Math.round((lates.length / seconds) * 600) / 10 : 0,
    dtMs: { p50: r1(pct(valid, 50)), p95: r1(pct(valid, 95)), p99: r1(pct(valid, 99)), max: r1(pct(valid, 100)) },
    classes, by,
    stream: {
      makeMs: Math.round(sum(d.makeMs ?? [])), makersBusy: seconds > 0 ? Math.round((sum(d.makeMs ?? []) / (seconds * 1000)) * 100) / 100 : 0,
      takes: sum(d.takes), takesPerS: seconds > 0 ? r1(sum(d.takes) / seconds)! : 0, takeMB: r1((sum(d.takeWords) * 4) / 1048576)!,
      takeMs: { p50: r1(pct(d.takeMs, 50)), p99: r1(pct(d.takeMs, 99)), max: r1(pct(d.takeMs, 100)), total: r1(sum(d.takeMs))! },
      farTiles: sum(d.farTiles), farMB: r1(sum(d.farBytes) / 1048576)!, farMs: { p99: r1(pct(d.farMs, 99)), max: r1(pct(d.farMs, 100)), total: r1(sum(d.farMs))! },
      asks: sum(d.asks), evicts: sum(d.evicts), boxMoves, sunTiles: sum(d.sunTiles),
      wantedPct: n ? r1((100 * d.wanted.filter((w) => w > 0).length) / n)! : 0, wantedMax: Math.max(0, ...d.wanted), flyingMax: Math.max(0, ...d.flying),
      aheadM: [0, 1].map((k) => {
        const v: number[] = [], secs: number[] = []
        for (let i = 1; i < n; i++) {
          const a = d.aheadM?.[i]?.[k]
          if (a === null || a === undefined) continue
          v.push(a)
          const dtS = (d.startMs[i] - d.startMs[i - 1]) / 1000, mps = dtS > 0 ? Math.hypot(d.eye[i][0] - d.eye[i - 1][0], d.eye[i][2] - d.eye[i - 1][2]) / dtS : 0
          if (mps > 1) secs.push(a / mps)
        }
        const p5S = pct(secs, 5)
        return { p5: r1(pct(v, 5)), p50: r1(pct(v, 50)), p5S: p5S === null ? null : Math.round(p5S * 100) / 100 }
      }),
      uploadKBMax: Math.round(Math.max(0, ...upload)),
      update: Object.fromEntries(UPDATE_PARTS.map((name) => [name, { p99: r1(pct(d.update?.[name] ?? [], 99)), max: r1(pct(d.update?.[name] ?? [], 100)) }])),
      held: Object.fromEntries(HELD_BY.map((name) => { const v = d.held?.[name] ?? []; return [name, { p99: r1(pct(v, 99)), max: r1(pct(v, 100)), over8: v.filter((x) => x >= 8).length }] })),
    },
    gpuDoneMs: { p50: r1(pct(d.gpuDoneMs.map((v) => v ?? NaN), 50)), p95: r1(pct(d.gpuDoneMs.map((v) => v ?? NaN), 95)), p99: r1(pct(d.gpuDoneMs.map((v) => v ?? NaN), 99)), max: r1(pct(d.gpuDoneMs.map((v) => v ?? NaN), 100)) },
    gpuDoneBeforeLate: { frames: doneBeforeLate.length, p50: r1(pct(doneBeforeLate, 50)) },
    gpuDoneBy: {
      quiet: doneOf((i) => d.takes[i] === 0 && d.farTiles[i] === 0 && d.sunTiles[i] === 0),
      uploads: doneOf((i) => d.takes[i] > 0 || d.farTiles[i] > 0),
      sun: doneOf((i) => d.sunTiles[i] > 0),
    },
    rafLateMs: { p99: r1(pct(d.rafLateMs, 99)), max: r1(pct(d.rafLateMs, 100)) },
    lateWithStream: { intervals: withN, late: withLate, pct: withN ? Math.round((1000 * withLate) / withN) / 10 : null },
    lateWithoutStream: { intervals: withoutN, late: withoutLate, pct: withoutN ? Math.round((1000 * withoutLate) / withoutN) / 10 : null },
    lateByMakers: makerBins.map((b) => ({ makers: b.makers, intervals: b.intervals, late: b.late, pct: b.intervals ? Math.round((1000 * b.late) / b.intervals) / 10 : null })),
    lateBySpeed: speedBins.map((b) => ({ mps: b.mps, intervals: b.intervals, late: b.late, pct: b.intervals ? Math.round((1000 * b.late) / b.intervals) / 10 : null })),
    longTasks: d.long.length,
    heapMB: { min: r1(heaps.length ? Math.min(...heaps) : null), max: r1(heaps.length ? Math.max(...heaps) : null), drops8MB: drops },
    lates: lates.slice(0, opts.top ?? 40),
  }
}
