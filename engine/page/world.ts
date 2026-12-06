// The world as the GPU holds it (#140). Round the camera lie boxes of sectors one inside the
// next: the innermost of the finest cells, each further one of cells twice as big covering
// twice as far. A box is a fixed number of slots; a sector's slot is its place in the world
// wrapped round the box, so moving the camera makes and drops sectors at the edges and moves
// nothing. Workers make the sectors; this file decides which, keeps their trees in one pool of
// words, and tells the shader which part of each box is whole enough to march.
import { streamForColumn, type Edit } from './edits.ts'
import { mark, BOX_SHIFT, POOL_EVICT, TILE_SWAP } from './pace-probe.ts'
import { streamAhead, streamAsk, streamMoved, streamOn, streamTake, streamUpdate } from './stream-probe.ts'
import { createVelocityTracker, lookahead, type LookaheadParams } from './perf-mode.ts'
import { releaseBuffer } from './wasm.ts'
import type { Answer, Ask, DrainedPillarEvents, PillarAnswer, PillarAsk, PillarCommand, WorkerAnswer } from './worker.ts'
import {
  cableKindToCode,
  type CableChainPartSpec,
  type CableSnapRecord,
  type EqsCandidateRecord,
  type PancakeEventRecord,
  type SightSampleRecord,
  type SteamEventRecord,
  type StressCreakRecord,
  type ThrusterPartSpec,
} from './contraptions.ts'
import { BAY, end, lookaheadOf, share, silent, TIER } from './bay.ts'
import { rehireDelay } from './worker-recovery.ts'

export const SIDE = 64
const UNIFORM = 0x80000000
/** A slot: nothing wanted yet, asked for but not sent, being made, made, made but changed since (wanted again), changed and being made again. */
const MISSING = 0, QUEUED = 1, FLYING = 2, READY = 3, STALE = 4, STALE_FLYING = 5
/**
 * The longest a column that keeps failing (`{ failed }`) waits before it is asked again, ms (#330). It is waited for
 * 1, 2, 4, 8, 16 s and then this, for as long as it fails, never given up: out of memory is the commonest failure,
 * and a fresh worker often makes it. One given up on was a hole in the city and a world never whole.
 */
const MOST_HOLD_OFF = 30_000
/** A column's key in the maps of what to hold off and retry: a number, so a replan makes no string for each column. */
/**
 * How far a column is for asking, in its box's sectors (#704): the nearer of its distance from the eye (`ex, ez`) and
 * from where the eye is heading (`lx, lz`: the eye shifted along its velocity, held inside the box). `cx, cz` is the
 * column's middle, all in cells. A box that moves gains a whole face of columns at once; when the makers cannot make
 * them all before the eye is there (on Course 1 a metre of travel asks for about nine columns, at about 13 ms each),
 * the ones the eye is heading for are asked first, so the road ahead is whole while the face's far corners wait. With no lead
 * (`lx = ex, lz = ez`: standing, walking, or `leadAsks` off) it is the distance from the eye, as it was.
 */
export function askAway(cx: number, cz: number, ex: number, ez: number, lx: number, lz: number, size: number): number {
  const d = Math.hypot(cx - ex, cz - ez), a = Math.hypot(cx - lx, cz - lz)
  return (a < d ? a : d) / size
}

export const columnKey = (level: number, sx: number, sz: number) => level * 4294967296 + (sx & 0xffff) * 65536 + (sz & 0xffff)

export interface WorldOptions {
  /** Sectors a side of every box: across, up, deep. Multiples of 4. */
  grid: readonly [number, number, number]
  levels: number
  /** How many words of trees the GPU keeps. */
  poolWords: number
  /** Surveyed facades can run diagonally across the cell grid. */
  surveyedWalls?: boolean
  workers: number
  /** How many times finer than the core's own the finest cells here are (#259, an experiment; worker.ts). */
  fine?: number
  /** Whether cells may hold cells a quarter their size (#259, an experiment): the marcher then walks them (march.ts BLOCK). */
  bricks?: boolean
  /** With `bricks`, unless `finesun=0`: the sun's maps say where a cell of finer cells is, so that its shadow is asked of the world at its own grain (march.ts `sunlitText`). */
  fineSun?: boolean
  /** Not yet `bricks`, and to become so by itself when the first edit of finer cells comes (#372): `fineSun` is then set to this. A world with nothing finer in it pays nothing for the switch. */
  bricksLater?: { fineSun: boolean }
  /** Edits, one after another, as one edit of rows that leaves the column from x0, z0 to x1, z1 the same in the copy `lod` times coarser when put after their balls and blasts (the core's `merge_rows`). */
  merge(edits: readonly Edit[], lod: number, x0: number, x1: number, z0: number, z1: number): Edit
  /** Maximum total `Edit.words` byte budget kept in `World.edits` before retiring oldest distant `Runs`/`Rows` edits (#544). Defaults to 6 MiB on phone, Infinity otherwise. */
  maxEditsBytes?: number
  /** Maximum total cached `Edit.words` bytes kept across non-null `World.reach` column caches before LRU eviction to `null` (#544). Defaults to 6 MiB on phone, 64 MiB otherwise. */
  maxReachBytes?: number
  /** Maximum WASM linear memory (bytes) a maker worker may reach before lossless idle retirement & replacement (#544). Defaults to 64 MiB on phone, Infinity otherwise. */
  maxWorkerWasmBytes?: number
  /** Minimum ms between lossless maker worker recycles (#544). Defaults to 15_000 ms. */
  recycleCooldownMs?: number
  /** Pure Studio Podium world mode (#630): flat floor + turntable with zero buildings/roads. */
  podium?: boolean
}

/** A run of the pool that is free. */
interface Run { at: number; size: number }

/** The pool of words every sector's tree lives in: best fit, neighbours joined when freed. */
export class Pool {
  private free: Run[]
  capacity: number
  used = 0
  constructor(words: number) {
    this.capacity = Math.max(0, words - 64)
    this.free = this.capacity > 0 ? [{ at: 64, size: this.capacity }] : []
  }
  /** One past the last word held: what the pool must keep to keep everything it holds (#708, World `fit`). */
  end(): number {
    const last = this.free.at(-1), top = this.capacity + 64
    return last && last.at + last.size === top ? last.at : top
  }
  /** Makes the pool `words` long (a multiple of 64, never below `end()`), by growing or cutting its free end. */
  resize(words: number) {
    if (words % 64 || words < this.end()) throw new Error(`a pool of ${words} words cannot keep the ${this.end()} it holds`)
    const top = this.capacity + 64, last = this.free.at(-1)
    if (last && last.at + last.size === top) last.size += words - top
    else if (words > top) this.free.push({ at: top, size: words - top })
    if (this.free.at(-1)?.size === 0) this.free.pop()
    this.capacity = words - 64
  }
  /** Number of free runs currently tracked (diagnostic for fragmentation). */
  get runs(): number { return this.free.length }
  /** Total free words across all runs. */
  freeWords(): number { return this.capacity - this.used }
  /** Size of the largest contiguous free run, in words. */
  largestFree(): number {
    let best = 0
    for (let i = 0; i < this.free.length; i++) if (this.free[i].size > best) best = this.free[i].size
    return best
  }
  /** Current sorted free runs (read-only view for coalescing eviction planning). */
  freeRuns(): readonly Run[] { return this.free }
  /** Room for `size` words (best fit to curb external fragmentation), or -1. */
  take(size: number): number {
    size = (size + 63) & ~63
    let bestIdx = -1, bestSize = Infinity
    for (let i = 0; i < this.free.length; i++) {
      const run = this.free[i]
      if (run.size < size) continue
      if (run.size === size) { bestIdx = i; break }
      if (run.size < bestSize) { bestSize = run.size; bestIdx = i }
    }
    if (bestIdx < 0) return -1
    const run = this.free[bestIdx], at = run.at
    if (run.size === size) this.free.splice(bestIdx, 1)
    else { run.at += size; run.size -= size }
    this.used += size
    return at
  }
  /** Size of the contiguous free run formed if `[at, at + aligned(oldSize))` were freed right now, without mutating. */
  coalescedSize(at: number, oldSize: number): number {
    const aligned = (oldSize + 63) & ~63
    let lo = 0, hi = this.free.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.free[mid].at < at) lo = mid + 1
      else hi = mid
    }
    let span = aligned
    const before = this.free[lo - 1], next = this.free[lo]
    if (before && before.at + before.size === at) span += before.size
    if (next && at + aligned === next.at) span += next.size
    return span
  }
  /** Whether freeing `[at, at + aligned(oldSize))` would create a contiguous run of at least `size` words. */
  canTakeAfterGiving(size: number, at: number, oldSize: number): boolean {
    const need = (size + 63) & ~63
    return this.coalescedSize(at, oldSize) >= need
  }
  give(at: number, size: number) {
    size = (size + 63) & ~63
    this.used -= size
    let lo = 0, hi = this.free.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.free[mid].at < at) lo = mid + 1
      else hi = mid
    }
    this.free.splice(lo, 0, { at, size })
    const here = this.free[lo], next = this.free[lo + 1], before = this.free[lo - 1]
    if (next && here.at + here.size === next.at) { here.size += next.size; this.free.splice(lo + 1, 1) }
    if (before && before.at + before.size === here.at) { before.size += here.size; this.free.splice(lo, 1) }
  }
}

class Level {
  /** The box's low corner, in this level's sectors. */
  origin: [number, number, number] = [NaN, NaN, NaN]
  state: Uint8Array
  /** Which sector each slot holds: three numbers a slot. */
  key: Int32Array
  /** Where each slot's tree is in the pool and how long, or -1. */
  at: Int32Array
  size: Int32Array
  /** The number of the ask each slot was last sent to be made by: an answer to an older one is not taken. */
  asked: Int32Array
  /** How high each slot's contents reach in its sector, in cells: 0 for air, 64 for a full one. */
  high: Uint8Array
  /**
   * What the shader reads: a word a slot (0 air, the top bit and a kind for all one kind, else where its tree is),
   * then two words of mask for each 4 x 4 x 4 slots, then how high the contents of each column of slots reach
   * (in this level's cells, from the world's zero), then the same for each 4 x 4 columns.
   */
  top: Uint32Array<ArrayBuffer>
  dirty = true
  /** Whether this level's cached slot/word stats need recomputing (#330). */
  statsDirty = true
  ready = 0
  wanted: number
  flying = 0
  stale = 0
  words = 0
  isWhole = false
  /** The height nothing in the box stands above, in the finest cells: a ray over it and rising has nothing more to meet here. */
  roof = -1e9
  /** The same for each quarter of the box round the eye's own sector (which is in all four): -x -z, +x -z, -x +z, +x +z. */
  roofs = [-1e9, -1e9, -1e9, -1e9]
  /** The part of the box that is whole: low and high corners in this level's sectors (high exclusive). Empty when low equals high. */
  whole: { low: [number, number, number]; high: [number, number, number] } = { low: [0, 0, 0], high: [0, 0, 0] }
  readonly index: number
  readonly grid: readonly [number, number, number]
  constructor(index: number, grid: readonly [number, number, number]) {
    this.index = index
    this.grid = grid
    const slots = grid[0] * grid[1] * grid[2]
    this.wanted = slots
    this.state = new Uint8Array(slots)
    this.key = new Int32Array(slots * 3)
    this.at = new Int32Array(slots).fill(-1)
    this.size = new Int32Array(slots)
    this.asked = new Int32Array(slots)
    this.high = new Uint8Array(slots)
    this.top = new Uint32Array(slots + (slots / 64) * 2 + grid[0] * grid[2] + (grid[0] * grid[2]) / 16)
  }
  slot(sx: number, sy: number, sz: number): number {
    const [gx, gy, gz] = this.grid
    return mod(sx, gx) + gx * (mod(sz, gz) + gz * mod(sy, gy))
  }
  holds(sx: number, sy: number, sz: number): boolean {
    const o = this.origin, g = this.grid
    return sx >= o[0] && sx < o[0] + g[0] && sy >= o[1] && sy < o[1] + g[1] && sz >= o[2] && sz < o[2] + g[2]
  }
  /** Sets what the shader reads for a slot, and how high its contents reach in it. */
  show(slot: number, word: number, high: number) {
    const [gx, gy, gz] = this.grid, slots = gx * gy * gz
    this.top[slot] = word
    this.high[slot] = high
    const wx = slot % gx, wz = Math.floor(slot / gx) % gz, wy = Math.floor(slot / (gx * gz))
    const mask = slots + 2 * ((wx >> 2) + (gx >> 2) * ((wz >> 2) + (gz >> 2) * (wy >> 2)))
    const bit = (wx & 3) + 4 * (wz & 3) + 16 * (wy & 3)
    if (word) this.top[mask + (bit >> 5)] |= 1 << (bit & 31)
    else this.top[mask + (bit >> 5)] &= ~(1 << (bit & 31))
    this.dirty = true
  }
}

