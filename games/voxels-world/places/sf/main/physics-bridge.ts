// Mover worker lifecycle, loose-body poses, edit batching, physics steps and blast presentation.
import { playerImpactSpeed } from '../../../../../engine/page/damage-events.ts'
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import { BAY, FURNITURE_ON, ON as BAY_ON, STREAM, TIER, TIER_CODE, levels, share, silent } from '../../../../../engine/page/bay.ts'
import type { ReactionRequest } from '../../../../../engine/page/paged-effects.ts'
import { DisplayHits, moverEdit, replayEdits, stream } from '../../../../../engine/page/edits.ts'
import { createUpperWindowMaterializer, UPPER_PARALLAX_ON } from '../../../../../engine/page/upper-window.ts'
import type { Edit, TransientEditGroup } from '../../../../../engine/page/edits.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Thing } from '../../../../../engine/page/living.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { Answer, Ask, DisplayReceipt } from '../../../../../engine/page/mover.ts'
import { paceProbe } from '../../../../../engine/page/pace-probe.ts'
import { asOf, bodyLine, type BodyTrack } from '../../../../../engine/page/body-track.ts'
import { AHEAD_K_MOST, AHEAD_MOST, STRUCK_ROAD_LOAD, type Placed, type Told } from '../../../../../engine/page/told.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import { sampleStruckKind } from '../../../../../engine/page/avbd-rubble.ts'
import { SHOP_WINDOWS } from '../../../../../engine/page/storefront-layout.ts'
import { noteBusy } from '../../../../../engine/page/stall-blame.ts'
import { HELD, streamHeld, streamOn } from '../../../../../engine/page/stream-probe.ts'
import { fallenTrees } from '../../../../../engine/page/fallen-trees.ts'
import { fallenFittings } from '../../../../../engine/page/fitting-wire.ts'
import { furniture, type Near } from '../../../../../engine/page/street-furniture.ts'
import { releaseBuffer, retireCoreEdits, supportsDisplayCuts, writeWorldEdit } from '../../../../../engine/page/wasm.ts'
import type { Flowing } from '../../../../../engine/page/water.ts'
import { worldMarks } from '../../../../../engine/page/world-marks.ts'
import { M, type Went } from '../../../../../engine/page/main/types.ts'
import {
  makeWent,
  writePiecePose,
  type FellStats,
  type MoverBridge,
  type MoverBridgeDeps,
  type MoverFailure,
  type MoverProxy,
  type V3,
} from './physics-bridge-contract.ts'
import { computeRimSparkState } from '../../../../../engine/page/vehicle-damage-tires.ts'
import type { PreparedImpact } from '../../../../../engine/page/paged-effects.ts'
import { POWERED_STRIKE, type Strike, type StrikePort } from './local-strike.ts'
import { impactFloor, impactReveal } from './impact-reveal.ts'
import { createBlastLatencyTracker, type PendingBlastLatency } from '../../../../../engine/page/spells.ts'
import { noteCoreDropped } from '../../../../../engine/page/core-dropped.ts'
import { createPagedSbvBridge } from './physics-sbv-bridge.ts'
import { KNOCK_SPIN, spinOf, spinOn, TURN_EASE, TURN_FAR, TURN_ON, TURN_STEP, turnOn } from './car-turns.ts'
import {
  auditInvisibleHits,
  createBallCarCollider,
  emitSettledPieceEffects,
  emitToldDustEffects,
  rebindSurvivingPieces,
} from './physics-mover-effects.ts'

export type { Went } from '../../../../../engine/page/main/types.ts'
export { makeWent } from './physics-bridge-contract.ts'
export type { FellStats, MoverBridge, MoverBridgeDeps, MoverFailure, MoverProxy } from './physics-bridge-contract.ts'

export { createPersonShadow } from './person-shadow.ts'
export type { ArrivalState, PersonShadowDeps, PersonShadowController } from './person-shadow.ts'

