// A maker of sectors (#140): one instance of the core in a worker. It is asked for a column
// of sectors at one coarseness and answers with each sector's tree. It keeps nothing between
// asks: the edits that reach the column come with the ask.

import { dropped, need, open } from './bay.ts'
import {
  drainPillarEvents,
  emptyPillarEvents,
  executePillarCommand,
  type DrainedPillarEvents,
  type PillarCommand,
  type PillarResult,
  type PillarWasmCore,
} from './contraptions.ts'
import { releaseBuffer, wasmView } from './wasm.ts'

export type { DrainedPillarEvents, PillarCommand, PillarResult, PillarWasmCore }

export interface Ask {
  id: number
  level: number
  sx: number
  sz: number
  /** The sectors wanted, first and last. */
  y0: number
  y1: number
  /** What has been done to the world that reaches this column, as the core reads it (edits.ts). */
  edits: Int32Array
  /** The lowest and one past the highest cell each of those edits can change, two numbers an edit, in the world's cells (not the finest: `fine`). */
  heights: Int32Array
  /** How many times finer than the core's own the world's finest cells are (#259): the first `fine` boxes hold the core's cells written out 2, 4 times each way. 0 as things are. */
  fine?: number
  /** Whether cells may hold finer cells (#259, `?bricks=1`): where not, the core refuses every edit of tags 3 and 4. */
  bricks?: boolean
  /** Optional Wave 2C-1 systemic physics / contraption / AI commands executed on this worker's core (#601). */
  pillars?: readonly PillarCommand[]
  /** When true, drains queued physics/chemistry events into `Answer.pillarEvents` (#601). */
  drainPillars?: boolean
}
export interface Answer {
  id: number
  level: number
  sx: number
  sz: number
  y0: number
  /** One a sector from y0 up: 0 for air, 1 for all one kind, else how many words its tree is. */
  sizes: Uint32Array<ArrayBuffer>
  /** Each sector's words one after another (a sector that is all one kind has one: the kind). */
  words: Uint32Array<ArrayBuffer>
  ms: number
  /** How many times one of these sectors refused an edit of finer cells whole (the core's `fine_refused`). */
  refused: number
  /** A tile this column needs did not come (#450): what was made is water there, to be made again. */
  lacking?: boolean
  /** Error message if the worker failed to build this column (e.g. WASM OOM/trap): World replaces this worker and retries. */
  failed?: string
  /** Truncated error stack (up to 2 KB) when `failed` was thrown as an Error (#392). */
  stack?: string
  /** Worker core `WebAssembly.Memory.buffer.byteLength` at answer time (#255). */
  wasmBytes?: number
  /** Results for piggybacked `Ask.pillars` commands (#601). */
  pillarResults?: PillarResult[]
  /** Drained systemic physics/chemistry events when `Ask.drainPillars` was requested (#601). */
  pillarEvents?: DrainedPillarEvents
}

/** Standalone Wave 2C-1 pillar RPC message handled by `worker.ts` without building a sector column (#601). */
export interface PillarAsk {
  kind: 'pillars'
  id: number
  commands: readonly PillarCommand[]
  drain?: boolean
}

/** Reply to a standalone `PillarAsk` RPC (#601). */
export interface PillarAnswer {
  kind: 'pillars'
  id: number
  results: PillarResult[]
  events: DrainedPillarEvents
  ms: number
  failed?: string
  stack?: string
  wasmBytes?: number
}

export type WorkerAsk = Ask | PillarAsk
export type WorkerAnswer = Answer | PillarAnswer

interface Core extends PillarWasmCore {
  memory: WebAssembly.Memory
  edits_room(words: number): number
  make_sector(sx: number, sy: number, sz: number, lod: number): number
  make_finer(sx: number, sy: number, sz: number, fine: number): number
  fine_cells(on: number): void
  fine_refused(): number
  tree_words(): number
  sector_span(sx: number, sz: number, lod: number): number
  world_podium?(on: number): void
}

/** What a sector far under the ground is: earth in its own colour (kinds.rs: EARTH, OWN). */
const EARTH = 1
const SIDE = 64

/**
 * A core that will not open is reported by the next ask, whose `await ready` throws and posts `{ failed }` (#398):
 * the rejection is seen here as well only so that a boot that fails before any ask is not an unhandled rejection.
 */
