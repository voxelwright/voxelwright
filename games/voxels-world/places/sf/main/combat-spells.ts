import type { PreparedImpact } from '../../../../../engine/page/paged-effects.ts'
import { canopyHits } from '../../../../../engine/page/edit-reactions.ts'
// Shooting/ballistics, ragdoll knockback/limp slots, Small Magic (`startPillars`), cleave (`cleft`, `cut`),
// weapon pose sync (`syncWeapon`), lazy combat/spells loader, `stepShooter`, `stepSpells`, `drawSpells`,
// `stepFight`, and `shooterApi` extracted from `engine/page/main.ts` (#166, #226, #859, #863, #865).
import { PLAYER_RAGDOLL } from './car-bailout.ts'
import { createFolkKnockback, KO_RETIRE_DIST, LIMP_LONGEST, LIMP_MOST } from './combat-knockback.ts'
export { KO_RETIRE_DIST, LIMP_LONGEST, LIMP_MOST }
import { createCombatOpticsFeed } from './combat-optics-feed.ts'
import { createCombatVehicleHits } from './combat-vehicle-hits.ts'
import { behind } from './behind-loader.ts'
import { afterEffect, noteBusy } from '../../../../../engine/page/stall-blame.ts'
import { actions } from '../../../../../engine/page/actions.ts'
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import type { Gpu, Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { Report } from '../../../../../engine/probe/tell.ts'
import { rubbleBurstColor, sampleStruckKind, type AvbdRubble } from '../../../../../engine/page/avbd-rubble.ts'
import { ON as BAY_ON } from '../../../../../engine/page/bay.ts'
import type { CarPlay } from '../../../../../engine/page/carplay.ts'
import type { Cleave, CleaveCut } from '../../../../../engine/page/cleave.ts'
import type { CableAnchor, CombatTools, RayHit, ToolName, WeaponHolder } from '../../../../../engine/page/combat-api.ts'
import type { CombatOpticsInput, CombatThermalMode } from '../../../../../engine/page/combat-optics.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import { moverEdit, type Edit, type rows as rowsFn } from '../../../../../engine/page/edits.ts'
import type { PoliceFeature } from '../features/police.ts'
import type { RacingFeature } from '../../../../../engine/page/features/racing.ts'
import type { First } from '../../../../../engine/page/first.ts'
import { createInkGate, fxLive, postFx, type BlastFlashState } from '../../../../../engine/page/glow.ts'
import type { Grass } from '../../../../../engine/page/grass.ts'
import type { GroundTrails } from '../../../../../engine/page/ground-trails.ts'
import type { WindFieldPass } from '../../../../../engine/page/wind-field.ts'
import type { CatenaryWires } from '../../../../../engine/page/catenary-wires.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import {
  activeHudMode,
  isShooterWeaponName,
  loadShooterPrefs,
  saveShooterPrefs,
  scopeZoomFactor,
  scopeZoomFovDeg,
  weaponHasScope,
  type ShooterTelemetry,
  type ZoomStage,
} from '../../../../../engine/page/hud-shell.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import { CHEST, type Arms } from '../../../../../engine/page/figure-told.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import type { StrikePort } from './local-strike.ts'
import type { Ask, Combat } from '../../../../../engine/page/mover.ts'
import type { Bail } from '../../../../../engine/page/worker-messages.ts'
import { createWeaponAnimTracker, type Person } from '../../../../../engine/page/people.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { PlayHud } from '../../../../../engine/page/play-hud.ts'
import { wheelTimeScale } from '../../../../../engine/page/radial.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { BONE as BONE_VAL, DrawnBody, RAGDOLL_MODE as RAGDOLL_MODE_VAL } from '../../../../../engine/page/ragdoll-bridge.ts'
import type {
  BoneRayHit,
  RagdollLiveController,
  RagdollMoverCallbacks,
  ShotWeapon,
  raycastFolkBones as raycastFolkBonesFn,
  resolveShotImpact as resolveShotImpactFn,
} from '../../../../../engine/page/ragdoll-live.ts'
import { traceFirearmImpact, type RayWorldInput, type traceWorldRay as traceWorldRayFn } from '../../../../../engine/page/ray-hit.ts'
import { passiveMode } from '../../../../../engine/page/passive.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { Shock } from '../../../../../engine/page/residents.ts'
import type { Rewind } from '../../../../../engine/page/rewind.ts'
import type { CombatSound } from '../../../../../engine/page/sound/combat.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { Wand } from '../../../../../engine/page/wand.ts'
import { wasmView } from '../../../../../engine/page/wasm.ts'
import type { Flowing, ShallowWaterWakes } from '../../../../../engine/page/water.ts'
import type { GpuParticles } from '../../../../../engine/page/gpu-particles.ts'
import type { GpuSmokeGrid } from '../../../../../engine/page/smoke-grid.ts'
import type { GpuSdfSculpt } from '../../../../../engine/page/sdf-sculpt.ts'
import { GOLDEN_RPG } from '../../../../../engine/page/weapon-roster.ts'
import type { GOLDEN_ROCKET_MESH, WEAPON_MESHES as WeaponMeshes, WeaponMesh, WeaponMount } from '../../../../../engine/page/weapon-mesh.ts'
import type { weaponPose as weaponPoseType, weaponWorks as weaponWorksType } from '../../../../../engine/page/weapon-pose.ts'
import { worldMarks } from '../../../../../engine/page/world-marks.ts'
import type { World } from '../../../../../engine/page/world.ts'
import type { Core, Went } from '../../../../../engine/page/main/types.ts'
import { unitV, type V3 } from './combat-vec.ts'
import { EMPTY_SHOOTER, type ShooterApi } from './shooter-api.ts'
import { sharedFire } from './combat-shared.ts'
import { friendsHit, shootable } from './friends-hit.ts'
import type { Hit } from '../../../../../engine/page/fired.ts'
import { createRecoilPunch } from '../../../../../engine/page/recoil-feel.ts'
import type { Aimed } from '../../../../../engine/page/presence.ts'
import { createFolkRise, type FolkRise } from './folk-rise.ts'
import { roomToStand } from '../../../../../kits/characters/character-rise.ts'
export type { V3 }

/** How far off a cut looks for what it was drawn across (cells): 102 m, the core's most. */
export const CLEAVE_REACH = 1024
export interface LimpEntry {
  age: number
  ko: boolean
  token: number
  at: [number, number, number]
}

export interface CombatSpellsDeps {
  loadCombat(): Promise<import('../../../../../engine/page/combat-api.ts').CombatModule>
  readonly gpu: Gpu
  readonly world: World
  readonly march: Marcher
  readonly core: Core
  readonly over: Hud
  readonly staff: Wand
  readonly alive: Living
  readonly me: Me
  readonly moving: Map<number, Piece>
  readonly went: WeakMap<Piece, Went>
  readonly smoke: Puffs
  readonly debris: Crumbs
  readonly water: Flowing
  readonly ragdolls: RagdollLiveController
  readonly folkSeen: Map<number, Person>
  readonly shotFolkSeeds: Set<number>
  readonly shocks: Shock[]
  readonly cuts: { at: [number, number, number]; radius: number }[]
  readonly pose: Pose
  readonly tempo: { rate: number }
  readonly query: URLSearchParams
  readonly canvas: HTMLCanvasElement
  readonly controls: Input
  readonly phone: boolean
  readonly far: Link | null
  readonly first: First | null
  readonly stageWorkbench: boolean
  readonly eagerAll: boolean
  readonly hasCompute: boolean
  readonly afterDissolve: Promise<void>
  readonly firstPicture: Promise<void>
  readonly report: Report
  readonly off: Set<string>
  readonly mover: StrikePort & { postMessage(ask: Ask): void }
  readonly folkClock: { now(): number }
  readonly groundUnder: (x: number, y: number, z: number) => number
  readonly view: () => View
  readonly baseAimForward: () => readonly [number, number, number]
  readonly hue?: (kind: number) => ArrayLike<number>
  readonly getShown: () => { readonly sun: readonly number[]; readonly day: number }
  readonly getEars: () => ReturnType<typeof rawHearingFn> | null
  readonly getCarPlay: () => CarPlay | null
  readonly getFlames: () => Float32Array
  readonly getPortalToggle: () => (() => void) | null
  readonly getStreetLife: () => Street | null
  readonly getPoliceFeat: () => PoliceFeature | null
  readonly getRacing: () => RacingFeature | null
  /** Whether a column (cells) is in a room cut into a building (a shop, a garage, the showroom). */
  readonly inRoom: (cx: number, cz: number) => boolean
  readonly getPlayedHud: () => PlayHud | null
  readonly getGroundTrails?: () => GroundTrails | null
  readonly getWindField?: () => WindFieldPass | null
  readonly getCatenaryWires?: () => CatenaryWires | null
  readonly getDebrisParticles?: () => GpuParticles | null
  readonly ensureDebrisParticles?: () => Promise<void> | void
  readonly getGpuSmokeGrid?: () => GpuSmokeGrid | null
  readonly ensureGpuSmokeGrid?: () => Promise<void> | void
  readonly getShallowWaterWakes?: () => ShallowWaterWakes | null
  readonly ensureShallowWaterWakes?: () => Promise<void> | void
  readonly getGpuSdfSculpt?: () => GpuSdfSculpt | null
  readonly ensureGpuSdfSculpt?: () => Promise<void> | void
  readonly getCarWheels?: () => Wheels | null
  readonly breachUpperWindow?: (wx: number, wy: number, wz: number, radius?: number) => boolean | Promise<boolean>
  readonly resetUpperWindows?: () => void
  /** True from a death until the player is put back: the wheel slows nothing then. */
  readonly isPlayerDead?: () => boolean
  /** Every other player as they are drawn, in a shared world. */
  readonly aimed?: () => readonly Aimed[]
  readonly getRealmUiRef: () => { readonly settingsOpen: boolean; syncShooterPrefs?(prefs: { readonly combatHitmarkers: boolean }): void } | null
  readonly getTelemetry: () => Recorder | null
  readonly getTools: () => readonly { readonly name: string }[]
  readonly getTool: () => number
  readonly pickTool: (i: number) => void
  readonly getFlags: () => number
  readonly getHeard: () => number
  readonly getMoverAge: () => number
  readonly getVisiting: () => number
  readonly isResetInProgress: () => boolean
  readonly isMenuPaused: () => boolean
  readonly getPodiumActive: () => boolean
  readonly blockIfShielded: () => boolean
  readonly wakeBodies: () => void
  readonly addWaiting: () => void
  readonly put: () => void
  readonly change: (edit: Edit, farToo?: boolean) => void
  readonly make: (edit: Edit, at: [number, number, number]) => void
  readonly strike: (at: readonly [number, number, number], radius?: number, spark?: boolean) => void
  readonly jumpEye: (to: Partial<Pose>) => void
  readonly resetTaa: () => void
  readonly setGrassNeedsRefresh: (refresh: boolean) => void
  readonly getFov: () => number
  readonly getDriveFov: () => number
  readonly getSpellFov: () => number
  readonly setSpellFov: (v: number) => void
  readonly setSpellJolt: (v: readonly [number, number, number]) => void
  readonly getShooterZoomBlend: () => number
  readonly setShooterZoomBlend: (v: number) => void
  readonly recoilKickRad: [number, number, number, number]
  readonly traceWorldRay: typeof traceWorldRayFn
  readonly raycastFolkBones: typeof raycastFolkBonesFn
  readonly resolveShotImpact: typeof resolveShotImpactFn
  readonly rows: typeof rowsFn
  readonly BONE: typeof BONE_VAL
  readonly RAGDOLL_MODE: typeof RAGDOLL_MODE_VAL
  readonly ragdollMade?: ((id: number) => void)[]
  readonly cleftWaiters?: (() => void)[]
  readonly getHangOwed?: () => number
  readonly setHangOwed?: (v: number) => void
  readonly getMoverHanging?: () => number
  readonly setMoverHanging?: (v: number) => void
  readonly hasSkinnedPlayer?: () => boolean
  /** How somebody was last drawn (`CharacterRenderer.drawnBody`): what they fall from. */
  readonly drawnBody?: (seed: number) => DrawnBody | null
}

