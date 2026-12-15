// The world as the GPU holds it (#140). Round the camera lie boxes of sectors one inside the
// next: the innermost of the finest cells, each further one of cells twice as big covering
// twice as far. A box is a fixed number of slots; a sector's slot is its place in the world
// wrapped round the box, so moving the camera makes and drops sectors at the edges and moves
// nothing. Workers make the sectors; this file decides which, keeps their trees in one pool of
// words, and tells the shader which part of each box is whole enough to march.
import { holdsFiner, ownershipMasks, rowMask, rows, stream, streamForColumn, type DisplayHits, type Edit, type TransientEditGroup } from './edits.ts'
import { maxMergeWordsOf, planTidy } from './tidy.ts'
import { mark, BOX_SHIFT, POOL_EVICT, TILE_SWAP } from './pace-probe.ts'
import { streamAhead, streamAsk, streamMoved, streamOn, streamTake, streamUpdate } from './stream-probe.ts'
import { createVelocityTracker, lookahead, type LookaheadParams } from './perf-mode.ts'
import { releaseBuffer } from './wasm.ts'
import type { SunBoxShift } from './sun.ts'
import { SECTOR_UPLOAD_BUDGET_DESKTOP_BYTES, SECTOR_UPLOAD_BUDGET_PHONE_BYTES, SectorUploadRing } from './sector-upload.ts'
import { corridorWeight, type StreamHint } from './road-stream.ts'
import { BREADCRUMB_TTL_MS, BreadcrumbTrail, ClipmapCenterBias } from './stream-traversal.ts'
import type { Answer, Ask, DrainedPillarEvents, PillarAnswer, PillarAsk, PillarCommand, TidyAnswer, TidyAsk, WorkerAnswer } from './worker.ts'
import { cableKindToCode } from './contraptions-cable.ts'
import type {
  CableChainPartSpec,
  CableSnapRecord,
  EqsCandidateRecord,
  PancakeEventRecord,
  SightSampleRecord,
  SteamEventRecord,
  StressCreakRecord,
  ThrusterPartSpec,
} from './contraptions.ts'
import { BAY, bootCoreModule, bootCoreURL, workerBuild, DEVICE, end, FURNITURE_ON, levels as bayLevels, lookaheadOf, ON as BAY_ON, recordBreadcrumb, share, silent, TIER, TIER_CODE } from './bay.ts'
import { rehireDelay } from './worker-recovery.ts'
import { noteBusy } from './stall-blame.ts'
import { BrickPages, type EditHooks, type PageHooks } from './paged-bricks.ts'
import { Level, SLOT, mod } from './world-slots.ts'
// Slot states (world-slots.ts owns them) as this module's own constants: hot loops below compare against them per
// slot, and an imported binding is read through its module cell on every use, which measured ~6% slower (#1685).
const { MISSING, QUEUED, FLYING, READY, STALE, STALE_FLYING } = SLOT
import { JobLedger, beginJob, settleJob, type JobColumn } from './world-jobs.ts'

export const SIDE = 64
const UNIFORM = 0x80000000
/**
 * What the shader reads for a slot whose sector is not made yet (MISSING, QUEUED or FLYING, #1616): a uniform sector of
 * kind 0. Every reader that decodes a word takes that for air (kind 0 is air), and no made sector has it (an all-air
 * sector's word is 0 with its mask bit clear, and a uniform answer of kind 0 is shown as that). Its mask bit is set and
 * its column's roof is the box's top, so the march (march-trace/core.ts) always comes to read it and goes on in the next
 * coarser box for that sector alone. Only the march, its beam and shading's neighbour probes look past `whole`.
 */
export const UNREADY = 0x80000000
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

export interface ColumnAskRankInput {
  readonly far: number
  readonly levelIndex: number
  readonly inFrustum: boolean
  readonly inDriveCone: boolean
  readonly movingFast: boolean
  readonly farFrom: number
  readonly stale: boolean
  /** True when inside the next 200 m (2000 cells) forward driving cone at L0..L2 (#1613). */
  readonly forwardNear200m?: boolean
  /** True for L0 columns within the 28 m 360-deg immediate safety ring around the eye (#1659). */
  readonly nearL0Ring?: boolean
  /** True for L0 columns inside the active 30-deg forward driving cone (#1654). */
  readonly inCone30?: boolean
  readonly corridor?: number
  readonly skirt?: boolean
  readonly interior?: boolean
}

export function columnAskRank(input: ColumnAskRankInput): number {
  if (input.stale) return -1
  if (input.nearL0Ring) {
    return input.inFrustum ? 0.05 * Math.max(0, input.far) : 1.1 + 0.08 * Math.max(0, input.far)
  }
  if (input.inCone30) return 0.15 + 0.12 * Math.max(0, input.far)
  if (input.corridor) return 0.15 * Math.max(0, input.far) + 6 * (1 - input.corridor)
  if (input.skirt) return 1.8 + Math.max(0, input.far) * 0.12
  const inForward = input.movingFast && input.inFrustum && input.inDriveCone
  const levelBias = inForward ? input.levelIndex * 0.15 : -input.levelIndex * 0.05
  // Keep all non-stale ranks >= 0 so `stale` (-1) always wins, while prioritizing L0/L1/L2 inside the next 200 m forward cone (#1613).
  const near200Penalty = input.forwardNear200m
    ? (input.levelIndex === 0 ? 0 : input.levelIndex === 1 ? 3.0 : 4.5)
    : 6.0
  const conePenalty = input.movingFast && !input.inDriveCone ? 6 : 0
  return (input.interior ? 15 : 0) + Math.max(0, input.far + levelBias) + near200Penalty + conePenalty + (input.inFrustum ? 0 : 25) + (input.levelIndex >= input.farFrom ? 100 : 0)
}

export const columnKey = (level: number, sx: number, sz: number) => level * 4294967296 + (sx & 0xffff) * 65536 + (sz & 0xffff)

/** Camera horizontal frustum for frustum-first sector scheduling and `seen.near` readiness (#840). */
export interface WorldFrustum {
  /** Camera eye in finest cells. */
  readonly eye: readonly [number, number, number]
  /** Camera unit forward vector. */
  readonly forward: readonly [number, number, number]
  /** Camera unit right vector. */
  readonly right: readonly [number, number, number]
  /** Camera horizontal half-FOV tangent (`tanHalf * aspect`). */
  readonly tanHalfX: number
}

export interface WorldOptions {
  /** Sectors a side of every box: across, up, deep. Multiples of 4. */
  grid: readonly [number, number, number]
  /** Optional per-level box dimensions (multiples of 4); overrides `grid` for each level index when provided (#1654). */
  levelGrids?: readonly (readonly [number, number, number])[]
  levels: number
  /** How many words of trees the GPU keeps. */
  poolWords: number
  /** Optional compiled roadFinish function supplied by the game. */
  roadMaterial?: string
  /** Surveyed facades can run diagonally across the cell grid. */
  surveyedWalls?: boolean
  workers: number
  /** How many times finer than the core's own the finest cells here are (#259, an experiment; worker.ts). */
  fine?: number
  /** Whether cells may hold cells a quarter their size (#259, an experiment): the marcher then walks them (march.ts BLOCK). */
  bricks?: boolean
  /** Encode 10 cm sectors with live BrickTopo attribute blocks (#1741). */
  brickmap?: boolean
  /** Opt-in BMD2 receiver for the standard SF clipmaps. */
  pagedCore?: WebAssembly.Module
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
  /** Enables compact phone 8×8 L0 symmetric centering and 1-sector outer halo staging (#1659). Defaults to `DEVICE === 'phone'`. */
  compactL0?: boolean
  /** Overrides `stageAhead` byte ceiling (bytes) for deterministic staging tests (#1659). */
  maxStagedBytes?: number
  /** Overrides `stageAhead` entry count ceiling for deterministic staging tests (#1659). */
  maxStagedCount?: number
  /** Pure Studio Podium world mode (#630): flat floor + turntable with zero buildings/roads. */
  podium?: boolean
  /** The street's lamps, signs and poles are cells in this picture: whoever draws it has no shapes of its own for them (#1450). */
  furnitureAsCells?: boolean
}

/** A run of the pool that is free. */
interface Run { at: number; size: number }
/** A column the plan wants made: sectors `y0..y1` of column `sx, sz` of box `level`; `ahead` for one outside the box. */
interface ColumnAsk { level: number; sx: number; sz: number; y0: number; y1: number; rank: number; ahead?: boolean }

/** Exact-dividing slab size classes (words, multiples of 64). Every class divides `SLAB_PAGE_WORDS` (12,288) with zero remainder (#1617). */
export const SLAB_PAGE_WORDS = 12_288
export const SLAB_MIN_POOL_WORDS = 65_536
export const SLAB_CLASSES: readonly number[] = [64, 128, 192, 256, 384, 512, 768, 1024, 1536, 2048, 3072, 4096]
export const MAX_SLAB_WORDS = SLAB_CLASSES[SLAB_CLASSES.length - 1]

interface SlabPage {
  readonly base: number
  readonly cls: number
  readonly slotWords: number
  readonly totalSlots: number
  usedCount: number
  /** Stack of free slot indices `[0 .. totalSlots - 1]`. */
  readonly freeStack: Int32Array
  freeTop: number
}

export interface PoolSlabStats {
  readonly slabEnabled: boolean
  readonly slabPages: number
  readonly slabUsedWords: number
  readonly slabFreeWords: number
  readonly directFreeRuns: number
  readonly largestFreeWords: number
  readonly freeWords: number
  readonly usedWords: number
  readonly capacityWords: number
}

/**
 * The pool of words every sector's tree lives in (#140, #1617):
 * fixed-size slab/page buckets (`SLAB_CLASSES` carved from `SLAB_PAGE_WORDS` pages) for small/medium
 * sectors (`<= 4096` words) on city-scale pools (`>= 65,536` words), backed by a coalescing best-fit
 * page free-list for large allocations, empty-page reclamation, and tiny test pools.
 */
export class Pool {
  private free: Run[]
  /** Active slab pages sorted strictly ascending by `base` for O(log P) `give()` / `slabClassAt()` lookup. */
  private pages: SlabPage[] = []
  /** Non-full slab pages per size class; pops from the fullest partial page so nearly-empty pages drain and return to `free`. */
  private partial: SlabPage[][] = SLAB_CLASSES.map(() => [])
  readonly slabEnabled: boolean
  capacity: number
  used = 0
  constructor(words: number) {
    this.capacity = Math.max(0, words - 64)
    this.slabEnabled = this.capacity >= SLAB_MIN_POOL_WORDS
    this.free = this.capacity > 0 ? [{ at: 64, size: this.capacity }] : []
  }
  /** Maps a word count `<= MAX_SLAB_WORDS` to its slab size-class index, or -1 for large direct allocations. */
  classOf(size: number): number {
    const aligned = (size + 63) & ~63
    if (aligned <= 0 || aligned > MAX_SLAB_WORDS) return -1
    for (let i = 0; i < SLAB_CLASSES.length; i++) {
      if (aligned <= SLAB_CLASSES[i]) return i
    }
    return -1
  }
  private findSlabPage(at: number): SlabPage | null {
    const pages = this.pages
    let lo = 0, hi = pages.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const p = pages[mid]
      if (at < p.base) hi = mid - 1
      else if (at >= p.base + SLAB_PAGE_WORDS) lo = mid + 1
      else return p
    }
    return null
  }
  /** Slab size-class index owning pool offset `at`, or -1 if `at` is a direct free-list allocation. */
  slabClassAt(at: number): number {
    if (!this.slabEnabled || !this.pages.length) return -1
    const p = this.findSlabPage(at)
    return p ? p.cls : -1
  }
  /** True if freeing the single allocation at `at` would empty its entire slab page and return `SLAB_PAGE_WORDS` to `free` (#1617). */
  wouldEmptySlabPage(at: number): boolean {
    if (!this.slabEnabled || !this.pages.length) return false
    const p = this.findSlabPage(at)
    return p !== null && p.usedCount <= 1
  }
  /** Actual words charged to `this.used` for an allocation at `at` of logical size `size`. */
  allocatedWords(at: number, size: number): number {
    if (this.slabEnabled && this.pages.length) {
      const p = this.findSlabPage(at)
      if (p) return p.slotWords
    }
    return (size + 63) & ~63
  }
  /** Diagnostic snapshot for fragmentation & slab-bucket regression checks (#1617). */
  slabStats(): PoolSlabStats {
    let slabUsedWords = 0, slabFreeWords = 0
    for (let i = 0; i < this.pages.length; i++) {
      const p = this.pages[i]
      slabUsedWords += p.usedCount * p.slotWords
      slabFreeWords += p.freeTop * p.slotWords
    }
    return {
      slabEnabled: this.slabEnabled,
      slabPages: this.pages.length,
      slabUsedWords,
      slabFreeWords,
      directFreeRuns: this.free.length,
      largestFreeWords: this.largestFree(),
      freeWords: this.freeWords(),
      usedWords: this.used,
      capacityWords: this.capacity,
    }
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
  /** Number of free runs currently tracked in the main free-list (diagnostic for fragmentation). */
  get runs(): number { return this.free.length }
  /** Total free words across all runs and unused slab slots. */
  freeWords(): number { return this.capacity - this.used }
  /** Size of the largest contiguous free run (or largest available slab slot), in words. */
  largestFree(): number {
    let best = 0
    for (let i = 0; i < this.free.length; i++) if (this.free[i].size > best) best = this.free[i].size
    if (this.slabEnabled) {
      for (let c = SLAB_CLASSES.length - 1; c >= 0; c--) {
        if (SLAB_CLASSES[c] <= best) break
        if (this.partial[c].length > 0) { best = SLAB_CLASSES[c]; break }
      }
    }
    return best
  }
  /** Current sorted main free runs (read-only view for coalescing eviction planning). */
  freeRuns(): readonly Run[] { return this.free }
  private takeDirect(aligned: number): number {
    let bestIdx = -1, bestSize = Infinity
    for (let i = 0; i < this.free.length; i++) {
      const run = this.free[i]
      if (run.size < aligned) continue
      if (run.size === aligned) { bestIdx = i; break }
      if (run.size < bestSize) { bestSize = run.size; bestIdx = i }
    }
    if (bestIdx < 0) return -1
    const run = this.free[bestIdx], at = run.at
    if (run.size === aligned) this.free.splice(bestIdx, 1)
    else { run.at += aligned; run.size -= aligned }
    return at
  }
  private giveDirect(at: number, aligned: number): void {
    let lo = 0, hi = this.free.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.free[mid].at < at) lo = mid + 1
      else hi = mid
    }
    this.free.splice(lo, 0, { at, size: aligned })
    const here = this.free[lo], next = this.free[lo + 1], before = this.free[lo - 1]
    if (next && here.at + here.size === next.at) { here.size += next.size; this.free.splice(lo + 1, 1) }
    if (before && before.at + before.size === here.at) { before.size += here.size; this.free.splice(lo, 1) }
  }
  private insertPage(page: SlabPage): void {
    const pages = this.pages
    let lo = 0, hi = pages.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (pages[mid].base < page.base) lo = mid + 1
      else hi = mid
    }
    pages.splice(lo, 0, page)
  }
  private removePage(page: SlabPage): void {
    const pages = this.pages
    let lo = 0, hi = pages.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      if (pages[mid].base < page.base) lo = mid + 1
      else if (pages[mid].base > page.base) hi = mid - 1
      else { pages.splice(mid, 1); return }
    }
  }
  /** Room for `size` words (O(1) slab bucket on city pools for `<= 4096` words, coalescing best-fit otherwise), or -1. */
  take(size: number): number {
    const aligned = (size + 63) & ~63
    if (aligned <= 0) return -1
    if (this.slabEnabled && aligned <= MAX_SLAB_WORDS) {
      const cls = this.classOf(aligned)
      const list = this.partial[cls]
      let page: SlabPage | undefined
      if (list.length > 0) {
        // Pick the fullest partial page so nearly-empty pages drain and return cleanly to the main free-list.
        let bestIdx = 0
        let bestUsed = list[0].usedCount
        for (let i = 1; i < list.length; i++) {
          if (list[i].usedCount > bestUsed) { bestUsed = list[i].usedCount; bestIdx = i }
        }
        page = list[bestIdx]
        if (page.freeTop === 1) {
          list[bestIdx] = list[list.length - 1]
          list.pop()
        }
      } else {
        const base = this.takeDirect(SLAB_PAGE_WORDS)
        if (base >= 0) {
          const slotWords = SLAB_CLASSES[cls]
          const totalSlots = SLAB_PAGE_WORDS / slotWords
          const freeStack = new Int32Array(totalSlots)
          for (let i = 0; i < totalSlots; i++) freeStack[i] = totalSlots - 1 - i
          page = { base, cls, slotWords, totalSlots, usedCount: 0, freeStack, freeTop: totalSlots }
          this.insertPage(page)
          if (totalSlots > 1) list.push(page)
        }
      }
      if (page) {
        const slotIdx = page.freeStack[--page.freeTop]
        page.usedCount++
        this.used += page.slotWords
        return page.base + slotIdx * page.slotWords
      }
      // Pool near 100% full with no full 12,288-word page left: fall back to direct free-list so tail space is usable.
    }
    const at = this.takeDirect(aligned)
    if (at < 0) return -1
    this.used += aligned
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
  /** Whether freeing `[at, at + oldSize)` would immediately satisfy a `take(size)` call. */
  canTakeAfterGiving(size: number, at: number, oldSize: number): boolean {
    const need = (size + 63) & ~63
    if (this.slabEnabled && this.pages.length) {
      const p = this.findSlabPage(at)
      if (p) {
        if (need <= MAX_SLAB_WORDS && this.classOf(need) === p.cls) return true
        if (p.usedCount === 1) return this.coalescedSize(p.base, SLAB_PAGE_WORDS) >= need
        return false
      }
    }
    return this.coalescedSize(at, oldSize) >= need
  }
  give(at: number, size: number) {
    if (this.slabEnabled && this.pages.length) {
      const p = this.findSlabPage(at)
      if (p) {
        const wasFull = p.freeTop === 0
        const slotIdx = (at - p.base) / p.slotWords
        p.freeStack[p.freeTop++] = slotIdx
        p.usedCount--
        this.used -= p.slotWords
        const list = this.partial[p.cls]
        if (p.usedCount === 0) {
          if (!wasFull) {
            const idx = list.indexOf(p)
            if (idx >= 0) { list[idx] = list[list.length - 1]; list.pop() }
          }
          this.removePage(p)
          this.giveDirect(p.base, SLAB_PAGE_WORDS)
        } else if (wasFull) {
          list.push(p)
        }
        return
      }
    }
    const aligned = (size + 63) & ~63
    this.used -= aligned
    this.giveDirect(at, aligned)
  }
}

function isRim(l: Level, x: number, y: number, z: number): boolean {
  const o = l.origin, g = l.grid
  return x === o[0] || x === o[0] + g[0] - 1 || y === o[1] || y === o[1] + g[1] - 1 || z === o[2] || z === o[2] + g[2] - 1
}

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
  /** Columns' edits sent to a maker to be merged (`tidyOnMakers`, #704), the merges kept, and those let go (the column's edits changed meanwhile, or the maker failed). */
  tidiesAway: number
  tidiesKept: number
  tidiesDropped: number
  /** Count of near-frustum L0 columns encountered un-uploaded after `seen.near` (#1613). */
  lateSectorInFrustum: number
  /** Hot GPU sectors restored directly from the 10-15 s breadcrumb cache on U-turn with zero re-baking (#1617). */
  breadcrumbHits: number
  /** Stale queued asks cancelled when they swung behind the camera during a turn burst (#1617). */
  turnBurstCancelled: number
}

/**
 * For a worker ask, walk the strokes backwards to include the history
 * required by each owner. On retirement, walk later strokes forwards to
 * find the sections whose answers may have changed. Each record can
 * extend either end by at most one sector, regardless of its row order.
 */
function seamRange(edits: readonly Edit[], start: number, x0: number, x1: number, low: number, high: number, z0: number, z1: number, history: boolean) {
  let strokes: { words: Int32Array; begin: number; end: number; shift: number }[] | undefined
  for (let i = start; i < edits.length; i++) {
    const { words, box } = edits[i]
    if (box[0] >= x1 || box[3] <= x0 || box[2] >= z1 || box[5] <= z0) continue
    holdsFiner(words, (begin, end, shift) => { (strokes ??= []).push({ words, begin, end, shift }) })
  }
  if (strokes) for (let j = 0; j < strokes.length; j++) {
    const { words, begin, end, shift } = strokes[history ? strokes.length - 1 - j : j]
    const floor = low, ceiling = high
    for (let k = begin; k < end; k += 5) {
      const y = words[k + 2] >> shift
      // A floor reads two support layers below. A ceiling reads one
      // headroom layer above. Follow the opposite direction on retirement.
      const below = history ? y === floor - 1 || y === floor - 2 : y === floor
      const above = history ? y === ceiling : y === ceiling - 1 || y === ceiling - 2
      if (!below && !above) continue
      const z = words[k + 3] >> shift
      if (z < z0 || z >= z1 || words[k] >= words[k + 1] || (words[k] >> shift) >= x1 || ((words[k + 1] - 1) >> shift) < x0) continue
      if (below) low = floor - SIDE
      if (above) high = ceiling + SIDE
    }
  }
  return [low, high] as const
}

/** A maker of sectors as the world keeps it: how many asks it has in hand, which, when each was sent, its last reported WASM bytes, whether it is draining to recycle, and how to let it go. */
interface Maker { worker: Worker; busy: number; asked: Set<number>; askedAt: Map<number, number>; askedInfo: Map<number, { level: number; sx: number; sz: number }>; pillarIds: Set<number>; wasmBytes: number; baseWasmBytes: number; consecutiveHardRecycles: number; retiring: boolean; lastTrimAt: number; softDeferStartAt: number; lastTiles: [string, string, string]; lose: (failure?: MakerFailure, wait?: number) => void }

// Even a small hit can be structural. Keep the whole support volume
// until the mover classifies it. The wide pass snaps to 64-cell sectors
// and can continue into higher storeys.
function needsSupportCheck([x0, y0, z0, x1, y1, z1]: Edit['box'], hit: Edit) {
  const [, x, y, z, radius] = hit.words
  const wide = radius >= 12
  const side = wide ? 192 : 80
  const below = wide ? 128 : 48
  return x - side < x1 && x + side > x0 && y - below < y1 && (wide || y + 176 > y0) &&
    z - side < z1 && z + side > z0
}

/** Shared zero-run words buffer replacing pruned distant `Runs`/`Rows` edits on phone while preserving each tombstone's `box` so `world.swap([])` and `sun.spoil()` still invalidate every resident GPU sector and shadow tile (#544). */
const PRUNED_WORDS = Int32Array.of(2, 0)
const RETIRED_EDIT: Edit = { words: PRUNED_WORDS, box: [0, 0, 0, 0, 0, 0] }
/** Releases an exclusively owned `Edit.words` backing store synchronously on retirement/pruning (#544). */
function releaseOwnedEditWords(edit: Edit): void {
  const w = edit.words
  if (w !== PRUNED_WORDS && w.byteLength > 0 && w.byteOffset === 0 && w.byteLength === w.buffer.byteLength) {
    releaseBuffer(w.buffer)
  }
}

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

/** A recently traversed L0/L1 GPU sector parked in `Pool` for up to 14 s so a 180-deg J-turn reuses it with zero re-baking (#1617). */
interface CachedBreadcrumbSector {
  readonly level: number
  readonly sx: number
  readonly sy: number
  readonly sz: number
  readonly at: number
  readonly size: number
  readonly word: number
  readonly high: number
  readonly touchedAt: number
  readonly flushEpoch: number
}

const breadcrumbSectorKey = (level: number, sx: number, sy: number, sz: number): string => `${level}:${sx},${sy},${sz}`

