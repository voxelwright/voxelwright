// The world as the GPU holds it (#140). Round the camera lie boxes of sectors one inside the
// next: the innermost of the finest cells, each further one of cells twice as big covering
// twice as far. A box is a fixed number of slots; a sector's slot is its place in the world
// wrapped round the box, so moving the camera makes and drops sectors at the edges and moves
// nothing. Workers make the sectors; this file decides which, keeps their trees in one pool of
// words, and tells the shader which part of each box is whole enough to march.
import { stream, type Edit } from './edits.ts'
import type { Answer, Ask } from './worker.ts'
import { BAY, share, silent } from './bay.ts'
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
}

/** A run of the pool that is free. */
interface Run { at: number; size: number }

/** The pool of words every sector's tree lives in: first fit, neighbours joined when freed. */
class Pool {
  private free: Run[]
  used = 0
  constructor(words: number) { this.free = [{ at: 64, size: words - 64 }] }
  /** Room for `size` words, or -1. */
  take(size: number): number {
    size = (size + 63) & ~63
    for (let i = 0; i < this.free.length; i++) {
      const run = this.free[i]
      if (run.size < size) continue
      const at = run.at
      if (run.size === size) this.free.splice(i, 1)
      else { run.at += size; run.size -= size }
      this.used += size
      return at
    }
    return -1
  }
  give(at: number, size: number) {
    size = (size + 63) & ~63
    this.used -= size
    let i = 0
    while (i < this.free.length && this.free[i].at < at) i++
    this.free.splice(i, 0, { at, size })
    const here = this.free[i], next = this.free[i + 1], before = this.free[i - 1]
    if (next && here.at + here.size === next.at) { here.size += next.size; this.free.splice(i + 1, 1) }
    if (before && before.at + before.size === here.at) { before.size += here.size; this.free.splice(i, 1) }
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

/** A maker of sectors as the world keeps it: how many asks it has in hand, which, when each was sent, its last reported WASM bytes, and how to let it go. */
interface Maker { worker: Worker; busy: number; asked: Set<number>; askedAt: Map<number, number>; askedInfo: Map<number, { level: number; sx: number; sz: number }>; wasmBytes: number; lose: (failure?: MakerFailure, wait?: number) => void }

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
  private edits: Edit[] = []
  /** For each box, the edits that reach each column of its sectors, in order: a column made again is told only of those. */
  private reach: Map<number, Edit[]>[] = []
  private plan = true
  /** The boxes that moved in the last update. */
  moved: number[] = []
  stats: WorldStats
  private device: GPUDevice
  readonly options: WorldOptions

  constructor(device: GPUDevice, options: WorldOptions) {
    this.device = device
    this.options = options
    const { grid, levels, poolWords } = options
    if (grid.some((g) => g < 4 || (g & (g - 1)))) throw new Error('a box is 4, 8, 16 or 32 sectors a side')
    this.levels = Array.from({ length: levels }, (_, i) => new Level(i, grid))
    this.stride = this.levels[0].top.length
    this.pool = new Pool(poolWords)
    this.poolBuffer = device.createBuffer({ label: 'trees', size: poolWords * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    this.topBuffer = device.createBuffer({ label: 'boxes', size: this.stride * levels * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    this.stats = { ready: 0, wanted: 0, stale: 0, flying: 0, poolUsed: 0, poolWords, made: 0, makeMs: 0, full: 0, refused: 0, wholeLevels: 0, crashed: 0, lastFailure: null, lacking: 0, boxes: Array.from({ length: levels }, () => ({ made: 0, ms: 0, words: 0 })) }
    for (let i = 0; i < options.workers; i++) this.workers.push(this.hire())
  }

  /** A maker of sectors (worker.ts). One that fails is let go and another hired: what it was making is asked again. */
  private hire(): Maker {
    const worker = share(new Worker(new URL(`./worker.ts${BAY}`, import.meta.url), { type: 'module' }))
    const slot: Maker = { worker, busy: 0, asked: new Set<number>(), askedAt: new Map<number, number>(), askedInfo: new Map(), wasmBytes: 0, lose: () => {} }
    if (this.core) worker.postMessage({ core: this.core })
    worker.onmessage = (e: MessageEvent<Answer>) => {
      if (e.data.failed) {
        this.holdColumn(e.data)
        if (this.core && ++this.coreFails >= 3) {
          const droppedUrl = this.core
          this.core = null
          this.coreReverted = true
          this.onCoreReverted?.({ url: droppedUrl, failures: this.coreFails, message: String(e.data.failed) })
        }
        lose({
          cause: 'failed',
          message: String(e.data.failed).slice(0, 400),
          ...(e.data.stack ? { stack: String(e.data.stack).slice(0, 2048) } : {}),
          level: e.data.level,
          sx: e.data.sx,
          sz: e.data.sz,
        })
        return
      }
      if (typeof e.data.wasmBytes === 'number') slot.wasmBytes = e.data.wasmBytes
      slot.busy = Math.max(0, slot.busy - 1)
      slot.asked.delete(e.data.id)
      slot.askedAt.delete(e.data.id)
      slot.askedInfo.delete(e.data.id)
      this.take(e.data)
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
  /** Pool ranges waiting for `flush()` to upload updated `topBuffer` before returning to `this.pool` (#330). */
  private freed: { at: number; size: number }[] = []
  private deferFree(at: number, size: number) { this.freed.push({ at, size }) }
  private drainFreed() {
    if (!this.freed.length) return
    for (let i = 0; i < this.freed.length; i++) {
      const f = this.freed[i]
      this.pool.give(f.at, f.size)
    }
    this.freed.length = 0
    if (this.poolFullKeys.size) {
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
    this.touch(e, true)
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
    this.edits = []
    this.reach = []
    this.failTries.clear()
    this.holdOff.clear()
    this.poolFullKeys.clear()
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
    for (const key of ['levels', 'pool', 'poolBuffer', 'topBuffer', 'edits', 'reach'] as const) { const mine = this[key]; (this as Record<string, unknown>)[key] = other[key]; (other as unknown as Record<string, unknown>)[key] = mine }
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
        if (list) list.push(e); else columns.set(key, [e])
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
    this.plan = true
  }

  /** The edits that reach a column of the finest box's sectors, in order. */
  reaching(sx: number, sz: number): readonly Edit[] { return this.reach[0]?.get(column(sx, sz)) ?? [] }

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
  update(eye: readonly [number, number, number]) {
    this.moved.length = 0
    const ex = eye[0], ey = eye[1], ez = eye[2]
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
    }
    const now = performance.now()
    if (this.again.length) this.retry()
    if (this.holdOff.size) {
      let woke = false
      for (const [k, due] of this.holdOff) {
        if (due <= now) { this.holdOff.delete(k); this.poolFullKeys.delete(k); woke = true }
      }
      if (woke) this.plan = true
    }
    if (this.rehires.length) {
      for (let i = this.rehires.length - 1; i >= 0; i--) if (this.rehires[i] <= now) { this.rehires.splice(i, 1); this.workers.push(this.hire()) }
    }
    // A worker that has gone silent, or whose in-flight column ask has stalled past the watchdog, is replaced, and what
    // it was making is held off as a failed column is (#392): a column that stalls every worker is not handed straight
    // to the next.
    const askLimit = Math.max(this.patience, 15_000)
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
    if (this.plan) this.replan(eye)
    this.send()
    this.flush()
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
        const far = Math.hypot((sx + 0.5) * size - eye[0], (sz + 0.5) * size - eye[2]) / size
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
        const reach = this.reach[ask.level]?.get(column(ask.sx, ask.sz)) ?? []
        const size = SIDE << ask.level, f = this.fineScale
        // (the far model knows the world's cells; the sector's are the finest, #397)
        if (ask.level >= this.farFrom && reach.length === 0 && this.farCovered?.(Math.floor((ask.sx * size) / f), Math.floor((ask.sz * size) / f), Math.ceil(((ask.sx + 1) * size) / f), Math.ceil(((ask.sz + 1) * size) / f))) {
          // Past the far model's handover where verified far-model ground is already resident: skip fetching redundant coarse tiles.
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
        if (reach.length >= 8) this.tidy(reach, ask.level, ask.sx, ask.sz)
        const edits = stream(reach)
        const heights = new Int32Array(reach.length * 2)
        for (let i = 0; i < reach.length; i++) { heights[i * 2] = reach[i].box[1]; heights[i * 2 + 1] = reach[i].box[4] }
        w.busy++
        const askId = this.nextId++
        w.asked.add(askId)
        w.askedAt.set(askId, performance.now())
        w.askedInfo.set(askId, { level: ask.level, sx: ask.sx, sz: ask.sz })
        w.worker.postMessage({ id: askId, level: ask.level, sx: ask.sx, sz: ask.sz, y0: ask.y0, y1: ask.y1, edits, heights, fine: this.options.fine, bricks: this.options.bricks } satisfies Ask, [edits.buffer, heights.buffer])
      }
    }
  }

  /**
   * A column's edits made fewer: once eight of them are rows, its rows are compacted using size-tiered (LSM-style)
   * merging so arriving small rubble edits never force re-merging a 100k-run collapse wave every 8 edits on the main
   * thread. Balls stay before merged rows (the core applies later balls to earlier rows, preserving exact order).
   * With an edit of finer cells among them the order is kept: each run of edits of rows becomes one.
   */
  private tidy(reach: Edit[], level: number, sx: number, sz: number) {
    const size = SIDE << level, out: Edit[] = []
    // `merge` (the core's `merge_rows`) takes the column in the world's cells, at the world's coarseness (#397).
    const f = this.fineScale, lod = Math.max(0, level - (this.options.fine ?? 0))
    const x0 = Math.floor((sx * size) / f), x1 = Math.ceil(((sx + 1) * size) / f), z0 = Math.floor((sz * size) / f), z1 = Math.ceil(((sz + 1) * size) / f)
    const rows = (e: Edit) => e.words[0] === 1 || e.words[0] === 2
    const fine = (e: Edit) => e.words[0] === 3 || e.words[0] === 4
    const compact = (e: Edit) => e.words[0] === 0 || e.words[0] === 5
    const merge = (edits: Edit[]) => this.options.merge(edits, lod, x0, x1, z0, z1)
    if (!reach.some(fine)) {
      // Size-tiered compaction of contiguous `rows` runs between compact edits (`Ball` tag 0 / `Boxes` tag 5):
      // never re-merges the full 500-edit history on the main thread when a few rubble edits arrive after a `Boxes` wave.
      let changed = false
      for (let i = 0; i < reach.length;) {
        if (!rows(reach[i])) { out.push(reach[i++]); continue }
        let j = i
        while (j < reach.length && rows(reach[j])) j++
        if (j - i < 8) {
          for (let k = i; k < j; k++) out.push(reach[k])
        } else {
          // Within a long contiguous rows run, keep a large already-merged head untouched until tail reaches 25% of it.
          let cut = i, tailWords = 0
          for (let k = j - 1; k >= i; k--) {
            const w = reach[k].words.length
            if (k < j - 2 && w >= 20_000 && w >= tailWords * 4) { cut = k + 1; break }
            tailWords += w
          }
          for (let k = i; k < cut; k++) out.push(reach[k])
          if (j - cut >= 2) { out.push(merge(reach.slice(cut, j))); changed = true }
          else if (cut < j) out.push(reach[cut])
        }
        i = j
      }
      if (!changed) {
        // Also collapse across compact edits only when unmerged `rows` count stays high AND total row words stay bounded.
        let rowCount = 0, rowWords = 0
        for (let i = 0; i < reach.length; i++) if (rows(reach[i])) { rowCount++; rowWords += reach[i].words.length }
        if (rowCount < 24 || rowWords > 160_000) return
        out.length = 0
        out.push(...reach.filter(compact), merge(reach))
      }
    } else for (let i = 0; i < reach.length;) {
      let j = i
      while (j < reach.length && rows(reach[j])) j++
      if (j - i >= 2) out.push(merge(reach.slice(i, j)))
      else if (j > i) out.push(reach[i])
      if (j < reach.length) out.push(reach[j])
      i = j + 1
    }
    reach.length = 0
    reach.push(...out)
  }

  /** A worker's answer: keep each sector that is still wanted. */
  private take(answer: Answer) {
    const level = this.levels[answer.level]
    const colKey = columnKey(answer.level, answer.sx, answer.sz)
    this.coreFails = 0
    this.errorLosses = 0
    if (this.failTries.size) this.failTries.delete(colKey)
    if (this.holdOff.size) { this.holdOff.delete(colKey); this.poolFullKeys.delete(colKey) }
    let at = 0, hadFull = false
    this.stats.makeMs += answer.ms
    this.stats.refused += answer.refused
    this.stats.boxes[answer.level].ms += answer.ms
    this.stats.boxes[answer.level].made += answer.sizes.length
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
        room = this.pool.take(n)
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
  flush() {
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
    this.drainFreed()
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