const watched = (p: Promise<Core>): Promise<Core> => { p.catch(() => {}); return p }
let podiumOn = false
const applyPodium = (p: Promise<Core>): Promise<Core> => p.then((core) => {
  if (podiumOn) core.world_podium?.(1)
  return core
})
let ready: Promise<Core> = watched(open<Core>(new URL('./core.wasm', import.meta.url).href))

/** Serializes incoming column asks in FIFO order so two concurrent `need()` calls never pin double the Bay packs in WASM linear memory (#544). */
let queue: Promise<void> = Promise.resolve()

/** Bounded reusable staging buffer for sector tree words so per-sector `.slice()` never piles up in `jsWorkersBacking` (#544). */
const MAX_SCRATCH_WORDS = 262_144
let scratch = new Uint32Array(0)
function ensureScratch(need: number, used: number): Uint32Array<ArrayBuffer> {
  if (need <= scratch.length) return scratch
  let cap = Math.max(16_384, scratch.length)
  while (cap < need) cap *= 2
  const next = new Uint32Array(cap)
  if (used > 0) next.set(scratch.subarray(0, used))
  scratch = next
  return scratch
}

async function handlePillars(ask: PillarAsk): Promise<void> {
  const t0 = performance.now()
  try {
    const core = await ready
    const results = ask.commands.map((cmd) => executePillarCommand(core, cmd))
    const events = ask.drain ? drainPillarEvents(core) : emptyPillarEvents()
    const reply: PillarAnswer = {
      kind: 'pillars',
      id: ask.id,
      results,
      events,
      ms: performance.now() - t0,
      wasmBytes: core.memory.buffer.byteLength,
    }
    ;(self as unknown as Worker).postMessage(reply)
  } catch (failed) {
    const stack = failed instanceof Error && failed.stack ? failed.stack.slice(0, 2048) : undefined
    const reply: PillarAnswer = {
      kind: 'pillars',
      id: ask.id,
      results: [],
      events: emptyPillarEvents(),
      ms: performance.now() - t0,
      failed: String(failed),
      ...(stack ? { stack } : {}),
    }
    ;(self as unknown as Worker).postMessage(reply)
  }
}

function isPillarAsk(data: WorkerAsk): data is PillarAsk {
  return 'kind' in data && data.kind === 'pillars'
}

