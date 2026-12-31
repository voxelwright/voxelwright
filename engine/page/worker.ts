// A maker of sectors (#140): one instance of the core in a worker. It is asked for a column
// of sectors at one coarseness and answers with each sector's packet or tree. It keeps nothing between
// asks. Paged makers receive no history. Other renderers send the edits for this column.

import * as bayMod from './bay.ts'
import { dropped, levels, need, open } from './bay.ts'
import {
  drainPillarEvents,
  emptyPillarEvents,
  executePillarCommand,
  type DrainedPillarEvents,
  type PillarCommand,
  type PillarResult,
  type PillarWasmCore,
} from './contraptions.ts'
import { FITTING_STRIDE, type FittingAnswer, type FittingAsk } from './fitting-wire.ts'
import { TREE_STRIDE, type TreeAsk, type TreeAnswer } from './street-trees.ts'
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
  /** In how many of the finest boxes a generated building's cells may hold quarters (the core's `house_quarters`); all it can until told. */
  houseQuarters?: number
  paged?: boolean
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
  /** One a sector from y0 up: 0 for air, 1 for all one kind, else its packet or tree length in words. */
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
  /** Worker core `WebAssembly.Memory.buffer.byteLength` right after `open()` finishes static pack init (#1595). */
  baseWasmBytes?: number
  /** Results for piggybacked `Ask.pillars` commands (#601). */
  pillarResults?: PillarResult[]
  /** Drained systemic physics/chemistry events when `Ask.drainPillars` was requested (#601). */
  pillarEvents?: DrainedPillarEvents
  /** The street lamps, stop signs and poles of the finest tiles this maker first made a column of (#1450, street-furniture.ts `hear`). */
  furniture?: { tile: string; words: Int32Array<ArrayBuffer> }[]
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
  baseWasmBytes?: number
}

export type WorkerAsk = Ask | PillarAsk | ((TreeAsk | FittingAsk) & { reply: MessagePort })
export type WorkerAnswer = Answer | PillarAnswer

import type { CoreSubset } from './core-abi.d.ts'

type Core = PillarWasmCore & CoreSubset<
  | 'edits_room' | 'make_sector' | 'make_finer' | 'fine_cells' | 'house_quarters' | 'fine_refused'
  | 'tree_words' | 'sector_span' | 'paged_make_sector' | 'paged_packet',
  | 'world_podium' | 'bay_furniture_drawn' | 'bay_furniture' | 'bay_furniture_told'
  | 'bay_trees' | 'bay_trees_told' | 'tree_trunks_drawn'
  | 'fittings_drawn' | 'fittings' | 'fittings_told' | 'fittings_text' | 'fittings_text_len'
  | 'bay_lean_recycle' | 'bay_trim_lean'
  | 'bay_room' | 'world_rules_load'
  | 'world_budget'
>

/** What a sector far under the ground is: earth in its own colour (kinds.rs: EARTH, OWN). */
const EARTH = 1
const SIDE = 64

/**
 * A core that will not open is reported by the next ask, whose `await ready` throws and posts `{ failed }` (#398):
 * the rejection is seen here as well only so that a boot that fails before any ask is not an unhandled rejection.
 */