const mod = (a: number, n: number) => ((a % n) + n) % n
/** One number for a column of sectors. */
const column = (sx: number, sz: number) => (sx + 0x200000) * 0x400000 + (sz + 0x200000)

/** Structured reason for the most recent sector-maker loss (#392). */
export interface MakerFailure {
  cause: 'failed' | 'error' | 'stalled' | 'silent'
  message: string
  stack?: string
  level?: number
  sx?: number
  sz?: number
}

export interface WorldStats {
  ready: number
  wanted: number
  /** Sectors shown as they were while they are made again after an edit. */
  stale: number
  flying: number
  poolUsed: number
  poolWords: number
  made: number
  makeMs: number
  full: number
  /** How many times a sector made here refused an edit of finer cells whole (#259): the switch is off, or the sector's limits (the core's scratch.rs). The edit is still in the list, and other sectors may show it. */
  refused: number
  /** Makers of sectors that failed and were hired again (#450). */
  crashed: number
  /** Cause, message, optional stack and column of the latest maker loss (#392). */
  lastFailure: MakerFailure | null
  /** Columns made while a tile they need had not come: each is made again later. */
  lacking: number
  wholeLevels: number
  /** For each box: sectors made, the workers' time making them (ms), and the words of trees it now keeps. */
  boxes: { made: number; ms: number; words: number }[]
}

/** Whether an edit's numbers hold rows of finer cells (tags 3 and 4) anywhere among them: one edit may be balls and rows one after another (edits.ts). */
function holdsFiner(words: Int32Array): boolean {
  for (let i = 0; i < words.length;) {
    if (words[i] === 3 || words[i] === 4) return true
    if (words[i] === 0) i += 6
    else if (words[i] === 5 && i + 1 < words.length && words[i + 1] >= 0) i += 2 + words[i + 1] * 7
    else if (i + 1 < words.length && words[i + 1] >= 0) i += 2 + words[i + 1] * 5
    else return false
  }
  return false
}

/** A maker of sectors as the world keeps it: how many asks it has in hand, which, when each was sent, its last reported WASM bytes, whether it is draining to recycle, and how to let it go. */
interface Maker { worker: Worker; busy: number; asked: Set<number>; askedAt: Map<number, number>; askedInfo: Map<number, { level: number; sx: number; sz: number }>; pillarIds: Set<number>; wasmBytes: number; retiring: boolean; lose: (failure?: MakerFailure, wait?: number) => void }

/** Shared zero-run words buffer replacing pruned distant `Runs`/`Rows` edits on phone while preserving each tombstone's `box` so `world.swap([])` and `sun.spoil()` still invalidate every resident GPU sector and shadow tile (#544). */
const PRUNED_WORDS = Int32Array.of(2, 0)

/** Synthesized `Edit`s created by `tidy()`/`merge()` (not shared by reference with `this.edits`): only these own extra `ArrayBuffer` memory in `World.reach` (#544). */
const mergedEdits = new WeakSet<Edit>()

const ownedReachBytes = (list: readonly Edit[]): number => {
  let n = 0
  for (let i = 0; i < list.length; i++) if (mergedEdits.has(list[i])) n += list[i].words.byteLength
  return n
}

/** Synchronously detaches exclusively-owned `tidy()` merged edit `ArrayBuffer`s dropped from `World.reach` (#544). */
const releaseMerged = (list: readonly Edit[] | null | undefined, keep?: Set<Edit>): void => {
  if (!list) return
  for (let i = 0; i < list.length; i++) {
    const e = list[i]
    if (mergedEdits.has(e) && !keep?.has(e)) {
      mergedEdits.delete(e)
      releaseBuffer(e.words.buffer)
    }
  }
}

export class World {
  levels: Level[]
  pool: Pool
  poolBuffer: GPUBuffer
  topBuffer: GPUBuffer
  /** Words a level takes in the top buffer. */
  readonly stride: number
  private workers: Maker[] = []
  private asks: { level: number; sx: number; sz: number; y0: number; y1: number; rank: number }[] = []
  private nextId = 1
  private nextPillarId = 1
  private pillarPending = new Map<number, { resolve: (reply: PillarAnswer) => void; reject: (err: Error) => void }>()
  /** Optional callback receiving drained systemic physics & chemistry events from workers (#601). */
  onPillarEvents: ((events: DrainedPillarEvents) => void) | null = null
  private edits: Edit[] = []
  private editsBytes = 0
  /**
   * For each box, the edits that reach each column of its sectors, in order: a column made again is told only of those.
   * Out-of-box or LRU-evicted columns drop their cached/merged `Edit[]` arrays to a `null` sentinel and reconstruct
   * lazily from `this.edits` if visited again (#544). Map iteration order tracks LRU recency within each level.
   */
  private reach: Map<number, Edit[] | null>[] = []
  private reachSizes: Map<number, number>[] = []
  private reachBytes = 0
  private lastEye: [number, number, number] | null = null
  private lastRecycleAt = -Infinity
  private readonly maxEditsBytes: number
  private readonly maxReachBytes: number
  private readonly maxWorkerWasmBytes: number
  private readonly recycleCooldownMs: number
  private plan = true
  /**
   * Whether asks lead the eye along its velocity (`askAway`, #704), by the far model's own rule (perf-mode.ts
   * `lookahead`, #651). Off unless asked for (`?nearlead=1`): the order is then by distance from the eye alone. It
   * changes nothing until the makers are past their reach, which no race reaches yet.
   */
  leadAsks = false
  /**
   * Whether a maker is asked for its next column as it answers (#704), not only once a frame in `update`. Off unless
   * asked for (`?asknow=1`): asks then leave once a drawn frame. On, the makers took twice the columns a second at
   * 80 m/s (591 against 296) and the finest box was whole 42 m ahead of the eye where it had been 8 m; and more
   * frames were late at every speed (21 against 13 at 80 m/s, 39 against 28 at 40, 64 against 45 at 20, one run
   * each). Until that is understood it stays a switch. On, a column's edits are merged (`tidy`, up to 60 ms) in the
   * maker's message handler instead of in the frame, and the planned columns go on being handed out while the frame
   * loop is paused or the tab hidden (the plan is finite: it ends).
   */
  askOnAnswer = false
  /** The lead's seconds and its most, metres: the tier's (bay.ts `lookaheadOf`), as the far model's. */
  leadParams: LookaheadParams = lookaheadOf(TIER)
  private readonly eyeTracker = createVelocityTracker()
  /** The lead as of the last update, cells (0, 0: none). */
  private leadX = 0
  private leadZ = 0
  /** The boxes that moved in the last update. */
  moved: number[] = []
  stats: WorldStats
  private device: GPUDevice
  readonly options: WorldOptions