export class World {
  levels: Level[]
  pool: Pool
  paged?: BrickPages
  onPagePatch: ((patch: Uint32Array | null, damage?: Uint32Array) => void) | null = null
  onPageRetire: ((id: number, transient?: TransientEditGroup) => EditHooks) | null = null
  poolBuffer: GPUBuffer
  topBuffer: GPUBuffer
  /** Coalesced ring-buffered staging uploader for sector tree words (#1617). */
  readonly uploadRing: SectorUploadRing
  /** Strict per-frame sector GPU upload byte budget during live play (`takeBudgetMs > 0`, #1617). */
  uploadBudgetBytes: number
  private frameUploadBytes = 0
  private pagedReclaims = 0
  private flushEpoch = 0
  private flushedLevelsScratch: boolean[] = []
  /** Words a level takes in the top buffer (level 0's length; kept for uniform-grid callers). */
  readonly stride: number
  /** Starting word offset of each level's section in `topBuffer` (#1654). */
  levelOffsets: number[]
  /** Starting word offset of the L0 arrival-fade table in `topBuffer` (#1654). */
  fadeOffset: number
  private readonly arrivals: Float64Array
  private readonly fade: Uint32Array<ArrayBuffer>
  private fadeUntil = 0
  private workers: Maker[] = []
  private asks: ColumnAsk[] = []
  // The toroidal slots still belong to the rear edge until the next shift. Park
  // maker replies outside the box, then publish them only after the slot changes hands.
  /** Ask ids, the build they were asked of, and look-ahead jobs in flight (world-jobs.ts). Per world: never traded. */
  private readonly jobs = new JobLedger()
  /** Look-ahead jobs in flight, cancelled ones included (diagnostic, #1685). */
  get aheadInFlight(): number { return this.jobs.aheadCount }
  /** Merges sent to makers and not yet answered (diagnostic, #1685). */
  get tidiesInFlight(): number { return this.tidyPending.size }
  private readonly staged = new Map<number, Answer>()
  private stagedBytes = 0
  private stagedClaimedThisPlan = 0
  stagedHits = 0
  stagedEvictions = 0
  workerRecycles = 0
  private readonly compactL0Enabled: boolean
  private readonly maxStagedBytesOverride: number | undefined
  private readonly maxStagedCountOverride: number | undefined
  /** Current bytes held in the ahead/halo staging cache (`stageAhead`, #1659). */
  get stagedByteCount(): number { return this.stagedBytes }
  /** Current number of columns held in the ahead/halo staging cache (`stageAhead`, #1659). */
  get stagedCount(): number { return this.staged.size }
  /** True only for a compact 8×8 L0 box on the phone tier (or explicit `compactL0` option), keeping desktop/handheld forward bias untouched (#1659). */
  private isCompactPhoneL0(level: Level | undefined): boolean {
    return Boolean(this.compactL0Enabled && level && level.index === 0 && level.grid[0] <= 8 && level.grid[2] <= 8)
  }
  private nextPillarId = 1
  private pillarPending = new Map<number, { resolve: (reply: PillarAnswer) => void; reject: (err: Error) => void }>()
  /** Optional callback receiving drained systemic physics & chemistry events from workers (#601). */
  onPillarEvents: ((events: DrainedPillarEvents) => void) | null = null
  private edits: Edit[] = []
  private editSeqs: number[] = []
  private editSeq = 0
  private lastFineSeq = 0
  private retiredEdits = 0
  private editsBytes = 0
  /** Live edit words, excluding the spatial index and GPU buffers. */
  get editBytes(): number { return this.editsBytes }
  /** Cumulative bytes written to the tree pool and top pointers, including ordinary terrain. */
  uploadBytes = 0
  /** One retirement decision covers all drawing records for the group. */
  private transientEdits = new Map<TransientEditGroup, number[]>()
  private transientBytes = 0
  /** Borrow the bridge's unfinished crater edits until its solver cuts land.
   * A replacement mover needs the intersecting shell in the edit replay. */
  pendingDisplayHits: DisplayHits | null = null
  onRetireWalkIns: ((groups: number[], edits: readonly Edit[]) => void) | null = null
  onRetireTransient: ((groups: readonly TransientEditGroup[], edits: readonly Edit[]) => void) | null = null
  private editFocus: [number, number] | null = null
  private prunedEditFocus: [number, number] | null = null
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
  private readonly workerGrowthHeadroomBytes: number
  private readonly recycleCooldownMs: number
  private plan = true
  /** Active camera frustum for frustum-first column prioritization, and whether to defer back-hemisphere & coarse levels until `seen.near` (#840). */
  private hasFrustum = false
  private frustumOnly = false
  private fEyeX = 0
  private fEyeY = 0
  private fEyeZ = 0
  private fFwdX = 0
  private fFwdY = 0
  private fFwdZ = -1
  private fTanX = 1
  private readonly fPlanes = new Float64Array(9)
  /**
   * Whether asks lead the eye along its velocity (`askAway`, #704), by the far model's own rule (perf-mode.ts
   * `lookahead`, #651). Off unless asked for (`?nearlead=1`): the order is then by distance from the eye alone. It
   * changes nothing until the makers are past their reach, which no race reaches yet.
   */
  leadAsks = false
  /**
   * Whether a column's edits are merged by a maker (`tidyAway`, #704) rather than in `send` on this thread, where one
   * merge took 28 to 60 ms at the Broadway tunnel (G3-F2). On in the page (main.ts); off, the merge is the page core's
   * own `merge`, as the tests that check the plan (#544) want it.
   */
  tidyOnMakers = false
  /** Columns sent to a maker to be merged, by box (`tidyAway`), and each merge on its way by its id. */
  private tidying: Set<number>[] = []
  private tidyPending = new Map<number, { level: number; key: number; list: Edit[]; snap: Edit[]; maker: Maker }>()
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
  /**
   * Main-thread budget (ms per `update()`) for applying incoming worker column answers (`take()`).
   * `0` (default) applies every answer immediately inside `worker.onmessage` (fastest initial load and unit tests).
   * Set > 0 during live play (e.g. `2.0` ms after `seen.near`) so bursts of worker completions spread across frames
   * instead of creating 6-8 ms main-thread spikes in a single frame.
   */
  takeBudgetMs = 0
  /** Urgent driving upload cap (ms) while `streamHint` is active; phones cap at 2.0 ms to avoid 5+ ms driving spikes (#1797). */
  urgentTakeBudgetMs = 5.0
  private pendingTakes: Answer[] = []
  private pendingTakeHead = 0
  private answerSendsThisFrame = 0
  private static readonly MAX_PENDING_TAKES_PHONE = 20
  private static readonly MAX_PENDING_TAKES_DESKTOP = 64
  private readonly maxPendingTakes: number
  /** The lead's seconds and its most, metres: the tier's (bay.ts `lookaheadOf`), as the far model's. */
  leadParams: LookaheadParams = lookaheadOf(DEVICE === 'phone' ? 'phone' : TIER)
  private readonly eyeTracker = createVelocityTracker()
  /** The lead as of the last update, cells (0, 0: none). */
  private leadX = 0
  private leadZ = 0
  /** Deduplicated near-frustum L0 column keys already counted as late until uploaded or evicted (#1613). */
  private readonly lateSeen = new Set<number>()
  /** Last eye position audited by `auditFrustumLateness` to detect teleports/jumps automatically (#1613). */
  private lastAuditEye: [number, number, number] | null = null
  /** `performance.now()` deadline until which teleport/spawn grace suppresses `lateSectorInFrustum` (#1613). */
  private teleportGraceUntil = 0
  /** True once the initial L0 near-eye ring settles after boot/teleport so initial loading is not flagged (#1613). */
  private l0AuditSettled = false
  /** The boxes that moved in the last update. */
  moved: number[] = []
  /** Pre-allocated toroidal shift descriptors for each level in `moved` (`sun.age(level, shift)`, #1617). */
  movedShifts: SunBoxShift[] = []
  private readonly shiftPool: { oldOrigin: [number, number, number]; newOrigin: [number, number, number]; grid: readonly [number, number, number] }[] = []
  /** Smooth asymmetric velocity-biased clipmap centering controller with braking/turn-burst re-centering (#1617). */
  centerBiasEnabled = true
  raceLine: Float64Array | null = null
  streamHint: StreamHint | null = null
  private hintSignature: number | undefined
  setStreamHint(hint: StreamHint | null) {
    // The predictor reuses one object, so keep the previous signature separately.
    if (this.hintSignature !== hint?.signature) this.plan = true
    if (!hint && this.streamHint && !this.isCompactPhoneL0(this.levels[0])) this.clearStaged()
    this.hintSignature = hint?.signature
    this.streamHint = hint
  }
  private protectedColumn(level: number, sx: number, sz: number) {
    if (!this.streamHint || !this.lastEye || level > 2) return false
    const size = SIDE << level, x = (sx + 0.5) * size, z = (sz + 0.5) * size
    if (level) return (x - this.lastEye[0]) ** 2 + (z - this.lastEye[2]) ** 2 <= (1250 + size * 0.71) ** 2
    return corridorWeight(this.streamHint, x / 10, z / 10, 16) > 0
  }
  private readonly centerBias = new ClipmapCenterBias()
  private readonly biasOffScratch: [number, number] = [0, 0]
  /** 14 s breadcrumb trail tagging traversed sector columns as low eviction priority (#1617). */
  private readonly breadcrumbs = new BreadcrumbTrail<number>(BREADCRUMB_TTL_MS, DEVICE === 'phone' ? 512 : 2048)
  private readonly breadcrumbCache = new Map<string, CachedBreadcrumbSector>()
  /** Zero-pool-byte air/uniform breadcrumb sectors parked alongside `breadcrumbCache` so restored columns need 0 worker re-bakes (#1655). */
  private readonly uniformBreadcrumbCache = new Map<string, CachedBreadcrumbSector>()
  /** Per-column count of parked breadcrumb sectors (`columnKey -> count`) for O(1) zero-alloc miss checks (#1654). */
  private readonly breadcrumbColCounts = new Map<number, number>()
  /** Per-column oldest timestamp of parked breadcrumb sectors for O(1) zero-alloc hit checks when caches aren't mutated externally (#1654). */
  private readonly breadcrumbColOldest = new Map<number, number>()
  private trackedTreeBreadcrumbSize = 0
  private trackedUniformBreadcrumbSize = 0
  private readonly maxBreadcrumbCache: number
  private lastBreadcrumbX = NaN
  private lastBreadcrumbZ = NaN
  private lastBreadcrumbAt = -Infinity
  private lastBreadcrumbPruneAt = -Infinity
  /** True while yaw-rate spike turn-burst pauses rear-hemisphere baking and funnels bandwidth forward (#1617). */
  private turnBurstActive = false
  /** True while moving >= 10 m/s so soft worker recycles defer and trim in-place instead of stalling mid-drive (#1617). */
  private isDrivingFast = false
  stats: WorldStats
  private device: GPUDevice
  readonly options: WorldOptions

  constructor(device: GPUDevice, options: WorldOptions) {
    this.device = device
    this.options = options
    this.maxEditsBytes = options.maxEditsBytes ?? (DEVICE === 'phone' ? 3 << 20 : Infinity)
    this.maxReachBytes = options.maxReachBytes ?? (DEVICE === 'phone' ? 4 << 20 : 64 << 20)
    this.maxWorkerWasmBytes = options.maxWorkerWasmBytes ?? (DEVICE === 'phone' ? 24 << 20 : Infinity)
    this.workerGrowthHeadroomBytes = DEVICE === 'phone' ? 24 << 20 : 32 << 20
    this.recycleCooldownMs = options.recycleCooldownMs ?? (DEVICE === 'phone' ? 10_000 : 20_000)
    this.compactL0Enabled = options.compactL0 ?? (DEVICE === 'phone')
    this.maxStagedBytesOverride = options.maxStagedBytes
    this.maxStagedCountOverride = options.maxStagedCount
    this.uploadBudgetBytes = DEVICE === 'phone' ? SECTOR_UPLOAD_BUDGET_PHONE_BYTES : SECTOR_UPLOAD_BUDGET_DESKTOP_BYTES
    this.maxPendingTakes = DEVICE === 'phone' ? World.MAX_PENDING_TAKES_PHONE : World.MAX_PENDING_TAKES_DESKTOP
    this.maxBreadcrumbCache = options.pagedCore ? 0 : this.compactL0Enabled ? 1024 : 6144
    const { grid, levels, poolWords } = options
    const validGrid = (g: readonly [number, number, number]) => g.every((n) => n >= 4 && (n & 3) === 0)
    if (!validGrid(grid)) throw new Error('a box is a multiple of 4 sectors a side (at least 4)')
    const resolvedGrids: (readonly [number, number, number])[] = options.levelGrids
      ? Array.from({ length: levels }, (_, i) => options.levelGrids![i] ?? grid)
      : (options.surveyedWalls && !options.podium && levels >= 3)
        ? Array.from({ length: levels }, (_, i): readonly [number, number, number] => {
            // Surveyed SF boxes (#1654): size near levels so L0 covers >= 40 m ahead/rear in all
            // directions and L1/L2 cover >= 100 m on every side without inflating coarse L3+ memory.
            if (grid[0] === 8 && grid[1] === 8 && grid[2] === 8) {
              if (i === 0) return [16, 8, 16]
              if (i === 1) return [20, 8, 20]
              if (i === 2) return [12, 8, 12]
              return grid
            }
            if (grid[0] === 16 && grid[1] === 8 && grid[2] === 16 && i === 1) {
              return [20, 8, 20]
            }
            return grid
          })
        : Array.from({ length: levels }, () => grid)
    if (resolvedGrids.some((g) => !validGrid(g))) throw new Error('a box is a multiple of 4 sectors a side (at least 4)')
    this.levels = Array.from({ length: levels }, (_, i) => new Level(i, resolvedGrids[i]))
    this.levelOffsets = []
    let topWords = 0
    for (let i = 0; i < levels; i++) {
      this.levelOffsets.push(topWords)
      topWords += this.levels[i].top.length
      this.shiftPool.push({ oldOrigin: [NaN, NaN, NaN], newOrigin: [NaN, NaN, NaN], grid: resolvedGrids[i] })
    }
    this.stride = this.levels[0].top.length
    this.fadeOffset = topWords
    const l0Grid = this.levels[0].grid
    this.arrivals = new Float64Array(l0Grid[0] * l0Grid[2])
    this.fade = new Uint32Array(this.arrivals.length)
    this.pool = new Pool(poolWords)
    this.podium = !!options.podium
    this.furnitureAsCells = !!options.furnitureAsCells
    if (options.pagedCore) this.paged = this.openPages()
    this.uploadRing = new SectorUploadRing(device, DEVICE === 'phone')
    this.poolBuffer = device.createBuffer({ label: 'trees', size: poolWords * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
    this.topBuffer = device.createBuffer({ label: 'boxes', size: (this.fadeOffset + this.fade.length) * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    this.stats = { ready: 0, wanted: 0, stale: 0, flying: 0, poolUsed: 0, poolWords, made: 0, makeMs: 0, full: 0, refused: 0, wholeLevels: 0, crashed: 0, lastFailure: null, lacking: 0, boxes: Array.from({ length: levels }, () => ({ made: 0, ms: 0, words: 0 })), tidiesAway: 0, tidiesKept: 0, tidiesDropped: 0, lateSectorInFrustum: 0, breadcrumbHits: 0, turnBurstCancelled: 0 }
    for (let i = 0; i < options.workers; i++) this.workers.push(this.hire())
  }

  /** A maker of sectors (worker.ts). One that fails is let go and another hired: what it was making is asked again. */
  private hire(consecutiveHardRecycles = 0): Maker {
    // The tier the page resolved (`?tier=`, the saved choice or the hardware): `TIER` alone only knows the hardware.
    const tier = TIER_CODE === 2 ? 'phone' : TIER_CODE === 1 ? 'tablet' : TIER === 'phone' ? 'desktop' : ''
    const tierQuery = tier ? `&tier=${tier}` : ''
    const furnitureQuery = BAY_ON && FURNITURE_ON ? '&furniture=1' : ''
    const worker = share(new Worker(new URL(`./worker.ts${BAY}${tierQuery}${furnitureQuery}`, import.meta.url), { type: 'module' }), false, {
      rejected: this.rejectedCore, url: this.core, module: this.coreModule,
    })
    const slot: Maker = { worker, busy: 0, asked: new Set<number>(), askedAt: new Map<number, number>(), askedInfo: new Map(), pillarIds: new Set<number>(), wasmBytes: 0, baseWasmBytes: 0, consecutiveHardRecycles, retiring: false, lastTrimAt: -Infinity, softDeferStartAt: NaN, lastTiles: ['', '', ''], lose: () => {} }
    if (this.core && !this.coreModule) worker.postMessage({ core: this.core })
    if (this.podium) worker.postMessage({ podium: true })
    if (this.furnitureAsCells) worker.postMessage({ furnitureAsCells: true })
    const isPillarAnswer = (msg: WorkerAnswer): msg is PillarAnswer => 'kind' in msg && msg.kind === 'pillars'
    worker.onmessage = (e: MessageEvent<WorkerAnswer>) => {
      if (!this.workers.includes(slot)) return
      const began = streamOn() ? performance.now() : 0
      if ('kind' in e.data && e.data.kind === 'tidy') {
        slot.pillarIds.delete(e.data.id)
        if (typeof e.data.wasmBytes === 'number') slot.wasmBytes = e.data.wasmBytes
        if (typeof e.data.baseWasmBytes === 'number' && e.data.baseWasmBytes > 0) slot.baseWasmBytes = e.data.baseWasmBytes
        this.tidied(e.data)
        // A merge that failed left a core that may have trapped: the maker is let go, as one that failed a column is.
        if (e.data.failed) { lose({ cause: 'failed', message: `merge: ${String(e.data.failed).slice(0, 380)}` }); return }
        this.maybeRecycle(slot)
        return
      }
      if (isPillarAnswer(e.data)) {
        const reply = e.data
        slot.pillarIds.delete(reply.id)
        if (typeof reply.wasmBytes === 'number') slot.wasmBytes = reply.wasmBytes
        if (typeof reply.baseWasmBytes === 'number' && reply.baseWasmBytes > 0) slot.baseWasmBytes = reply.baseWasmBytes
        const pending = this.pillarPending.get(reply.id)
        if (pending) {
          this.pillarPending.delete(reply.id)
          if (reply.failed) pending.reject(new Error(reply.failed))
          else {
            if (this.onPillarEvents) this.onPillarEvents(reply.events)
            pending.resolve(reply)
          }
        }
        this.maybeRecycle(slot)
        return
      }
      const msg = e.data
      const staleCore = this.jobs.ofOldBuild(msg.id)
      // Said once a tile, so it is taken whatever comes of the column it came with.
      if (msg.furniture) this.onFurniture?.(msg.furniture)
      if (msg.failed) {
        // The old module trapped. Replace its worker without blaming the
        // current build or backing off a column it has yet to try.
        if (staleCore) { lose(); return }
        this.holdColumn(msg)
        if (this.core && ++this.coreFails >= 3) {
          const droppedUrl = this.core
          this.rejectedCore = droppedUrl
          this.core = null
          this.coreModule = null
          this.coreReverted = true
          this.dropPendingTakes()
          this.clearBreadcrumbCache()
          this.jobs.newBuild()
          this.invalidateCoreSectors()
          // Retire the siblings too so no worker keeps building the rejected version.
          for (const peer of [...this.workers]) if (peer !== slot) peer.lose()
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
      if (typeof msg.baseWasmBytes === 'number' && msg.baseWasmBytes > 0) slot.baseWasmBytes = msg.baseWasmBytes
      // Settled once (world-jobs.ts): a reply this maker does not owe (a duplicate) changes nothing, not even its count.
      if (!settleJob(slot, msg.id)) {
        releaseBuffer(msg.words?.buffer)
        releaseBuffer(msg.sizes?.buffer)
        return
      }
      const ahead = this.jobs.takeAhead(msg.id)
      const allowAhead = this.streamHint || (msg.level === 0 && this.isCompactPhoneL0(this.levels[0]))
      // A cancelled look-ahead job (`CANCELLED`, below 0) was made for edits, a build or a world that is gone: dropped.
      if (ahead !== undefined && ahead >= 0 && !staleCore && allowAhead && !msg.lacking && !msg.refused) {
        // If the box already shifted over this look-ahead column while it was baking, adopt it directly
        // into any unready slots instead of parking it unused in `staged` while a duplicate ask re-bakes (#1654).
        const lvl = this.levels[msg.level]
        let adoptedInBox = false
        if (lvl && this.inBoxXZ(lvl, msg.sx, msg.sz, 0) && !this.getReach(msg.level, msg.sx, msg.sz).length) {
          const o = lvl.origin, g = lvl.grid
          const y0 = Math.max(o[1], msg.y0), y1 = Math.min(o[1] + g[1] - 1, msg.y0 + msg.sizes.length - 1)
          for (let sy = y0; sy <= y1; sy++) {
            const s = lvl.slot(msg.sx, sy, msg.sz)
            const st = lvl.state[s]
            if (st === MISSING || st === QUEUED || st === FLYING) {
              lvl.state[s] = FLYING
              lvl.asked[s] = msg.id
              adoptedInBox = true
            }
          }
          if (adoptedInBox) {
            lvl.statsDirty = true
            if (this.takeBudgetMs > 0) this.pendingTakes.push(msg)
            else this.applyAnswer(msg, began)
          }
        }
        if (!adoptedInBox) this.stageAhead(ahead, msg)
      } else if (staleCore || ahead !== undefined) {
        releaseBuffer(msg.words?.buffer)
        releaseBuffer(msg.sizes?.buffer)
      } else if (this.takeBudgetMs > 0) {
        this.pendingTakes.push(msg)
      } else {
        this.applyAnswer(msg, began)
      }
      // Check the Wasm ceiling BEFORE `askOnAnswer` refills `slot`, so an over-budget worker stops taking new
      // asks immediately and drains cleanly to 0 in-flight work (#544).
      this.maybeRecycle(slot)
      if (!this.workers.includes(slot)) return
      // With `askOnAnswer`, the maker that answered is asked for its next column now, not at the next frame's `update`
      // (#704): asked once a frame, a maker that makes a column in 13 ms stands idle for the rest of a 33 ms frame, and
      // at 40 m/s the stream falls behind with half its makers idle. During live play (`takeBudgetMs > 0`), cap
      // intra-frame refills per update (`workers.length * 2`) and refill only the answering maker so a burst of trivial
      // empty/sky columns after a box shift cannot spin up a 6-8 ms `postMessage` ping-pong storm inside one frame.
      const allowRefill = this.takeBudgetMs <= 0
        || (this.pendingTakeCount < this.maxPendingTakes && this.answerSendsThisFrame < Math.max(4, this.workers.length * 4))
      if (!slot.retiring && this.askOnAnswer && allowRefill && this.asks.length && !this.resting) {
        const sent = this.takeBudgetMs > 0 ? this.sendTo(slot, 1, true) : (this.send(true), 1)
        this.answerSendsThisFrame += sent
        // What this send spent on columns' edits is this interval's, said now (said at the next `update` it landed a row late).
        if (began && (this.sentReachMs > 0 || this.sentTidyMs > 0)) { streamUpdate(0, 0, 0, 0, this.sentReachMs, this.sentTidyMs); this.sentReachMs = 0; this.sentTidyMs = 0 }
      }
    }
    worker.onerror = (e) => {
      e.preventDefault()
      if (!this.workers.includes(slot)) return
      // A worker lost to an error (#392: a script that will not load, a core that will not open) holds off what it was
      // making, and one lost after another with no answer between is hired again later each time, 30 s apart at most:
      // a broken worker was a new one every frame, even with nothing asked of it.
      for (const [id, info] of slot.askedInfo) if (!this.jobs.ofOldBuild(id)) this.holdColumn(info)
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
      if (failure) this.stats.crashed++
      if (failure) this.stats.lastFailure = failure
      // Its merges will not come: their columns may be merged again.
      for (const [id, p] of this.tidyPending) if (p.maker === slot) { this.tidyPending.delete(id); this.tidying[p.level]?.delete(p.key) }
      const lost = slot.asked
      for (const id of lost) this.jobs.forgetAhead(id)
      const at = this.workers.indexOf(slot)
      if (wait > 0) { this.workers.splice(at, 1); this.rehires.push(performance.now() + wait) }
      else this.workers[at] = this.hire()
      this.abandonAsks(lost)
    })
    return slot
  }

  /** Wakes any lacking columns whose world footprint overlaps a newly arrived Bay tile `[x0..x1, z0..z1]` (world cells). */
  wakeLacking(x0: number, z0: number, x1: number, z1: number): void {
    const f = this.fineScale, pad = 96
    const bx0 = x0 - pad, bz0 = z0 - pad, bx1 = x1 + pad, bz1 = z1 + pad
    let woke = false
    for (let i = 0; i < this.again.length; i++) {
      const a = this.again[i]
      const size = SIDE << a.level
      const cx0 = (a.sx * size) / f, cx1 = ((a.sx + 1) * size) / f
      const cz0 = (a.sz * size) / f, cz1 = ((a.sz + 1) * size) / f
      if (cx1 > bx0 && cx0 < bx1 && cz1 > bz0 && cz0 < bz1) { a.due = 0; woke = true }
    }
    if (this.lackingCols.size) {
      for (const [k, c] of this.lackingCols) {
        const size = SIDE << c.level
        const cx0 = (c.sx * size) / f, cx1 = ((c.sx + 1) * size) / f
        const cz0 = (c.sz * size) / f, cz1 = ((c.sz + 1) * size) / f
        if (cx1 > bx0 && cx0 < bx1 && cz1 > bz0 && cz0 < bz1) {
          this.lackingCols.delete(k)
          this.holdOff.delete(k)
          this.tries.delete(k)
          woke = true
        }
      }
    }
    if (woke) this.plan = true
  }
  /** Checks whether `slot` crossed its effective Wasm ceiling and recycles it once drained (#544, #1595, #1617). */
  private maybeRecycle(slot: Maker) {
    if (!Number.isFinite(this.maxWorkerWasmBytes)) return
    // Static Place packs (e.g. streamed `landmarks.bin`, `kerbs.bin`, `bridges.bin`) raise every fresh worker's
    // post-init `baseWasmBytes` floor; recycling cannot reclaim that floor, only dynamic growth above it (#1595).
    const effectiveMax = slot.baseWasmBytes > 0
      ? Math.max(this.maxWorkerWasmBytes, slot.baseWasmBytes + this.workerGrowthHeadroomBytes)
      : this.maxWorkerWasmBytes
    const recycleNow = performance.now()
    if (slot.wasmBytes > 0 && slot.wasmBytes <= effectiveMax) {
      slot.consecutiveHardRecycles = 0
      slot.softDeferStartAt = NaN
    } else if (!slot.retiring && slot.wasmBytes > effectiveMax) {
      const anyRetiring = this.workers.some((w) => w.retiring)
      const emergencyOver = !anyRetiring && slot.wasmBytes > effectiveMax * 1.35
      const hardOver = emergencyOver || (!anyRetiring && slot.wasmBytes > effectiveMax * 1.15 && slot.consecutiveHardRecycles < 2)
      // Mid-drive with active streaming backlog, request an in-place scratch trim and defer soft recycling
      // for at most 8 s (tracked per-worker without delaying other workers' `lastRecycleAt`). If linear memory
      // stays over ceiling past the defer window (Wasm memory never shrinks), proceed to lossless idle recycle (#1617).
      if (!hardOver && this.isDrivingFast && this.asks.length > 0 && slot.baseWasmBytes > 0) {
        if (!Number.isFinite(slot.softDeferStartAt)) slot.softDeferStartAt = recycleNow
        if (recycleNow - slot.lastTrimAt >= 2000) {
          slot.lastTrimAt = recycleNow
          slot.worker.postMessage({ trim: true })
        }
        if (recycleNow - slot.softDeferStartAt < 8000) return
      }
      const cooldown = hardOver ? 0 : this.recycleCooldownMs
      if (recycleNow - this.lastRecycleAt >= cooldown) {
        slot.retiring = true
        slot.softDeferStartAt = NaN
        this.lastRecycleAt = recycleNow
        slot.consecutiveHardRecycles = hardOver ? slot.consecutiveHardRecycles + 1 : 0
      }
    }
    if (slot.retiring && slot.busy === 0 && slot.pillarIds.size === 0) {
      this.recycle(slot)
    }
  }
  /** Cleanly terminates an idle maker worker whose Wasm linear memory exceeded `maxWorkerWasmBytes` and hires a fresh replacement (#544). */
  private recycle(slot: Maker) {
    const at = this.workers.indexOf(slot)
    if (at < 0) return
    this.workerRecycles++
    this.lastRecycleAt = performance.now()
    slot.worker.terminate()
    this.workers[at] = this.hire(slot.consecutiveHardRecycles)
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
          if (level.state[slot] === READY) { level.invalidate(slot); level.provisional[slot] = 0; level.statsDirty = true; this.plan = true }
        }
      }
    }
    if (this.farFrom <= 2 && (this.breadcrumbCache.size || this.uniformBreadcrumbCache.size)) {
      const sweepFar = (cache: Map<string, CachedBreadcrumbSector>) => {
        for (const [key, entry] of cache) {
          if (entry.level < this.farFrom) continue
          const size = SIDE << entry.level
          const ex0 = entry.sx * size, ex1 = ex0 + size
          const ez0 = entry.sz * size, ez1 = ez0 + size
          if (x0 < ex1 && x1 > ex0 && z0 < ez1 && z1 > ez0) {
            cache.delete(key)
            this.bumpBreadcrumbCol(entry.level, entry.sx, entry.sz, -1)
            this.freeCachedEntry(entry)
          }
        }
      }
      if (this.breadcrumbCache.size) sweepFar(this.breadcrumbCache)
      if (this.uniformBreadcrumbCache.size) sweepFar(this.uniformBreadcrumbCache)
    }
  }
  /** The core the workers were last told to use (`recore`), for one hired after. */
  private core: string | null = bootCoreURL ?? null
  private coreModule: WebAssembly.Module | null = bootCoreModule ?? null
  private rejectedCore?: string
  get sectorBuild(): string {
    if (!this.workers.length) return 'idle'
    if (this.rehires.length) return 'pending'
    const build = workerBuild(this.workers[0].worker)
    return this.workers.every(w => workerBuild(w.worker) === build) ? build : 'mixed'
  }
  /** Pure Studio Podium world mode (#630): forwarded to newly hired workers and toggled via `setPodium`. */
  private podium = false
  private furnitureAsCells = false
  /** Consecutive `{ failed }` responses while `this.core` is active: caps bad-URL respawn churn (#330). */
  private coreFails = 0
  /** True once a hot-swapped `recore()` URL was dropped after repeated maker failures (#391). */
  coreReverted = false
  /** A replacement was requested, but the GPU still has sectors made by an older build. */
  get corePending(): boolean {
    for (const level of this.levels) if (level.previousCore) return true
    return false
  }
  /** Optional trace hook called when a hot-swapped core URL is reverted to stock `core.wasm` (#391). */
  onCoreReverted?: (info: { url: string; failures: number; message: string }) => void
  /** The street lamps, stop signs and poles of tiles the makers came to (#1450, street-furniture.ts). */
  onFurniture?: (tiles: NonNullable<Answer['furniture']>) => void
  /** The page let go of a tile's things: whichever maker comes to it next lists them again. */
  forgetFurniture(tile: string): void { for (const { worker } of this.workers) worker.postMessage({ furnitureForgotten: tile }) }
  /** Columns held off after `answer.lacking` on a finer box; woken immediately when their Bay tile arrives (`wakeLacking`). */
  private lackingCols = new Map<number, { level: number; sx: number; sz: number }>()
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
    if (wakePoolFull) this.wakePoolFull()
  }
  private wakePoolFull() {
    if (this.poolFullKeys.size) {
      for (const k of this.poolFullKeys) this.holdOff.delete(k)
      this.poolFullKeys.clear()
      this.plan = true
    }
  }

  /** Preserve an ordered save/recovery log. Paged makers never see this
   * history. The live writer receives each new intent just once. */
  edit(e: Edit, hooks?: EditHooks) {
    if (this.paged && e !== RETIRED_EDIT && e.words.length) {
      const owner = this.paged
      owner.edit(e, {
        request: hooks?.request ?? {}, cancel: hooks?.cancel, onPredicted: hooks?.onPredicted,
        receive: reply => {
          // A portal can carry the writer to a preview. The edits follow
          // its buffers, but effects never fire in another realm.
          if (this.paged === owner) hooks?.receive(reply)
          else hooks?.cancel?.()
        },
      })
      return
    }
    this.record(e)
  }

  private record(e: Edit, seq = this.editSeq + 1) {
    this.editSeq = seq
    if (e === RETIRED_EDIT) {
      this.edits.push(e)
      this.editSeqs.push(this.editSeq)
      this.retiredEdits++
      return
    }
    // The first edit of finer cells (tags 3 and 4) turns the switch on, before the sectors it reaches are made again with it.
    if (holdsFiner(e.words)) { this.lastFineSeq = this.editSeq; this.finer() }
    if (e.transient) {
      let members = this.transientEdits.get(e.transient)
      if (!members) {
        members = []
        this.transientEdits.set(e.transient, members)
        this.transientBytes += e.transient.bytes
      }
      members.push(this.edits.length)
    }
    this.edits.push(e)
    this.editSeqs.push(this.editSeq)
    this.editsBytes += e.words.byteLength
    if (this.options.pagedCore) {
      this.protectColumns(e.box)
    } else this.touch(e, true)
    if (this.editsBytes > this.maxEditsBytes) this.pruneEdits(e)
  }
  /** Told when this world first holds finer cells and has turned `bricks` on for itself: whoever draws it makes its shader again. */
  onFine: (() => void) | null = null
  /** Told whenever an L0 sector settles in `take()` (`editBox` is non-null if rebuilt after edits/blasts, #1560). */
  onSectorReady: ((sx: number, sy: number, sz: number, editBox: readonly [number, number, number, number, number, number] | null) => void) | null = null
  /** Optional listener notified when coarser cascade sectors (L1/L2) arrive or restore (#1768). */
  onCoarseSectorReady: ((level: number, sx: number, sy: number, sz: number) => void) | null = null
  /** Per-L0-slot unioned world-cell edit boxes waiting for their rebuilt sector in `take()` (#1560). */
  private pendingL0EditBoxes = new Map<number, [number, number, number, number, number, number]>()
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
    this.clearBreadcrumbCache()
    this.breadcrumbs.clear()
    for (const columns of this.reach) if (columns) for (const list of columns.values()) releaseMerged(list)
    this.edits = []
    this.editSeqs = []
    this.editSeq = 0
    this.lastFineSeq = 0
    this.retiredEdits = 0
    this.editsBytes = 0
    this.transientEdits.clear()
    this.transientBytes = 0
    this.prunedEditFocus = null
    this.reach = []
    this.reachSizes = []
    this.reachBytes = 0
    this.failTries.clear()
    this.holdOff.clear()
    this.lackingCols.clear()
    this.poolFullKeys.clear()
    this.evictedKeys.clear()
    this.pendingL0EditBoxes.clear()
    if (this.options.pagedCore) {
      if (this.paged && (old.length || this.paged.pendingEdits)) this.resetPages()
    } else for (const e of old) if (e !== RETIRED_EDIT) this.touch(e, false)
    for (const e of edits) {
      // A loaded save is already confirmed. Re-seed it once in log order.
      if (this.paged && e.words.length) this.paged.edit(e)
      this.record(e)
    }
    return old
  }