const watched = (p: Promise<Core>): Promise<Core> => { p.catch(() => {}); return p }
const initialTier = (): number | null => {
  const t = new URLSearchParams(globalThis.location?.search ?? '').get('tier')
  return t === 'phone' || t === 'constrained' ? 2 : t === 'tablet' ? 1 : t === 'desktop' ? 0 : null
}
const furnitureAsked = new URLSearchParams(globalThis.location?.search ?? '').get('furniture') === '1'
/** The page draws the street's ironwork as shapes (`?fittings=1`, #2647), so this picture leaves its cells out (Contract S). */
const fittingsAsked = new URLSearchParams(globalThis.location?.search ?? '').get('fittings') === '1'
/** The page draws the trees' trunks and the palms' stems as meshes (`?treeMesh=1`, #2647): their cells are the solver's too. */
const treeMeshAsked = new URLSearchParams(globalThis.location?.search ?? '').get('treeMesh') === '1'
let furnitureAsCells = false
let podiumOn = false
let workerTier: number | null = initialTier()
let baseWasmBytes = 0
const applyInit = (p: Promise<Core>): Promise<Core> => p.then((core) => {
  if (workerTier !== null) {
    core.world_budget?.(workerTier, 4, 0, 0)
    core.bay_lean_recycle?.(workerTier === 2 ? 1 : 0)
  }
  if (podiumOn) core.world_podium?.(1)
  // The page draws the street's lamps, signs and poles (#1450): their cells are the solver's, not this picture's.
  if (furnitureAsked && !furnitureAsCells) core.bay_furniture_drawn?.(0)
  if (fittingsAsked) core.fittings_drawn?.(1)
  if (treeMeshAsked) core.tree_trunks_drawn?.(1)
  if (workerTier === 2) {
    try { core.bay_trim_lean?.() } catch { /* ignore */ }
  }
  baseWasmBytes = core.memory.buffer.byteLength
  return core
})
/** The finest tiles whose lamps, signs and poles this maker has listed. */
const furnitureTold = new Set<string>()
function furnitureOf(core: Core, x0: number, z0: number, wide: number): Answer['furniture'] {
  if (!core.bay_furniture || !core.bay_furniture_told) return undefined
  const size = levels()[0].size, out: NonNullable<Answer['furniture']> = []
  for (let tz = Math.floor(z0 / size); tz * size < z0 + wide; tz++) for (let tx = Math.floor(x0 / size); tx * size < x0 + wide; tx++) {
    const tile = `${tx}_${tz}`
    if (furnitureTold.has(tile)) continue
    furnitureTold.add(tile)
    const n = core.bay_furniture(tx * size, tz * size, size)
    if (n) out.push({ tile, words: wasmView(Int32Array, core.memory, core.bay_furniture_told(), n * 8).slice() })
  }
  return out.length ? out : undefined
}
let ready: Promise<Core> = watched(applyInit(open<Core>(new URL('./core.wasm', import.meta.url).href)))

/** Serializes incoming column asks in FIFO order so two concurrent `need()` calls never pin double the Bay packs in WASM linear memory (#544). */
let queue: Promise<void> = Promise.resolve()