type LocalImpact = 'explosion' | typeof POWERED_STRIKE
const MAX_TICK_DEBT = 2 * AHEAD_MOST
/** The mover's solver step, seconds (the core's `STEP`): as much as its pose horizon can shrink by from one answer to the next. */
const SOLVER_STEP = 1 / 120
/** A blow this hard (cells a second) may bend a wheel or wear a panel. */
const HURTS_FROM = 25
const EMPTY_FLAMES = new Float32Array(0)
const NO_WORDS = new Float32Array(0)
const sameWords = (a: Float32Array, b: Float32Array): boolean => a.length === b.length && a.every((v, k) => v === b[k])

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
    getThrown,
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
  /** The soles of a powered runner whose walls tear: the dust leaves them seen (#2969). Each pool of smoke is told once, `soleSmoke` the last. */
  const runnerSoles = () => mover.localStrike?.soles?.() ?? null
  let soleSmoke: typeof smoke | null = null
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
  // `?shared=1`: the world is the one the page server keeps for everyone (world.ts), and this page is a view of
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
  const shopWindows = !far && BAY_ON && SHOP_WINDOWS && supportsDisplayCuts(getInner())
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
    w.onFloor = tile => { if (!getResetInProgress() && w === world) getRubble()?.applyFloor(tile) }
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
        fallenTrees.changed()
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
    mover.localStrike?.reset()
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
  if (!far) moverWorker = hireMover()
  if (FURNITURE_ON && !far) {
    furniture.onUploaded = (tx, tz, ready) => {
      moverWorker?.postMessage({ furnitureReady: { tiles: [[tx, tz, ready ? 1 : 0]] } })
    }
    furniture.onCellsOnly = () => {
      moverWorker?.postMessage({ furnitureLockstep: { on: false, tileSize: furnitureTileSize() } })
    }
  }
  const repositioned = new Set<number>()
  // Something was put down, pushed or thrown since the last step was asked for. An answer already on its way knows nothing
  // of it, and may say that nothing moves: with no body moving no step is asked for again, so a car put down in North Beach
  // now and then hung where it was put (#1972).
  let woken = false
  const wake = (): void => { if (!far) woken = true; setBodies(Math.max(getBodies(), 1)) }
  // There is at most one outstanding solo step. It belongs to the rider
  // who submitted it, even if they leave or switch cars before the reply.
  let stepRide: Thing | null = null
  // Only edit messages wait for their room-before-cut result. Drive,
  // walk, pose, step and drawAhead continue on the mover's existing clock.
  const pendingMoverEdit = new WeakMap<Int32Array, Ask[]>()
  const mover: MoverProxy & StrikePort = far ? (far as never) : {
    shopWindows,
    // While a lost mover waits for the next (#398) there is nobody to ask: what is asked meanwhile is let go, as the next
    // is told the world afresh (`moverLost`); a step let go is not waited for, so the stall watchdog does not fire on it.
    postMessage: (ask: Ask) => {
      const queued = ask.edit && pendingMoverEdit.get(ask.edit)
      if (queued) { queued.push(ask); return }
      if (mover.localStrike && (ask.forget || (ask.vanish ?? ask.place?.id) === getMe().id)) mover.localStrike.reset()
      if (ask.forget) {
        // Both a local reset and Workbench stage clearing restart the
        // edit sequence. Reject old replies even during rehire backoff.
        moverAge++
        pendingDisplayHits.clear()
        receipt = undefined
        heard = waiting = owed = hangOwed = moverHanging = 0
        repositioned.clear()
        woken = false
        stepRide = null
        drivingStep = leftStep = 0
        for (const done of ragdollMade.splice(0)) done(0)
        for (const done of cleftWaiters.splice(0)) done()
        for (const done of regionMade.splice(0)) done(0)
        for (const done of breakawayMade.splice(0)) done(0)
        setTicking(false)
        setTickSentAt(0)
        clearDynamicSbvState()
        blastLatency.clear()
      }
      if (moverWorker) {
        const placement = ask.place ?? ask.pose
        if (placement) {
          repositioned.add(placement.id)
          const piece = moving.get(placement.id)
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
    const eagerNear = deliveryAsked || scenarioAsked || query.has('at') || directLL || Boolean(LOCAL)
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
    if (!STREAM || far || getPodiumActive()) return Promise.resolve(true)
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
  const pagedSbv = createPagedSbvBridge({
    moving,
    getWorld: () => world,
    getMarch: () => march,
    getFarModel: () => farModel,
    getMoverAge: () => moverAge,
    mover,
    spoiled,
    markGiEditPending,
    onRubbleSettled: deps.onRubbleSettled,
    onRubbleRejected: deps.onRubbleRejected,
    onSbvUpdate: deps.onSbvUpdate,
  })
  const clearDynamicSbvState = () => pagedSbv.clear()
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
  // Two scratch pools keep both borrowed samples alive until the next reply.
  // The whole-step Went history remains available to traffic, rewind and hits.
  const drawPools = [createToldScratch(), createToldScratch()]
  const samples = new WeakMap<Went, { from: Placed; to: Placed; step: number }>()
  let poseHorizon = Infinity
  let aheadOn = query.get('ahead') !== '0', frameAt = 0, tickAt = 0, tickPostedAt = 0, tickWorldDt = 0, stepped = 0
  /** How much time a step moved on (s): the core takes less than it was asked for when it is busy, and the mover asks for less. */
  const steppedFor = (answer: Pick<Answer, 'steps' | 'steppedSeconds'>) => answer.steps === undefined ? answer.steppedSeconds ?? tickWorldDt : answer.steps / 120
  // A car must be driven throughout this solver step. Placing it starts a new path at its destination.
  let drivingStep = 0
  /** The car this step may knock people down with if nobody is in it when the answer comes: the one they were driving, or
   * the one they left rolling (`alive.left`). */
  let leftStep = 0
  // Only the rider needs continuity across a late reply. Keep the previous
  // draw independent of both the pooled solver records and the piece buffers.
  let drawnRide: Went | undefined
  /** Whether the car that is driven was knocked in the last step, and which car that was: another just got into has not been heard of. */
  let rideKnocked = false, knockedOf = 0, speedAfterKnock = 0
  const lastDraw: V3 = [0, 0, 0]
  /** How that car was drawn turned, for which step, and how fast its last step turned it (radians a second). */
  const lastTurn: [number, number, number, number] = [0, 0, 0, 1], spin: V3 = [0, 0, 0]
  let turnedRide: Went | undefined, turnedStep = 0
  /** How far (radians, about the world's axes) it is still drawn turned from where its last step says, dying away. */
  const slip: V3 = [0, 0, 0], past: V3 = [0, 0, 0]
  /** How far (radians) `rot` is turned past `to` the way the last step turned it. */
  const pastBy = (to: Placed['rot'], rot: Placed['rot']): number => {
    spinOf(to, rot, 1, past)
    return (past[0] * spin[0] + past[1] * spin[1] + past[2] * spin[2]) / Math.hypot(spin[0], spin[1], spin[2])
  }
  const landing: Piece[] = []
  /** What the step just heard did to how the driven car turns. */
  const noteRideTurn = (told: Told): void => {
    const piece = drivingStep ? moving.get(drivingStep) : undefined, w = piece && went.get(piece), pair = w && samples.get(w)
    const known = knockedOf === drivingStep, [x, y, z] = spin
    if (w && pair && pair.step === stepped && w.took > 0) spinOf(pair.from.rot, pair.to.rot, w.took, spin)
    else spin[0] = spin[1] = spin[2] = 0
    // (Touching alone says little: a kerb, a rub along a wall or the road under the sills does for seconds at a time.)
    rideKnocked = told.struck.some((s) => (s.a === drivingStep || s.b === drivingStep) && !(s.flags & STRUCK_ROAD_LOAD)) ||
      (known && Math.hypot(spin[0] - x, spin[1] - y, spin[2] - z) > KNOCK_SPIN && told.live.some((l) => l.id === drivingStep && l.touches > 0))
    if (rideKnocked) speedAfterKnock = told.live.find(l => l.id === drivingStep)?.horizontalSpeed ?? 0
    knockedOf = drivingStep
  }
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
  // In a shared world the steps are the server's, and each place comes with when it was so (#2387): what moves is drawn
  // between two of them, and the car driven here on from the last (body-track.ts). Places without a time are drawn as they come.
  const solid = (x: number, y: number, z: number) => core.world_kind(x, y, z) !== 0, tracks = new WeakMap<Piece, BodyTrack>()
  let line = bodyLine(solid)
  if (far) far.carrier = (ref) => {
    for (const thing of getAlive().things) if (thing.ref === ref) { const piece = moving.get(thing.id); return piece && tracks.get(piece) }
    return undefined
  }
  const drawTold = (world: Link, now: number): void => {
    line.draw(asOf(world.clock() * 1000, performance.now(), now))
    // (A passenger's car is another's: drawn as the world tells it, not ahead of it.)
    const ride = getAlive().driving, mine = ride ? moving.get(ride.id) : undefined
    for (const piece of moving.values()) {
      const track = tracks.get(piece), w = went.get(piece)
      if (!track || !w || !track.draw(piece === mine, piece.born)) continue
      const { pos, rot } = track
      writePiecePose(piece, w, pos[0], pos[1], pos[2], rot[0], rot[1], rot[2], rot[3])
    }
  }
  /** Draws each thing the last step moved on to the time of this frame. */
  const drawAhead = (now: number): void => {
    const elapsed = (now - frameAt) / 1000
    const previous = drawnRide, turned = turnedRide
    drawnRide = turnedRide = undefined
    frameAt = now
    if (!aheadOn) return
    const pace = getWorldPace()
    if (pace <= 0) return
    // Express both intervals at wall pace in slow motion so the 4 ms guard
    // still tests the frame gap when the weapon wheel slows the simulation.
    const rate = Math.min(1, pace)
    pagedSbv.drawAhead(now, pace)
    if (far) { drawTold(far, now); return }
    const rider = drivingStep ? moving.get(drivingStep) : undefined
    for (const piece of moving.values()) {
      const w = went.get(piece)
      if (!w || w.step !== stepped || !w.hasFrom) continue
      const nextFlip = !w.flip
      const dp = nextFlip ? w.drawPosA : w.drawPosB
      const dr = nextFlip ? w.drawRotA : w.drawRotB
      const pair = samples.get(w)
      const sample = pair?.step === stepped ? pair : undefined
      const from = sample?.from, to = sample?.to
      // Off the desktop city the horizon is five steps at most (41.7 ms), which an answer two frames apart is older than:
      // both frames were drawn at it, and the driven car stood for a frame and then turned a whole answer at once
      // (#1924). While the next step is out it goes on past the horizon, at the pace that step will cover its ask (the
      // solver takes no more than the horizon of it), and never past where that step's answer would draw it at the same
      // moment (which is no more than twice its step past the sample). An answer every frame draws as before. Not when it was knocked.
      const capped = piece === rider && poseHorizon < AHEAD_MOST - 1e-6
      const next = Math.min(tickWorldDt, poseHorizon)
      let horizon = poseHorizon
      const driving = capped && knockedOf === drivingStep && getAlive().riding?.id === drivingStep
      const pending = driving && !rideKnocked && getTicking() && tickAt > w.at && tickWorldDt > 0
      const out = pending ? Math.max(0, (now - tickAt) * pace / 1000) : 0
      if (pending) {
        horizon += Math.max(0, Math.min(out * next / tickWorldDt, next - Math.max(SOLVER_STEP, poseHorizon - out, poseHorizon - AHEAD_K_MOST * next)))
      }
      const extended = horizon > poseHorizon
      const ahead = Math.min((now - w.at) * pace / 1000, horizon)
      // A hitch cannot advance the next sample beyond the solver's budget.
      if (!extrapolatePose(from?.pos ?? w.fromPos, from?.rot ?? w.fromRot, to?.pos ?? w.toPos, to?.rot ?? w.toRot,
        ahead / rate, w.took / rate, dp, dr)) continue
      const full = piece === rider && Math.abs(poseHorizon - AHEAD_MOST) < 1e-6
      // Include the request already in flight and the time the bridge can still deliver.
      const sent = Math.min(AHEAD_MOST, Math.max(0, tickAt - w.at) / 1000)
      const reach = pace === 1 ? sent + MAX_TICK_DEBT : AHEAD_MOST * rate
      const settling = driving && !rideKnocked && previous === w
      if (driving && rideKnocked && from && to) {
        // A glancing strike may leave the car at road speed. Keep the ordinary prediction,
        // limited by the speed after impact so the approach to a wall cannot carry it through.
        const travel = Math.hypot(to.pos[0] - from.pos[0], to.pos[2] - from.pos[2])
        const scale = travel > 0 ? Math.min(1, speedAfterKnock * w.took / travel) : 0
        for (let a = 0; a < 3; a++) dp[a] = to.pos[a] + (dp[a] - to.pos[a]) * scale
      } else if ((full || pending || settling) && from && to) {
        // A short sample can run out of its two intervals before the next answer (#1924).
        // The tick can advance by 'next', then draw on by its age, within its own horizon
        // (which can shrink by one solver step). A strike can also restore the two-sample
        // guard on the reply, so never borrow more than twice the pending step.
        const limit = full ? reach : Math.min(AHEAD_MOST * rate,
          pending ? next + Math.min(out, AHEAD_K_MOST * next, Math.max(0, poseHorizon - SOLVER_STEP)) : poseHorizon)
        const k = Math.min(Math.max(0, (now - w.at) * pace / 1000), limit) / w.took
        // With no answer the piece still holds the previous draw. It may already have
        // stopped at twice a short sample. Start there so releasing that cap cannot jump.
        const last = pending ? piece.pos : lastDraw
        const dt = elapsed * pace / w.took
        let error2 = 0
        for (let a = 0; a < 3; a++) {
          const travel = to.pos[a] - from.pos[a]
          dp[a] = to.pos[a] + travel * k
          lastDraw[a] = last[a] + travel * dt
          error2 += (dp[a] - lastDraw[a]) ** 2
        }
        // Follow the new velocity immediately. Ease small prediction errors
        // over subsequent draws, never a placement or a hard collision.
        const ease = (pending || previous === w) && elapsed > 0 && elapsed <= AHEAD_MOST && error2 > 0.25 ** 2 && error2 < 3 ** 2
        if (ease) {
          const fraction = 0.25 / Math.sqrt(error2)
          for (let a = 0; a < 3; a++) dp[a] = lastDraw[a] + (dp[a] - lastDraw[a]) * fraction
          if (capped) {
            // Easing must stop at the same reach, even if the worker never replies.
            const distance = Math.hypot(dp[0] - to.pos[0], dp[1] - to.pos[1], dp[2] - to.pos[2])
            const most = Math.hypot(to.pos[0] - from.pos[0], to.pos[1] - from.pos[1], to.pos[2] - from.pos[2]) * limit / w.took
            if (distance > most) for (let a = 0; a < 3; a++) dp[a] = to.pos[a] + (dp[a] - to.pos[a]) * most / distance
          }
        }
        for (let a = 0; a < 3; a++) lastDraw[a] = dp[a]
        if (full || pending || ease) drawnRide = w
      }
      // (A capped car is eased only from a frame drawn past its horizon, until what that left has died away.)
      if ((full || (capped && (extended || turned === w))) && from && to) {
        // It turns on with it. Held to twice what the step covered, a car in a hard turn lost 3 degrees in a frame of
        // 100 ms and had them back in the next (#1924). No further past that than `TURN_ON`, and not at all when it was
        // knocked: what a knock spins stops as suddenly.
        const free = !rideKnocked && knockedOf === drivingStep
        const guarded = Math.min(AHEAD_K_MOST, AHEAD_MOST * rate / w.took)
        if (free && full) turnOn(from.rot, to.rot, Math.min(guarded, Math.max(0, ahead) / w.took), Math.min(Math.max(0, (now - w.at) * pace / 1000), reach) / w.took, dr)
        // A late step that turned it otherwise than was drawn (the wheel swung over meanwhile) is eased into: what was
        // drawn goes on at the new step's rate, and how far that is off dies away. It is never drawn on past the limits
        // above, as far as they ever reach from this step, nor past where it was drawn if that was further.
        if (!free || turned !== w || elapsed <= 0 || getAlive().riding?.id !== drivingStep) slip[0] = slip[1] = slip[2] = 0
        else {
          const step = Math.hypot(spin[0], spin[1], spin[2]) * w.took
          // (A capped car is predicted no further than one step past its horizon, within the guard of any other.)
          const limit = full ? Math.max(guarded * step, Math.min(reach / w.took * step, guarded * step + TURN_ON)) : Math.min(guarded, poseHorizon / w.took + 1) * step
          const most = step > 1e-6 ? Math.max(pastBy(to.rot, lastTurn), limit) : Infinity
          if (turnedStep !== stepped) {
            // (At the pace a capped car's steps cover what is asked of them.)
            spinOn(lastTurn, spin, elapsed * pace * (capped && tickWorldDt > 0 ? next / tickWorldDt : 1))
            spinOf(dr, lastTurn, 1, slip)
          }
          const off = Math.hypot(slip[0], slip[1], slip[2])
          const kept = off <= TURN_STEP || off >= TURN_FAR ? 0 : Math.min(Math.exp(-elapsed / TURN_EASE), 1 - TURN_STEP / off)
          for (let a = 0; a < 3; a++) slip[a] *= kept
          if (most < Infinity) {
            const turn = step / w.took, over = pastBy(to.rot, dr) + (slip[0] * spin[0] + slip[1] * spin[1] + slip[2] * spin[2]) / turn - most
            if (over > 0) for (let a = 0; a < 3; a++) slip[a] -= spin[a] / turn * over
          }
          spinOn(dr, slip, 1)
        }
        for (let i = 0; i < 4; i++) lastTurn[i] = dr[i]
        if (full || extended || slip[0] || slip[1] || slip[2]) { turnedRide = w; turnedStep = stepped }
      }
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
    fallenTrees.changed()
    deps.getStreetTrees?.()?.applyEdit(edit)
    spoiled.push({ box: edit.box })
    markGiEditPending()
    if (!world.paged || adopted) tellCore(edit)
    staff.changed(edit, true)
    getMe().edit(edit.words)
  }

  const struckAt = (at: readonly [number, number, number], radius: number): number => sampleStruckKind((x, y, z) => core.world_kind(x, y, z), at, radius)
  /** The worker owns the edit and the reaction decisions. The page sends
   * the committed order to the mover and presents the returned samples. */
  const submit = (edit: Edit, farToo: boolean, request: ReactionRequest, blast?: { ask: Ask; latency: PendingBlastLatency; source: LocalImpact }) => {
    const blastAsk = blast?.ask, blastLatencyEntry = blast?.latency
    const queued: Ask[] = []
    const age = moverAge
    if (!blastAsk && !request.breach) pendingMoverEdit.set(edit.words, queued)
    const rubble = getRubble()
    request.floors = rubble?.floors()
    if (farToo) Object.assign(request, farRequest(world))
    let resolve!: (ok: boolean) => void
    const promise = new Promise<boolean>(done => { resolve = done })
    let predictedIntent = 0
    const hit = request.impact, impact = hit && impactReveal((kind, prepared) => {
      presentImpact(hit.at, hit.radius, kind, blast?.source, prepared, blastLatencyEntry)
    }, () => age !== moverAge || getResetInProgress() ? null : struckAt(hit.at, hit.radius))
    const cancel = () => {
      impact?.cancel()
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
    // A local rocket is cancelled, not landed late, if the world must reopen.
    world.edit(edit, { request, cancel, onPredicted, fleeting: !!blastAsk, receive(reply) {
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
        if (blastLatencyEntry && !impact?.shown) blastLatency.enqueue(blastLatencyEntry)
        mover.postMessage(blastAsk)
      } else if (ackedPredict && !far && age === moverAge) mover.postMessage({ ackPredict: ackedPredict })
      if (impact?.shown && reply.impact?.floor) rubble?.applyFloor({ ...impactFloor(hit!.at, Boolean(reply.impact.deferFloor)), heights: reply.impact.floor })
      if (reply.impact) impact?.show(reply.impact.kind, reply.impact)
      else if (blastLatencyEntry) blastLatency.drop(blastLatencyEntry)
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
  const applyBallCarCollisions = createBallCarCollider()
  mover.onmessage = (e: MessageEvent<Answer>) => {
    const answer = e.data, t0 = performance.now()
    // (The bridge's own time of the ask: the watchdog's `tickSentAt` starts again on a blast's answer.)
    const waited = answer.step && tickPostedAt > 0 ? t0 - tickPostedAt : NaN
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
      if (!far) noteCoreDropped(answer.droppedSeconds)
      const told = readInto(answer.words, moverTold)
      const rideBefore = alive.riding, drivenBefore = !!rideBefore && alive.driving !== rideBefore
      const driver = step ? stepRide : rideBefore
      // A place command queued after this tick has already moved the car
      // locally. Keep real cuts and strikes, but discard the obsolete LIVE.
      // The next tick follows place on the worker's FIFO channel.
      // (Whoever drives by now may have got in after it, and it is they who would hear it.)
      const placed = [driver, rideBefore].filter((car) => car && repositioned.has(car.id)).map((car) => car!.id)
      if (placed.length) {
        const drop = (of: { id: number }[]) => { for (let i = of.length - 1; i >= 0; i--) if (placed.includes(of[i].id)) of.splice(i, 1) }
        drop(told.live)
        drop(told.wheels)
        drop(told.scrapes)
      }
      const speed = !far || far.live ? playerImpactSpeed(told.struck, rideBefore?.id ?? 0, far ? 0 : me.id, alive.tune.crashFeel >= 0.5) : 0
      if (speed > 0 || placed.length) drawnRide = undefined
      // (Its turn goes on through a road load: `noteRideTurn` says what knocks it.)
      if (placed.length) turnedRide = undefined
      const rideAt = speed > 0 && rideBefore ? told.moves.find(({ id }) => id === rideBefore.id)?.pos ?? alive.where(rideBefore)?.at : undefined
      const lapLiving = streamOn() ? performance.now() : 0
      alive.heard(answer, told)
      if (answer.tires?.length) {
        for (const t of answer.tires) {
          const th = alive.things.find((x) => x.id === t.id)
          if (!th) continue
          if (t.punctured === 0 && t.shredded === 0 && t.pressure.every((p) => p >= 0.999)) {
            th.tireState = undefined
          } else {
            th.tireState = { pressure: [...t.pressure], punctured: t.punctured, shredded: t.shredded }
          }
        }
      }
      if (answer.hurts) for (const { id, ...hurt } of answer.hurts) { const th = alive.things.find((x) => x.id === id); if (th) th.coreHurt = hurt }
      if (answer.repaired !== undefined) {
        const rep = alive.things.find((x) => x.id === answer.repaired)
        if (rep) rep.tireState = rep.coreHurt = undefined
      }
      // (A shared world's server tells this of a car it holds; here nobody did, and no wheel stood bent after a crash, #2590.)
      if (!far && told.struck.length) {
        const struck = alive.things.filter((x) => x.alive && x.motor.feet?.length && told.struck.some((s) => s.speed >= HURTS_FROM && (s.a === x.id || s.b === x.id))).map((x) => x.id)
        if (struck.length) mover.postMessage({ hurts: struck } satisfies Ask)
      }
      if (step) {
        for (const th of alive.things) {
          const shredded = th.tireState?.shredded ?? th.durableDamage?.tire_shredded ?? 0
          if (!shredded || !th.motor?.feet?.length) continue
          const piece = moving.get(th.id)
          if (!piece) continue
          const speedKmh = (th.state?.speed ?? 0) * 0.36
          const rimSparks = computeRimSparkState({
            pos: piece.pos,
            rot: piece.rot,
            com: piece.born.com,
            front: th.motor.front,
            feet: th.motor.feet,
            detachedWheels: th.state?.detachedWheels,
            wheelProfile: th.wheelProfile ?? th.ownWheels ?? th.hero?.wheels,
          }, shredded, speedKmh)
          if (!rimSparks.active) continue
          for (const c of rimSparks.corners) {
            debris.spark(c.contactWorld, c.sparkCount, { dir: c.sparkDir, speed: 46, spread: 0.65, lasts: 0.32, size: 0.14 })
          }
          const first = rimSparks.corners[0]
          if (first) getEars()?.rimScrape(th.id, first.contactWorld, rimSparks.scrapeIntensity, rimSparks.scrapePitch)
        }
      }
      // Body damage needs the pose at impact. Drawing and motion history
      // must never put the car back at that old position.
      if (placed.length) {
        for (let i = told.moves.length - 1; i >= 0; i--) if (placed.includes(told.moves[i].id)) told.moves.splice(i, 1)
      }
      if (lapLiving) streamHeld(HELD['mover living'], performance.now() - lapLiving)
      // What goes fast is seen in flight (shots.ts), once this page is up to date with its world.
      if (!far || far.live) streaks.heard(told, far ? undefined : step ? steppedFor(answer) : 0)
      if (!far) me.heard(answer, told)
      if (speed > 0) {
        const at = rideAt ?? me.feet?.at
        if (at) deps.onCollision(speed, at, Boolean(rideBefore), drivenBefore)
      }
      // Invisible-hit detector (#1613): log if the player/driven car strikes a world voxel or fells a pole
      // whose visual L0 sector or furniture tile has not uploaded to the GPU yet.
      if (!far && !getResetInProgress() && world.stats.made > 0) {
        invisibleHitCount += auditInvisibleHits(told, world, rideBefore?.id ?? 0, me.id, furnitureTileSize(), getTelemetry())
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
        deps.onRoadContact(driver, told, driver !== rideBefore || placed.length > 0)
      }
      if (shopWindows) pendingDisplayHits.accept(answer)
      if (lapEdits) streamHeld(HELD['mover edits'], performance.now() - lapEdits)
      const lapBorn = told.born.length && streamOn() ? performance.now() : 0
      let newLooseBorn = false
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
            const track = tracks.get(was)
            if (track) { track.shift(d[0], d[1], d[2]); tracks.set(piece, track); piece.pos = [...track.pos]; piece.rot = [...track.rot] }
          }
          dropMovingPiece(was)
          if (furniture.gone(born.id)) piece.unlit = true
          fallenTrees.reborn(born.id)
        } else { if (far && !moving.size) line = bodyLine(solid); fell.pieces++; fell.cells += born.cells; newLooseBorn = true }
        moving.set(born.id, piece)
      }
      if (newLooseBorn && answer.spawned === undefined && answer.figure === undefined) {
        blastLatency.onFirstBodyBorn(performance.now())
      } else if (answer.bodies === 0 && answer.spawned === undefined && answer.figure === undefined) {
        blastLatency.flushUnborn()
      }
      if (world.paged) pagedSbv.applyAnswer(answer)
      // A street lamp, sign or pole that came down is drawn as itself and not as its cells (#1450).
      // A fitting's fall comes the same way, with its own id where a lamp's kind would be (#2647).
      // So does a street tree's, with the tree's (#2647).
      for (const f of told.felled) if (!fallenFittings.felled(f) && !fallenTrees.felled(f, moving.get(f.id)) && FURNITURE_ON) furniture.felled(f, moving.get(f.id), !far || far.live)
      if (lapBorn) streamHeld(HELD['mover born'], performance.now() - lapBorn)
      // How much a cut cut, for how hard it lands (cleave.ts `stats.much`), and whoever waits for it (`engine.cut`): all
      // it freed, though a wide building or a tower comes loose over later answers.
      const cleave = getCleave()
      if (answer.cleft) { if (cleave) cleave.stats.much = Math.min(1, Math.max(answer.cleftCells ?? 0, told.born.reduce((n, b) => n + b.cells, 0)) / 20000); for (const done of cleftWaiters.splice(0)) done() }
      if (told.poses.length || answer.steppedSeconds) ragdolls?.ingestPoses(told.poses, answer.steppedSeconds ?? 0)
      for (const l of told.live) if (l.detachedWheels) wheelsOff.set(l.id, l.detachedWheels); else wheelsOff.delete(l.id)
      if (!far || far.live) getEars()?.told(told, moving)
      for (const id of told.broke) { const p = moving.get(id); if (p) dropMovingPiece(p); moving.delete(id); furniture.gone(id); fallenTrees.gone(id) }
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
          worldMarks(march).blast(at, radius)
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
      const stepDt = steppedFor(answer)
      // A blast or placement can flush the entire world at the same sample time.
      // Preserve both the history and the drawn pose of every unchanged body.
      const timed = far !== null && aheadOn && answer.stepAt !== undefined
      if (timed && told.moves.length) line.told(answer.stepAt!, far.clock() * 1000)
      for (let i = 0; i < told.moves.length; i++) {
        const at = told.moves[i], piece = moving.get(at.id)
        if (!piece) continue
        if (step && repositioned.has(at.id)) continue
        let w = went.get(piece)
        if (!step && w && w.step === stepped &&
            w.toPos[0] === at.pos[0] && w.toPos[1] === at.pos[1] && w.toPos[2] === at.pos[2] &&
            w.toRot[0] === at.rot[0] && w.toRot[1] === at.rot[1] && w.toRot[2] === at.rot[2] && w.toRot[3] === at.rot[3]) continue
        if (!w) { w = makeWent(at.pos, at.rot); went.set(piece, w) }
        if (timed) {
          let track = tracks.get(piece)
          if (!track) tracks.set(piece, track = line.track())
          track.hear(at.pos, at.rot)
        } else writePiecePose(piece, w, at.pos[0], at.pos[1], at.pos[2], at.rot[0], at.rot[1], at.rot[2], at.rot[3])
        if (!step) {
          samples.delete(w)
          if (far && !timed) tracks.delete(piece)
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
          w.at = tickAt; w.took = answer.simDt ?? stepDt; w.step = stepped
        }
      }
      if (step) {
        poseHorizon = answer.poseHorizon ?? Infinity
        if (answer.drawMoves) for (const at of readInto(answer.drawMoves, drawPools[stepped & 1]).moves) {
          if (at.id === me.id) me.drawn(at.pos, answer.simDt ?? stepDt, aheadOn ? poseHorizon : 0)
          const piece = moving.get(at.id), w = piece && went.get(piece)
          if (!piece || !w || w.step !== stepped) continue
          const pair = samples.get(w)
          if (pair) {
            pair.from = pair.step === stepped - 1 ? pair.to : at
            pair.to = at
            pair.step = stepped
          } else samples.set(w, { from: at, to: at, step: stepped })
          writePiecePose(piece, w, ...at.pos, ...at.rot)
        }
      }
      const rider = alive.riding
      if (step) noteRideTurn(told)
      const striker = (rider ? rider.id === drivingStep : alive.left?.id === leftStep) ? rider ? drivingStep : leftStep : 0
      if (step && striker && folkSeen.size && getLocalRagdolls()) {
        const piece = moving.get(striker), motion = piece && went.get(piece)
        if (piece && motion?.hasFrom && motion.step === stepped) {
          strikePedestrians(piece.born, motion, stepDt, folkSeen.values(), getKnockByVehicle())
        }
      }
      const streetLife = getStreetLife()
      if (step && streetLife && stepDt > 0) {
        applyBallCarCollisions(moving, went, stepped, stepDt, simClock.nowMs(), alive.things, streetLife, getPoliceFeat(), debris, smoke, far, mover)
      }
      for (let i = 0; i < told.gone.length; i++) {
        const at = told.gone[i], piece = moving.get(at.id)
        if (piece) { piece.pos = at.pos; piece.rot = at.rot }
      }
      if (!far && deps.onLoosePiecesStep && (told.born.length > 0 || moving.size > 0 || told.gone.length > 0)) {
        const goneIds = told.gone.length ? told.gone.map((g) => g.id) : []
        deps.onLoosePiecesStep(told.born, moving, goneIds, Boolean(world.paged && answer.sbvDescs !== undefined))
      }
      emitSettledPieceEffects(told.gone, moving, lying, hue, smoke, debris)
      if ((!far || far.live) && told.dust.length) {
        if (mover.localStrike?.rupture && soleSmoke !== smoke) { soleSmoke = smoke; smoke.keepSeen(runnerSoles) }
        emitToldDustEffects(told.dust, alive, moving, hue, debris, smoke, fell, told.struck, mover.localStrike?.rupture ?? false)
      }
      setBodies(woken ? Math.max(answer.bodies, 1) : answer.bodies)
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
          paceProbe.noteMoverStep(steps, answer.ms, answer.steppedSeconds, answer.simDt)
        }
      }
      // With every body asleep the world clock still advances, with zero rigid substeps.
      if (step) mover.localStrike?.step(answer.bodies ? stepDt : Math.min(tickWorldDt, answer.steppedSeconds ?? stepDt), told.live, answer.smashed, answer.footless)
    } finally {
      const end = performance.now()
      const elapsed = end - t0
      // The span is this thread reading the answer. The worker's own time goes with it, and is no part of it
      // (`timing` is stamped as it replies; `ms` before what comes after the step). A shared world has no mover here.
      if (elapsed >= 1) {
        if (far) noteBusy('edit', 'shared world answer', t0, end)
        else noteBusy('worker', 'mover', t0, end, answer.timing?.ms ?? answer.ms, waited)
      }
      if (countHeard) spent.heard += elapsed
      if (answer.words?.buffer) releaseBuffer(answer.words.buffer)
      if (answer.drawMoves?.buffer) releaseBuffer(answer.drawMoves.buffer)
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

  /** How near a car's side is to somebody on foot for the solver to be told of it (cells): they fall onto it within a step or two. */
  const UNDERFOOT = 20
  /** The street's cars as the solver was last told of them, and which solver that was. */
  let carsTold: { readonly age: number; readonly words: Float32Array } = { age: 0, words: NO_WORDS }

  /** Moves what is loose on by `dt` seconds: the worker is asked once a frame, and not again until it has answered. */
  const fallOn = (dt: number): void => {
    // A blast can occupy the worker across several frames. Carry at most
    // one extra request, without ever sending more than 100 ms at once.
    owed = Math.min(owed + dt, MAX_TICK_DEBT)
    if (putting.length && (performance.now() - putSince > 180 || getBodies() === 0)) put()
    // (Time stopped or wound back, the mover is not stepped: where things are is time's, rewind.ts. What the Cleave
    // holds up is moved on by the wall's clock with the step, `hang`.)
    const rewind = getRewind()
    const timeRuns = !rewind || rewind.state === 'live'
    const shadow = getShadow()
    // The sea and the rain that loose bodies meet (#166, `bodies_set_env`): told again when the rain changes, or the mover is new.
    const env = `${moverAge}:${Math.round(march.rain * 20)}`
    if (env !== envTold) { envTold = env; const msg = { env: { sea: 0, rain: Math.round(march.rain * 20) / 20 } } satisfies Ask; if (!far) mover.postMessage(msg); shadow?.postMessage(msg) }
    // Where the street's cars are round whoever was thrown, and those the player's feet may come down on (#2498). (With
    // nobody near one the solver forgets them by itself.)
    const tells = !far && timeRuns && !getTicking(), thrown = tells ? getThrown() : [], afoot = tells ? getMe().feet?.at : undefined
    const cars = thrown.length ? getStreetLife()?.drawnCars(afoot ? [...thrown, afoot] : thrown) : afoot ? getStreetLife()?.drawnCars([afoot], UNDERFOOT) : undefined
    // Somebody asleep on one of them is no body on the move. Without a step for it they hung in the air as it drove off.
    const carsMoved = cars !== undefined && !(carsTold.age === moverAge && sameWords(cars, carsTold.words))
    if (!far && timeRuns && (mover.localStrike?.wantsStep() || getBodies() > 0 || burning > 0 || running || hangOwed > 0 || carsMoved) && !getTicking()) {
      const rider = getAlive().riding
      stepRide = rider
      drivingStep = rider && !repositioned.has(rider.id) && (rider.controls ?? 'drive') === 'drive' ? rider.id : 0
      const left = getAlive().left
      leftStep = rider ? drivingStep : left && !repositioned.has(left.id) ? left.id : 0
      repositioned.clear()
      woken = false
      const take = Math.min(owed, 0.1)
      owed -= take
      tickPostedAt = performance.now()
      setTicking(true); setTickSentAt(tickPostedAt); tickAt = frameAt - owed * 1000; tickWorldDt = take * getWorldPace()
      getMe().asked(owed)
      carsTold = { age: moverAge, words: cars ?? NO_WORDS }
      const smash = mover.localStrike?.smash()
      mover.postMessage({ tick: tickWorldDt, ...(smash ? { smash } : {}), ...(hangOwed > 0 ? { hang: Math.min(hangOwed, 0.1) } : {}), ...(cars ? { cars } : {}) } satisfies Ask)
      hangOwed = 0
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

  const blastLatency = createBlastLatencyTracker(
    () => moverAge,
    (kind, data) => (getTelemetry() as { event?: (k: string, d?: Record<string, unknown>) => void } | null)?.event?.(kind, data),
  )

  /** This page's own blasts in a shared world, by place: seen and heard as they were fired, their hole is the world's to tell. */
  const foretold = new Set<string>()
  /** A blast as it is made in the world this page draws: the cells it empties, its fire and smoke. */
  const struck = (at: readonly [number, number, number], radius: number, seen = true, displayHit?: number, source?: LocalImpact): void => {
    if (far && seen && foretold.delete(at.join())) seen = false
    put()
    const start = performance.now()
    if (world.paged && !recoveringEdits && !adopted) {
      // Shared worlds reach here only on the authoritative echo. Never
      // post another blast or materialize a private room for an echo.
      const impact = seen ? { at, radius, region: smoke.blastRegion(at), rubble: !!getRubble(), deferFloor: true, deferSmoke: true } : undefined
      submit(ball(at[0], at[1], at[2], radius, 0), true, { impact })
      noteBusy('edit', 'impact intent', start, performance.now())
      return
    }
    const struckKind = seen ? struckAt(at, radius) : 0
    const sampled = performance.now()
    if (sampled - start >= 1) noteBusy('edit', 'impact material', start, sampled)
    const crater = ball(at[0], at[1], at[2], radius, 0)
    if (displayHit !== undefined) pendingDisplayHits.set(crater, displayHit)
    change(crater)
    const changed = performance.now()
    if (changed - sampled >= 1) noteBusy('edit', 'crater', sampled, changed)
    if (seen) presentImpact(at, radius, struckKind, source)
  }

  let smokeSampleAt = 0
  let smokeSamplePages: typeof world.paged = undefined
  const presentImpact = (at: readonly [number, number, number], radius: number, struckKind: number, source?: LocalImpact, prepared?: PreparedImpact, latency?: PendingBlastLatency) => {
    const changed = performance.now()
    blastLatency.onPresentImpact(changed, latency)
    const blastCol = struckKind ? hue(struckKind) : null
    // A fireball would obscure the contact or a small chip in glass.
    if (source !== POWERED_STRIKE && (radius !== 1 || (struckKind & 15) !== 11)) {
      smoke.blast(at, radius, prepared)
      if (prepared?.deferSmoke && prepared.region && world.paged
        && (smokeSamplePages !== world.paged || changed - smokeSampleAt >= 350)) {
        const pages = world.paged, region = prepared.region, point: V3 = [at[0], at[1], at[2]], age = moverAge
        smokeSamplePages = pages
        smokeSampleAt = changed
        pages.smoke(region, mask => {
          if (smokeSamplePages === pages) smokeSamplePages = undefined
          if (pages === world.paged && age === moverAge) smoke.blastGrid?.(point, radius, { region, smoke: mask })
        })
      }
    }
    noteBusy('edit', 'smoke burst', changed, performance.now())
    shocks.push({ at, radius, t: folkClock.now() })
    getEars()?.blast(at, radius)
    blasted(at, radius, blastCol ? [blastCol[0], blastCol[1], blastCol[2]] : undefined, prepared)
    const end = performance.now()
    noteBusy('edit', 'effects', changed, end)
    if (source === 'explosion') deps.onBlast(at, radius)
  }

  /** A blast at a place (the world's finest cells), whatever is or is not there. */
  const strike: Strike = (at, radius = force, spark = sparks, tool) => {
    if (getResetInProgress() || blockIfShielded()) return
    const source: LocalImpact = tool === POWERED_STRIKE ? POWERED_STRIKE : 'explosion'
    const latency = blastLatency.begin()
    getTelemetry()?.edit({ op: 'strike', at: [at[0], at[1], at[2]], radius, spark })
    fell.asks++
    waiting++
    if (world.paged && !far && !recoveringEdits && !adopted) {
      const start = performance.now()
      put()
      const crater = ball(at[0], at[1], at[2], radius, 0)
      submit(crater, true, { upper: true, impact: { at, radius, region: smoke.blastRegion(at), rubble: !!getRubble(), deferFloor: true, deferSmoke: true } },
        { ask: { blast: [...at], radius, after: -1, spark }, latency, source })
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
    blastLatency.enqueue(latency)
    mover.postMessage(ask)
    // In a shared world the blast is made when the world says so (its echo), for everyone at once.
    if (!far) struck(at, radius, true, ask.displayHit, source)
    else if (!foretold.has(at.join())) {
      const key = at.join()
      foretold.add(key)
      setTimeout(() => foretold.delete(key), 10_000)
      presentImpact(at, radius, sampleStruckKind((x, y, z) => core.world_kind(x, y, z), at, radius))
    }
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
    fell, stale,
    get invisibleHit() { return invisibleHitCount },
    wheelsOff, ragdollMade, cleftWaiters,
    streaks, hue,
    change,
    clearPutting,
    put,
    drawAhead,
    leaning,
    wake,
    fallOn,
    blockIfShielded,
    blast, strike, struck,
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
      pagedSbv.resetEnsure()
      clearDynamicSbvState()
      if (next.staff) staff = next.staff
      if (next.falling) {
        falling = next.falling
        rebindSurvivingPieces(next.falling, moving, went)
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