export interface CombatSpellsController {
  readonly limp: Map<number, LimpEntry>
  /** Whoever of them is getting up again (folk-rise.ts). */
  readonly folkRise: FolkRise
  readonly ragdollMade: ((id: number) => void)[]
  readonly cleftWaiters: (() => void)[]
  readonly localRagdolls: boolean
  readonly limbs: RagdollMoverCallbacks
  readonly throwOut: (bail: Bail) => Promise<number>
  readonly firstPersonWeapon: WeaponMount | null
  readonly cleave: Cleave | null
  readonly rewind: Rewind | null
  readonly grass: Grass | null
  readonly rubble: AvbdRubble | null
  readonly combat: CombatTools | null
  readonly pillars: PillarsLoop | null
  readonly pillarsResetHook: (() => void) | null
  readonly spellsReady: Promise<unknown>
  readonly spellRate: number
  hangOwed: number
  moverHanging: number
  timeKey: boolean
  lastBlast: BlastFlashState | null
  combatHitmarkers: boolean
  weaponEquipTool: ToolName | null
  weaponHeldFor: number
  clearWeaponPose(): void
  worldPace(): number
  startPillars(): Promise<PillarsLoop | null>
  emitGunshotShock(at: readonly number[], radius: number): void
  shoot(): void
  knockByVehicle(p: Person, impulse: V3): void
  knock(at: readonly number[], radius: number, power: number, cut?: number): void
  shootFolk(from: readonly [number, number, number], dir: readonly [number, number, number], reach: number, weapon: ShotWeapon, opts?: { caliber?: number; dt?: number }): BoneRayHit<Person> | null
  blasted(at: readonly [number, number, number], radius: number, color?: readonly [number, number, number], prepared?: PreparedImpact): void
  cleft(cut: CleaveCut): void
  cut(at?: readonly number[], radius?: number): Promise<{ at: V3; [key: string]: unknown } | null>
  groundSample(x: number, z: number, out?: { y: number; kind: number }): { y: number; kind: number }
  /** What the weapon in the player's hand is doing, for everyone else in a shared world; null for none. */
  arms(): Arms | null
  /** What a ray meets, the figure of that seed left out. */
  traceFrom(from: [number, number, number], way: [number, number, number], reach: number, seed: number): RayHit | null
  syncWeapon(dt: number, v: View, rate: number): void
  stepShooter(dt: number): void
  stepSpells(dt: number): void
  stepFight(dt: number, v: View, rate: number): void
  drawSpells(encoder: GPUCommandEncoder, to: Offscreen, v: View, t: number): ReturnType<typeof postFx> | null
  combatOptics(to: Offscreen, v: View, t: number, night: number): CombatOpticsInput | null
  onPlayerDamage(from: { readonly x: number; readonly z: number }, strength?: number): void
  readonly shooterApi: ShooterApi
  /** Recreates GPU-backed spells/combat passes (`cleave`, `rewind`, `grass`, `rubble`, `combat`) on the recovered device (#1495). */
  rebindGpu(next: {
    readonly gpu: Gpu
    readonly world: World
    readonly march: Marcher
    readonly staff: Wand | null
    readonly smoke: Puffs | null
    readonly debris: Crumbs | null
    readonly water: Flowing | null
    readonly ragdolls: RagdollLiveController | null
  }): Promise<void>
}

const turnV = (q: readonly number[], v: readonly number[]): V3 => {
  const [x, y, z, w] = q
  const tx = 2 * (y * v[2] - z * v[1])
  const ty = 2 * (z * v[0] - x * v[2])
  const tz = 2 * (x * v[1] - y * v[0])
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ]
}