  /**
   * This world and another change places (#264, the portal): what each holds of sectors, on the GPU and here, and
   * what was done to each. Both must have been made alike (the same boxes and pool). The worker follows its pool. Whoever
   * draws either binds its buffers again (march.ts `rebind`). Sectors that were being made are asked for again.
   */
  trade(other: World) {
    if (!!this.paged !== !!other.paged) throw new Error('Portal worlds must use the same sector storage')
    this.dropPendingTakes()
    other.dropPendingTakes()
    this.clearBreadcrumbCache()
    other.clearBreadcrumbCache()
    this.breadcrumbs.clear()
    other.breadcrumbs.clear()
    this.centerBias.reset()
    other.centerBias.reset()
    this.flush()
    other.flush()
    // The eye projection belongs to the outgoing writer's revision
    // sequence. Portal adoption will seed queries for the incoming realm.
    if (this.paged) {
      this.onPagePatch?.(null)
      other.onPagePatch?.(null)
      this.onPredictionRollback?.(0)
      other.onPredictionRollback?.(0)
    }
    // Pool buffers travel through the portal, their makers do not. A preview
    // can predate a live reload, even when both realms now announce one build.
    const sameCore = !this.coreReverted && !other.coreReverted
      && (this.coreModule ?? this.core) === (other.coreModule ?? other.core) && this.furnitureAsCells === other.furnitureAsCells
    for (const key of ['levels', 'levelOffsets', 'fadeOffset', 'pool', 'paged', 'pendingL0EditBoxes', 'poolBuffer', 'topBuffer', 'edits', 'editSeqs', 'editSeq', 'lastFineSeq', 'retiredEdits', 'editsBytes', 'transientEdits', 'transientBytes', 'prunedEditFocus', 'reach', 'reachSizes', 'reachBytes'] as const) { const mine = this[key]; (this as Record<string, unknown>)[key] = other[key]; (other as unknown as Record<string, unknown>)[key] = mine }
    for (const world of [this, other]) {
      if (world.paged) {
        world.paged.wake = () => world.flush()
        world.paged.onPredictionRollback = intent => world.onPredictionRollback?.(intent)
      }
      if (!sameCore) world.invalidateCoreSectors()
      // What each now holds may be finer than it has looked into yet.
      if (world.edits.some((e) => holdsFiner(e.words))) world.finer()
      for (const level of world.levels) {
        level.forgetAsks()
        level.dirty = true
        level.statsDirty = true
      }
      if (!world.paged) world.pendingL0EditBoxes.clear()
      world.plan = true
      world.moved = world.levels.map((l) => l.index)
      world.movedShifts.length = 0
    }
  }

  /**
   * The core has been built again (#264, the workshop): every worker takes the module at `url`, and every sector is
   * made again by it. What was made before is shown until its like comes back, so the picture is never empty.
   */
  recore(url: string, module?: WebAssembly.Module) {
    if (this.options.pagedCore) throw new Error('Reload the page to replace the paged world core')
    this.dropPendingTakes()
    this.clearBreadcrumbCache()
    this.jobs.newBuild()
    this.rejectedCore = undefined
    this.core = url
    this.coreModule = module ?? null
    this.coreFails = 0
    this.coreReverted = false
    this.failTries.clear()
    this.holdOff.clear()
    this.lackingCols.clear()
    this.poolFullKeys.clear()
    this.evictedKeys.clear()
    this.pendingL0EditBoxes.clear()
    const msg = module ? { core: url, module } : { core: url }
    for (const w of this.workers) w.worker.postMessage(msg)
    this.invalidateCoreSectors()
  }

  /** The page cannot draw the street's lamps, signs and poles after all (#1450): their cells are put in the picture, and every sector is made again with them. */
  showFurnitureCells() {
    if (this.furnitureAsCells) return
    this.furnitureAsCells = true
    this.dropPendingTakes()
    this.clearBreadcrumbCache()
    this.jobs.newBuild()
    for (const w of this.workers) w.worker.postMessage({ furnitureAsCells: true })
    this.invalidateCoreSectors()
  }

  private invalidateCoreSectors() {
    if (this.furnitureAsCells) this.paged?.showFurniture()
    for (const level of this.levels) {
      let changed = false
      // Later edits also make sectors stale. Wait only for the slots inherited
      // from the old core, including any already being remade when it changed.
      const old = level.state.map(state => state >= READY ? 1 : 0)
      level.previousCore = old.includes(1) ? old : null
      for (let slot = 0; slot < level.state.length; slot++) if (level.invalidate(slot)) changed = true
      if (changed) level.statsDirty = true
    }
    this.plan = true
  }

  private openPages(replayPodium = false) {
    const o = this.options
    const pages = new BrickPages(o.pagedCore!, o.poolWords, this.levels, {
      furniture: this.furnitureAsCells || !FURNITURE_ON, podium: this.podium, fine: !!o.bricks || !!o.bricksLater,
      device: this.device,
    })
    pages.wake = () => this.flush()
    pages.onPredictionRollback = intent => this.onPredictionRollback?.(intent)
    // Only a new epoch (resume, undo, log compaction, or revision-gap resync) re-seeds the
    // authority. There is no history transfer on ordinary sector arrival.
    if (!this.podium || replayPodium) for (const e of this.edits) if (e.words.length) pages.edit(e)
    return pages
  }

  private closePages() {
    if (!this.paged) return
    this.paged.close()
    this.onPagePatch?.(null)
    this.pool.used = 0
  }

  private resetPages(replayPodium = false) {
    this.closePages()
    this.dropPendingTakes()
    this.pendingL0EditBoxes.clear()
    for (const l of this.levels) {
      l.at.fill(-1)
      l.size.fill(0)
      for (let slot = 0; slot < l.state.length; slot++) l.vacate(slot)
      l.dirty = true
    }
    this.paged = this.openPages(replayPodium)
    this.plan = true
  }

  // A changed column must not be skipped by the far mesh or evicted as
  // pristine. Keep only membership, never a column's list of operations.
  private protectColumns(box: Edit['box']) {
    for (const l of this.levels) {
      const size = SIDE << l.index
      const columns = this.reach[l.index] ??= new Map()
      for (let z = Math.floor(box[2] / size); z <= Math.floor((box[5] - 1) / size); z++) {
        for (let x = Math.floor(box[0] / size); x <= Math.floor((box[3] - 1) / size); x++) {
          const key = column(x, z)
          if (columns.has(key)) continue
          columns.set(key, null)
          if (!this.inBoxXZ(l, x, z, 0)) continue
          for (let y = l.origin[1]; y < l.origin[1] + l.grid[1]; y++) {
            const slot = l.slot(x, y, z)
            if (l.provisional[slot] === 1 && l.invalidate(slot)) l.statsDirty = this.plan = true
          }
        }
      }
    }
  }

