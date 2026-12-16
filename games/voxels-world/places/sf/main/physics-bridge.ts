// Mover & shadow worker lifecycles, loose-body pose extrapolation (`Went`, `drawAhead`),
// rubble edit clustering (`put`, `change`), per-frame physics stepping (`fallOn`),
// blast/strike helpers, and local player body/arrival (`me`, `settle`, `seated`)
// extracted from `engine/page/main.ts`.
import { DYNAMIC_SBV_DESC_WORDS, SBV_WORD_BODY_ID, SBV_WORD_POOL_ROOT } from '../../../../../engine/page/dynamic-sbv-desc.ts'
import { playerImpactSpeed } from '../../../../../engine/page/damage-events.ts'
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import { BAY, FURNITURE_ON, ON as BAY_ON, STREAM, TIER, TIER_CODE, levels, share, silent } from '../../../../../engine/page/bay.ts'
import type { Cleave } from '../../../../../engine/page/cleave.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { Door } from '../../../../../engine/page/door.ts'
import type { PreparedImpact, ReactionRequest } from '../../../../../engine/page/paged-effects.ts'
import type { PlacedLamp } from '../../../../../engine/page/edit-reactions.ts'
import { DisplayHits, moverEdit, replayEdits, stream } from '../../../../../engine/page/edits.ts'
import { createUpperWindowMaterializer, UPPER_PARALLAX_ON } from '../../../../../engine/page/upper-window.ts'
import type { Edit, TransientEditGroup, ball as ballFn, boxes as boxesFn, clusterBoxes as clusterBoxesFn, rows as rowsFn, splitWideRemovals as splitWideRemovalsFn } from '../../../../../engine/page/edits.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import type { EngineFrame } from '../../../../../engine/page/feature-registry.ts'
import type { PoliceFeature } from '../features/police.ts'
import { HERO_SOOT } from '../../../../../engine/page/hero-constants.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import type { Answer, Ask, DisplayReceipt } from '../../../../../engine/page/mover.ts'
import { paceProbe } from '../../../../../engine/page/pace-probe.ts'
import type { Person } from '../../../../../engine/page/people.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { RagdollLiveController } from '../../../../../engine/page/ragdoll-live.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { Shock } from '../../../../../engine/page/residents.ts'
import type { Rewind } from '../../../../../engine/page/rewind.ts'
import { sampleStruckKind, type AvbdRubble } from '../../../../../engine/page/avbd-rubble.ts'
import type { shots as shotsFn } from '../../../../../engine/page/shots.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import { SHOP_WINDOWS } from '../../../../../engine/page/storefront-layout.ts'
import { STYLE_C } from '../../../../../engine/page/style.ts'
import { noteBusy } from '../../../../../engine/page/stall-blame.ts'
import { HELD, streamHeld, streamOn } from '../../../../../engine/page/stream-probe.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { furniture, type Near } from '../../../../../engine/page/street-furniture.ts'
import type { Told, createToldScratch as createToldScratchFn, extrapolatePose as extrapolatePoseFn, readInto as readIntoFn } from '../../../../../engine/page/told.ts'
import type { Wand } from '../../../../../engine/page/wand.ts'
import { releaseBuffer, retireCoreEdits, supportsDisplayCuts, writeWorldEdit } from '../../../../../engine/page/wasm.ts'
import type { Flowing } from '../../../../../engine/page/water.ts'
import type { rehireDelay as rehireDelayFn } from '../../../../../engine/page/worker-recovery.ts'
import type { World } from '../../../../../engine/page/world.ts'
import type { Report } from '../../../../../engine/probe/tell.ts'
import type { strikePedestrians as strikePedestriansFn } from '../../../../../engine/page/vehicle-pedestrian.ts'
import { M, type Core, type Went } from '../../../../../engine/page/main/types.ts'

declare global { var VW_LANDING: boolean | undefined }

export type { Went } from '../../../../../engine/page/main/types.ts'

export { createPersonShadow } from './person-shadow.ts'
export type { ArrivalState, PersonShadowDeps, PersonShadowController } from './person-shadow.ts'
type V3 = [number, number, number]

const EMPTY_FLAMES = new Float32Array(0)
const livingIdsScratch = new Set<number>()

export interface MoverFailure {
  cause: string
  message: string
  stack?: string
}

export interface FellStats {
  asks: number
  pieces: number
  cells: number
  dust: number
  ms: number
  stepMs: number
  worstMs: number
  steps: number
  worstSteps: number
  tried: number
  most: number
  bursts: number
}

export interface MoverProxy {
  readonly shopWindows: boolean
  postMessage(ask: Ask): void
  onmessage: ((e: MessageEvent<Answer>) => void) | null
  onerror: ((e: ErrorEvent) => void) | null
}

/** Creates double-buffered pose history for a loose body entering `drawAhead` extrapolation (#330). */
export const makeWent = (
  pos: readonly [number, number, number],
  rot: readonly [number, number, number, number],
): Went => ({
  hasFrom: false,
  fromPos: [pos[0], pos[1], pos[2]],
  fromRot: [rot[0], rot[1], rot[2], rot[3]],
  toPos: [pos[0], pos[1], pos[2]],
  toRot: [rot[0], rot[1], rot[2], rot[3]],
  drawPosA: [pos[0], pos[1], pos[2]],
  drawPosB: [pos[0], pos[1], pos[2]],
  drawRotA: [rot[0], rot[1], rot[2], rot[3]],
  drawRotB: [rot[0], rot[1], rot[2], rot[3]],
  flip: false,
  at: 0,
  took: 0,
  step: -1,
})

const writePiecePose = (
  piece: Piece,
  w: Went,
  px: number, py: number, pz: number,
  qx: number, qy: number, qz: number, qw: number,
): void => {
  w.flip = !w.flip
  const dp = w.flip ? w.drawPosA : w.drawPosB
  const dr = w.flip ? w.drawRotA : w.drawRotB
  dp[0] = px; dp[1] = py; dp[2] = pz
  dr[0] = qx; dr[1] = qy; dr[2] = qz; dr[3] = qw
  piece.pos = dp
  piece.rot = dr
}

export interface MoverBridgeDeps {
  readonly onBlast: (at: readonly [number, number, number], radius: number) => void
  readonly onRoadContact: (car: Thing, told: Pick<Told, 'ploughed' | 'struck' | 'broke'>, physicalOnly: boolean) => void
  readonly onCollision: (speed: number, at: readonly number[], inVehicle: boolean) => void
  readonly query: URLSearchParams
  readonly stageWorkbench: boolean
  readonly flying: boolean
  readonly joined: Door | null
  readonly moverBudget: { readonly tier: number; readonly keeps: number; readonly maxBodies: number; readonly maxFires: number }
  readonly core: Pick<Core, 'memory' | 'edits_room' | 'world_edit' | 'world_kind'>
  readonly getInner: () => Core
  readonly nearMain: (core: object, x: number, z: number, velocity?: readonly [number, number], follow?: boolean) => Promise<boolean>
  readonly world: Pick<World, 'paged' | 'onPageRetire' | 'onPredictionRollback' | 'cancelPredictions' | 'edit' | 'stats' | 'setEditFocus' | 'pruneTransientEdits' | 'onRetireTransient' | 'onRetireWalkIns' | 'pendingDisplayHits' | 'editAt' | 'uncoveredDisplayCut' | 'editCount' | 'isSectorReady' | 'isPredictedOpening' | 'streamHint'>
  readonly merge: (edits: readonly Edit[], lod: number, x0: number, x1: number, z0: number, z1: number) => Edit
  readonly farModel: Pick<Far, 'edited' | 'applyEdit' | 'listing' | 'snapshotExclusions'>
  readonly march: Pick<Marcher, 'rain' | 'pick' | 'dynamicSbv' | 'ensureDynamicSbv'>
  readonly staff: Pick<Wand, 'changed'>
  readonly falling: Pick<Pieces, 'add'>
  readonly smoke: Puffs
  readonly debris: Crumbs
  readonly water: Pick<Flowing, 'set' | 'landings'>
  readonly ragdolls: Pick<RagdollLiveController, 'ingestPoses'>
  readonly over: Hud
  readonly pose: Pose
  readonly view: () => View
  readonly engineFrame: Pick<EngineFrame, 'eyeVelocity'>
  readonly deliveryAsked: boolean
  readonly scenarioAsked: string
  readonly directLL: boolean
  readonly afterDissolve: Promise<void>
  readonly getDissolved: () => boolean
  readonly getAhead: () => readonly [number, number, number] | null
  readonly getPodiumActive: () => boolean
  readonly isLost: () => boolean
  readonly getResetInProgress: () => boolean
  readonly getTicking: () => boolean
  readonly setTicking: (v: boolean) => void
  readonly getTickSentAt: () => number
  readonly setTickSentAt: (v: number) => void
  readonly getBodies: () => number
  readonly setBodies: (v: number) => void
  readonly getFlames: () => Float32Array
  readonly setFlames: (v: Float32Array) => void
  readonly getWorldPace: () => number
  readonly getFrameMs: () => number
  readonly getScale: () => number
  readonly post: (stage: string) => Promise<boolean>
  readonly report: Pick<Report, 'notes'> & { hand?: unknown }
  readonly spent: Record<string, number>
  readonly spoiled: Pick<Edit, 'box'>[]
  readonly markGiEditPending: () => void
  readonly trackLampEdit: (edit: Edit) => void
  readonly showLamps: (lamps: PlacedLamp[]) => void
  readonly shocks: Shock[]
  readonly folkClock: { now(): number }
  readonly folkSeen: Map<number, Person>
  readonly off: ReadonlySet<string>
  readonly colours: Float32Array
  readonly stuff: Float32Array
  readonly getAlive: () => Pick<Living, 'things' | 'riding' | 'chunks' | 'heard' | 'where'>
  readonly getMe: () => Pick<Me, 'edit' | 'heard' | 'id' | 'feet'>
  readonly getShadow: () => Worker | null
  readonly loseShadow: (w: Worker | null, reason?: string) => void
  readonly getCleave: () => Cleave | null
  readonly getRewind: () => Pick<Rewind, 'state'> | null
  readonly getRubble: () => Pick<AvbdRubble, 'refresh' | 'floors' | 'applyFloor'> | null
  readonly getPillars: () => Pick<PillarsLoop, 'onBlast'> | null
  readonly getEars: () => ReturnType<typeof rawHearingFn> | null
  readonly getStreetLife: () => Pick<Street, 'raycast' | 'hitCar'> | null
  readonly getPoliceFeat: () => Pick<PoliceFeature, 'onVehicleHit'> | null
  readonly getLocalRagdolls: () => boolean
  readonly getKnockByVehicle: () => (p: Person, impulse: V3) => void
  readonly getTelemetry: () => Pick<Recorder, 'edit' | 'recordInvisibleHit'> | null
  readonly blasted: (at: readonly [number, number, number], radius: number, color?: readonly [number, number, number], prepared?: PreparedImpact) => void
  readonly shots: typeof shotsFn
  readonly createToldScratch: typeof createToldScratchFn
  readonly extrapolatePose: typeof extrapolatePoseFn
  readonly readInto: typeof readIntoFn
  readonly rehireDelay: typeof rehireDelayFn
  readonly ball: typeof ballFn
  readonly boxEdit: typeof boxesFn
  readonly clusterBoxes: typeof clusterBoxesFn
  readonly rows: typeof rowsFn
  readonly splitWideRemovals: typeof splitWideRemovalsFn
  readonly strikePedestrians: typeof strikePedestriansFn
  readonly isShielded?: () => boolean
  /** Phase 4 / Layer 3 (#1774): Fired when settled rubble commits into static world (`fromPagedBmd2` = BMD2 batched stamp). */
  readonly onRubbleSettled?: (box: Edit['box'], fromPagedBmd2: boolean) => void
  /** Phase 4 / Layer 3 (#1774): Fired when a paged `BMD2` rubble commit is refused or cancelled. */
  readonly onRubbleRejected?: (box: Edit['box']) => void
  /** Phase 4 / Layer 3 (#1774): Fired with authoritative Dynamic SBV descriptors after each mover sync. */
  readonly onSbvUpdate?: (descs: Uint32Array, count: number, posF64: Float64Array | undefined) => void
  /** Phase 4 / Layer 3 (#1774): Fired with non-paged loose piece births/moves/settlements for pursuit-breaker tracking. */
  readonly onLoosePiecesStep?: (born: Told['born'], moving: ReadonlyMap<number, Piece>, goneIds: readonly number[]) => void
}