/** Creates the combat, ballistics, ragdoll knockback, Small Magic, cleave, rewind, grass, AVBD rubble, and shooter HUD controller. */
export function createCombatAndSpells(deps: CombatSpellsDeps): CombatSpellsController {
  const {
    core,
    over,
    alive,
    me,
    moving,
    went,
    folkSeen,
    shotFolkSeeds,
    shocks,
    cuts,
    pose,
    tempo,
    query,
    canvas,
    controls,
    phone,
    far,
    first,
    stageWorkbench,
    eagerAll,
    hasCompute,
    afterDissolve,
    firstPicture,
    report,
    off,
    mover,
    folkClock,
    groundUnder,
    view,
    baseAimForward,
    hue,
    getShown,
    getEars,
    getCarPlay,
    getFlames,
    getPortalToggle,
    getStreetLife,
    getPoliceFeat,
    getRacing,
    inRoom,
    getPlayedHud,
    getGroundTrails,
    getWindField,
    getCatenaryWires,
    breachUpperWindow,
    getDebrisParticles,
    ensureDebrisParticles,
    getGpuSmokeGrid,
    ensureGpuSmokeGrid,
    getShallowWaterWakes,
    ensureShallowWaterWakes,
    getGpuSdfSculpt,
    ensureGpuSdfSculpt,
    getRealmUiRef,
    getTelemetry,
    getTools,
    getTool,
    pickTool,
    getFlags,
    getHeard,
    getMoverAge,
    getVisiting,
    isResetInProgress,
    isMenuPaused,
    getPodiumActive,
    blockIfShielded,
    wakeBodies,
    addWaiting,
    put,
    change,
    make,
    strike,
    jumpEye,
    resetTaa,
    setGrassNeedsRefresh,
    getFov,
    getDriveFov,
    getSpellFov,
    setSpellFov,
    setSpellJolt,
    getShooterZoomBlend,
    setShooterZoomBlend,
    recoilKickRad,
    traceWorldRay,
    raycastFolkBones,
    resolveShotImpact,
    rows,
    BONE,
    RAGDOLL_MODE,
  } = deps
  let { gpu, world, march, staff, smoke, debris, water, ragdolls } = deps
  let { device } = gpu

  let cleave: Cleave | null = null
  let rewind: Rewind | null = null
  let grass: Grass | null = null
  let rubble: AvbdRubble | null = null
  let combat: CombatTools | null = null
  let pillars: PillarsLoop | null = null
  let pillarsResetHook: (() => void) | null = null

  /** Whoever has gone limp is drawn as their ragdoll lies (ragdoll-live.ts), until they are up again. */
  const limp = new Map<number, LimpEntry>()

  /** Acoustic/visual gunfire shock for nearby crowds and traffic (distinct from cratering blast shocks, #859). */
  const emitGunshotShock = (at: readonly number[], radius: number) => {
    if (isResetInProgress()) return
    const t = folkClock.now()
    for (let i = shocks.length - 1; i >= Math.max(0, shocks.length - 8); i--) {
      const prev = shocks[i]
      if (prev.kind !== 'gunshot') continue
      const dtShock = t - prev.t
      if (dtShock >= 0 && dtShock < 0.35 && Math.hypot(prev.at[0] - at[0], prev.at[1] - at[1], prev.at[2] - at[2]) < 60) return
    }
    shocks.push({ at: [at[0], at[1], at[2]], radius, t, kind: 'gunshot' })
    getPoliceFeat()?.reportCrime('gunfire', [at[0], at[1], at[2]])
  }

  /** Single monotonic simulation clock (#1493): owns spell, racing, wheel, and tempo rate channels. */
  const simClock = getActiveSimClock()
  let hangOwed = 0
  let moverHanging = 0
  /**
   * How fast the world goes: its own pace (a shared world's), times the spells', times a race's Zone (features/racing.ts
   * `timeScale`), times the weapon wheel's slow motion while it is open alone (radial.ts `wheelTimeScale`, #1330: read
   * from the wheel's state each frame, so every way it closes is back at 1x at once; a shared world never slows).
   * Synced into `SimClock` channels so every subsystem reads one authoritative product.
   */
  const syncPaceChannels = () => {
    simClock.setRate('tempo', tempo.rate)
    simClock.setRate('racing', getRacing()?.timeScale ?? 1)
    simClock.setRate('wheel', wheelTimeScale({ open: Boolean(getPlayedHud()?.choosing), shared: far !== null, dead: deps.isPlayerDead?.() }))
  }
  const worldPace = () => {
    syncPaceChannels()
    return isMenuPaused() ? 0 : simClock.unpausedRate
  }
  /** T went down for time while the hands held nothing to throw (hands.ts takes T then): held, time is wound back. */
  let timeKey = false
  /** Whoever waits for a ragdoll's id, and for a cut's answer, in the order asked. */
  const ragdollMade: ((id: number) => void)[] = deps.ragdollMade ?? []
  const cleftWaiters: (() => void)[] = deps.cleftWaiters ?? []
  /** What the spells and blasts do to the whole picture, filled anew each frame (glow.ts). */
  const fx = postFx()
  /** Its plain numbers as they are with nothing on, put back each frame before the spells fill theirs. */
  const fxNone = (({ view: _v, depthUv: _d, line: _l, rings: _r, seam: _s, shock: _k, hole: _h, doomTint: _t, ...plain }) => plain)(postFx())
  /** The last blast seen, for its frame of ink and its ring in the air. */
  let lastBlast: BlastFlashState | null = null
  const inkGate = createInkGate()
  const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null

  const rayInput = (): RayWorldInput => {
    const streetLife = getStreetLife()
    return {
      worldKind: (x, y, z) => core.world_kind(x, y, z),
      moving,
      streetRaycast: streetLife ? (o, d, max) => streetLife.raycast(o, d, max) : undefined,
      isVehicleBody: (id) => alive.things.some((t) => t.id === id && (t.controls ?? 'drive') === 'drive'),
      streetCarOfBody: streetLife ? (id) => streetLife.carOfThing(id) : undefined,
      ignoreBodyId: alive.riding?.id,
    }
  }
  /** Everyone a ray may meet: folkSeen has the street's people alone. */
  const bodies = () => (deps.aimed ? shootable(folkSeen.values(), deps.aimed()) : folkSeen.values())
  /** General tool ray, including the broad NPC shapes used by lasers and rockets. */
  const rayHit = (from: readonly number[], dir: readonly number[], reach: number): RayHit | null =>
    traceWorldRay(from, dir, reach, { ...rayInput(), people: bodies() })
  const firearmRaycast = (from: readonly [number, number, number], dir: readonly [number, number, number], reach: number): RayHit | null =>
    traceFirearmImpact(from, dir, reach, rayInput(), bodies(), (seed) => ragdolls.poseFor(seed))

  let combatHitmarkers = loadShooterPrefs().combatHitmarkers
  let lastLaserHitmarkerAt = -1000
  /** A hit's marker: the laser strikes every frame, so its marker is paced. */
  const markShot = (weapon: ShotWeapon, headshot: boolean) => {
    if (weapon !== 'laser' || simClock.nowMs() - lastLaserHitmarkerAt > 360) {
      lastLaserHitmarkerAt = simClock.nowMs()
      triggerHitmarker(headshot)
    }
  }
  const triggerHitmarker = (headshot = false) => {
    if (!combatHitmarkers) return
    getPlayedHud()?.flashHitmarker(headshot)
  }
  /** In a shared world: what the hands fire is the world's to do, and where others' shots land is drawn (combat-shared.ts). */
  const shared = far ? sharedFire({
    far, eye: () => view().eye, combat: () => combat, ears: () => getEars()?.combat,
    meets: rayHit,
    spark: (at, count, dir) => debris.spark(at, count, { dir, speed: 45, spread: 0.65, lasts: 0.24, size: 0.1 }),
    dust: (at, normal, material, weight) => smoke.combatImpactDust(at, normal, material, weight),
    mark: (at, normal, material, weight) => worldMarks(march).bullet(at, normal, material, weight),
  }) : null
  const { hitVehicleBody, probeVehicleTire, probeVehicleGlass } = createCombatVehicleHits({
    alive, moving, mover, far, shared, getStreetLife, getPoliceFeat, isResetInProgress, blockIfShielded, wakeBodies,
    nowMs: () => simClock.nowMs(), markShot, triggerHitmarker,
  })

  /** Of that, whom it hit (friends-hit.ts). */
  const friends = far && deps.aimed ? friendsHit({
    far, aimed: deps.aimed, now: () => simClock.nowMs(), thing: (body) => alive.things.find((t) => t.id === body)?.ref,
    clear: (from, way, long) => !traceWorldRay(from, way, long, { worldKind: (x, y, z) => core.world_kind(x, y, z) }), harmless: () => isResetInProgress() || blockIfShielded() || (passiveMode()?.passive ?? false),
    mark: (weapon, head) => (weapon === 'laser' ? markShot('laser', false) : triggerHitmarker(head)),
  }) : null
  /** A weapon's work, told to the mover and answered as a blast is. */
  const fight = (c: Combat, flown = 0, hit: Hit | null = null) => {
    if (isResetInProgress() || blockIfShielded()) return
    if (shared) return shared.fight(c, flown, hit)
    addWaiting()
    mover.postMessage({ combat: c } satisfies Ask)
    wakeBodies()
  }

  /** Emptied cells (x, y, z each, as the melee arena tells them), as one edit of the world. */
  const carveCells = (cells: Int32Array) => {
    if (isResetInProgress() || blockIfShielded() || cells.length < 3) return
    if (shared) return shared.cut(cells)
    const runs: number[] = []
    const box: [number, number, number, number, number, number] = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
    for (let i = 0; i + 2 < cells.length; i += 3) {
      const x = cells[i], y = cells[i + 1], z = cells[i + 2]
      if (!core.world_kind(x, y, z)) continue
      runs.push(x, x + 1, y, z, 0)
      box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.min(box[2], z)
      box[3] = Math.max(box[3], x + 1); box[4] = Math.max(box[4], y + 1); box[5] = Math.max(box[5], z + 1)
    }
    if (runs.length) {
      getTelemetry()?.noteUnreplayableEdit('carveCells')
      make(rows(Int32Array.from(runs), box), [cells[0], cells[1], cells[2]])
    }
  }

  /** What a person is told when they go limp (ragdoll-live.ts): made, struck, and reflex-driven on the mover worker (#166, #859). */
  const limbs: RagdollMoverCallbacks = {
    ragdollSpawn: (feet, yaw, drawn) => far || isResetInProgress() ? 0 : new Promise<number>((done) => {
      ragdollMade.push(done)
      mover.postMessage({ ragdoll: [feet[0], feet[1], feet[2], yaw, drawn] } satisfies Ask)
      wakeBodies()
    }),
    ragdollHit: (id, bone, impulse, cut) => {
      if (isResetInProgress()) return false
      mover.postMessage({ ragdollHit: { id, bone, impulse: [impulse[0], impulse[1], impulse[2]], cut } } satisfies Ask)
      wakeBodies()
      return true
    },
    ragdollEnableReflexes: (id) => {
      if (far || isResetInProgress()) return false
      mover.postMessage({ ragdollEnableReflexes: id } satisfies Ask)
      wakeBodies()
      return true
    },
    ragdollBlastCover: (id, blastPos, intensity) => {
      if (far || isResetInProgress()) return false
      mover.postMessage({ ragdollBlastCover: { id, blastPos: [blastPos[0], blastPos[1], blastPos[2]], intensity } } satisfies Ask)
      wakeBodies()
      return true
    },
    ragdollGrab: (id, hand, anchorPos) => {
      if (far || isResetInProgress()) return false
      mover.postMessage({ ragdollGrab: { id, hand, anchorPos: [anchorPos[0], anchorPos[1], anchorPos[2]] } } satisfies Ask)
      wakeBodies()
      return true
    },
    ragdollReleaseGrab: (id, hand) => {
      if (far || isResetInProgress()) return false
      mover.postMessage({ ragdollReleaseGrab: { id, hand } } satisfies Ask)
      wakeBodies()
      return true
    },
    ragdollStandUp: (id) => {
      if (far || isResetInProgress()) return false
      mover.postMessage({ ragdollStandUp: id } satisfies Ask)
      wakeBodies()
      return true
    },
    ragdollRemove: (id) => {
      if (far || isResetInProgress()) return
      mover.postMessage({ ragdollRemove: id } satisfies Ask)
      wakeBodies()
    },
    onSettled: (npc) => { limp.delete(npc) },
    combatAudio: {
      bluntHit: (o) => getEars()?.combat.bluntHit(o) ?? false,
      bladeStab: (o) => getEars()?.combat.bladeStab(o) ?? false,
      shockwaveBoom: (o) => getEars()?.combat.shockwaveBoom(o) ?? false,
      npcVocal: (o) => getEars()?.combat.npcVocal(o) ?? false,
    },
  }

  /** The player jumps out of a moving car (car-bailout.ts): their ragdoll's id, or 0 where there is no room. */
  const throwOut = (bail: Bail): Promise<number> => far || isResetInProgress() ? Promise.resolve(0) : new Promise<number>((done) => {
    ragdollMade.push(done)
    mover.postMessage({ bail } satisfies Ask)
    wakeBodies()
  })

  let pillarsPromise: Promise<PillarsLoop | null> | null = null
  const startPillars = () => (pillarsPromise ??= import('../../../../../engine/page/pillars-loop.ts').then(({ createPillarsLoop }) => {
    pillars = createPillarsLoop({
      gpu, world, march, core: core as never, hud: over, staff, alive, moving, smoke, debris, water,
      ragdolls, limbs, limp, folkSeen, pose, tempo, query, phone, bayOn: BAY_ON, far, view,
      canvasSize: () => [canvas.width, canvas.height],
      getEars,
      getCarPlay,
      getFlames,
      getPortalToggle,
      getGpuSdfSculpt,
      ensureGpuSdfSculpt,
      jumpEye,
      make,
      applySnapshotEdits: (edits) => {
        if (isResetInProgress()) return
        put()
        for (const e of edits) {
          change(e)
          mover.postMessage(moverEdit(e, getHeard()) satisfies Ask)
        }
        setGrassNeedsRefresh(true)
      },
      flagsNow: getFlags,
      resetTemporal: resetTaa,
      onReset: (fn) => { pillarsResetHook = fn },
    })
    if (rewind) pillars.attachRewind(rewind)
    const ears = getEars()
    if (ears) pillars.onSoundReady(ears)
    void firstPicture.then(() => { void pillars?.restoreHashSnapshot() })
    return pillars
  }).catch((e: unknown) => { console.warn('pillars init failed:', e); return null }))

  // People struck by a shot, a blast or a car go limp and take their damage (combat-knockback.ts).
  const folkRise = createFolkRise({
    limp, ragdolls: () => ragdolls, now: () => simClock.nowMs() / 1000, ground: groundUnder,
    clear: (at, lying) => roomToStand((x, y, z) => core.world_kind(x, y, z), at, lying),
    carAt: (x, y, z, radius, seconds) => getStreetLife()?.carAt(x, y, z, radius, seconds) ?? false,
  })
  const { sweepRagdolls, localRagdolls, knockByVehicle, knock, applyFolkShot, shootFolk } = createFolkKnockback({
    deps, limp, folkRise, ragdolls: () => ragdolls, limbs, markShot, emitGunshotShock,
  })

  /** A cannon's shot: a steel ball 80 cm across, sent the way the eye looks at 42 m a second. What it strikes breaks. */
  const shoot = () => {
    if (isResetInProgress() || blockIfShielded()) return
    const v = view()
    const h = weaponHolder()
    let from: [number, number, number]
    let vel: [number, number, number]
    let aimDir: [number, number, number]
    let cannonHit: RayHit | null = null
    let cannonReach = 1200
    if (h) {
      const d = v.forward
      const minAhead = Math.max(0, (h.feet[0] - v.eye[0]) * d[0] + (h.feet[1] + 13 - v.eye[1]) * d[1] + (h.feet[2] - v.eye[2]) * d[2] + 8)
      let hit = rayHit(v.eye, d, 1200)
      if (hit && hit.dist < minAhead) hit = rayHit([v.eye[0] + d[0] * minAhead, v.eye[1] + d[1] * minAhead, v.eye[2] + d[2] * minAhead], d, 1200 - minAhead)
      cannonHit = hit
      const target: V3 = hit ? [hit.pos[0], hit.pos[1], hit.pos[2]] : [v.eye[0] + d[0] * 1200, v.eye[1] + d[1] * 1200, v.eye[2] + d[2] * 1200]
      from = [h.feet[0] + d[0] * 10, h.feet[1] + 13 + d[1] * 10, h.feet[2] + d[2] * 10]
      const toTarget = [target[0] - from[0], target[1] - from[1], target[2] - from[2]]
      cannonReach = hit ? Math.hypot(toTarget[0], toTarget[1], toTarget[2]) : 1200
      aimDir = unitV(toTarget)
      vel = [aimDir[0] * 420, aimDir[1] * 420, aimDir[2] * 420]
    } else {
      from = [v.eye[0] + v.forward[0] * 14, v.eye[1] + v.forward[1] * 14, v.eye[2] + v.forward[2] * 14]
      aimDir = unitV(v.forward)
      cannonHit = rayHit(from, aimDir, 1200)
      cannonReach = cannonHit?.dist ?? 1200
      vel = [aimDir[0] * 420, aimDir[1] * 420, aimDir[2] * 420]
    }
    const muzzle: V3 = [from[0] - aimDir[0] * 2.5, from[1] - aimDir[1] * 2.5, from[2] - aimDir[2] * 2.5]
    smoke.glint(muzzle, 3.4)
    smoke.exhaust(muzzle, aimDir, true, false)
    smoke.paint(
      [muzzle[0] + aimDir[0] * 2.5, muzzle[1] + aimDir[1] * 2.5, muzzle[2] + aimDir[2] * 2.5],
      [aimDir[0] * 36, aimDir[1] * 36 + 6, aimDir[2] * 36],
      [0.46, 0.45, 0.44],
      true,
    )
    smoke.paint(muzzle, [aimDir[0] * 16, aimDir[1] * 16 + 8, aimDir[2] * 16], [0.34, 0.34, 0.36], true)
    debris.spark(muzzle, 16, { dir: aimDir, speed: 125, spread: 0.42, lasts: 0.36, size: 0.16 })
    getTelemetry()?.edit({ op: 'shoot', from, speed: vel, radius: 4 })
    mover.postMessage({ ball: { from, speed: vel, radius: 4, kind: 12 | (5 << 8) } } satisfies Ask)
    emitGunshotShock(from, 34)
    const folkReach = cannonHit?.npcSeed !== undefined ? cannonReach + 4 : cannonReach
    const folkHit = shootFolk(from, aimDir, folkReach, 'cannon')
    if (folkHit) {
      debris.spark(folkHit.pos, 10, { dir: [-aimDir[0], -aimDir[1], -aimDir[2]], speed: 70, spread: 0.7, lasts: 0.3, size: 0.14 })
      smoke.paint(folkHit.pos, [aimDir[0] * 18, aimDir[1] * 18 + 6, aimDir[2] * 18], [0.55, 0.52, 0.48], true)
      knock(folkHit.pos, 14, 18)
    }
    if (cannonHit?.car && cannonHit.dist < 18) hitVehicleBody(cannonHit, aimDir, 'cannon')
    // Until the answer says how many bodies there are, there is at least this one to move.
    wakeBodies()
  }

  /** A blast's marks beyond the cells it empties (#226, #166, #1561): grass flattened/burnt, wind shockwave, wire whip, foliage leaf burst, rubble, smoke, and knockback. */
  const blasted = (at: readonly [number, number, number], radius: number, color?: readonly [number, number, number], prepared?: PreparedImpact) => {
    grass?.setShock(at, radius * 4, Math.min(2, radius / 8))
    grass?.scorch(at, radius * 1.4)
    grass?.flatten(at, radius * 2.5)
    getWindField?.()?.addShockwave(at, radius, Math.min(35, 16 + radius * 0.75))
    // Zero direction vector instructs catenary-wires to compute a per-span radial outward blast impulse.
    getCatenaryWires?.()?.triggerPoleSnap(at, [0, 0, 0], Math.min(180, 60 + radius * 4), radius * 5 + 40)
    // Check nearby canopy for LEAVES (13) and shed fluttering GPU foliage leaves outward with the shockwave (#1561).
    const canopyStart = performance.now()
    const leafHits = prepared?.leaves ?? canopyHits((x, y, z) => core.world_kind(x, y, z), at, radius)
    noteBusy('edit', 'canopy', canopyStart, performance.now())
    if (leafHits > 0 && debris) {
      debris.leaves(
        [at[0], at[1] + Math.min(24, radius * 0.8), at[2]],
        Math.min(140, Math.max(24, Math.round(radius * 3.8 + leafHits * 2))),
        { radius: Math.max(8, radius * 1.2), speed: Math.min(95, 36 + radius * 1.6), lasts: 4.2 },
      )
    }
    const rubbleStart = performance.now()
    if (rubble && radius >= 10 && !off.has('avbd')) rubble.spawnBurst(at, radius, Math.min(256, Math.round(radius * 6)), prepared?.ground ?? core.ground_at(Math.round(at[0]), Math.round(at[2])), color ?? [0.42, 0.38, 0.34], { emberHeat: 0.6, floor: prepared?.floor, deferFloor: prepared?.deferFloor })
    const smokeStart = performance.now()
    noteBusy('edit', 'rubble', rubbleStart, smokeStart)
    const r = radius * 2 + 16
    if (!prepared?.smoke && !prepared?.deferSmoke) smoke.refreshSmokeSolids({ minX: at[0] - r, minY: at[1] - r, minZ: at[2] - r, maxX: at[0] + r, maxY: at[1] + r, maxZ: at[2] + r })
    noteBusy('edit', 'smoke refresh', smokeStart, performance.now())
    // #1568 / #1778: 3D instanced chipped GPU debris shards inheriting struck voxel SurfaceAttr + paired HDR sparks & dust plumes.
    if (!off.has('debrisGpu')) {
      const bx = at[0], by = at[1], bz = at[2]
      const struckKind = core.world_kind(Math.round(bx), Math.round(by), Math.round(bz))
      const shardCount = phone ? Math.min(280, Math.round(radius * 12)) : Math.min(1800, Math.round(radius * 68))
      const sparkCount = phone ? Math.min(48, Math.round(radius * 3)) : Math.min(180, Math.round(radius * 10))
      const emitShards = (dp: GpuParticles) => {
        const vEye = view().eye
        dp.setAnchor([Math.floor(vEye[0] / 64) * 64, Math.floor(vEye[1] / 64) * 64, Math.floor(vEye[2] / 64) * 64])
        dp.emitShardBurst({
          center: [bx, by, bz],
          radius,
          count: shardCount,
          material: 'mixed',
          ...(struckKind ? { struckKind } : {}),
          ...(color ? { color } : {}),
        }, sparkCount)
      }
      const dp = getDebrisParticles?.() ?? null
      if (dp) {
        emitShards(dp)
      } else {
        const p = ensureDebrisParticles?.()
        if (p) afterEffect('shards ready', p, () => { const ready = getDebrisParticles?.() ?? null; if (ready) emitShards(ready) })
      }
    }
    // #1568: GPU compute 32^3 fire/smoke advection plume + solid obstacle refresh so smoke vents out newly blasted openings.
    if (!phone && !off.has('smokeGrid') && !off.has('fire') && query.get('fire') !== '0') {
      const bx = at[0], by = at[1], bz = at[2]
      const applyPlume = (sg: GpuSmokeGrid) => {
        sg.markSolidsDirty()
        if (radius >= 8) sg.addBlastPlume(bx, by, bz, radius)
      }
      const sg = getGpuSmokeGrid?.() ?? null
      if (sg) {
        applyPlume(sg)
      } else {
        const p = ensureGpuSmokeGrid?.()
        if (p) afterEffect('plume ready', p, () => { const ready = getGpuSmokeGrid?.() ?? null; if (ready) applyPlume(ready) })
      }
    }
    // #1568: Shallow-water blast ring when explosion strikes near Bay water or wet ground.
    if (!phone && !off.has('wakes') && at[1] <= 42) {
      const bx = at[0], by = at[1], bz = at[2]
      const sw = getShallowWaterWakes?.() ?? null
      if (sw) {
        sw.addBlastRing(bx, by, bz, radius)
      } else {
        const p = ensureShallowWaterWakes?.()
        if (p) afterEffect('wakes ready', p, () => { getShallowWaterWakes?.()?.addBlastRing(bx, by, bz, radius) })
      }
    }
    if (radius >= 10) {
      lastBlast = { at: [at[0], at[1], at[2]], radius, t: 0, ink: false }
      const v = view()
      const dist = Math.hypot(at[0] - v.eye[0], at[1] - v.eye[1], at[2] - v.eye[2])
      if (dist < 220) {
        const prox = Math.max(0, 1 - dist / 220)
        shooterApi.setSuppression(Math.min(0.5, prox * 0.55))
      }
    }
    knock(at, radius * 3 + 20, 40 + radius * 4)
    if (radius >= 10) getPoliceFeat()?.reportCrime('explosion', [at[0], at[1], at[2]])
    worldMarks(march).blast(at, radius)
    pillars?.onBlast(at, radius)
  }

  /** The cut made (cleave.ts `onCut`): told to the mover, and its marks on the world beside it. */
  const cleft = (cutData: CleaveCut) => {
    if (far || isResetInProgress() || blockIfShielded()) return
    addWaiting()
    mover.postMessage({ cleave: cutData } satisfies Ask)
    // Where it struck in the middle of the stroke: the road there is closed, the grass laid flat, rubble thrown and people cut down.
    const h = cutData.theta / 2
    const mid = unitV([cutData.e1[0] * Math.cos(h) + cutData.e2[0] * Math.sin(h), cutData.e1[1] * Math.cos(h) + cutData.e2[1] * Math.sin(h), cutData.e1[2] * Math.cos(h) + cutData.e2[2] * Math.sin(h)])
    const hit = rayHit(cutData.eye, mid, cutData.reach), d = hit?.dist ?? cutData.reach * 0.6
    const at: V3 = [Math.round(cutData.eye[0] + mid[0] * d), Math.round(cutData.eye[1] + mid[1] * d), Math.round(cutData.eye[2] + mid[2] * d)]
    getTelemetry()?.edit({ op: 'cut', at, radius: 44 })
    cuts.push({ at, radius: 44 })
    getPoliceFeat()?.reportCrime('explosion', [at[0], at[1], at[2]], { scale: 1.15 })
    grass?.setShock(at, 600, 1.4)
    getWindField?.()?.addShockwave(at, 44, 24)
    if (rubble && !off.has('avbd')) {
      let cutKind = 0
      if (hit?.bodyId) {
        cutKind = (moving.get(hit.bodyId)?.born.faces[1] ?? 0) >>> 16
      } else if (hit && !hit.car && hit.npcSeed === undefined) {
        cutKind = core.world_kind(
          Math.floor(hit.pos[0] - hit.normal[0] * 0.5),
          Math.floor(hit.pos[1] - hit.normal[1] * 0.5),
          Math.floor(hit.pos[2] - hit.normal[2] * 0.5),
        )
      }
      if (!cutKind) cutKind = sampleStruckKind((x, y, z) => core.world_kind(x, y, z), at, 4)
      const cutColor = rubbleBurstColor(cutKind, hue, [0.55, 0.5, 0.42])
      rubble.spawnBurst(at, 30, 96, core.ground_at(at[0], at[2]), cutColor, { emberHeat: 0.9, speedScale: 1.4 })
    }
    // (whoever the sheet passed through: within a metre and a half of it, within 45 m)
    for (const p of folkSeen.values()) {
      if (p.inCar) continue
      const o = [p.at[0] - cutData.eye[0], p.at[1] + 9 - cutData.eye[1], p.at[2] - cutData.eye[2]]
      const planeDist = Math.abs(o[0] * cutData.normal[0] + o[1] * cutData.normal[1] + o[2] * cutData.normal[2])
      if (planeDist < 15 && Math.hypot(o[0], o[1], o[2]) < Math.min(cutData.reach, 450)) knock([p.at[0], p.at[1] + 9 - cutData.normal[1] * 4, p.at[2]], 6, 30, 400)
    }
  }

  /** A cut through what is ahead, or through `at` (cells), as a player would draw it: a level stroke across the way to it. Resolves with where once the mover has made it. */
  const cut = async (at?: readonly number[], radius = 44) => {
    if (isResetInProgress()) return null
    const age = getMoverAge()
    if (!cleave) await spellsReady
    if (!cleave || isResetInProgress() || getMoverAge() !== age) return null
    const v = view()
    let target: V3
    let hit: Awaited<ReturnType<typeof march.pick>> | null = null
    if (at) target = [Math.round(at[0]), Math.round(at[1]), Math.round(at[2])]
    else {
      hit = await march.pick(v)
      if (!hit || isResetInProgress() || getMoverAge() !== age) return null
      target = v.eye.map((e, a) => Math.round(e + v.forward[a] * (hit!.t + 2))) as V3
    }
    const dist = Math.hypot(target[0] - v.eye[0], target[1] - v.eye[1], target[2] - v.eye[2])
    const way = dist < 1 ? unitV(v.forward) : unitV([target[0] - v.eye[0], target[1] - v.eye[1], target[2] - v.eye[2]])
    const across = unitV([-way[2], 0, way[0]]), spread = Math.tan(Math.min(0.9, Math.max(0.2, Math.atan2(radius, Math.max(1, dist)))))
    const from = unitV([way[0] - across[0] * spread, way[1], way[2] - across[2] * spread])
    const to = unitV([way[0] + across[0] * spread, way[1], way[2] + across[2] * spread])
    const done = new Promise<void>((r) => { cleftWaiters.push(r); setTimeout(r, 4000) })
    cleave.strike(v.eye, from, to)
    cuts.push({ at: target, radius })
    await done
    return { at: target, ...(hit ?? {}) }
  }

  /** The ground under a column for the grass (grass.ts): the height of its surface (the cell over its top), and what its top is made of (rule-only `top_at`, never building sectors on the main thread). */
  const groundSample = (x: number, z: number, out?: { y: number; kind: number }) => {
    const ix = out ? Math.floor(x) : Math.round(x)
    const iz = out ? Math.floor(z) : Math.round(z)
    const y = core.ground_at(ix, iz) + 1
    const kind = inRoom(ix, iz) ? 0 : core.top_at(ix, iz)
    if (out) { out.y = y; out.kind = kind; return out }
    return { y, kind }
  }

  /** What is heard of the weapons (sound/combat.ts), once there is sound. */
  const combatEars = new Proxy({} as Partial<CombatSound>, {
    get: (_, name) => (...a: unknown[]) => (getEars()?.combat as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined> | undefined)?.[name as string]?.(...a),
  })

  /** Third-person character holding the equipped weapon when visible; null in first-person, flying or mounted views. */
  const weaponHolder = (): WeaponHolder | null => {
    if (off.has('people') || alive.riding || !me.visible) return null
    const f = me.feet, h = me.handR
    if (!f || !h || h[0] * h[0] + h[1] * h[1] + h[2] * h[2] < 0.25) return null
    return {
      feet: f.at,
      handPos: [h[9], h[10], h[11]],
      handRight: [h[0], h[1], h[2]],
      handUp: [h[3], h[4], h[5]],
      handBack: [h[6], h[7], h[8]],
      yaw: f.yaw,
      drawn: me.figure.handDrawn,
    }
  }

  let weaponEquipTool: ToolName | null = null
  let weaponHeldFor = 0
  let firstPersonWeapon: WeaponMount | null = null
  let weaponPoseFn: typeof weaponPoseType | null = null
  let weaponWorksFn: typeof weaponWorksType | null = null
  let weaponMeshes: typeof WeaponMeshes | null = null
  /** The golden launcher's mesh, and whether the launcher last in hand is the golden one (it stays so while it is put away). */
  let goldenMesh: typeof GOLDEN_ROCKET_MESH | null = null
  let golden = false
  /** A weapon's model as it is held: the launcher in gold where that is the one. */
  const finished = (mesh: WeaponMesh | undefined) => (golden && goldenMesh && mesh?.id === 'rocket' ? goldenMesh : mesh)
  const weaponAnimTracker = createWeaponAnimTracker()
  const drawViewWeapon = () => me.on && me.view === 'head' && !(me.back > 0) && !me.carEntryPose && !me.scoped && !alive.riding && !off.has('people') && !off.has('combat')

  /** What the view is on, from someone whose feet are at `feet`: what it meets past them (`sought`), else a way off. */
  const aimedAt = (v: View, feet: readonly number[], sought: boolean, reach = 240): V3 => {
    const d = v.forward
    if (sought) {
      const minAhead = Math.max(0, (feet[0] - v.eye[0]) * d[0] + (feet[1] + 13 - v.eye[1]) * d[1] + (feet[2] - v.eye[2]) * d[2] + 8)
      let hit = rayHit(v.eye, d, reach)
      if (hit && hit.dist < minAhead && minAhead < reach) {
        hit = rayHit([v.eye[0] + d[0] * minAhead, v.eye[1] + d[1] * minAhead, v.eye[2] + d[2] * minAhead], d, reach - minAhead)
      }
      if (hit) return [hit.pos[0], hit.pos[1], hit.pos[2]]
    }
    return [v.eye[0] + d[0] * reach, v.eye[1] + d[1] * reach, v.eye[2] + d[2] * reach]
  }
  /** What everyone else in a shared world is told of the weapon in hand (figure-told.ts), or null for none. */
  const arms = (): Arms | null => {
    const act = combat?.action(), f = me.feet
    if (!act?.tool || !f || !me.on || alive.riding || me.carEntryPose || me.tumble) return null
    const raised = lastShooterTelemetry.active && Boolean(combat?.raised) && !me.isDown, to = raised ? aimedAt(view(), f.at, true, 3000) : null
    const x = to ? to[0] - f.at[0] : 0, y = to ? to[1] - f.at[1] - CHEST : 0, z = to ? to[2] - f.at[2] : -1
    return { tool: act.tool, raised, lit: act.saberIgnited && act.tool === 'saber', aim: [Math.atan2(y, Math.hypot(x, z)), Math.atan2(x, -z)], shots: act.shots ?? 0, swings: act.swings ?? 0, reloads: act.reloads ?? 0 }
  }

  /** Keeps the third-person character's carried weapon model, upper-body aim/swing/recoil pose, and skinned weapon transitions in sync with `combat`. */
  const syncWeapon = (dt: number, v: View, rate: number) => {
    firstPersonWeapon = null
    const act = combat?.action(dt * rate) ?? null
    if (act?.tool === 'rocket') golden = getTools()[getTool()]?.name === GOLDEN_RPG
    const f = me.feet
    // Getting in or out, the hands are the door's, and tumbling or getting up they hold nothing. Run unseen, the draw was
    // over when the body stood clear, and the gun was in the hand from one frame to the next (#1405).
    if (!f || !me.on || !!f.frame || !!alive.riding || !!me.carEntryPose || !!me.tumble || !weaponPoseFn) {
      weaponEquipTool = null
      weaponHeldFor = 0
      weaponAnimTracker.reset()
      me.weapon = null
      return
    }
    if (me.view === 'head' || me.scoped) {
      if (drawViewWeapon()) firstPersonWeapon = combat?.viewWeapon(v.eye, baseAimForward(), dt * rate) ?? null
      weaponEquipTool = act?.tool ?? null
      // A change of camera is not a new equip: the tracker keeps up, or leaving the sights would draw the gun again.
      weaponAnimTracker.step({
        tool: weaponEquipTool,
        fireAge: act?.tool && act.lastFireTool === act.tool ? act.lastFireAge : Infinity,
        ads: true,
        dt: dt * rate,
        hasSkinnedPlayer: Boolean(deps.hasSkinnedPlayer?.()),
      })
      me.weapon = act?.tool ? { strafe: true, shoulder: lastShooterTelemetry.active } : null
      return
    }
    const curTool: ToolName | null = act?.tool ?? null
    const fireAge = curTool && act && act.lastFireTool === curTool ? act.lastFireAge : Infinity
    const readyAim = Boolean(lastShooterTelemetry.raised)
    const hasSkinned = Boolean(deps.hasSkinnedPlayer?.())
    const tracked = weaponAnimTracker.step({
      tool: curTool,
      fireAge,
      ads: readyAim,
      dt: dt * rate,
      hasSkinnedPlayer: hasSkinned,
      reload: act?.reloading ? act.reloadProgress : undefined,
    })
    if (!curTool || !act) {
      weaponEquipTool = null
      weaponHeldFor = 0
      if (tracked.anim) {
        const model = tracked.holsterCarryTool ? weaponMeshes?.[tracked.holsterCarryTool as ToolName] : undefined
        me.weapon = { model: finished(model), anim: tracked.anim }
      } else {
        me.weapon = null
      }
      return
    }
    if (curTool !== weaponEquipTool) {
      weaponEquipTool = curTool
      weaponHeldFor = 0
    }
    weaponHeldFor += dt
    const d = v.forward, aimTarget = aimedAt(v, f.at, readyAim || curTool === 'grapple')
    const poseOut = weaponPoseFn(act, f.at, f.yaw, d, aimTarget, weaponHeldFor, readyAim)
    if (!poseOut) {
      me.weapon = null
      return
    }
    if (friends && curTool === 'saber' && act.saberSwinging && act.saberSwingT < act.saberSwingTime && poseOut.move?.aim) friends.swing(f.at, poseOut.move.aim)
    let model = poseOut.model
    if (hasSkinned && tracked.swapCarryTool && weaponMeshes) {
      model = weaponMeshes[tracked.swapCarryTool as ToolName] ?? model
    }
    me.weapon = { ...poseOut, model: finished(model) ?? model, shoulder: lastShooterTelemetry.active, ads: lastShooterTelemetry.ads, anim: tracked.anim ?? undefined, works: weaponWorksFn?.(act) }
  }

  /** Where each grappled anchor sits on its body, in the body's own frame, so that the cable is drawn to it as the body moves. */
  const anchored = new WeakMap<CableAnchor, V3>()
  let jointHandle = 0
  let litAt = 0

  const openCleavePass = () => import('../../../../../engine/page/cleave.ts').then(({ createCleave }) => createCleave(gpu, gpu.sceneFormat, {
    reach: CLEAVE_REACH,
    onCut: cleft,
    onCue: (what, much) => getEars()?.cleave(what, much),
    probe: (eye, dir, reach) => rayHit(eye, dir, reach)?.dist ?? null,
  })).then((made) => {
    cleave = made
    if (getTools()[getTool()]?.name === 'Cleave') pickTool(getTool())
  })

  const openRewindPass = () => import('../../../../../engine/page/rewind.ts').then(({ createRewind }) => createRewind(gpu, gpu.sceneFormat, {
    ground: (x, z) => core.ground_at(Math.round(x), Math.round(z)),
    onCue: (what) => getEars()?.rewind(what === 'back' ? 'rewinding' : what === 'go' ? 'live' : 'frozen'),
  })).then((made) => {
    rewind = made
    pillars?.attachRewind(made)
    made.onPose = (id, pos, rot) => { const p = moving.get(id); if (!p) return; p.pos = [pos[0], pos[1], pos[2]]; p.rot = [rot[0], rot[1], rot[2], rot[3]]; went.delete(p) }
    // Let go after it was wound back: each piece goes on from where it was put, as it was going then.
    made.onResumePose = (id, pos, rot, vel, spin) => { if (!far && moving.has(id)) mover.postMessage({ pose: { id, pos: [pos[0], pos[1], pos[2]], rot: [rot[0], rot[1], rot[2], rot[3]], vel: [vel[0], vel[1], vel[2]], spin: [spin[0], spin[1], spin[2]] } } satisfies Ask) }
  })

  const openGrassPass = () => (query.get('grass') === '0' || off.has('grass') || (phone && query.get('grass') !== '1')
    ? Promise.resolve()
    : import('../../../../../engine/page/grass.ts').then(({ createGrass }) => createGrass(device, gpu.sceneFormat, march)).then((made) => {
        grass = made
        const s = getShown()
        made.light(s.sun, s.day)
      }))

  const openRubblePass = () => (query.get('avbd') === '0' || off.has('avbd') || typeof device.createComputePipelineAsync !== 'function'
    ? Promise.resolve()
    : import('../../../../../engine/page/avbd-rubble.ts').then(({ createAvbdRubble, PHONE_MAX_RUBBLE_BODIES }) => createAvbdRubble(
        device,
        gpu.sceneFormat,
        march,
        core.rubble_tile ? { fillTile: (x0, z0, step, n, fromY, out) => { const ptr = core.rubble_tile!(x0, z0, step, n, fromY, 96, 64); out.set(wasmView(Float32Array, core.memory, ptr, n * n)) } } : groundUnder,
        phone ? { maxBodies: PHONE_MAX_RUBBLE_BODIES } : undefined,
      )).then((made) => {
        rubble = made
        const s = getShown()
        made.light(s.sun, s.day)
      }))

  const openCombatToolsPass = () => Promise.all([deps.loadCombat(), import('../../../../../engine/page/weapon-pose.ts'), import('../../../../../engine/page/weapon-mesh.ts')]).then(([{ createCombatTools, hasMeleeExports }, { weaponPose, weaponWorks }, { WEAPON_MESHES, GOLDEN_ROCKET_MESH }]) => {
    weaponPoseFn = weaponPose
    weaponWorksFn = weaponWorks
    weaponMeshes = WEAPON_MESHES
    goldenMesh = GOLDEN_ROCKET_MESH
    return createCombatTools(device, gpu.sceneFormat, {
      holder: weaponHolder,
      viewWeaponMesh: () => firstPersonWeapon !== null,
      melee: hasMeleeExports(core) ? core : null,
      combatAudio: combatEars,
      emitSparks: (at, dir, count, colour) => smoke.emitMoltenSparks(at, count, dir, colour),
      emitImpactDust: (at, normal, material, caliber) => smoke.combatImpactDust(at, normal, material, caliber),
      probeVehicleTire,
      probeVehicleGlass,
      raycast: rayHit,
      firearmRaycast, ...(friends && { sightWithin: friends.within }),
      groundAt: (x, z) => core.ground_at(Math.round(x), Math.round(z)),
      carveCells,
      // The blade through loose pieces it passes (the world's cells come as the arena's kerf).
      carveCapsule: (a, b, radius) => {
        for (const [id, p] of moving) {
          // (a thing wearing its fine look has its own piece hidden, `cell` 0, by living.ts: its cells are still the world's size)
          const r = Math.hypot(p.born.size[0], p.born.size[1], p.born.size[2]) * (p.cell || 1) * 0.5 + radius
          const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ap = [p.pos[0] - a[0], p.pos[1] - a[1], p.pos[2] - a[2]]
          const k = Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / Math.max(1e-6, ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2])))
          if (Math.hypot(ap[0] - ab[0] * k, ap[1] - ab[1] * k, ap[2] - ab[2] * k) < r) fight({ op: 'carveCapsule', body: id, a: [a[0], a[1], a[2]], b: [b[0], b[1], b[2]], radius })
        }
        friends?.blade(a, b)
        knock(b, 10, 20, 300)
      },
      igniteCell: (cell) => {
        const now = simClock.nowMs()
        if (isResetInProgress() || blockIfShielded() || now - litAt < 200) return
        litAt = now
        if (shared) return shared.lit(cell)
        mover.postMessage({ ignite: [cell[0], cell[1], cell[2]], radius: 2, tick: 0 } satisfies Ask)
      },
      ballisticsFire: (caliber, from, dir, hit, shot) => {
        if (isResetInProgress() || blockIfShielded()) return 0
        fight({ op: 'ballistics', caliber, from: [...from], dir: [...dir] }, hit?.dist, friends?.round(caliber, from, dir, hit ?? null))
        const impactCal = caliber === 5 ? 0 : caliber === 6 ? 2 : caliber
        emitGunshotShock(from, impactCal >= 2 ? 28 : impactCal === 0 ? 18 : 22)
        if (!hit) return 0
        if (hit.npcSeed !== undefined && hit.npcBone !== undefined) {
          const person = folkSeen.get(hit.npcSeed)
          if (person && applyFolkShot({
            person, bone: hit.npcBone, pos: [...hit.pos], dist: hit.dist, alreadyRagdoll: hit.npcAlreadyRagdoll ?? false,
          }, dir, 'rifle', { caliber }) || far) return 0
        } else if (!hitVehicleBody(hit, dir, 'rifle', from, shot)) {
          if (hit.bodyId) triggerHitmarker()
          else {
            worldMarks(march).bullet(hit.pos, hit.normal, hit.material, impactCal)
            // Shed a crisp burst of fluttering GPU leaves when bullets strike tree foliage (#1561).
            const isLeafHit = hit.material === 'leaves' || (typeof hit.material === 'number' && (hit.material & 15) === 13)
            if (isLeafHit && debris) {
              debris.leaves(hit.pos, impactCal >= 2 ? 28 : 18, {
                radius: 3.5,
                dir: [hit.normal[0] * 0.5 + dir[0] * 0.5, Math.max(0.25, hit.normal[1] * 0.5 + 0.35), hit.normal[2] * 0.5 + dir[2] * 0.5],
                speed: impactCal >= 2 ? 52 : 38,
                lasts: 3.4,
              })
            }
            if (hit.material === 11) {
              const gx = hit.pos[0] - hit.normal[0] * 0.5
              const gy = hit.pos[1] - hit.normal[1] * 0.5
              const gz = hit.pos[2] - hit.normal[2] * 0.5
              breachUpperWindow?.(gx, gy, gz, 2)
            }
          }
        }
        if (hit.dist > 80) emitGunshotShock(hit.pos, 16)
        return 0
      },
      shockwaveBlast: (at, radius, pressure, shrapnel) => {
        fight({ op: 'shockwave', at: [at[0], at[1], at[2]], radius, pressure, shrapnel })
        strike([Math.round(at[0]), Math.round(at[1]), Math.round(at[2])], Math.min(16, Math.round(radius * 0.3)), true)
        return 1
      },
      onRocketHit: (hit, dir) => {
        // (The golden one's goes off in a shower of it.)
        if (golden) debris?.burst([hit.pos[0] + hit.normal[0] * 6, hit.pos[1] + hit.normal[1] * 6, hit.pos[2] + hit.normal[2] * 6], 9, 60, [1, 0.72, 0.16], 0.5, 3.4, 1.1, true)
        hitVehicleBody(hit, dir, 'rocket')
        if (hit.bodyId === 0 && !hit.car && hit.npcSeed === undefined) {
          worldMarks(march).rocket(hit.pos, hit.normal, 12)
        }
      },
      beamsFire: (from, dir, power, dt) => {
        fight({ op: 'beams', from: [from[0], from[1], from[2]], dir: [dir[0], dir[1], dir[2]], power, dt })
        emitGunshotShock(from, 16)
        let o: V3 = [from[0], from[1], from[2]]
        let d = unitV(dir)
        let left = 512
        for (let bounce = 0; bounce <= 6 && left > 0.5; bounce++) {
          const bh = rayHit(o, d, left)
          const folkHit = shootFolk(o, d, bh?.npcSeed !== undefined ? bh.dist + 4 : (bh?.dist ?? left), 'laser', { dt })
          if (!bh) break
          friends?.laser(o, d, bh, dt)
          if (bounce === 0 && !folkHit && bh.dist > 80) emitGunshotShock(bh.pos, 14)
          if (bh.bodyId === 0 && !bh.car && bh.npcSeed === undefined) {
            worldMarks(march).laser(o, bh.pos, bh.normal)
          }
          hitVehicleBody(bh, d, 'laser')
          left -= bh.dist
          if (!bh.mirror) break
          const dn = d[0] * bh.normal[0] + d[1] * bh.normal[1] + d[2] * bh.normal[2]
          d = unitV([d[0] - 2 * dn * bh.normal[0], d[1] - 2 * dn * bh.normal[1], d[2] - 2 * dn * bh.normal[2]])
          o = [bh.pos[0] + bh.normal[0] * 0.05, bh.pos[1] + bh.normal[1] * 0.05, bh.pos[2] + bh.normal[2] * 0.05]
        }
      },
      jointsAddRope: (a, b, length, breaks) => {
        if (far || isResetInProgress()) return 0
        for (const end of [a, b]) {
          const p = end.bodyId ? moving.get(end.bodyId) : undefined
          if (p) anchored.set(end, turnV([-p.rot[0], -p.rot[1], -p.rot[2], p.rot[3]], [end.pos[0] - p.pos[0], end.pos[1] - p.pos[1], end.pos[2] - p.pos[2]]))
        }
        const handle = ++jointHandle
        mover.postMessage({ joint: { handle, op: 'rope', a: a.bodyId, b: b.bodyId, at: [a.pos[0], a.pos[1], a.pos[2]], to: [b.pos[0], b.pos[1], b.pos[2]], length, breaks } } satisfies Ask)
        wakeBodies()
        return handle
      },
      jointsSetWinch: (handle, speed) => {
        if (far || isResetInProgress()) return false
        mover.postMessage({ winch: { handle, speed } } satisfies Ask)
        wakeBodies()
        return true
      },
      // A rope let go (#412): an evicted grapple cable leaves the live solver too, not only the picture.
      jointsRemove: (handle) => {
        if (far || isResetInProgress()) return false
        mover.postMessage({ removeJoint: handle } satisfies Ask)
        wakeBodies()
        return true
      },
      anchorAt: (end) => {
        if (!end.bodyId) return end.pos
        const p = moving.get(end.bodyId), local = anchored.get(end)
        if (!p || !local) return null
        const w = turnV(p.rot, local)
        return [p.pos[0] + w[0], p.pos[1] + w[1], p.pos[2] + w[2]]
      },
    }, { cellScale: 1 })
  }).then((made) => { combat = made; pickTool(getTool()) })

  const spellsReady = behind('spells', (eagerAll ? Promise.resolve() : (LOCAL ? afterDissolve : firstPicture).then(() => new Promise<void>((r) => setTimeout(r, 0)))).then(() => Promise.all([
    openCleavePass(),
    openRewindPass(),
    openGrassPass(),
    openRubblePass(),
    openCombatToolsPass(),
    worldMarks(march).warm(),
  ])).catch((e) => { console.warn('spells: not all could be made', e); report.notes.push(`spells: ${e}`) }))

  /** Reusable scratch array + pooled entries for `rewind.record()` so parked/moving bodies allocate nothing per frame (#330). */
  const rewindBuf: { id: number; pos: [number, number, number]; rot: [number, number, number, number] }[] = []
  const rewindPool: { id: number; pos: [number, number, number]; rot: [number, number, number, number] }[] = []

  /** Shooter HUD, dynamic crosshair spread, AWP 2-stage scope zoom, and smooth recoil viewkick (#863, #865). */
  let lastShooterTelemetry: ShooterTelemetry = EMPTY_SHOOTER
  let fallbackRifleShots = 0
  let fallbackBloomRad = 0
  let fallbackKickPitchDeg = 0
  let fallbackKickYawDeg = 0

  // What the combat optics see and are set to: heat emitters, wakes and the hit pulses (combat-optics-feed.ts).
  const optics = createCombatOpticsFeed({
    deps, reducedMotion, combat: () => combat, shooter: () => lastShooterTelemetry,
  })

  /** The spray's share of the camera's kick, the blow of each shot (recoil-feel.ts), and the last shot's age when last looked. */
  const sprayKickRad: [number, number] = [0, 0], punch = createRecoilPunch()
  let lastShotAge = Infinity
  const stepShooter = (dt: number) => {
    const toolName = getTools()[getTool()]?.name ?? ''
    const engagedNow = !first || first.engaged
    const active = engagedNow && isShooterWeaponName(toolName) && !alive.riding && !getPodiumActive()
    const reduce = optics.isReducedFlash()
    combat?.setReducedFlash(reduce)
    optics.decayPulses(dt)
    const fov = getFov(), driveFov = getDriveFov(), spellFov = getSpellFov()
    const baseFov = (driveFov === 0 && fov > 0 && fov < 180 ? fov : Math.min(115, Math.max(40, (Number.isFinite(fov) ? fov : 70) + driveFov))) + spellFov

    combat?.setMovement({
      speed: me.on ? me.moveSpeed : 0,
      airborne: me.on && me.aloft,
      crouching: me.on && me.crouching,
    })

    const downed = (me.figure?.down ?? 0) > 0.1
    if (!active || downed || deps.isPlayerDead?.() || isResetInProgress()) combat?.setAim(false)
    const ext = combat?.telemetry() ?? null
    const st = combat?.state() ?? null
    const rifleShots = st?.rifle.shots ?? 0
    if (rifleShots > fallbackRifleShots) {
      const fired = rifleShots - fallbackRifleShots
      fallbackRifleShots = rifleShots
      if (active && !ext) {
        fallbackBloomRad = Math.min(0.055, fallbackBloomRad + 0.015 * fired)
        fallbackKickPitchDeg = Math.min(7.5, fallbackKickPitchDeg + 1.15 * fired)
        const side = rifleShots % 2 === 0 ? 1 : -1
        fallbackKickYawDeg = Math.max(-2.2, Math.min(2.2, fallbackKickYawDeg + side * 0.25))
      }
    } else if (rifleShots < fallbackRifleShots) {
      fallbackRifleShots = rifleShots
    }
    const bloomDecay = Math.exp(-dt / 0.16)
    const kickDecay = Math.exp(-dt / 0.14)
    fallbackBloomRad *= bloomDecay
    fallbackKickPitchDeg *= kickDecay
    fallbackKickYawDeg *= kickDecay
    if (fallbackBloomRad < 1e-4) fallbackBloomRad = 0
    if (Math.abs(fallbackKickPitchDeg) < 1e-3) fallbackKickPitchDeg = 0
    if (Math.abs(fallbackKickYawDeg) < 1e-3) fallbackKickYawDeg = 0

    const playedHud = getPlayedHud()
    if (!active) {
      me.scoped = false
      me.weaponSpeed = null
      optics.followAdsBokeh(0, dt, reduce)
      const targetFactor = 1
      let zoomBlend = getShooterZoomBlend()
      zoomBlend = reduce ? targetFactor : zoomBlend + (targetFactor - zoomBlend) * (1 - Math.exp(-dt / 0.04))
      if (Math.abs(zoomBlend - 1) < 1e-3) zoomBlend = 1
      setShooterZoomBlend(zoomBlend)
      recoilKickRad.fill(0)
      punch.reset()
      controls.setZoomFov?.(null, baseFov)
      if (lastShooterTelemetry.active) {
        lastShooterTelemetry = { ...EMPTY_SHOOTER, fovDeg: baseFov }
        playedHud?.setShooter(lastShooterTelemetry)
      }
      return
    }

    me.weaponSpeed = ext?.maxMoveSpeed ?? null
    const moveSpeed = ext?.moveSpeed ?? (me.on ? me.moveSpeed : 0)
    const accurateThreshold = ext?.accurateThreshold ?? 15.5
    const airborne = me.on && me.aloft
    const movePenalty = airborne ? 0.045 : moveSpeed > accurateThreshold ? Math.min(0.05, ((moveSpeed - accurateThreshold) / 30) * 0.036) : 0
    const spreadRad = ext?.spreadRad ?? (0.002 + movePenalty + fallbackBloomRad)
    const accurate = ext?.accurate ?? (!airborne && moveSpeed <= accurateThreshold && fallbackBloomRad < 0.005)

    const targetPitchDeg = ext ? ext.recoilPitchDeg : fallbackKickPitchDeg
    const targetYawDeg = ext ? ext.recoilYawDeg : fallbackKickYawDeg
    // (A shot is one more than the last heard of: its age went back.)
    const did = combat?.action() ?? null, shotAge = did?.lastFireTool ? did.lastFireAge : Infinity
    if (shotAge < lastShotAge) punch.shot(did?.lastFireTool, Math.max(1, ext?.zoomFactor ?? 1))
    lastShotAge = shotAge
    punch.step(dt)
    sprayKickRad[0] = reduce ? 0 : sprayKickRad[0]; sprayKickRad[1] = reduce ? 0 : sprayKickRad[1]
    if (!reduce) {
      const targetP = (targetPitchDeg * Math.PI) / 180
      const targetY = (targetYawDeg * Math.PI) / 180
      const attackP = Math.abs(targetP) > Math.abs(sprayKickRad[0]) ? 0.022 : 0.065
      const attackY = Math.abs(targetY) > Math.abs(sprayKickRad[1]) ? 0.022 : 0.065
      sprayKickRad[0] += (targetP - sprayKickRad[0]) * (1 - Math.exp(-dt / attackP))
      sprayKickRad[1] += (targetY - sprayKickRad[1]) * (1 - Math.exp(-dt / attackY))
      if (Math.abs(sprayKickRad[0]) < 1e-5 && targetP === 0) sprayKickRad[0] = 0
      if (Math.abs(sprayKickRad[1]) < 1e-5 && targetY === 0) sprayKickRad[1] = 0
    }

    recoilKickRad[0] = sprayKickRad[0] + (reduce ? 0 : punch.pitch); recoilKickRad[1] = sprayKickRad[1]
    recoilKickRad[2] = reduce ? 0 : punch.roll; recoilKickRad[3] = reduce ? 0 : punch.lens

    const hasScope = ext?.hasScope ?? weaponHasScope(ext?.weaponId ?? toolName)
    const zoomStage = ext?.zoomStage ?? 0
    const zoomFactor = hasScope ? scopeZoomFactor(zoomStage) : (combat?.shoulderZoom ?? 1)
    const ads = zoomFactor > 1
    // (Down the gun's own sights. From behind the shoulder it is the one aiming who went out of focus, #2590.)
    optics.followAdsBokeh(ads && !me.scoped && me.view === 'head' ? 0.82 : 0, dt, reduce)
    const raised = !downed && !ext?.reloading && (me.view === 'head' || Boolean(combat?.raised))
    me.scoped = Boolean(hasScope && zoomStage > 0 && me.on && !alive.riding && !me.feet?.frame)
    let zoomBlend = getShooterZoomBlend()
    zoomBlend = reduce ? zoomFactor : zoomBlend + (zoomFactor - zoomBlend) * (1 - Math.exp(-dt / 0.035))
    if (Math.abs(zoomBlend - zoomFactor) < 1e-3) zoomBlend = zoomFactor
    setShooterZoomBlend(zoomBlend)
    const scopedFov = scopeZoomFovDeg(baseFov, zoomFactor)
    controls.setZoomFov?.(zoomFactor > 1 ? scopedFov : null, baseFov)

    lastShooterTelemetry = {
      weaponName: ext?.weaponName ?? toolName,
      weaponId: ext?.weaponId ?? combat?.tool ?? undefined,
      active: true,
      spreadRad,
      moveSpeed,
      accurateThreshold,
      accurate,
      recoilPitchDeg: targetPitchDeg,
      recoilYawDeg: targetYawDeg,
      recoilIndex: ext?.recoilIndex,
      mag: ext?.mag ?? null,
      magSize: ext?.magSize ?? null,
      reserve: ext?.reserve ?? null,
      reloading: Boolean(ext?.reloading),
      reloadProgress: ext?.reloadProgress,
      hasScope,
      zoomStage,
      zoomFactor,
      raised,
      ads,
      fovDeg: scopeZoomFovDeg(baseFov, zoomBlend),
    }
    playedHud?.setShooter(lastShooterTelemetry)
  }

  /** The spells, each frame, before the eye is placed: the Cleave's slowing and its hold on the view, and time's key. */
  const stepSpells = (dt: number) => {
    let rate = 1
    setSpellFov(0)
    setSpellJolt([0, 0, 0])
    stepShooter(dt)
    if (mover.localStrike && (deps.isPlayerDead?.() || getVisiting() > 0)) mover.localStrike.cancel()
    if (cleave) {
      // On a trip (the way in's dive or still, a plain visit): the mover's world has gone ahead to where it ends, and
      // the eye has not, so nothing is struck or cut until it is there (#332).
      if (getVisiting() > 0) cleave.clear()
      const s = cleave.step(dt, view(), canvas.width / Math.max(1, canvas.height))
      rate *= s.timeScale
      setSpellFov(s.fovDelta)
      setSpellJolt(s.jolt)
      // (and for as long as the mover still holds something in the air, or has yet to lift what a cut freed: a
      // building is gathered over many steps, and on a slow phone that outlasts the cut's own beat, #254)
      const curMoverHanging = deps.getMoverHanging ? deps.getMoverHanging() : moverHanging
      if (s.hanging || curMoverHanging > 0) {
        if (deps.getHangOwed && deps.setHangOwed) deps.setHangOwed(deps.getHangOwed() + dt)
        else hangOwed += dt
      }
    }
    if (rewind) {
      if (!actions.held(controls, 'rewind')) timeKey = false
      const was = rewind.state, r = rewind.step(dt, timeKey, view())
      rate *= r.rate
      if (was !== 'live' || r.state !== 'live') mover.localStrike?.cancel()
      // (time stopped: what moves stands where it is drawn, and is not drawn on ahead of the last step)
      if (was === 'live' && r.state !== 'live') for (const p of moving.values()) went.delete(p)
      // (time let go after rewind: drop blasts, flame sites, and puffs born after the rewind point so they never replay,
      // and reset upper-window materialization dedup so any rewound sealed panes can be breached again)
      if (was !== 'live' && r.state === 'live') {
        smoke.pruneAfter(rewind.clock)
        deps.resetUpperWindows?.()
      }
      // While time runs, record solver poses (`went.get(p)?.toPos ?? p.pos`) rather than `drawAhead` extrapolated poses (#330).
      // Record even when `moving.size === 0` so `rewind.clock` keeps advancing for billows and flame sites (`note` writes 0 bytes when quiet).
      if (r.state === 'live') {
        let ri = 0
        for (const [id, p] of moving) {
          const w = went.get(p)
          const sp = w && w.step >= 0 ? w.toPos : p.pos
          const sr = w && w.step >= 0 ? w.toRot : p.rot
          let entry = rewindPool[ri]
          if (!entry) rewindPool[ri] = entry = { id, pos: [0, 0, 0], rot: [0, 0, 0, 1] }
          entry.id = id
          entry.pos[0] = sp[0]; entry.pos[1] = sp[1]; entry.pos[2] = sp[2]
          entry.rot[0] = sr[0]; entry.rot[1] = sr[1]; entry.rot[2] = sr[2]; entry.rot[3] = sr[3]
          rewindBuf[ri++] = entry
        }
        rewindBuf.length = ri
        // (The wheel's slow motion too: this clock is the folk's and the ragdolls' (frame-loop.ts `soloSimTime`).)
        simClock.setRate('spell', rate)
        syncPaceChannels()
        rewind.record(dt * simClock.unpausedRate, rewindBuf, getHeard())
      }
    }
    simClock.setRate('spell', rate)
    syncPaceChannels()
    if (lastBlast) { lastBlast.t += dt; if (lastBlast.t > 0.7) lastBlast = null }
    sweepRagdolls(PLAYER_RAGDOLL)
    if (limp.size) {
      folkRise.step()
      const simStep = dt * simClock.unpausedRate
      const eye = view().eye
      for (const [seed, entry] of limp) {
        if (simStep > 0) entry.age += simStep
        if (ragdolls.isKnockedOut(seed)) entry.ko = true
        const poseNow = ragdolls.poseFor(seed)
        if (poseNow) { entry.at[0] = poseNow.pelvisPos[0]; entry.at[1] = poseNow.pelvisPos[1]; entry.at[2] = poseNow.pelvisPos[2] }
        if (entry.age <= LIMP_LONGEST || folkRise.rises(seed)) continue
        if (entry.ko && Math.hypot(entry.at[0] - eye[0], entry.at[2] - eye[2]) <= KO_RETIRE_DIST) continue
        limp.delete(seed)
        ragdolls.release(seed)
      }
    }
  }

  /** The weapons moved on, by the world's time, with the eye where it is. */
  const stepFight = (dt: number, v: View, rate: number) => {
    combat?.update(dt * rate, v.eye, baseAimForward())
  }

  /** The Cleave's seam and time's motes drawn into the picture, and what the last pass is told of them and of the last blast: null when it is told nothing. */
  const drawSpells = (encoder: GPUCommandEncoder, to: Offscreen, v: View, t: number) => {
    if (cleave) cleave.draw(encoder, to, v, t)
    if (rewind) rewind.draw(encoder, to, v, t)
    if (off.has('postfx')) return null
    Object.assign(fx, fxNone)
    fx.view = v
    fx.aspect = to.size[0] / Math.max(1, to.size[1])
    fx.depthUv[0] = to.size[0] / to.allocSize[0]
    fx.depthUv[1] = to.size[1] / to.allocSize[1]
    fx.seam.glow = 0; fx.rings.age = 0; fx.shock.power = 0; fx.hole.power = 0
    cleave?.postFx(fx)
    rewind?.postFx(fx)
    getPoliceFeat()?.postFx(fx)
    const nowSec = performance.now() / 1000, reduced = reducedMotion?.matches ?? false
    inkGate.gateRewind(fx, nowSec, reduced)
    if (lastBlast) inkGate.applyBlast(fx, lastBlast, reduced)
    return fxLive(fx) ? fx : null
  }

  // Small Magic (#226) and the live tools (#166), for the checks and the Studio: each null until it is made.
  const shooterApi: ShooterApi = {
    get active() { return lastShooterTelemetry.active },
    get hudMode() {
      return activeHudMode({
        garage: document.documentElement.classList.contains('garage-work'),
        racing: document.documentElement.classList.contains('racing'),
        driving: !!alive.riding,
        flying: !me.on && !alive.riding,
        building: !!staff?.held,
        shooter: lastShooterTelemetry.active,
        multiplayer: Boolean(document.getElementById('lobby-tag')),
      }).id
    },
    get telemetry() { return lastShooterTelemetry },
    get zoomStage() { return lastShooterTelemetry.zoomStage },
    setZoomStage(stage: ZoomStage) {
      combat?.setAim(stage > 0)
      if (stage === 2) combat?.zoomBy(1)
    },
    get ads() { return Boolean(lastShooterTelemetry.ads || lastShooterTelemetry.zoomStage > 0) },
    setAds(on: boolean) {
      combat?.setAim(on)
      if (on && !combat?.telemetry()?.hasScope) combat?.zoomBy(1)
    },
    get viewkickRad() { return [recoilKickRad[0], recoilKickRad[1]] as const },
    get hitmarkers() { return combatHitmarkers },
    setHitmarkers(on: boolean) {
      combatHitmarkers = Boolean(on)
      saveShooterPrefs({ combatHitmarkers })
      getRealmUiRef()?.syncShooterPrefs?.({ combatHitmarkers })
      getPlayedHud()?.setHitmarkers(combatHitmarkers)
    },
    flashHitmarker(headshot = false) { triggerHitmarker(headshot) },
    get thermalMode() { return optics.thermalMode },
    setThermalMode(mode: CombatThermalMode) {
      optics.thermalMode = mode === 'thermal' || mode === 'breach' ? mode : 'off'
    },
    cycleThermalMode() {
      const mode = optics.thermalMode === 'off' ? 'thermal' : optics.thermalMode === 'thermal' ? 'breach' : 'off'
      optics.thermalMode = mode
      over.notice(mode === 'thermal' ? 'Thermal optic' : mode === 'breach' ? 'Breach scanner' : 'Optic off', 1800)
      return mode
    },
    get reducedFlash() { return optics.isReducedFlash() },
    setReducedFlash(on: boolean | null) {
      optics.reducedFlashOverride = on === null ? null : Boolean(on)
      combat?.setReducedFlash(optics.isReducedFlash())
    },
    get adsBokeh() { return optics.adsBokeh },
    setAdsBokeh(strength: number | null) {
      optics.adsBokeh = strength === null ? null : Math.max(0, Math.min(1, Number(strength) || 0))
    },
    get ambientRim() { return optics.ambientRim },
    setAmbientRim(strength: number) {
      optics.ambientRim = Math.max(0, Math.min(1, Number(strength) || 0))
    },
    triggerHitPulse: optics.triggerHitPulse,
    setSuppression: optics.setSuppression,
  }

  return {
    limp,
    folkRise,
    ragdollMade,
    cleftWaiters,
    localRagdolls,
    limbs,
    throwOut,
    get firstPersonWeapon() { return firstPersonWeapon },
    get cleave() { return cleave },
    get rewind() { return rewind },
    get grass() { return grass },
    get rubble() { return rubble },
    get combat() { return combat },
    get pillars() { return pillars },
    get pillarsResetHook() { return pillarsResetHook },
    spellsReady,
    get spellRate() { return simClock.getRate('spell') },
    get hangOwed() { return deps.getHangOwed ? deps.getHangOwed() : hangOwed },
    set hangOwed(v: number) { if (deps.setHangOwed) deps.setHangOwed(v); else hangOwed = v },
    get moverHanging() { return deps.getMoverHanging ? deps.getMoverHanging() : moverHanging },
    set moverHanging(v: number) { if (deps.setMoverHanging) deps.setMoverHanging(v); else moverHanging = v },
    get timeKey() { return timeKey },
    set timeKey(v: boolean) { timeKey = v },
    get lastBlast() { return lastBlast },
    set lastBlast(v: BlastFlashState | null) { lastBlast = v },
    get combatHitmarkers() { return combatHitmarkers },
    set combatHitmarkers(v: boolean) { combatHitmarkers = v },
    get weaponEquipTool() { return weaponEquipTool },
    set weaponEquipTool(v: ToolName | null) { weaponEquipTool = v },
    get weaponHeldFor() { return weaponHeldFor },
    set weaponHeldFor(v: number) { weaponHeldFor = v },
    clearWeaponPose() { firstPersonWeapon = null; weaponEquipTool = null; weaponHeldFor = 0; weaponAnimTracker.reset(); me.weapon = null },
    worldPace,
    startPillars,
    emitGunshotShock,
    shoot,
    knockByVehicle,
    knock,
    shootFolk,
    blasted,
    cleft,
    cut,
    groundSample,
    arms,
    /** What a ray meets, someone's own figure (`seed`) left out: a friend's shot starts at their own hand. */
    traceFrom: (from: V3, way: V3, reach: number, seed: number): RayHit | null => traceWorldRay(from, way, reach, { ...rayInput(), people: [...bodies()].filter((p) => p.seed !== seed) }),
    syncWeapon,
    stepShooter,
    stepSpells,
    stepFight,
    drawSpells,
    combatOptics: optics.combatOptics,
    onPlayerDamage: optics.onPlayerDamage,
    shooterApi,
    async rebindGpu(next) {
      gpu = next.gpu
      device = next.gpu.device
      world = next.world
      march = next.march
      if (next.staff) staff = next.staff
      if (next.smoke) smoke = next.smoke
      if (next.debris) debris = next.debris
      if (next.water) water = next.water
      if (next.ragdolls) ragdolls = next.ragdolls
      // Clear stale GPU handles before recreating on the replacement device so nothing draws with dead pipelines.
      cleave = null
      combat = null
      grass = null
      rubble = null
      rewind = null
      // Required player tools (`cleave`, `rewind`, `combat`) must reopen cleanly; propagate failures so
      // recovery never reports success with broken tools. Optional visual passes log if skipped.
      await Promise.all([
        openCleavePass(),
        openRewindPass(),
        openCombatToolsPass(),
        openGrassPass().catch((e) => { report.notes.push(`grass recovery skipped: ${e}`) }),
        openRubblePass().catch((e) => { report.notes.push(`rubble recovery skipped: ${e}`) }),
      ])
    },
  }
}