  constructor(device: GPUDevice, options: WorldOptions) {
    this.device = device
    this.options = options
    this.maxEditsBytes = options.maxEditsBytes ?? (TIER === 'phone' ? 3 << 20 : Infinity)
    this.maxReachBytes = options.maxReachBytes ?? (TIER === 'phone' ? 4 << 20 : 64 << 20)
    this.maxWorkerWasmBytes = options.maxWorkerWasmBytes ?? (TIER === 'phone' ? 50 << 20 : Infinity)
    this.recycleCooldownMs = options.recycleCooldownMs ?? 20_000
    const { grid, levels, poolWords } = options
    if (grid.some((g) => g < 4 || (g & (g - 1)))) throw new Error('a box is 4, 8, 16 or 32 sectors a side')
    this.levels = Array.from({ length: levels }, (_, i) => new Level(i, grid))
    this.stride = this.levels[0].top.length
    this.pool = new Pool(poolWords)
    this.poolBuffer = device.createBuffer({ label: 'trees', size: poolWords * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
    this.topBuffer = device.createBuffer({ label: 'boxes', size: this.stride * levels * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    this.stats = { ready: 0, wanted: 0, stale: 0, flying: 0, poolUsed: 0, poolWords, made: 0, makeMs: 0, full: 0, refused: 0, wholeLevels: 0, crashed: 0, lastFailure: null, lacking: 0, boxes: Array.from({ length: levels }, () => ({ made: 0, ms: 0, words: 0 })) }
    this.podium = !!options.podium
    for (let i = 0; i < options.workers; i++) this.workers.push(this.hire())
  }

  /** A maker of sectors (worker.ts). One that fails is let go and another hired: what it was making is asked again. */
  private hire(): Maker {
    const worker = share(new Worker(new URL(`./worker.ts${BAY}`, import.meta.url), { type: 'module' }))
    const slot: Maker = { worker, busy: 0, asked: new Set<number>(), askedAt: new Map<number, number>(), askedInfo: new Map(), pillarIds: new Set<number>(), wasmBytes: 0, retiring: false, lose: () => {} }
    if (this.core) worker.postMessage({ core: this.core })
    if (this.podium) worker.postMessage({ podium: true })
    const isPillarAnswer = (msg: WorkerAnswer): msg is PillarAnswer => 'kind' in msg && msg.kind === 'pillars'
    worker.onmessage = (e: MessageEvent<WorkerAnswer>) => {
      const began = streamOn() ? performance.now() : 0
      if (isPillarAnswer(e.data)) {
        const reply = e.data
        slot.pillarIds.delete(reply.id)
        if (typeof reply.wasmBytes === 'number') slot.wasmBytes = reply.wasmBytes
        const pending = this.pillarPending.get(reply.id)
        if (pending) {
          this.pillarPending.delete(reply.id)
          if (reply.failed) pending.reject(new Error(reply.failed))
          else {
            if (this.onPillarEvents) this.onPillarEvents(reply.events)
            pending.resolve(reply)
          }
        }
        return
      }
      const msg = e.data
      if (msg.failed) {
        this.holdColumn(msg)
        if (this.core && ++this.coreFails >= 3) {
          const droppedUrl = this.core
          this.core = null
          this.coreReverted = true
          this.onCoreReverted?.({ url: droppedUrl, failures: this.coreFails, message: String(msg.failed) })
        }
        lose({
          cause: 'failed',
          message: String(msg.failed).slice(0, 400),
          ...(msg.stack ? { stack: String(msg.stack).slice(0, 2048) } : {}),
          level: msg.level,
          sx: msg.sx,
          sz: msg.sz,
        })
        return
      }
      if (typeof msg.wasmBytes === 'number') slot.wasmBytes = msg.wasmBytes
      slot.busy = Math.max(0, slot.busy - 1)
      slot.asked.delete(msg.id)
      slot.askedAt.delete(msg.id)
      slot.askedInfo.delete(msg.id)
      try {
        this.take(msg)
      } finally {
        releaseBuffer(msg.words?.buffer)
        releaseBuffer(msg.sizes?.buffer)
      }
      // With `askOnAnswer`, the maker that answered is asked for its next column now, not at the next frame's `update`
      // (#704): asked once a frame, a maker that makes a column in 13 ms stands idle for the rest of a 33 ms frame, and
      // at 40 m/s the stream falls behind with half its makers idle.
      if (this.askOnAnswer && this.asks.length && !this.resting) {
        this.send()
        // What this send spent on columns' edits is this interval's, said now (said at the next `update` it landed a row late).
        if (began && (this.sentReachMs > 0 || this.sentTidyMs > 0)) { streamUpdate(0, 0, 0, 0, this.sentReachMs, this.sentTidyMs); this.sentReachMs = 0; this.sentTidyMs = 0 }
      }
      if (began) streamTake(performance.now() - began, this.tookWords, this.tookEvicts, this.tookFlushes, msg.ms)
      // Wasm linear memory can only grow; once a maker crosses its tier ceiling, drain in-flight asks and recycle it
      // cleanly with zero lost asks and without incrementing `stats.crashed` (#544).
      const recycleNow = performance.now()
      if (!slot.retiring && slot.wasmBytes > this.maxWorkerWasmBytes && recycleNow - this.lastRecycleAt >= this.recycleCooldownMs) {
        slot.retiring = true
        this.lastRecycleAt = recycleNow
      }
      if (slot.retiring && slot.busy === 0 && slot.pillarIds.size === 0) {
        this.recycle(slot)
      }
    }
    worker.onerror = (e) => {
      e.preventDefault()
      if (!this.workers.includes(slot)) return
      // A worker lost to an error (#392: a script that will not load, a core that will not open) holds off what it was
      // making, and one lost after another with no answer between is hired again later each time, 30 s apart at most:
      // a broken worker was a new one every frame, even with nothing asked of it.
      for (const info of slot.askedInfo.values()) this.holdColumn(info)
      const firstInfo = slot.askedInfo.values().next().value
      lose({
        cause: 'error',
        message: (e.message || 'worker error').slice(0, 400),
        ...(firstInfo ?? {}),
      }, rehireDelay(++this.errorLosses))
    }
    /** Let go, and another hired in its place, at once or after `wait` ms (`update` hires it then). */
    const lose = (slot.lose = (failure?: MakerFailure, wait = 0) => {
      if (!this.workers.includes(slot)) return
      worker.terminate()
      if (slot.pillarIds.size) {
        const msg = failure ? `worker lost (${failure.cause}): ${failure.message}` : 'worker terminated'
        for (const pid of slot.pillarIds) {
          const pending = this.pillarPending.get(pid)
          if (pending) {
            this.pillarPending.delete(pid)
            pending.reject(new Error(msg))
          }
        }
        slot.pillarIds.clear()
      }
      this.stats.crashed++
      if (failure) this.stats.lastFailure = failure
      const lost = slot.asked
      const at = this.workers.indexOf(slot)
      if (wait > 0) { this.workers.splice(at, 1); this.rehires.push(performance.now() + wait) }
      else this.workers[at] = this.hire()
      for (const level of this.levels) for (let i = 0; i < level.state.length; i++) {
        if (!lost.has(level.asked[i])) continue
        if (level.state[i] === FLYING) { level.state[i] = MISSING; level.statsDirty = true }
        else if (level.state[i] === STALE_FLYING) { level.state[i] = STALE; level.statsDirty = true }
      }
      this.plan = true
    })
    return slot
  }

  /** Cleanly terminates an idle maker worker whose Wasm linear memory exceeded `maxWorkerWasmBytes` and hires a fresh replacement (#544). */
  private recycle(slot: Maker) {
    const at = this.workers.indexOf(slot)
    if (at < 0) return
    this.lastRecycleAt = performance.now()
    slot.worker.terminate()
    this.workers[at] = this.hire()
    this.plan = true
  }
  /** Resets in-flight column ask timestamps after a tab resume or system sleep so healthy workers are not falsely killed (#330). */
  resetWatchdog(now = performance.now()) {
    for (const w of this.workers) {
      for (const id of w.askedAt.keys()) w.askedAt.set(id, now)
    }
  }
  /** How long a maker may say nothing, not even to the page's pings (bay.ts `share`), before it is taken for gone, ms. */
  patience = 10_000
  /** First level past the far reach. Its cells and coarser ones stream after the near columns. */
  farFrom = Infinity
  /** True when surveyed far-model ground owns `[x0..x1, z0..z1]` with no failed fetch or overflow edit, so coarse columns past `farFrom` with no edits need not stream redundant tiles until `refreshFar` falls back. */
  farCovered: ((x0: number, z0: number, x1: number, z1: number) => boolean) | null = null
  /**
   * True for a column box (the world's cells) no picture of this page will see, so it is never made: set only where the
   * eye stands still (#708, the landing: landing-view.ts). Such a column is held as empty, as one the far model covers.
   */
  unseen: ((x0: number, z0: number, x1: number, z1: number) => boolean) | null = null
  /**
   * How many of the finest cells (a sector's, the eye's) lie along one of the world's (an edit's box, the far model's,
   * `merge`'s): 1, 2 or 4 with `fine` 0, 1 or 2 (#397).
   */
  private get fineScale() { return 1 << (this.options.fine ?? 0) }
  /** Re-queue coarse columns past `farFrom` overlapping `[x0..x1, z0..z1]` (the world's cells) when far-model ground falls back to cells (e.g. after a 404 or overflow edit). */
  refreshFar(x0: number, z0: number, x1: number, z1: number) {
    const f = this.fineScale
    x0 *= f; z0 *= f; x1 *= f; z1 *= f
    for (const level of this.levels) {
      if (level.index < this.farFrom) continue
      const size = SIDE << level.index, g = level.grid, o = level.origin
      const sx0 = Math.max(o[0], Math.floor(x0 / size)), sx1 = Math.min(o[0] + g[0] - 1, Math.floor((x1 - 1) / size))
      const sz0 = Math.max(o[2], Math.floor(z0 / size)), sz1 = Math.min(o[2] + g[2] - 1, Math.floor((z1 - 1) / size))
      for (let sz = sz0; sz <= sz1; sz++) for (let sx = sx0; sx <= sx1; sx++) {
        for (let sy = o[1]; sy < o[1] + g[1]; sy++) {
          const slot = level.slot(sx, sy, sz)
          if (level.state[slot] === READY) { level.state[slot] = STALE; level.statsDirty = true; this.plan = true }
        }
      }
    }
  }
  /** The core the workers were last told to use (`recore`), for one hired after. */
  private core: string | null = null
  /** Pure Studio Podium world mode (#630): forwarded to newly hired workers and toggled via `setPodium`. */
  private podium = false
  /** Consecutive `{ failed }` responses while `this.core` is active: caps bad-URL respawn churn (#330). */
  private coreFails = 0
  /** True once a hot-swapped `recore()` URL was dropped after repeated maker failures (#391). */
  coreReverted = false
  /** Optional trace hook called when a hot-swapped core URL is reverted to stock `core.wasm` (#391). */
  onCoreReverted?: (info: { url: string; failures: number; message: string }) => void
  /** Columns made while a tile they need had not come (#450): made again when due, a little later each time. */
  private again: { level: number; sx: number; sz: number; y0: number; y1: number; id: number; due: number }[] = []
  private tries = new Map<number, number>()
  /** Per-column `{ failed }` retry counts and backoff timestamps (`Infinity` once capped, #330). */
  private failTries = new Map<number, number>()
  private holdOff = new Map<number, number>()
  /** A column whose making failed, or was lost with its worker (#392): held off 1, 2, 4, 8, 16 s, then 30 s, for as long as it goes on. */
  private holdColumn(c: { level: number; sx: number; sz: number }) {
    const key = columnKey(c.level, c.sx, c.sz)
    const n = (this.failTries.get(key) ?? 0) + 1
    this.failTries.set(key, n)
    this.holdOff.set(key, performance.now() + Math.min(MOST_HOLD_OFF, 1000 * 2 ** Math.min(n - 1, 15)))
  }
  /** Workers lost to `onerror` one after another, with no column made between (#392): how long the next waits to be hired. */
  private errorLosses = 0
  /** When each worker let go to wait (`lose` with a wait) is to be hired again, ms (`performance.now()`). */
  private rehires: number[] = []
  /** Columns held off after `pool.take` returned -1; woken immediately when `drainFreed()` frees words (#330). */
  private poolFullKeys = new Set<number>()
  /** Outer-rim columns evicted by `evictFor`; kept on cooldown in `holdOff` and woken only on box shift with headroom or expiry (#543). */
  private evictedKeys = new Set<number>()
  /** Pool ranges waiting for `flush()` to upload updated `topBuffer` before returning to `this.pool` (#330). */
  private freed: { at: number; size: number }[] = []
  private deferFree(at: number, size: number) { this.freed.push({ at, size }) }
  private drainFreed(wakePoolFull = true) {
    if (!this.freed.length) return
    for (let i = 0; i < this.freed.length; i++) {
      const f = this.freed[i]
      this.pool.give(f.at, f.size)
    }
    this.freed.length = 0
    if (wakePoolFull && this.poolFullKeys.size) {
      for (const k of this.poolFullKeys) this.holdOff.delete(k)
      this.poolFullKeys.clear()
      this.plan = true
    }
  }

  /** Something was done to the world. Every sector it reaches is made again; the old one is shown until then. */
  edit(e: Edit) {
    // The first edit of finer cells (tags 3 and 4) turns the switch on, before the sectors it reaches are made again with it.
    if (holdsFiner(e.words)) this.finer()
    this.edits.push(e)
    this.editsBytes += e.words.byteLength
    this.touch(e, true)
    if (this.editsBytes > this.maxEditsBytes) this.pruneEdits(e)
  }
  /** Told when this world first holds finer cells and has turned `bricks` on for itself: whoever draws it makes its shader again. */
  onFine: (() => void) | null = null
  /** This world holds finer cells: the switch goes on, if it was left to (`bricksLater`) and is not yet. */
  private finer() {
    const later = this.options.bricksLater
    if (!later || this.options.bricks) return
    this.options.bricks = true; this.options.fineSun = later.fineSun
    this.onFine?.()
  }

  /**
   * This becomes another world (#264): everything done to this one is forgotten, and `edits` (what was done to the
   * other, in order) are what has been done. Both are worlds of one planet by one rule, so a sector that no edit of
   * either reaches is the same in both and stays as it is: only those that one of them reaches are made again.
   * Returns what was forgotten.
   */
  swap(edits: readonly Edit[]): readonly Edit[] {
    const old = this.edits
    for (const columns of this.reach) if (columns) for (const list of columns.values()) releaseMerged(list)
    this.edits = []
    this.editsBytes = 0
    this.reach = []
    this.reachSizes = []
    this.reachBytes = 0
    this.failTries.clear()
    this.holdOff.clear()
    this.poolFullKeys.clear()
    this.evictedKeys.clear()
    for (const e of old) this.touch(e, false)
    for (const e of edits) this.edit(e)
    return old
  }

  /**
   * This world and another change places (#264, the portal): what each holds of sectors, on the GPU and here, and
   * what was done to each. Both must have been made alike (the same boxes and pool). Nothing is copied: whoever
   * draws either binds its buffers again (march.ts `rebind`). Sectors that were being made are asked for again.
   */
  trade(other: World) {
    this.flush()
    other.flush()
    for (const key of ['levels', 'pool', 'poolBuffer', 'topBuffer', 'edits', 'editsBytes', 'reach', 'reachSizes', 'reachBytes'] as const) { const mine = this[key]; (this as Record<string, unknown>)[key] = other[key]; (other as unknown as Record<string, unknown>)[key] = mine }
    for (const world of [this, other]) {
      // What each now holds may be finer than it has looked into yet.
      if (world.edits.some((e) => holdsFiner(e.words))) world.finer()
      for (const level of world.levels) {
        for (let i = 0; i < level.state.length; i++) {
          if (level.state[i] === FLYING || level.state[i] === QUEUED) level.state[i] = MISSING
          else if (level.state[i] === STALE_FLYING) level.state[i] = STALE
          level.asked[i] = 0
        }
        level.dirty = true
        level.statsDirty = true
      }
      world.plan = true
      world.moved = world.levels.map((l) => l.index)
    }
  }

  /**
   * The core has been built again (#264, the workshop): every worker takes the module at `url`, and every sector is
   * made again by it. What was made before is shown until its like comes back, so the picture is never empty.
   */
  recore(url: string) {
    this.core = url
    this.coreFails = 0
    this.coreReverted = false
    this.failTries.clear()
    this.holdOff.clear()
    this.poolFullKeys.clear()
    this.evictedKeys.clear()
    for (const w of this.workers) w.worker.postMessage({ core: url })
    for (const level of this.levels) {
      let changed = false
      for (let slot = 0; slot < level.state.length; slot++) {
        if (level.state[slot] === READY) { level.state[slot] = STALE; changed = true }
        else if (level.state[slot] === FLYING) { level.state[slot] = MISSING; changed = true }
        else if (level.state[slot] === STALE_FLYING) { level.state[slot] = STALE; changed = true }
      }
      if (changed) level.statsDirty = true
    }
    this.plan = true
  }

  /**
   * Switches all sector-making workers into or out of pure Studio Podium mode (#630),
   * releasing all resident sectors and flushing empty top pointers to the GPU so stale
   * podium subsurface (`y <= 255`) or stale city terrain can never occlude the new stage
   * or starve near levels via `STALE` replan priority.
   */
  setPodium(on: boolean) {
    const want = !!on
    if (this.podium === want) return
    this.podium = want
    this.failTries.clear()
    this.holdOff.clear()
    this.poolFullKeys.clear()
    this.evictedKeys.clear()
    this.again.length = 0
    this.tries.clear()
    this.asks.length = 0
    for (const w of this.workers) w.worker.postMessage({ podium: want })
    for (const level of this.levels) {
      for (let slot = 0; slot < level.state.length; slot++) {
        this.release(level, slot)
        level.asked[slot] = 0
      }
      level.origin = [NaN, NaN, NaN]
      level.whole = { low: [0, 0, 0], high: [0, 0, 0] }
      level.isWhole = false
      level.dirty = true
      level.statsDirty = true
    }
    this.flush()
    this.plan = true
  }

  /** Whether column `(sx, sz)` lies inside `level`'s current horizontal box (with optional 1-column hysteresis margin). */
  private inBoxXZ(level: Level, sx: number, sz: number, margin = 1): boolean {
    const o = level.origin, g = level.grid
    if (Number.isNaN(o[0])) return false
    return sx >= o[0] - margin && sx < o[0] + g[0] + margin && sz >= o[2] - margin && sz < o[2] + g[2] + margin
  }

  /** Sets or clears a column's cached `Edit[]` in `reach[levelIndex]`, maintaining `reachBytes` and Map LRU recency (#544). */
  private setReach(levelIndex: number, key: number, list: Edit[] | null) {
    const columns = this.reach[levelIndex] ??= new Map()
    const sizes = this.reachSizes[levelIndex] ??= new Map()
    const prevList = columns.get(key)
    const prev = sizes.get(key)
    if (prev !== undefined) { this.reachBytes -= prev; sizes.delete(key) }
    if (prevList && prevList !== list) releaseMerged(prevList, list ? new Set(list) : undefined)
    if (list === null) {
      columns.set(key, null)
    } else {
      const bytes = ownedReachBytes(list)
      columns.delete(key)
      columns.set(key, list)
      if (bytes > 0) { sizes.set(key, bytes); this.reachBytes += bytes }
    }
  }

  /** Deletes a column key from `reach[levelIndex]` and releases its tracked bytes. */
  private deleteReach(levelIndex: number, key: number) {
    const columns = this.reach[levelIndex]
    const sizes = this.reachSizes[levelIndex]
    releaseMerged(columns?.get(key))
    const prev = sizes?.get(key)
    if (prev !== undefined) { this.reachBytes -= prev; sizes!.delete(key) }
    columns?.delete(key)
  }

  /** Evicts least-recently-used owned merged `reach` caches (coarsest levels first) back to `null` sentinels until within `maxReachBytes` (#544). */
  private trimReach(protectLevel = -1, protectKey = -1) {
    if (this.reachBytes <= this.maxReachBytes) return
    const target = Math.floor(this.maxReachBytes * 0.75)
    for (let lvl = this.levels.length - 1; lvl >= 0 && this.reachBytes > target; lvl--) {
      const columns = this.reach[lvl]
      const sizes = this.reachSizes[lvl]
      if (!columns || !sizes || !sizes.size) continue
      for (const [key, list] of columns) {
        if (this.reachBytes <= target) break
        if (list === null) continue
        if (lvl === protectLevel && key === protectKey) continue
        const b = sizes.get(key) ?? 0
        if (b <= 0) continue
        releaseMerged(list)
        this.reachBytes -= b
        sizes.delete(key)
        columns.set(key, null)
      }
    }
  }

  /**
   * Enforces `maxEditsBytes` on phone tier by retiring oldest distant `Runs`/`Rows` edits (> 160 m from the eye),
   * while preserving all `Ball` craters, `Boxes` clearings, `Fine` edits, nearby rubble, and exact tombstone boxes (#544).
   */
  private pruneEdits(newest?: Edit) {
    if (this.editsBytes <= this.maxEditsBytes || !this.edits.length) return
    const f = this.fineScale
    const fx = this.lastEye ? this.lastEye[0] / f : newest ? (newest.box[0] + newest.box[3]) * 0.5 : 0
    const fz = this.lastEye ? this.lastEye[2] / f : newest ? (newest.box[2] + newest.box[5]) * 0.5 : 0
    const protectR2 = 1600 * 1600
    const target = Math.floor(this.maxEditsBytes * 0.65)
    const pruned: Edit[] = []
    const prunedIndices: number[] = []
    const isPrunable = (e: Edit) => {
      if (e.words === PRUNED_WORDS || e.box[0] >= e.box[3]) return false
      const tag = e.words[0]
      if (tag !== 1 && tag !== 2) return false
      const n = e.words[1]
      return n > 0 && e.words.length === 2 + n * 5
    }
    const isFar = (e: Edit) => {
      const b = e.box
      const dx = fx < b[0] ? b[0] - fx : fx > b[3] ? fx - b[3] : 0
      const dz = fz < b[2] ? b[2] - fz : fz > b[5] ? fz - b[5] : 0
      return dx * dx + dz * dz > protectR2
    }
    // Pass 1: retire oldest distant `Runs`/`Rows` edits (> 160 m away).
    for (let i = 0; i < this.edits.length && this.editsBytes > target; i++) {
      const e = this.edits[i]
      if (!isPrunable(e) || !isFar(e)) continue
      pruned.push(e)
      prunedIndices.push(i)
      this.editsBytes -= e.words.byteLength
    }
    // Pass 2: hard-cap safety valve (1.5x) when repeated destruction piles up in one block; preserve newest 16 + all Ball/Boxes/Fine.
    const hardCap = Math.floor(this.maxEditsBytes * 1.5)
    if (this.editsBytes > hardCap) {
      const prunedIdxSet = new Set(prunedIndices)
      const stop = Math.max(0, this.edits.length - 16)
      for (let i = 0; i < stop && this.editsBytes > this.maxEditsBytes; i++) {
        if (prunedIdxSet.has(i)) continue
        const e = this.edits[i]
        if (!isPrunable(e)) continue
        pruned.push(e)
        prunedIndices.push(i)
        this.editsBytes -= e.words.byteLength
      }
    }
    if (!pruned.length) return
    // Replace pruned entries in place with `{ words: PRUNED_WORDS, box: e.box }` so `this.edits.length` stays
    // monotonic (`boards.ts`) and `world.swap([])` / `sun.spoil()` still invalidate every affected GPU sector (#544).
    for (let i = 0; i < prunedIndices.length; i++) {
      const idx = prunedIndices[i]
      this.edits[idx] = { words: PRUNED_WORDS, box: this.edits[idx].box }
    }
    // Splice retired raw edit references out of overlapping `reach` columns in place (zero re-merge storms):
    // already-merged `ownedReachBytes` summaries do not reference retired raw `Int32Array`s and stay intact (#544).
    const prunedSet = new Set(pruned)
    for (const level of this.levels) {
      const columns = this.reach[level.index]
      if (!columns || !columns.size) continue
      const size = SIDE << level.index
      const touched = new Set<number>()
      for (let pi = 0; pi < pruned.length; pi++) {
        const b = pruned[pi].box
        const sx0 = Math.floor((b[0] * f) / size), sx1 = Math.floor((b[3] * f - 1) / size)
        const sz0 = Math.floor((b[2] * f) / size), sz1 = Math.floor((b[5] * f - 1) / size)
        const span = (sx1 - sx0 + 1) * (sz1 - sz0 + 1)
        if (span <= columns.size) {
          for (let sz = sz0; sz <= sz1; sz++) for (let sx = sx0; sx <= sx1; sx++) {
            const key = column(sx, sz)
            if (columns.get(key)) touched.add(key)
          }
        } else {
          for (const [key, list] of columns) {
            if (!list) continue
            const sx = Math.floor(key / 0x400000) - 0x200000
            const sz = (key % 0x400000) - 0x200000
            if (sx >= sx0 && sx <= sx1 && sz >= sz0 && sz <= sz1) touched.add(key)
          }
        }
      }
      for (const key of touched) {
        const list = columns.get(key)
        if (!list) continue
        let w = 0
        for (let r = 0; r < list.length; r++) if (!prunedSet.has(list[r])) list[w++] = list[r]
        if (w === list.length) continue
        if (w === 0) this.deleteReach(level.index, key)
        else list.length = w
      }
    }
  }

  /** Returns the ordered edits reaching `(levelIndex, sx, sz)`, lazily reconstructing evicted (`null`) entries from `this.edits`. */
  private getReach(levelIndex: number, sx: number, sz: number, cache = true): Edit[] {
    const columns = this.reach[levelIndex]
    if (!columns) return []
    const key = column(sx, sz)
    const entry = columns.get(key)
    if (entry === undefined) return []
    if (entry !== null) {
      if (cache) { columns.delete(key); columns.set(key, entry) }
      return entry
    }
    const size = SIDE << levelIndex, f = this.fineScale
    const list: Edit[] = []
    for (let i = 0; i < this.edits.length; i++) {
      const e = this.edits[i]
      if (e.words === PRUNED_WORDS || e.box[0] >= e.box[3]) continue
      if (
        Math.floor((e.box[0] * f) / size) <= sx &&
        Math.floor((e.box[3] * f - 1) / size) >= sx &&
        Math.floor((e.box[2] * f) / size) <= sz &&
        Math.floor((e.box[5] * f - 1) / size) >= sz
      ) {
        list.push(e)
      }
    }
    if (!list.length) this.deleteReach(levelIndex, key)
    else if (cache && this.inBoxXZ(this.levels[levelIndex], sx, sz)) {
      this.setReach(levelIndex, key, list)
      if (this.reachBytes > this.maxReachBytes) this.trimReach(levelIndex, key)
    }
    return list
  }

  /** Every sector an edit reaches is to be made again; `keep` also lists the edit under each column it reaches. */
  private touch(e: Edit, keep: boolean) {
    // The edit's box is in the world's cells, a sector's in the finest (#397).
    const f = this.fineScale
    for (const level of this.levels) {
      const size = SIDE << level.index
      const lo = [e.box[0], e.box[1], e.box[2]].map((v) => Math.floor((v * f) / size))
      const hi = [e.box[3], e.box[4], e.box[5]].map((v) => Math.floor((v * f - 1) / size))
      const columns = this.reach[level.index] ??= new Map()
      if (keep) for (let sz = lo[2]; sz <= hi[2]; sz++) for (let sx = lo[0]; sx <= hi[0]; sx++) {
        const key = column(sx, sz), list = columns.get(key)
        if (list) {
          list.push(e)
          columns.delete(key)
          columns.set(key, list)
        } else if (list === undefined) {
          this.setReach(level.index, key, this.inBoxXZ(level, sx, sz) ? [e] : null)
        }
      }
      let changed = false
      for (let sy = lo[1]; sy <= hi[1]; sy++) for (let sz = lo[2]; sz <= hi[2]; sz++) for (let sx = lo[0]; sx <= hi[0]; sx++) {
        if (!level.holds(sx, sy, sz)) continue
        const slot = level.slot(sx, sy, sz)
        if (level.state[slot] === READY) { level.state[slot] = STALE; changed = true }
        // One being made was asked before this edit: what comes back is already old.
        else if (level.state[slot] === FLYING) { level.state[slot] = MISSING; changed = true }
        else if (level.state[slot] === STALE_FLYING) { level.state[slot] = STALE; changed = true }
      }
      if (changed) level.statsDirty = true
    }
    if (keep && this.reachBytes > this.maxReachBytes) this.trimReach()
    this.plan = true
  }

  /** The edits that reach a column of the finest box's sectors, in order. */
  reaching(sx: number, sz: number): readonly Edit[] { return this.getReach(0, sx, sz, false) }

  /** Live maker worker queue depth, oldest in-flight column ask (ms), and each worker's WASM linear memory bytes, for diagnostics. */
  workerHealth(): { busy: number[]; maxAskMs: number; wasmBytes: number[] } {
    const now = performance.now()
    let maxAskMs = 0
    const busy = this.workers.map((w) => {
      for (const sent of w.askedAt.values()) { const age = now - sent; if (age > maxAskMs) maxAskMs = age }
      return w.busy
    })
    return { busy, maxAskMs: Math.round(maxAskMs), wasmBytes: this.workers.map((w) => w.wasmBytes) }
  }

  /** Dispatches one batch of Wave 2C-1 pillar commands to a worker core and returns its typed results & drained events (#601). */
  runPillars(commands: readonly PillarCommand[], opts: { drain?: boolean } = {}): Promise<PillarAnswer> {
    this.wake()
    let target: Maker | null = null
    for (const w of this.workers) {
      if (w.retiring) continue
      if (!target || w.busy + w.pillarIds.size < target.busy + target.pillarIds.size) target = w
    }
    if (!target) return Promise.reject(new Error('no active worker available for pillar commands'))
    const id = this.nextPillarId++
    const ask: PillarAsk = { kind: 'pillars', id, commands, ...(opts.drain ? { drain: true } : {}) }
    return new Promise<PillarAnswer>((resolve, reject) => {
      this.pillarPending.set(id, { resolve, reject })
      target!.pillarIds.add(id)
      target!.worker.postMessage(ask)
    })
  }

  /** Drains queued systemic physics & chemistry events (`steam`, `electricArcs`, `cableSnaps`, `creaks`, `pancakes`, `updrafts`) from a worker core (#601). */
  async drainPillarEvents(): Promise<DrainedPillarEvents> {
    const reply = await this.runPillars([], { drain: true })
    return reply.events
  }

  async addCableSpan(spec: CableChainPartSpec): Promise<number> {
    const reply = await this.runPillars([{
      op: 'cableAdd',
      start: spec.start,
      end: spec.end,
      segments: spec.segments,
      kind: cableKindToCode(spec.cableKind),
      ...(spec.startCell ? { startCell: spec.startCell } : {}),
      ...(spec.endCell ? { endCell: spec.endCell } : {}),
    }])
    return reply.results[0]?.value ?? 0
  }

  async severCablesAt(pos: readonly [number, number, number], radius: number): Promise<{ severed: number; snaps: CableSnapRecord[] }> {
    const reply = await this.runPillars([{ op: 'cableSever', pos, radius }], { drain: true })
    return { severed: reply.results[0]?.value ?? 0, snaps: reply.events.cableSnaps }
  }

  async addThruster(spec: ThrusterPartSpec): Promise<number> {
    const reply = await this.runPillars([{
      op: 'thrusterAdd',
      bodyId: spec.bodyId,
      localPos: spec.localPos,
      localDir: spec.localDir,
      maxThrust: spec.maxThrust,
      throttle: spec.throttle,
      fuelSeconds: Number.isFinite(spec.fuelSeconds) ? spec.fuelSeconds : 0,
    }])
    return reply.results[0]?.value ?? 0
  }

  async setThrusterThrottle(id: number, throttle: number): Promise<boolean> {
    const reply = await this.runPillars([{ op: 'thrusterThrottle', id, throttle }])
    return reply.results[0]?.ok ?? false
  }

  async addLiveWire(pos: readonly [number, number, number], voltage: number, radius: number): Promise<number> {
    const reply = await this.runPillars([{ op: 'liveWireAdd', pos, voltage, radius }])
    return reply.results[0]?.value ?? 0
  }

  async updateLiveWire(id: number, pos: readonly [number, number, number], active: boolean): Promise<boolean> {
    const reply = await this.runPillars([{ op: 'liveWireUpdate', id, pos, active }])
    return reply.results[0]?.ok ?? false
  }

  async removeLiveWire(id: number): Promise<boolean> {
    const reply = await this.runPillars([{ op: 'liveWireRemove', id }])
    return reply.results[0]?.ok ?? false
  }

  async extinguishFireCoupled(rainIntensity?: number): Promise<{ extinguished: number; steam: SteamEventRecord[] }> {
    const reply = await this.runPillars([{ op: 'fireExtinguishCoupled', ...(rainIntensity !== undefined ? { rainIntensity } : {}) }], { drain: true })
    return { extinguished: reply.results[0]?.value ?? 0, steam: reply.events.steam }
  }

  async queryUpdraft(pos: readonly [number, number, number]): Promise<[number, number, number]> {
    const reply = await this.runPillars([{ op: 'queryUpdraft', pos }])
    return reply.results[0]?.updraft ?? [0, 0, 0]
  }

  async analyzeStructuralStress(low: readonly [number, number, number], size: readonly [number, number, number]): Promise<{ maxStress: number; creaks: StressCreakRecord[] }> {
    const reply = await this.runPillars([{ op: 'stressAnalyze', low, size }], { drain: true })
    return { maxStress: reply.results[0]?.value ?? 0, creaks: reply.events.creaks }
  }

  async triggerPancakeCrush(at: readonly [number, number, number], massKg: number, speed: number, radius: number): Promise<{ stages: number; pancakes: PancakeEventRecord[] }> {
    const reply = await this.runPillars([{ op: 'pancakeCrush', at, massKg, speed, radius }], { drain: true })
    return { stages: reply.results[0]?.value ?? 0, pancakes: reply.events.pancakes }
  }

  async ragdollEnableReflexes(id: number): Promise<boolean> {
    const reply = await this.runPillars([{ op: 'ragdollEnableReflexes', id }])
    return reply.results[0]?.ok ?? false
  }

  async ragdollBlastCover(id: number, blastPos: readonly [number, number, number], intensity: number): Promise<boolean> {
    const reply = await this.runPillars([{ op: 'ragdollBlastCover', id, blastPos, intensity }])
    return reply.results[0]?.ok ?? false
  }

  async ragdollTryGrab(id: number, handBone: number, anchorPos: readonly [number, number, number]): Promise<boolean> {
    const reply = await this.runPillars([{ op: 'ragdollTryGrab', id, handBone, anchorPos }])
    return reply.results[0]?.ok ?? false
  }

  async ragdollReleaseGrab(id: number, handBone: number): Promise<boolean> {
    const reply = await this.runPillars([{ op: 'ragdollReleaseGrab', id, handBone }])
    return reply.results[0]?.ok ?? false
  }

  async ragdollActiveReflex(id: number): Promise<number> {
    const reply = await this.runPillars([{ op: 'ragdollActiveReflex', id }])
    return reply.results[0]?.value ?? 0
  }

  async sampleSight(from: readonly [number, number, number], to: readonly [number, number, number], luminance: number): Promise<SightSampleRecord> {
    const reply = await this.runPillars([{ op: 'perceptionSampleSight', from, to, luminance }])
    return reply.results[0]?.sight ?? { visibility: 0, glimpse: null }
  }

  async findLiveCover(observer: readonly [number, number, number], threat: readonly [number, number, number], radius: number): Promise<EqsCandidateRecord[]> {
    const reply = await this.runPillars([{ op: 'eqsFindCoverLive', observer, threat, radius }])
    return reply.results[0]?.cover ?? []
  }

  /** Everything done to the world so far, in order. */
  done(): readonly Edit[] { return this.edits }

  private release(level: Level, slot: number) {
    if (level.at[slot] >= 0) this.deferFree(level.at[slot], level.size[slot])
    level.at[slot] = -1
    level.size[slot] = 0
    level.state[slot] = MISSING
    level.statsDirty = true
    if (level.top[slot]) level.show(slot, 0, 0)
  }

  /** Moves the boxes to be round `eye` (in the finest cells), asks for what is missing, and writes what changed to the GPU. */
  /** `send`'s ms gathering columns' edits (`getReach`, `streamForColumn`) and merging them (`tidy`), for stream-probe.ts. */
  private sentReachMs = 0
  private sentTidyMs = 0
  update(eye: readonly [number, number, number]) {
    const timed = streamOn(), t0 = timed ? performance.now() : 0
    this.moved.length = 0
    const ex = eye[0], ey = eye[1], ez = eye[2]
    this.lastEye = [ex, ey, ez]
    const v = this.eyeTracker.update(ex, ez, performance.now())
    if (this.leadAsks) { const ahead = lookahead(v[0], v[1], this.leadParams); this.leadX = ahead.dx; this.leadZ = ahead.dz } else { this.leadX = 0; this.leadZ = 0 }
    for (const level of this.levels) {
      const size = SIDE << level.index, g = level.grid, o = level.origin
      const ox = Math.floor(ex / size) - (g[0] >> 1)
      const oy = Math.floor(ey / size) - (g[1] >> 1)
      const oz = Math.floor(ez / size) - (g[2] >> 1)
      if (ox === o[0] && oy === o[1] && oz === o[2]) continue
      o[0] = ox; o[1] = oy; o[2] = oz
      level.dirty = true
      level.statsDirty = true
      this.moved.push(level.index)
      mark(BOX_SHIFT)
      streamMoved(level.index)
      this.plan = true
      // Each slot now belongs to one sector of the new box: drop what it held if that was another.
      for (let wy = 0; wy < g[1]; wy++) for (let wz = 0; wz < g[2]; wz++) for (let wx = 0; wx < g[0]; wx++) {
        const slot = wx + g[0] * (wz + g[2] * wy)
        const sx = ox + mod(wx - ox, g[0]), sy = oy + mod(wy - oy, g[1]), sz = oz + mod(wz - oz, g[2])
        const k = slot * 3
        if (level.key[k] === sx && level.key[k + 1] === sy && level.key[k + 2] === sz && level.state[slot] !== MISSING) continue
        this.release(level, slot)
        level.key[k] = sx; level.key[k + 1] = sy; level.key[k + 2] = sz
      }
      // Evict cached/merged `reach` arrays for columns left behind by this box shift; `null` keeps them lazily restorable (#544).
      const columns = this.reach[level.index]
      if (columns && columns.size) {
        for (const [key, list] of columns) {
          if (list === null) continue
          const sx = Math.floor(key / 0x400000) - 0x200000
          const sz = (key % 0x400000) - 0x200000
          if (!this.inBoxXZ(level, sx, sz)) this.setReach(level.index, key, null)
        }
      }
    }
    if (this.editsBytes > this.maxEditsBytes) this.pruneEdits()
    for (const w of this.workers) {
      if (w.retiring && w.busy === 0 && w.pillarIds.size === 0) this.recycle(w)
    }
    const now = performance.now()
    if (this.again.length) this.retry()
    if (this.holdOff.size) {
      let woke = false
      for (const [k, due] of this.holdOff) {
        if (due <= now) { this.holdOff.delete(k); this.poolFullKeys.delete(k); this.evictedKeys.delete(k); woke = true }
      }
      if (this.moved.length > 0 && this.evictedKeys.size) {
        let pendingFree = 0
        for (let i = 0; i < this.freed.length; i++) pendingFree += (this.freed[i].size + 63) & ~63
        if (this.pool.used - pendingFree < this.pool.capacity * 0.85) {
          for (const k of this.evictedKeys) this.holdOff.delete(k)
          this.evictedKeys.clear()
          woke = true
        }
      }
      if (woke) this.plan = true
    }
    if (this.rehires.length) {
      for (let i = this.rehires.length - 1; i >= 0; i--) if (this.rehires[i] <= now) { this.rehires.splice(i, 1); this.workers.push(this.hire()) }
    }
    // A worker that has gone silent, or whose in-flight column ask has stalled past the watchdog, is replaced, and what
    // it was making is held off as a failed column is (#392): a column that stalls every worker is not handed straight
    // to the next.
    const askLimit = Math.max(this.patience, 18_000)
    for (const w of this.workers) {
      let stalledId: number | null = null
      let stalledMs = 0
      for (const [id, sent] of w.askedAt) if (now - sent > askLimit) { stalledId = id; stalledMs = Math.round(now - sent); break }
      const silentMs = silent(w.worker)
      if (silentMs > this.patience || stalledId !== null) {
        const info = stalledId !== null ? w.askedInfo.get(stalledId) : w.askedInfo.values().next().value
        for (const [id, sent] of w.askedAt) {
          const held = w.askedInfo.get(id)
          if (held && (stalledId === null || now - sent > askLimit)) this.holdColumn(held)
        }
        w.lose({
          cause: stalledId !== null ? 'stalled' : 'silent',
          message: stalledId !== null ? `column ask stalled ${stalledMs} ms` : `worker silent ${silentMs} ms`,
          ...(info ?? {}),
        })
      }
    }
    const t1 = timed ? performance.now() : 0
    if (this.plan) this.replan(eye)
    if (this.asks.length) this.wake()
    const t2 = timed ? performance.now() : 0
    this.send()
    const t3 = timed ? performance.now() : 0
    this.flush()
    if (timed) {
      streamUpdate(t1 - t0, t2 - t1, t3 - t2, performance.now() - t3, this.sentReachMs, this.sentTidyMs); this.sentReachMs = 0; this.sentTidyMs = 0
      // Moving (over 1 m/s): how far ahead of the eye the two finest boxes are whole, metres.
      const speed = Math.hypot(v[0], v[1])
      if (speed > 10) streamAhead(this.wholeAhead(0, v[0] / speed, v[1] / speed) / 10, this.levels.length > 1 ? this.wholeAhead(1, v[0] / speed, v[1] / speed) / 10 : NaN)
    }
    if (this.restsWhenWhole) this.restIfWhole()
  }

  /**
   * Whether the makers rest while there is nothing to make (#708: the landing's view stands still). Once the world has
   * been whole for `restAfterMs`, every idle maker is let go with its core and its tiles (55 MB of wasm each on a desk);
   * the next `update` with something to ask, or a pillar command, hires them all again. Off by default: a world whose
   * eye moves keeps its makers.
   */
  restsWhenWhole = false
  restAfterMs = 3000
  /** Whether the makers are let go (`restsWhenWhole`) until there is something to make. */
  resting = false
  private wholeSince = 0
  private restIfWhole() {
    const s = this.stats
    const idle = !this.resting && !this.asks.length && !this.again.length && !this.rehires.length && s.made > 0 && s.wanted === 0 && s.stale === 0 && s.flying === 0
      && this.workers.every((w) => w.busy === 0 && w.pillarIds.size === 0)
    if (!idle) { this.wholeSince = 0; return }
    const now = performance.now()
    if (!this.wholeSince) this.wholeSince = now
    if (now - this.wholeSince < this.restAfterMs) return
    for (const w of this.workers) { end(w.worker); w.worker.terminate() }
    this.workers = []
    this.resting = true
    this.wholeSince = 0
    // Nothing more is made while it rests: the pool's buffer keeps what it holds and gives back the rest.
    this.fit(this.pool.end())
  }
  /** Hires the makers again after they rested: what they held is fetched again from the page's held tiles. */
  private wake() {
    if (!this.resting) return
    this.resting = false
    this.fit(this.options.poolWords)
    for (let i = 0; i < this.options.workers; i++) this.workers.push(this.hire())
  }

  /** Called when `poolBuffer` is another buffer than it was (`fit`): whoever binds it binds it again (march.ts `rebind`). */
  onPoolBuffer: (() => void) | null = null
  /**
   * Makes the pool's buffer `words` long, rounded up to 1 MiB and never below what it holds, copying what it holds into
   * the new one (#708): the landing's still view filled 108 MB of its 160 once whole. Only while the makers rest or as
   * they wake, so nothing is written to the old buffer after the copy. The old buffer goes once the copy is done.
   */
  private fit(words: number) {
    const MIB = 1 << 18
    words = Math.ceil(Math.max(words, this.pool.end()) / MIB) * MIB
    const old = this.poolBuffer
    if (words * 4 === old.size) return
    const next = this.device.createBuffer({ label: 'trees', size: words * 4, usage: old.usage })
    const encoder = this.device.createCommandEncoder({ label: 'trees fit' })
    encoder.copyBufferToBuffer(old, 0, next, 0, Math.min(old.size, words * 4, this.pool.end() * 4))
    this.device.queue.submit([encoder.finish()])
    old.destroy()
    this.poolBuffer = next
    this.pool.resize(words)
    this.stats.poolWords = words
    this.onPoolBuffer?.()
  }

  /** The columns made without a tile they need, whose time has come: made again, unless something else has been. */
  private retry() {
    const now = performance.now(), due = this.again.filter((a) => a.due <= now)
    if (!due.length) return
    this.again = this.again.filter((a) => a.due > now)
    for (const a of due) {
      const level = this.levels[a.level]
      for (let sy = a.y0; sy <= a.y1; sy++) {
        if (!level.holds(a.sx, sy, a.sz)) continue
        const slot = level.slot(a.sx, sy, a.sz)
        if (level.state[slot] === READY && level.asked[slot] === a.id) { level.state[slot] = STALE; level.statsDirty = true; this.plan = true }
      }
    }
  }

  /** Lists what to ask for, nearest first within each box, the changed before the new. */
  private replan(eye: readonly [number, number, number]) {
    this.plan = false
    this.asks = []
    const now = performance.now()
    for (const level of this.levels) {
      const g = level.grid, o = level.origin, size = SIDE << level.index
      let changed = false
      for (let i = 0; i < level.state.length; i++) if (level.state[i] === QUEUED) { level.state[i] = MISSING; changed = true }
      // Where the eye is heading, held inside this box: no further than half a sector short of its leading face.
      const reach = (Math.min(g[0], g[2]) / 2 - 0.5) * size, lead = Math.hypot(this.leadX, this.leadZ), held = lead > reach ? reach / lead : 1
      const lx = eye[0] + this.leadX * held, lz = eye[2] + this.leadZ * held
      for (let sz = o[2]; sz < o[2] + g[2]; sz++) for (let sx = o[0]; sx < o[0] + g[0]; sx++) {
        if (this.holdOff.size) {
          const due = this.holdOff.get(columnKey(level.index, sx, sz))
          if (due !== undefined && due > now) continue
        }
        let y0 = Infinity, y1 = -Infinity, stale = false
        for (let sy = o[1]; sy < o[1] + g[1]; sy++) {
          const state = level.state[level.slot(sx, sy, sz)]
          if (state !== MISSING && state !== STALE) continue
          y0 = Math.min(y0, sy)
          y1 = Math.max(y1, sy)
          stale ||= state === STALE
        }
        if (y0 > y1) continue
        // How far the column is from the eye, in this level's sectors: every box fills from its middle outwards, the far ones a little sooner (boxes past the far model's handover come last).
        const far = askAway((sx + 0.5) * size, (sz + 0.5) * size, eye[0], eye[2], lx, lz, size)
        this.asks.push({ level: level.index, sx, sz, y0, y1, rank: stale ? -1 : far - level.index * 0.05 + (level.index >= this.farFrom ? 100 : 0) })
        for (let sy = y0; sy <= y1; sy++) {
          const slot = level.slot(sx, sy, sz)
          if (level.state[slot] === MISSING) { level.state[slot] = QUEUED; changed = true }
        }
      }
      if (changed) level.statsDirty = true
    }
    this.asks.sort((a, b) => b.rank - a.rank)
  }

  private send() {
    for (const w of this.workers) {
      if (w.retiring) continue
      while (w.busy < 2 && this.asks.length) {
        const ask = this.asks.pop()!
        const level = this.levels[ask.level]
        let any = false
        for (let sy = ask.y0; sy <= ask.y1; sy++) {
          const slot = level.slot(ask.sx, sy, ask.sz)
          if (level.state[slot] === QUEUED) { level.state[slot] = FLYING; any = true }
          else if (level.state[slot] === STALE) { level.state[slot] = STALE_FLYING; any = true }
          else continue
          level.asked[slot] = this.nextId
        }
        if (!any) continue
        level.statsDirty = true
        const timed = streamOn(), r0 = timed ? performance.now() : 0
        const reach = this.getReach(ask.level, ask.sx, ask.sz)
        if (timed) this.sentReachMs += performance.now() - r0
        const size = SIDE << ask.level, f = this.fineScale
        // (the far model knows the world's cells; the sector's are the finest, #397)
        const colX0 = Math.floor((ask.sx * size) / f), colX1 = Math.ceil(((ask.sx + 1) * size) / f)
        const colY0 = Math.floor((ask.y0 * size) / f), colY1 = Math.ceil(((ask.y1 + 1) * size) / f)
        const colZ0 = Math.floor((ask.sz * size) / f), colZ1 = Math.ceil(((ask.sz + 1) * size) / f)
        const lod = Math.max(0, ask.level - (this.options.fine ?? 0))
        if (reach.length === 0 && ((ask.level >= this.farFrom && this.farCovered?.(colX0, colZ0, colX1, colZ1)) || this.unseen?.(colX0, colZ0, colX1, colZ1))) {
          // Past the far model's handover where verified far-model ground is already resident: skip fetching redundant coarse tiles.
          // Gate on `reach.length === 0` (not filtered `edits.length === 0`) because `farModel.edited(edit.box)` discards the
          // entire padded union box in the far shader, so intervening or vertically adjacent columns in `reach` must still draw.
          for (let sy = ask.y0; sy <= ask.y1; sy++) {
            const slot = level.slot(ask.sx, sy, ask.sz)
            if (level.state[slot] !== FLYING && level.state[slot] !== STALE_FLYING) continue
            if (level.at[slot] >= 0) { this.deferFree(level.at[slot], level.size[slot]); level.at[slot] = -1; level.size[slot] = 0 }
            level.state[slot] = READY
            level.show(slot, 0, 0)
            this.stats.made++
            this.stats.boxes[ask.level].made++
          }
          level.dirty = true
          continue
        }
        if (reach.length > 0 && this.shouldTidy(reach)) {
          const m0 = timed ? performance.now() : 0
          this.tidy(reach, ask.level, ask.sx, ask.sz)
          if (timed) this.sentTidyMs += performance.now() - m0
        }
        // Filter edits and individual runs/boxes to this column box before transferring to workers (#544).
        const c0 = timed ? performance.now() : 0
        const { words: edits, heights } = streamForColumn(reach, colX0, colX1, colY0, colY1, colZ0, colZ1, lod)
        if (timed) this.sentReachMs += performance.now() - c0
        w.busy++
        const askId = this.nextId++
        w.asked.add(askId)
        w.askedAt.set(askId, performance.now())
        w.askedInfo.set(askId, { level: ask.level, sx: ask.sx, sz: ask.sz })
        streamAsk()
        w.worker.postMessage({ id: askId, level: ask.level, sx: ask.sx, sz: ask.sz, y0: ask.y0, y1: ask.y1, edits, heights, fine: this.options.fine, bricks: this.options.bricks } satisfies Ask, [edits.buffer, heights.buffer])
      }
    }
  }

  /**
   * How far ahead of the eye (as of the last `update`) box `level` is whole across the road, cells: along the heading
   * `hx, hz` (a unit vector) at the eye's height, the least of three lines, the eye's and one `side` cells to each
   * side, each followed until a sector that is not here yet or the box's edge. What a fast eye sees of the stream:
   * past this distance the box's cells are the next coarser box's (stream-probe.ts `aheadM`, test/stream-sim.mjs).
   */
  wholeAhead(level: number, hx: number, hz: number, side = 80): number {
    const L = this.levels[level], eye = this.lastEye
    if (!L || !eye) return 0
    const size = SIDE << level, sy = Math.floor(eye[1] / size), step = size / 4
    let least = Infinity
    for (let k = -1; k <= 1; k++) {
      const x = eye[0] - hz * side * k, z = eye[2] + hx * side * k
      let d = 0
      for (; d < least; d += step) {
        const sx = Math.floor((x + hx * d) / size), sz = Math.floor((z + hz * d) / size)
        if (!L.holds(sx, sy, sz) || L.state[L.slot(sx, sy, sz)] < READY) break
      }
      if (d < least) least = d
    }
    return least
  }

  /** Whether `reach` has enough row edits or row words to merit a `tidy()` pass. */
  private shouldTidy(reach: readonly Edit[]): boolean {
    if (reach.length < 2) return false
    let rowCount = 0, rowWords = 0
    for (let i = 0; i < reach.length; i++) {
      const tag = reach[i].words[0]
      if (tag === 1 || tag === 2) { rowCount++; rowWords += reach[i].words.length }
    }
    return rowCount >= 4 || (rowCount >= 2 && rowWords >= 32_000)
  }

  /**
   * A column's edits made fewer: compacts row edits using size-tiered (LSM-style) merging so arriving small rubble edits
   * never force re-merging a large head every few edits, while large coarse columns (> 160,000 row words) compact bounded
   * tail chunks and LSM tiers instead of aborting permanently (#544). Balls/boxes stay before merged rows (the core applies
   * later compact edits to earlier rows, preserving exact order). With an edit of finer cells among them the order is kept:
   * each contiguous run of edits of rows becomes one.
   */
  private tidy(reach: Edit[], level: number, sx: number, sz: number) {
    const size = SIDE << level, out: Edit[] = []
    // `merge` (the core's `merge_rows`) takes the column in the world's cells, at the world's coarseness (#397).
    const f = this.fineScale, lod = Math.max(0, level - (this.options.fine ?? 0))
    const x0 = Math.floor((sx * size) / f), x1 = Math.ceil(((sx + 1) * size) / f), z0 = Math.floor((sz * size) / f), z1 = Math.ceil(((sz + 1) * size) / f)
    const rows = (e: Edit) => e.words[0] === 1 || e.words[0] === 2
    const fine = (e: Edit) => e.words[0] === 3 || e.words[0] === 4
    const nonEmpty = (e: Edit) => e.words.length > 0 && !(e.words[0] === 2 && (e.words.length < 2 || e.words[1] <= 0))
    const created: Edit[] = []
    const merge = (edits: Edit[]) => { const m = this.options.merge(edits, lod, x0, x1, z0, z1); mergedEdits.add(m); created.push(m); return m }
    const MAX_MERGE_WORDS = TIER === 'phone' ? 80_000 : 160_000
    if (!reach.some(fine)) {
      // Pass 1: Size-tiered compaction of contiguous `rows` runs between compact edits (`Ball` tag 0 / `Boxes` tag 5).
      let changed = false
      for (let i = 0; i < reach.length;) {
        if (!rows(reach[i])) { out.push(reach[i++]); continue }
        let j = i
        while (j < reach.length && rows(reach[j])) j++
        if (j - i < 2) {
          out.push(reach[i])
        } else {
          // Within a contiguous rows run, keep a large already-merged head untouched until tail reaches 25% of it
          // and keep each merge call within `MAX_MERGE_WORDS`.
          let cut = i, tailWords = 0
          for (let k = j - 1; k >= i; k--) {
            const w = reach[k].words.length
            if (k < j - 1 && ((w >= 20_000 && w >= tailWords * 4) || tailWords + w > MAX_MERGE_WORDS)) { cut = k + 1; break }
            tailWords += w
          }
          if (j - cut >= 4 || (j - cut >= 2 && tailWords >= 32_000)) {
            for (let k = i; k < cut; k++) out.push(reach[k])
            const m = merge(reach.slice(cut, j))
            if (nonEmpty(m)) out.push(m)
            changed = true
          } else {
            for (let k = i; k < j; k++) out.push(reach[k])
          }
        }
        i = j
      }
      if (!changed) {
        // Pass 2: Collapse `rows` scattered across interleaved compact edits. Never permanently abort above 160k words
        // and never bypass the 160k budget / 4x LSM head guard (strictly O(N) linear bounded chunks, #544).
        let rowCount = 0, rowWords = 0
        for (let i = 0; i < reach.length; i++) if (rows(reach[i])) { rowCount++; rowWords += reach[i].words.length }
        if (rowCount < 2) return
        if (rowWords <= MAX_MERGE_WORDS) {
          if (rowCount < 8) return
          out.length = 0
          for (let i = 0; i < reach.length; i++) if (!rows(reach[i])) out.push(reach[i])
          const m = merge(reach)
          if (nonEmpty(m)) out.push(m)
        } else {
          const compactSlice = (slice: Edit[], dst: Edit[]) => {
            for (let k = 0; k < slice.length; k++) if (!rows(slice[k])) dst.push(slice[k])
            const m = merge(slice)
            if (nonEmpty(m)) dst.push(m)
          }
          // Step A: LSM tail compaction respecting both the 160k cap and the 4x head guard from the first row edit.
          let cur = reach
          let anyMerged = false
          {
            let cut = cur.length, tailRows = 0, tailWords = 0
            for (let k = cur.length - 1; k >= 0; k--) {
              if (!rows(cur[k])) continue
              const w = cur[k].words.length
              if (tailRows >= 1 && (tailWords + w > MAX_MERGE_WORDS || (w >= 20_000 && w >= tailWords * 4))) break
              tailRows++
              tailWords += w
              cut = k
            }
            if (tailRows >= 4 || (tailRows >= 2 && tailWords >= 32_000)) {
              const next: Edit[] = cur.slice(0, cut)
              compactSlice(cur.slice(cut), next)
              cur = next
              anyMerged = true
            }
          }
          // Step B: If a backlog still has >= 8 row edits, do one linear disjoint pass packing adjacent spans <= 160k words
          // (never re-merging an already-large tier into a tiny tail or snowballing > 160k in O(N^2)).
          let curRows = 0, curWords = 0
          for (let i = 0; i < cur.length; i++) if (rows(cur[i])) { curRows++; curWords += cur[i].words.length }
          if (curRows >= 8 && curWords > MAX_MERGE_WORDS) {
            const next: Edit[] = []
            let gStart = -1, gLastRow = -1, gRows = 0, gWords = 0
            const flushGroup = (end: number) => {
              if (gStart < 0) return
              const split = gLastRow + 1
              if (gRows >= 2) { compactSlice(cur.slice(gStart, split), next); anyMerged = true }
              else for (let k = gStart; k < split; k++) next.push(cur[k])
              // Preserve any non-row edits between this group's last row edit and the next group in their exact place.
              for (let k = split; k < end; k++) next.push(cur[k])
              gStart = -1; gLastRow = -1; gRows = 0; gWords = 0
            }
            for (let i = 0; i < cur.length; i++) {
              const e = cur[i]
              if (!rows(e)) {
                if (gStart < 0) next.push(e)
                continue
              }
              const w = e.words.length
              if (gStart < 0) {
                gStart = i; gLastRow = i; gRows = 1; gWords = w
              } else if (gWords + w <= MAX_MERGE_WORDS && !(gWords >= 20_000 && gWords >= w * 4 && gRows === 1) && !(w >= 20_000 && w >= gWords * 4)) {
                gLastRow = i; gRows++; gWords += w
              } else {
                flushGroup(i)
                gStart = i; gLastRow = i; gRows = 1; gWords = w
              }
            }
            flushGroup(cur.length)
            cur = next
            curRows = 0; curWords = 0
            for (let i = 0; i < cur.length; i++) if (rows(cur[i])) { curRows++; curWords += cur[i].words.length }
          }
          // If overlapping runs collapsed total rowWords under the 160k ceiling, finish with one clean merge
          // unless a large head still exceeds 4x the remaining tail (respecting the LSM head guard near 160k).
          let maxW = 0
          for (let i = 0; i < cur.length; i++) if (rows(cur[i]) && cur[i].words.length > maxW) maxW = cur[i].words.length
          const headGuarded = maxW >= 20_000 && maxW >= (curWords - maxW) * 4
          if (curRows >= 2 && curWords <= MAX_MERGE_WORDS && !headGuarded) {
            const next: Edit[] = []
            compactSlice(cur, next)
            cur = next
            anyMerged = true
          }
          if (!anyMerged) return
          out.length = 0
          out.push(...cur)
        }
      }
    } else for (let i = 0; i < reach.length;) {
      let j = i
      while (j < reach.length && rows(reach[j])) j++
      if (j - i >= 2) {
        const m = merge(reach.slice(i, j))
        if (nonEmpty(m)) out.push(m)
      } else if (j > i) out.push(reach[i])
      if (j < reach.length) out.push(reach[j])
      i = j + 1
    }
    const keepOut = new Set(out)
    releaseMerged(reach, keepOut)
    releaseMerged(created, keepOut)
    reach.length = 0
    reach.push(...out)
    // Sync tracked owned-merged byte size for this cached reach column and enforce `maxReachBytes` (#544).
    const key = column(sx, sz)
    const columns = this.reach[level]
    if (columns && columns.get(key) === reach) {
      const sizes = this.reachSizes[level] ??= new Map()
      const prev = sizes.get(key) ?? 0
      const next = ownedReachBytes(reach)
      if (next > 0) sizes.set(key, next)
      else sizes.delete(key)
      this.reachBytes += next - prev
      if (this.reachBytes > this.maxReachBytes) this.trimReach(level, key)
    }
  }

  /**
   * Coalescing outer-rim eviction when `pool.take(n)` fails (#543).
   * Plans a minimal contiguous window of `(free runs U strictly lower-priority resident victims)` >= `need` before
   * mutating anything, flushes `topBuffer` before returning freed ranges to `this.pool`, and holds off evicted columns
   * afterwards (in `holdOff`/`evictedKeys`, never `poolFullKeys`) so same-frame frees never re-queue them and thrash.
   * Returns the allocated pool offset, or -1 if unfeasible.
   */
  private evictFor(n: number, incomingLevel: Level, incomingSlot: number, sx: number, sy: number, sz: number, incomingStale: boolean): number {
    const need = (n + 63) & ~63
    if (need > this.pool.capacity) return -1
    const distOf = (lvl: Level, x: number, y: number, z: number) => {
      const o = lvl.origin, g = lvl.grid
      const hx = (g[0] - 1) * 0.5 || 1, hy = (g[1] - 1) * 0.5 || 1, hz = (g[2] - 1) * 0.5 || 1
      return Math.max(Math.abs(x - o[0] - hx) / hx, Math.abs(y - o[1] - hy) / hy, Math.abs(z - o[2] - hz) / hz)
    }
    const isRim = (lvl: Level, x: number, y: number, z: number) => {
      const o = lvl.origin, g = lvl.grid
      return x === o[0] || x === o[0] + g[0] - 1 || y === o[1] || y === o[1] + g[1] - 1 || z === o[2] || z === o[2] + g[2] - 1
    }
    const incomingDist = distOf(incomingLevel, sx, sy, sz)
    const incomingRim = isRim(incomingLevel, sx, sy, sz)
    interface Cand { level: Level; slot: number; sx: number; sz: number; at: number; size: number; dist: number; rim: boolean; stale: boolean; own: boolean }
    const cands: Cand[] = []
    if (incomingLevel.at[incomingSlot] >= 0) {
      cands.push({
        level: incomingLevel, slot: incomingSlot, sx, sz,
        at: incomingLevel.at[incomingSlot], size: (incomingLevel.size[incomingSlot] + 63) & ~63,
        dist: Infinity, rim: true, stale: false, own: true,
      })
    }
    for (const lvl of this.levels) {
      // Never evict a finer level on behalf of a coarser level, and keep the coarsest fallback box whole when multiple levels exist.
      if (lvl.index < incomingLevel.index) continue
      if (this.levels.length > 1 && lvl.index === this.levels.length - 1) continue
      const state = lvl.state, atArr = lvl.at, sizeArr = lvl.size, keyArr = lvl.key
      for (let s = 0; s < state.length; s++) {
        const st = state[s]
        if ((st !== READY && st !== STALE) || atArr[s] < 0) continue
        const k = s * 3, vx = keyArr[k], vy = keyArr[k + 1], vz = keyArr[k + 2]
        if (lvl === incomingLevel && vx === sx && vz === sz) continue
        const vDist = distOf(lvl, vx, vy, vz), vRim = isRim(lvl, vx, vy, vz)
        const coarser = lvl.index > incomingLevel.index
        const eligible =
          (coarser && vRim) ||
          vDist > incomingDist + 0.01 ||
          (vRim && !incomingRim) ||
          (incomingStale && vRim && st === READY)
        if (!eligible) continue
        cands.push({ level: lvl, slot: s, sx: vx, sz: vz, at: atArr[s], size: (sizeArr[s] + 63) & ~63, dist: vDist, rim: vRim, stale: st === STALE, own: false })
      }
    }
    if (!cands.length || (cands.length === 1 && cands[0].own)) return -1
    interface Span { at: number; size: number; cand: Cand | null }
    const free = this.pool.freeRuns()
    const spans: Span[] = new Array(free.length + cands.length)
    for (let i = 0; i < free.length; i++) spans[i] = { at: free[i].at, size: free[i].size, cand: null }
    for (let i = 0; i < cands.length; i++) spans[free.length + i] = { at: cands[i].at, size: cands[i].size, cand: cands[i] }
    spans.sort((a, b) => a.at - b.at)

    const MAX_VICTIMS = 16
    const maxLevel = Math.max(0, this.levels.length - 1)
    let bestScore = Infinity
    let bestL = -1, bestR = -1
    for (let start = 0; start < spans.length;) {
      let end = start + 1
      let chainEnd = spans[start].at + spans[start].size
      while (end < spans.length && spans[end].at === chainEnd) {
        chainEnd += spans[end].size
        end++
      }
      if (chainEnd - spans[start].at >= need) {
        // Minimal sliding window inside this contiguous chain.
        let l = start, sum = 0, victims = 0, nonRim = 0, stale = 0
        for (let r = start; r < end; r++) {
          sum += spans[r].size
          const rc = spans[r].cand
          if (rc && !rc.own) { victims++; if (!rc.rim) nonRim++; if (rc.stale) stale++ }
          while (l <= r && sum - spans[l].size >= need) {
            sum -= spans[l].size
            const lc = spans[l].cand
            if (lc && !lc.own) { victims--; if (!lc.rim) nonRim--; if (lc.stale) stale-- }
            l++
          }
          if (sum >= need && victims > 0 && victims <= MAX_VICTIMS) {
            let minDist = Infinity, minLevel = maxLevel
            for (let k = l; k <= r; k++) {
              const c = spans[k].cand
              if (c && !c.own) {
                if (c.dist < minDist) minDist = c.dist
                if (c.level.index < minLevel) minLevel = c.level.index
              }
            }
            const score = nonRim * 1000 + stale * 500 + (maxLevel - minLevel) * 200 + victims * 10 - (Number.isFinite(minDist) ? minDist * 100 : 0)
            if (score < bestScore) { bestScore = score; bestL = l; bestR = r }
          }
        }
      }
      start = end
    }
    if (bestL < 0) return -1

    const evicted: number[] = []
    for (let k = bestL; k <= bestR; k++) {
      const c = spans[k].cand
      if (!c) continue
      const oldAt = c.level.at[c.slot], oldSize = c.level.size[c.slot]
      if (oldAt < 0) continue
      c.level.at[c.slot] = -1
      c.level.size[c.slot] = 0
      c.level.show(c.slot, 0, 0)
      this.deferFree(oldAt, oldSize)
      if (!c.own) {
        c.level.state[c.slot] = MISSING
        c.level.statsDirty = true
        evicted.push(columnKey(c.level.index, c.sx, c.sz))
      }
    }
    // Flush `topBuffer` and return evicted ranges to `pool` without waking `poolFullKeys` (space is consumed right below).
    this.flushInternal(false)
    const room = this.pool.take(n)
    // Hold off evicted victim columns ONLY in `holdOff`/`evictedKeys` (not `poolFullKeys`) so same-frame deferred frees
    // (such as a `STALE_FLYING` slot's own old tree) never immediately re-queue evicted rim columns and thrash (#543).
    if (evicted.length) {
      const until = performance.now() + 2000
      for (let i = 0; i < evicted.length; i++) {
        const key = evicted[i]
        this.poolFullKeys.delete(key)
        this.evictedKeys.add(key)
        this.holdOff.set(key, until)
      }
    }
    return room
  }

  /** A worker's answer: keep each sector that is still wanted. */
  /** What the last `take` wrote to the pool (words), put out of it and flushed, for stream-probe.ts. */
  private tookWords = 0
  private tookEvicts = 0
  private tookFlushes = 0
  private take(answer: Answer) {
    mark(TILE_SWAP)
    this.tookWords = 0; this.tookEvicts = 0; this.tookFlushes = 0
    const level = this.levels[answer.level]
    const colKey = columnKey(answer.level, answer.sx, answer.sz)
    this.coreFails = 0
    this.errorLosses = 0
    if (this.failTries.size) this.failTries.delete(colKey)
    if (this.holdOff.size) { this.holdOff.delete(colKey); this.poolFullKeys.delete(colKey); this.evictedKeys.delete(colKey) }
    let at = 0, hadFull = false
    this.stats.makeMs += answer.ms
    this.stats.refused += answer.refused
    this.stats.boxes[answer.level].ms += answer.ms
    this.stats.boxes[answer.level].made += answer.sizes.length
    if (answer.pillarEvents && this.onPillarEvents) this.onPillarEvents(answer.pillarEvents)
    for (let i = 0; i < answer.sizes.length; i++) {
      const n = answer.sizes[i], sy = answer.y0 + i, from = at
      at += n
      this.stats.made++
      if (!level.holds(answer.sx, sy, answer.sz)) continue
      const slot = level.slot(answer.sx, sy, answer.sz)
      const state = level.state[slot]
      // Asked for again since (an edit reached it while it was being made, or the world became another): this answer is of what it was.
      if ((state !== FLYING && state !== STALE_FLYING) || level.asked[slot] !== answer.id) continue
      if (n === 0) {
        if (level.at[slot] >= 0) { this.deferFree(level.at[slot], level.size[slot]); level.at[slot] = -1; level.size[slot] = 0 }
        level.state[slot] = READY
        level.show(slot, 0, 0)
        continue
      }
      if (n === 1) {
        if (level.at[slot] >= 0) { this.deferFree(level.at[slot], level.size[slot]); level.at[slot] = -1; level.size[slot] = 0 }
        level.state[slot] = READY
        level.show(slot, (UNIFORM | answer.words[from]) >>> 0, SIDE)
        continue
      }
      let room = this.pool.take(n)
      if (room < 0 && this.freed.length > 0) {
        level.dirty = true
        this.flush()
        this.tookFlushes++
        room = this.pool.take(n)
      }
      if (room < 0 && level.at[slot] >= 0 && this.pool.canTakeAfterGiving(n, level.at[slot], level.size[slot])) {
        // Safely detach this slot's own old tree from `topBuffer` before returning its pool range (#543).
        const oldAt = level.at[slot], oldSize = level.size[slot]
        level.at[slot] = -1
        level.size[slot] = 0
        level.show(slot, 0, 0)
        this.deferFree(oldAt, oldSize)
        this.flushInternal(false)
        this.tookFlushes++
        room = this.pool.take(n)
      }
      if (room < 0) {
        mark(POOL_EVICT)
        this.tookEvicts++
        room = this.evictFor(n, level, slot, answer.sx, sy, answer.sz, state === STALE_FLYING)
      }
      if (room < 0) {
        this.stats.full++
        level.state[slot] = state === STALE_FLYING ? STALE : MISSING
        hadFull = true
        continue
      }
      if (level.at[slot] >= 0) this.deferFree(level.at[slot], level.size[slot])
      level.at[slot] = room
      level.size[slot] = n
      level.state[slot] = READY
      this.device.queue.writeBuffer(this.poolBuffer, room * 4, answer.words, from, n)
      this.tookWords += n
      // The root says which is the highest leaf that holds anything (tree.rs).
      level.show(slot, room, (((answer.words[from + 2] >>> 24) & 15) + 1) * 4)
    }
    level.dirty = true
    level.statsDirty = true
    if (hadFull) {
      this.poolFullKeys.add(colKey)
      this.holdOff.set(colKey, performance.now() + 2000)
    }
    if (answer.lacking) {
      this.stats.lacking++
      const n = (this.tries.get(colKey) ?? 0) + 1
      this.tries.set(colKey, n)
      this.again.push({ level: answer.level, sx: answer.sx, sz: answer.sz, y0: answer.y0, y1: answer.y0 + answer.sizes.length - 1, id: answer.id, due: performance.now() + Math.min(30_000, 2000 * 2 ** Math.min(n - 1, 4)) })
    } else if (this.tries.size) this.tries.delete(colKey)
    // A sector changed while it was being made is wanted again.
    if (!hadFull) this.plan ||= level.state.includes(STALE) || level.state.includes(MISSING)
  }

  /** Writes each changed box to the GPU, works out how much of it is whole, and returns deferred pool frees (#330). */
  flush() { this.flushInternal(true) }

  private flushInternal(wakePoolFull: boolean) {
    let ready = 0, wanted = 0, flying = 0, stale = 0, wholeLevels = 0
    for (const level of this.levels) {
      if (level.dirty) {
        level.dirty = false
        level.statsDirty = true
        this.roofs(level)
        this.device.queue.writeBuffer(this.topBuffer, level.index * this.stride * 4, level.top)
        this.grow(level)
        const w = level.whole, g = level.grid
        level.isWhole = w.high[0] - w.low[0] === g[0] && w.high[1] - w.low[1] === g[1] && w.high[2] - w.low[2] === g[2]
      }
      if (level.statsDirty) {
        level.statsDirty = false
        let r = 0, wa = 0, fl = 0, st = 0, words = 0
        const state = level.state, size = level.size
        for (let i = 0; i < state.length; i++) {
          const s = state[i]
          if (s >= READY) r++; else wa++
          if (s === FLYING || s === STALE_FLYING) fl++
          if (s >= STALE) st++
          words += size[i]
        }
        level.ready = r; level.wanted = wa; level.flying = fl; level.stale = st; level.words = words
        this.stats.boxes[level.index].words = words
      }
      ready += level.ready; wanted += level.wanted; flying += level.flying; stale += level.stale
      if (level.isWhole) wholeLevels++
    }
    this.drainFreed(wakePoolFull)
    this.stats.ready = ready
    this.stats.wanted = wanted
    this.stats.stale = stale
    this.stats.flying = flying
    this.stats.poolUsed = this.pool.used
    this.stats.wholeLevels = wholeLevels
  }

  /** Whether every box is whole but for a layer of sectors at each side: enough to follow the sun's lines through while the edges are still being made. */
  nearlyWhole(): boolean { return this.wholeFrom() === 0 }

  /**
   * The finest box from which every box is whole but for a layer of sectors at each side, itself and all coarser
   * (Infinity where the coarsest is not): the sun's lines through those can be followed while the finer boxes are
   * still being made (sun.ts `plan`).
   */
  wholeFrom(): number {
    let from = Infinity
    for (let i = this.levels.length - 1; i >= 0; i--) {
      const l = this.levels[i]
      if (!l.whole.high.every((h, a) => h - l.whole.low[a] >= l.grid[a] - 2)) break
      from = i
    }
    return from
  }

  /** How high the contents of each column of a level's slots reach, and of each 4 x 4 columns, and of the whole box. */
  private roofs(level: Level) {
    const [gx, gy, gz] = level.grid, slots = gx * gy * gz, columns = slots + (slots / 64) * 2, blocks = columns + gx * gz
    const NONE = -(1 << 30), roofs = new Int32Array(level.top.buffer, columns * 4, gx * gz + (gx * gz) / 16).fill(NONE)
    let roof = NONE
    const quarters = [NONE, NONE, NONE, NONE], o = level.origin
    for (let wz = 0; wz < gz; wz++) for (let wx = 0; wx < gx; wx++) {
      let high = NONE
      for (let wy = 0; wy < gy; wy++) {
        const slot = wx + gx * (wz + gz * wy)
        if (level.high[slot]) high = Math.max(high, level.key[slot * 3 + 1] * SIDE + level.high[slot])
      }
      roofs[wx + gx * wz] = high
      const block = blocks - columns + (wx >> 2) + (gx >> 2) * (wz >> 2)
      roofs[block] = Math.max(roofs[block], high)
      roof = Math.max(roof, high)
      // Which quarters the column is in: the eye's sector is the middle one of the box, and its row and its column
      // are in the quarters on both sides of them.
      const rx = (((wx - o[0]) % gx) + gx) % gx - (gx >> 1), rz = (((wz - o[2]) % gz) + gz) % gz - (gz >> 1)
      for (let q = 0; q < 4; q++) if ((q & 1 ? rx >= 0 : rx <= 0) && (q & 2 ? rz >= 0 : rz <= 0)) quarters[q] = Math.max(quarters[q], high)
    }
    const scale = 1 << level.index
    level.roof = roof === NONE ? -1e9 : roof * scale
    for (let q = 0; q < 4; q++) level.roofs[q] = quarters[q] === NONE ? -1e9 : quarters[q] * scale
  }

  /** The biggest box round the middle of a level in which every sector is made: from the middle sector, a face at a time, while the layer it would take in is all made. */
  private grow(level: Level) {
    const g = level.grid, o = level.origin
    if (Number.isNaN(o[0]) || Number.isNaN(o[1]) || Number.isNaN(o[2])) {
      level.whole = { low: [0, 0, 0], high: [0, 0, 0] }
      return
    }
    const made = (sx: number, sy: number, sz: number) => level.state[level.slot(sx, sy, sz)] >= READY
    const low: [number, number, number] = [o[0] + (g[0] >> 1), o[1] + (g[1] >> 1), o[2] + (g[2] >> 1)]
    const high: [number, number, number] = [low[0], low[1], low[2]]
    level.whole = { low, high }
    if (!made(low[0], low[1], low[2])) return
    high[0]++; high[1]++; high[2]++
    const layer = (axis: number, at: number) => {
      const a = (axis + 1) % 3, b = (axis + 2) % 3, p = [0, 0, 0]
      p[axis] = at
      for (p[a] = low[a]; p[a] < high[a]; p[a]++) for (p[b] = low[b]; p[b] < high[b]; p[b]++) if (!made(p[0], p[1], p[2])) return false
      return true
    }
    for (let grew = true; grew;) {
      grew = false
      for (let axis = 0; axis < 3; axis++) {
        if (low[axis] > o[axis] && layer(axis, low[axis] - 1)) { low[axis]--; grew = true }
        if (high[axis] < o[axis] + g[axis] && layer(axis, high[axis])) { high[axis]++; grew = true }
      }
    }
  }
}