async function handle(data: WorkerAsk): Promise<void> {
  // Pure Studio Podium world mode (#630): flat studio floor + turntable, zero buildings/roads.
  const podium = (data as unknown as { podium?: boolean }).podium
  if (typeof podium === 'boolean') {
    podiumOn = podium
    const core = await ready
    core.world_podium?.(podiumOn ? 1 : 0)
    return
  }
  // The core built again (#264, world.ts `recore`): what is asked for from here on is made by the new one.
  const anew = (data as unknown as { core?: string }).core
  if (anew) { const prev = ready; ready = watched(applyPodium(open<Core>(anew))); void prev.then((c) => dropped(c), () => {}); return }
  if (isPillarAsk(data)) { await handlePillars(data); return }
  const ask = data, t0 = performance.now()
  try {
    const core = await ready
    const size = SIDE << ask.level
    // The core's memory moves when it grows: ask for an address first, then look at the memory.
    // A box of cells finer than the core's: its sectors are parts of the core's finest, and the span is theirs.
    const fine = ask.fine ?? 0, finer = Math.max(0, fine - ask.level), lod = Math.max(0, ask.level - fine)
    // An edit's heights are the world's cells, a sector's the finest (#397): 1, 2 or 4 of these to one of those.
    const fineScale = 1 << fine
    // In the Bay that comes in tiles (#373): the ones that know this column, before anything is asked of it.
    // Bounded so one stalled tile marks the column lacking and retries rather than pinning the worker queue.
    let lacking = false
    if (!podiumOn) { const wide = SIDE << lod, x0 = (ask.sx >> finer) * wide, z0 = (ask.sz >> finer) * wide; lacking = !(await need(core, x0, z0, x0 + wide, z0 + wide, 1 << lod, 8000)) }
    const spanAt = core.sector_span(ask.sx >> finer, ask.sz >> finer, lod)
    const span = wasmView(Int32Array, core.memory, spanAt, 2)
    const lo = span[0] << finer, hi = ((span[1] + 1) << finer) - 1
    const count = ask.y1 - ask.y0 + 1, sizes = new Uint32Array(count)
    let total = 0, refused = 0
    core.fine_cells(ask.bricks ? 1 : 0)
    // Check which sectors in `y0..y1` are touched by any edit before touching WASM edit scratch (#544):
    // untouched vertical spans skip copying edits into `edits_room`, and `edits_room(0)` reclaims scratch on exit.
    const touched = new Uint8Array(count)
    let anyTouched = false
    for (let i = 0; i < count; i++) {
      const sy = ask.y0 + i
      for (let k = 0; k < ask.heights.length; k += 2) {
        if (ask.heights[k + 1] * fineScale > sy * size && ask.heights[k] * fineScale < (sy + 1) * size) {
          touched[i] = 1
          anyTouched = true
          break
        }
      }
    }
    const loadEdits = !finer && anyTouched && ask.edits.length > 0
    if (loadEdits) {
      // The column's edits are told to the core once: it keeps them for every sector asked of it after.
      const roomAt = core.edits_room(ask.edits.length)
      wasmView(Int32Array, core.memory, roomAt, ask.edits.length).set(ask.edits)
    } else {
      core.edits_room(0)
    }
    let words: Uint32Array<ArrayBuffer>
    try {
      for (let i = 0; i < count; i++) {
        const sy = ask.y0 + i
        if (!touched[i] && sy > hi) continue
        if (!touched[i] && sy < lo) { sizes[i] = 1; ensureScratch(total + 1, total)[total++] = EARTH; continue }
        const n = finer ? core.make_finer(ask.sx, sy, ask.sz, finer) : core.make_sector(ask.sx, sy, ask.sz, lod)
        sizes[i] = n
        if (!finer) refused += core.fine_refused()
        if (n) {
          const wordsAt = core.tree_words()
          ensureScratch(total + n, total).set(wasmView(Uint32Array, core.memory, wordsAt, n), total)
          total += n
        }
      }
      words = total ? scratch.slice(0, total) : new Uint32Array(0)
    } finally {
      // Release edit scratch immediately so the next ask's Bay pack load reuses linear memory instead of growing it (#544).
      // Swallow any secondary trap (e.g. if `make_sector` trapped inside `INSTANCE`) so the original error/stack stays intact.
      if (loadEdits) {
        try { core.edits_room(0) } catch {}
      }
      if (scratch.length > MAX_SCRATCH_WORDS) scratch = new Uint32Array(0)
    }
    const pillarResults = ask.pillars?.length ? ask.pillars.map((cmd) => executePillarCommand(core, cmd)) : undefined
    const pillarEvents = ask.drainPillars ? drainPillarEvents(core) : undefined
    const answer: Answer = {
      id: ask.id, level: ask.level, sx: ask.sx, sz: ask.sz, y0: ask.y0, sizes, words, ms: performance.now() - t0, refused, wasmBytes: core.memory.buffer.byteLength,
      ...(lacking ? { lacking: true } : {}),
      ...(pillarResults ? { pillarResults } : {}),
      ...(pillarEvents ? { pillarEvents } : {}),
    }
    ;(self as unknown as Worker).postMessage(answer, [sizes.buffer, words.buffer])
  } catch (failed) {
    const sizes = new Uint32Array(0), words = new Uint32Array(0)
    const stack = failed instanceof Error && failed.stack ? failed.stack.slice(0, 2048) : undefined
    const answer: Answer = { id: ask.id, level: ask.level, sx: ask.sx, sz: ask.sz, y0: ask.y0, sizes, words, ms: performance.now() - t0, refused: 0, failed: String(failed), ...(stack ? { stack } : {}) }
    ;(self as unknown as Worker).postMessage(answer, [sizes.buffer, words.buffer])
  } finally {
    // Free transferred edit/height buffers synchronously so tiny-heap workers never accumulate dead V8 backing (#544).
    releaseBuffer(ask.edits?.buffer)
    releaseBuffer(ask.heights?.buffer)
  }
}

self.onmessage = (e: MessageEvent<WorkerAsk>) => {
  const next = queue.then(() => handle(e.data))
  queue = next.catch(() => {})
  return next
}