/** Bounded fixed-arena staging buffers so per-sector allocations never pile up or force mid-drive worker recycling (#544, #1613, #1617). */
const MAX_SCRATCH_WORDS_DESKTOP = 262_144
const MAX_SCRATCH_WORDS_PHONE = 65_536
const FIXED_SCRATCH_WORDS_PHONE = 32_768
const FIXED_SCRATCH_WORDS_DESKTOP = 65_536
const IDLE_TRIM_MS = 1500
const PROACTIVE_TRIM_GROWTH_BYTES = 12 << 20
let scratch = new Uint32Array(0)
let touchedScratch = new Uint8Array(64)
let columnsSinceTrim = 0
let idleTrimTimer: ReturnType<typeof setTimeout> | null = null
const maxScratchWords = () => (workerTier === 2 ? MAX_SCRATCH_WORDS_PHONE : MAX_SCRATCH_WORDS_DESKTOP)
const fixedScratchWords = () => (workerTier === 2 ? FIXED_SCRATCH_WORDS_PHONE : FIXED_SCRATCH_WORDS_DESKTOP)
function trimArenaInPlace(core: Core, dropTiles: boolean): void {
  const cap = fixedScratchWords()
  if (scratch.length > cap) scratch = new Uint32Array(cap)
  if (dropTiles) bayMod.releaseMakerTiles?.(core)
  try { core.bay_trim_lean?.() } catch { /* ignore */ }
}
function scheduleLeanTrim() {
  if (workerTier !== 2) return
  if (idleTrimTimer !== null) clearTimeout(idleTrimTimer)
  const timer = idleTrimTimer = setTimeout(() => {
    // Serialize with every ask, including core swaps. A newer column may
    // have cancelled this timer while its callback waited in the FIFO.
    queue = queue.then(async () => {
      if (idleTrimTimer !== timer || workerTier !== 2) return
      idleTrimTimer = null
      const core = await ready
      scratch = new Uint32Array(0)
      bayMod.releaseMakerTiles?.(core)
      core.bay_trim_lean?.()
    }).catch(() => { /* best-effort idle reclamation, the next ask reports boot failure */ })
  }, IDLE_TRIM_MS)
}
function ensureScratch(need: number, used: number): Uint32Array<ArrayBuffer> {
  if (need <= scratch.length) return scratch
  let cap = Math.max(fixedScratchWords(), scratch.length)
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
      baseWasmBytes,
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

// Standalone, in the same FIFO as columns. The page owns residency, so a tile
// can be asked again after eviction without keeping another history on each maker.
async function handleTrees({ id, x, z, size }: TreeAsk, port: MessagePort): Promise<void> {
  const tag = { kind: 'trees', id } as const
  if (idleTrimTimer !== null) { clearTimeout(idleTrimTimer); idleTrimTimer = null }
  try {
    const core = await ready
    if (podiumOn || !core.bay_trees || !core.bay_trees_told) {
      port.postMessage({ ...tag, unavailable: true } satisfies TreeAnswer)
      return
    }
    if (!Number.isInteger(size) || size <= 0 || size > 8192) throw new RangeError('Invalid tree tile size')
    if (!await need(core, x, z, x + size, z + size, 1, 8000)) {
      port.postMessage({ ...tag, lacking: true } satisfies TreeAnswer)
      return
    }
    const count = core.bay_trees(x, z, size)
    const words = count > 0
      ? wasmView(Int32Array, core.memory, core.bay_trees_told(), count * TREE_STRIDE).slice()
      : new Int32Array(0)
    port.postMessage({ ...tag, words } satisfies TreeAnswer, [words.buffer])
  } catch (failed) {
    port.postMessage({ ...tag, failed: String(failed) } satisfies TreeAnswer)
  } finally {
    port.close()
    scheduleLeanTrim()
  }
}

// As the trees are: in the columns' FIFO, answered on the asker's own port.
async function handleFittings({ id, x, z, size }: FittingAsk, port: MessagePort): Promise<void> {
  const tag = { kind: 'fittings', id } as const
  if (idleTrimTimer !== null) { clearTimeout(idleTrimTimer); idleTrimTimer = null }
  try {
    const core = await ready
    if (podiumOn || !core.fittings || !core.fittings_told || !core.fittings_text || !core.fittings_text_len) {
      port.postMessage({ ...tag, unavailable: true } satisfies FittingAnswer)
      return
    }
    if (!Number.isInteger(size) || size <= 0 || size > 8192) throw new RangeError('Invalid fitting tile size')
    if (!await need(core, x, z, x + size, z + size, 1, 8000)) {
      port.postMessage({ ...tag, lacking: true } satisfies FittingAnswer)
      return
    }
    const count = core.fittings(x, z, size)
    let words = new Int32Array(0), text = new Uint8Array(0)
    // With none, the core's two pools still hold the last tile's.
    if (count > 0) {
      words = wasmView(Int32Array, core.memory, core.fittings_told(), count * FITTING_STRIDE).slice()
      const length = core.fittings_text_len()
      if (length > 0) text = wasmView(Uint8Array, core.memory, core.fittings_text(), length).slice()
    }
    port.postMessage({ ...tag, words, text } satisfies FittingAnswer, [words.buffer, text.buffer])
  } catch (failed) {
    port.postMessage({ ...tag, failed: String(failed) } satisfies FittingAnswer)
  } finally {
    port.close()
    scheduleLeanTrim()
  }
}

async function handle(data: WorkerAsk): Promise<void> {
  // Device tier budget (#544): enables `bay::reuse_packs(true)` and phone `FineBuf` trimming in sector makers.
  const tierMsg = (data as unknown as { tier?: number }).tier
  if (typeof tierMsg === 'number') {
    workerTier = tierMsg
    const core = await ready
    core.world_budget?.(workerTier, 4, 0, 0)
    core.bay_lean_recycle?.(workerTier === 2 ? 1 : 0)
    if (workerTier === 2 && scratch.length > MAX_SCRATCH_WORDS_PHONE) scratch = new Uint32Array(0)
    return
  }
  // Pure Studio Podium world mode (#630): flat studio floor + turntable, zero buildings/roads.
  const podium = (data as unknown as { podium?: boolean }).podium
  if (typeof podium === 'boolean') {
    podiumOn = podium
    const core = await ready
    core.world_podium?.(podiumOn ? 1 : 0)
    return
  }
  // The page has no shapes of its own for the street's furniture after all: it is drawn as its cells from here on.
  const asCells = (data as unknown as { furnitureAsCells?: boolean }).furnitureAsCells
  if (typeof asCells === 'boolean') {
    furnitureAsCells = asCells
    const core = await ready
    core.bay_furniture_drawn?.(furnitureAsCells || !furnitureAsked ? 1 : 0)
    return
  }
  const forgotten = (data as unknown as { furnitureForgotten?: string }).furnitureForgotten
  if (forgotten !== undefined) { furnitureTold.delete(forgotten); return }
  // Live rules reload (#2580): updates the worker core's place rules / HSE1 houses / ARC1 traits / HTUN tuning in place.
  const rulesMsg = (data as unknown as { rules?: ArrayBuffer }).rules
  if (rulesMsg instanceof ArrayBuffer) {
    const core = await ready
    if (core.bay_room && core.world_rules_load) {
      const bytes = new Uint8Array(rulesMsg)
      const at = core.bay_room(bytes.byteLength)
      if (at) {
        wasmView(Uint8Array, core.memory, at, bytes.byteLength).set(bytes)
        if (core.world_rules_load() < 0) console.warn('worker: live place rules pack rejected by core')
        else furnitureTold.clear()
      }
    }
    return
  }
  // In-place scratch & lean-tile trim requested by World when approaching soft Wasm headroom mid-drive (#1617).
  const trimMsg = (data as unknown as { trim?: boolean }).trim
  if (trimMsg === true) {
    const core = await ready
    trimArenaInPlace(core, workerTier === 2)
    return
  }
  // The core built again (#264, world.ts `recore`): what is asked for from here on is made by the new one.
  const recoreMsg = data as unknown as { core?: string; module?: WebAssembly.Module }
  if (recoreMsg.core || recoreMsg.module) {
    const prev = ready
    const next = recoreMsg.module
      ? open<Core>(recoreMsg.core ?? '', { module: recoreMsg.module })
      : open<Core>(recoreMsg.core!, { fresh: true })
    ready = watched(applyInit(next))
    void prev.then((c) => dropped(c), () => {})
    return
  }
  if ('kind' in data) {
    if (data.kind === 'trees') await handleTrees(data, data.reply)
    else if (data.kind === 'fittings') await handleFittings(data, data.reply)
    else await handlePillars(data)
    return
  }
  const ask = data, t0 = performance.now()
  if (idleTrimTimer !== null) { clearTimeout(idleTrimTimer); idleTrimTimer = null }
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
    let lacking = false, furniture: Answer['furniture']
    if (!podiumOn) { const wide = SIDE << lod, x0 = (ask.sx >> finer) * wide, z0 = (ask.sz >> finer) * wide; lacking = !(await need(core, x0, z0, x0 + wide, z0 + wide, 1 << lod, 8000)); if (furnitureAsked && !lacking && lod <= 3) furniture = furnitureOf(core, x0, z0, wide) }
    const spanAt = core.sector_span(ask.sx >> finer, ask.sz >> finer, lod)
    const span = wasmView(Int32Array, core.memory, spanAt, 2)
    const lo = span[0] << finer, hi = ((span[1] + 1) << finer) - 1
    const count = ask.y1 - ask.y0 + 1, sizes = new Uint32Array(count)
    let total = 0, refused = 0
    core.fine_cells(ask.bricks ? 1 : 0)
    core.house_quarters(ask.houseQuarters ?? 2)
    // Check which sectors in `y0..y1` are touched by any edit before touching WASM edit scratch (#544):
    // untouched vertical spans skip copying edits into `edits_room`, and `edits_room(0)` reclaims scratch on exit.
    if (touchedScratch.length < count) touchedScratch = new Uint8Array(count)
    const touched = touchedScratch
    let anyTouched = false
    for (let i = 0; i < count; i++) {
      touched[i] = 0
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
    let words: Uint32Array<ArrayBuffer>
    try {
      if (loadEdits) {
        // The column's edits are told to the core once: it keeps them for every sector asked of it after.
        const roomAt = core.edits_room(ask.edits.length)
        wasmView(Int32Array, core.memory, roomAt, ask.edits.length).set(ask.edits)
      } else {
        core.edits_room(0)
      }
      for (let i = 0; i < count; i++) {
        const sy = ask.y0 + i
        if (!touched[i] && sy > hi) continue
        if (!touched[i] && sy < lo) { sizes[i] = 1; ensureScratch(total + 1, total)[total++] = EARTH; continue }
        const n = ask.paged ? core.paged_make_sector(ask.sx, sy, ask.sz, ask.level, fine)
          : finer ? core.make_finer(ask.sx, sy, ask.sz, finer)
          : core.make_sector(ask.sx, sy, ask.sz, lod)
        if (n < 0) throw new Error('Could not encode paged sector')
        sizes[i] = n
        if (!finer) refused += core.fine_refused()
        if (n) {
          const wordsAt = ask.paged ? core.paged_packet() : core.tree_words()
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
      if (scratch.length > maxScratchWords()) scratch = new Uint32Array(fixedScratchWords())
      // Proactively trim lean Rust scratch arenas mid-drive every 16 columns (or when dynamic Wasm growth
      // exceeds 12 MiB above base) so fixed arenas stay bounded without mid-drive worker recycling (#1617).
      columnsSinceTrim++
      const dynGrowth = baseWasmBytes > 0 ? core.memory.buffer.byteLength - baseWasmBytes : 0
      if (workerTier === 2 && (columnsSinceTrim >= 16 || dynGrowth >= PROACTIVE_TRIM_GROWTH_BYTES)) {
        columnsSinceTrim = 0
        try { core.bay_trim_lean?.() } catch {}
      }
    }
    const pillarResults = ask.pillars?.length ? ask.pillars.map((cmd) => executePillarCommand(core, cmd)) : undefined
    const pillarEvents = ask.drainPillars ? drainPillarEvents(core) : undefined
    const answer: Answer = {
      id: ask.id, level: ask.level, sx: ask.sx, sz: ask.sz, y0: ask.y0, sizes, words, ms: performance.now() - t0, refused, wasmBytes: core.memory.buffer.byteLength, baseWasmBytes,
      ...(lacking ? { lacking: true } : {}),
      ...(pillarResults ? { pillarResults } : {}),
      ...(pillarEvents ? { pillarEvents } : {}),
      ...(furniture ? { furniture } : {}),
    }
    const transfer: Transferable[] = [sizes.buffer, words.buffer]
    if (furniture) {
      for (let fi = 0; fi < furniture.length; fi++) transfer.push(furniture[fi].words.buffer)
    }
    ;(self as unknown as Worker).postMessage(answer, transfer)
  } catch (failed) {
    const sizes = new Uint32Array(0), words = new Uint32Array(0)
    const stack = failed instanceof Error && failed.stack ? failed.stack.slice(0, 2048) : undefined
    const answer: Answer = { id: ask.id, level: ask.level, sx: ask.sx, sz: ask.sz, y0: ask.y0, sizes, words, ms: performance.now() - t0, refused: 0, failed: String(failed), ...(stack ? { stack } : {}) }
    ;(self as unknown as Worker).postMessage(answer, [sizes.buffer, words.buffer])
  } finally {
    // Free transferred edit/height buffers synchronously so tiny-heap workers never accumulate dead V8 backing (#544).
    releaseBuffer(ask.edits?.buffer)
    releaseBuffer(ask.heights?.buffer)
    scheduleLeanTrim()
  }
}

self.onmessage = (e: MessageEvent<WorkerAsk>) => {
  const next = queue.then(() => handle(e.data))
  queue = next.catch(() => {})
  return next
}