export interface MoverBridge {
  readonly sparks: boolean
  readonly force: number
  readonly far: Link | null
  readonly mover: MoverProxy
  readonly moverWorker: Worker | null
  readonly moverWasmBytes: number
  readonly lastMoverFailure: MoverFailure | null
  moverPatience: number
  moverAge: number
  moverLosses: number
  aheadOn: boolean
  readonly moving: Map<number, Piece>
  readonly went: WeakMap<Piece, Went>
  lying: { piece: Piece; shown: number }[]
  readonly putting: { runs: Int32Array<ArrayBuffer>; box: Edit['box'] }[]
  readonly asked: boolean[]
  heard: number
  waiting: number
  owed: number
  burning: number
  running: boolean
  adopted: boolean
  hangOwed: number
  moverHanging: number
  asleepUnsupported: NonNullable<Answer['asleepUnsupported']> | null
  readonly fell: FellStats
  readonly stale: { answers: number }
  /** Count of collisions against un-uploaded street furniture or L0 sectors (#1613). */
  readonly invisibleHit: number
  readonly wheelsOff: Map<number, number>
  readonly ragdollMade: ((id: number) => void)[]
  readonly cleftWaiters: (() => void)[]
  readonly streaks: ReturnType<typeof shotsFn>
  hue(kind: number): Float32Array
  change(edit: Edit, farToo?: boolean): void | Promise<boolean>
  clearPutting(): void
  put(): void
  drawAhead(now: number): void
  leaning(): number
  fallOn(dt: number): void
  blockIfShielded(): boolean
  blast(radius?: number, spark?: boolean): Promise<{ at: [number, number, number]; t: number; material: number; colour: number } | null>
  strike(at: readonly [number, number, number], radius?: number, spark?: boolean): void
  struck(at: readonly [number, number, number], radius: number, seen?: boolean): void
  breachUpperWindow(wx: number, wy: number, wz: number, radius?: number): boolean | Promise<boolean>
  readonly upperWindows: {
    readonly enabled: boolean
    readonly materializedCount: number
    hasMaterialized(key: string): boolean
    breachAt(wx: number, wy: number, wz: number, radius?: number): boolean | Promise<boolean>
    reset(): void
  }
  /** Phase 4C (#1778): Pre-registers a brick region for O(1) Dynamic SBV detach in `?brickmap=paged` mode, resolving to its `RegionHandle` (0 on failure). */
  registerRegion(spec: NonNullable<Ask['regionRegister']>): Promise<number>
  /** Phase 4C (#1778): Detaches a pre-grouped `RegionHandle` in O(1) into an active Dynamic SBV. */
  detachRegion(spec: NonNullable<Ask['regionDetach']>): void
  /** Phase 4C (#1778): Registers a tagged 20-40 cm breakaway support leg with capped shear impulse (5-12% dip), resolving to its support ID (0 on failure). */
  registerBreakaway(spec: NonNullable<Ask['breakawayRegister']>): Promise<number>
  /** Phase 4C (#1778): Evaluates brick-level 6-face connectivity and load-bearing stress over a 4^3 brick box. */
  checkBrickStructure(spec: NonNullable<Ask['structuralBrickCheck']>): void
  /** Awaits mover collision tile readiness around `(x, z)` cells (and optional forward velocity), returning true when loaded (#1611). */
  waitMoverCollision(x: number, z: number, vel?: readonly [number, number], timeoutMs?: number): Promise<boolean>
  setMoverLost(fn: () => void): void
  /** Buffers incoming mover edits while GPU teardown/reacquisition is in flight so live physics never diverges from terrain (#1495). */
  pauseForRecovery(): void
  /** Rebinds GPU-backed world/render passes onto the replacement device after `device.lost` recovery (#1495). */
  rebindGpu(next: {
    readonly world: World
    readonly farModel: Far
    readonly march: Marcher
    readonly staff: Wand | null
    readonly falling: Pieces | null
    readonly smoke: Puffs | null
    readonly debris: Crumbs | null
    readonly water: Flowing | null
    readonly ragdolls: RagdollLiveController | null
  }): void
}

/**
 * Connects the page to the `mover` physics worker (or shared-world `far` link), owns loose-body
 * pose extrapolation (`drawAhead`), edit batching (`put`, `change`), `mover.onmessage` dispatch,
 * `fallOn`, and blast/strike helpers.
 */
