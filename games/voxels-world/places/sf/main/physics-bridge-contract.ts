// Shared types and pose-history helpers for `physics-bridge.ts` (#1883).
import type { AvbdRubble } from '../../../../../engine/page/avbd-rubble.ts'
import type { Cleave } from '../../../../../engine/page/cleave.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { Door } from '../../../../../engine/page/door.ts'
import type { PlacedLamp } from '../../../../../engine/page/edit-reactions.ts'
import type { Edit, ball as ballFn, boxes as boxesFn, clusterBoxes as clusterBoxesFn, rows as rowsFn, splitWideRemovals as splitWideRemovalsFn } from '../../../../../engine/page/edits.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import type { EngineFrame } from '../../../../../engine/page/feature-registry.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import type { Core, Went } from '../../../../../engine/page/main/types.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import type { Answer, Ask } from '../../../../../engine/page/mover.ts'
import type { PreparedImpact } from '../../../../../engine/page/paged-effects.ts'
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
import type { shots as shotsFn } from '../../../../../engine/page/shots.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { StreetTrees } from '../../../../../engine/page/street-trees.ts'
import type { Told, createToldScratch as createToldScratchFn, extrapolatePose as extrapolatePoseFn, readInto as readIntoFn } from '../../../../../engine/page/told.ts'
import type { strikePedestrians as strikePedestriansFn } from '../../../../../engine/page/vehicle-pedestrian.ts'
import type { Wand } from '../../../../../engine/page/wand.ts'
import type { Flowing } from '../../../../../engine/page/water.ts'
import type { rehireDelay as rehireDelayFn } from '../../../../../engine/page/worker-recovery.ts'
import type { World } from '../../../../../engine/page/world.ts'
import type { Report } from '../../../../../engine/probe/tell.ts'
import type { PoliceFeature } from '../features/police.ts'

export type V3 = [number, number, number]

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

export const writePiecePose = (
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
  /** `driven`: another person was at the wheel of what they rode in. Both as it was before the crash, which may have broken it. */
  readonly onCollision: (speed: number, at: readonly number[], inVehicle: boolean, driven: boolean) => void
  readonly query: URLSearchParams
  readonly stageWorkbench: boolean
  readonly flying: boolean
  readonly joined: Door | null
  readonly moverBudget: { readonly tier: number; readonly keeps: number; readonly maxBodies: number; readonly maxFires: number }
  readonly core: Pick<Core, 'memory' | 'edits_room' | 'world_edit' | 'world_kind'>
  readonly getInner: () => Core
  readonly nearMain: (core: object, x: number, z: number, velocity?: readonly [number, number], follow?: boolean) => Promise<boolean>
  readonly world: Pick<World, 'paged' | 'onFloor' | 'onPageRetire' | 'onPredictionRollback' | 'cancelPredictions' | 'edit' | 'stats' | 'setEditFocus' | 'pruneTransientEdits' | 'onRetireTransient' | 'onRetireWalkIns' | 'pendingDisplayHits' | 'editAt' | 'uncoveredDisplayCut' | 'editCount' | 'isSectorReady' | 'isPredictedOpening' | 'streamHint'>
  readonly merge: (edits: readonly Edit[], lod: number, x0: number, x1: number, z0: number, z1: number) => Edit
  readonly farModel: Pick<Far, 'edited' | 'applyEdit' | 'listing' | 'snapshotExclusions'>
  readonly march: Pick<Marcher, 'rain' | 'pick' | 'dynamicSbv' | 'ensureDynamicSbv' | 'decalSystem' | 'ensureDecalSystem'>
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
  readonly getAlive: () => Pick<Living, 'things' | 'riding' | 'driving' | 'left' | 'chunks' | 'heard' | 'where' | 'tune'>
  readonly getMe: () => Pick<Me, 'edit' | 'heard' | 'id' | 'feet' | 'drawn' | 'asked'>
  readonly getShadow: () => Worker | null
  readonly loseShadow: (w: Worker | null, reason?: string) => void
  readonly getCleave: () => Cleave | null
  readonly getRewind: () => Pick<Rewind, 'state'> | null
  readonly getRubble: () => Pick<AvbdRubble, 'refresh' | 'floors' | 'applyFloor'> | null
  readonly getPillars: () => Pick<PillarsLoop, 'onBlast'> | null
  readonly getEars: () => ReturnType<typeof rawHearingFn> | null
  readonly getStreetLife: () => Pick<Street, 'raycast' | 'hitCar' | 'drawnCars'> | null
  readonly getStreetTrees?: () => Pick<StreetTrees, 'applyEdit'> | null
  readonly getPoliceFeat: () => Pick<PoliceFeature, 'onVehicleHit'> | null
  readonly getLocalRagdolls: () => boolean
  /** Where those are who lie or are thrown about as ragdolls (cells). */
  readonly getThrown: () => readonly (readonly number[])[]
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
  /** Fired with loose pieces' births, moves and settlements. `bySbv`: this answer's Dynamic SBV descriptors (`onSbvUpdate`) tell of the detached regions, so pursuit breakers (#1774) take those instead. */
  readonly onLoosePiecesStep?: (born: Told['born'], moving: ReadonlyMap<number, Piece>, goneIds: readonly number[], bySbv: boolean) => void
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
  /** Says that something was put down, pushed or thrown: at least one more step is asked for, whatever an older answer says. */
  wake(): void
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
