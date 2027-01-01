// The world as the GPU holds it (#140). Round the camera lie boxes of sectors one inside the
// next: the innermost of the finest cells, each further one of cells twice as big covering
// twice as far. A box is a fixed number of slots; a sector's slot is its place in the world
// wrapped round the box, so moving the camera makes and drops sectors at the edges and moves
// nothing. Workers make the sectors; this file decides which, keeps their trees in one pool of
// words, and tells the shader which part of each box is whole enough to march.
import { holdsFiner, type DisplayHits, type Edit, type TransientEditGroup } from './edits.ts'
import { mark, BOX_SHIFT } from './pace-probe.ts'
import { streamAhead, streamMoved, streamOn, streamTake, streamUpdate } from './stream-probe.ts'
import { createVelocityTracker, lookahead, type LookaheadParams } from './perf-mode.ts'
import { releaseBuffer } from './wasm.ts'
import type { SunBoxShift } from './sun.ts'
import { SECTOR_RING_WORDS_DESKTOP, SECTOR_UPLOAD_BUDGET_DESKTOP_BYTES, SECTOR_UPLOAD_BUDGET_PHONE_BYTES, SectorUploadRing } from './sector-upload.ts'
import { corridorWeight, type StreamHint } from './road-stream.ts'
import { BREADCRUMB_TTL_MS, BreadcrumbTrail, ClipmapCenterBias } from './stream-traversal.ts'
import type { Answer, DrainedPillarEvents, PillarAnswer, PillarAsk, PillarCommand } from './worker.ts'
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
import { BAY, bootCoreModule, bootCoreURL, workerBuild, DEVICE, FITTINGS_ON, FURNITURE_ON, generatedCity, levels as bayLevels, lookaheadOf, ON as BAY_ON, recordBreadcrumb, share, TIER, TIER_CODE, TREE_MESH_ON } from './bay.ts'
import { BrickPages, houseQuartersFor, type EditHooks, type PageHooks, type PagedHealth } from './paged-bricks.ts'
import type { FloorImage } from './paged-effects.ts'
import { Level, SLOT, mod } from './world-slots.ts'
// Slot states (world-slots.ts owns them) as this module's own constants: hot loops below compare against them per
// slot, and an imported binding is read through its module cell on every use, which measured ~6% slower (#1685).
const { MISSING, READY, STALE, STALE_FLYING } = SLOT
import { JobLedger } from './world-jobs.ts'
import {
  MOST_HOLD_OFF,
  RETIRED_EDIT,
  columnKey,
  farGuardRadiusCells,
  inFarGuard,
  type AgainEntry,
  type ColumnAsk,
  type Maker,
  type WorldFrustum,
  type WorldOptions,
  type WorldStats,
} from './world-types.ts'
import {
  addCableSpanOp,
  addLiveWireOp,
  addThrusterOp,
  analyzeStructuralStressOp,
  drainPillarEventsOp,
  extinguishFireCoupledOp,
  findLiveCoverOp,
  queryUpdraftOp,
  ragdollActiveReflexOp,
  ragdollBlastCoverOp,
  ragdollEnableReflexesOp,
  ragdollReleaseGrabOp,
  ragdollTryGrabOp,
  removeLiveWireOp,
  sampleSightOp,
  setThrusterThrottleOp,
  severCablesAtOp,
  triggerPancakeCrushOp,
  updateLiveWireOp,
  type RunPillarsFn,
} from './world-pillars.ts'
import {
  compactRetiredEditsOp,
  editIndexOp,
  editsSinceOp,
  protectColumnsOp,
  pruneEditsOp,
  pruneTransientEditsOp,
  reachingOp,
  recoverWalkInOp,
  retireWalkInsOp,
  uncoveredDisplayCutOp,
  type WorldEditHost,
} from './world-edits.ts'
import {
  auditFrustumLatenessOp,
  columnInFrustumOp,
  columnInViewFromOp,
  frustumHalfBoxOp,
  frustumProgressOp,
  growLevelOp,
  replanOp,
  spawnRadiusProgressOp,
  wholeAheadOp,
  type WorldFrustumHost,
} from './world-frustum.ts'
import {
  maybeRecycleOp,
  reclaimPagedOp,
  retryAgainOp,
  takeAnswerOp,
  wakeLackingOp,
  type WorldIngestHost,
} from './world-ingest.ts'
import {
  abandonAsksOp,
  attachMakerHandlersOp,
  checkMakerWatchdogOp,
  destroyWorldOp,
  dismissMakersOp,
  invalidateCoreSectorsOp,
  refreshFarOp,
  releaseForStudioOp,
  setPodiumOp,
  type WorldLifecycleHost,
} from './world-lifecycle.ts'
import {
  flushWorldOp,
  postColumnOp,
  sendToOp,
  type WorldDispatchHost,
} from './world-dispatch.ts'

export {
  UNREADY,
  askAway,
  columnAskRank,
  columnKey,
  type ColumnAskRankInput,
  type MakerFailure,
  type WorldFrustum,
  type WorldOptions,
  type WorldStats,
} from './world-types.ts'

export const SIDE = 64

/** Hysteresis deadband (in sectors) keeping clipmap box origins steady during walking/low-speed motion (#2580). */
const WALK_ORIGIN_DEADBAND = 0.5
/** Tighter deadband (in sectors) for compact <= 8-wide grids so 8x8 phone L0 stays strictly > 20 m on all four edges (#1659, #2580). */
const COMPACT_ORIGIN_DEADBAND = 0.32

/**
 * Computes a 1D toroidal box origin (in sectors) with optional Schmitt-trigger hysteresis:
 * keeps `current` latched while `center` (in sectors) stays within `0.5 + deadband` of the
 * box midpoint `current + (grid >> 1)`, and snaps symmetrically via `Math.round(center) - (grid >> 1)`
 * on first placement, teleports, or whenever `center` leaves the deadband (#2580).
 */
export function originWithHysteresis(center: number, current: number, grid: number, deadband: number): number {
  const half = grid >> 1
  if (deadband > 0 && Number.isFinite(current) && Math.abs(center - (current + half)) <= 0.5 + deadband) {
    return current
  }
  return Math.round(center) - half
}

/** How big the cells drawn round a point are, in the finest cells: `levels` are a world's, the finest first. Infinity past them all. */
export function cellDrawnAt(levels: readonly { readonly index: number; readonly origin: readonly number[]; readonly grid: readonly number[] }[], at: readonly number[]): number {
  for (const l of levels) {
    const size = SIDE << l.index
    if (at.every((v, a) => v >= l.origin[a] * size && v < (l.origin[a] + l.grid[a]) * size)) return 1 << l.index
  }
  return Infinity
}

/** A paged world event worth a report (#1658/#1924). */
export interface PagedEvent {
  kind: 'stalled' | 'reopened' | 'halted'
  reason: string
  recovered: number
  health?: PagedHealth
}