export async function createMoverBridge(deps: MoverBridgeDeps): Promise<MoverBridge> {
  const {
    query,
    stageWorkbench,
    flying,
    joined,
    moverBudget,
    core,
    getInner,
    nearMain,
    merge,
    over,
    pose,
    view,
    engineFrame,
    deliveryAsked,
    scenarioAsked,
    directLL,
    afterDissolve,
    getDissolved,
    getAhead,
    getPodiumActive,
    isLost,
    getResetInProgress,
    getTicking,
    setTicking,
    getTickSentAt,
    setTickSentAt,
    getBodies,
    setBodies,
    getFlames,
    setFlames,
    getWorldPace,
    getFrameMs,
    getScale,
    post,
    report,
    spent,
    spoiled,
    markGiEditPending,
    trackLampEdit,
    shocks,
    folkClock,
    folkSeen,
    off,
    colours,
    stuff,
    getAlive,
    getMe,
    getShadow,
    loseShadow,
    getCleave,
    getRewind,
    getRubble,
    getPillars,
    getEars,
    getStreetLife,
    getPoliceFeat,
    getLocalRagdolls,
    getKnockByVehicle,
    getTelemetry,
    blasted,
    shots,
    createToldScratch,
    extrapolatePose,
    readInto,
    rehireDelay,
    ball,
    boxEdit,
    clusterBoxes,
    rows,
    splitWideRemovals,
    strikePedestrians,
  } = deps
  let { world, farModel, march, staff, falling, smoke, debris, water, ragdolls } = deps
  let lastWaterWindow: Parameters<Flowing['set']>[0] | null = null
  let recoveringEdits = false
  const pendingRecoveryEdits: { edit: Edit; farToo: boolean }[] = []

  // ── Breaking ────────────────────────────────────────────────────────────
  // The sun's maps are spoiled where the world changed, once the sectors that reached have been made again.
  // Retain only each edit's 6-number `box` (never `edit.words`) so pruned edits are not pinned across long drives (#544).
  /** Whether blasts set things alight: `?fire=0` for checks that need a blast to be only a blast. */
  const sparks = query.has('fire') ? query.get('fire') !== '0' : !stageWorkbench
  /** How big a blast is, in cells: keys 1, 2 and 3 pick a hammer blow, a charge, a big one. */
  const force = 12

  // ── What comes loose ────────────────────────────────────────────────────
  // After a blast a worker says what is no longer held (the core's support rule) and moves it: each piece is a
  // body that falls, turns and strikes things, drawn as faces while it moves, and cells of the world again where
  // it comes to rest (bodies.rs). The worker makes edits of its own (cells out, cells back); they are applied here
  // in the order it made them, and it is told how many of them a blast came after.
  // `?shared=1`: the world is the one the page server keeps for everyone (world.mjs), and this page is a view of
  // it. It applies nothing of its own: what it asks comes back in the world's stream, in the world's order, with
  // what everyone else asked.
  // `?realm=id`: another realm that the server keeps (#264), in place of home.
  const far: Link | null = joined
    ? (await import('../../../../../engine/page/link.ts')).link('/world', joined)
    : query.has('realm')
      ? (await import('../../../../../engine/page/link.ts')).link(`/realm/${encodeURIComponent(query.get('realm')!)}/world`)
      : query.has('shared')
        ? (await import('../../../../../engine/page/link.ts')).link()
        : null
  // The worker that moves things, hired again if it fails (#450): it ends without a word when a tab runs out of
  // memory, so one that answers none of the page's pings for a while is taken for gone too (`moverLost`, below).
  const heed: { message: ((e: MessageEvent<Answer>) => void) | null; error: ((e: ErrorEvent) => void) | null } = { message: null, error: null }
  let moverWorker: Worker | null = null, moverLost = () => {}, moverWasmBytes = 0
  /** How long the mover may say nothing, not even to the page's pings (bay.ts `share`), before it is taken for gone, ms. */
  let moverPatience = 10_000
  /** How many times the world was put back (`reset`): an answer about the world before the last is not this world's. */
  let moverAge = 0
  const manageTransient = !far && moverBudget.tier === 2
  // Solo movers and their replacements use the boot module. Capture its
  // protocol before Studio can replace the page's core independently.
  const shopWindows = !far && BAY_ON && STYLE_C && SHOP_WINDOWS && supportsDisplayCuts(getInner())
  // A blast commits its crater here, then its detached glass on a solver
  // reply. Key by the actual crater so a replacement checks support at
  // that point in the edit log, even for repeated hits at the same spot.
  const pendingDisplayHits = new DisplayHits(shopWindows ? getInner().world_display_hit_limit!() : 0, seq => world.editAt(seq))
  // A resumed worker inherits the renderer's exclusions once. Some saved
  // edits (e.g. signs) intentionally never displaced their distant tiles.
  const farRequest = (w: typeof world): ReactionRequest => {
    const req: ReactionRequest = { farSize: farModel.listing?.size }
    if (req.farSize && w.paged && !w.paged.farSeeded) {
      req.farSeed = farModel.snapshotExclusions?.().edits
      w.paged.farSeeded = true
    }
    return req
  }
  const attachWorldHooks = (w: typeof world): void => {
    w.onPredictionRollback = (intent) => {
      getInner().paged_predict_rollback?.(intent)
      if (!far && moverWorker) moverWorker.postMessage({ rollbackPredict: intent })
    }
    w.onPageRetire = (id, transient) => ({
      request: { floors: getRubble()?.floors(), ...farRequest(w) },
      receive: reply => {
        // Retirement follows earlier edits through the same ordered port.
        // Only serials issued by this mover refer to its live releases.
        if (getResetInProgress() || w !== world) return
        const serials = transient?.age === moverAge ? [...transient.serials].sort((a, b) => a - b) : []
        mover.postMessage({ retireEdits: Int32Array.of(id, ...serials), retireGroupCount: 1 })
        if (reply.lamps) deps.showLamps(reply.lamps)
        for (const change of reply.far) farModel.applyEdit?.(change)
        for (const tile of reply.floors) getRubble()?.applyFloor(tile)
      },
    })
    if (shopWindows) {
      w.pendingDisplayHits = pendingDisplayHits
      w.onRetireWalkIns = (groups, edits) => {
        if (!w.paged) {
          const ids = Int32Array.from(groups.sort((a, b) => a - b))
          retireCoreEdits(getInner(), ids, ids.length)
          mover.postMessage({ retireEdits: ids, retireGroupCount: ids.length })
        }
        for (const { box } of edits) {
          spoiled.push({ box })
          if (!w.paged) getRubble()?.refresh(box)
        }
        markGiEditPending()
      }
    }
    if (manageTransient) {
      w.onRetireTransient = (groups, edits) => {
        if (!w.paged) {
          const ids = groups.map(({ id }) => id).sort((a, b) => a - b)
          retireCoreEdits(getInner(), Int32Array.from(ids), ids.length)
          const serials = groups.filter(({ age }) => age === moverAge).flatMap(({ serials }) => serials).sort((a, b) => a - b)
          mover.postMessage({ retireEdits: Int32Array.from(ids.concat(serials)), retireGroupCount: ids.length })
        }
        for (const { box } of edits) {
          spoiled.push({ box })
          if (!w.paged) { getRubble()?.refresh(box); farModel.edited(box) }
        }
        furniture.changed()
        markGiEditPending()
      }
    }
  }
  attachWorldHooks(world)
  let nextRetirementId = 1
  let lastMoverFailure: MoverFailure | null = null
  const moverTierQuery = () => {
    const tier = TIER_CODE === 2 ? 'phone' : TIER_CODE === 1 ? 'tablet' : TIER === 'phone' ? 'desktop' : ''
    return tier ? `&tier=${tier}` : ''
  }
  const dropMovingPiece = (piece: Piece): void => {
    piece.destroy()
    releaseBuffer(piece.born.faces.buffer)
  }
  // The worker posts each receipt immediately before its matching reply
  // on the same FIFO channel. Only worker loss uses this copy.
  let invisibleHitCount = 0
  let receipt: DisplayReceipt | undefined
  let nextBayReadyId = 1
  const bayReadyWaiters = new Map<number, (ok: boolean) => void>()
  const settleBayReadyWaiters = (ok: boolean) => {
    for (const resolve of bayReadyWaiters.values()) resolve(ok)
    bayReadyWaiters.clear()
  }
  const furnitureTileSize = () => levels()[0]?.size ?? 5120
  const syncMoverFurnitureLockstep = (w: Worker) => {
    if (!FURNITURE_ON) return
    const tileSize = furnitureTileSize()
    // Enable client visual-collision lockstep only in solo/local mode so shared realms stay server-authoritative (#1613).
    w.postMessage({ furnitureLockstep: { on: !furniture.isCellsOnly && !joined, tileSize } })
    const uploaded = furniture.uploadedTileCoords()
    if (uploaded.length) w.postMessage({ furnitureReady: { tiles: uploaded.map(([tx, tz]) => [tx, tz, 1]) } })
  }
  const hireMover = (): Worker => {
    const w = share(new Worker(new URL(`../../../../../engine/page/mover.ts${BAY}${moverTierQuery()}`, import.meta.url), { type: 'module' }), true)
    w.postMessage({ budget: { ...moverBudget, pageRetiresEdits: manageTransient, shopWindows, pagedMode: Boolean(world.paged) } })
    if (getPodiumActive()) w.postMessage({ podium: true })
    syncMoverFurnitureLockstep(w)
    w.onmessage = (e: MessageEvent<Answer | DisplayReceipt | { furnitureTile: string; words: Int32Array } | { wasmOnly: number } | { bayReady: number; ok: boolean }>) => {
      if (w !== moverWorker) return
      if ('furnitureTile' in e.data) {
        if (FURNITURE_ON && !furniture.isCellsOnly) furniture.hear(e.data.furnitureTile, e.data.words)
        return
      }
      if (e.data && 'wasmOnly' in e.data) { moverWasmBytes = e.data.wasmOnly; return }
      if (e.data && 'bayReady' in e.data) {
        const resolve = bayReadyWaiters.get(e.data.bayReady)
        if (resolve) {
          bayReadyWaiters.delete(e.data.bayReady)
          resolve(Boolean(e.data.ok))
        }
        return
      }
      if ('displayCuts' in e.data) {
        if (shopWindows && e.data.age === moverAge && !getResetInProgress()) receipt = e.data
        return
      }
      if (receipt && !e.data.failed && receipt.age === e.data.age && receipt.displayThrough === e.data.displayThrough) receipt = undefined
      heed.message?.(e as MessageEvent<Answer>)
    }
    w.onerror = (e) => { e.preventDefault(); if (w !== moverWorker) return; heed.error?.(e); loseMover(w, { cause: 'error', message: (e.message || 'mover error').slice(0, 400) }) }
    return w
  }
  /** Movers lost one after another with no clean step between (#398, #392): the next is hired at once, then 1, 2, 4 s ... 30 s later (worker-recovery.ts), as a shadow is. */
  let moverLosses = 0
  const loseMover = (w: Worker | null, failure?: MoverFailure): void => {
    if (!w || w !== moverWorker) return
    if (failure) lastMoverFailure = failure
    moverWasmBytes = 0
    settleBayReadyWaiters(false)
    w.terminate()
    moverWorker = null
    const committed = receipt
    receipt = undefined
    if (committed && committed.age === moverAge && !getResetInProgress()) {
      const scratch = createToldScratch()
      for (const words of committed.displayCuts) {
        for (const { runs, box, displayCut } of readInto(words, scratch).edits) {
          if (!displayCut) continue
          putIfOverlapping(box)
          applyDisplayCut(boxEdit(runs, box), committed.displayThrough)
        }
      }
      pendingDisplayHits.accept(committed.outcome)
    }
    // Roll back any active GPU/core speculative blasts so the replacement mover starts in exact confirmed lockstep (#1765).
    world.cancelPredictions?.()
    clearDynamicSbvState()
    for (const done of regionMade.splice(0)) done(0)
    for (const done of breakawayMade.splice(0)) done(0)
    pendingDisplayHits.clearLiveChecks()
    // The new one knows nothing: once it is there it is told the world again (`moverLost`), never before.
    const rehire = () => {
      if (moverWorker || isLost()) return
      // Hits made during backoff never reached the lost worker.
      // Roll back any active GPU/core speculative blasts so the replacement mover starts in exact confirmed lockstep (#1765).
      world.cancelPredictions?.()
      clearDynamicSbvState()
      for (const done of regionMade.splice(0)) done(0)
      for (const done of breakawayMade.splice(0)) done(0)
      pendingDisplayHits.clearLiveChecks()
      moverWorker = hireMover()
      moverLost()
    }
    const wait = rehireDelay(++moverLosses)
    if (wait > 0) setTimeout(rehire, wait)
    else rehire()
  }
  // (The landing moves nothing, #708: no mover, and what is asked of it is let go, as while one is rehired.)
  if (!far && !globalThis.VW_LANDING) moverWorker = hireMover()
  if (FURNITURE_ON && !far) {
    furniture.onUploaded = (tx, tz, ready) => {
      moverWorker?.postMessage({ furnitureReady: { tiles: [[tx, tz, ready ? 1 : 0]] } })
    }
    furniture.onCellsOnly = () => {
      moverWorker?.postMessage({ furnitureLockstep: { on: false, tileSize: furnitureTileSize() } })
    }
  }
  const repositioned = new Set<number>()
  // There is at most one outstanding solo step. It belongs to the rider
  // who submitted it, even if they leave or switch cars before the reply.
  let stepRide: Thing | null = null
  // Only edit messages wait for their room-before-cut result. Drive,
  // walk, pose, step and drawAhead continue on the mover's existing clock.
  const pendingMoverEdit = new WeakMap<Int32Array, Ask[]>()
  const mover: MoverProxy = far ? (far as never) : {
    shopWindows,
    // While a lost mover waits for the next (#398) there is nobody to ask: what is asked meanwhile is let go, as the next
    // is told the world afresh (`moverLost`); a step let go is not waited for, so the stall watchdog does not fire on it.
    postMessage: (ask: Ask) => {
      const queued = ask.edit && pendingMoverEdit.get(ask.edit)
      if (queued) { queued.push(ask); return }
      if (ask.forget) {
        // Both a local reset and Workbench stage clearing restart the
        // edit sequence. Reject old replies even during rehire backoff.
        moverAge++
        pendingDisplayHits.clear()
        receipt = undefined
        heard = waiting = owed = hangOwed = moverHanging = 0
        repositioned.clear()
        stepRide = null
        for (const done of ragdollMade.splice(0)) done(0)
        for (const done of cleftWaiters.splice(0)) done()
        for (const done of regionMade.splice(0)) done(0)
        for (const done of breakawayMade.splice(0)) done(0)
        setTicking(false)
        setTickSentAt(0)
        clearDynamicSbvState()
      }
      if (moverWorker) {
        const placement = ask.place ?? ask.pose
        if (placement) repositioned.add(placement.id)
        if (ask.place && getAlive().riding?.id === ask.place.id) {
          const piece = moving.get(ask.place.id)
          if (piece) went.delete(piece)
        }
        moverWorker.postMessage({ ...ask, age: moverAge, ...(shopWindows ? { displayThrough: world.editCount } : {}) })
      } else if (ask.tick !== undefined) { setTicking(false); setTickSentAt(0) }
    },
    get onmessage() { return heed.message }, set onmessage(f) { heed.message = f },
    get onerror() { return heed.error }, set onerror(f) { heed.error = f },
  }
  /** In a shared world: whose ask each answer that is still to come answers, in order (true for this page's own). */
  const asked: boolean[] = []
  // The Bay in tiles (#373): this page's core and the one that moves things hold what is round the eye, asked again as it moves.
  // Moving fast, the tiles ahead are asked for too (#651, bay.ts `near`): the eye's velocity goes with it (not while
  // flying to a place: `ahead` is already where it is going).
  if (STREAM) {
    // Load mover + main-core Bay tiles immediately for playable SF boots (#1611) instead of waiting for afterDissolve.
    const eagerNear = deliveryAsked || scenarioAsked || query.has('at') || directLL || (Boolean(LOCAL) && !globalThis.VW_LANDING)
    const tell = () => {
      if (!getDissolved() && !eagerNear) return
      const ahead = getAhead()
      const x = Math.round(ahead ? ahead[0] : pose.x * M), z = Math.round(ahead ? ahead[2] : pose.z * M), vel: [number, number] | undefined = ahead ? undefined : [engineFrame.eyeVelocity[0], engineFrame.eyeVelocity[1]]
      const inner = getInner()
      inner.world_set_focus?.(x, z)
      world.setEditFocus(x, z)
      const branches: number[] = [], hint = world.streamHint
      if (hint && !ahead) {
        const a = hint.segments, size = furnitureTileSize(), tiles = new Set<number>()
        for (let i = 0; i < hint.end && tiles.size < 6; i += 6) {
          const u = Math.round((a[i] + a[i + 2]) * M), v = Math.round((a[i + 1] + a[i + 3]) * M)
          const key = Math.floor(u / size) * 65536 + Math.floor(v / size)
          if (!tiles.has(key)) { tiles.add(key); branches.push(u, v) }
        }
      }
      void nearMain(inner, x, z, vel, true)
      mover.postMessage({ bay: [x, z], branches, ...(vel && !branches.length ? { vel } : {}) } as never)
    }
    tell()
    if (!eagerNear) void afterDissolve.then(tell)
    setInterval(tell, 500)
  }
  const waitMoverCollision = (x: number, z: number, vel?: readonly [number, number], timeoutMs = 15_000): Promise<boolean> => {
    if (!STREAM || far || getPodiumActive() || globalThis.VW_LANDING) return Promise.resolve(true)
    if (!moverWorker) return Promise.resolve(false)
    const id = nextBayReadyId++
    const gx = Math.round(x), gz = Math.round(z)
    const clampedTimeout = Math.max(1000, timeoutMs)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        bayReadyWaiters.delete(id)
        resolve(ok)
      }
      const timer = setTimeout(() => finish(false), clampedTimeout + 500)
      bayReadyWaiters.set(id, finish)
      moverWorker!.postMessage({
        bayReady: {
          id,
          x: gx,
          z: gz,
          ...(vel ? { vel: [vel[0], vel[1]] as [number, number] } : {}),
          timeoutMs: clampedTimeout,
        },
      })
    })
  }
  const moving = new Map<number, Piece>()
  // Phase 4C (#1778): End-to-end 4B -> 4A Dynamic SBV descriptor + batched rubble re-stamping bridge
  // (active strictly when `?brickmap=paged` is opted in; zero overhead on default PR1 path).
  // Only body IDs with a valid non-zero `pool_root` are drawn by `DynamicSbvRenderer`; unbaked/carved
  // bodies (`pool_root === 0`) keep their accurate `pieces.ts` voxel mesh rendered (Finding #7).
  const sbvDrawnIds = new Set<number>()
  let sbvEnsureInFlight = false
  // After a failed build, no retry for this long: a rejected warmup is now forgotten (#1878), so each retry compiles again.
  const SBV_RETRY_AFTER_FAIL_MS = 2000
  let sbvEnsureRetryAt = 0
  let sbvSnapshotGen = 0
  let latestSbvSnapshot: { gen: number; descs: Uint32Array; count: number; posF64?: Float64Array } | null = null
  const clearDynamicSbvState = () => {
    sbvSnapshotGen++
    for (const id of sbvDrawnIds) {
      const p = moving.get(id)
      if (p) p.sbvDrawn = false
    }
    sbvDrawnIds.clear()
    latestSbvSnapshot = null
    march?.dynamicSbv?.clear()
  }
  const syncSbvPieceFlags = (rendererReady: boolean) => {
    for (const [id, piece] of moving) {
      piece.sbvDrawn = rendererReady && sbvDrawnIds.has(id)
    }
  }
  const applyPagedSbvAnswer = (answer: Answer) => {
    const pages = world.paged
    if (!pages) return
    if (answer.rubbleStampWords && answer.rubbleStampWords.length > 2) {
      const w = answer.rubbleStampWords
      const batchId = answer.rubbleStampBatchId ?? 0
      const count = w[1]
      if (count > 0 && w.length >= 2 + count * 5) {
        let x0 = Infinity, y0 = Infinity, z0 = Infinity
        let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
        for (let i = 0; i < count; i++) {
          const o = 2 + i * 5
          if (w[o] < x0) x0 = w[o]
          if (w[o + 1] > x1) x1 = w[o + 1]
          if (w[o + 2] < y0) y0 = w[o + 2]
          if (w[o + 2] + 1 > y1) y1 = w[o + 2] + 1
          if (w[o + 3] < z0) z0 = w[o + 3]
          if (w[o + 3] + 1 > z1) z1 = w[o + 3] + 1
        }
        if (Number.isFinite(x0)) {
          const box: Edit['box'] = [x0, y0, z0, x1, y1, z1]
          const ageAtSend = moverAge
          pages.stampRubble(w, box, {
            receive: (reply) => {
              if (moverAge !== ageAtSend) return
              if (!reply.refused) {
                spoiled.push({ box })
                markGiEditPending()
                farModel.edited(box)
                deps.onRubbleSettled?.(box, true)
              } else {
                deps.onRubbleRejected?.(box)
              }
              mover.postMessage({ ackRubbleStamp: reply.refused ? 0 : batchId } satisfies Ask)
            },
            cancel: () => {
              if (moverAge === ageAtSend) {
                deps.onRubbleRejected?.(box)
                mover.postMessage({ ackRubbleStamp: 0 } satisfies Ask)
              }
            },
          })
        } else if (batchId > 0) {
          mover.postMessage({ ackRubbleStamp: batchId } satisfies Ask)
        }
      } else if (batchId > 0) {
        mover.postMessage({ ackRubbleStamp: batchId } satisfies Ask)
      }
    }
    // Replies that did not run `bodies_sbv_sync()` (e.g. `spawn`, `figure`, `ragdoll`) omit `sbvDescs`;
    // never treat an omitted field as clearing active SBVs (Finding #12).
    if (answer.sbvDescs === undefined) return
    const descs = answer.sbvDescs
    const sbvCount = Math.floor(descs.length / DYNAMIC_SBV_DESC_WORDS)
    const gen = ++sbvSnapshotGen
    if (sbvCount > 0) {
      sbvDrawnIds.clear()
      for (let i = 0; i < sbvCount; i++) {
        const base = i * DYNAMIC_SBV_DESC_WORDS
        const poolRoot = descs[base + SBV_WORD_POOL_ROOT] >>> 0
        if (poolRoot !== 0) sbvDrawnIds.add(descs[base + SBV_WORD_BODY_ID] >>> 0)
      }
      const renderer = march.dynamicSbv
      if (renderer && renderer.ready) {
        latestSbvSnapshot = null
        renderer.setRawDescriptors(descs, sbvCount, { positionsF64: answer.sbvPosF64 })
        syncSbvPieceFlags(true)
      } else {
        // Keep only the single newest snapshot while pipelines warm; never replay a stale snapshot over a newer one!
        latestSbvSnapshot = { gen, descs: descs.slice(), count: sbvCount, posF64: answer.sbvPosF64?.slice() }
        syncSbvPieceFlags(false)
        if (!sbvEnsureInFlight && performance.now() >= sbvEnsureRetryAt) {
          sbvEnsureInFlight = true
          const ageAtLaunch = moverAge
          void march.ensureDynamicSbv().then((created) => {
            sbvEnsureInFlight = false
            if (!created || !created.ready || moverAge !== ageAtLaunch) return
            if (latestSbvSnapshot && latestSbvSnapshot.gen === sbvSnapshotGen) {
              created.setRawDescriptors(latestSbvSnapshot.descs, latestSbvSnapshot.count, { positionsF64: latestSbvSnapshot.posF64 })
              latestSbvSnapshot = null
              syncSbvPieceFlags(true)
            }
          }, () => { sbvEnsureInFlight = false; sbvEnsureRetryAt = performance.now() + SBV_RETRY_AFTER_FAIL_MS })
        }
      }
    } else if (sbvDrawnIds.size > 0 || latestSbvSnapshot || (march.dynamicSbv?.count ?? 0) > 0) {
      clearDynamicSbvState()
    }
    deps.onSbvUpdate?.(descs, sbvCount, answer.sbvPosF64)
  }
  // ── Where a moving thing is drawn (#73) ──
  // The mover is asked once a frame to move things on by the time the last frame took, and what it answers is what the
  // next frame draws: a thing is drawn where it was a frame ago. With every frame on time nobody can tell. But a frame
  // that comes late shows it going half as fast and then twice as fast, and an answer that comes after the next frame
  // has begun shows it standing still for a frame and then jumping (0.9 m at 200 km/h), with the eye that rides it:
  // the faster it goes, the further. So a thing the last step moved is drawn on from where that step left it, the way
  // it went in that step, to the time of the frame being drawn (a tenth of a second at most; not a thing that went
  // faster than anything goes, which was set down somewhere else). A thing the last step did not move lies where it
  // was said to. `?ahead=0`, or `engine.ahead = false`, draws things as they are said: for measuring.
  /** A moving thing's last two places as the mover said them, with double-buffered draw tuples for zero-alloc extrapolation (#330). */
  const went = new WeakMap<Piece, Went>()
  let aheadOn = query.get('ahead') !== '0', frameAt = 0, tickAt = 0, tickTook = 0, tickWorldDt = 0, stepped = 0
  // A car must be driven throughout this solver step. Placing it starts a new path at its destination.
  let drivingStep = 0
  const landing: Piece[] = []
  /** What lives and moves (the cars), where the last step left each and where it is drawn. */
  const cars = (): Near[] => {
    const near: Near[] = []
    for (const { id } of getAlive().things) {
      const piece = moving.get(id), w = piece && went.get(piece)
      if (piece && w) near.push({ born: piece.born, pos: w.toPos, rot: w.toRot, onPos: piece.pos, onRot: piece.rot })
    }
    return near
  }
  if (FURNITURE_ON) furniture.among(cars)
  /** Draws each thing the last step moved on to the time of this frame. */
  const drawAhead = (now: number): void => {
    frameAt = now
    if (!aheadOn) return
    for (const piece of moving.values()) {
      const w = went.get(piece)
      if (!w || w.step !== stepped || !w.hasFrom) continue
      const nextFlip = !w.flip
      const dp = nextFlip ? w.drawPosA : w.drawPosB
      const dr = nextFlip ? w.drawRotA : w.drawRotB
      if (!extrapolatePose(w.fromPos, w.fromRot, w.toPos, w.toRot, (now - w.at) / 1000, w.took, dp, dr)) continue
      w.flip = nextFlip
      piece.pos = dp
      piece.rot = dr
      if (piece.meshDrawn && furniture.fallen.size) landing.push(piece)
    }
    if (!landing.length) return
    // What fell in the street, once every car is drawn where it is: it lands on them (#1450).
    const near = cars()
    for (const piece of landing) { const w = went.get(piece)!; furniture.meet(piece, w.toPos, w.toRot, piece.pos, piece.rot, near) }
    landing.length = 0
  }
  /** Bodies that are cells again, drawn where they lay until those cells are in the picture. */
  let lying: { piece: Piece; shown: number }[] = []
  let heard = 0, waiting = 0, owed = 0, burning = 0
  /** Whether water is flowing, or may be: after anything is broken the mover is asked once, and says. */
  let running = false
  /** While a step is taken into a world whose sectors are already held (#264, the portal): they were made with these very edits. */
  let adopted = false
  let hangOwed = 0, moverHanging = 0, envTold = ''
  let asleepUnsupported: NonNullable<Answer['asleepUnsupported']> | null = null
  const wheelsOff = new Map<number, number>()
  const ragdollMade: ((id: number) => void)[] = [], cleftWaiters: (() => void)[] = []
  const regionMade: ((handle: number) => void)[] = [], breakawayMade: ((id: number) => void)[] = []
  // This thread's own core is told of every edit too: it is asked what a cell is made of at once, where the mover could
  // only answer a frame on (what is heard underfoot, and the eye behind a person, which must not be in a wall).
  // Call `edits_room` BEFORE reading `core.memory.buffer`: growing WASM linear memory detaches the previous ArrayBuffer.
  const tellCore = (edit: Edit): void => writeWorldEdit(getInner(), edit)
  // #1562: deterministic lazy voxel-room materializer for breached sealed upper-story panes (strictly #1443 compliant).
  const upperWindowMat = createUpperWindowMaterializer({
    getCore: getInner,
    commitRoom: (room) => {
      change(room.edit, true)
      if (!far) mover.postMessage(moverEdit(room.edit, heard) satisfies Ask)
    },
  })
  const breachUpperWindow = (wx: number, wy: number, wz: number, radius = 2): boolean | Promise<boolean> => {
    if (far || getResetInProgress() || recoveringEdits || adopted) return false
    if (world.paged) {
      const at = [wx, wy, wz] as const
      return submit({ words: Int32Array.of(1, 0), box: [wx, wy, wz, wx + 1, wy + 1, wz + 1] },
        true, { breach: { at, radius } })
    }
    return upperWindowMat.onBreachAt(wx, wy, wz, radius) !== null
  }
  const upperWindows = {
    get enabled() { return UPPER_PARALLAX_ON },
    get materializedCount() { return world.paged?.rooms.size ?? upperWindowMat.materializedCount },
    hasMaterialized: (key: string) => world.paged?.rooms.has(key) ?? upperWindowMat.hasMaterialized(key),
    breachAt: (wx: number, wy: number, wz: number, radius = 2) => breachUpperWindow(wx, wy, wz, radius),
    reset: () => { upperWindowMat.reset(); world.paged?.resetRooms() },
  }
  const showEdit = (edit: Edit) => {
    furniture.changed()
    spoiled.push({ box: edit.box })
    markGiEditPending()
    if (!world.paged || adopted) tellCore(edit)
    staff.changed(edit, true)
    getMe().edit(edit.words)
  }

  /** The worker owns the edit and the reaction decisions. The page sends
   * the committed order to the mover and presents the returned samples. */
  const submit = (edit: Edit, farToo: boolean, request: ReactionRequest, blastAsk?: Ask) => {
    const queued: Ask[] = []
    const age = moverAge
    if (!blastAsk && !request.breach) pendingMoverEdit.set(edit.words, queued)
    const rubble = getRubble()
    request.floors = rubble?.floors()
    if (farToo) Object.assign(request, farRequest(world))
    let resolve!: (ok: boolean) => void
    const promise = new Promise<boolean>(done => { resolve = done })
    let predictedIntent = 0
    const cancel = () => {
      if (predictedIntent) {
        const roll = predictedIntent
        predictedIntent = 0
        getInner().paged_predict_rollback?.(roll)
        if (!far && age === moverAge) mover.postMessage({ rollbackPredict: roll })
      }
      pendingMoverEdit.delete(edit.words)
      // The mover can never answer a refused or cancelled release.
      if (age === moverAge && !far && (blastAsk || queued.some(ask => ask.release))) waiting = Math.max(0, waiting - 1)
      resolve(false)
    }
    const onPredicted = (intent: number, predicted: boolean) => {
      if (predicted && !far) {
        predictedIntent = intent
        const cx = edit.words[1], cy = edit.words[2], cz = edit.words[3], radius = edit.words[4]
        getInner().paged_predict_blast?.(intent, cx, cy, cz, radius)
        if (age === moverAge) mover.postMessage({ predictBlast: { intent, at: [cx, cy, cz], radius } })
      }
    }
    world.edit(edit, { request, cancel, onPredicted, receive(reply) {
      if (reply.refused || getResetInProgress()) { cancel(); return }
      const ackedPredict = predictedIntent
      predictedIntent = 0
      pendingMoverEdit.delete(edit.words)
      for (const { edit: room } of reply.rooms) {
        showEdit(room)
        mover.postMessage(moverEdit(room, -1))
      }
      if (!request.breach) showEdit(edit)
      if (ackedPredict) getInner().paged_predict_ack?.(ackedPredict)
      if (reply.lamps) deps.showLamps(reply.lamps)
      for (const change of reply.far) farModel.applyEdit?.(change)
      for (const tile of reply.floors) getRubble()?.applyFloor(tile)
      if (age === moverAge) {
        for (const ask of queued) mover.postMessage(ask)
      } else if (!far) {
        // The replacement replayed the log before this write committed.
        // Restore its cells without replaying old releases. A pending
        // local blast has never reached either mover, so send it once.
        if (blastAsk) waiting++
        else if (!request.breach) for (const ask of replayEdits([edit])) mover.postMessage(ask)
      }
      if (blastAsk) {
        if (ackedPredict && !far && age === moverAge) blastAsk.ackPredict = ackedPredict
        if (shopWindows) {
          blastAsk.displayHit = world.editCount
          pendingDisplayHits.set(edit, world.editCount)
        }
        mover.postMessage(blastAsk)
      } else if (ackedPredict && !far && age === moverAge) {
        mover.postMessage({ ackPredict: ackedPredict })
      }
      if (reply.impact && request.impact) {
        const { at, radius } = request.impact
        presentImpact(at, radius, reply.impact.kind, reply.impact)
        if (blastAsk) deps.onBlast(at, radius)
      }
      if (edit.transient) world.pruneTransientEdits()
      resolve(!request.breach || reply.rooms.length > 0)
    } })
    return promise
  }

  /** `farToo` false: the far model keeps the tile (#450, the billboards: laid in every world, they are no reason to draw their whole tiles as cells from far off). */
  const change = (edit: Edit, farToo = true, skipUpperWindow = false): void | Promise<boolean> => {
    if (shopWindows && edit.walkInShell) edit.walkInGroup ??= nextRetirementId++
    if (world.paged && !recoveringEdits && !adopted) {
      return submit(edit, farToo, { upper: !far && !skipUpperWindow && !edit.transient && !edit.walkInShell && edit.words[0] !== 0 })
    }
    // Only materialize upper-story rooms on non-transient player row/box cuts (never rubble collapses, walk-in shells,
    // or ball craters, which are materialized in `strike()` BEFORE the blast is posted to the mover so page & mover match).
    if (!far && !recoveringEdits && !adopted && !skipUpperWindow && !edit.transient && !edit.walkInShell && edit.words[0] !== 0) {
      upperWindowMat.onBeforeEdit(edit)
    }
    if (recoveringEdits) {
      pendingRecoveryEdits.push({ edit, farToo })
    } else if (!adopted) {
      const start = performance.now()
      world.edit(edit)
      const end = performance.now()
      if (end - start >= 1) noteBusy('edit', 'world', start, end)
    }
    trackLampEdit(edit)
    if (farToo && !recoveringEdits) farModel.edited(edit.box)
    showEdit(edit)
    getRubble()?.refresh(edit.box)
  }
  const applyDisplayCut = (edit: Edit, through: number | undefined) => {
    const cut = world.uncoveredDisplayCut(edit, through)
    // Ground-floor shopfront display cuts never breach upper-story windows; skipping `onBeforeEdit`
    // avoids synchronous 8x8x8 `bay_upper_window_at` Wasm scans (40-60 ms spikes) inside `mover.onmessage` (#1654).
    if (cut) change(cut, true, true)
  }
  const changeTransient = (edits: Edit[], box: Edit['box'], serials: number[], rawBytes: number): void => {
    const transient: TransientEditGroup | undefined = manageTransient ? {
      id: nextRetirementId++, age: moverAge, serials, box,
      bytes: Math.max(rawBytes, edits.reduce((sum, edit) => sum + edit.words.byteLength, 0)),
    } : undefined
    // These are solver removals or deposits on every tier. Only phones keep retirement
    // metadata, so testing edit.transient alone made desktop debris create new rooms.
    for (const edit of edits) change(transient ? { ...edit, transient } : edit, true, true)
    if (transient) world.pruneTransientEdits()
  }
  /** Cells that bodies have become, waiting to be put in the world together. */
  let putting: { runs: Int32Array<ArrayBuffer>; box: Edit['box']; serial: number }[] = [], putSince = 0
  const clearPutting = (): void => { for (const p of putting) releaseBuffer(p.runs.buffer); putting = [] }
  const boxesOverlap = (a: Edit['box'], b: Edit['box']) =>
    a[0] < b[3] && a[3] > b[0] && a[1] < b[4] && a[4] > b[1] && a[2] < b[5] && a[5] > b[2]
  const putIfOverlapping = (box: Edit['box']): void => {
    if (putting.length && putting.some((p) => boxesOverlap(p.box, box))) put()
  }
  const put = (): void => {
    if (!putting.length) return
    // Spatially cluster settled rubble edits so distant debris does not union into one city-spanning AABB (#330).
    const batch = putting
    putting = []
    for (const cluster of clusterBoxes(batch)) {
      const box = cluster.box
      const serials = cluster.items.map((p) => p.serial)
      const rawBytes = cluster.items.reduce((sum, p) => sum + p.runs.byteLength + 8, 0)
      const rowEdits = cluster.items.map((p) => rows(p.runs, p.box))
      let all: Edit
      try {
        all = world.paged ? { words: stream(rowEdits), box } : merge(rowEdits, 0, box[0], box[3], box[2], box[5])
      } finally {
        for (const r of rowEdits) releaseBuffer(r.words.buffer)
        for (const p of cluster.items) releaseBuffer(p.runs.buffer)
      }
      changeTransient([all], box, serials, rawBytes)
      deps.onRubbleSettled?.(box, false)
    }
  }
  /** How far over the biggest body is, in degrees from upright: for a picture taken as a tall thing goes over. */
  const leaning = (): number => {
    let most = 0, lean = 0
    for (const { born, rot: [x, , z] } of moving.values()) if (born.cells > most) { most = born.cells; lean = Math.acos(Math.max(-1, Math.min(1, 1 - 2 * (x * x + z * z)))) * 180 / Math.PI }
    return lean
  }
  const fell: FellStats = { asks: 0, pieces: 0, cells: 0, dust: 0, ms: 0, stepMs: 0, worstMs: 0, steps: 0, worstSteps: 0, tried: 0, most: 0, bursts: 0 }
  const hue = (kind: number): Float32Array => (kind >> 8 ? colours.subarray((kind >> 8) * 4, (kind >> 8) * 4 + 3) : stuff.subarray((kind & 15) * 8, (kind & 15) * 8 + 3))
  const stale = { answers: 0 }
  const simClock = getActiveSimClock()
  const moverTold = createToldScratch()
  const ballCarHits = new WeakMap<Piece, Map<number, number>>()
  mover.onmessage = (e: MessageEvent<Answer>) => {
    const answer = e.data, t0 = performance.now()
    let countHeard = false
    try {
      if (typeof answer.wasmBytes === 'number') moverWasmBytes = answer.wasmBytes
      // An answer about the world as it was before it was put back, or arriving mid-reset teardown: never apply to the new world.
      if (!far && (getResetInProgress() || answer.age !== moverAge)) { stale.answers++; return }
      // A ragdoll made (#166): its id, and nothing else.
      // A ragdoll that failed (#330: out of memory, a trap) is answered 0 and then handled as any failure: the mover is lost.
      if (answer.ragdoll !== undefined) { ragdollMade.shift()?.(answer.ragdoll); if (!answer.failed) { setBodies(Math.max(getBodies(), answer.bodies)); return } }
      if (answer.regionHandle !== undefined) regionMade.shift()?.(answer.regionHandle)
      if (answer.breakawayId !== undefined) breakawayMade.shift()?.(answer.breakawayId)
      countHeard = true
      // Explicit `step` flag distinguishes real `fallOn` step replies from ball/ignite/figure/spawn/edit replies (#330).
      const step = !far && getTicking() && !!answer.step
      if (far) { if (answer.released && asked.shift()) waiting-- }
      else if (answer.released) {
        waiting--
        // The mover just completed a queued blast/release: refresh the step watchdog so a busy blast queue never false-triggers `loseMover`.
        if (getTicking() && !answer.failed) setTickSentAt(performance.now())
      }
      else if (answer.step) { setTicking(false); setTickSentAt(0) }
      const alive = getAlive()
      const me = getMe()
      if (answer.failed) {
        report.notes.push(`moving failed: ${answer.failed}`)
        if (!far) {
          // A birth that failed says 0 (#398): whoever waits for it is answered, in order, before the mover is let go.
          if (answer.spawned !== undefined || answer.figure !== undefined) { const none = readInto(answer.words, moverTold); alive.heard(answer, none); me.heard(answer, none) }
          // Every failure lets the mover go (#398): its core trapped, it has closed itself, and a kept one answered nothing more.
          loseMover(moverWorker, { cause: 'failed', message: String(answer.failed).slice(0, 400), ...(answer.stack ? { stack: String(answer.stack).slice(0, 2048) } : {}) })
        }
        return
      }
      // Only a step the world took counts as a mover that works: a new one answers the births it is told again (`moverLost`)
      // cleanly, and a world that traps on its first step after them would otherwise hire one every round trip (#398).
      if (!far && answer.step) moverLosses = 0
      if (!far && answer.hanging !== undefined) moverHanging = answer.hanging
      if (!far && answer.asleepUnsupported) asleepUnsupported = answer.asleepUnsupported
      const told = readInto(answer.words, moverTold)
      const rideBefore = alive.riding
      const driver = step ? stepRide : rideBefore
      // A place command queued after this tick has already moved the car
      // locally. Keep real cuts and strikes, but discard the obsolete LIVE.
      // The next tick follows place on the worker's FIFO channel.
      const placed = driver && repositioned.has(driver.id) ? driver.id : null
      if (placed !== null) {
        for (let i = told.live.length - 1; i >= 0; i--) if (told.live[i].id === placed) told.live.splice(i, 1)
      }
      const speed = !far || far.live ? playerImpactSpeed(told.struck, rideBefore?.id ?? 0, far ? 0 : me.id) : 0
      const rideAt = speed > 0 && rideBefore ? told.moves.find(({ id }) => id === rideBefore.id)?.pos ?? alive.where(rideBefore)?.at : undefined
      const lapLiving = streamOn() ? performance.now() : 0
      alive.heard(answer, told)
      // Body damage needs the pose at impact. Drawing and motion history
      // must never put the car back at that old position.
      if (placed !== null) {
        for (let i = told.moves.length - 1; i >= 0; i--) if (told.moves[i].id === placed) told.moves.splice(i, 1)
      }
      if (lapLiving) streamHeld(HELD['mover living'], performance.now() - lapLiving)
      // What goes fast is seen in flight (shots.ts), once this page is up to date with its world.
      if (!far || far.live) streaks.heard(told, far ? undefined : step ? tickWorldDt : 0)
      if (!far) me.heard(answer, told)
      if (speed > 0) {
        const at = rideAt ?? me.feet?.at
        if (at) deps.onCollision(speed, at, Boolean(rideBefore))
      }
      // Invisible-hit detector (#1613): log if the player/driven car strikes a world voxel or fells a pole
      // whose visual L0 sector or furniture tile has not uploaded to the GPU yet.
      if (!far && !getResetInProgress() && world.stats.made > 0) {
        const rideId = rideBefore?.id ?? 0
        const tileSize = furnitureTileSize()
        for (const s of told.struck) {
          if (s.b !== 0 || s.speed < 15) continue
          if (s.a !== rideId && s.a !== me.id) continue
          if ((s.flags & 4) !== 0 && FURNITURE_ON && !furniture.isTileUploaded(s.at[0], s.at[2], tileSize)) {
            invisibleHitCount++
            const tx = Math.floor(s.at[0] / tileSize), tz = Math.floor(s.at[2] / tileSize)
            getTelemetry()?.recordInvisibleHit(s.at, { kind: 'pole', speed: s.speed, tile: `${tx}_${tz}` })
          } else if (!world.isSectorReady(0, s.at[0], s.at[1], s.at[2])) {
            invisibleHitCount++
            getTelemetry()?.recordInvisibleHit(s.at, { kind: 'sector', speed: s.speed })
          } else if (
            world.isPredictedOpening(Math.floor(s.at[0]), Math.floor(s.at[1]), Math.floor(s.at[2]), s.kindB || 8)
            || world.isPredictedOpening(Math.round(s.at[0]), Math.round(s.at[1]), Math.round(s.at[2]), s.kindB || 8)
          ) {
            invisibleHitCount++
            getTelemetry()?.recordInvisibleHit(s.at, { kind: 'predicted_opening', speed: s.speed })
          }
        }
        if (FURNITURE_ON) {
          for (const f of told.felled) {
            if (!furniture.isTileUploaded(f.at[0], f.at[2], tileSize)) {
              invisibleHitCount++
              const tx = Math.floor(f.at[0] / tileSize), tz = Math.floor(f.at[2] / tileSize)
              getTelemetry()?.recordInvisibleHit(f.at, { kind: 'pole', tile: `${tx}_${tz}` })
            }
          }
        }
      }
      const lapEdits = told.edits.length && streamOn() ? performance.now() : 0
      for (const { runs, box, boxes: isBoxes, displayCut, serialBefore } of told.edits) {
        if (serialBefore) heard += serialBefore
        heard++
        if (isBoxes) {
          if (runs.length < 7) { releaseBuffer(runs.buffer); continue }
          const be = boxEdit(runs, box)
          releaseBuffer(runs.buffer)
          putIfOverlapping(box)
          if (displayCut) applyDisplayCut(be, answer.displayThrough)
          else changeTransient([be], box, [heard], be.words.byteLength)
          continue
        }
        if (runs.length < 5) { releaseBuffer(runs.buffer); continue }
        // Cells put back wait a moment for others near them: a heap comes down as hundreds of bodies, and the town
        // is made again once for many of them. Cells taken out go at once, after any overlapping waiting rubble.
        if (runs[4] !== 0) { if (!putting.length) putSince = performance.now(); putting.push({ runs, box, serial: heard }); continue }
        putIfOverlapping(box)
        const split = splitWideRemovals(runs, box)
        const rawBytes = runs.byteLength + 8
        releaseBuffer(runs.buffer)
        changeTransient(split, box, [heard], rawBytes)
      }
      if (told.serialSkips) heard += told.serialSkips
      if (!far && driver && (told.ploughed.length || told.struck.length || told.broke.includes(driver.id))) {
        // A cut stays open, but a strike from before a placement cannot
        // refill the repositioned car, even if the driver cancelled already.
        deps.onRoadContact(driver, told, driver !== rideBefore || placed !== null)
      }
      if (shopWindows) pendingDisplayHits.accept(answer)
      if (lapEdits) streamHeld(HELD['mover edits'], performance.now() - lapEdits)
      const lapBorn = told.born.length && streamOn() ? performance.now() : 0
      // Born first: a shard may be born and break again within the one answer. One born again under an id that is already
      // drawn (a body cut, or charred by its fire, #332) replaces what was drawn: the old piece is let go, not left frozen.
      for (const born of told.born) {
        const was = moving.get(born.id), piece = falling.add(born)
        if (was) {
          // The way it was going goes on with it: a body charred by its fire is born again up to ten times a second, and
          // without it was drawn a step behind each time (#332). Its places are moved by as far as its middle moved in
          // it (weighed again, or cut), so the next step's way is not one of a jump.
          const w = went.get(was)
          if (w) {
            const k = piece.cell, q = w.toRot
            const d = [0, 1, 2].map((a) => ((born.low[a] + born.com[a]) - (was.born.low[a] + was.born.com[a])) * k)
            // (d turned by q: v + 2w(u×v) + 2u×(u×v), u the quaternion's vector part)
            const tx = 2 * (q[1] * d[2] - q[2] * d[1]), ty = 2 * (q[2] * d[0] - q[0] * d[2]), tz = 2 * (q[0] * d[1] - q[1] * d[0])
            const s = [d[0] + q[3] * tx + q[1] * tz - q[2] * ty, d[1] + q[3] * ty + q[2] * tx - q[0] * tz, d[2] + q[3] * tz + q[0] * ty - q[1] * tx]
            for (let a = 0; a < 3; a++) { w.fromPos[a] += s[a]; w.toPos[a] += s[a] }
            went.set(piece, w)
            piece.pos = [w.toPos[0], w.toPos[1], w.toPos[2]]; piece.rot = [q[0], q[1], q[2], q[3]]
          }
          dropMovingPiece(was)
          if (furniture.gone(born.id)) piece.unlit = true
        } else { fell.pieces++; fell.cells += born.cells }
        moving.set(born.id, piece)
      }
      if (world.paged) applyPagedSbvAnswer(answer)
      // A street lamp, sign or pole that came down is drawn as itself and not as its cells (#1450).
      if (FURNITURE_ON) for (const f of told.felled) furniture.felled(f, moving.get(f.id), !far || far.live)
      if (lapBorn) streamHeld(HELD['mover born'], performance.now() - lapBorn)
      // How much a cut cut, for how hard it lands (cleave.ts `stats.much`), and whoever waits for it (`engine.cut`): all
      // it freed, though a wide building or a tower comes loose over later answers.
      const cleave = getCleave()
      if (answer.cleft) { if (cleave) cleave.stats.much = Math.min(1, Math.max(answer.cleftCells ?? 0, told.born.reduce((n, b) => n + b.cells, 0)) / 20000); for (const done of cleftWaiters.splice(0)) done() }
      if (told.poses.length) ragdolls.ingestPoses(told.poses)
      for (const l of told.live) if (l.detachedWheels) wheelsOff.set(l.id, l.detachedWheels); else wheelsOff.delete(l.id)
      if (!far || far.live) getEars()?.told(told, moving)
      for (const id of told.broke) { const p = moving.get(id); if (p) dropMovingPiece(p); moving.delete(id); furniture.gone(id) }
      // Something went up of itself: the cells it emptied came as edits, and this is its fire, smoke and shock.
      if (!far || far.live) {
        const pillars = getPillars()
        for (const { at, radius } of told.bursts) {
          const pages = world.paged, region = pages && smoke.blastRegion(at)
          if (pages && region) {
            const point = [...at] as V3, age = moverAge
            pages.smoke(region, mask => {
              if (pages === world.paged && age === moverAge) smoke.blast(point, radius, { region, smoke: mask })
            })
          } else smoke.blast(at, radius)
          shocks.push({ at, radius, t: folkClock.now() })
          pillars?.onBlast(at, radius)
          if (!far) deps.onBlast(at, radius)
          fell.bursts++
        }
      }
      // What the last step moved and this one did not lies where that step left it, not where it was drawn on to.
      if (step) {
        stepped++
        for (const piece of moving.values()) {
          const w = went.get(piece)
          if (w && w.step === stepped - 1) writePiecePose(piece, w, w.toPos[0], w.toPos[1], w.toPos[2], w.toRot[0], w.toRot[1], w.toRot[2], w.toRot[3])
        }
      }
      // Where each thing a step moved was before it and is now, for drawing it on (`drawAhead`). Moved by anything else
      // (set down, a blast), it has no way it went, and is drawn as said until two steps have moved it again.
      for (let i = 0; i < told.moves.length; i++) {
        const at = told.moves[i], piece = moving.get(at.id)
        if (!piece) continue
        let w = went.get(piece)
        if (!w) { w = makeWent(at.pos, at.rot); went.set(piece, w) }
        writePiecePose(piece, w, at.pos[0], at.pos[1], at.pos[2], at.rot[0], at.rot[1], at.rot[2], at.rot[3])
        if (!step) {
          w.hasFrom = false; w.step = -1
          w.toPos[0] = at.pos[0]; w.toPos[1] = at.pos[1]; w.toPos[2] = at.pos[2]
          w.toRot[0] = at.rot[0]; w.toRot[1] = at.rot[1]; w.toRot[2] = at.rot[2]; w.toRot[3] = at.rot[3]
        } else {
          // Told twice in one answer (a cut in the step, then the step's own word): the later place, the way kept.
          if (w.step !== stepped) {
            if (w.step === stepped - 1) {
              w.hasFrom = true
              w.fromPos[0] = w.toPos[0]; w.fromPos[1] = w.toPos[1]; w.fromPos[2] = w.toPos[2]
              w.fromRot[0] = w.toRot[0]; w.fromRot[1] = w.toRot[1]; w.fromRot[2] = w.toRot[2]; w.fromRot[3] = w.toRot[3]
            } else {
              w.hasFrom = false
            }
          }
          w.toPos[0] = at.pos[0]; w.toPos[1] = at.pos[1]; w.toPos[2] = at.pos[2]
          w.toRot[0] = at.rot[0]; w.toRot[1] = at.rot[1]; w.toRot[2] = at.rot[2]; w.toRot[3] = at.rot[3]
          w.at = tickAt; w.took = tickTook; w.step = stepped
        }
      }
      const rider = alive.riding
      if (step && rider && rider.id === drivingStep && folkSeen.size && getLocalRagdolls()) {
        const piece = moving.get(rider.id), motion = piece && went.get(piece)
        if (piece && motion?.hasFrom && motion.step === stepped) {
          strikePedestrians(piece.born, motion, answer.steppedSeconds ?? tickWorldDt, folkSeen.values(), getKnockByVehicle())
        }
      }
      const stepDt = answer.steppedSeconds ?? tickWorldDt
      const streetLife = getStreetLife()
      if (step && streetLife && stepDt > 0) {
        const minStepSq = (150 * stepDt) ** 2
        const nowMs = simClock.nowMs()
        const policeFeat = getPoliceFeat()
        livingIdsScratch.clear()
        for (let i = 0; i < alive.things.length; i++) livingIdsScratch.add(alive.things[i].id)
        for (const [id, piece] of moving) {
          if (piece.born.cells > 512 || livingIdsScratch.has(id)) continue
          const motion = went.get(piece)
          if (!motion?.hasFrom || motion.step !== stepped) continue
          const dx = motion.toPos[0] - motion.fromPos[0]
          const dy = motion.toPos[1] - motion.fromPos[1]
          const dz = motion.toPos[2] - motion.fromPos[2]
          const distSq = dx * dx + dy * dy + dz * dz
          if (distSq <= minStepSq || distSq >= 60 * 60) continue
          const dist = Math.sqrt(distSq)
          const dir: V3 = [dx / dist, dy / dist, dz / dist]
          const ballR = Math.max(2, Math.min(6, piece.born.size[0] * (piece.cell || 1) * 0.5))
          const carHit = streetLife.raycast(motion.fromPos, dir, dist + ballR)
          if (!carHit) continue
          let hitMap = ballCarHits.get(piece)
          if (!hitMap) ballCarHits.set(piece, hitMap = new Map())
          if (nowMs - (hitMap.get(carHit.id) ?? -9999) < 350) continue
          hitMap.set(carHit.id, nowMs)
          streetLife.hitCar(carHit.id, carHit.pos, dir, 'cannon', carHit.normal)
          policeFeat?.onVehicleHit(carHit.id, carHit.emergency === 'police', 'cannon', carHit.pos)
          debris.spark(carHit.pos, 14, { dir: carHit.normal, speed: 95, spread: 0.65, lasts: 0.4, size: 0.16 })
          smoke.paint(carHit.pos, [carHit.normal[0] * 14, carHit.normal[1] * 14 + 5, carHit.normal[2] * 14], [0.48, 0.46, 0.44], true)
          const vn = dir[0] * carHit.normal[0] + dir[1] * carHit.normal[1] + dir[2] * carHit.normal[2]
          if (vn < 0 && !far) {
            const speed = dist / stepDt
            const bounceSpeed = Math.min(220, speed * 0.45)
            const rx = dir[0] - 2 * vn * carHit.normal[0]
            const ry = dir[1] - 2 * vn * carHit.normal[1]
            const rz = dir[2] - 2 * vn * carHit.normal[2]
            const bouncePos: V3 = [
              carHit.pos[0] + carHit.normal[0] * (ballR + 0.5),
              carHit.pos[1] + carHit.normal[1] * (ballR + 0.5),
              carHit.pos[2] + carHit.normal[2] * (ballR + 0.5),
            ]
            const bounceVel: V3 = [rx * bounceSpeed, ry * bounceSpeed + 18, rz * bounceSpeed]
            piece.pos = bouncePos
            motion.hasFrom = false
            motion.toPos[0] = bouncePos[0]; motion.toPos[1] = bouncePos[1]; motion.toPos[2] = bouncePos[2]
            mover.postMessage({ pose: { id, pos: bouncePos, rot: [piece.rot[0], piece.rot[1], piece.rot[2], piece.rot[3]], vel: bounceVel, spin: [0, 0, 0] } } satisfies Ask)
          }
        }
      }
      for (let i = 0; i < told.gone.length; i++) {
        const at = told.gone[i], piece = moving.get(at.id)
        if (piece) { piece.pos = at.pos; piece.rot = at.rot }
      }
      if (!far && deps.onLoosePiecesStep && !(world.paged && answer.sbvDescs !== undefined) && (told.born.length > 0 || moving.size > 0 || told.gone.length > 0)) {
        const goneIds = told.gone.length ? told.gone.map((g) => g.id) : []
        deps.onLoosePiecesStep(told.born, moving, goneIds)
      }
      for (const { id } of told.gone) {
        const piece = moving.get(id)
        if (!piece) continue
        furniture.gone(id)
        moving.delete(id)
        lying.push({ piece, shown: 0 })
        // Dust of what it is made of, where it came to rest.
        const c = hue(piece.born.faces[1] >> 16), size = piece.born.size
        // Paler than the stuff itself, and as the screen shows it.
        if (piece.born.cells > 20) {
          smoke.dust(piece.pos, (size[0] + size[2]) / 4, Math.min(8, 2 + Math.round(piece.born.cells / 120)), [0.35 + 0.5 * c[0] ** 0.45, 0.35 + 0.5 * c[1] ** 0.45, 0.35 + 0.5 * c[2] ** 0.45])
          // And small bits of it, scattered round where it lies. They are for the eye only, and lie for most of a minute.
          debris.burst(piece.pos, (size[0] + size[2]) / 4, Math.min(10, 1 + Math.round(piece.born.cells / 70)), [c[0], c[1], c[2]], 0.9, 40, 0.45)
        }
      }
      if ((!far || far.live) && told.dust.length) {
        const hulks = alive.chunks().filter(chunk => chunk.cutKind === 4)
        let impactPuffs = 0
        let steelSparks = 0
        for (const d of told.dust) {
          const mat = d.kind & 15
          if (d.kind === (5 | (1 << 8))) {
            debris.dust(d.at, d.kind, d.amount, [0.88, 0.9, 0.92])
          } else if (mat === 11) {
            const nearHulk = hulks.some(chunk => {
              const at = moving.get(chunk.id)?.pos
              const radius = Math.max(...chunk.size) / chunk.per * .8
              return at && Math.hypot(d.at[0] - at[0], d.at[1] - at[1], d.at[2] - at[2]) < radius
            })
            const c = hue(d.kind)
            const glassCol: [number, number, number] = nearHulk
              ? [0.14, 0.19, 0.22]
              : [0.55 + c[0] * 0.45, 0.65 + c[1] * 0.35, 0.72 + c[2] * 0.28]
            debris.burst(d.at, 1.4, Math.min(48, Math.max(10, d.amount * 3)), glassCol, 0.14, 1.8, 0.72, true)
          } else if (mat === 15) {
            debris.burst(d.at, 1.2, Math.min(28, Math.max(8, d.amount * 3)), [0.95, 0.90, 0.72], 0.12, 1.5, 0.7, true)
            if (steelSparks < 8) {
              steelSparks++
              debris.spark(d.at, Math.min(12, Math.max(4, d.amount * 2)), { speed: 75, lasts: 0.35, size: 0.14 })
            }
          } else {
            const nearHulk = hulks.some(chunk => {
              const at = moving.get(chunk.id)?.pos
              const radius = Math.max(...chunk.size) / chunk.per * .8
              return at && Math.hypot(d.at[0] - at[0], d.at[1] - at[1], d.at[2] - at[2]) < radius
            })
            const c = hue(d.kind)
            const col: [number, number, number] = nearHulk ? [HERO_SOOT[0], HERO_SOOT[1], HERO_SOOT[2]] : [c[0], c[1], c[2]]
            if (mat === 10) {
              debris.burst(d.at, 1.3, Math.min(32, Math.max(6, d.amount * 3)), col, 0.24, 2.2, 0.55, 'splinter')
              if (impactPuffs < 6 && d.amount >= 2) {
                impactPuffs++
                smoke.paint(d.at, [0, 4, 0], [0.45 + 0.45 * col[0], 0.42 + 0.45 * col[1], 0.36 + 0.45 * col[2]], true)
              }
            } else if (mat === 12) {
              debris.dust(d.at, d.kind, Math.max(3, d.amount), col)
              if (!nearHulk && steelSparks < 8) {
                steelSparks++
                debris.spark(d.at, Math.min(16, Math.max(6, d.amount * 3)), { speed: 95, lasts: 0.40, size: 0.15 })
              }
            } else if (mat === 2 || mat === 6 || mat === 7 || mat === 8 || mat === 9) {
              debris.dust(d.at, d.kind, Math.max(3, d.amount), col)
              if (impactPuffs < 6) {
                impactPuffs++
                smoke.paint(d.at, [0, 3.5, 0], [0.42 + 0.45 * col[0] ** 0.5, 0.42 + 0.45 * col[1] ** 0.5, 0.42 + 0.45 * col[2] ** 0.5], true)
              }
            } else {
              debris.dust(d.at, d.kind, d.amount, col)
            }
          }
          fell.dust += d.amount
        }
      }
      setBodies(answer.bodies)
      burning = answer.burning
      running = answer.flowing || answer.released
      if (told.water) {
        lastWaterWindow = told.water
        water.set(told.water)
      }
      if (told.fire) {
        const prev = getFlames()
        setFlames(told.fire)
        if (prev !== EMPTY_FLAMES && prev.buffer !== told.fire.buffer) releaseBuffer(prev.buffer)
      }
      if (!burning && getFlames().length) {
        const prev = getFlames()
        setFlames(EMPTY_FLAMES)
        if (prev !== EMPTY_FLAMES) releaseBuffer(prev.buffer)
      }
      fell.most = Math.max(fell.most, answer.bodies)
      if (answer.released) {
        fell.ms = answer.ms
        // Broken by hand, a device says so too: what came loose and how the frames are.
        if (!flying) { report.hand = { ...fell, fps: Math.round(1000 / getFrameMs()), scale: getScale() }; void post('hand') }
      } else {
        fell.stepMs = answer.ms
        fell.worstMs = Math.max(fell.worstMs, answer.ms)
        fell.tried = answer.tried
        if (answer.step) {
          const steps = answer.steps ?? Math.round((answer.steppedSeconds ?? tickWorldDt) * 120)
          fell.steps = steps
          fell.worstSteps = Math.max(fell.worstSteps, steps)
          paceProbe.noteMoverStep(steps, answer.ms)
        }
      }
    } finally {
      const end = performance.now()
      const elapsed = end - t0
      if (elapsed >= 1) noteBusy('worker', 'mover', t0, end)
      if (countHeard) spent.heard += elapsed
      if (answer.words?.buffer) releaseBuffer(answer.words.buffer)
      if (answer.sbvDescs?.buffer) releaseBuffer(answer.sbvDescs.buffer)
      if (answer.sbvPosF64?.buffer) releaseBuffer(answer.sbvPosF64.buffer)
      if (answer.rubbleStampWords?.buffer) releaseBuffer(answer.rubbleStampWords.buffer)
      streamHeld(HELD.mover, elapsed)
    }
  }
  // A world that refuses this page's ask says why, as text: a thing of someone else's in a lobby, or ground that has not come (#526).
  mover.onerror = (e) => { waiting = 0; setTicking(false); setTickSentAt(0); report.notes.push(`mover: ${e.message}`); if (joined && e.message.startsWith('the world refused: ')) over.notice(`Not done: ${e.message.slice(19, 219)}`, 6000) }
  // Things that live (#245): bodies that are kept, and driven by whoever rides them. In a shared world the world's
  // own process moves them, and this page says only what a rider asks.
  const streaks = shots(smoke, debris)

  /** Moves what is loose on by `dt` seconds: the worker is asked once a frame, and not again until it has answered. */
  const fallOn = (dt: number): void => {
    owed = Math.min(owed + dt, 0.1)
    if (putting.length && (performance.now() - putSince > 180 || getBodies() === 0)) put()
    // (Time stopped or wound back, the mover is not stepped: where things are is time's, rewind.ts. What the Cleave
    // holds up is moved on by the wall's clock with the step, `hang`.)
    const rewind = getRewind()
    const timeRuns = !rewind || rewind.state === 'live'
    const shadow = getShadow()
    // The sea and the rain that loose bodies meet (#166, `bodies_set_env`): told again when the rain changes, or the mover is new.
    const env = `${moverAge}:${Math.round(march.rain * 20)}`
    if (env !== envTold) { envTold = env; const msg = { env: { sea: 0, rain: Math.round(march.rain * 20) / 20 } } satisfies Ask; if (!far) mover.postMessage(msg); shadow?.postMessage(msg) }
    if (!far && timeRuns && (getBodies() > 0 || burning > 0 || running || hangOwed > 0) && !getTicking()) {
      const rider = getAlive().riding
      stepRide = rider
      drivingStep = rider && !repositioned.has(rider.id) && (rider.controls ?? 'drive') === 'drive' ? rider.id : 0
      repositioned.clear()
      setTicking(true); setTickSentAt(performance.now()); tickAt = frameAt; tickTook = owed; tickWorldDt = owed * getWorldPace()
      mover.postMessage({ tick: tickWorldDt, ...(hangOwed > 0 ? { hang: Math.min(hangOwed, 0.1) } : {}) } satisfies Ask)
      owed = 0; hangOwed = 0
    }
    if (!far && (silent(moverWorker) > moverPatience || (getTicking() && getTickSentAt() > 0 && performance.now() - getTickSentAt() > moverPatience))) {
      const stalled = getTicking() && silent(moverWorker) <= moverPatience
      const ms = stalled ? Math.round(performance.now() - getTickSentAt()) : silent(moverWorker)
      if (stalled) report.notes.push(`mover stalled on step (${ms} ms)`)
      loseMover(moverWorker, { cause: stalled ? 'stalled' : 'silent', message: stalled ? `mover stalled on step (${ms} ms)` : `mover silent (${ms} ms)` })
    }
    if (shadow && silent(shadow) > moverPatience) loseShadow(shadow, `shadow silent (${silent(shadow)} ms)`)
    if (getBodies() === 0 && burning === 0 && !running) owed = 0
    const worldDt = dt * getWorldPace()
    if (worldDt > 0) {
      const flames = getFlames()
      if (!off.has('flames')) for (let i = 0; i < flames.length; i += 3) smoke.flame([flames[i], flames[i + 1], flames[i + 2]], worldDt)
      if (running) for (const at of water.landings) smoke.spray(at, worldDt)
    }
    // A body that is cells again is drawn until edited sectors (`stale`) finish rebuilding, without waiting on
    // distant unstreamed sectors (`wanted`) and with a hard frame cap so settled pieces never leak GPU buffers.
    const made = world.stats.stale === 0 && !world.paged?.pendingEdits
    lying = lying.filter((l) => { if ((++l.shown > 2 && made) || l.shown > 90) { dropMovingPiece(l.piece); return false } return true })
  }

  let shieldToldAt = -Infinity
  const blockIfShielded = (): boolean => {
    if (!deps.isShielded?.()) return false
    const now = simClock.nowMs()
    if (now - shieldToldAt > 1500) {
      shieldToldAt = now
      over.notice('IDDQD: the city cannot be broken. Say iddqd again to let it.', 3000)
    }
    return true
  }

  /** A blast as it is made in the world this page draws: the cells it empties, its fire and smoke. */
  const struck = (at: readonly [number, number, number], radius: number, seen = true, displayHit?: number): void => {
    put()
    const start = performance.now()
    if (world.paged && !recoveringEdits && !adopted) {
      // Shared worlds reach here only on the authoritative echo. Never
      // post another blast or materialize a private room for an echo.
      const impact = seen ? { at, radius, region: smoke.blastRegion(at), rubble: !!getRubble() } : undefined
      submit(ball(at[0], at[1], at[2], radius, 0), true, { impact })
      noteBusy('edit', 'impact intent', start, performance.now())
      return
    }
    const struckKind = seen ? sampleStruckKind((x, y, z) => core.world_kind(x, y, z), at, radius) : 0
    const sampled = performance.now()
    if (sampled - start >= 1) noteBusy('edit', 'impact material', start, sampled)
    const crater = ball(at[0], at[1], at[2], radius, 0)
    if (displayHit !== undefined) pendingDisplayHits.set(crater, displayHit)
    change(crater)
    const changed = performance.now()
    if (changed - sampled >= 1) noteBusy('edit', 'crater', sampled, changed)
    if (seen) presentImpact(at, radius, struckKind)
  }

  const presentImpact = (at: readonly [number, number, number], radius: number, struckKind: number, prepared?: PreparedImpact) => {
    const changed = performance.now()
    const blastCol = struckKind ? hue(struckKind) : null
    // A glass chip scatters shards. A fireball would obscure the hole.
    if (radius !== 1 || (struckKind & 15) !== 11) smoke.blast(at, radius, prepared)
    noteBusy('edit', 'smoke burst', changed, performance.now())
    shocks.push({ at, radius, t: folkClock.now() })
    getEars()?.blast(at, radius)
    blasted(at, radius, blastCol ? [blastCol[0], blastCol[1], blastCol[2]] : undefined, prepared)
    const end = performance.now()
    noteBusy('edit', 'effects', changed, end)
  }

  /** A blast at a place (the world's finest cells), whatever is or is not there. */
  const strike = (at: readonly [number, number, number], radius = force, spark = sparks): void => {
    if (getResetInProgress() || blockIfShielded()) return
    getTelemetry()?.edit({ op: 'strike', at: [at[0], at[1], at[2]], radius, spark })
    fell.asks++
    waiting++
    if (world.paged && !far && !recoveringEdits && !adopted) {
      const start = performance.now()
      put()
      const crater = ball(at[0], at[1], at[2], radius, 0)
      submit(crater, true, { upper: true, impact: { at, radius, region: smoke.blastRegion(at), rubble: !!getRubble() } },
        { blast: [...at], radius, after: -1, spark })
      noteBusy('edit', 'impact intent', start, performance.now())
      return
    }
    // In local single-player (`!far`), apply blasts in FIFO arrival order (`after: -1`) so rapid clicking never
    // rewinds before earlier solver edits and triggers `blast_stream_overlap` cache invalidation.
    // In local single-player (`!far`), materialize any sealed upper-story window bays within glass-removal reach
    // BEFORE posting the blast to the mover so BOTH page and mover execute `room edit -> blast crater` in identical order.
    if (!far && !recoveringEdits && !adopted) {
      const start = performance.now()
      upperWindowMat.onBeforeBlast(at, radius)
      const end = performance.now()
      noteBusy('edit', 'upper windows', start, end)
    }
    const blast: V3 = [...at]
    const ask: Ask = { blast, radius, after: far ? heard : -1, spark }
    if (shopWindows) {
      // Flush older rubble first. The crater in struck() is the next
      // edit and its sequence survives both compaction and worker loss.
      put()
      ask.displayHit = world.editCount + 1
    }
    mover.postMessage(ask)
    // In a shared world the blast is made when the world says so (its echo), for everyone at once.
    if (!far) { struck(at, radius, true, ask.displayHit); deps.onBlast(at, radius) }
  }

  /** Breaks what is straight ahead. What it is made of decides how far the break goes (the core's kinds), and what that leaves unheld falls. Returns where, or null for sky. */
  const blast = async (radius = force, spark = sparks) => {
    if (getResetInProgress()) return null
    const age = moverAge, v = view(), hit = await march.pick(v)
    if (!hit || getResetInProgress() || moverAge !== age) return null
    // A little inside the face, so a wall is broken through and not grazed.
    const at = v.eye.map((e, a) => Math.round(e + v.forward[a] * (hit.t + radius * 0.3))) as [number, number, number]
    strike(at, radius, spark)
    const colour = hit.colour ? colours.subarray(hit.colour * 4, hit.colour * 4 + 3) : stuff.subarray(hit.material * 8, hit.material * 8 + 3)
    // Glass goes in many small pieces, the rest in fewer lumps; dust of the same stuff either way.
    const glass = hit.material === 11
    debris.burst(at, radius * (glass ? 2 : 1), Math.min(900, radius * radius * (glass ? 9 : 4)), [colour[0], colour[1], colour[2]], glass ? 0.5 : 1.1)
    return { at, ...hit }
  }

  return {
    sparks,
    force,
    far,
    mover,
    get moverWorker() { return moverWorker },
    get moverWasmBytes() { return moverWasmBytes },
    get lastMoverFailure() { return lastMoverFailure },
    get moverPatience() { return moverPatience },
    set moverPatience(ms: number) { moverPatience = ms },
    get moverAge() { return moverAge },
    set moverAge(age: number) { moverAge = age },
    get moverLosses() { return moverLosses },
    set moverLosses(n: number) { moverLosses = n },
    get aheadOn() { return aheadOn },
    set aheadOn(on: boolean) { aheadOn = on },
    moving,
    went,
    get lying() { return lying },
    set lying(next) { lying = next },
    get putting() { return putting },
    asked,
    get heard() { return heard },
    set heard(n: number) { heard = n },
    get waiting() { return waiting },
    set waiting(n: number) { waiting = n },
    get owed() { return owed },
    set owed(n: number) { owed = n },
    get burning() { return burning },
    set burning(n: number) { burning = n },
    get running() { return running },
    set running(on: boolean) { running = on },
    get adopted() { return adopted },
    set adopted(on: boolean) { adopted = on },
    get hangOwed() { return hangOwed },
    set hangOwed(n: number) { hangOwed = n },
    get moverHanging() { return moverHanging },
    set moverHanging(n: number) { moverHanging = n },
    get asleepUnsupported() { return asleepUnsupported },
    set asleepUnsupported(v) { asleepUnsupported = v },
    fell,
    stale,
    get invisibleHit() { return invisibleHitCount },
    wheelsOff,
    ragdollMade,
    cleftWaiters,
    streaks,
    hue,
    change,
    clearPutting,
    put,
    drawAhead,
    leaning,
    fallOn,
    blockIfShielded,
    blast,
    strike,
    struck,
    breachUpperWindow,
    upperWindows,
    registerRegion: (regionRegister) => {
      if (far || !moverWorker) return Promise.resolve(0)
      return new Promise<number>((resolve) => {
        regionMade.push(resolve)
        mover.postMessage({ regionRegister } satisfies Ask)
      })
    },
    detachRegion: (regionDetach) => { if (!far) mover.postMessage({ regionDetach } satisfies Ask) },
    registerBreakaway: (breakawayRegister) => {
      if (far || !moverWorker) return Promise.resolve(0)
      return new Promise<number>((resolve) => {
        breakawayMade.push(resolve)
        mover.postMessage({ breakawayRegister } satisfies Ask)
      })
    },
    checkBrickStructure: (structuralBrickCheck) => { if (!far) mover.postMessage({ structuralBrickCheck } satisfies Ask) },
    waitMoverCollision,
    setMoverLost: (fn: () => void) => { moverLost = fn },
    pauseForRecovery() {
      recoveringEdits = true
      pendingRecoveryEdits.length = 0
    },
    rebindGpu(next) {
      world = next.world
      farModel = next.farModel
      march = next.march
      sbvEnsureInFlight = false
      sbvEnsureRetryAt = 0
      clearDynamicSbvState()
      if (next.staff) staff = next.staff
      if (next.falling) {
        const nextFalling = next.falling
        falling = nextFalling
        // Recreate GPU piece handles for all surviving loose bodies so pose-only mover replies render on the new device.
        for (const [id, oldP] of moving) {
          if (!oldP.born) continue
          const nextP = nextFalling.add(oldP.born)
          nextP.pos = [oldP.pos[0], oldP.pos[1], oldP.pos[2]]
          nextP.rot = [oldP.rot[0], oldP.rot[1], oldP.rot[2], oldP.rot[3]]
          nextP.cell = oldP.cell
          nextP.skin = oldP.skin
          nextP.hero = oldP.hero
          nextP.opening = oldP.opening
          nextP.ghost = oldP.ghost
          nextP.meshDrawn = oldP.meshDrawn
          nextP.unlit = oldP.unlit
          nextP.lamps = oldP.lamps
          nextP.parked = oldP.parked
          nextP.strobes = oldP.strobes
          nextP.deform = oldP.deform
          nextP.cracks = oldP.cracks
          nextP.lampMask = oldP.lampMask
          const w = went.get(oldP)
          if (w) { went.delete(oldP); went.set(nextP, w) }
          moving.set(id, nextP)
        }
      }
      if (next.smoke) smoke = next.smoke
      if (next.debris) debris = next.debris
      if (next.water) water = next.water
      if (next.ragdolls) ragdolls = next.ragdolls
      attachWorldHooks(world)
      // Replay any edits that arrived from the mover worker while GPU acquisition/pipeline rebuild was in flight.
      recoveringEdits = false
      if (pendingRecoveryEdits.length > 0) {
        const queued = pendingRecoveryEdits.splice(0)
        for (let i = 0; i < queued.length; i++) {
          const { edit, farToo } = queued[i]
          if (!adopted) world.edit(edit)
          if (farToo) farModel.edited(edit.box)
        }
      }
      if (lastWaterWindow) water.set(lastWaterWindow)
    },
  }
}