  private readonly pageHooks: PageHooks = {
    confirm: (patch, damage) => this.onPagePatch?.(patch, damage),
    commit: (edit, reply, breach) => {
      // A room and its opening are one ordered intent. Keep separate
      // room-before-cut records for saves and the mover, with the same
      // sequence so pending storefront reservations remain stable.
      const seq = ++this.editSeq
      if (reply.refused) { this.stats.refused++; return }
      for (const room of reply.rooms) this.record(room.edit, seq)
      if (!breach) this.record(edit, seq)
    },
    made: (l, slot, x, y, z, changed) => {
      if (l.index === 0 && this.onSectorReady) {
        this.onSectorReady(x, y, z, changed ? [x * SIDE, y * SIDE, z * SIDE, (x + 1) * SIDE, (y + 1) * SIDE, (z + 1) * SIDE] : null)
      } else if (l.index > 0 && l.index <= 2 && this.onCoarseSectorReady) {
        this.onCoarseSectorReady(l.index, x, y, z)
      }
    },
    rejected: (l, slot, seed) => {
      const { level, x: sx, z: sz, reason } = seed
      const key = columnKey(level, sx, sz)
      const recovered = reason === -4 && this.reclaimPaged(l, slot) === true
      l.abandon(slot)
      l.statsDirty = this.plan = true
      if (recovered) return
      if (reason === -4) {
        this.stats.full++
        this.poolFullKeys.add(key)
        this.holdOff.set(key, performance.now() + 2000)
      } else {
        this.stats.lastFailure = { cause: 'failed', message: 'Rejected BMD2 seed at height ' + seed.y, level, sx, sz }
        this.holdColumn({ level, sx, sz })
      }
    },
    reclaim: () => this.reclaimPaged(),
    resync: () => {
      this.resetPages(true)
    },
    failed: message => {
      this.stats.crashed++
      this.stats.lastFailure = { cause: 'failed', message, level: 0, sx: 0, sz: 0 }
      console.error('Paged world halted. Reload the page.', message)
    },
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
    this.closePages()
    this.dropPendingTakes()
    this.clearBreadcrumbCache()
    this.breadcrumbs.clear()
    this.centerBias.reset()
    this.uploadRing.clear()
    this.failTries.clear()
    this.holdOff.clear()
    this.lackingCols.clear()
    this.poolFullKeys.clear()
    this.evictedKeys.clear()
    this.pendingL0EditBoxes.clear()
    this.again.length = 0
    this.tries.clear()
    this.asks.length = 0
    for (const w of this.workers) w.worker.postMessage({ podium: want })
    for (const level of this.levels) {
      for (let slot = 0; slot < level.state.length; slot++) this.release(level, slot)
      level.forgetAsks()
      level.origin = [NaN, NaN, NaN]
      level.whole = { low: [0, 0, 0], high: [0, 0, 0] }
      level.isWhole = false
      level.dirty = true
      level.statsDirty = true
    }
    if (this.paged) this.paged = this.openPages()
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

  /** The active player position governs transient destruction on the phone. */
  setEditFocus(x: number, z: number) {
    if (!Number.isFinite(this.maxEditsBytes)) return
    this.editFocus = [x, z]
    const prior = this.prunedEditFocus
    if (prior && (x - prior[0]) ** 2 + (z - prior[1]) ** 2 < 640 ** 2) return
    this.prunedEditFocus = this.editFocus
    this.pruneTransientEdits()
  }

  private editIsFar(b: Edit['box'], [x, z]: readonly [number, number]): boolean {
    const dx = Math.max(b[0] - x, x - b[3], 0)
    const dz = Math.max(b[2] - z, z - b[5], 0)
    return dx * dx + dz * dz > 1600 ** 2
  }

  private retirePageGroup(id: number, box: Edit['box'], transient?: TransientEditGroup) {
    const owner = this.paged
    if (!owner) return
    const hooks = this.onPageRetire?.(id, transient)
    owner.edit({ words: new Int32Array(), box }, {
      request: { ...hooks?.request, retire: id },
      receive: reply => { if (this.paged === owner) hooks?.receive(reply) },
    })
  }

  /** Called after a whole solver group is applied, or when focus moves. */
  pruneTransientEdits() {
    const groups: TransientEditGroup[] = []
    const retired: Edit[] = []
    const trimBytes = this.transientBytes > (1536 << 10)
    for (const [group, members] of this.transientEdits) {
      const far = this.editFocus && this.editIsFar(group.box, this.editFocus)
      if (!far && this.transientEdits.size <= 512 && !(trimBytes && this.transientBytes > (1 << 20))) continue
      this.transientEdits.delete(group)
      this.transientBytes -= group.bytes
      groups.push(group)
      this.retirePageGroup(group.id, group.box, group)
      for (const at of members) {
        const edit = this.edits[at]
        this.editsBytes -= edit.words.byteLength
        this.edits[at] = RETIRED_EDIT
        this.retiredEdits++
        // Cached merged rows can contain the retired cells too. Rebuild from the remaining history.
        this.touch(edit, false, at)
        releaseOwnedEditWords(edit)
        retired.push(edit)
      }
    }
    if (groups.length) {
      this.onRetireTransient?.(groups, retired)
      this.compactRetiredEdits()
    }
  }

  /** Compacts `RETIRED_EDIT` tombstones out of `this.edits` and remaps `transientEdits` indices so `w_edits` stays bounded (#544). */
  private compactRetiredEdits() {
    if (this.retiredEdits < 64 && (this.retiredEdits < 16 || this.retiredEdits * 2 < this.edits.length)) return
    const n = this.edits.length
    const remap = new Int32Array(n).fill(-1)
    let keep = 0
    for (let i = 0; i < n; i++) {
      if (this.edits[i] === RETIRED_EDIT) continue
      remap[i] = keep
      if (keep !== i) {
        this.edits[keep] = this.edits[i]
        this.editSeqs[keep] = this.editSeqs[i]
      }
      keep++
    }
    this.edits.length = keep
    this.editSeqs.length = keep
    this.retiredEdits = 0
    for (const members of this.transientEdits.values()) {
      let w = 0
      for (let i = 0; i < members.length; i++) {
        const next = remap[members[i]]
        if (next >= 0) members[w++] = next
      }
      members.length = w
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
    // Both retirement passes share one reservation per shell. A burst
    // cannot pin more shell rows than the entire phone edit budget.
    const reserved = new Set<Edit>()
    let remaining = this.maxEditsBytes
    const isPrunable = (e: Edit) => {
      if ((e === newest && e.walkInGroup) || e.transient || e.words === PRUNED_WORDS || e.box[0] >= e.box[3]) return false
      const tag = e.words[0]
      if (tag !== 1 && tag !== 2) return false
      if (e.walkInShell && this.pendingDisplayHits) {
        if (reserved.has(e)) return false
        for (const hit of this.supportHits(this.pendingDisplayHits)) {
          if (!needsSupportCheck(e.box, hit)) continue
          if (e.words.byteLength <= remaining) {
            reserved.add(e)
            remaining -= e.words.byteLength
            return false
          }
          this.pendingDisplayHits.abandon(hit)
        }
      }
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
      if (!isFar(e) || !isPrunable(e)) continue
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
      const prev = this.edits[idx]
      this.edits[idx] = { words: PRUNED_WORDS, box: prev.box }
      if (prev.walkInGroup) this.retirePageGroup(prev.walkInGroup, prev.box)
      if (this.options.surveyedWalls && this.lastFineSeq > this.editSeqs[idx]) this.touch(prev, false, idx)
      // `newest` is the edit this very `edit()` call was given: its caller still hands the words on (the core, the
      // walker), so they are left to the collector instead of detached.
      if (prev !== newest) releaseOwnedEditWords(prev)
    }
    // Splice retired raw edit references out of overlapping `reach` columns in place (zero re-merge storms):
    // already-merged `ownedReachBytes` summaries do not reference retired raw `Int32Array`s and stay intact (#544).
    if (this.onRetireWalkIns) {
      const groups = pruned.flatMap(edit => edit.walkInGroup ? [edit.walkInGroup] : [])
      if (groups.length) this.onRetireWalkIns(groups, pruned.filter(e => e.walkInGroup))
    }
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
    if (this.options.pagedCore && cache) return []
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

  // A 10 or 20 cm Bay cell can support the next sector's
  // two-layer kerb, or fill the space above the previous one. Rebuild both sides
  // of that seam using the same reach in the maker's ask.
  private surfaceReach(level: number) {
    const lod = level - (this.options.fine ?? 0)
    return this.options.surveyedWalls && this.options.bricks && (lod === 0 || lod === 1) ? 1 << lod : 0
  }

  private columnEdits(reach: readonly Edit[], x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, lod: number, pad: number) {
    if (pad === 1) {
      const bounds = seamRange(reach, 0, x0, x1, y0, y1, z0, z1, true)
      y0 = bounds[0]
      y1 = bounds[1]
    }
    const result = streamForColumn(reach, x0, x1, y0 - 2 * pad, y1 + pad, z0, z1, lod)
    const { heights } = result
    // Heights select which sectors the worker visits. Leave the
    // actual edit words untouched so a 10 cm cut stays 10 cm deep.
    if (pad) for (let j = 0; j < heights.length; j += 2) {
      heights[j] = Math.max(-2147483648, heights[j] - pad)
      heights[j + 1] = Math.min(2147483647, heights[j + 1] + 2 * pad)
    }
    return result
  }

  /** Every sector an edit reaches is to be made again; `keep` also lists the edit under each column it reaches. */
  private touch(e: Edit, keep: boolean, retiredAt = -1) {
    if (this.options.pagedCore) return
    const retired = retiredAt >= 0
    // The edit's box is in the world's cells, a sector's in the finest (#397).
    const f = this.fineScale
    for (const level of this.levels) {
      const size = SIDE << level.index
      const pad = this.surfaceReach(level.index)
      const lo0 = Math.floor((e.box[0] * f) / size), lo1 = Math.floor(((e.box[1] - pad) * f) / size), lo2 = Math.floor((e.box[2] * f) / size)
      const hi0 = Math.floor((e.box[3] * f - 1) / size), hi1 = Math.floor(((e.box[4] + 2 * pad) * f - 1) / size), hi2 = Math.floor((e.box[5] * f - 1) / size)
      const columns = this.reach[level.index] ??= new Map()
      if (keep || retired) for (let sz = lo2; sz <= hi2; sz++) for (let sx = lo0; sx <= hi0; sx++) {
        const key = column(sx, sz), list = columns.get(key)
        if (retired) {
          if (list) this.setReach(level.index, key, null)
        } else if (list) {
          list.push(e)
          columns.delete(key)
          columns.set(key, list)
        } else if (list === undefined) {
          this.setReach(level.index, key, this.inBoxXZ(level, sx, sz) ? [e] : null)
        }
      }
      let changed = false
      const follow = retired && pad === 1 && this.lastFineSeq > this.editSeqs[retiredAt]
      for (let sz = lo2; sz <= hi2; sz++) for (let sx = lo0; sx <= hi0; sx++) {
        let first = lo1, last = hi1
        if (follow && this.inBoxXZ(level, sx, sz)) {
          const [low, high] = seamRange(this.edits, retiredAt + 1, sx * SIDE, (sx + 1) * SIDE,
            lo1 * SIDE, (hi1 + 1) * SIDE, sz * SIDE, (sz + 1) * SIDE, false)
          first = low / SIDE
          last = high / SIDE - 1
        }
        for (let sy = first; sy <= last; sy++) {
          if (!level.holds(sx, sy, sz)) continue
          const slot = level.slot(sx, sy, sz)
          // Made, it is made again; one being made was asked before this edit: what comes back is already old.
          if (level.invalidate(slot)) changed = true
          if (level.index === 0 && this.onSectorReady) {
            const x0 = e.box[0] * f, y0 = e.box[1] * f, z0 = e.box[2] * f
            const x1 = e.box[3] * f, y1 = e.box[4] * f, z1 = e.box[5] * f
            const prev = this.pendingL0EditBoxes.get(slot)
            if (prev) {
              if (x0 < prev[0]) prev[0] = x0
              if (y0 < prev[1]) prev[1] = y0
              if (z0 < prev[2]) prev[2] = z0
              if (x1 > prev[3]) prev[3] = x1
              if (y1 > prev[4]) prev[4] = y1
              if (z1 > prev[5]) prev[5] = z1
            } else {
              this.pendingL0EditBoxes.set(slot, [x0, y0, z0, x1, y1, z1])
            }
          }
        }
      }
      if (changed) level.statsDirty = true
    }
    if (this.breadcrumbCache.size || this.uniformBreadcrumbCache.size) this.invalidateBreadcrumbBox(e.box)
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

  /** A snapshot has no active shop owners. The streamer rebuilds its
   * generated rows on demand, around all restored cuts and player work.
   * Live mover replacement still replays the complete grouped log. */
  editsFromSnapshot(edits: readonly Edit[]): readonly Edit[] {
    return this.onRetireWalkIns ? edits.filter(e => !e.walkInShell) : edits
  }

  /** Everything done to the world so far, in order. */
  done(): readonly Edit[] { return this.edits }
  /** Monotonic edit sequence counter (never shrinks when retired transient edits compact, #544). */
  get editCount(): number { return this.editSeq }
  /** A streamed shop needs its handle immediately. It must neither lay
   * the same shell twice nor retire it until the worker confirms it. */
  get submittedEditCount(): number { return this.editSeq + (this.paged?.unconfirmed ?? 0) }
  /** Live edits added strictly after `seq` (for incremental listeners like `boards.ts` across compaction). */
  editsSince(seq: number): readonly Edit[] {
    if (seq >= this.editSeq || !this.edits.length) return []
    if (seq <= 0) return this.edits
    let lo = 0, hi = this.editSeqs.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.editSeqs[mid] <= seq) lo = mid + 1
      else hi = mid
    }
    return lo < this.edits.length ? this.edits.slice(lo) : []
  }
  /** Rebuild a shell around surviving edits. Exclude later construction
   * and apply permanent damage by material without repeating a blast. */
  recoverWalkIn(shell: Edit, firstSequence: number, covers?: number[], keepLiveCuts = false): Edit | null {
    const [x0, y0, z0, x1, y1, z1] = shell.box
    const later: Edit[] = []
    const since = this.editsSince(firstSequence)
    for (let i = 0; i < since.length; i++) {
      const e = since[i]
      if (e.transient && !keepLiveCuts) continue
      const b = e.box
      if (b[0] < x1 && b[3] > x0 && b[1] < y1 && b[4] > y0 && b[2] < z1 && b[5] > z0) {
        // A covering row can itself retire. Remember its stable sequence
        // even when no part of this shell survives the merge.
        // A phone solver cut can outlive a streamed bay. Mask just the
        // removed cells until the group retires, never the settled rubble.
        const before = later.length
        for (const mask of ownershipMasks(e, !!e.transient)) later.push(mask)
        if (covers && later.length > before && (e.transient || e.words[0] === 1 || e.words[0] === 2))
          covers.push(this.editSeqs[this.edits.length - since.length + i])
      }
    }
    if (!later.length) return shell
    const recovered = this.options.merge([shell, ...later], 0, x0, x1, z0, z1)
    return recovered.words[1] === 0 ? null : recovered
  }
  /** Work backwards, subtracting each newer ownership mask just once.
   * The original bay includes explicit air in its doorway. Only loss of
   * solid cells there or elsewhere in the bay can expose a room. */
  walkInCutSurvives(bay: Edit, edits: readonly Edit[], isCut: (edit: Edit) => boolean): boolean {
    const [x0, y0, z0, x1, y1, z1] = bay.box
    const solidCells = ({ words: w }: Edit) => {
      let count = 0
      for (let i = 2; i < w.length; i += 5) if (w[i + 4]) count += w[i + 1] - w[i]
      return count
    }
    let remaining = bay
    let lastCut: Int32Array | undefined
    const newer: Edit[] = []
    for (let i = edits.length - 1; i >= 0; i--) {
      const e = edits[i], b = e.box
      if (e.walkInShell || b[0] >= x1 || b[3] <= x0 || b[1] >= y1 || b[4] <= y0 || b[2] >= z1 || b[5] <= z0) continue
      if (isCut(e)) {
        // A repeated cut cannot claim more cells further back in time.
        const previous = lastCut
        if (!previous || previous.length !== e.words.length || e.words.some((word, j) => word !== previous[j])) {
          if (newer.length) {
            remaining = this.options.merge([remaining, ...newer], 0, x0, x1, z0, z1)
            newer.length = 0
          }
          const damaged = this.options.merge([remaining, ...ownershipMasks(e, true)], 0, x0, x1, z0, z1)
          if (solidCells(damaged) < solidCells(remaining)) return true
          lastCut = e.words
        }
      }
      for (const mask of ownershipMasks(e, !!e.transient)) newer.push(mask)
    }
    return false
  }

  /** A disjoint hit can finish first. Only protect repairs newer than
   * the edit position that produced this answer. DISPLAY_CUT boxes are
   * single rows, so the same ownership masks work in both directions. */
  uncoveredDisplayCut(cut: Edit, through: number | undefined): Edit | null {
    if (through === undefined || through >= this.editSeq) return cut
    const spans: number[] = [], w = cut.words
    for (let i = 2; i < w.length; i += 7) spans.push(w[i], w[i + 1], w[i + 2], w[i + 4], 0)
    const source = rows(spans, cut.box)
    const kept = this.recoverWalkIn(source, through)
    if (!kept) return null
    if (kept === source) return cut
    return rowMask(kept)
  }

  /** Whether the non-transient edit pushed at monotonic sequence `seq` still holds live cells (`words.length > 2`). */
  hasLiveEdit(seq: number): boolean {
    if (seq > this.editSeq) return seq <= this.submittedEditCount
    return (this.edits[this.editIndex(seq)]?.words.length ?? 0) > 2
  }

  editAt(seq: number): Edit | undefined { return this.edits[this.editIndex(seq)] }

  /** Only a replay overflow needs the older section of the log. Its
   * stable sequence interval survives compaction of unrelated edits. */
  private *supportHits(pending: DisplayHits) {
    yield* pending.keys()
    const window = pending.liveWindow
    if (!window) return
    for (let i = this.edits.length - 1; i >= 0 && this.editSeqs[i] >= window.from; i--) {
      if (this.editSeqs[i] <= window.through && this.edits[i].displayLive === window) yield this.edits[i]
    }
  }

  private editIndex(seq: number): number {
    if (seq <= 0 || seq > this.editSeq) return -1
    let lo = 0, hi = this.editSeqs.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const v = this.editSeqs[mid]
      if (v <= seq) lo = mid + 1
      else hi = mid - 1
    }
    // The crater follows any rooms opened by this same intent.
    return this.editSeqs[hi] === seq ? hi : -1
  }

  /** Release both parts together, after the mover has committed any
   * outstanding support checks. Sequence numbers survive log compaction. */
  retireWalkIns(seqs: readonly number[]): boolean {
    if (!this.onRetireWalkIns || seqs.some(seq => seq > this.editSeq && seq <= this.submittedEditCount)) return false
    const groups: number[] = [], edits: Edit[] = []
    const indices = seqs.map(seq => this.editIndex(seq))
    // Check both tiers before touching either. Work on other blocks
    // must not pin every storefront along a drive.
    if (this.pendingDisplayHits) for (const at of indices) {
      const edit = this.edits[at]
      if (!edit?.walkInShell) continue
      for (const hit of this.supportHits(this.pendingDisplayHits)) if (needsSupportCheck(edit.box, hit)) return false
    }
    for (const at of indices) {
      const edit = this.edits[at]
      if (!edit?.walkInShell || !edit.walkInGroup) continue
      groups.push(edit.walkInGroup)
      this.retirePageGroup(edit.walkInGroup, edit.box)
      edits.push(edit)
      this.editsBytes -= edit.words.byteLength
      this.edits[at] = RETIRED_EDIT
      this.retiredEdits++
      // Drop even merged column summaries. The bounded shell cache may
      // still own the original words, so don't transfer their buffer.
      this.touch(edit, false, at)
    }
    if (edits.length) {
      this.onRetireWalkIns(groups, edits)
      this.compactRetiredEdits()
    }
    return true
  }

  /** Empties a slot: its tree's words go back to the pool once the box no longer points at them, and it is MISSING. */
  private release(level: Level, slot: number) {
    this.dropTree(level, slot)
    level.vacate(slot)
  }

  /**
   * Detaches a slot's tree from the pool (#1685: allocation apart from publication): its words are freed after the next
   * `flush` writes a box that no longer points at them. The slot's state and what the shader reads are the caller's.
   */
  private dropTree(level: Level, slot: number) {
    if (this.paged) this.paged.drop(level, slot)
    else if (level.at[slot] >= 0) this.deferFree(level.at[slot], level.size[slot])
    level.at[slot] = -1
    level.size[slot] = 0
  }

  /** Every slot waiting on one of the asks `ids` (a maker let go) is wanted again; the plan asks it of another. */
  private abandonAsks(ids: ReadonlySet<number>) {
    if (ids.size) for (const level of this.levels) {
      let changed = false
      for (let i = 0; i < level.state.length; i++) if (ids.has(level.asked[i]) && level.abandon(i)) changed = true
      if (changed) level.statsDirty = true
    }
    this.plan = true
  }

  /**
   * Lets every maker go at once, with nothing it owed left hanging (#1685): its pillar asks are rejected, its merges
   * forgotten (so their columns may be merged again), its look-ahead jobs dropped and what it was making wanted again.
   * `end` stops the page's pings to it (bay.ts `share`).
   */
  private dismissMakers(reason: string) {
    for (const w of this.workers) {
      for (const pid of w.pillarIds) {
        const pending = this.pillarPending.get(pid)
        if (pending) { this.pillarPending.delete(pid); pending.reject(new Error(reason)) }
      }
      w.pillarIds.clear()
      for (const [id, p] of this.tidyPending) if (p.maker === w) { this.tidyPending.delete(id); this.tidying[p.level]?.delete(p.key) }
      for (const id of w.asked) this.jobs.forgetAhead(id)
      this.abandonAsks(w.asked)
      w.asked.clear(); w.askedAt.clear(); w.askedInfo.clear(); w.busy = 0
      try { end(w.worker) } catch { /* its port is already closed */ }
      try { w.worker.terminate() } catch { /* already gone */ }
    }
    this.workers = []
  }

  /** True if column `(levelIndex, sx, sz)` is inside the 10-15 s breadcrumb hysteresis window (#1617). */
  isBreadcrumbColumn(levelIndex: number, sx: number, sz: number, now = performance.now()): boolean {
    return this.breadcrumbs.has(columnKey(levelIndex, sx, sz), now)
  }

  /** Number of hot out-of-box GPU sectors currently parked in the breadcrumb cache (diagnostic, #1617). */
  get breadcrumbCacheSize(): number { return this.breadcrumbCache.size }

  /** Tags traversed L0..L2 columns and Bay tiles so a sudden 180-deg J-turn reuses hot GPU sectors & tiles (#1617). */
  private recordEyeBreadcrumbs(ex: number, ez: number, now: number): void {
    if (Number.isFinite(this.lastBreadcrumbX) && Math.hypot(ex - this.lastBreadcrumbX, ez - this.lastBreadcrumbZ) < 32 && now - this.lastBreadcrumbAt < 150) {
      return
    }
    this.lastBreadcrumbX = ex
    this.lastBreadcrumbZ = ez
    this.lastBreadcrumbAt = now
    const maxLvl = Math.min(2, this.levels.length - 1)
    for (let lvl = 0; lvl <= maxLvl; lvl++) {
      const size = SIDE << lvl
      const cx = Math.floor(ex / size), cz = Math.floor(ez / size)
      const rad = !this.compactL0Enabled && lvl === 0 ? 2 : 1
      for (let dz = -rad; dz <= rad; dz++) {
        for (let dx = -rad; dx <= rad; dx++) {
          this.breadcrumbs.mark(columnKey(lvl, cx + dx, cz + dz), now)
        }
      }
    }
    const f = this.fineScale
    recordBreadcrumb(ex / f, ez / f, now)
  }

  private freeCachedEntry(entry: CachedBreadcrumbSector): void {
    if (entry.at < 0) return
    if (entry.flushEpoch < this.flushEpoch) {
      this.pool.give(entry.at, entry.size)
    } else {
      this.deferFree(entry.at, entry.size)
    }
  }

  private clearStaged(): void {
    for (const msg of this.staged.values()) {
      releaseBuffer(msg.words.buffer)
      releaseBuffer(msg.sizes.buffer)
    }
    this.staged.clear()
    this.stagedBytes = 0
  }

  private bumpBreadcrumbCol(level: number, sx: number, sz: number, delta: number, touchedAt?: number): void {
    const ck = columnKey(level, sx, sz)
    const next = (this.breadcrumbColCounts.get(ck) ?? 0) + delta
    if (next > 0) {
      this.breadcrumbColCounts.set(ck, next)
      if (delta > 0 && touchedAt !== undefined) {
        const prevOld = this.breadcrumbColOldest.get(ck)
        if (prevOld === undefined || touchedAt < prevOld) this.breadcrumbColOldest.set(ck, touchedAt)
      }
    } else {
      this.breadcrumbColCounts.delete(ck)
      this.breadcrumbColOldest.delete(ck)
    }
    this.trackedTreeBreadcrumbSize = this.breadcrumbCache.size
    this.trackedUniformBreadcrumbSize = this.uniformBreadcrumbCache.size
  }

  private clearBreadcrumbCache(): void {
    this.clearStaged()
    this.jobs.cancelAhead()
    this.arrivals.fill(0)
    this.fadeUntil = 1
    this.uniformBreadcrumbCache.clear()
    this.breadcrumbColCounts.clear()
    this.breadcrumbColOldest.clear()
    this.trackedUniformBreadcrumbSize = 0
    if (!this.breadcrumbCache.size) { this.trackedTreeBreadcrumbSize = 0; return }
    for (const entry of this.breadcrumbCache.values()) this.freeCachedEntry(entry)
    this.breadcrumbCache.clear()
    this.trackedTreeBreadcrumbSize = 0
  }

  private invalidateBreadcrumbBox(box: readonly [number, number, number, number, number, number]): void {
    const f = this.fineScale
    const sweep = (cache: Map<string, CachedBreadcrumbSector>) => {
      for (const [key, entry] of cache) {
        const size = SIDE << entry.level
        const pad = this.surfaceReach(entry.level)
        const x0 = entry.sx * size, x1 = x0 + size
        const y0 = entry.sy * size, y1 = y0 + size
        const z0 = entry.sz * size, z1 = z0 + size
        if (
          box[0] * f < x1 && box[3] * f > x0 &&
          (box[1] - pad) * f < y1 && (box[4] + 2 * pad) * f > y0 &&
          box[2] * f < z1 && box[5] * f > z0
        ) {
          cache.delete(key)
          this.bumpBreadcrumbCol(entry.level, entry.sx, entry.sz, -1)
          this.freeCachedEntry(entry)
        }
      }
    }
    if (this.breadcrumbCache.size) sweep(this.breadcrumbCache)
    if (this.uniformBreadcrumbCache.size) sweep(this.uniformBreadcrumbCache)
  }

  private breadcrumbTtlMs(): number {
    if (this.raceLine) return 180_000
    return this.compactL0Enabled ? BREADCRUMB_TTL_MS : 60_000
  }

  private nearRaceLine(levelIndex: number, sx: number, sz: number): boolean {
    const line = this.raceLine
    if (!line || line.length < 4 || levelIndex > 2) return false
    const size = SIDE << levelIndex
    const px = (sx + 0.5) * size, pz = (sz + 0.5) * size
    const margin = (levelIndex === 0 ? 640 : 1200) + size * 0.71
    const maxD2 = margin * margin
    for (let i = 0; i < line.length - 2; i += 2) {
      const ax = line[i], az = line[i + 1], bx = line[i + 2], bz = line[i + 3]
      const abx = bx - ax, abz = bz - az
      const len2 = abx * abx + abz * abz
      const t = len2 > 1e-6 ? Math.max(0, Math.min(1, ((px - ax) * abx + (pz - az) * abz) / len2)) : 0
      const dx = px - (ax + abx * t), dz = pz - (az + abz * t)
      if (dx * dx + dz * dz <= maxD2) return true
    }
    return false
  }

  private pruneBreadcrumbCache(now: number): void {
    if ((!this.breadcrumbCache.size && !this.uniformBreadcrumbCache.size) || now - this.lastBreadcrumbPruneAt < 1000) return
    this.lastBreadcrumbPruneAt = now
    const cutoff = now - this.breadcrumbTtlMs()
    for (const [key, entry] of this.breadcrumbCache) {
      if (entry.touchedAt < cutoff) {
        this.breadcrumbCache.delete(key)
        this.bumpBreadcrumbCol(entry.level, entry.sx, entry.sz, -1)
        this.freeCachedEntry(entry)
      } else {
        break
      }
    }
    for (const [key, entry] of this.uniformBreadcrumbCache) {
      if (entry.touchedAt < cutoff) {
        this.uniformBreadcrumbCache.delete(key)
        this.bumpBreadcrumbCol(entry.level, entry.sx, entry.sz, -1)
      } else {
        break
      }
    }
  }

  private trimUniformBreadcrumbCache(): void {
    const uniformCap = this.compactL0Enabled
      ? this.maxBreadcrumbCache * (this.raceLine ? 48 : 8)
      : (this.raceLine ? 24576 : 16384)
    while (this.uniformBreadcrumbCache.size > uniformCap) {
      const oldestKey = this.uniformBreadcrumbCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.uniformBreadcrumbCache.get(oldestKey)!
      this.uniformBreadcrumbCache.delete(oldestKey)
      this.bumpBreadcrumbCol(oldest.level, oldest.sx, oldest.sz, -1)
    }
  }

  private trimTreeBreadcrumbCache(): void {
    const treeCap = this.compactL0Enabled
      ? this.maxBreadcrumbCache * (this.raceLine ? 4 : 1)
      : (this.raceLine ? 8192 : 6144)
    while (this.breadcrumbCache.size > treeCap) {
      const oldestKey = this.breadcrumbCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.breadcrumbCache.get(oldestKey)!
      this.breadcrumbCache.delete(oldestKey)
      this.bumpBreadcrumbCol(oldest.level, oldest.sx, oldest.sz, -1)
      this.freeCachedEntry(oldest)
    }
  }

  private parkBreadcrumb(level: Level, slot: number, sx: number, sy: number, sz: number, now: number): boolean {
    if (level.index > 2 || this.maxBreadcrumbCache <= 0) return false
    if (level.state[slot] !== READY || level.previousCore?.[slot] || level.provisional[slot]) return false
    const at = level.at[slot]
    const poolFrac = this.pool.used / Math.max(1, this.pool.capacity)
    const keepPhoneWarm = this.compactL0Enabled && (at < 0 || poolFrac < 0.80)
    const keepDesktopWarm = !this.compactL0Enabled && (at < 0 || poolFrac < 0.88)
    const raceProtected = this.nearRaceLine(level.index, sx, sz)
    if (!keepPhoneWarm && !keepDesktopWarm && !this.isBreadcrumbColumn(level.index, sx, sz, now) && !raceProtected) return false
    const key = breadcrumbSectorKey(level.index, sx, sy, sz)
    if (at < 0) {
      // Zero-pool-byte air/uniform sectors: park alongside tree sectors so restored columns are 100% READY with 0 worker re-bakes (#1655).
      const prevTree = this.breadcrumbCache.get(key)
      if (prevTree) {
        this.breadcrumbCache.delete(key)
        this.bumpBreadcrumbCol(prevTree.level, prevTree.sx, prevTree.sz, -1)
        this.freeCachedEntry(prevTree)
      }
      const hadUniform = this.uniformBreadcrumbCache.delete(key)
      this.uniformBreadcrumbCache.set(key, {
        level: level.index,
        sx,
        sy,
        sz,
        at: -1,
        size: 0,
        word: level.top[slot],
        high: level.high[slot],
        touchedAt: now,
        flushEpoch: this.flushEpoch,
      })
      if (!hadUniform) this.bumpBreadcrumbCol(level.index, sx, sz, 1, now)
      level.vacate(slot)
      this.trimUniformBreadcrumbCache()
      return true
    }
    if (poolFrac > (this.compactL0Enabled ? 0.82 : 0.88)) return false
    if (this.uniformBreadcrumbCache.delete(key)) this.bumpBreadcrumbCol(level.index, sx, sz, -1)
    const prev = this.breadcrumbCache.get(key)
    if (prev) {
      this.breadcrumbCache.delete(key)
      this.bumpBreadcrumbCol(prev.level, prev.sx, prev.sz, -1)
      this.freeCachedEntry(prev)
    }
    const entry: CachedBreadcrumbSector = {
      level: level.index,
      sx,
      sy,
      sz,
      at,
      size: level.size[slot],
      word: level.top[slot],
      high: level.high[slot],
      touchedAt: now,
      flushEpoch: this.flushEpoch,
    }
    this.breadcrumbCache.set(key, entry)
    this.bumpBreadcrumbCol(level.index, sx, sz, 1, now)
    // The tree's words go with the parked entry, not back to the pool.
    level.at[slot] = -1
    level.size[slot] = 0
    level.vacate(slot)
    this.trimTreeBreadcrumbCache()
    return true
  }

  private takeBreadcrumbCache(levelIndex: number, sx: number, sy: number, sz: number, now: number): CachedBreadcrumbSector | null {
    if ((!this.breadcrumbCache.size && !this.uniformBreadcrumbCache.size) || levelIndex > 2) return null
    if (!this.breadcrumbColCounts.has(columnKey(levelIndex, sx, sz))) return null
    const key = breadcrumbSectorKey(levelIndex, sx, sy, sz)
    let entry = this.breadcrumbCache.get(key)
    if (entry) {
      this.breadcrumbCache.delete(key)
      this.bumpBreadcrumbCol(levelIndex, sx, sz, -1)
    } else {
      entry = this.uniformBreadcrumbCache.get(key)
      if (!entry) return null
      this.uniformBreadcrumbCache.delete(key)
      this.bumpBreadcrumbCol(levelIndex, sx, sz, -1)
    }
    if (now - entry.touchedAt > this.breadcrumbTtlMs()) {
      this.freeCachedEntry(entry)
      return null
    }
    return entry
  }

  /** Reclaims parked out-of-box breadcrumb GPU sectors before evicting any active in-box sector (#1617). */
  private evictBreadcrumbCacheFor(n: number): number {
    if (!this.breadcrumbCache.size) return -1
    const wantCls = this.pool.slabEnabled ? this.pool.classOf(n) : -1
    // Fast path: under slab bucketing, release a single oldest cached sector of the exact needed size class.
    if (wantCls >= 0) {
      for (const [key, entry] of this.breadcrumbCache) {
        if (this.pool.slabClassAt(entry.at) !== wantCls) continue
        this.breadcrumbCache.delete(key)
        this.bumpBreadcrumbCol(entry.level, entry.sx, entry.sz, -1)
        if (entry.flushEpoch < this.flushEpoch) {
          this.pool.give(entry.at, entry.size)
        } else {
          this.deferFree(entry.at, entry.size)
          this.flushInternal(false)
        }
        const room = this.pool.take(n)
        if (room >= 0) return room
      }
    }
    // Fallback for direct allocations (`> MAX_SLAB_WORDS`) or new slab pages: release entries that immediately
    // return words to `pool.free` first (direct allocations or last-slot slab pages).
    let needFlush = false
    for (const [key, entry] of this.breadcrumbCache) {
      const cls = this.pool.slabClassAt(entry.at)
      if (cls >= 0 && !this.pool.wouldEmptySlabPage(entry.at)) continue
      this.breadcrumbCache.delete(key)
      this.bumpBreadcrumbCol(entry.level, entry.sx, entry.sz, -1)
      if (entry.flushEpoch < this.flushEpoch) {
        this.pool.give(entry.at, entry.size)
        const room = this.pool.take(n)
        if (room >= 0) return room
      } else {
        this.deferFree(entry.at, entry.size)
        needFlush = true
      }
    }
    if (needFlush) {
      this.flushInternal(false)
      const room = this.pool.take(n)
      if (room >= 0) return room
    }
    // Multi-slot slab pages entirely held by parked breadcrumbs need multiple frees before emptying a page (#1655).
    needFlush = false
    let freed = 0
    for (const [key, entry] of this.breadcrumbCache) {
      this.breadcrumbCache.delete(key)
      this.bumpBreadcrumbCol(entry.level, entry.sx, entry.sz, -1)
      if (entry.flushEpoch < this.flushEpoch) {
        this.pool.give(entry.at, entry.size)
        if ((++freed & 7) === 0) {
          const room = this.pool.take(n)
          if (room >= 0) return room
        }
      } else {
        this.deferFree(entry.at, entry.size)
        needFlush = true
        if (++freed >= 32) {
          this.flushInternal(false)
          needFlush = false
          const room = this.pool.take(n)
          if (room >= 0) return room
        }
      }
    }
    if (needFlush) this.flushInternal(false)
    return this.pool.take(n)
  }

  /**
   * Enables or disables Turn-Burst Bandwidth Reallocation during sharp yaw-rate spikes (#1617).
   * When active, cancels stale queued asks that just swung behind the camera, pauses rear-hemisphere
   * baking, and funnels 100% of worker + GPU upload byte budget into the newly swung forward frustum.
   */
  setTurnBurst(active: boolean): void {
    const next = !!active
    if (next === this.turnBurstActive) {
      if (next && this.hasFrustum && this.asks.length > 0) this.cancelRearQueuedAsks()
      return
    }
    this.turnBurstActive = next
    if (next) {
      if (this.hasFrustum) this.cancelRearQueuedAsks()
      this.plan = true
    } else {
      this.plan = true
    }
  }

  /** Whether turn-burst bandwidth reallocation is currently active (#1617). */
  get isTurnBurstActive(): boolean { return this.turnBurstActive }

  /** True for an L0 column within the immediate 360-deg safety ring around the eye (14 m at speed, 28 m otherwise, #1659, #1654). */
  private isNearL0Ring(levelIndex: number, sx: number, sz: number): boolean {
    if (levelIndex !== 0 || !this.lastEye) return false
    const cx = (sx + 0.5) * SIDE, cz = (sz + 0.5) * SIDE
    const dx = cx - this.lastEye[0], dz = cz - this.lastEye[2]
    const rad = this.streamHint ? 140 : 280
    return dx * dx + dz * dz <= rad * rad
  }

  /**
   * Whether column `(sx, sz)` of `level` is in view from `eye` now (#1737): the frustum's planes (set again whenever the
   * view turns) against the column's box measured from this eye, not from the eye the frustum was last set at, which
   * lags by up to 32 cells an axis. The 3 x 3 kept round the eye is round this eye too, so a column behind the eye is
   * never taken for one in view because it was beside the old one. False with no frustum.
   */
  private columnInViewFrom(level: Level, sx: number, sz: number, eye: readonly [number, number, number]): boolean {
    if (!this.hasFrustum) return false
    const size = SIDE << level.index
    if (Math.abs(sx - Math.floor(eye[0] / size)) <= 1 && Math.abs(sz - Math.floor(eye[2] / size)) <= 1) return true
    const l0 = sx * size - eye[0], h0 = l0 + size
    const l1 = level.origin[1] * size - eye[1], h1 = l1 + level.grid[1] * size
    const l2 = sz * size - eye[2], h2 = l2 + size
    const p = this.fPlanes
    for (let k = 0; k < 9; k += 3) {
      const nx = p[k], ny = p[k + 1], nz = p[k + 2]
      if (nx * (nx > 0 ? h0 : l0) + ny * (ny > 0 ? h1 : l1) + nz * (nz > 0 ? h2 : l2) < 0) return false
    }
    return true
  }

  /** Maps a column ask to its primary Bay tile `[bayLevel, tileKey]` for maker tile-affinity routing (#1659). */
  private askBayTile(level: number, sx: number, sz: number): readonly [number, string] {
    const lod = Math.max(0, level - (this.options.fine ?? 0))
    const cell = 1 << lod
    const bayLevel = cell <= 8 ? 0 : cell <= 16 ? 1 : 2
    const lvls = bayLevels()
    const tileSize = lvls[bayLevel]?.size ?? (bayLevel === 0 ? 2500 : bayLevel === 1 ? 10000 : 40000)
    const size = SIDE << level
    const f = this.fineScale
    const cx = ((sx + 0.5) * size) / f
    const cz = ((sz + 0.5) * size) / f
    return [bayLevel, `${Math.floor(cx / tileSize)}_${Math.floor(cz / tileSize)}`]
  }

  /** Drops stale queued asks that swung behind the camera during a sharp turn burst (#1617). */
  private cancelRearQueuedAsks(): number {
    if (!this.hasFrustum || !this.asks.length) return 0
    let keep = 0, cancelled = 0
    for (let i = 0; i < this.asks.length; i++) {
      const ask = this.asks[i]
      const level = this.levels[ask.level]
      if (this.isNearL0Ring(ask.level, ask.sx, ask.sz) || this.protectedColumn(ask.level, ask.sx, ask.sz) || this.columnInFrustum(level, ask.sx, ask.sz)) {
        this.asks[keep++] = ask
      } else {
        cancelled++
        let changed = false
        for (let sy = ask.y0; sy <= ask.y1; sy++) {
          if (!level.holds(ask.sx, sy, ask.sz)) continue
          const slot = level.slot(ask.sx, sy, ask.sz)
          if (level.unqueue(slot)) changed = true
        }
        if (changed) level.statsDirty = true
      }
    }
    if (cancelled > 0) {
      this.asks.length = keep
      this.stats.turnBurstCancelled += cancelled
    }
    return cancelled
  }

  /** Moves the boxes to be round `eye` (in the finest cells), asks for what is missing, and writes what changed to the GPU. */
  /** `send`'s ms gathering columns' edits (`getReach`, `streamForColumn`) and merging them (`tidy`), for stream-probe.ts. */
  private sentReachMs = 0
  private sentTidyMs = 0
  update(eye: readonly [number, number, number]) {
    const now = performance.now()
    const timed = streamOn(), t0 = timed ? now : 0
    this.answerSendsThisFrame = 0
    this.frameUploadBytes = 0
    this.pagedReclaims = 0
    this.moved.length = 0
    this.movedShifts.length = 0
    const ex = eye[0], ey = eye[1], ez = eye[2]
    this.lastEye = [ex, ey, ez]
    const v = this.eyeTracker.update(ex, ez, now)
    if (this.leadAsks) { const ahead = lookahead(v[0], v[1], this.leadParams); this.leadX = ahead.dx; this.leadZ = ahead.dz } else { this.leadX = 0; this.leadZ = 0 }
    // Asymmetric velocity-biased clipmap centering (#1617): smoothly shifts L0..L1 box origin forward
    // by ~25-30% along heading at speed (+50-60% forward L0 reach, 20-25% behind) and smoothly
    // re-centers to 50/50 under hard braking, low speed, or turn-burst J-turns.
    const bias = this.centerBias.update(v[0], v[1], now, this.centerBiasEnabled, this.turnBurstActive || !!this.streamHint?.braking)
    this.isDrivingFast = bias.speedMps >= 10
    this.recordEyeBreadcrumbs(ex, ez, now)
    this.pruneBreadcrumbCache(now)
    for (const level of this.levels) {
      const size = SIDE << level.index, g = level.grid, o = level.origin
      this.centerBias.sectorOffset(level.index, g[0], g[2], this.biasOffScratch)
      // Keep the skirt centred through braking and blind reversals. A 16-wide L1
      // centred on the nearest edge covers at least 96 m on either side.
      // A smaller box cannot cover that skirt. Preserve its velocity bias
      // instead of sacrificing another one or two sectors of forward reach.
      let ox: number, oz: number
      if (this.isCompactPhoneL0(level)) {
        // Compact phone 8×8 L0 box (51.2 m): center symmetrically on the nearest sector boundary with zero
        // forward bias so all four edges stay 22.4-28.8 m from the eye (outside the 20 m audit radius) and
        // braking, cornering, or dismounting never drops columns inside 20 m (#1659).
        ox = Math.round(ex / size) - (g[0] >> 1)
        oz = Math.round(ez / size) - (g[2] >> 1)
      } else {
        if (this.streamHint && level.index <= 2 && g[0] >= 12 && g[2] >= 12) {
          // Keep L0 (>= 48 m all sides on 16-wide), L1 (>= 121.6 m on 20-wide) and L2 (>= 140.8 m on 12-wide)
          // centred on the nearest sector boundary so sudden 180-deg J-turns and braking never expose
          // < 40 m L0 reach or < 100 m L1/L2 skirts (#1654).
          ox = Math.round(ex / size) - (g[0] >> 1)
          oz = Math.round(ez / size) - (g[2] >> 1)
        } else {
          ox = Math.floor(ex / size) - (g[0] >> 1) + this.biasOffScratch[0]
          oz = Math.floor(ez / size) - (g[2] >> 1) + this.biasOffScratch[1]
        }
      }
      const defaultOy = Math.floor(ey / size) - (g[1] >> 1)
      let oy = defaultOy
      if (this.streamHint && Number.isFinite(o[1])) {
        // Vertical hysteresis (#1654): on hilly SF streets, keep `o[1]` steady while the eye remains
        // inside the vertical box with at least 1 sector margin above and below, and step by 1 sector
        // at a time on gradual hills so crossing a 6.4 m step never evicts half the box at once.
        const eyeSy = Math.floor(ey / size)
        if (eyeSy >= o[1] + 1 && eyeSy <= o[1] + g[1] - 2) oy = o[1]
        else if (Math.abs(oy - o[1]) <= g[1] >> 1) oy = o[1] + Math.sign(oy - o[1])
      }
      if (ox === o[0] && oy === o[1] && oz === o[2]) continue
      const shiftRec = this.shiftPool[level.index]
      shiftRec.oldOrigin[0] = o[0]; shiftRec.oldOrigin[1] = o[1]; shiftRec.oldOrigin[2] = o[2]
      shiftRec.newOrigin[0] = ox; shiftRec.newOrigin[1] = oy; shiftRec.newOrigin[2] = oz
      o[0] = ox; o[1] = oy; o[2] = oz
      level.dirty = true
      level.statsDirty = true
      this.moved.push(level.index)
      this.movedShifts.push(shiftRec)
      mark(BOX_SHIFT)
      streamMoved(level.index)
      this.plan = true
      // Each slot now belongs to one sector of the new box: park breadcrumb sectors into the hot GPU cache
      // instead of freeing them, and instantly restore cached breadcrumb sectors on a 180-deg J-turn (#1617).
      for (let wy = 0; wy < g[1]; wy++) for (let wz = 0; wz < g[2]; wz++) for (let wx = 0; wx < g[0]; wx++) {
        const slot = wx + g[0] * (wz + g[2] * wy)
        const sx = ox + mod(wx - ox, g[0]), sy = oy + mod(wy - oy, g[1]), sz = oz + mod(wz - oz, g[2])
        const k = slot * 3
        const oldSx = level.key[k], oldSy = level.key[k + 1], oldSz = level.key[k + 2]
        if (oldSx === sx && oldSy === sy && oldSz === sz && level.state[slot] !== MISSING) continue
        if (!this.parkBreadcrumb(level, slot, oldSx, oldSy, oldSz, now)) {
          // Paged slots return directly to the arena. Their frees never go
          // through drainFreed, which wakes blocked columns in the slab path.
          if (this.paged && level.at[slot] >= 0 && this.poolFullKeys.size) this.wakePoolFull()
          this.release(level, slot)
        }
        // An edit box kept for the brick surface belongs to the sector, not the slot (#1685): the next resident is new.
        if (level.index === 0 && this.pendingL0EditBoxes.size && (oldSx !== sx || oldSy !== sy || oldSz !== sz)) this.pendingL0EditBoxes.delete(slot)
        level.key[k] = sx; level.key[k + 1] = sy; level.key[k + 2] = sz
        const cached = this.takeBreadcrumbCache(level.index, sx, sy, sz, now)
        if (cached) {
          level.restore(slot, cached.at, cached.size, cached.word, cached.high)
          this.stats.breadcrumbHits++
          if (level.index === 0 && this.onSectorReady) {
            this.onSectorReady(sx, sy, sz, null)
          } else if (level.index > 0 && level.index <= 2 && this.onCoarseSectorReady) {
            this.onCoarseSectorReady(level.index, sx, sy, sz)
          }
        }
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
      this.maybeRecycle(w)
    }
    if (this.again.length) this.retry()
    if (this.holdOff.size) {
      let woke = false
      for (const [k, due] of this.holdOff) {
        if (due <= now) { this.holdOff.delete(k); this.lackingCols.delete(k); this.poolFullKeys.delete(k); this.evictedKeys.delete(k); woke = true }
      }
      if (this.moved.length > 0 && this.evictedKeys.size) {
        let pendingFree = 0
        for (let i = 0; i < this.freed.length; i++) pendingFree += this.pool.allocatedWords(this.freed[i].at, this.freed[i].size)
        if ((this.paged?.words ?? this.pool.used) - pendingFree < this.pool.capacity * 0.85) {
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
          if (held && !this.jobs.ofOldBuild(id) && (stalledId === null || now - sent > askLimit)) this.holdColumn(held)
        }
        w.lose({
          cause: stalledId !== null ? 'stalled' : 'silent',
          message: stalledId !== null ? `column ask stalled ${stalledMs} ms` : `worker silent ${silentMs} ms`,
          ...(info ?? {}),
        })
      }
    }
    const hadPending = this.pendingTakeHead < this.pendingTakes.length
    if (hadPending) this.drainPendingTakes()
    const t1 = timed ? performance.now() : 0
    this.stagedClaimedThisPlan = 0
    if (this.plan) this.replan(eye)
    // A wrap can claim prebuilt staged rows; drain them immediately even if an earlier coarse answer
    // drained above so freshly shifted L0 columns become READY on the exact shift frame (#1659).
    if ((!hadPending || this.stagedClaimedThisPlan > 0) && this.pendingTakeCount) this.drainPendingTakes()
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
    const idle = !this.resting && this.pendingTakeHead >= this.pendingTakes.length && !this.asks.length && !this.again.length && !this.rehires.length && s.made > 0 && s.wanted === 0 && s.stale === 0 && s.flying === 0
      && this.workers.every((w) => w.busy === 0 && w.pillarIds.size === 0)
    if (!idle) { this.wholeSince = 0; return }
    const now = performance.now()
    if (!this.wholeSince) this.wholeSince = now
    if (now - this.wholeSince < this.restAfterMs) return
    this.dismissMakers('makers rest')
    this.resting = true
    this.wholeSince = 0
    // Nothing more is made while it rests: release parked breadcrumbs and shrink the pool buffer to what is live.
    this.clearBreadcrumbCache()
    this.drainFreed(false)
    if (!this.paged) this.fit(this.pool.end())
  }
  /** Hires the makers again after they rested: what they held is fetched again from the page's held tiles. */
  private wake() {
    if (!this.resting) return
    if (this.options.pagedCore && !this.paged) {
      this.paged = this.openPages()
    }
    this.resting = false
    this.fit(this.options.poolWords)
    for (let i = 0; i < this.options.workers; i++) this.workers.push(this.hire())
  }

  /**
   * Releases SF city sector GPU buffers, resident octree pool memory, cached reach edits, and maker
   * Web Workers when leaving the game for Studio (#1367), keeping peak memory inside mobile WebKit
   * jetsam budgets. Returning to SF calls `resumeFromStudio()` to re-allocate and stream cleanly.
   */
  releaseForStudio(): void {
    this.closePages()
    this.dropPendingTakes()
    this.clearBreadcrumbCache()
    this.breadcrumbs.clear()
    this.centerBias.reset()
    this.uploadRing.clear()
    this.failTries.clear()
    this.holdOff.clear()
    this.lackingCols.clear()
    this.poolFullKeys.clear()
    this.evictedKeys.clear()
    this.pendingL0EditBoxes.clear()
    this.again.length = 0
    this.tries.clear()
    this.asks.length = 0
    this.rehires.length = 0
    for (const columns of this.reach) {
      if (!columns) continue
      for (const [key, list] of columns) {
        if (list !== null) this.setReach(this.reach.indexOf(columns), key, null)
      }
    }
    for (const level of this.levels) {
      for (let slot = 0; slot < level.state.length; slot++) this.release(level, slot)
      level.forgetAsks()
      level.origin = [NaN, NaN, NaN]
      level.whole = { low: [0, 0, 0], high: [0, 0, 0] }
      level.isWhole = false
      level.dirty = true
      level.statsDirty = true
    }
    this.flush()
    this.dismissMakers('world released for Studio')
    this.resting = true
    this.wholeSince = 0
    if (this.paged) { this.paged = undefined; this.pool.used = 0 }
    this.fit(0)
  }

  /** Restores the octree pool buffer and maker workers after returning from Studio (#1367). */
  resumeFromStudio(): void {
    this.wake()
    this.plan = true
    this.resetWatchdog(performance.now())
  }

  /** Returns a copy of all live (non-retired) terrain edits for migration across `device.lost` recovery (#1495). */
  activeEdits(): Edit[] {
    const out: Edit[] = []
    for (let i = 0; i < this.edits.length; i++) {
      const e = this.edits[i]
      if (e !== RETIRED_EDIT) out.push(e)
    }
    return out
  }

  /** Terminates all maker workers and destroys GPU octree/box buffers on teardown or `device.lost` (#1495). */
  destroy(): void {
    this.dropPendingTakes()
    this.clearBreadcrumbCache()
    this.breadcrumbs.clear()
    this.centerBias.reset()
    this.uploadRing.destroy()
    this.closePages()
    this.paged = undefined
    this.failTries.clear()
    this.holdOff.clear()
    this.lackingCols.clear()
    this.poolFullKeys.clear()
    this.evictedKeys.clear()
    this.pendingL0EditBoxes.clear()
    this.again.length = 0
    this.tries.clear()
    this.asks.length = 0
    this.rehires.length = 0
    this.dismissMakers('world destroyed')
    if (this.pillarPending.size) {
      for (const pending of this.pillarPending.values()) {
        pending.reject(new Error('world destroyed'))
      }
      this.pillarPending.clear()
    }
    this.resting = true
    try { this.poolBuffer.destroy() } catch { /* ignore */ }
    try { this.topBuffer.destroy() } catch { /* ignore */ }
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
    const now = performance.now()
    let keep = 0
    let anyDue = false
    for (let i = 0; i < this.again.length; i++) {
      const a = this.again[i]
      if (a.due > now) {
        this.again[keep++] = a
        continue
      }
      anyDue = true
      const level = this.levels[a.level]
      // The last level may show a provisional seed while a Bay pack
      // arrives. A worker upload can outlast its backoff, including only
      // part of a column. Keep the retry until every such slot has landed.
      let pending = false
      for (let sy = a.y0; sy <= a.y1; sy++) {
        if (!level.holds(a.sx, sy, a.sz)) continue
        const slot = level.slot(a.sx, sy, a.sz)
        if (this.paged && level.awaits(slot, a.id)) pending = true
        if (level.state[slot] === READY && level.asked[slot] === a.id && level.invalidate(slot)) { level.statsDirty = true; this.plan = true }
      }
      if (pending) this.again[keep++] = a
    }
    if (anyDue) this.again.length = keep
  }

  /**
   * Configures camera-frustum column prioritization (and optional `frustumOnly` gating before `seen.near` so back-hemisphere
   * sectors and coarse levels past `farFrom` wait until the opening view is ready, #840). Allocation-free when unchanged.
   */
  setFrustum(frustum: WorldFrustum | null, only = false): void {
    const nextOnly = !!frustum && only
    if (!frustum) {
      if (this.hasFrustum || this.frustumOnly) {
        this.hasFrustum = false
        this.frustumOnly = false
        this.plan = true
      }
      return
    }
    const ex = frustum.eye[0], ey = frustum.eye[1], ez = frustum.eye[2]
    const f0 = frustum.forward[0], f1 = frustum.forward[1], f2 = frustum.forward[2]
    const r0 = frustum.right[0], r1 = frustum.right[1], r2 = frustum.right[2]
    const tx = Math.max(0.1, frustum.tanHalfX * 1.25)
    const changed =
      !this.hasFrustum ||
      this.frustumOnly !== nextOnly ||
      f0 * this.fFwdX + f1 * this.fFwdY + f2 * this.fFwdZ < 0.999 ||
      Math.abs(tx - this.fTanX) > 0.02 ||
      Math.abs(ex - this.fEyeX) > 32 ||
      Math.abs(ey - this.fEyeY) > 32 ||
      Math.abs(ez - this.fEyeZ) > 32
    if (!changed) return
    this.hasFrustum = true
    this.frustumOnly = nextOnly
    this.fEyeX = ex; this.fEyeY = ey; this.fEyeZ = ez
    this.fFwdX = f0; this.fFwdY = f1; this.fFwdZ = f2
    this.fTanX = tx
    // Left, right, and front half-space inward normals (dot(n, p - eye) >= 0 is inside).
    this.fPlanes[0] = f0 * tx + r0; this.fPlanes[1] = f1 * tx + r1; this.fPlanes[2] = f2 * tx + r2
    this.fPlanes[3] = f0 * tx - r0; this.fPlanes[4] = f1 * tx - r1; this.fPlanes[5] = f2 * tx - r2
    this.fPlanes[6] = f0; this.fPlanes[7] = f1; this.fPlanes[8] = f2
    if (this.turnBurstActive) this.cancelRearQueuedAsks()
    this.plan = true
  }

  /** Whether column `(sx, sz)` in `level` lies inside the active camera frustum (always keeps the 3×3 ring round the eye). */
  private columnInFrustum(level: Level, sx: number, sz: number): boolean {
    if (!this.hasFrustum) return true
    const size = SIDE << level.index
    const esx = Math.floor(this.fEyeX / size), esz = Math.floor(this.fEyeZ / size)
    if (Math.abs(sx - esx) <= 1 && Math.abs(sz - esz) <= 1) return true
    const l0 = sx * size - this.fEyeX, h0 = l0 + size
    const l1 = level.origin[1] * size - this.fEyeY, h1 = l1 + level.grid[1] * size
    const l2 = sz * size - this.fEyeZ, h2 = l2 + size
    const p = this.fPlanes
    for (let k = 0; k < 9; k += 3) {
      const nx = p[k], ny = p[k + 1], nz = p[k + 2]
      if (nx * (nx > 0 ? h0 : l0) + ny * (ny > 0 ? h1 : l1) + nz * (nz > 0 ? h2 : l2) < 0) return false
    }
    return true
  }

  /**
   * Axis-aligned sub-box `[bx0, bx1) x [bz0, bz1)` inside `level`'s inner half-box that bounds all in-frustum columns
   * (plus the 3×3 ring around the eye). Using the AABB ensures `grow(level)` expands `level.whole` across the entire
   * visible opening view so `march.ts` marches every visible pixel without clipped diagonal corners (#840).
   */
  private frustumHalfBox(level: Level): [number, number, number, number] {
    const g = level.grid, o = level.origin
    const hx0 = o[0] + (g[0] >> 2), hx1 = hx0 + (g[0] >> 1)
    const hz0 = o[2] + (g[2] >> 2), hz1 = hz0 + (g[2] >> 1)
    if (!this.hasFrustum) return [hx0, hx1, hz0, hz1]
    let bx0 = hx1, bx1 = hx0, bz0 = hz1, bz1 = hz0
    for (let sz = hz0; sz < hz1; sz++) {
      for (let sx = hx0; sx < hx1; sx++) {
        if (!this.columnInFrustum(level, sx, sz)) continue
        if (sx < bx0) bx0 = sx
        if (sx + 1 > bx1) bx1 = sx + 1
        if (sz < bz0) bz0 = sz
        if (sz + 1 > bz1) bz1 = sz + 1
      }
    }
    return bx0 < bx1 && bz0 < bz1 ? [bx0, bx1, bz0, bz1] : [hx0, hx1, hz0, hz1]
  }

  /**
   * Readiness of the inner half-box across `levels`, scoped to the opening camera frustum's forward AABB when active (#840).
   * Matches `l.whole >= l.grid / 2` when no frustum is set.
   */
  frustumProgress(levels: readonly Level[]): { ready: number; total: number; share: number; done: boolean } {
    let ready = 0, total = 0
    for (let li = 0; li < levels.length; li++) {
      const l = levels[li], g = l.grid, o = l.origin
      if (Number.isNaN(o[0]) || Number.isNaN(o[1]) || Number.isNaN(o[2])) return { ready: 0, total: 1, share: 0, done: false }
      const [x0, x1, z0, z1] = this.frustumHalfBox(l)
      const y0 = o[1] + (g[1] >> 2), y1 = y0 + (g[1] >> 1)
      for (let sz = z0; sz < z1; sz++) {
        for (let sx = x0; sx < x1; sx++) {
          total++
          let colReady = true
          for (let sy = y0; sy < y1; sy++) {
            if (l.state[l.slot(sx, sy, sz)] < READY) { colReady = false; break }
          }
          if (colReady) ready++
        }
      }
    }
    return { ready, total, share: total > 0 ? ready / total : 0, done: total > 0 && ready === total }
  }

  /**
   * Readiness of all L0/L1/L2 (and optional L3 `< farFrom`) sectors within `radiusCells` of `center` (finest cells),
   * plus an optional forward runway corridor (e.g. Bay Bridge intro deck), for the honest boot gate (#1611).
   * Counts every in-box column overlapping the spawn radius or corridor; a column is ready only when every vertical
   * slot in the box is uploaded (`READY`, not `STALE`/`MISSING`/`FLYING`).
   */
  spawnRadiusProgress(
    center: readonly [number, number, number],
    radiusCells: number,
    levels?: readonly Level[],
    corridor?: { readonly to: readonly [number, number]; readonly halfWidthCells: number } | null,
  ): { readonly ready: number; readonly total: number; readonly share: number; readonly done: boolean } {
    const targetLevels = levels ?? this.levels.filter((l) => l.index <= 2 || (l.index === 3 && l.index < this.farFrom))
    if (targetLevels.length === 0) return { ready: 0, total: 0, share: 1, done: true }
    const cx0 = center[0], cz0 = center[2]
    const segDx = corridor ? corridor.to[0] - cx0 : 0
    const segDz = corridor ? corridor.to[1] - cz0 : 0
    const segLenSq = segDx * segDx + segDz * segDz
    let ready = 0, total = 0
    for (let li = 0; li < targetLevels.length; li++) {
      const l = targetLevels[li], g = l.grid, o = l.origin
      if (Number.isNaN(o[0]) || Number.isNaN(o[1]) || Number.isNaN(o[2])) {
        return { ready: 0, total: 1, share: 0, done: false }
      }
      const size = SIDE << l.index
      const halfDiag = size * 0.75
      const maxDistSq = (radiusCells + halfDiag) * (radiusCells + halfDiag)
      const corrHalfSq = corridor ? (corridor.halfWidthCells + halfDiag) * (corridor.halfWidthCells + halfDiag) : 0
      const y0 = o[1], y1 = o[1] + g[1]
      for (let sz = o[2]; sz < o[2] + g[2]; sz++) {
        const colZ = (sz + 0.5) * size
        for (let sx = o[0]; sx < o[0] + g[0]; sx++) {
          const colX = (sx + 0.5) * size
          const dx = colX - cx0, dz = colZ - cz0
          let inside = dx * dx + dz * dz <= maxDistSq
          if (!inside && corridor && segLenSq > 1e-3) {
            const t = Math.max(0, Math.min(1, (dx * segDx + dz * segDz) / segLenSq))
            const px = dx - segDx * t, pz = dz - segDz * t
            inside = px * px + pz * pz <= corrHalfSq
          }
          if (!inside) continue
          total++
          let colReady = true
          for (let sy = y0; sy < y1; sy++) {
            if (l.state[l.slot(sx, sy, sz)] !== READY) { colReady = false; break }
          }
          if (colReady) ready++
        }
      }
    }
    return { ready, total, share: total > 0 ? ready / total : 1, done: total > 0 && ready === total }
  }

  /** Whether the voxel sector containing world cell `(cx, cy, cz)` at `levelIndex` is uploaded (`READY` or `STALE`, #1613). */
  isSectorReady(levelIndex: number, cx: number, cy: number, cz: number): boolean {
    const level = this.levels[levelIndex]
    if (!level || !Number.isFinite(level.origin[0])) return false
    const f = this.fineScale
    const size = SIDE << level.index
    const sx = Math.floor((cx * f) / size)
    const sy = Math.floor((cy * f) / size)
    const sz = Math.floor((cz * f) / size)
    if (!level.holds(sx, sy, sz)) return false
    const st = level.state[level.slot(sx, sy, sz)]
    return st === READY || st === STALE || st === STALE_FLYING
  }

  /** Whether `(cx, cy, cz)` with material `kind` lies inside an active resident-L0 speculative blast opening (#1765). */
  isPredictedOpening(cx: number, cy: number, cz: number, kind = 0): boolean {
    return this.paged?.isPredictedOpening(cx, cy, cz, kind) ?? false
  }

  /** Cancels any active GPU/collision speculative predictions and restores confirmed state (#1765). */
  cancelPredictions(): void {
    this.paged?.cancelPredictions()
  }

  /** Called when paged GPU prediction fails closed and rolls back speculative blasts (`intent === 0` clears all, #1765). */
  onPredictionRollback: ((intent: number) => void) | null = null

  /** Grants a streaming grace window after a deliberate teleport/spawn jump so new L0 boxes aren't counted as late (#1613). */
  noteTeleport(graceMs = 3500): void {
    this.teleportGraceUntil = Math.max(this.teleportGraceUntil, performance.now() + graceMs)
    this.lateSeen.clear()
    this.l0AuditSettled = false
    this.lastAuditEye = null
    this.centerBias.reset()
  }

  /** Resets the near-frustum lateness counter and starts a fresh grace window (used at drive start in checks, #1613). */
  resetLateAudit(graceMs = 1500): void {
    this.stats.lateSectorInFrustum = 0
    this.noteTeleport(graceMs)
  }

  /**
   * Audits near-frustum L0 columns ahead of the eye after `seen.near` and outside teleport grace (#1613).
   * Increments `stats.lateSectorInFrustum` once per newly-entered un-uploaded L0 column within `maxDistCells`
   * (default 20 m = 200 cells, where missing L0 sectors risk driving into invisible road/walls).
   */
  auditFrustumLateness(eye: readonly [number, number, number], maxDistCells = 200): number {
    const level = this.levels[0]
    if (!level || !Number.isFinite(level.origin[0]) || !this.hasFrustum) return 0
    const now = performance.now()
    if (this.lastAuditEye) {
      const jump = Math.hypot(eye[0] - this.lastAuditEye[0], eye[1] - this.lastAuditEye[1], eye[2] - this.lastAuditEye[2])
      if (jump > 100) {
        this.noteTeleport(3500)
        this.lastAuditEye = [eye[0], eye[1], eye[2]]
        return 0
      }
    }
    this.lastAuditEye = [eye[0], eye[1], eye[2]]
    if (now < this.teleportGraceUntil) return 0
    const g = level.grid, o = level.origin, size = SIDE << level.index
    const eyeSy = Math.floor(eye[1] / size)
    const syLo = Math.max(o[1], eyeSy - 1)
    const syHi = Math.min(o[1] + g[1] - 1, eyeSy)
    if (!this.l0AuditSettled) {
      for (let sz = o[2]; sz < o[2] + g[2]; sz++) {
        for (let sx = o[0]; sx < o[0] + g[0]; sx++) {
          const cx = (sx + 0.5) * size, cz = (sz + 0.5) * size
          if (Math.hypot(cx - eye[0], cz - eye[2]) > maxDistCells || !this.columnInViewFrom(level, sx, sz, eye)) continue
          for (let sy = syLo; sy <= syHi; sy++) {
            const st = level.state[level.slot(sx, sy, sz)]
            if (st === MISSING || st === QUEUED || st === FLYING) return 0
          }
        }
      }
      this.l0AuditSettled = true
      return 0
    }
    let newlyLate = 0
    for (let sz = o[2]; sz < o[2] + g[2]; sz++) {
      for (let sx = o[0]; sx < o[0] + g[0]; sx++) {
        const key = columnKey(0, sx, sz)
        const cx = (sx + 0.5) * size, cz = (sz + 0.5) * size
        const dx = cx - eye[0], dz = cz - eye[2]
        const dist = Math.hypot(dx, dz)
        if (dist > maxDistCells || !this.columnInViewFrom(level, sx, sz, eye)) {
          this.lateSeen.delete(key)
          continue
        }
        let missing = false
        for (let sy = syLo; sy <= syHi; sy++) {
          const st = level.state[level.slot(sx, sy, sz)]
          if (st === MISSING || st === QUEUED || st === FLYING) { missing = true; break }
        }
        if (missing) {
          if (!this.lateSeen.has(key)) {
            this.lateSeen.add(key)
            this.stats.lateSectorInFrustum++
            newlyLate++
          }
        } else {
          this.lateSeen.delete(key)
        }
      }
    }
    if (this.lateSeen.size > 128) {
      for (const key of this.lateSeen) {
        const sx = ((Math.floor(key / 65536) & 0xffff) << 16) >> 16
        const sz = ((key & 0xffff) << 16) >> 16
        if (!this.inBoxXZ(level, sx, sz)) this.lateSeen.delete(key)
      }
    }
    return newlyLate
  }

  private stagedLimits(): readonly [number, number] {
    return [
      this.maxStagedBytesOverride ?? (DEVICE === 'phone' ? 8 : 32) * 1024 * 1024,
      this.maxStagedCountOverride ?? (DEVICE === 'phone' ? 96 : 384),
    ]
  }

  /** Drops staged entries left behind the moving boxes before planning new ahead asks (#1659, #1654). */
  private pruneStaleStaged() {
    if (!this.staged.size) return
    for (const [key, msg] of this.staged) {
      const lvl = this.levels[msg.level]
      if (!lvl) continue
      const pad = this.compactL0Enabled
        ? (msg.level === 0 ? 3 : 2)
        : (msg.level === 0 ? 6 : 4)
      const o = lvl.origin, g = lvl.grid
      if (msg.sx < o[0] - pad || msg.sx >= o[0] + g[0] + pad || msg.sz < o[2] - pad || msg.sz >= o[2] + g[2] + pad) {
        const old = this.unstage(key)
        if (old) {
          releaseBuffer(old.words.buffer)
          releaseBuffer(old.sizes.buffer)
        }
      }
    }
  }

  private stageAhead(key: number, msg: Answer) {
    if (this.staged.has(key)) {
      releaseBuffer(msg.words.buffer)
      releaseBuffer(msg.sizes.buffer)
      return
    }
    msg.furniture = undefined
    this.staged.set(key, msg)
    this.stagedBytes += msg.words.buffer.byteLength + msg.sizes.buffer.byteLength
    const [limit, maxCount] = this.stagedLimits()
    while (this.stagedBytes > limit || this.staged.size > maxCount) {
      const first = this.staged.keys().next().value!
      const old = this.unstage(first)!
      this.stagedEvictions++
      releaseBuffer(old.words.buffer)
      releaseBuffer(old.sizes.buffer)
    }
  }

  private unstage(key: number) {
    const msg = this.staged.get(key)
    if (msg) {
      this.staged.delete(key)
      this.stagedBytes -= msg.words.buffer.byteLength + msg.sizes.buffer.byteLength
    }
    return msg
  }

  private hasCachedBreadcrumbColumn(levelIndex: number, sx: number, sz: number, y0: number, y1: number, now: number): boolean {
    if ((!this.breadcrumbCache.size && !this.uniformBreadcrumbCache.size) || levelIndex > 2) return false
    const ck = columnKey(levelIndex, sx, sz)
    const count = this.breadcrumbColCounts.get(ck) ?? 0
    if (count < y1 - y0 + 1) return false
    const cutoff = now - this.breadcrumbTtlMs()
    // Verify exact Y-range coverage so a shifted cached vertical span (e.g. [-5, 2]) never masks missing sectors in [-4, 3].
    for (let sy = y0; sy <= y1; sy++) {
      const key = breadcrumbSectorKey(levelIndex, sx, sy, sz)
      const entry = this.breadcrumbCache.get(key) ?? this.uniformBreadcrumbCache.get(key)
      if (!entry || entry.touchedAt < cutoff) return false
    }
    return true
  }

  private planAhead(level: Level, hint: StreamHint, queuedAhead: Set<number>, maxNewAhead: number) {
    const o = level.origin, g = level.grid, li = level.index
    const width = li === 0 ? (this.compactL0Enabled ? 2 : 3) : li === 1 ? (this.compactL0Enabled ? 1 : 2) : 1
    const size = (SIDE << li) / 10
    const busy = this.jobs.aheadColumns(new Set<number>())
    const now = performance.now()
    const radiusM = li === 0 ? 32 : li === 1 ? 120 : 132
    const eye = this.lastEye
    const lead = Math.hypot(this.leadX, this.leadZ)
    const hx = lead > 0 ? this.leadX / lead : (this.hasFrustum ? this.fFwdX : 0)
    const hz = lead > 0 ? this.leadZ / lead : (this.hasFrustum ? this.fFwdZ : 0)
    const hasHeading = lead > 0 || this.hasFrustum
    for (let sz = o[2] - width; sz < o[2] + g[2] + width; sz++) {
      for (let sx = o[0] - width; sx < o[0] + g[0] + width; sx++) {
        if (queuedAhead.size >= maxNewAhead) return
        if (this.inBoxXZ(level, sx, sz, 0)) continue
        const key = columnKey(li, sx, sz)
        if (busy.has(key) || queuedAhead.has(key) || this.staged.has(key) || this.holdOff.has(key)) continue
        if (this.hasCachedBreadcrumbColumn(li, sx, sz, o[1], o[1] + g[1] - 1, now)) continue
        const mx = (sx + 0.5) * size, mz = (sz + 0.5) * size
        let weight = corridorWeight(hint, mx, mz, radiusM)
        if (!weight && eye && hasHeading) {
          const dx = mx - eye[0] / 10, dz = mz - eye[2] / 10
          const along = dx * hx + dz * hz
          const cross = Math.abs(dx * hz - dz * hx)
          if (li === 0) {
            if (along > 0 && cross <= Math.max(size * 1.4, along * 0.38)) weight = 0.85
          } else {
            const aheadDist = li === 1 ? 95 : 135
            const pdx = mx - (eye[0] / 10 + hx * aheadDist), pdz = mz - (eye[2] / 10 + hz * aheadDist)
            if (pdx * pdx + pdz * pdz <= (114 + size * 0.71) ** 2) weight = 0.85
          }
        }
        if (!weight) continue
        const edge = Math.max(o[0] - sx, sx - o[0] - g[0] + 1, o[2] - sz, sz - o[2] - g[2] + 1)
        queuedAhead.add(key)
        // Pad Y range by ±1 sector (O(1) air/earth skip in worker.ts) so hilly SF slopes do not invalidate staged columns (#1654).
        const yPad = this.isCompactPhoneL0(level) ? 0 : 1
        // Imminent L0 edge 1 (45 ms away) runs immediately after L1/L2 100 m skirt so neither L1 skirt nor L0 edge
        // starves; L0 edge 2 + L1/L2 edge 1 outrank off-cone L0 side fill; deeper rows yield to side fill (#1654).
        const rank = li === 0
          ? (edge === 1 ? 2.55 + (1 - weight) * 0.3 : edge === 2 ? 3.15 + (1 - weight) * 0.3 : 6.2 + (edge - 3) * 0.25 + (1 - weight) * 0.5)
          : li === 1
            ? (edge === 1 ? 3.6 + (1 - weight) * 0.3 : 6.5 + (1 - weight) * 0.5)
            : 4.0 + (1 - weight) * 0.3
        this.asks.push({ level: li, sx, sz, y0: o[1] - yPad, y1: o[1] + g[1] - 1 + yPad, rank, ahead: true })
      }
    }
  }

  /** Pre-bakes the 1-sector outer perimeter around a compact 8×8 L0 box into `staged` so box shifts hit 0 ms cache (#1659). */
  private planCompactL0Halo(level: Level, eye: readonly [number, number, number], lx: number, lz: number, queuedAhead: Set<number>, maxNewAhead: number) {
    const o = level.origin, g = level.grid, size = SIDE
    const busy = this.jobs.aheadColumns(new Set<number>())
    const now = performance.now()
    for (let sz = o[2] - 1; sz <= o[2] + g[2]; sz++) {
      for (let sx = o[0] - 1; sx <= o[0] + g[0]; sx++) {
        if (queuedAhead.size >= maxNewAhead) return
        if (sx >= o[0] && sx < o[0] + g[0] && sz >= o[2] && sz < o[2] + g[2]) continue
        const key = columnKey(0, sx, sz)
        if (busy.has(key) || queuedAhead.has(key) || this.staged.has(key) || this.holdOff.has(key)) continue
        if (this.hasCachedBreadcrumbColumn(0, sx, sz, o[1], o[1] + g[1] - 1, now)) continue
        const cx = (sx + 0.5) * size, cz = (sz + 0.5) * size
        const dist = Math.hypot(cx - eye[0], cz - eye[2])
        if (dist > 360) continue
        const inF = !this.hasFrustum || this.columnInFrustum(level, sx, sz)
        if (!inF && dist > 300) continue
        const far = askAway(cx, cz, eye[0], eye[2], lx, lz, size)
        queuedAhead.add(key)
        this.asks.push({ level: 0, sx, sz, y0: o[1], y1: o[1] + g[1] - 1, rank: 5.5 + far + (inF ? 0 : 2), ahead: true })
      }
    }
  }

  /** Lists what to ask for, nearest first within each box, the changed before the new. */
  private replan(eye: readonly [number, number, number]) {
    this.plan = false
    this.asks.length = 0
    this.pruneStaleStaged()
    const [stagedLimit, stagedMaxCount] = this.stagedLimits()
    const queuedAhead = new Set<number>()
    const maxNewAhead = this.compactL0Enabled
      ? (this.stagedBytes >= stagedLimit * 0.9 ? 0 : Math.max(0, stagedMaxCount - this.staged.size - this.jobs.aheadCount))
      : Infinity
    const now = performance.now()
    for (const level of this.levels) {
      const g = level.grid, o = level.origin, size = SIDE << level.index
      let changed = level.unqueueAll()
      if (this.frustumOnly && level.index >= this.farFrom) {
        if (changed) level.statsDirty = true
        continue
      }
      // Where the eye is heading, held inside this box: no further than half a sector short of its leading face.
      const reach = (Math.min(g[0], g[2]) / 2 - 0.5) * size, lead = Math.hypot(this.leadX, this.leadZ), held = lead > reach ? reach / lead : 1
      const lx = eye[0] + this.leadX * held, lz = eye[2] + this.leadZ * held
      const movingFast = lead > 0
      const hx = movingFast ? this.leadX / lead : 0, hz = movingFast ? this.leadZ / lead : 0
      // While `frustumOnly` is active before `seen.near`, scope strictly to the forward in-frustum half-box AABB
      // so workers never spend boot time or tile fetches on back-hemisphere or outer-rim sectors before `seen.near`.
      const [sx0, sx1, sz0, sz1] = this.frustumOnly ? this.frustumHalfBox(level) : [o[0], o[0] + g[0], o[2], o[2] + g[2]]
      for (let sz = sz0; sz < sz1; sz++) for (let sx = sx0; sx < sx1; sx++) {
        // L0 asks whether a column is in view from this eye (#1737): the kept frustum's eye lags by up to 32 cells an axis,
        // a third of the 20 m the late audit looks at.
        const inF = !this.hasFrustum || (level.index === 0 ? this.columnInViewFrom(level, sx, sz, eye) : this.columnInFrustum(level, sx, sz))
        const nearL0Ring = level.index === 0 && this.isNearL0Ring(0, sx, sz)
        // Turn-burst bandwidth reallocation (#1617): pause rear-hemisphere baking while |yawRate| spikes,
        // while always keeping the 28 m immediate L0 safety ring active so turns never expose un-uploaded L0 sectors (#1659).
        if (this.turnBurstActive && this.hasFrustum && !inF && !nearL0Ring && !this.protectedColumn(level.index, sx, sz)) continue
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
        if (!stale && this.staged.size) {
          const msg = this.unstage(columnKey(level.index, sx, sz))
          // Only unedited columns are staged. An intervening edit, a climb out of
          // the staged Y range or a change of core always goes through the normal maker.
          if (msg && !this.jobs.ofOldBuild(msg.id) && msg.sx === sx && msg.sz === sz &&
              msg.y0 <= y0 && msg.y0 + msg.sizes.length > y1 && !this.getReach(level.index, sx, sz).length) {
            for (let sy = y0; sy <= y1; sy++) level.claim(level.slot(sx, sy, sz), msg.id)
            this.stagedHits++
            this.stagedClaimedThisPlan++
            // Apply pre-baked staged columns immediately on the shift frame (~0.08 ms memcpy) so newly shifted
            // cone and skirt columns transition straight to READY without a 1-2 frame FLYING hole (#1654).
            this.applyAnswer(msg, 0)
            changed = true
            continue
          }
        }
        // How far the column is from the eye, in this level's sectors: in-frustum/forward-cone columns first (finer levels first when moving fast), then every box fills from its middle outwards.
        const cx = (sx + 0.5) * size, cz = (sz + 0.5) * size
        const far = askAway(cx, cz, eye[0], eye[2], lx, lz, size)
        const dx = cx - eye[0], dz = cz - eye[2], dist = Math.hypot(dx, dz)
        const inDriveCone = movingFast && (dist <= size * 1.5 || dx * hx + dz * hz >= dist * 0.5)
        const forwardNear200m = level.index <= 2 && inF && dist <= 2000 && (!movingFast || inDriveCone)
        const hint = this.streamHint
        const alongMove = movingFast ? dx * hx + dz * hz : (this.hasFrustum ? dx * this.fFwdX + dz * this.fFwdZ : 0)
        const crossMove = movingFast ? Math.abs(dx * hz - dz * hx) : (this.hasFrustum ? Math.abs(dx * this.fFwdZ - dz * this.fFwdX) : 0)
        const inCone30 = !!hint && level.index === 0 && (movingFast || this.hasFrustum) && alongMove >= -size * 0.5 && crossMove <= Math.max(size * 1.15, alongMove * 0.36)
        const corridor = hint && !level.index ? corridorWeight(hint, cx / 10, cz / 10, 14) : 0
        const skirt = !!hint && level.index >= 1 && level.index <= 2 && dist <= 1120 + size * 0.71
        // While driving the ring is 14 m (#1654); the L0 band from there to 28 m that is in view from the eye now is what
        // the late audit counts (20 m) and what a corner or a wide landscape view brings in. It ranks after the nearer
        // 100 m skirts and ahead of side fill and the deeper pre-bakes (#1737): as side fill it came late, and ahead of every
        // skirt it starved them (stream-late-phone.mjs).
        const viewBand = !!hint && level.index === 0 && !nearL0Ring && !inCone30 && !corridor && dist <= 280 && this.hasFrustum && inF
        const l0SideFill = !!hint && level.index === 0 && !corridor && !inCone30 && !nearL0Ring && !viewBand
        const interior = !!hint && level.index >= 1 && level.index <= 2 && !skirt
        // A stale column keeps the stale override (columnAskRank: -1) in the band too. The band's farther columns
        // (2.55+) interleave with the imminent L0 pre-bake (planAhead); holding all of them ahead of it took time from
        // the skirts again at 35 ms a column (stream-late-phone.mjs).
        const rank = viewBand
          ? (stale ? -1 : 2.2 + 0.1 * Math.max(0, far))
          : l0SideFill
          ? (this.compactL0Enabled ? 5.5 : 4.4) + Math.max(0, far) * 0.15 + (inF ? 0 : 0.6)
          : columnAskRank({ corridor, skirt, interior, inCone30, far, levelIndex: level.index, inFrustum: inF, inDriveCone, movingFast, farFrom: this.farFrom, stale, forwardNear200m, nearL0Ring })
        this.asks.push({ level: level.index, sx, sz, y0, y1, rank })
        for (let sy = y0; sy <= y1; sy++) if (level.queue(level.slot(sx, sy, sz))) changed = true
      }
      if (changed) level.statsDirty = true
      if (!this.paged && !this.podium && !this.frustumOnly && !this.restsWhenWhole && !this.unseen && this.isCompactPhoneL0(level)) this.planCompactL0Halo(level, eye, lx, lz, queuedAhead, maxNewAhead)
      if (!this.paged && this.streamHint && level.index <= 2 && !this.frustumOnly) this.planAhead(level, this.streamHint, queuedAhead, maxNewAhead)
    }
    this.asks.sort((a, b) => b.rank - a.rank)
  }

  private send(fromAnswer = false) {
    for (const w of this.workers) this.sendTo(w, 2, fromAnswer)
  }

  private sendTo(w: Maker, maxPerCall: number, fromAnswer = false): number {
    if (w.retiring) return 0
    if (this.takeBudgetMs > 0 && this.pendingTakeCount >= this.maxPendingTakes) return 0
    let dispatched = 0
    while (w.busy < 2 && dispatched < maxPerCall && this.asks.length) {
        let pickIdx = this.asks.length - 1
        const topAsk = this.asks[pickIdx]
        // Tile-affinity routing for non-urgent asks (#1659): under phone's lean `keep = [2, 1, 1]` tile cap,
        // picking a near-equal-priority column on the tile `w` already holds avoids `bay_drop`/`bay_load`
        // and multi-MB `MessagePort` structured-clone thrashing across makers.
        const affinityMinRank = this.compactL0Enabled ? 1.5 : 2.0
        if (BAY_ON && topAsk.rank >= affinityMinRank && pickIdx > 0) {
          const [topBayLvl, topTile] = this.askBayTile(topAsk.level, topAsk.sx, topAsk.sz)
          const heldTile = w.lastTiles[topBayLvl]
          if (heldTile && heldTile !== topTile) {
            const minScan = Math.max(0, pickIdx - 16)
            const maxRank = topAsk.rank + 2.5
            for (let j = pickIdx - 1; j >= minScan; j--) {
              const cand = this.asks[j]
              if (cand.rank > maxRank) break
              if (cand.level !== topAsk.level) continue
              const [, candTile] = this.askBayTile(cand.level, cand.sx, cand.sz)
              if (candTile === heldTile) { pickIdx = j; break }
            }
          }
        }
        const ask = pickIdx === this.asks.length - 1 ? this.asks.pop()! : this.asks.splice(pickIdx, 1)[0]
        if (BAY_ON) {
          const [bLvl, bTile] = this.askBayTile(ask.level, ask.sx, ask.sz)
          w.lastTiles[bLvl] = bTile
        }
        const level = this.levels[ask.level]
        // Slots are marked with the id the ask will take (world-slots.ts `dispatch`); it is issued only as the ask leaves.
        const id = this.jobs.nextId
        let any = !!ask.ahead
        if (!ask.ahead) for (let sy = ask.y0; sy <= ask.y1; sy++) if (level.dispatch(level.slot(ask.sx, sy, ask.sz), id)) any = true
        if (!any) continue
        level.statsDirty = true
        try {
          if (this.postColumn(w, ask, level, id, fromAnswer)) dispatched++
        } catch (err) {
          // Nothing this dispatch did may stay half done (#1685): its slots and its job are rolled back, the column is
          // held off as a failed one is, and this maker is asked nothing more this call.
          this.failDispatch(w, ask, level, id, err)
          return dispatched
        }
    }
    return dispatched
  }

  /**
   * Builds and posts ask `id` for `ask`'s column to maker `w`, its slots already marked. False when nothing was posted:
   * a look-ahead column no longer worth making, or one the far model or `unseen` already answers (published here).
   */
  private postColumn(w: Maker, ask: ColumnAsk, level: Level, id: number, fromAnswer: boolean): boolean {
    const timed = streamOn(), r0 = timed ? performance.now() : 0
    const reach = this.getReach(ask.level, ask.sx, ask.sz)
    const allowHalo = this.isCompactPhoneL0(level)
    const insideBox = this.inBoxXZ(level, ask.sx, ask.sz, 0)
    if (ask.ahead && (reach.length || (!this.streamHint && !allowHalo) || insideBox)) return false
    if (timed) this.sentReachMs += performance.now() - r0
    const size = SIDE << ask.level, f = this.fineScale
    // (the far model knows the world's cells; the sector's are the finest, #397)
    const colX0 = Math.floor((ask.sx * size) / f), colX1 = Math.ceil(((ask.sx + 1) * size) / f)
    const colY0 = Math.floor((ask.y0 * size) / f), colY1 = Math.ceil(((ask.y1 + 1) * size) / f)
    const colZ0 = Math.floor((ask.sz * size) / f), colZ1 = Math.ceil(((ask.sz + 1) * size) / f)
    const lod = Math.max(0, ask.level - (this.options.fine ?? 0))
    const protectedColumn = this.paged && this.reach[ask.level]?.has(column(ask.sx, ask.sz))
    if (!ask.ahead && !protectedColumn && reach.length === 0 && ((ask.level >= this.farFrom && this.farCovered?.(colX0, colZ0, colX1, colZ1)) || this.unseen?.(colX0, colZ0, colX1, colZ1))) {
      // Past the far model's handover where verified far-model ground is already resident: skip fetching redundant coarse tiles.
      // Gate on `reach.length === 0` (not filtered `edits.length === 0`) because `farModel.edited(edit.box)` discards the
      // entire padded union box in the far shader, so intervening or vertically adjacent columns in `reach` must still draw.
      for (let sy = ask.y0; sy <= ask.y1; sy++) {
        const slot = level.slot(ask.sx, sy, ask.sz)
        if (!level.awaits(slot, id)) continue
        this.dropTree(level, slot)
        level.publish(slot, 0, 0, 1)
        this.stats.made++
        this.stats.boxes[ask.level].made++
      }
      level.dirty = true
      return false
    }
    if (reach.length > 0 && this.shouldTidy(reach)) {
      const m0 = timed ? performance.now() : 0
      if (this.tidyOnMakers) this.tidyAway(reach, ask.level, ask.sx, ask.sz, w)
      else if (!fromAnswer) this.tidy(reach, ask.level, ask.sx, ask.sz)
      if (timed) this.sentTidyMs += performance.now() - m0
    }
    // Filter edits and individual runs/boxes to this column box before transferring to workers (#544).
    const c0 = timed ? performance.now() : 0
    const pad = this.surfaceReach(ask.level)
    const { words: edits, heights } = this.columnEdits(reach, colX0, colX1, colY0, colY1, colZ0, colZ1, lod, pad)
    if (timed) this.sentReachMs += performance.now() - c0
    const padYDown = !this.paged && this.streamHint && ask.level === 0 && !ask.ahead && reach.length === 0 && ask.y0 === level.origin[1] ? 1 : 0
    const sendY0 = ask.y0 - padYDown
    const askId = this.jobs.issue()
    if (ask.ahead) this.jobs.addAhead(askId, columnKey(ask.level, ask.sx, ask.sz))
    beginJob(w, askId, { level: ask.level, sx: ask.sx, sz: ask.sz }, performance.now())
    streamAsk()
    w.worker.postMessage({ id: askId, level: ask.level, sx: ask.sx, sz: ask.sz, y0: sendY0, y1: ask.y1, edits, heights, fine: this.options.fine, bricks: this.options.bricks, brickmap: this.options.brickmap, paged: !!this.paged } satisfies Ask, [edits.buffer, heights.buffer])
    return true
  }

  /** Rolls back dispatch `id` of `ask` to maker `w` after it threw (a merge that trapped, a message that cannot be posted). */
  private failDispatch(w: Maker, ask: ColumnAsk, level: Level, id: number, err: unknown) {
    for (let sy = ask.y0; sy <= ask.y1; sy++) level.undispatch(level.slot(ask.sx, sy, ask.sz), id)
    level.statsDirty = true
    // Recorded before `postMessage` threw: the maker never got it, so it owes nothing.
    if (settleJob(w, id)) this.jobs.forgetAhead(id)
    if (!ask.ahead) this.holdColumn(ask)
    const message = err instanceof Error ? err.message : String(err)
    this.stats.lastFailure = { cause: 'failed', message: `dispatch: ${message.slice(0, 380)}`, level: ask.level, sx: ask.sx, sz: ask.sz }
    this.plan = true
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

  /** The column `sx, sz` of box `level` in the world's cells, and the coarseness `merge` takes it at (#397). */
  private tidyColumn(level: number, sx: number, sz: number) {
    const size = SIDE << level, f = this.fineScale
    return { lod: Math.max(0, level - (this.options.fine ?? 0)), x0: Math.floor((sx * size) / f), x1: Math.ceil(((sx + 1) * size) / f), z0: Math.floor((sz * size) / f), z1: Math.ceil(((sz + 1) * size) / f) }
  }

  /** A column's edits made fewer on this thread (tidy.ts `planTidy`, the page's own core's `merge`): tests, and with `tidyOnMakers` off. */
  private tidy(reach: Edit[], level: number, sx: number, sz: number) {
    const { lod, x0, x1, z0, z1 } = this.tidyColumn(level, sx, sz)
    const plan = planTidy(reach, (edits) => this.options.merge(edits, lod, x0, x1, z0, z1), maxMergeWordsOf(DEVICE))
    if (plan) this.adoptTidy(reach, level, column(sx, sz), plan.out, plan.created)
  }

  /**
   * A column's edits made fewer by a maker (#704), off the page's thread: the column is asked for unmerged meanwhile
   * (merging changes no cell), and the merged list replaces `reach`'s when it comes back (`tidied`), if the edits it
   * was made from are still the list's first. One column is merged at a time. The maker least busy, other than `not`
   * (the one the column itself is about to be asked of) where there is another, takes it.
   */
  private tidyAway(reach: Edit[], level: number, sx: number, sz: number, not: Maker) {
    const key = column(sx, sz), going = (this.tidying[level] ??= new Set())
    if (going.has(key) || this.reach[level]?.get(key) !== reach) return
    let target: Maker | null = null
    for (const w of this.workers) {
      if (w.retiring) continue
      const load = w.busy + w.pillarIds.size + (w === not ? 0.5 : 0)
      if (!target || load < target.busy + target.pillarIds.size + (target === not ? 0.5 : 0)) target = w
    }
    if (!target) return
    const { lod, x0, x1, z0, z1 } = this.tidyColumn(level, sx, sz)
    const words = stream(reach) as Int32Array<ArrayBuffer>, ends = new Int32Array(reach.length), boxes = new Int32Array(reach.length * 6)
    let at = 0
    for (let i = 0; i < reach.length; i++) { at += reach[i].words.length; ends[i] = at; boxes.set(reach[i].box, i * 6) }
    const id = this.nextPillarId++
    going.add(key)
    target.pillarIds.add(id)
    this.tidyPending.set(id, { level, key, list: reach, snap: reach.slice(), maker: target })
    this.stats.tidiesAway++
    target.worker.postMessage({ kind: 'tidy', id, lod, x0, x1, z0, z1, maxWords: maxMergeWordsOf(DEVICE), words, ends, boxes } satisfies TidyAsk, [words.buffer, ends.buffer, boxes.buffer])
  }

  /** A maker's merged column (`tidyAway`): kept where the column's list still starts with the edits it was made from. */
  private tidied(answer: TidyAnswer) {
    const p = this.tidyPending.get(answer.id)
    if (!p) return
    this.tidyPending.delete(answer.id)
    this.tidying[p.level]?.delete(p.key)
    const merged = answer.merged ?? []
    const list = this.reach[p.level]?.get(p.key)
    let same = !answer.failed && !!answer.order && list === p.list && list.length >= p.snap.length
    for (let i = 0; same && i < p.snap.length; i++) if (list![i] !== p.snap[i]) same = false
    if (!same || !answer.order || !list) { for (const m of merged) releaseBuffer(m.buffer); this.stats.tidiesDropped++; return }
    const created: Edit[] = merged.map((m, k) => ({ words: m, box: [answer.boxes![k * 6], answer.boxes![k * 6 + 1], answer.boxes![k * 6 + 2], answer.boxes![k * 6 + 3], answer.boxes![k * 6 + 4], answer.boxes![k * 6 + 5]] }))
    const out = Array.from(answer.order, (o) => (o >= 0 ? p.snap[o] : created[-1 - o]))
    for (let i = p.snap.length; i < list.length; i++) out.push(list[i])
    this.adoptTidy(list, p.level, p.key, out, created)
    this.stats.tidiesKept++
  }

  /** A column's list `reach` becomes `out` (in place: it is the one `reach` holds), `created` being every edit the merge made. */
  private adoptTidy(reach: Edit[], level: number, key: number, out: Edit[], created: Edit[]) {
    for (const m of created) mergedEdits.add(m)
    const keepOut = new Set(out)
    releaseMerged(reach, keepOut)
    releaseMerged(created, keepOut)
    reach.length = 0
    reach.push(...out)
    // Sync tracked owned-merged byte size for this cached reach column and enforce `maxReachBytes` (#544).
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

  // A rejected transaction has retained its old root. Only a cold rim
  // slot may yield to a closer sector or a pending edit. A slot can share
  // all its data, so bound retries even when eviction frees very little.
  private reclaimPaged(incoming?: Level, slot = 0): boolean | 'defer' {
    if (this.pagedReclaims >= 4) return 'defer'
    this.pagedReclaims++
    const last = this.levels.length - 1
    const k = slot * 3, x = incoming?.key[k] ?? 0, z = incoming?.key[k + 2] ?? 0
    const urgent = !incoming || incoming.state[slot] === STALE_FLYING || (last > 0 && incoming.index === last)
    const first = urgent ? 0 : incoming.index
    for (let i = Math.max(0, last - 1); i >= first; i--) {
      const l = this.levels[i]
      if (!urgent && l === incoming && isRim(l, x, l.key[k + 1], z)) break
      for (let s = 0; s < l.state.length; s++) {
        if (l.state[s] !== READY || l.at[s] < 0 || l.previousCore?.[s]) continue
        const j = s * 3, sx = l.key[j], sz = l.key[j + 2]
        if (!isRim(l, sx, l.key[j + 1], sz) || this.protectedColumn(i, sx, sz)) continue
        if (this.paged?.isPinned(i, sx, l.key[j + 1], sz)) continue
        if (l === incoming && sx === x && sz === z) continue
        if (this.reach[i]?.has(column(sx, sz))) continue
        this.release(l, s)
        const key = columnKey(i, sx, sz)
        this.poolFullKeys.delete(key)
        this.evictedKeys.add(key)
        this.holdOff.set(key, performance.now() + 2000)
        this.tookEvicts++
        mark(POOL_EVICT)
        return true
      }
    }
    return false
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
    const now = performance.now()
    const incomingDist = distOf(incomingLevel, sx, sy, sz)
    const incomingRim = isRim(incomingLevel, sx, sy, sz)
    interface Cand { level: Level; slot: number; sx: number; sz: number; at: number; size: number; dist: number; rim: boolean; stale: boolean; own: boolean; breadcrumb: boolean }
    const cands: Cand[] = []
    if (incomingLevel.at[incomingSlot] >= 0) {
      cands.push({
        level: incomingLevel, slot: incomingSlot, sx, sz,
        at: incomingLevel.at[incomingSlot], size: this.pool.allocatedWords(incomingLevel.at[incomingSlot], incomingLevel.size[incomingSlot]),
        dist: Infinity, rim: true, stale: false, own: true, breadcrumb: false,
      })
    }
    const targetSlabClass = this.pool.slabEnabled && need <= MAX_SLAB_WORDS ? this.pool.classOf(need) : -1
    let bestSlabVictim: Cand | null = null
    let bestSlabScore = Infinity
    const maxLevelForSlab = Math.max(0, this.levels.length - 1)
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
        if (this.protectedColumn(lvl.index, vx, vz)) {
          // In a nearly exhausted pool only speculative, unboosted side
          // streets may yield to the current route. Preserve the entire skirt.
          if (lvl.index || this.pool.used < 0.9 * this.pool.capacity || incomingLevel.index ||
              !this.protectedColumn(0, sx, sz) ||
              corridorWeight(this.streamHint!, (vx + 0.5) * SIDE / 10, (vz + 0.5) * SIDE / 10, 16) >= 0.75) continue
        }
        const vDist = distOf(lvl, vx, vy, vz), vRim = isRim(lvl, vx, vy, vz)
        const coarser = lvl.index > incomingLevel.index
        const eligible =
          (coarser && vRim) ||
          vDist > incomingDist + 0.01 ||
          (vRim && !incomingRim) ||
          (incomingStale && vRim && st === READY)
        if (!eligible) continue
        const isCrumb = this.isBreadcrumbColumn(lvl.index, vx, vz, now)
        const allocWords = this.pool.allocatedWords(atArr[s], sizeArr[s])
        const cand: Cand = { level: lvl, slot: s, sx: vx, sz: vz, at: atArr[s], size: allocWords, dist: vDist, rim: vRim, stale: st === STALE, own: false, breadcrumb: isCrumb }
        if (targetSlabClass >= 0 && this.pool.slabClassAt(atArr[s]) === targetSlabClass) {
          const score = (isCrumb ? 5000 : 0) + (vRim ? 0 : 1000) + (st === STALE ? 500 : 0) + (maxLevelForSlab - lvl.index) * 200 - vDist * 100
          if (score < bestSlabScore) { bestSlabScore = score; bestSlabVictim = cand }
        }
        cands.push(cand)
      }
    }
    // O(1) single-slot slab eviction fast path: evict 1 lowest-priority same-class victim instead of searching contiguous chains (#1617).
    if (bestSlabVictim) {
      const c = bestSlabVictim
      this.dropTree(c.level, c.slot)
      c.level.show(c.slot, 0, 0)
      c.level.vacate(c.slot)
      this.flushInternal(false)
      const room = this.pool.take(n)
      if (room >= 0) {
        const key = columnKey(c.level.index, c.sx, c.sz)
        this.poolFullKeys.delete(key)
        this.evictedKeys.add(key)
        this.holdOff.set(key, now + 2000)
        return room
      }
    }
    if (!cands.length || (cands.length === 1 && cands[0].own)) return -1
    interface Span { at: number; size: number; cand: Cand | null }
    const free = this.pool.freeRuns()
    // Chain eviction only includes direct allocations (`slabClassAt < 0`) alongside `freeRuns()`:
    // freeing individual slots inside a multi-slot slab page returns them to that page's `freeStack`,
    // never to `pool.free`, so chaining partial slab slots would evict sectors without freeing contiguous room (#1617).
    const spans: Span[] = []
    for (let i = 0; i < free.length; i++) spans.push({ at: free[i].at, size: free[i].size, cand: null })
    for (let i = 0; i < cands.length; i++) {
      const c = cands[i]
      if (this.pool.slabClassAt(c.at) < 0) spans.push({ at: c.at, size: c.size, cand: c })
    }
    if (spans.length === free.length) return -1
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
        let l = start, sum = 0, victims = 0, nonRim = 0, stale = 0, crumbs = 0
        for (let r = start; r < end; r++) {
          sum += spans[r].size
          const rc = spans[r].cand
          if (rc && !rc.own) { victims++; if (!rc.rim) nonRim++; if (rc.stale) stale++; if (rc.breadcrumb) crumbs++ }
          while (l <= r && sum - spans[l].size >= need) {
            sum -= spans[l].size
            const lc = spans[l].cand
            if (lc && !lc.own) { victims--; if (!lc.rim) nonRim--; if (lc.stale) stale--; if (lc.breadcrumb) crumbs-- }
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
            const score = crumbs * 5000 + nonRim * 1000 + stale * 500 + (maxLevel - minLevel) * 200 + victims * 10 - (Number.isFinite(minDist) ? minDist * 100 : 0)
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
      if (c.level.at[c.slot] < 0) continue
      this.dropTree(c.level, c.slot)
      c.level.show(c.slot, 0, 0)
      // The incoming slot's own old tree makes room for its new one; it stays waiting on its answer.
      if (!c.own) {
        c.level.vacate(c.slot)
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
  /** Applies one worker column answer, releasing its transferred ArrayBuffers and logging stream timing. */
  private applyAnswer(msg: Answer, began: number) {
    try {
      this.take(msg)
    } finally {
      releaseBuffer(msg.words?.buffer)
      releaseBuffer(msg.sizes?.buffer)
    }
    if (began) streamTake(performance.now() - began, this.tookWords, this.tookEvicts, this.tookFlushes, msg.ms)
  }

  /** Number of worker column answers queued awaiting budgeted `take()` drain. */
  get pendingTakeCount(): number { return this.pendingTakes.length - this.pendingTakeHead }

  /** Drops any queued worker column answers and returns their backing buffers immediately. */
  dropPendingTakes() {
    for (let i = this.pendingTakeHead; i < this.pendingTakes.length; i++) {
      const msg = this.pendingTakes[i]
      releaseBuffer(msg.words?.buffer)
      releaseBuffer(msg.sizes?.buffer)
    }
    this.pendingTakes.length = 0
    this.pendingTakeHead = 0
  }

  /**
   * Drains queued worker column answers up to `takeBudgetMs` (always at least one per call so streaming never stalls,
   * and capping queue backlog at `MAX_PENDING_TAKES` so transferred ArrayBuffers cannot accumulate).
   */
  drainPendingTakes(budgetMs = this.takeBudgetMs): number {
    const len = this.pendingTakes.length
    if (this.pendingTakeHead >= len) return 0
    const unlimited = budgetMs <= 0 || !Number.isFinite(budgetMs)
    const byteCap = unlimited || !(this.uploadBudgetBytes > 0) ? Infinity : this.uploadBudgetBytes
    // Always partition urgent near-eye / in-frustum L0 answers to the front of `pendingTakes` so finished
    // visible near sectors never wait behind coarse L1..L7 replies in FIFO (#1659). During turn-burst (#1617),
    // also partition all remaining in-frustum answers ahead of rear-hemisphere answers.
    let urgentEnd = this.pendingTakeHead
    if (len > this.pendingTakeHead) {
      let write = this.pendingTakeHead
      for (let i = this.pendingTakeHead; i < len; i++) {
        const msg = this.pendingTakes[i]
        const lvl = this.levels[msg.level]
        const urgentL0 = lvl && (
          (msg.level === 0 && (this.isNearL0Ring(0, msg.sx, msg.sz) || this.columnInFrustum(lvl, msg.sx, msg.sz) || this.protectedColumn(0, msg.sx, msg.sz)))
          || (msg.level >= 1 && msg.level <= 2 && this.protectedColumn(msg.level, msg.sx, msg.sz))
        )
        if (urgentL0) {
          if (i !== write) {
            const tmp = this.pendingTakes[write]
            this.pendingTakes[write] = msg
            this.pendingTakes[i] = tmp
          }
          write++
        }
      }
      urgentEnd = write
      if (this.turnBurstActive && this.hasFrustum && write < len - 1) {
        for (let i = write; i < len; i++) {
          const msg = this.pendingTakes[i]
          const lvl = this.levels[msg.level]
          if (lvl && this.columnInFrustum(lvl, msg.sx, msg.sz)) {
            if (i !== write) {
              const tmp = this.pendingTakes[write]
              this.pendingTakes[write] = msg
              this.pendingTakes[i] = tmp
            }
            write++
          }
        }
      }
    }
    const start = performance.now()
    const timed = streamOn()
    const urgentByteCap = unlimited ? Infinity : (this.streamHint ? byteCap * 4 : byteCap)
    let drained = 0
    while (this.pendingTakeHead < len) {
      const nextMsg = this.pendingTakes[this.pendingTakeHead]
      const nextBytes = nextMsg.words?.byteLength ?? 0
      const isUrgent = Boolean(this.streamHint) && this.pendingTakeHead < urgentEnd
      if (!unlimited && drained > 0) {
        const msCap = isUrgent ? Math.max(budgetMs, this.urgentTakeBudgetMs) : budgetMs
        const bytesLimit = isUrgent ? urgentByteCap : byteCap
        if (performance.now() - start >= msCap) break
        if (this.frameUploadBytes >= bytesLimit) break
        // The worker enforces the actual staged-word limit. Bound the
        // transfer backlog separately when producers outrun the uploader.
        if (this.paged ? this.paged.waitingBytes >= bytesLimit :
          this.frameUploadBytes > 0 && this.frameUploadBytes + nextBytes > bytesLimit) break
      }
      const t0 = timed ? performance.now() : 0
      this.applyAnswer(nextMsg, t0)
      this.pendingTakeHead++
      drained++
    }
    if (this.pendingTakeHead >= len) {
      this.pendingTakes.length = 0
      this.pendingTakeHead = 0
    } else if (this.pendingTakeHead >= 16) {
      this.pendingTakes.copyWithin(0, this.pendingTakeHead, len)
      this.pendingTakes.length = len - this.pendingTakeHead
      this.pendingTakeHead = 0
    }
    return drained
  }

  /**
   * Finds `n` words in the pool for the tree of `slot` (sector `sx, sy, sz` of `level`), freeing what it must in order:
   * parked breadcrumbs, frees waiting on a flush, the slot's own old tree, then outer-rim sectors (`evictFor`). The
   * offset, or -1 when the pool cannot hold it. Publishes nothing: the caller attaches the tree and publishes.
   */
  private allocate(n: number, level: Level, slot: number, sx: number, sy: number, sz: number, incomingStale: boolean): number {
    let room = this.pool.take(n)
    if (room < 0 && this.breadcrumbCache.size > 0) {
      room = this.evictBreadcrumbCacheFor(n)
    }
    if (room < 0 && this.freed.length > 0) {
      level.dirty = true
      this.flush()
      this.tookFlushes++
      room = this.pool.take(n)
    }
    if (room < 0 && level.at[slot] >= 0 && this.pool.canTakeAfterGiving(n, level.at[slot], level.size[slot])) {
      // Safely detach this slot's own old tree from `topBuffer` before returning its pool range (#543).
      this.dropTree(level, slot)
      level.show(slot, 0, 0)
      this.flushInternal(false)
      this.tookFlushes++
      room = this.pool.take(n)
    }
    if (room < 0) {
      mark(POOL_EVICT)
      this.tookEvicts++
      room = this.evictFor(n, level, slot, sx, sy, sz, incomingStale)
    }
    return room
  }

  /** Tells the brick surface a finest-box sector was made, with the box of edits it was remade for, if any. */
  private sectorMade(level: Level, slot: number, sx: number, sy: number, sz: number, always: boolean) {
    if (level.index > 0) {
      if (level.index <= 2 && always) this.onCoarseSectorReady?.(level.index, sx, sy, sz)
      return
    }
    if (!this.onSectorReady && !this.paged) return
    const eb = this.pendingL0EditBoxes.get(slot) ?? null
    if (eb) this.pendingL0EditBoxes.delete(slot)
    if (eb || always) this.onSectorReady?.(sx, sy, sz, eb)
  }

  private take(answer: Answer) {
    mark(TILE_SWAP)
    this.tookWords = 0; this.tookEvicts = 0; this.tookFlushes = 0
    const level = this.levels[answer.level]
    const colKey = columnKey(answer.level, answer.sx, answer.sz)
    this.coreFails = 0
    this.errorLosses = 0
    if (!this.paged && this.failTries.size) this.failTries.delete(colKey)
    if (this.holdOff.size) { this.holdOff.delete(colKey); this.lackingCols.delete(colKey); this.poolFullKeys.delete(colKey); this.evictedKeys.delete(colKey) }
    let at = 0, hadFull = false
    this.stats.makeMs += answer.ms
    this.stats.refused += answer.refused
    this.stats.boxes[answer.level].ms += answer.ms
    this.stats.boxes[answer.level].made += answer.sizes.length
    if (answer.pillarEvents && this.onPillarEvents) this.onPillarEvents(answer.pillarEvents)
    // On finer boxes, a `lacking` answer means a listed Bay tile timed out or failed: leave the column MISSING/STALE
    // under backoff (woken immediately when the tile arrives via `wakeLacking`) so `level.whole` never hides valid
    // coarser buildings behind an empty-water hole.
    if (answer.lacking && answer.level < this.levels.length - 1) {
      this.stats.lacking++
      const n = (this.tries.get(colKey) ?? 0) + 1
      this.tries.set(colKey, n)
      const due = performance.now() + Math.min(30_000, 400 * 2 ** Math.min(n - 1, 6))
      for (let i = 0; i < answer.sizes.length; i++) {
        const sy = answer.y0 + i
        if (!level.holds(answer.sx, sy, answer.sz)) continue
        const slot = level.slot(answer.sx, sy, answer.sz)
        if (level.awaits(slot, answer.id)) level.abandon(slot)
      }
      level.statsDirty = true
      this.lackingCols.set(colKey, { level: answer.level, sx: answer.sx, sz: answer.sz })
      this.holdOff.set(colKey, due)
      return
    }
    // Only allow vertical-halo parking when this reply is still valid and actively awaited by at least one
    // in-box slot (prevents stale/post-swap replies from leaking back into breadcrumb caches, #1654).
    let allowVerticalHalo = false
    if (
      this.streamHint
      && answer.level === 0
      && !answer.lacking
      && this.maxBreadcrumbCache > 0
      && !this.jobs.ofOldBuild(answer.id)
      && this.inBoxXZ(level, answer.sx, answer.sz, 0)
      && !this.getReach(0, answer.sx, answer.sz).length
    ) {
      for (let i = 0; i < answer.sizes.length; i++) {
        const sy = answer.y0 + i
        if (!level.holds(answer.sx, sy, answer.sz)) continue
        if (level.awaits(level.slot(answer.sx, sy, answer.sz), answer.id)) {
          allowVerticalHalo = true
          break
        }
      }
    }
    const haloLo = level.origin[1] - 1
    const haloHi = level.origin[1] + level.grid[1]
    for (let i = 0; i < answer.sizes.length; i++) {
      const n = answer.sizes[i], sy = answer.y0 + i, from = at
      at += n
      this.stats.made++
      if (!level.holds(answer.sx, sy, answer.sz)) {
        // Park deliberately padded adjacent vertical halo sectors (y0-1 / y1+1) from valid unedited replies
        // into the breadcrumb cache so downhill/uphill `oy` shifts restore at 0 ms (#1654).
        if (allowVerticalHalo && (sy === haloLo || sy === haloHi)) {
          const nowPark = performance.now()
          const key = breadcrumbSectorKey(0, answer.sx, sy, answer.sz)
          if (n <= 1) {
            const kind = n === 1 ? answer.words[from] & 0xffff : 0
            const word = kind ? (UNIFORM | answer.words[from]) >>> 0 : 0
            const high = kind ? SIDE : 0
            const prevTree = this.breadcrumbCache.get(key)
            if (prevTree) {
              this.breadcrumbCache.delete(key)
              this.bumpBreadcrumbCol(prevTree.level, prevTree.sx, prevTree.sz, -1)
              this.freeCachedEntry(prevTree)
            }
            const hadUniform = this.uniformBreadcrumbCache.delete(key)
            this.uniformBreadcrumbCache.set(key, { level: 0, sx: answer.sx, sy, sz: answer.sz, at: -1, size: 0, word, high, touchedAt: nowPark, flushEpoch: this.flushEpoch })
            if (!hadUniform) this.bumpBreadcrumbCol(0, answer.sx, answer.sz, 1, nowPark)
            this.trimUniformBreadcrumbCache()
          } else if (this.pool.used / Math.max(1, this.pool.capacity) < (this.compactL0Enabled ? 0.85 : 0.94)) {
            let room = this.pool.take(n)
            if (room < 0) room = this.evictBreadcrumbCacheFor(n)
            if (room >= 0) {
              const uploaded = this.uploadRing.stage(this.poolBuffer, room, answer.words, from, n)
              this.uploadBytes += uploaded
              this.frameUploadBytes += uploaded
              const high = (((answer.words[from + 2] >>> 24) & 15) + 1) * 4
              if (this.uniformBreadcrumbCache.delete(key)) this.bumpBreadcrumbCol(0, answer.sx, answer.sz, -1)
              const prevTree = this.breadcrumbCache.get(key)
              if (prevTree) {
                this.breadcrumbCache.delete(key)
                this.bumpBreadcrumbCol(prevTree.level, prevTree.sx, prevTree.sz, -1)
                this.freeCachedEntry(prevTree)
              }
              this.breadcrumbCache.set(key, { level: 0, sx: answer.sx, sy, sz: answer.sz, at: room, size: n, word: room, high, touchedAt: nowPark, flushEpoch: this.flushEpoch })
              this.bumpBreadcrumbCol(0, answer.sx, answer.sz, 1, nowPark)
              this.trimTreeBreadcrumbCache()
            }
          }
        }
        continue
      }
      const slot = level.slot(answer.sx, sy, answer.sz)
      // Asked for again since (an edit reached it while it was being made, or the world became another): this answer is of what it was.
      if (!level.awaits(slot, answer.id)) continue
      const state = level.state[slot]
      if (this.streamHint && level.index === 0 && state === FLYING && n > 0) {
        this.fadeUntil = performance.now() + 200
        this.arrivals[level.slot(answer.sx, 0, answer.sz)] = this.fadeUntil
      }
      const provisional = answer.lacking ? 2 : 0
      if (this.paged) {
        this.paged.seed(level, answer.sx, sy, answer.sz, answer.id, answer.words.slice(from, from + n), provisional)
        continue
      }
      if (n <= 1) {
        // Air (no words) or all one kind (one word): nothing in the pool.
        this.dropTree(level, slot)
        // A uniform sector of kind 0 is air, and its word would be UNREADY's (#1616).
        const kind = n === 1 ? answer.words[from] & 0xffff : 0
        level.publish(slot, kind ? (UNIFORM | answer.words[from]) >>> 0 : 0, kind ? SIDE : 0, provisional)
        // An air sector says so only where an edit changed it; a uniform one always does (as before #1685).
        this.sectorMade(level, slot, answer.sx, sy, answer.sz, n === 1)
        continue
      }
      const room = this.allocate(n, level, slot, answer.sx, sy, answer.sz, state === STALE_FLYING)
      if (room < 0) {
        this.stats.full++
        level.abandon(slot)
        hadFull = true
        continue
      }
      // Attach the tree, upload its words, then publish the slot (allocation apart from publication, #1685).
      if (level.at[slot] >= 0) this.deferFree(level.at[slot], level.size[slot])
      level.at[slot] = room
      level.size[slot] = n
      const uploaded = this.uploadRing.stage(this.poolBuffer, room, answer.words, from, n)
      this.uploadBytes += uploaded
      this.frameUploadBytes += uploaded
      this.tookWords += n
      // The root says which is the highest leaf that holds anything (tree.rs).
      level.publish(slot, room, (((answer.words[from + 2] >>> 24) & 15) + 1) * 4, provisional)
      this.sectorMade(level, slot, answer.sx, sy, answer.sz, true)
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
      this.again.push({ level: answer.level, sx: answer.sx, sz: answer.sz, y0: answer.y0, y1: answer.y0 + answer.sizes.length - 1, id: answer.id, due: performance.now() + Math.min(30_000, 400 * 2 ** Math.min(n - 1, 6)) })
    } else if (this.tries.size) this.tries.delete(colKey)
    // A sector changed while it was being made is wanted again. Only re-plan when `asks` is empty or a STALE slot exists;
    // scanning for skipped/held-off MISSING slots on every answer otherwise triggers a full 9-level `replan()` every frame (#1654).
    if (!hadFull && !this.plan) {
      const st = level.state
      const needMissing = this.asks.length === 0
      for (let i = 0; i < st.length; i++) {
        const s = st[i]
        if (s === STALE || (needMissing && s === MISSING)) { this.plan = true; break }
      }
    }
  }

  /** Writes each changed box to the GPU, works out how much of it is whole, and returns deferred pool frees (#330). */
  flush() { this.flushInternal(true) }

  private flushInternal(wakePoolFull: boolean) {
    const replyStart = this.paged?.hasReactions ? performance.now() : undefined
    if (this.paged) {
      const bytes = this.paged.flush(this.uploadRing, this.poolBuffer, Math.floor(this.uploadBudgetBytes / 4), this.pageHooks)
      this.uploadBytes += bytes
      this.frameUploadBytes += bytes
      this.pool.used = this.paged.words
    }
    // Submit coalesced staging ring copies into `poolBuffer` BEFORE `topBuffer` publishes new offsets (#1617).
    this.uploadRing.flush(this.poolBuffer)
    if (this.fadeUntil) {
      const now = performance.now()
      for (let i = 0; i < this.fade.length; i++) this.fade[i] = Math.ceil(Math.max(0, this.arrivals[i] - now) * 16 / 200)
      this.device.queue.writeBuffer(this.topBuffer, this.fadeOffset * 4, this.fade)
      this.uploadBytes += this.fade.byteLength
      if (now >= this.fadeUntil) this.fadeUntil = 0
    }
    let ready = 0, wanted = 0, flying = 0, stale = 0, wholeLevels = 0
    const flushedLevels = this.flushedLevelsScratch
    flushedLevels.length = this.levels.length
    for (let i = 0; i < this.levels.length; i++) flushedLevels[i] = false
    for (const level of this.levels) {
      if (level.dirty) {
        this.unready(level)
        level.dirty = false
        level.statsDirty = true
        this.roofs(level)
        this.device.queue.writeBuffer(this.topBuffer, this.levelOffsets[level.index] * 4, level.top)
        flushedLevels[level.index] = true
        this.uploadBytes += level.top.byteLength
        this.grow(level)
        const w = level.whole, g = level.grid
        level.isWhole = w.high[0] - w.low[0] === g[0] && w.high[1] - w.low[1] === g[1] && w.high[2] - w.low[2] === g[2]
      }
      // Clearing the last slot on the CPU is too early. The page may draw
      // between the worker reply and this upload of the box's top pointers.
      if (level.previousCore && !level.previousCore.includes(1)) level.previousCore = null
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
    this.paged?.syncPrediction(this.device, this.levels, this.levelOffsets, this.poolBuffer, this.topBuffer, flushedLevels)
    this.flushEpoch++
    this.drainFreed(wakePoolFull)
    this.stats.ready = ready
    this.stats.wanted = wanted
    this.stats.stale = stale
    this.stats.flying = flying
    this.stats.poolUsed = this.pool.used
    this.stats.wholeLevels = wholeLevels
    if (replyStart !== undefined) noteBusy('edit', 'worker reply', replyStart, performance.now())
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
    const scale = 1 << level.index, size = SIDE * scale
    // Centre quadrant roof culling on the eye's actual sector (clamped inside the box) so forward-frustum
    // origin shifts never drop tall buildings ahead of the eye out of the forward roof quadrants (#1613).
    const eyeSx = this.lastEye ? Math.max(o[0], Math.min(o[0] + gx - 1, Math.floor(this.lastEye[0] / size))) : o[0] + (gx >> 1)
    const eyeSz = this.lastEye ? Math.max(o[2], Math.min(o[2] + gz - 1, Math.floor(this.lastEye[2] / size))) : o[2] + (gz >> 1)
    // A sector not made yet may hold anything up to the box's top (#1616): its column's roof is the top, so a ray
    // never steps over it. The box's own roofs are of what is made: a ray that leaves a box over them goes on in
    // the next coarser one, which holds whatever the unmade sector will, and the march does not jump down to them
    // while any sector is unmade (march/globals.ts `reachWord`, bit 30).
    const boxTop = (o[1] + gy) * SIDE
    const oxMod = mod(o[0], gx), ozMod = mod(o[2], gz)
    let unmade = false
    for (let wz = 0; wz < gz; wz++) {
      let offZ = wz - ozMod
      if (offZ < 0) offZ += gz
      const rz = o[2] + offZ - eyeSz
      for (let wx = 0; wx < gx; wx++) {
        let high = NONE, open = false
        for (let wy = 0; wy < gy; wy++) {
          const slot = wx + gx * (wz + gz * wy)
          if (level.state[slot] < READY) open = true
          else if (level.high[slot]) high = Math.max(high, level.key[slot * 3 + 1] * SIDE + level.high[slot])
        }
        if (open) unmade = true
        roofs[wx + gx * wz] = open ? boxTop : high
        const block = blocks - columns + (wx >> 2) + (gx >> 2) * (wz >> 2)
        roofs[block] = Math.max(roofs[block], open ? boxTop : high)
        roof = Math.max(roof, high)
        // Which quarters the column is in relative to the eye's sector; its own row and column belong to both sides.
        let offX = wx - oxMod
        if (offX < 0) offX += gx
        const rx = o[0] + offX - eyeSx
        if (rx <= 0 && rz <= 0 && high > quarters[0]) quarters[0] = high
        if (rx >= 0 && rz <= 0 && high > quarters[1]) quarters[1] = high
        if (rx <= 0 && rz >= 0 && high > quarters[2]) quarters[2] = high
        if (rx >= 0 && rz >= 0 && high > quarters[3]) quarters[3] = high
      }
    }
    level.roof = roof === NONE ? -1e9 : roof * scale
    for (let q = 0; q < 4; q++) level.roofs[q] = quarters[q] === NONE ? -1e9 : quarters[q] * scale
    level.unmade = unmade
  }

  /**
   * Gives every slot whose sector is not made the word `UNREADY` and its mask bit (#1616). A made slot's word is set by
   * `show` as it is made; a made slot goes back to unmade only through `show(slot, 0, 0)`, which marks the level dirty,
   * so this runs on each dirty level before its upload and the two never disagree on the GPU.
   */
  private unready(level: Level) {
    const state = level.state, top = level.top, slots = state.length
    for (let slot = 0; slot < slots; slot++) {
      if (state[slot] >= READY || top[slot] === UNREADY) continue
      level.show(slot, UNREADY, 0)
    }
  }

  /** The biggest box round the eye's sector in which every sector is made: from the eye's sector, a face at a time, while the layer it would take in is all made. */
  private grow(level: Level) {
    const g = level.grid, o = level.origin
    if (Number.isNaN(o[0]) || Number.isNaN(o[1]) || Number.isNaN(o[2])) {
      level.whole = { low: [0, 0, 0], high: [0, 0, 0] }
      level.topOrigin = null
      return
    }
    level.topOrigin = [o[0], o[1], o[2]]
    const made = (sx: number, sy: number, sz: number) => level.state[level.slot(sx, sy, sz)] >= READY
    const size = SIDE << level.index
    // Seed from the eye's actual sector (clamped inside the box) so forward-shifted boxes still keep
    // fine detail around the eye while leading-edge sectors are in flight (#1613).
    const low: [number, number, number] = this.lastEye
      ? [
          Math.max(o[0], Math.min(o[0] + g[0] - 1, Math.floor(this.lastEye[0] / size))),
          Math.max(o[1], Math.min(o[1] + g[1] - 1, Math.floor(this.lastEye[1] / size))),
          Math.max(o[2], Math.min(o[2] + g[2] - 1, Math.floor(this.lastEye[2] / size))),
        ]
      : [o[0] + (g[0] >> 1), o[1] + (g[1] >> 1), o[2] + (g[2] >> 1)]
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