export class World {
  levels: Level[]
  paged?: BrickPages
  /** Told of each rubble floor the world worker sampled again after writes near it (#2443). */
  onFloor?: (tile: FloorImage) => void
  onPagePatch: ((patch: Uint32Array | null, damage?: Uint32Array) => void) | null = null
  /** Told when the paged world stalls, is opened again after losing its worker, or halts for good (#1658/#1924). */
  onPagedEvent: ((event: PagedEvent) => void) | null = null
  /** When the paged world was last opened again; a fourth within `PAGED_RECOVERY_WINDOW_MS` halts it instead. */
  private pagedRecoveries: number[] = []
  /** How many times the paged world has been opened again after a fault or a silent worker. */
  pagedRecovered = 0
  /** Reopened worlds in a row that ended before answering a single turn: a third halts too. */
  private pagedBarren = 0
  /** Who may hear a paged write's answer. Kept when the world is opened again
   * after a fault (its carried writes still answer), traded through a portal. */
  private pagedLine = {}
  static readonly PAGED_RECOVERY_LIMIT = 3
  static readonly PAGED_RECOVERY_WINDOW_MS = 120_000
  onPageRetire: ((id: number, transient?: TransientEditGroup) => EditHooks) | null = null
  poolBuffer: GPUBuffer
  topBuffer: GPUBuffer
  /** Coalesced ring-buffered staging uploader for paged brick pool uploads (#1617). */
  readonly uploadRing: SectorUploadRing
  /** Strict per-frame sector GPU upload byte budget during live play (`takeBudgetMs > 0`, #1617). */
  uploadBudgetBytes: number
  private poolCapacity: number
  private frameUploadBytes = 0
  private pagedReclaims = 0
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
  private moreAsks = false
  /** Ask ids and build epochs (world-jobs.ts). Per world: never traded. */
  private readonly jobs = new JobLedger()
  workerRecycles = 0
  private readonly compactL0Enabled: boolean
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
  private retiredEdits = 0
  private editsBytes = 0
  /** Live edit words, excluding the spatial index and GPU buffers. */
  get editBytes(): number { return this.editsBytes }
  /** Cumulative bytes written to the brick pool and top pointers, including ordinary terrain. */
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
  /** Edited column membership per level (`protectColumns`): prevents far-mesh skipping and rim eviction of edited columns. */
  private reach: Set<number>[] = []
  private lastEye: [number, number, number] | null = null
  private lastUpdateAt = NaN
  private lastRecycleAt = -Infinity
  private readonly maxEditsBytes: number
  private readonly maxWorkerWasmBytes: number
  /**
   * How much a maker may grow past what its core began with before another takes its place. More where the buildings are
   * generated: with those round a view found and built a phone's stand near 90 MB from 42, and with 24 of room they were
   * replaced 28 times while one view came in, which took it from 8 s to 12 (#2844).
   */
  private get workerGrowthHeadroomBytes(): number { return DEVICE !== 'phone' ? 32 << 20 : generatedCity() ? 40 << 20 : 24 << 20 }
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
   * `lookahead`, #651).
   */
  leadAsks = false
  /**
   * Whether a maker is asked for its next column as it answers (#704), not only once a frame in `update`.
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
  private readonly road = new Map<number, number>()
  private express = false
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
  /** 14 s breadcrumb trail tagging traversed sector columns for Bay tile LRU protection (#1617). */
  private readonly breadcrumbs = new BreadcrumbTrail<number>(BREADCRUMB_TTL_MS, DEVICE === 'phone' ? 512 : 2048)
  private lastBreadcrumbX = NaN
  private lastBreadcrumbZ = NaN
  private lastBreadcrumbAt = -Infinity
  /** True while yaw-rate spike turn-burst pauses rear-hemisphere baking and funnels bandwidth forward (#1617). */
  private turnBurstActive = false
  /** True while moving >= 10 m/s so soft worker recycles defer and trim in-place instead of stalling mid-drive (#1617). */
  private isDrivingFast = false
  stats: WorldStats
  private device: GPUDevice
  readonly options: WorldOptions
  private readonly runPillarsBound: RunPillarsFn
  private readonly host: WorldEditHost & WorldFrustumHost & WorldIngestHost & WorldLifecycleHost & WorldDispatchHost

  constructor(device: GPUDevice, options: WorldOptions) {
    if (options.fine) throw new Error('Legacy shifted-grid ?fine= mode was retired (#1876); use paged FINE bricks')
    this.device = device
    // How fine its houses are is as its pool has room (#2844): a page that does not say must not fill it.
    this.options = { ...options, houseQuarters: options.houseQuarters ?? houseQuartersFor(options.poolWords / (1 << 18)) }
    this.maxEditsBytes = options.maxEditsBytes ?? (DEVICE === 'phone' ? 3 << 20 : Infinity)
    this.maxWorkerWasmBytes = options.maxWorkerWasmBytes ?? (DEVICE === 'phone' ? 24 << 20 : Infinity)
    this.recycleCooldownMs = options.recycleCooldownMs ?? (DEVICE === 'phone' ? 10_000 : 20_000)
    this.compactL0Enabled = options.compactL0 ?? (DEVICE === 'phone')
    this.uploadBudgetBytes = DEVICE === 'phone' ? SECTOR_UPLOAD_BUDGET_PHONE_BYTES : SECTOR_UPLOAD_BUDGET_DESKTOP_BYTES
    this.maxPendingTakes = DEVICE === 'phone' ? World.MAX_PENDING_TAKES_PHONE : World.MAX_PENDING_TAKES_DESKTOP
    const { grid, levels, poolWords } = options
    this.poolCapacity = Math.max(0, poolWords - 64)
    // At most 64: the march packs a cell of a box in a word (march-trace/core.ts), and a field of it holds 64 sectors.
    const validGrid = (g: readonly [number, number, number]) => g.every((n) => n >= 4 && n <= 64 && (n & 3) === 0)
    if (!validGrid(grid)) throw new Error('a box is a multiple of 4 sectors a side (4 to 64)')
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
    if (resolvedGrids.some((g) => !validGrid(g))) throw new Error('a box is a multiple of 4 sectors a side (4 to 64)')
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
    this.podium = !!options.podium
    this.furnitureAsCells = !!options.furnitureAsCells
    if (options.pagedCore) this.paged = this.openPages()
    this.uploadRing = new SectorUploadRing(device, DEVICE === 'phone')
    this.poolBuffer = device.createBuffer({ label: 'trees', size: poolWords * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
    this.topBuffer = device.createBuffer({ label: 'boxes', size: (this.fadeOffset + this.fade.length) * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    this.stats = { ready: 0, wanted: 0, stale: 0, flying: 0, poolUsed: 0, poolWords, made: 0, makeMs: 0, full: 0, refused: 0, wholeLevels: 0, crashed: 0, lastFailure: null, lacking: 0, boxes: Array.from({ length: levels }, () => ({ made: 0, ms: 0, words: 0 })), tidiesAway: 0, tidiesKept: 0, tidiesDropped: 0, lateSectorInFrustum: 0, breadcrumbHits: 0, turnBurstCancelled: 0 }
    this.runPillarsBound = (commands, opts) => this.runPillars(commands, opts)
    const self = this
    // Single pre-allocated adapter exposing live swapped fields to extracted world-* modules with zero per-call allocation.
    this.host = {
      get device() { return self.device },
      get levels() { return self.levels },
      get levelOffsets() { return self.levelOffsets },
      get fadeOffset() { return self.fadeOffset },
      get fade() { return self.fade },
      get topBuffer() { return self.topBuffer },
      get uploadBudgetBytes() {
        // Use the full existing 2 MiB staging slice on a desktop drive.
        return self.road.size && self.uploadBudgetBytes === SECTOR_UPLOAD_BUDGET_DESKTOP_BYTES
          ? SECTOR_RING_WORDS_DESKTOP * 4 : self.uploadBudgetBytes
      },
      get flushedLevelsScratch() { return self.flushedLevelsScratch },
      get pageHooks() { return self.pageHooks },
      get jobs() { return self.jobs },
      get breadcrumbs() { return self.breadcrumbs },
      get centerBias() { return self.centerBias },
      get patience() { return self.patience },
      get takeBudgetMs() { return self.takeBudgetMs },
      get maxPendingTakes() { return self.maxPendingTakes },
      get pendingTakeCount() { return self.pendingTakeCount },
      get pendingTakes() { return self.pendingTakes },
      get rehires() { return self.rehires },
      get pillarPending() { return self.pillarPending },
      get farCovered() { return self.farCovered },
      get unseen() { return self.unseen },
      get options() { return self.options },
      get stats() { return self.stats },
      get paged() { return self.paged }, set paged(v) { self.paged = v },
      get poolBuffer() { return self.poolBuffer },
      get uploadRing() { return self.uploadRing },
      get arrivals() { return self.arrivals },
      get fineScale() { return self.fineScale },
      get maxEditsBytes() { return self.maxEditsBytes },
      get submittedEditCount() { return self.submittedEditCount },
      get edits() { return self.edits }, set edits(v) { self.edits = v },
      get editSeqs() { return self.editSeqs }, set editSeqs(v) { self.editSeqs = v },
      get editSeq() { return self.editSeq }, set editSeq(v) { self.editSeq = v },
      get retiredEdits() { return self.retiredEdits }, set retiredEdits(v) { self.retiredEdits = v },
      get editsBytes() { return self.editsBytes }, set editsBytes(v) { self.editsBytes = v },
      get transientEdits() { return self.transientEdits }, set transientEdits(v) { self.transientEdits = v },
      get transientBytes() { return self.transientBytes }, set transientBytes(v) { self.transientBytes = v },
      get editFocus() { return self.editFocus }, set editFocus(v) { self.editFocus = v },
      get lastEye() { return self.lastEye }, set lastEye(v) { self.lastEye = v },
      get reach() { return self.reach }, set reach(v) { self.reach = v },
      get plan() { return self.plan }, set plan(v) { self.plan = v },
      get pendingDisplayHits() { return self.pendingDisplayHits }, set pendingDisplayHits(v) { self.pendingDisplayHits = v },
      get onRetireWalkIns() { return self.onRetireWalkIns }, set onRetireWalkIns(v) { self.onRetireWalkIns = v },
      get onRetireTransient() { return self.onRetireTransient }, set onRetireTransient(v) { self.onRetireTransient = v },
      get hasFrustum() { return self.hasFrustum },
      get frustumOnly() { return self.frustumOnly },
      get fEyeX() { return self.fEyeX }, get fEyeY() { return self.fEyeY }, get fEyeZ() { return self.fEyeZ },
      get fFwdX() { return self.fFwdX }, get fFwdZ() { return self.fFwdZ },
      get fPlanes() { return self.fPlanes },
      get road() { return self.road },
      get express() { return self.express },
      get leadX() { return self.leadX }, get leadZ() { return self.leadZ },
      get farFrom() { return self.farFrom },
      get turnBurstActive() { return self.turnBurstActive },
      get compactL0Enabled() { return self.compactL0Enabled },
      get streamHint() { return self.streamHint },
      get holdOff() { return self.holdOff },
      get asks() { return self.asks },
      get lateSeen() { return self.lateSeen },
      get lastAuditEye() { return self.lastAuditEye }, set lastAuditEye(v) { self.lastAuditEye = v },
      get teleportGraceUntil() { return self.teleportGraceUntil }, set teleportGraceUntil(v) { self.teleportGraceUntil = v },
      get l0AuditSettled() { return self.l0AuditSettled }, set l0AuditSettled(v) { self.l0AuditSettled = v },
      get again() { return self.again },
      get tries() { return self.tries },
      get failTries() { return self.failTries },
      get lackingCols() { return self.lackingCols },
      get poolFullKeys() { return self.poolFullKeys },
      get evictedKeys() { return self.evictedKeys },
      get workers() { return self.workers }, set workers(v) { self.workers = v },
      get core() { return self.core }, set core(v) { self.core = v },
      get coreModule() { return self.coreModule }, set coreModule(v) { self.coreModule = v },
      get rejectedCore() { return self.rejectedCore }, set rejectedCore(v) { self.rejectedCore = v },
      get coreReverted() { return self.coreReverted }, set coreReverted(v) { self.coreReverted = v },
      get answerSendsThisFrame() { return self.answerSendsThisFrame }, set answerSendsThisFrame(v) { self.answerSendsThisFrame = v },
      get askOnAnswer() { return self.askOnAnswer }, set askOnAnswer(v) { self.askOnAnswer = v },
      get resting() { return self.resting }, set resting(v) { self.resting = v },
      get wholeSince() { return self.wholeSince }, set wholeSince(v) { self.wholeSince = v },
      get podium() { return self.podium }, set podium(v) { self.podium = v },
      get furnitureAsCells() { return self.furnitureAsCells }, set furnitureAsCells(v) { self.furnitureAsCells = v },
      get onFurniture() { return self.onFurniture }, set onFurniture(v) { self.onFurniture = v },
      get onCoreReverted() { return self.onCoreReverted }, set onCoreReverted(v) { self.onCoreReverted = v },
      get maxWorkerWasmBytes() { return self.maxWorkerWasmBytes },
      get workerGrowthHeadroomBytes() { return self.workerGrowthHeadroomBytes },
      get recycleCooldownMs() { return self.recycleCooldownMs },
      get isDrivingFast() { return self.isDrivingFast },
      get lastRecycleAt() { return self.lastRecycleAt }, set lastRecycleAt(v) { self.lastRecycleAt = v },
      get coreFails() { return self.coreFails }, set coreFails(v) { self.coreFails = v },
      get errorLosses() { return self.errorLosses }, set errorLosses(v) { self.errorLosses = v },
      get fadeUntil() { return self.fadeUntil }, set fadeUntil(v) { self.fadeUntil = v },
      get uploadBytes() { return self.uploadBytes }, set uploadBytes(v) { self.uploadBytes = v },
      get frameUploadBytes() { return self.frameUploadBytes }, set frameUploadBytes(v) { self.frameUploadBytes = v },
      get pagedReclaims() { return self.pagedReclaims }, set pagedReclaims(v) { self.pagedReclaims = v },
      get tookWords() { return self.tookWords }, set tookWords(v) { self.tookWords = v },
      get tookEvicts() { return self.tookEvicts }, set tookEvicts(v) { self.tookEvicts = v },
      get tookFlushes() { return self.tookFlushes }, set tookFlushes(v) { self.tookFlushes = v },
      get onPillarEvents() { return self.onPillarEvents }, set onPillarEvents(v) { self.onPillarEvents = v },
      get onSectorReady() { return self.onSectorReady }, set onSectorReady(v) { self.onSectorReady = v },
      get onCoarseSectorReady() { return self.onCoarseSectorReady }, set onCoarseSectorReady(v) { self.onCoarseSectorReady = v },
      inBoxXZ: (level, sx, sz, margin) => self.inBoxXZ(level, sx, sz, margin),
      retirePageGroup: (id, box, transient) => self.retirePageGroup(id, box, transient),
      isNearL0Ring: (levelIndex, sx, sz) => self.isNearL0Ring(levelIndex, sx, sz),
      protectedColumn: (level, sx, sz) => self.protectedColumn(level, sx, sz),
      inFarGuard: (level, x0, z0, x1, z1) => self.inFarGuard(level, x0, z0, x1, z1),
      noteTeleport: (graceMs) => self.noteTeleport(graceMs),
      release: (level, slot) => self.release(level, slot),
      dropTree: (level, slot) => self.dropTree(level, slot),
      recycle: (slot) => self.recycle(slot),
      hire: (consecutiveHardRecycles) => self.hire(consecutiveHardRecycles),
      holdColumn: (c) => self.holdColumn(c),
      dropPendingTakes: () => self.dropPendingTakes(),
      applyAnswer: (msg, began) => self.applyAnswer(msg, began),
      maybeRecycle: (slot) => self.maybeRecycle(slot),
      send: () => self.send(),
      sendTo: (w, maxPerCall) => self.sendTo(w, maxPerCall),
      openPages: (replayPodium) => self.openPages(replayPodium),
      closePages: () => self.closePages(),
      flush: () => self.flush(),
      resizePoolBuffer: (words) => self.resizePoolBuffer(words),
      askBayTile: (level, sx, sz) => self.askBayTile(level, sx, sz),
      roofs: (level, full) => self.roofs(level, full),
      grow: (level) => self.grow(level),
    }
    for (let i = 0; i < options.workers; i++) this.workers.push(this.hire())
  }

  /** A maker of sectors (worker.ts). One that fails is let go and another hired: what it was making is asked again. */
  private hire(consecutiveHardRecycles = 0): Maker {
    // The tier the page resolved (`?tier=`, the saved choice or the hardware): `TIER` alone only knows the hardware.
    const tier = TIER_CODE === 2 ? 'phone' : TIER_CODE === 1 ? 'tablet' : TIER === 'phone' ? 'desktop' : ''
    const tierQuery = tier ? `&tier=${tier}` : ''
    const furnitureQuery = BAY_ON && FURNITURE_ON ? '&furniture=1' : ''
    const fittingsQuery = BAY_ON && FITTINGS_ON ? '&fittings=1' : ''
    const treeMeshQuery = BAY_ON && TREE_MESH_ON ? '&treeMesh=1' : ''
    const worker = share(new Worker(new URL(`./worker.ts${BAY}${tierQuery}${furnitureQuery}${fittingsQuery}${treeMeshQuery}`, import.meta.url), { type: 'module' }), false, {
      rejected: this.rejectedCore, url: this.core, module: this.coreModule,
    })
    const slot: Maker = { worker, busy: 0, asked: new Set<number>(), askedAt: new Map<number, number>(), askedInfo: new Map(), pillarIds: new Set<number>(), wasmBytes: 0, baseWasmBytes: 0, consecutiveHardRecycles, retiring: false, lastTrimAt: -Infinity, softDeferStartAt: NaN, lastTiles: ['', '', ''], lose: () => {} }
    if (this.core && !this.coreModule) worker.postMessage({ core: this.core })
    if (this.podium) worker.postMessage({ podium: true })
    if (this.furnitureAsCells) worker.postMessage({ furnitureAsCells: true })
    attachMakerHandlersOp(this.host, worker, slot)
    return slot
  }

  /** Wakes any lacking columns whose world footprint overlaps a newly arrived Bay tile `[x0..x1, z0..z1]` (world cells). */
  wakeLacking(x0: number, z0: number, x1: number, z1: number): void {
    wakeLackingOp(this.host, x0, z0, x1, z1)
  }
  /** Checks whether `slot` crossed its effective Wasm ceiling and recycles it once drained (#544, #1595, #1617). */
  private maybeRecycle(slot: Maker) {
    maybeRecycleOp(this.host, slot)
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
  /** Picks the least-busy non-retiring sector maker for piggybacked tile queries (trees, fittings) on memory-constrained phones (#2641). */
  tileWorker(): Worker | null {
    let best: Maker | null = null
    for (const w of this.workers) {
      if (w.retiring) continue
      if (!best || w.busy < best.busy) best = w
    }
    return best?.worker ?? this.workers[0]?.worker ?? null
  }
  /** How long a maker may say nothing, not even to the page's pings (bay.ts `share`), before it is taken for gone, ms. */
  patience = 10_000
  /** First level past the far reach. Its cells and coarser ones stream after the near columns. */
  farFrom = Infinity
  /** Far-model handover radius in world cells (0 disables the near-eye coarse fallback guard, #3200). */
  farReachCells = 0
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
  /** Re-queue coarse columns past `farFrom` overlapping `[x0..x1, z0..z1]` when far-model ground falls back to cells. */
  refreshFar(x0: number, z0: number, x1: number, z1: number) { refreshFarOp(this.host, x0, z0, x1, z1) }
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
  private again: AgainEntry[] = []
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
  /** Columns held off after paged arena exhaustion; woken when paged slots are released (#330). */
  private poolFullKeys = new Set<number>()
  /** Outer-rim columns evicted by `reclaimPaged`; kept on cooldown in `holdOff` and woken only on box shift with headroom or expiry (#543). */
  private evictedKeys = new Set<number>()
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
      const line = this.pagedLine
      this.paged.edit(e, {
        request: hooks?.request ?? {}, cancel: hooks?.cancel, onPredicted: hooks?.onPredicted, fleeting: hooks?.fleeting,
        receive: reply => {
          // A portal can carry the writer to a preview. The edits follow
          // its buffers, but effects never fire in another realm.
          if (this.pagedLine === line) hooks?.receive(reply)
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
    if (holdsFiner(e.words)) this.finer()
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
    this.protectColumns(e.box)
    if (this.editsBytes > this.maxEditsBytes) this.pruneEdits(e)
  }
  /** Told when this world first holds finer cells and has turned `bricks` on for itself: whoever draws it makes its shader again. */
  onFine: (() => void) | null = null
  /** Told whenever an L0 sector settles (`editBox` is non-null if rebuilt after edits/blasts, #1560). */
  onSectorReady: ((sx: number, sy: number, sz: number, editBox: readonly [number, number, number, number, number, number] | null) => void) | null = null
  /** Optional listener notified when coarser cascade sectors (L1/L2) arrive or restore (#1768). */
  onCoarseSectorReady: ((level: number, sx: number, sy: number, sz: number) => void) | null = null
  /** This world holds finer cells: the switch goes on, if it was left to (`bricksLater`) and is not yet. */
  private finer() {
    const later = this.options.bricksLater
    if (!later || this.options.bricks) return
    this.options.bricks = true; this.options.fineSun = later.fineSun
    this.onFine?.()
  }

  /**
   * This becomes another world (#264): everything done to this one is forgotten, and `edits` (what was done to the
   * other, in order) are what has been done.
   * Returns what was forgotten.
   */
  swap(edits: readonly Edit[]): readonly Edit[] {
    const old = this.edits
    this.arrivals.fill(0)
    this.fadeUntil = 1
    this.breadcrumbs.clear()
    this.edits = []
    this.editSeqs = []
    this.editSeq = 0
    this.retiredEdits = 0
    this.editsBytes = 0
    this.transientEdits.clear()
    this.transientBytes = 0
    this.prunedEditFocus = null
    this.reach = []
    this.failTries.clear()
    this.holdOff.clear()
    this.lackingCols.clear()
    this.poolFullKeys.clear()
    this.evictedKeys.clear()
    if (this.paged && (old.length || this.paged.pendingEdits)) this.resetPages()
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
    this.arrivals.fill(0)
    other.arrivals.fill(0)
    this.fadeUntil = 1
    other.fadeUntil = 1
    this.breadcrumbs.clear()
    other.breadcrumbs.clear()
    this.centerBias.reset()
    other.centerBias.reset()
    this.eyeTracker.reset()
    other.eyeTracker.reset()
    this.lastUpdateAt = NaN
    other.lastUpdateAt = NaN
    this.flush()
    other.flush()
    // The eye projection belongs to the outgoing writer's revision
    // sequence. Portal adoption will seed queries for the incoming realm.
    if (this.paged || other.paged) {
      this.onPagePatch?.(null)
      other.onPagePatch?.(null)
      this.onPredictionRollback?.(0)
      other.onPredictionRollback?.(0)
    }
    // Pool buffers travel through the portal, their makers do not. A preview
    // can predate a live reload, even when both realms now announce one build.
    const sameCore = !this.coreReverted && !other.coreReverted
      && (this.coreModule ?? this.core) === (other.coreModule ?? other.core) && this.furnitureAsCells === other.furnitureAsCells
    for (const key of ['levels', 'levelOffsets', 'fadeOffset', 'paged', 'pagedLine', 'poolBuffer', 'poolCapacity', 'topBuffer', 'edits', 'editSeqs', 'editSeq', 'retiredEdits', 'editsBytes', 'transientEdits', 'transientBytes', 'prunedEditFocus', 'reach'] as const) { const mine = this[key]; (this as Record<string, unknown>)[key] = other[key]; (other as unknown as Record<string, unknown>)[key] = mine }
    const poolWords = this.stats.poolWords; this.stats.poolWords = other.stats.poolWords; other.stats.poolWords = poolWords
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
      world.plan = true
      world.moved = world.levels.map((l) => l.index)
      world.movedShifts.length = 0
    }
  }

  /** Paged worlds own a single live WASM authority; reload the page to swap `core.wasm`. */
  recore(_url: string, _module?: WebAssembly.Module): never {
    throw new Error('Reload the page to replace the paged world core')
  }

  /** The page cannot draw the street's lamps, signs and poles after all (#1450): their cells are put in the picture, and every sector is made again with them. */
  showFurnitureCells() {
    if (this.furnitureAsCells) return
    this.furnitureAsCells = true
    this.dropPendingTakes()
    this.arrivals.fill(0)
    this.fadeUntil = 1
    this.jobs.newBuild()
    for (const w of this.workers) w.worker.postMessage({ furnitureAsCells: true })
    this.invalidateCoreSectors()
  }

  /** Applies an updated place rules pack in-place across all makers and the paged writer, then invalidates resident sectors so buildings regenerate without a page reload. */
  reloadRules(bytes: Uint8Array) {
    this.dropPendingTakes()
    this.arrivals.fill(0)
    this.fadeUntil = 1
    this.jobs.newBuild()
    for (const w of this.workers) {
      const copy = bytes.slice()
      w.worker.postMessage({ rules: copy.buffer }, [copy.buffer])
    }
    this.paged?.reloadRules(bytes)
    this.invalidateCoreSectors()
  }

  /** True once invalidated near-camera sectors (L0/L1) and pending paged uploads have finished regenerating. */
  rulesSettled(): boolean {
    if (this.pendingTakeCount > 0) return false
    if ((this.paged?.stats.pending ?? 0) > 0) return false
    const upto = Math.min(2, this.levels.length)
    for (let li = 0; li < upto; li++) {
      const st = this.levels[li].state
      for (let i = 0; i < st.length; i++) {
        if (st[i] === STALE || st[i] === STALE_FLYING) return false
      }
    }
    return true
  }

  private invalidateCoreSectors() { invalidateCoreSectorsOp(this.host) }

  private openPages(replayPodium = false) {
    const o = this.options
    const pages = new BrickPages(o.pagedCore!, o.poolWords, this.levels, {
      furniture: this.furnitureAsCells || !FURNITURE_ON, podium: this.podium, fine: !!o.bricks || !!o.bricksLater, houseQuarters: o.houseQuarters,
      treeMesh: BAY_ON && TREE_MESH_ON,
      fittings: BAY_ON && FITTINGS_ON,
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
  }

  private resetPages(replayPodium = false) {
    this.closePages()
    this.dropPendingTakes()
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
    protectColumnsOp(this.host, box)
  }

  private readonly pageHooks: PageHooks = {
    floor: tile => this.onFloor?.(tile),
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
    failed: (fault, after) => {
      // A write carried once already is cancelled on the next fault; say so.
      const message = after?.dropped ? `${fault} (${after.dropped} carried write${after.dropped > 1 ? 's' : ''} dropped)` : fault
      this.stats.crashed++
      this.stats.lastFailure = { cause: 'failed', message, level: 0, sx: 0, sz: 0 }
      // Open the world again from its committed log instead of leaving an
      // empty city (#1658/#1924), then send the carried writes (they already
      // happened elsewhere) in their order. The player's unanswered rockets
      // were cancelled, so none lands late. Unless it keeps failing: three
      // in the window, or three worlds in a row that never answered.
      const carried = after?.carried ?? []
      this.pagedBarren = after && !after.answered ? this.pagedBarren + 1 : 0
      const now = performance.now()
      this.pagedRecoveries = this.pagedRecoveries.filter(t => now - t < World.PAGED_RECOVERY_WINDOW_MS)
      if (this.pagedRecoveries.length < World.PAGED_RECOVERY_LIMIT && this.pagedBarren < World.PAGED_RECOVERY_LIMIT) {
        this.pagedRecoveries.push(now)
        this.pagedRecovered++
        this.resetPages(true)
        for (const { edit, hooks } of carried) this.paged!.edit(edit, hooks)
        console.warn('Paged world opened again after:', message)
        this.onPagedEvent?.({ kind: 'reopened', reason: message, recovered: this.pagedRecovered })
        return
      }
      for (const { hooks } of carried) hooks.cancel?.()
      console.error('Paged world halted. Reload the page.', message)
      this.onPagedEvent?.({ kind: 'halted', reason: message, recovered: this.pagedRecovered })
    },
    stalled: health => {
      this.onPagedEvent?.({ kind: 'stalled', reason: `A write waited ${Math.round(health.stallMs)} ms`, recovered: this.pagedRecovered, health })
    },
  }

  /** The paged world's state for a report (`diagnostics.paged`), or null without one. */
  pagedHealth(): (PagedHealth & { pendingTakes: number; recovered: number }) | null {
    if (!this.paged) return null
    return { ...this.paged.health, pendingTakes: this.pendingTakeCount, recovered: this.pagedRecovered }
  }

  /** Switches all sector-making workers into or out of pure Studio Podium mode (#630). */
  setPodium(on: boolean) { setPodiumOp(this.host, on) }

  /** Whether column `(sx, sz)` lies inside `level`'s current horizontal box (with optional 1-column hysteresis margin). */
  private inBoxXZ(level: Level, sx: number, sz: number, margin = 1): boolean {
    const o = level.origin, g = level.grid
    if (Number.isNaN(o[0])) return false
    return sx >= o[0] - margin && sx < o[0] + g[0] + margin && sz >= o[2] - margin && sz < o[2] + g[2] + margin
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

  private retirePageGroup(id: number, box: Edit['box'], transient?: TransientEditGroup) {
    if (!this.paged) return
    const line = this.pagedLine
    const hooks = this.onPageRetire?.(id, transient)
    this.paged.edit({ words: new Int32Array(), box }, {
      request: { ...hooks?.request, retire: id },
      receive: reply => { if (this.pagedLine === line) hooks?.receive(reply) },
    })
  }

  /** Called after a whole solver group is applied, or when focus moves. */
  pruneTransientEdits() { pruneTransientEditsOp(this.host) }

  /** Compacts `RETIRED_EDIT` tombstones out of `this.edits` and remaps `transientEdits` indices so `w_edits` stays bounded (#544). */
  private compactRetiredEdits() { compactRetiredEditsOp(this.host) }

  /** Enforces `maxEditsBytes` on phone tier by retiring oldest distant `Runs`/`Rows` edits (#544). */
  private pruneEdits(newest?: Edit) { pruneEditsOp(this.host, newest) }

  /** Live edits overlapping column `(sx, sz)` of the finest box, in log order (kept for tools-api.ts / tests). */
  reaching(sx: number, sz: number): readonly Edit[] { return reachingOp(this.host, sx, sz) }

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

  /** Drains queued systemic physics & chemistry events from a worker core (#601). */
  drainPillarEvents(): Promise<DrainedPillarEvents> { return drainPillarEventsOp(this.runPillarsBound) }
  addCableSpan(spec: CableChainPartSpec): Promise<number> { return addCableSpanOp(this.runPillarsBound, spec) }
  severCablesAt(pos: readonly [number, number, number], radius: number): Promise<{ severed: number; snaps: CableSnapRecord[] }> { return severCablesAtOp(this.runPillarsBound, pos, radius) }
  addThruster(spec: ThrusterPartSpec): Promise<number> { return addThrusterOp(this.runPillarsBound, spec) }
  setThrusterThrottle(id: number, throttle: number): Promise<boolean> { return setThrusterThrottleOp(this.runPillarsBound, id, throttle) }
  addLiveWire(pos: readonly [number, number, number], voltage: number, radius: number): Promise<number> { return addLiveWireOp(this.runPillarsBound, pos, voltage, radius) }
  updateLiveWire(id: number, pos: readonly [number, number, number], active: boolean): Promise<boolean> { return updateLiveWireOp(this.runPillarsBound, id, pos, active) }
  removeLiveWire(id: number): Promise<boolean> { return removeLiveWireOp(this.runPillarsBound, id) }
  extinguishFireCoupled(rainIntensity?: number): Promise<{ extinguished: number; steam: SteamEventRecord[] }> { return extinguishFireCoupledOp(this.runPillarsBound, rainIntensity) }
  queryUpdraft(pos: readonly [number, number, number]): Promise<[number, number, number]> { return queryUpdraftOp(this.runPillarsBound, pos) }
  analyzeStructuralStress(low: readonly [number, number, number], size: readonly [number, number, number]): Promise<{ maxStress: number; creaks: StressCreakRecord[] }> { return analyzeStructuralStressOp(this.runPillarsBound, low, size) }
  triggerPancakeCrush(at: readonly [number, number, number], massKg: number, speed: number, radius: number): Promise<{ stages: number; pancakes: PancakeEventRecord[] }> { return triggerPancakeCrushOp(this.runPillarsBound, at, massKg, speed, radius) }
  ragdollEnableReflexes(id: number): Promise<boolean> { return ragdollEnableReflexesOp(this.runPillarsBound, id) }
  ragdollBlastCover(id: number, blastPos: readonly [number, number, number], intensity: number): Promise<boolean> { return ragdollBlastCoverOp(this.runPillarsBound, id, blastPos, intensity) }
  ragdollTryGrab(id: number, handBone: number, anchorPos: readonly [number, number, number]): Promise<boolean> { return ragdollTryGrabOp(this.runPillarsBound, id, handBone, anchorPos) }
  ragdollReleaseGrab(id: number, handBone: number): Promise<boolean> { return ragdollReleaseGrabOp(this.runPillarsBound, id, handBone) }
  ragdollActiveReflex(id: number): Promise<number> { return ragdollActiveReflexOp(this.runPillarsBound, id) }
  sampleSight(from: readonly [number, number, number], to: readonly [number, number, number], luminance: number): Promise<SightSampleRecord> { return sampleSightOp(this.runPillarsBound, from, to, luminance) }
  findLiveCover(observer: readonly [number, number, number], threat: readonly [number, number, number], radius: number): Promise<EqsCandidateRecord[]> { return findLiveCoverOp(this.runPillarsBound, observer, threat, radius) }

  /** A snapshot has no active shop owners. The streamer rebuilds its generated rows on demand. */
  editsFromSnapshot(edits: readonly Edit[]): readonly Edit[] {
    return this.onRetireWalkIns ? edits.filter(e => !e.walkInShell) : edits
  }

  /** Everything done to the world so far, in order. */
  done(): readonly Edit[] { return this.edits }
  /** Monotonic edit sequence counter (never shrinks when retired transient edits compact, #544). */
  get editCount(): number { return this.editSeq }
  /** A streamed shop needs its handle immediately. */
  get submittedEditCount(): number { return this.editSeq + (this.paged?.unconfirmed ?? 0) }
  /** Live edits added strictly after `seq`. */
  editsSince(seq: number): readonly Edit[] { return editsSinceOp(this.host, seq) }
  /** Rebuild a shell around surviving edits. */
  recoverWalkIn(shell: Edit, firstSequence: number, covers?: number[], keepLiveCuts = false): Edit | null {
    return recoverWalkInOp(this.host, shell, firstSequence, covers, keepLiveCuts)
  }
  /** Only protect repairs newer than the edit position that produced this answer. */
  uncoveredDisplayCut(cut: Edit, through: number | undefined): Edit | null {
    return uncoveredDisplayCutOp(this.host, cut, through)
  }
  /** Whether the non-transient edit pushed at monotonic sequence `seq` still holds live cells (`words.length > 2`). */
  hasLiveEdit(seq: number): boolean {
    if (seq > this.editSeq) return seq <= this.submittedEditCount
    return (this.edits[editIndexOp(this.host, seq)]?.words.length ?? 0) > 2
  }
  editAt(seq: number): Edit | undefined { return this.edits[editIndexOp(this.host, seq)] }
  /** Release both parts together, after the mover has committed any outstanding support checks. */
  retireWalkIns(seqs: readonly number[]): boolean { return retireWalkInsOp(this.host, seqs) }

  /** Empties a slot: its tree's words go back to the pool once the box no longer points at them, and it is MISSING. */
  private release(level: Level, slot: number) {
    this.dropTree(level, slot)
    level.vacate(slot)
  }

  /** Detaches a slot's paged root from the arena. The slot's state and what the shader reads are the caller's. */
  private dropTree(level: Level, slot: number) {
    this.paged?.drop(level, slot)
    level.at[slot] = -1
    level.size[slot] = 0
  }

  /** Every slot waiting on one of the asks `ids` (a maker let go) is wanted again; the plan asks it of another. */
  private abandonAsks(ids: ReadonlySet<number>) { abandonAsksOp(this.host, ids) }
  /** Lets every maker go at once, with nothing it owed left hanging (#1685). */
  private dismissMakers(reason: string) { dismissMakersOp(this.host, reason) }

  /** True if column `(levelIndex, sx, sz)` is inside the 10-15 s breadcrumb hysteresis window (#1617). */
  isBreadcrumbColumn(levelIndex: number, sx: number, sz: number, now = performance.now()): boolean {
    return this.breadcrumbs.has(columnKey(levelIndex, sx, sz), now)
  }

  /** Tags traversed L0..L2 columns and Bay tiles so a sudden 180-deg J-turn reuses hot Bay tiles (#1617). */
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
  /** True when a coarse column `>= farFrom` must stay populated as an `UNREADY` / high-altitude fallback (#3200). */
  private inFarGuard(level: number, x0: number, z0: number, x1: number, z1: number): boolean {
    return inFarGuard(level, this.levels.length, this.farFrom, this.farReachCells, this.fineScale, this.lastEye, x0, z0, x1, z1)
  }

  /**
   * Vacates previously `farCovered`-skipped (`provisional === 1`) coarse columns as the eye enters their guard
   * radius so they immediately become `UNREADY` (falling through to coarser geometry instead of fake empty air `0`)
   * and queue for baking before `farFrom - 1` shifts into them (#3200).
   */
  private wakeFarGuard(ex: number, ez: number): void {
    if (!(this.farReachCells > 0) || !this.farCovered || this.farFrom >= this.levels.length) return
    const f = this.fineScale
    const guard = farGuardRadiusCells(this.farReachCells, this.farFrom, f)
    const eyeX = ex / f, eyeZ = ez / f
    const guardSq = guard * guard
    for (let li = this.farFrom; li < this.levels.length; li++) {
      const level = this.levels[li]
      const g = level.grid, o = level.origin
      if (Number.isNaN(o[0]) || Number.isNaN(o[1]) || Number.isNaN(o[2])) continue
      const size = SIDE << li
      const isCoarsest = li === this.levels.length - 1
      const sx0 = isCoarsest ? o[0] : Math.max(o[0], Math.floor(((eyeX - guard) * f) / size))
      const sx1 = isCoarsest ? o[0] + g[0] - 1 : Math.min(o[0] + g[0] - 1, Math.floor(((eyeX + guard) * f) / size))
      const sz0 = isCoarsest ? o[2] : Math.max(o[2], Math.floor(((eyeZ - guard) * f) / size))
      const sz1 = isCoarsest ? o[2] + g[2] - 1 : Math.min(o[2] + g[2] - 1, Math.floor(((eyeZ + guard) * f) / size))
      let woke = false
      for (let sz = sz0; sz <= sz1; sz++) {
        const colZ0 = Math.floor((sz * size) / f), colZ1 = Math.ceil(((sz + 1) * size) / f)
        const dz = eyeZ < colZ0 ? colZ0 - eyeZ : eyeZ > colZ1 ? eyeZ - colZ1 : 0
        for (let sx = sx0; sx <= sx1; sx++) {
          const colX0 = Math.floor((sx * size) / f), colX1 = Math.ceil(((sx + 1) * size) / f)
          if (!isCoarsest) {
            const dx = eyeX < colX0 ? colX0 - eyeX : eyeX > colX1 ? eyeX - colX1 : 0
            if (dx * dx + dz * dz > guardSq) continue
          }
          if (this.unseen?.(colX0, colZ0, colX1, colZ1)) continue
          for (let sy = o[1]; sy < o[1] + g[1]; sy++) {
            const slot = level.slot(sx, sy, sz)
            if ((level.state[slot] === READY || level.state[slot] === STALE) && level.provisional[slot] === 1) {
              if (level.at[slot] >= 0) this.dropTree(level, slot)
              level.vacate(slot)
              woke = true
            }
          }
        }
      }
      if (woke) {
        level.dirty = true
        level.statsDirty = true
        this.plan = true
      }
    }
  }

  private isNearL0Ring(levelIndex: number, sx: number, sz: number): boolean {
    if (levelIndex !== 0 || !this.lastEye) return false
    const cx = (sx + 0.5) * SIDE, cz = (sz + 0.5) * SIDE
    const dx = cx - this.lastEye[0], dz = cz - this.lastEye[2]
    const rad = this.streamHint ? 140 : 280
    return dx * dx + dz * dz <= rad * rad
  }

  /** Whether column `(sx, sz)` of `level` is in view from `eye` now (#1737). */
  private columnInViewFrom(level: Level, sx: number, sz: number, eye: readonly [number, number, number]): boolean {
    return columnInViewFromOp(this.host, level, sx, sz, eye)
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
  update(eye: readonly [number, number, number], deferPagedSend = false) {
    const now = performance.now()
    const timed = streamOn(), t0 = timed ? now : 0
    this.answerSendsThisFrame = 0
    this.frameUploadBytes = 0
    this.pagedReclaims = 0
    this.moved.length = 0
    this.movedShifts.length = 0
    const ex = eye[0], ey = eye[1], ez = eye[2]
    const prevEye = this.lastEye
    if (prevEye && Number.isFinite(this.lastUpdateAt)) {
      const dtMs = now - this.lastUpdateAt
      const horizJump = Math.hypot(ex - prevEye[0], ez - prevEye[2])
      const vertJump = Math.abs(ey - prevEye[1])
      // Match createVelocityTracker's gap/speed teleport thresholds (perf-mode.ts: 500 ms, 400 m/s = 4000 cells/s)
      // so centerBias never retains stale forward offset after an unannounced jump (#2580).
      const horizTeleport = dtMs >= 1 ? horizJump / (dtMs * 0.001) > 4000 : horizJump > 100
      if (dtMs > 500 || horizTeleport || vertJump > 100) {
        this.centerBias.reset()
        this.eyeTracker.reset()
      }
    }
    this.lastUpdateAt = now
    this.lastEye = [ex, ey, ez]
    const v = this.eyeTracker.update(ex, ez, now)
    if (this.leadAsks) { const ahead = lookahead(v[0], v[1], this.leadParams); this.leadX = ahead.dx; this.leadZ = ahead.dz } else { this.leadX = 0; this.leadZ = 0 }
    // Asymmetric velocity-biased clipmap centering (#1617): smoothly shifts L0..L1 box origin forward
    // by ~25-30% along heading at speed (+50-60% forward L0 reach, 20-25% behind) and smoothly
    // re-centers to 50/50 under hard braking, low speed, or turn-burst J-turns.
    const bias = this.centerBias.update(v[0], v[1], now, this.centerBiasEnabled, this.turnBurstActive || !!this.streamHint?.braking)
    this.isDrivingFast = bias.speedMps >= 10
    const express = !this.compactL0Enabled && this.hasFrustum && this.leadAsks && bias.speedMps >= 25
    if (express !== this.express) { this.express = express; this.plan = true }
    this.recordEyeBreadcrumbs(ex, ez, now)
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
        // forward bias so all four edges stay > 20 m from the eye (20.35-28.8 m walking with deadband,
        // 22.4-28.8 m at speed, outside the 20 m audit radius) and braking, cornering, or dismounting
        // never drops columns inside 20 m (#1659, #2580).
        const deadband = this.isDrivingFast || this.streamHint ? 0 : COMPACT_ORIGIN_DEADBAND
        ox = originWithHysteresis(ex / size, o[0], g[0], deadband)
        oz = originWithHysteresis(ez / size, o[2], g[2], deadband)
      } else {
        if (this.streamHint && level.index <= 2 && g[0] >= 12 && g[2] >= 12) {
          // Keep L0 (>= 40 m all sides on 16-wide), L1 (>= 121.6 m on 20-wide) and L2 (>= 140.8 m on 12-wide)
          // centred on the nearest sector boundary so sudden 180-deg J-turns and braking never expose
          // < 40 m L0 reach or < 100 m L1/L2 skirts (#1654).
          ox = Math.round(ex / size) - (g[0] >> 1)
          oz = Math.round(ez / size) - (g[2] >> 1)
          // One extra L0 column gives a fast drive another 6.4 m to
          // finish the road while preserving at least 41.6 m behind.
          if (this.express && !level.index && g[0] >= 16 && g[2] >= 16) {
            ox += Math.sign(this.biasOffScratch[0])
            oz += Math.sign(this.biasOffScratch[1])
          }
        } else {
          // Small axes (4-wide or <= 8-wide L0) use consistent Math.round centering across fast,
          // hinted, and walking branches so crossing 10 m/s or toggling streamHint never oscillates
          // on fixed orthogonal axes, while coarse/standard grids preserve floor centering at speed (#2580).
          const smallX = g[0] <= 4 || (level.index === 0 && g[0] <= 8)
          const smallZ = g[2] <= 4 || (level.index === 0 && g[2] <= 8)
          if (this.isDrivingFast || this.streamHint) {
            ox = (smallX ? Math.round(ex / size) : Math.floor(ex / size)) - (g[0] >> 1) + this.biasOffScratch[0]
            oz = (smallZ ? Math.round(ez / size) : Math.floor(ez / size)) - (g[2] >> 1) + this.biasOffScratch[1]
          } else {
            // Walking / low-speed unhinted branch (#2580): ignore residual driving velocity bias so braking
            // to a stop re-centers monotonically around the eye without bouncing, and keep a symmetric deadband.
            ox = originWithHysteresis(ex / size, o[0], g[0], smallX ? COMPACT_ORIGIN_DEADBAND : WALK_ORIGIN_DEADBAND)
            oz = originWithHysteresis(ez / size, o[2], g[2], smallZ ? COMPACT_ORIGIN_DEADBAND : WALK_ORIGIN_DEADBAND)
          }
        }
      }
      let oy: number
      if (this.streamHint && Number.isFinite(o[1])) {
        // Vertical hysteresis (#1654): on hilly SF streets, keep `o[1]` steady while the eye remains
        // inside the vertical box with at least 1 sector margin above and below, and step by 1 sector
        // at a time on gradual hills so crossing a 6.4 m step never evicts half the box at once.
        const defaultOy = Math.floor(ey / size) - (g[1] >> 1)
        const eyeSy = Math.floor(ey / size)
        if (eyeSy >= o[1] + 1 && eyeSy <= o[1] + g[1] - 2) oy = o[1]
        else if (Math.abs(defaultOy - o[1]) <= g[1] >> 1) oy = o[1] + Math.sign(defaultOy - o[1])
        else oy = defaultOy
      } else if (this.streamHint) {
        oy = Math.floor(ey / size) - (g[1] >> 1)
      } else {
        // Walking / unhinted vertical hysteresis (#2580): symmetric deadband keeps >= 19.2 m (3 sectors)
        // above and below on 8-high boxes while preventing repeated full-slice rebuilds across 6.4 m stair seams.
        oy = originWithHysteresis(ey / size, o[1], g[1], g[1] <= 4 ? COMPACT_ORIGIN_DEADBAND : WALK_ORIGIN_DEADBAND)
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
      // Each slot now belongs to one sector of the new box: release slots whose key changed.
      for (let wy = 0; wy < g[1]; wy++) for (let wz = 0; wz < g[2]; wz++) for (let wx = 0; wx < g[0]; wx++) {
        const slot = wx + g[0] * (wz + g[2] * wy)
        const sx = ox + mod(wx - ox, g[0]), sy = oy + mod(wy - oy, g[1]), sz = oz + mod(wz - oz, g[2])
        const k = slot * 3
        const oldSx = level.key[k], oldSy = level.key[k + 1], oldSz = level.key[k + 2]
        if (oldSx === sx && oldSy === sy && oldSz === sz && level.state[slot] !== MISSING) continue
        if (this.paged && level.at[slot] >= 0 && this.poolFullKeys.size) this.wakePoolFull()
        this.release(level, slot)
        level.key[k] = sx; level.key[k + 1] = sy; level.key[k + 2] = sz
      }
    }
    this.wakeFarGuard(ex, ez)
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
        if ((this.paged?.words ?? 0) < this.poolCapacity * 0.85) {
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
    checkMakerWatchdogOp(this.host, now)
    if ((this.express || this.road.size) && this.plan) this.replan(eye)
    if (this.paged) {
      this.paged.road = this.road
      this.paged.eyeY = Math.floor(ey / SIDE)
      this.paged.eyeXZ = [Math.round(ex), Math.round(ez)]
    }
    const hadPending = this.pendingTakeHead < this.pendingTakes.length
    if (hadPending) this.drainPendingTakes()
    const t1 = timed ? performance.now() : 0
    if (this.plan || (this.moreAsks && this.asks.length <= (this.road.size ? 48 : 16))) this.replan(eye)
    if (this.asks.length) this.wake()
    const t2 = timed ? performance.now() : 0
    this.send()
    const t3 = timed ? performance.now() : 0
    this.flush(deferPagedSend)
    this.refreshEyeBounds(ex, ey, ez)
    if (timed) {
      streamUpdate(t1 - t0, t2 - t1, t3 - t2, performance.now() - t3, 0, 0)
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
    this.arrivals.fill(0)
    this.fadeUntil = 1
  }
  /** Hires the makers again after they rested: what they held is fetched again from the page's held tiles. */
  private wake() {
    if (!this.resting) return
    if (this.options.pagedCore && !this.paged) {
      this.paged = this.openPages()
    }
    this.resting = false
    this.resizePoolBuffer(this.options.poolWords)
    for (let i = 0; i < this.options.workers; i++) this.workers.push(this.hire())
  }

  /** Releases SF city sector GPU buffers, resident paged brick pool memory, and maker Web Workers for Studio (#1367). */
  releaseForStudio(): void { releaseForStudioOp(this.host) }

  /** Restores the paged brick pool buffer and maker workers after returning from Studio (#1367). */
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

  /** Terminates all maker workers and destroys GPU brick/box buffers on teardown or `device.lost` (#1495). */
  destroy(): void { destroyWorldOp(this.host) }

  /** Called when `poolBuffer` is replaced (`releaseForStudio`/`wake`): whoever binds it binds it again (march.ts `rebind`). */
  onPoolBuffer: (() => void) | null = null
  private resizePoolBuffer(words: number) {
    const MIB = 1 << 18
    words = Math.ceil(Math.max(words, 64) / MIB) * MIB
    const old = this.poolBuffer
    if (words * 4 === old.size) return
    const next = this.device.createBuffer({ label: 'trees', size: words * 4, usage: old.usage })
    old.destroy()
    this.poolBuffer = next
    this.poolCapacity = Math.max(0, words - 64)
    this.stats.poolWords = words
    this.onPoolBuffer?.()
  }

  /** The columns made without a tile they need, whose time has come: made again, unless something else has been. */
  private retry() { retryAgainOp(this.host) }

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

  /** Whether column `(sx, sz)` in `level` lies inside the active camera frustum. */
  private columnInFrustum(level: Level, sx: number, sz: number): boolean {
    return columnInFrustumOp(this.host, level, sx, sz)
  }

  private frustumHalfBox(level: Level): [number, number, number, number] {
    return frustumHalfBoxOp(this.host, level)
  }

  /** Readiness of the inner half-box across `levels`, scoped to the opening camera frustum's forward AABB when active (#840). */
  frustumProgress(levels: readonly Level[]): { ready: number; total: number; share: number; done: boolean } {
    return frustumProgressOp(this.host, levels)
  }

  /** Readiness of all L0/L1/L2 (and optional L3 `< farFrom`) sectors within `radiusCells` of `center` (#1611). */
  spawnRadiusProgress(
    center: readonly [number, number, number],
    radiusCells: number,
    levels?: readonly Level[],
    corridor?: { readonly to: readonly [number, number]; readonly halfWidthCells: number } | null,
  ): { readonly ready: number; readonly total: number; readonly share: number; readonly done: boolean } {
    return spawnRadiusProgressOp(this, center, radiusCells, levels, corridor)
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

  /** Whether every voxel sector intersecting world-cell AABB `[x0, y0, z0, x1, y1, z1]` (exclusive max) at `levelIndex` is authoritatively resident (non-provisional, matching `paged/mutation.rs`, #2120). */
  isBoxReady(levelIndex: number, box: readonly [number, number, number, number, number, number]): boolean {
    const level = this.levels[levelIndex]
    if (!level || !Number.isFinite(level.origin[0])) return false
    if (box[3] <= box[0] || box[4] <= box[1] || box[5] <= box[2]) return false
    const f = this.fineScale
    const size = SIDE << level.index
    const sx0 = Math.floor((box[0] * f) / size)
    const sx1 = Math.floor((box[3] * f - 1) / size)
    const sy0 = Math.floor((box[1] * f) / size)
    const sy1 = Math.floor((box[4] * f - 1) / size)
    const sz0 = Math.floor((box[2] * f) / size)
    const sz1 = Math.floor((box[5] * f - 1) / size)
    for (let sy = sy0; sy <= sy1; sy++) {
      for (let sz = sz0; sz <= sz1; sz++) {
        for (let sx = sx0; sx <= sx1; sx++) {
          if (!level.holds(sx, sy, sz)) return false
          const slot = level.slot(sx, sy, sz)
          const st = level.state[slot]
          if ((st !== READY && st !== STALE && st !== STALE_FLYING) || level.provisional[slot] !== 0) return false
        }
      }
    }
    return true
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
    this.lastUpdateAt = NaN
    this.centerBias.reset()
    this.eyeTracker.reset()
  }

  /** Resets the near-frustum lateness counter and starts a fresh grace window (used at drive start in checks, #1613). */
  resetLateAudit(graceMs = 1500): void {
    this.stats.lateSectorInFrustum = 0
    this.noteTeleport(graceMs)
  }

  /** Audits near-frustum L0 columns ahead of the eye after `seen.near` and outside teleport grace (#1613). */
  auditFrustumLateness(eye: readonly [number, number, number], maxDistCells = 200): number {
    return auditFrustumLatenessOp(this.host, eye, maxDistCells)
  }

  /** Lists what to ask for, nearest first within each box, the changed before the new. */
  private replan(eye: readonly [number, number, number]) {
    this.moreAsks = replanOp(this.host, eye)
  }

  private send() {
    for (const w of this.workers) this.sendTo(w, 2)
  }

  private sendTo(w: Maker, maxPerCall: number): number { return sendToOp(this.host, w, maxPerCall) }
  private postColumn(w: Maker, ask: ColumnAsk, level: Level, id: number): boolean { return postColumnOp(this.host, w, ask, level, id) }

  /** How far ahead of the eye (as of the last `update`) box `level` is whole across the road, cells. */
  wholeAhead(level: number, hx: number, hz: number, side = 80): number {
    return wholeAheadOp(this.levels, this.lastEye, level, hx, hz, side)
  }

  private reclaimPaged(incoming?: Level, slot = 0): boolean | 'defer' {
    return reclaimPagedOp(this.host, incoming, slot)
  }

  /** A worker's answer: keep each sector that is still wanted. */
  /** What the last `take` wrote to the pool (words), put out of it and flushed, for stream-probe.ts. */
  private tookWords = 0
  private tookEvicts = 0
  private tookFlushes = 0
  /** Applies one worker column answer, releasing its transferred ArrayBuffers and logging stream timing. */
  private applyAnswer(msg: Answer, began: number) {
    let wordsTransferred = false
    try {
      wordsTransferred = this.take(msg)
    } finally {
      if (!wordsTransferred) releaseBuffer(msg.words?.buffer)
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
      if (this.road.size) {
        for (let i = write; i < len; i++) {
          const msg = this.pendingTakes[i]
          const rank = !msg.level ? this.road.get(columnKey(0, msg.sx, msg.sz)) : undefined
          if (rank === undefined) continue
          this.pendingTakes[i] = this.pendingTakes[write]
          let j = write++
          while (j > this.pendingTakeHead) {
            const prev = this.pendingTakes[j - 1]
            if (this.road.get(columnKey(0, prev.sx, prev.sz))! <= rank) break
            this.pendingTakes[j--] = prev
          }
          this.pendingTakes[j] = msg
        }
      }
      for (let i = write; i < len; i++) {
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

  private take(answer: Answer): boolean { return takeAnswerOp(this.host, answer) }

  /** Writes each changed box to the GPU and works out how much of it is whole. */
  flush(deferPagedSend = false) { flushWorldOp(this.host, deferPagedSend) }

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
  private roofs(level: Level, full = true) {
    const [gx, gy, gz] = level.grid, slots = gx * gy * gz, columns = slots + (slots / 64) * 2, blocks = columns + gx * gz
    const NONE = -(1 << 30), roofs = new Int32Array(level.top.buffer, columns * 4, gx * gz + (gx * gz) / 16)
    roofs.fill(NONE, gx * gz)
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
        const column = wx + gx * wz
        // Only changed columns need a vertical scan. Reduce the cached
        // heights again so maxima can fall and the eye can cross a quadrant.
        if (full || level.dirtyColumns[column]) {
          let high = NONE, open = false
          for (let wy = 0; wy < gy; wy++) {
            const slot = column + gx * gz * wy
            if (level.state[slot] < READY) open = true
            else if (level.high[slot]) high = Math.max(high, level.key[slot * 3 + 1] * SIDE + level.high[slot])
          }
          level.openColumns[column] = Number(open)
          level.madeHeights[column] = high
          roofs[column] = open ? boxTop : high
        }
        const high = level.madeHeights[column]
        if (level.openColumns[column]) unmade = true
        const block = blocks - columns + (wx >> 2) + (gx >> 2) * (wz >> 2)
        roofs[block] = Math.max(roofs[block], roofs[column])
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
    level.roofEyeSx = eyeSx
    level.roofEyeSz = eyeSz
    level.unmade = unmade
  }

  /**
   * Recomputes eye-relative quadrant roofs (and partial `whole` bounds when not yet whole) from cached
   * `madeHeights` whenever the eye crosses a sector boundary without shifting the toroidal box (#2580).
   */
  private refreshEyeBounds(ex: number, ey: number, ez: number) {
    const NONE = -(1 << 30)
    for (const level of this.levels) {
      const o = level.origin
      if (!Number.isFinite(o[0]) || !level.topOrigin) continue
      const [gx, gy, gz] = level.grid
      const scale = 1 << level.index, size = SIDE * scale
      const eyeSx = Math.max(o[0], Math.min(o[0] + gx - 1, Math.floor(ex / size)))
      const eyeSy = Math.max(o[1], Math.min(o[1] + gy - 1, Math.floor(ey / size)))
      const eyeSz = Math.max(o[2], Math.min(o[2] + gz - 1, Math.floor(ez / size)))
      const xzMoved = eyeSx !== level.roofEyeSx || eyeSz !== level.roofEyeSz
      if (xzMoved) {
        const oxMod = mod(o[0], gx), ozMod = mod(o[2], gz)
        let q0 = NONE, q1 = NONE, q2 = NONE, q3 = NONE
        for (let wz = 0; wz < gz; wz++) {
          let offZ = wz - ozMod
          if (offZ < 0) offZ += gz
          const rz = o[2] + offZ - eyeSz
          const row = gx * wz
          for (let wx = 0; wx < gx; wx++) {
            const high = level.madeHeights[wx + row]
            if (high === NONE) continue
            let offX = wx - oxMod
            if (offX < 0) offX += gx
            const rx = o[0] + offX - eyeSx
            if (rx <= 0 && rz <= 0 && high > q0) q0 = high
            if (rx >= 0 && rz <= 0 && high > q1) q1 = high
            if (rx <= 0 && rz >= 0 && high > q2) q2 = high
            if (rx >= 0 && rz >= 0 && high > q3) q3 = high
          }
        }
        level.roofs[0] = q0 === NONE ? -1e9 : q0 * scale
        level.roofs[1] = q1 === NONE ? -1e9 : q1 * scale
        level.roofs[2] = q2 === NONE ? -1e9 : q2 * scale
        level.roofs[3] = q3 === NONE ? -1e9 : q3 * scale
        level.roofEyeSx = eyeSx
        level.roofEyeSz = eyeSz
      }
      if ((xzMoved || eyeSy !== level.roofEyeSy) && !level.isWhole) {
        this.grow(level)
      }
      level.roofEyeSy = eyeSy
    }
  }

  /** The biggest box round the eye's sector in which every sector is made. */
  private grow(level: Level) {
    growLevelOp(level, this.lastEye)
    const o = level.origin
    if (this.lastEye && Number.isFinite(o[1])) {
      const size = SIDE << level.index
      level.roofEyeSy = Math.max(o[1], Math.min(o[1] + level.grid[1] - 1, Math.floor(this.lastEye[1] / size)))
    }
  }
}
