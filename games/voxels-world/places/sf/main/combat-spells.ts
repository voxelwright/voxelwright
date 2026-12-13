// Shooting/ballistics, ragdoll knockback/limp slots, Small Magic (`startPillars`), cleave (`cleft`, `cut`),
// weapon pose sync (`syncWeapon`), lazy combat/spells loader, `stepShooter`, `stepSpells`, `drawSpells`,
// `stepFight`, and `shooterApi` extracted from `engine/page/main.ts` (#166, #226, #859, #863, #865).
import { behind } from './behind-loader.ts'
import { actions } from '../../../../../engine/page/actions.ts'
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import type { Gpu, Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { Report } from '../../../../../engine/probe/tell.ts'
import { rubbleBurstColor, sampleStruckKind, type AvbdRubble } from '../../../../../engine/page/avbd-rubble.ts'
import { ON as BAY_ON } from '../../../../../engine/page/bay.ts'
import type { CarPlay } from '../../../../../engine/page/carplay.ts'
import type { Cleave, CleaveCut } from '../../../../../engine/page/cleave.ts'
import type { CableAnchor, CombatTools, RayHit, ToolName, WeaponHolder } from '../../../../../engine/page/combat-api.ts'
import {
  extractHeroHeatEmitters,
  gateHitPulseTrigger,
  isCombatOpticsActive,
  MAX_HEAT_WAKES,
  MAX_THERMAL_EMITTERS,
  THERMAL_KIND_BRAKE,
  THERMAL_KIND_CHARACTER,
  THERMAL_KIND_ENGINE,
  THERMAL_KIND_FIRE,
  type CombatOpticsInput,
  type CombatOpticsWake,
  type CombatProjectedReticle,
  type CombatThermalMode,
  type ThermalEmitter,
} from '../../../../../engine/page/combat-optics.ts'
import type { HeroHeat } from '../../../../../engine/page/hero-mesh/heat.ts'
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
  type HudModeId,
  type ShooterTelemetry,
  type ZoomStage,
} from '../../../../../engine/page/hud-shell.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { InteriorSystem } from '../../../../../engine/page/interiors.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import type { Ask, Combat } from '../../../../../engine/page/mover.ts'
import { createWeaponAnimTracker, type Person } from '../../../../../engine/page/people.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { PlayHud } from '../../../../../engine/page/play-hud.ts'
import { wheelTimeScale } from '../../../../../engine/page/radial.ts'
import { isPoliceSeed } from '../../../src/police.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { BONE as BONE_VAL, RAGDOLL_MODE as RAGDOLL_MODE_VAL } from '../../../../../engine/page/ragdoll-bridge.ts'
import type {
  BoneRayHit,
  HitOptions,
  HitOrBlast,
  RagdollLiveController,
  RagdollMoverCallbacks,
  ShotWeapon,
  raycastFolkBones as raycastFolkBonesFn,
  resolveShotImpact as resolveShotImpactFn,
} from '../../../../../engine/page/ragdoll-live.ts'
import { traceFirearmImpact, type RayWorldInput, type traceWorldRay as traceWorldRayFn } from '../../../../../engine/page/ray-hit.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { Shock } from '../../../../../engine/page/residents.ts'
import type { Rewind } from '../../../../../engine/page/rewind.ts'
import type { CombatSound } from '../../../../../engine/page/sound/combat.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { WalkInManager } from '../../../../../engine/page/walkin-interiors.ts'
import type { Wand } from '../../../../../engine/page/wand.ts'
import { wasmView } from '../../../../../engine/page/wasm.ts'
import type { Flowing, ShallowWaterWakes } from '../../../../../engine/page/water.ts'
import type { GpuParticles } from '../../../../../engine/page/gpu-particles.ts'
import type { GpuSmokeGrid } from '../../../../../engine/page/smoke-grid.ts'
import type { GpuSdfSculpt } from '../../../../../engine/page/sdf-sculpt.ts'
import type { WEAPON_MESHES as WeaponMeshes, WeaponMount } from '../../../../../engine/page/weapon-mesh.ts'
import type { weaponPose as weaponPoseType } from '../../../../../engine/page/weapon-pose.ts'
import type { World } from '../../../../../engine/page/world.ts'
import { M, type Core, type Went } from '../../../../../engine/page/main/types.ts'

declare global { var VW_LANDING: boolean | undefined }

type V3 = [number, number, number]

/** How far off a cut looks for what it was drawn across (cells): 102 m, the core's most. */
export const CLEAVE_REACH = 1024
/** The most people down at once. */
export const LIMP_MOST = 12
/** How long a non-KO ragdoll may lie before it is retired if unable to get up (s, sim clock), and how far away a KO'd ragdoll must be before retiring (cells). */
export const LIMP_LONGEST = 25
export const KO_RETIRE_DIST = 600

export interface LimpEntry {
  age: number
  ko: boolean
  token: number
  at: [number, number, number]
}

export const EMPTY_SHOOTER: ShooterTelemetry = {
  weaponName: '',
  active: false,
  spreadRad: 0.002,
  moveSpeed: 0,
  accurateThreshold: 15.5,
  accurate: true,
  recoilPitchDeg: 0,
  recoilYawDeg: 0,
  mag: null,
  magSize: null,
  reserve: null,
  reloading: false,
  hasScope: false,
  zoomStage: 0,
  zoomFactor: 1,
  ads: false,
  fovDeg: 70,
}

export interface ShooterApi {
  readonly active: boolean
  readonly hudMode: HudModeId
  readonly telemetry: ShooterTelemetry
  readonly zoomStage: ZoomStage
  setZoomStage(stage: ZoomStage): void
  readonly ads: boolean
  setAds(on: boolean): void
  readonly viewkickRad: readonly [number, number]
  readonly hitmarkers: boolean
  setHitmarkers(on: boolean): void
  flashHitmarker(headshot?: boolean): void
  readonly thermalMode: CombatThermalMode
  setThermalMode(mode: CombatThermalMode): void
  cycleThermalMode(): CombatThermalMode
  readonly reducedFlash: boolean
  setReducedFlash(on: boolean | null): void
  readonly projectedReticle: boolean
  setProjectedReticle(on: boolean): void
  readonly adsBokeh: number | null
  setAdsBokeh(strength: number | null): void
  readonly ambientRim: number
  setAmbientRim(strength: number): void
  triggerHitPulse(angleRad: number, strength?: number): void
  setSuppression(strength: number): void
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
  readonly mover: { postMessage(ask: Ask): void }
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
  readonly getInteriorSys: () => InteriorSystem | null
  readonly getWalkInSys: () => WalkInManager | null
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
  readonly breachUpperWindow?: (wx: number, wy: number, wz: number, radius?: number) => boolean
  readonly resetUpperWindows?: () => void
  /** True from a death until the player is put back: the wheel slows nothing then. */
  readonly isPlayerDead?: () => boolean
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
  readonly recoilKickRad: [number, number]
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
}

export interface CombatSpellsController {
  readonly limp: Map<number, LimpEntry>
  readonly ragdollMade: ((id: number) => void)[]
  readonly cleftWaiters: (() => void)[]
  readonly localRagdolls: boolean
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
  bootPillars(): Promise<void>
  emitGunshotShock(at: readonly number[], radius: number): void
  shoot(): void
  knockByVehicle(p: Person, impulse: V3): void
  knock(at: readonly number[], radius: number, power: number, cut?: number): void
  shootFolk(from: readonly [number, number, number], dir: readonly [number, number, number], reach: number, weapon: ShotWeapon, opts?: { caliber?: number; dt?: number }): BoneRayHit<Person> | null
  blasted(at: readonly [number, number, number], radius: number, color?: readonly [number, number, number]): void
  cleft(cut: CleaveCut): void
  cut(at?: readonly number[], radius?: number): Promise<{ at: V3; [key: string]: unknown } | null>
  groundSample(x: number, z: number, out?: { y: number; kind: number }): { y: number; kind: number }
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

const unitV = (a: readonly number[]): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1
  return [a[0] / l, a[1] / l, a[2] / l]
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
    core, over, alive, me, moving, went,
    folkSeen, shotFolkSeeds, shocks, cuts, pose, tempo, query, canvas, controls,
    phone, far, first, stageWorkbench, eagerAll, hasCompute, afterDissolve, firstPicture,
    report, off, mover, folkClock, groundUnder, view, baseAimForward, hue,
    getShown, getEars, getCarPlay, getFlames, getPortalToggle, getStreetLife, getPoliceFeat,
    getRacing, getInteriorSys, getWalkInSys, getPlayedHud, getGroundTrails, getWindField, getCatenaryWires, breachUpperWindow, getDebrisParticles, ensureDebrisParticles, getGpuSmokeGrid, ensureGpuSmokeGrid, getShallowWaterWakes, ensureShallowWaterWakes, getGpuSdfSculpt, ensureGpuSdfSculpt, getRealmUiRef, getTelemetry,
    getTools, getTool, pickTool, getFlags, getHeard, getMoverAge, getVisiting,
    isResetInProgress, isMenuPaused, getPodiumActive, blockIfShielded, wakeBodies, addWaiting,
    put, change, make, strike, jumpEye, resetTaa, setGrassNeedsRefresh,
    getFov, getDriveFov, getSpellFov, setSpellFov, setSpellJolt,
    getShooterZoomBlend, setShooterZoomBlend, recoilKickRad,
    traceWorldRay, raycastFolkBones, resolveShotImpact, rows, BONE, RAGDOLL_MODE,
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
  let limpToken = 0

  /** Acoustic/visual gunfire shock for nearby crowds and traffic (distinct from cratering blast shocks, #859). */
  const emitGunshotShock = (at: readonly number[], radius: number) => {
    if (far || isResetInProgress()) return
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
  /** General tool ray, including the broad NPC shapes used by lasers and rockets. */
  const rayHit = (from: readonly number[], dir: readonly number[], reach: number): RayHit | null =>
    traceWorldRay(from, dir, reach, { ...rayInput(), people: folkSeen.values() })
  const firearmRaycast = (from: readonly [number, number, number], dir: readonly [number, number, number], reach: number): RayHit | null =>
    traceFirearmImpact(from, dir, reach, rayInput(), folkSeen.values(), (seed) => ragdolls.poseFor(seed))

  let combatHitmarkers = loadShooterPrefs().combatHitmarkers
  let lastLaserHitmarkerAt = -1000
  const triggerHitmarker = (headshot = false) => {
    if (!combatHitmarkers) return
    getPlayedHud()?.flashHitmarker(headshot)
  }
  const livingLaserAt = new WeakMap<Thing, number>()
  const hitVehicleBody = (hit: RayHit, dir: readonly number[], weapon: 'rifle' | 'rocket' | 'laser' | 'cannon') => {
    const streetLife = getStreetLife()
    const policeFeat = getPoliceFeat()
    if (hit.car) {
      const isPoliceCar = hit.car.emergency === 'police' || (streetLife?.snapshot(hit.pos[0], hit.pos[2], 90).some((c) => c.id === hit.car!.id && c.emergency === 'police') ?? false)
      streetLife?.hitCar(hit.car.id, hit.pos, dir, weapon, hit.normal)
      policeFeat?.onVehicleHit(hit.car.id, isPoliceCar, weapon, hit.pos)
      if (weapon !== 'laser' || simClock.nowMs() - lastLaserHitmarkerAt > 360) {
        lastLaserHitmarkerAt = simClock.nowMs()
        triggerHitmarker(false)
      }
      return true
    }
    if (!hit.bodyId) return false
    const th = alive.things.find((t) => t.id === hit.bodyId)
    if (!th || (th.controls ?? 'drive') !== 'drive') return false
    if (weapon === 'laser') {
      const tNow = simClock.nowMs()
      if (tNow - (livingLaserAt.get(th) ?? -9999) < 160) return true
      livingLaserAt.set(th, tNow)
      if (tNow - lastLaserHitmarkerAt > 360) { lastLaserHitmarkerAt = tNow; triggerHitmarker(false) }
    } else {
      triggerHitmarker(false)
    }
    const speed = weapon === 'rocket' ? 115 : weapon === 'cannon' ? 105 : weapon === 'rifle' ? 38 : 32
    const push = weapon === 'rocket' ? 11000 : weapon === 'cannon' ? 9500 : weapon === 'rifle' ? 2400 : 1800
    alive.hit(th, hit.pos, hit.normal, speed, push)
    return true
  }

  /** A weapon's work, told to the mover and answered as a blast is. */
  const fight = (c: Combat) => {
    if (far || isResetInProgress() || blockIfShielded()) return
    addWaiting()
    mover.postMessage({ combat: c } satisfies Ask)
    wakeBodies()
  }

  /** Emptied cells (x, y, z each, as the melee arena tells them), as one edit of the world. */
  const carveCells = (cells: Int32Array) => {
    if (far || isResetInProgress() || blockIfShielded() || cells.length < 3) return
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
    ragdollSpawn: (feet) => far || isResetInProgress() ? 0 : new Promise<number>((done) => {
      ragdollMade.push(done)
      mover.postMessage({ ragdoll: [feet[0], feet[1], feet[2]] } satisfies Ask)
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
    onSettled: (npc) => { limp.delete(npc) },
    combatAudio: {
      bluntHit: (o) => getEars()?.combat.bluntHit(o) ?? false,
      bladeStab: (o) => getEars()?.combat.bladeStab(o) ?? false,
      shockwaveBoom: (o) => getEars()?.combat.shockwaveBoom(o) ?? false,
      npcVocal: (o) => getEars()?.combat.npcVocal(o) ?? false,
    },
  }

  let pillarsPromise: Promise<PillarsLoop | null> | null = null
  const startPillars = () => (pillarsPromise ??= import('../../../../../engine/page/pillars-loop.ts').then(({ createPillarsLoop }) => {
    pillars = createPillarsLoop({
      gpu, world, march, core: core as never, hud: over, staff, alive, moving, smoke, debris, water,
      ragdolls, limbs, folkSeen, pose, tempo, query, phone, bayOn: BAY_ON, far, view,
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

  const bootPillars = async (): Promise<void> => {
    if (!LOCAL || stageWorkbench) await startPillars()
    else if (!globalThis.VW_LANDING) void behind('pillars', afterDissolve.then(startPillars))
  }

  const localRagdolls = !far && query.get('ragdolls') !== '0'
  /** Ensures a slot is free for `seed`, evicting the oldest/farthest KO'd ragdoll if at cap (`LIMP_MOST`). */
  const ensureLimpSlot = (seed: number): boolean => {
    if (limp.has(seed) || limp.size < LIMP_MOST) return true
    const eye = view().eye
    let evictSeed: number | null = null
    let evictScore = -Infinity
    for (const [s, e] of limp) {
      if (!e.ko && e.age <= LIMP_LONGEST) continue
      const d = Math.hypot(e.at[0] - eye[0], e.at[2] - eye[2])
      const score = (d > 200 ? 10_000 : 0) + e.age * 10 + d
      if (score > evictScore) { evictScore = score; evictSeed = s }
    }
    if (evictSeed === null) return false
    limp.delete(evictSeed)
    ragdolls.forget(evictSeed)
    return true
  }

  const knockPerson = (p: Person, impulse: V3, hit: HitOrBlast, opts?: HitOptions) => {
    const seed = p.seed, token = ++limpToken
    const existing = limp.get(seed)
    const poseNow = ragdolls.poseFor(seed)
    // If a KO'd ragdoll sat unhit past `bodies/mod.rs::RAGDOLL_RETIRE` (30 s), drop its stale id so a follow-up shot respawns where it lies.
    if (existing && existing.age >= 29) ragdolls.forget(seed)
    const spawnAt: V3 = poseNow ? [poseNow.feetPos[0], poseNow.feetPos[1], poseNow.feetPos[2]] : [p.at[0], p.at[1], p.at[2]]
    const entry: LimpEntry = {
      age: 0,
      ko: Boolean(opts?.ko || existing?.ko || ragdolls.isKnockedOut(seed)),
      token,
      at: poseNow ? [poseNow.pelvisPos[0], poseNow.pelvisPos[1], poseNow.pelvisPos[2]] : [p.at[0], p.at[1] + 9, p.at[2]],
    }
    limp.set(seed, entry)
    const failed = () => { if (limp.get(seed)?.token === token && !ragdolls.poseFor(seed)) limp.delete(seed) }
    void ragdolls.onHitOrBlast(seed, spawnAt, impulse, hit, limbs, opts).then((done) => {
      if (!done) { failed(); return }
      const cur = limp.get(seed)
      if (cur && ragdolls.isKnockedOut(seed)) cur.ko = true
    }, failed)
  }

  const knockByVehicle = (p: Person, impulse: V3) => {
    if (!limp.has(p.seed) && !blockIfShielded() && ensureLimpSlot(p.seed)) {
      knockPerson(p, impulse, BONE.Pelvis)
      const policeFeat = getPoliceFeat()
      if (isPoliceSeed(p.seed)) policeFeat?.onOfficerHit(p.seed, 90, true)
      else policeFeat?.reportCrime('assault_civilian', [p.at[0], p.at[1], p.at[2]])
    }
  }

  /** People within `radius` of a place go limp, thrown out from it (`power`: their speed, cells a second); with `cut`, a blade's. */
  const knock = (at: readonly number[], radius: number, power: number, cutEnergy = 0) => {
    if (!localRagdolls || blockIfShielded()) return
    const policeFeat = getPoliceFeat()
    for (const p of folkSeen.values()) {
      if (p.inCar) continue
      const poseNow = ragdolls.poseFor(p.seed)
      const cx = poseNow ? poseNow.pelvisPos[0] : p.at[0]
      const cy = poseNow ? poseNow.pelvisPos[1] : p.at[1] + 9
      const cz = poseNow ? poseNow.pelvisPos[2] : p.at[2]
      const o = [cx - at[0], cy - at[1], cz - at[2]], d = Math.hypot(o[0], o[1], o[2])
      if (d > radius) continue
      if (!ensureLimpSlot(p.seed)) return
      const k = power * 70 * (1 - d / radius) ** 0.5, w = unitV([o[0], Math.abs(o[1]) + d * 0.6 + 1, o[2]])
      knockPerson(p, [w[0] * k, w[1] * k, w[2] * k], cutEnergy > 0 ? { bone: BONE.Chest, cutEnergy } : { radius: radius / M })
      if (isPoliceSeed(p.seed)) policeFeat?.onOfficerHit(p.seed, cutEnergy > 0 ? 120 : Math.round(power * 2), cutEnergy > 0 || power >= 35)
    }
  }

  const applyFolkShot = (
    hit: BoneRayHit<Person>,
    dir: readonly [number, number, number],
    weapon: ShotWeapon,
    opts?: { caliber?: number; dt?: number },
  ): BoneRayHit<Person> | null => {
    if (!localRagdolls || blockIfShielded() || !ensureLimpSlot(hit.person.seed)) return null
    shotFolkSeeds.add(hit.person.seed)
    const poseNow = ragdolls.poseFor(hit.person.seed)
    const alreadyDowned = hit.alreadyRagdoll && (poseNow?.mode === RAGDOLL_MODE.FullRagdoll || ragdolls.isKnockedOut(hit.person.seed))
    const impact = resolveShotImpact(hit.bone, dir, weapon, {
      caliber: opts?.caliber,
      dt: opts?.dt,
      alreadyDowned,
      prevDamage: ragdolls.damageOf(hit.person.seed),
    })
    const target: HitOrBlast = impact.cutEnergy > 0 ? { bone: impact.bone, cutEnergy: impact.cutEnergy } : impact.bone
    knockPerson(hit.person, impact.impulse, target, { damage: impact.damage, ko: impact.fatal, enableReflexes: false, suppressBlunt: weapon === 'rifle' })
    const gt = getGroundTrails?.()
    if (gt) {
      const gx = hit.pos[0], gz = hit.pos[2]
      const gy = groundUnder(gx, hit.pos[1] + 6, gz)
      gt.stampCombatStain([gx, gy, gz], impact.fatal || impact.cutEnergy > 0 ? 4.8 : 3.2, impact.fatal ? 0.95 : 0.78)
    }
    const policeFeat = getPoliceFeat()
    if (isPoliceSeed(hit.person.seed)) {
      policeFeat?.onOfficerHit(hit.person.seed, Math.max(25, Math.round(impact.damage * 100)), impact.fatal || hit.bone === BONE.Head)
    } else {
      policeFeat?.reportCrime('assault_civilian', hit.pos)
    }
    if (weapon !== 'laser' || simClock.nowMs() - lastLaserHitmarkerAt > 360) {
      lastLaserHitmarkerAt = simClock.nowMs()
      triggerHitmarker(hit.bone === BONE.Head)
    }
    if (hit.dist > 80) emitGunshotShock(hit.pos, weapon === 'cannon' ? 28 : weapon === 'laser' ? 14 : 20)
    return hit
  }

  /** Laser and cannon still sample the per-bone shapes along each segment they travel. */
  const shootFolk = (
    from: readonly [number, number, number],
    dir: readonly [number, number, number],
    reach: number,
    weapon: ShotWeapon,
    opts?: { caliber?: number; dt?: number },
  ): BoneRayHit<Person> | null => {
    if (!localRagdolls) return null
    const hit = raycastFolkBones(from, dir, reach, folkSeen.values(), (seed) => ragdolls.poseFor(seed))
    return hit ? applyFolkShot(hit, dir, weapon, opts) : null
  }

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
  const blasted = (at: readonly [number, number, number], radius: number, color?: readonly [number, number, number]) => {
    grass?.setShock(at, radius * 4, Math.min(2, radius / 8))
    grass?.scorch(at, radius * 1.4)
    grass?.flatten(at, radius * 2.5)
    getWindField?.()?.addShockwave(at, radius, Math.min(35, 16 + radius * 0.75))
    // Zero direction vector instructs catenary-wires to compute a per-span radial outward blast impulse.
    getCatenaryWires?.()?.triggerPoleSnap(at, [0, 0, 0], Math.min(180, 60 + radius * 4), radius * 5 + 40)
    // Check nearby canopy for LEAVES (13) and shed fluttering GPU foliage leaves outward with the shockwave (#1561).
    let leafHits = 0
    const probeR = Math.max(12, Math.min(64, Math.round(radius * 2.2)))
    const bx = Math.round(at[0]), by = Math.round(at[1]), bz = Math.round(at[2])
    for (let dy = -6; dy <= probeR; dy += 8) {
      for (let dz = -probeR; dz <= probeR; dz += 12) {
        for (let dx = -probeR; dx <= probeR; dx += 12) {
          if ((core.world_kind(bx + dx, by + dy, bz + dz) & 15) === 13) leafHits++
        }
      }
    }
    if (leafHits > 0 && debris) {
      debris.leaves(
        [at[0], at[1] + Math.min(24, radius * 0.8), at[2]],
        Math.min(140, Math.max(24, Math.round(radius * 3.8 + leafHits * 2))),
        { radius: Math.max(8, radius * 1.2), speed: Math.min(95, 36 + radius * 1.6), lasts: 4.2 },
      )
    }
    if (rubble && radius >= 10 && !off.has('avbd')) rubble.spawnBurst(at, radius, Math.min(256, Math.round(radius * 6)), core.ground_at(Math.round(at[0]), Math.round(at[2])), color ?? [0.42, 0.38, 0.34], { emberHeat: 0.6 })
    const r = radius * 2 + 16
    smoke.refreshSmokeSolids({ minX: at[0] - r, minY: at[1] - r, minZ: at[2] - r, maxX: at[0] + r, maxY: at[1] + r, maxZ: at[2] + r })
    // #1568: GPU visual debris shards (thousands of tumbling glass/brick/concrete/spark shards, zero Wasm overhead).
    if (!off.has('debrisGpu')) {
      const bx = at[0], by = at[1], bz = at[2]
      const shardCount = phone ? Math.min(320, Math.round(radius * 14)) : Math.min(2800, Math.round(radius * 95))
      const emitShards = (dp: GpuParticles) => {
        const vEye = view().eye
        dp.setAnchor([Math.floor(vEye[0] / 64) * 64, Math.floor(vEye[1] / 64) * 64, Math.floor(vEye[2] / 64) * 64])
        dp.emitDebrisBurst({ center: [bx, by, bz], radius, count: shardCount, material: 'mixed' })
      }
      const dp = getDebrisParticles?.() ?? null
      if (dp) {
        emitShards(dp)
      } else {
        const p = ensureDebrisParticles?.()
        if (p) void p.then(() => { const ready = getDebrisParticles?.() ?? null; if (ready) emitShards(ready) })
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
        if (p) void p.then(() => { const ready = getGpuSmokeGrid?.() ?? null; if (ready) applyPlume(ready) })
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
        if (p) void p.then(() => { getShallowWaterWakes?.()?.addBlastRing(bx, by, bz, radius) })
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
    const kind = getWalkInSys()?.containsCellXZ(ix, iz) ? 0 : core.top_at(ix, iz)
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
    }
  }

  let weaponEquipTool: ToolName | null = null
  let weaponHeldFor = 0
  let firstPersonWeapon: WeaponMount | null = null
  let weaponPoseFn: typeof weaponPoseType | null = null
  let weaponMeshes: typeof WeaponMeshes | null = null
  const weaponAnimTracker = createWeaponAnimTracker()
  const drawViewWeapon = () => me.on && me.view === 'head' && !me.scoped && !alive.riding && !off.has('people') && !off.has('combat')

  /** Keeps the third-person character's carried weapon model, upper-body aim/swing/recoil pose, and skinned weapon transitions in sync with `combat`. */
  const syncWeapon = (dt: number, v: View, rate: number) => {
    firstPersonWeapon = null
    const act = combat?.action(dt * rate) ?? null
    const f = me.feet
    if (!f || !me.on || !!f.frame || !!alive.riding || !weaponPoseFn) {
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
    })
    if (!curTool || !act) {
      weaponEquipTool = null
      weaponHeldFor = 0
      if (tracked.anim) {
        const model = tracked.holsterCarryTool ? weaponMeshes?.[tracked.holsterCarryTool as ToolName] : undefined
        me.weapon = { model, anim: tracked.anim }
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
    const d = v.forward
    let aimTarget: V3 = [v.eye[0] + d[0] * 240, v.eye[1] + d[1] * 240, v.eye[2] + d[2] * 240]
    if (readyAim || curTool === 'grapple') {
      const minAhead = Math.max(0, (f.at[0] - v.eye[0]) * d[0] + (f.at[1] + 13 - v.eye[1]) * d[1] + (f.at[2] - v.eye[2]) * d[2] + 8)
      let hit = rayHit(v.eye, d, 240)
      if (hit && hit.dist < minAhead && minAhead < 240) {
        hit = rayHit([v.eye[0] + d[0] * minAhead, v.eye[1] + d[1] * minAhead, v.eye[2] + d[2] * minAhead], d, 240 - minAhead)
      }
      if (hit) aimTarget = [hit.pos[0], hit.pos[1], hit.pos[2]]
    }
    const poseOut = weaponPoseFn(act, f.at, f.yaw, d, aimTarget, weaponHeldFor, readyAim)
    if (!poseOut) {
      me.weapon = null
      return
    }
    let model = poseOut.model
    if (hasSkinned && tracked.swapCarryTool && weaponMeshes) {
      model = weaponMeshes[tracked.swapCarryTool as ToolName] ?? model
    }
    me.weapon = { ...poseOut, model, shoulder: lastShooterTelemetry.active, anim: tracked.anim ?? undefined }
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
    : import('../../../../../engine/page/avbd-rubble.ts').then(({ createAvbdRubble }) => createAvbdRubble(device, gpu.sceneFormat, march, core.rubble_tile ? { fillTile: (x0, z0, step, n, fromY, out) => { const ptr = core.rubble_tile!(x0, z0, step, n, fromY, 96, 64); out.set(wasmView(Float32Array, core.memory, ptr, n * n)) } } : groundUnder)).then((made) => {
        rubble = made
        const s = getShown()
        made.light(s.sun, s.day)
      }))

  const openCombatToolsPass = () => Promise.all([deps.loadCombat(), import('../../../../../engine/page/weapon-pose.ts'), import('../../../../../engine/page/weapon-mesh.ts')]).then(([{ createCombatTools, hasMeleeExports }, { weaponPose }, { WEAPON_MESHES }]) => {
    weaponPoseFn = weaponPose
    weaponMeshes = WEAPON_MESHES
    return createCombatTools(device, gpu.sceneFormat, {
      holder: weaponHolder,
      viewWeaponMesh: () => firstPersonWeapon !== null,
      melee: hasMeleeExports(core) ? core : null,
      sports: null,
      combatAudio: combatEars,
      emitSparks: (at, dir, count, colour) => smoke.emitMoltenSparks(at, count, dir, colour),
      emitImpactDust: (at, normal, material, caliber) => smoke.combatImpactDust(at, normal, material, caliber),
      raycast: rayHit,
      firearmRaycast,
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
        knock(b, 10, 20, 300)
      },
      igniteCell: (cell) => {
        const now = simClock.nowMs()
        if (far || isResetInProgress() || blockIfShielded() || now - litAt < 200) return
        litAt = now
        mover.postMessage({ ignite: [cell[0], cell[1], cell[2]], radius: 2, tick: 0 } satisfies Ask)
      },
      ballisticsFire: (caliber, from, dir, hit) => {
        if (far || isResetInProgress() || blockIfShielded()) return 0
        fight({ op: 'ballistics', caliber, from: [...from], dir: [...dir] })
        const impactCal = caliber === 5 ? 0 : caliber === 6 ? 2 : caliber
        emitGunshotShock(from, impactCal >= 2 ? 28 : impactCal === 0 ? 18 : 22)
        if (!hit) return 0
        if (hit.npcSeed !== undefined && hit.npcBone !== undefined) {
          const person = folkSeen.get(hit.npcSeed)
          if (person && applyFolkShot({
            person, bone: hit.npcBone, pos: [...hit.pos], dist: hit.dist, alreadyRagdoll: hit.npcAlreadyRagdoll ?? false,
          }, dir, 'rifle', { caliber })) return 0
        } else if (!hitVehicleBody(hit, dir, 'rifle')) {
          if (hit.bodyId) triggerHitmarker()
          else {
            pillars?.onBulletHit(hit.pos, hit.normal, hit.material, impactCal)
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
        hitVehicleBody(hit, dir, 'rocket')
        if (hit.bodyId === 0 && !hit.car && hit.npcSeed === undefined) {
          pillars?.onRocketHit(hit.pos, hit.normal, 12)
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
          if (bounce === 0 && !folkHit && bh.dist > 80) emitGunshotShock(bh.pos, 14)
          if (bh.bodyId === 0 && !bh.car && bh.npcSeed === undefined) {
            pillars?.onLaserHit(o, bh.pos, bh.normal)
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

  // Third-person combat optics state (#1566): zero-GC pre-allocated scratch buffers so idle frames do 0 work.
  let thermalMode: CombatThermalMode = 'off'
  let reducedFlashOverride: boolean | null = null
  let projectedReticleOn = true
  let adsBokehOverride: number | null = null
  let ambientRimStrength = 0.75
  let rawHitPulse = 0
  let hitPulseAngle = 0
  let rawSuppression = 0
  let lastHitFlashAt = -10
  let adsBokehBlend = 0

  const emitterScratch: ThermalEmitter[] = Array.from({ length: MAX_THERMAL_EMITTERS }, () => ({
    ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, radius: 0, heat: 0, kind: 0,
  }))
  const wakeScratch: { ax: number; ay: number; az: number; bx: number; by: number; bz: number; radius: number; heat: number }[] =
    Array.from({ length: MAX_HEAT_WAKES }, () => ({ ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, radius: 0, heat: 0 }))
  const reticlePosScratch: [number, number, number] = [0, 0, 0]
  const reticleNormScratch: [number, number, number] = [0, 1, 0]
  const reticleDirScratch: [number, number, number] = [0, 0, 1]
  const reticleColorScratch: [number, number, number] = [0.22, 1.05, 0.68]
  const reticleScratch: CombatProjectedReticle = {
    pos: reticlePosScratch,
    normal: reticleNormScratch,
    aimDir: reticleDirScratch,
    radius: 0,
    color: reticleColorScratch,
  }
  const opticsOutScratch: {
    view: View
    time: number
    depth: GPUTextureView | null
    depthSize: [number, number]
    night: number
    adsBokeh: number
    adsFocusDepth: number
    thermalMode: CombatThermalMode
    reticle: CombatProjectedReticle | null
    ambientRim: number
    hitPulse: number
    hitAngleRad: number
    suppression: number
    reducedFlash: boolean
    wakes: readonly CombatOpticsWake[]
    wakeCount: number
    emitters: readonly ThermalEmitter[]
    emitterCount: number
  } = {
    view: null as unknown as View,
    time: 0,
    depth: null,
    depthSize: [1, 1],
    night: 0,
    adsBokeh: 0,
    adsFocusDepth: 0,
    thermalMode: 'off',
    reticle: null,
    ambientRim: 0,
    hitPulse: 0,
    hitAngleRad: 0,
    suppression: 0,
    reducedFlash: false,
    wakes: wakeScratch,
    wakeCount: 0,
    emitters: emitterScratch,
    emitterCount: 0,
  }
  const FRONT_AXIS_DIRS: readonly (readonly [number, number, number])[] = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
  const turnScratch: [number, number, number] = [0, 0, 0]
  const restOriginScratch: [number, number, number] = [0, 0, 0]
  const vehicleById = new Map<number, Thing>()
  const heroHeatRecency = new WeakMap<HeroHeat, { rev: number; lastHotSec: number }>()

  const turnVInto = (q: readonly number[], vx: number, vy: number, vz: number, out: [number, number, number]): [number, number, number] => {
    const qx = q[0], qy = q[1], qz = q[2], qw = q[3]
    const tx = 2 * (qy * vz - qz * vy)
    const ty = 2 * (qz * vx - qx * vz)
    const tz = 2 * (qx * vy - qy * vx)
    out[0] = vx + qw * tx + (qy * tz - qz * ty)
    out[1] = vy + qw * ty + (qz * tx - qx * tz)
    out[2] = vz + qw * tz + (qx * ty - qy * tx)
    return out
  }

  let vehicleMapLen = -1
  let vehicleMapFirstId = -1
  let vehicleMapLastId = -1
  let vehicleMapBuiltThisFrame = false
  const rebuildVehicleMap = () => {
    const list = alive.things
    vehicleById.clear()
    for (let i = 0; i < list.length; i++) {
      const item = list[i]
      if ((item.controls ?? 'drive') === 'drive') vehicleById.set(item.id, item)
    }
    vehicleMapLen = list.length
    vehicleMapFirstId = list.length > 0 ? list[0].id : -1
    vehicleMapLastId = list.length > 0 ? list[list.length - 1].id : -1
    vehicleMapBuiltThisFrame = true
  }
  const refreshVehicleMap = () => {
    const list = alive.things
    const firstId = list.length > 0 ? list[0].id : -1
    const lastId = list.length > 0 ? list[list.length - 1].id : -1
    if (list.length === vehicleMapLen && firstId === vehicleMapFirstId && lastId === vehicleMapLastId) return
    rebuildVehicleMap()
  }
  // Hoisted visitor state + callback so thermal collection allocates 0 closures per frame.
  let tmEx = 0, tmEy = 0, tmEz = 0, tmNowSec = 0, tmEmitCount = 0
  let tmCarWheels: ReturnType<NonNullable<typeof deps.getCarWheels>> = null
  const visitMovingThermal = (p: Piece, id: number) => {
    if (tmEmitCount >= MAX_THERMAL_EMITTERS) return
    const dx = p.pos[0] - tmEx, dy = p.pos[1] - tmEy, dz = p.pos[2] - tmEz
    if (dx * dx + dy * dy + dz * dz > 1400 * 1400) return
    const heroHeat = p.hero?.skin.heat
    if (heroHeat?.values) {
      const rest = heroHeat.restSize
      const cell = p.cell || 1
      restOriginScratch[0] = rest[0] * 0.5 * cell
      restOriginScratch[1] = rest[1] * 0.5 * cell
      restOriginScratch[2] = rest[2] * 0.5 * cell
      const hScale = heroHeatTempScale(heroHeat, tmNowSec)
      tmEmitCount = extractHeroHeatEmitters(
        heroHeat,
        p.pos,
        p.rot,
        restOriginScratch,
        cell,
        emitterScratch,
        tmEmitCount,
        4,
        hScale,
      )
    }
    let th = vehicleById.get(id)
    if (!th && !vehicleMapBuiltThisFrame) {
      rebuildVehicleMap()
      th = vehicleById.get(id)
    }
    if (th) {
      const fLocal = FRONT_AXIS_DIRS[(th.motor.front ?? 0) & 3]
      const fwd = turnVInto(p.rot, fLocal[0], fLocal[1], fLocal[2], turnScratch)
      const fwdX = fwd[0], fwdY = fwd[1], fwdZ = fwd[2]
      const engX = p.pos[0] + fwdX * 14.5
      const engY = p.pos[1] + fwdY * 14.5 + 3.8
      const engZ = p.pos[2] + fwdZ * 14.5
      tmEmitCount = pushEmitter(
        tmEmitCount,
        engX - fwdX * 4.5, engY, engZ - fwdZ * 4.5,
        engX + fwdX * 4.5, engY + 1.5, engZ + fwdZ * 4.5,
        7.8, 0.88, THERMAL_KIND_ENGINE,
      )
      const ws = tmCarWheels?.state.get(id)
      if (ws && th.motor.feet) {
        for (let wi = 0; wi < th.motor.feet.length && wi < ws.wheels.length && tmEmitCount < MAX_THERMAL_EMITTERS; wi++) {
          const bh = ws.wheels[wi].heat
          if (bh <= 0.12) continue
          const ft = th.motor.feet[wi]
          const lw = turnVInto(p.rot, ft.at[0], ft.at[1], ft.at[2], turnScratch)
          const wx = p.pos[0] + lw[0], wy = p.pos[1] + lw[1], wz = p.pos[2] + lw[2]
          tmEmitCount = pushEmitter(
            tmEmitCount,
            wx, wy - 1.2, wz,
            wx, wy + 1.2, wz,
            3.8, Math.min(1.35, 0.52 + bh * 0.85), THERMAL_KIND_BRAKE,
          )
        }
      }
    }
  }

  const heroHeatTempScale = (h: HeroHeat, nowSec: number): number => {
    let rec = heroHeatRecency.get(h)
    if (!rec) {
      rec = { rev: h.revision, lastHotSec: nowSec }
      heroHeatRecency.set(h, rec)
      return 1.0
    }
    if (h.revision !== rec.rev) {
      rec.rev = h.revision
      rec.lastHotSec = nowSec
      return 1.0
    }
    // Smoothly cool static burn-dose grids (e.g. old charred wrecks) after active heating stops.
    const idleSec = Math.max(0, nowSec - rec.lastHotSec)
    return 0.16 + 0.84 * Math.exp(-idleSec / 18.0)
  }

  const isReducedFlash = (): boolean =>
    reducedFlashOverride !== null
      ? reducedFlashOverride
      : Boolean((reducedMotion?.matches ?? false) || document.documentElement.dataset.vxMotion === 'reduce')

  const pushEmitter = (
    count: number,
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    radius: number, heat: number, kind: number,
  ): number => {
    if (count >= MAX_THERMAL_EMITTERS) return count
    const e = emitterScratch[count]
    e.ax = ax; e.ay = ay; e.az = az
    e.bx = bx; e.by = by; e.bz = bz
    e.radius = radius; e.heat = heat; e.kind = kind
    return count + 1
  }

  const stepShooter = (dt: number) => {
    const toolName = getTools()[getTool()]?.name ?? ''
    const engagedNow = !first || first.engaged
    const active = engagedNow && isShooterWeaponName(toolName) && !alive.riding && !getInteriorSys()?.active && !getPodiumActive()
    const reduce = isReducedFlash()
    combat?.setReducedFlash(reduce)
    // Exponential decay on directional hit & suppression edge pulses.
    if (rawHitPulse > 0) {
      rawHitPulse *= Math.exp(-dt * 4.4)
      if (rawHitPulse < 0.003) rawHitPulse = 0
    }
    if (rawSuppression > 0) {
      rawSuppression *= Math.exp(-dt * 1.65)
      if (rawSuppression < 0.003) rawSuppression = 0
    }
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
      const targetBokeh = adsBokehOverride ?? 0
      adsBokehBlend = reduce ? targetBokeh : adsBokehBlend + (targetBokeh - adsBokehBlend) * (1 - Math.exp(-dt / 0.05))
      if (Math.abs(adsBokehBlend - targetBokeh) < 0.005) adsBokehBlend = targetBokeh
      const targetFactor = 1
      let zoomBlend = getShooterZoomBlend()
      zoomBlend = reduce ? targetFactor : zoomBlend + (targetFactor - zoomBlend) * (1 - Math.exp(-dt / 0.04))
      if (Math.abs(zoomBlend - 1) < 1e-3) zoomBlend = 1
      setShooterZoomBlend(zoomBlend)
      recoilKickRad[0] = 0
      recoilKickRad[1] = 0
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
    if (reduce) {
      recoilKickRad[0] = 0
      recoilKickRad[1] = 0
    } else {
      const targetP = (targetPitchDeg * Math.PI) / 180
      const targetY = (targetYawDeg * Math.PI) / 180
      const attackP = Math.abs(targetP) > Math.abs(recoilKickRad[0]) ? 0.022 : 0.065
      const attackY = Math.abs(targetY) > Math.abs(recoilKickRad[1]) ? 0.022 : 0.065
      recoilKickRad[0] += (targetP - recoilKickRad[0]) * (1 - Math.exp(-dt / attackP))
      recoilKickRad[1] += (targetY - recoilKickRad[1]) * (1 - Math.exp(-dt / attackY))
      if (Math.abs(recoilKickRad[0]) < 1e-5 && targetP === 0) recoilKickRad[0] = 0
      if (Math.abs(recoilKickRad[1]) < 1e-5 && targetY === 0) recoilKickRad[1] = 0
    }

    const hasScope = ext?.hasScope ?? weaponHasScope(ext?.weaponId ?? toolName)
    const zoomStage = ext?.zoomStage ?? 0
    const zoomFactor = hasScope ? scopeZoomFactor(zoomStage) : (combat?.shoulderZoom ?? 1)
    const ads = zoomFactor > 1
    const targetBokeh = adsBokehOverride !== null ? adsBokehOverride : (ads && !me.scoped ? 0.82 : 0)
    adsBokehBlend = reduce ? targetBokeh : adsBokehBlend + (targetBokeh - adsBokehBlend) * (1 - Math.exp(-dt / 0.05))
    if (Math.abs(adsBokehBlend - targetBokeh) < 0.005) adsBokehBlend = targetBokeh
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
    if (limp.size) {
      const simStep = dt * simClock.unpausedRate
      const eye = view().eye
      for (const [seed, entry] of limp) {
        if (simStep > 0) entry.age += simStep
        if (ragdolls.isKnockedOut(seed)) entry.ko = true
        const poseNow = ragdolls.poseFor(seed)
        if (poseNow) { entry.at[0] = poseNow.pelvisPos[0]; entry.at[1] = poseNow.pelvisPos[1]; entry.at[2] = poseNow.pelvisPos[2] }
        if (entry.age <= LIMP_LONGEST) continue
        if (entry.ko && Math.hypot(entry.at[0] - eye[0], entry.at[2] - eye[2]) <= KO_RETIRE_DIST) continue
        limp.delete(seed)
        ragdolls.forget(seed)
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

  /**
   * Builds the zero-allocation `CombatOpticsInput` for `glow.ts` (#1566), or returns `null` when idle
   * so inactive frames pay strictly 0 Render Graph passes and 0 ms GPU overhead.
   */
  const combatOptics = (to: Offscreen, v: View, t: number, night: number): CombatOpticsInput | null => {
    if (off.has('combatOptics') || getPodiumActive()) return null
    const reduce = isReducedFlash()
    const shooterOn = lastShooterTelemetry.active
    const aimForward = baseAimForward()
    const feed = combat && (shooterOn || thermalMode !== 'off') ? combat.opticsFeed(v.eye, aimForward) : null

    // 1. Collect active bullet heat wakes + sustained-fire barrel shimmer plume (0 when idle or reducedFlash).
    let wakeCount = 0
    if (feed && !reduce) {
      const lim = Math.min(feed.wakes.length, MAX_HEAT_WAKES - 1)
      for (let i = 0; i < lim; i++) {
        const w = feed.wakes[i]
        const dst = wakeScratch[wakeCount++]
        dst.ax = w.a[0]; dst.ay = w.a[1]; dst.az = w.a[2]
        dst.bx = w.b[0]; dst.by = w.b[1]; dst.bz = w.b[2]
        dst.radius = w.radius; dst.heat = w.strength
      }
      if (feed.barrelHeat > 0.22 && feed.barrelPos && feed.barrelDir && wakeCount < MAX_HEAT_WAKES) {
        const dst = wakeScratch[wakeCount++]
        const b = feed.barrelPos
        const d = feed.barrelDir
        dst.ax = b[0] + d[0] * 1.4; dst.ay = b[1] + d[1] * 1.4 + 0.4; dst.az = b[2] + d[2] * 1.4
        dst.bx = dst.ax + d[0] * 2.2; dst.by = dst.ay + 3.4; dst.bz = dst.az + d[2] * 2.2
        dst.radius = 2.1 + feed.barrelHeat * 1.4
        dst.heat = Math.min(1, (feed.barrelHeat - 0.22) * 1.35)
      }
    }

    // 2. Projected world-surface-conforming laser/reticle when aiming/raised in shooter mode.
    let reticle: CombatProjectedReticle | null = null
    if (projectedReticleOn && shooterOn && (lastShooterTelemetry.ads || lastShooterTelemetry.raised) && feed?.reticle) {
      const rt = feed.reticle
      reticlePosScratch[0] = rt.pos[0]; reticlePosScratch[1] = rt.pos[1]; reticlePosScratch[2] = rt.pos[2]
      reticleNormScratch[0] = rt.normal[0]; reticleNormScratch[1] = rt.normal[1]; reticleNormScratch[2] = rt.normal[2]
      reticleDirScratch[0] = aimForward[0]; reticleDirScratch[1] = aimForward[1]; reticleDirScratch[2] = aimForward[2]
      reticleColorScratch[0] = thermalMode !== 'off' ? 0.25 : 0.20
      reticleColorScratch[1] = thermalMode !== 'off' ? 1.15 : 1.05
      reticleColorScratch[2] = thermalMode !== 'off' ? 1.05 : 0.65
      // Scale reticle radius smoothly with target distance (10 cm cells) so it stays crisp at 5 m..80 m.
      const rScale = Math.max(0.85, Math.min(4.8, 0.75 + rt.dist * 0.0085))
      ;(reticleScratch as { radius: number }).radius = rScale
      reticle = reticleScratch
    }

    // 3. Directional hit / suppression pulse (already WCAG trigger-gated in triggerHitPulse; zero per-frame spikes or allocs).
    const hitPulseNow = rawHitPulse
    const suppNow = rawSuppression

    // 4. Half-res ADS bokeh strength (0 when not ADS and no override).
    const effBokeh = adsBokehOverride !== null ? Math.max(0, Math.min(1, adsBokehOverride)) : (shooterOn ? adsBokehBlend : 0)

    // 5. Ambient character rim light (active during shooter combat in dark alleys, 0 when roaming idle).
    const wantRim = shooterOn && night > 0.22 && ambientRimStrength > 0.01 ? ambientRimStrength : 0
    const wantThermal = thermalMode !== 'off'

    // Fast exit BEFORE scanning entities if nothing is active: strict 0 CPU + 0 GPU + 0 alloc idle cost!
    if (!wantThermal && effBokeh <= 0.01 && !reticle && hitPulseNow <= 0.004 && suppNow <= 0.004 && wakeCount === 0 && wantRim <= 0.01) {
      return null
    }

    // 6. Populate 3D thermal/character emitter capsules (characters, HeroHeat grids, warm engines, glowing brakes, fires).
    let emitCount = 0
    if (wantThermal || wantRim > 0.01) {
      const ex = v.eye[0], ey = v.eye[1], ez = v.eye[2]
      const nowSec = performance.now() * 0.001
      // 6a. Nearby characters (`folkSeen` pedestrians + NPCs).
      const charRange2 = wantThermal ? 1100 * 1100 : 520 * 520
      for (const p of folkSeen.values()) {
        if (emitCount >= MAX_THERMAL_EMITTERS) break
        if (p.inCar) continue
        const dx = p.at[0] - ex, dy = p.at[1] - ey, dz = p.at[2] - ez
        if (dx * dx + dy * dy + dz * dz > charRange2) continue
        emitCount = pushEmitter(
          emitCount,
          p.at[0], p.at[1] + 2.5, p.at[2],
          p.at[0], p.at[1] + 15.8, p.at[2],
          4.1, 0.84, THERMAL_KIND_CHARACTER,
        )
      }
      if (wantThermal) {
        // 6b. Hero vehicle `HeroHeat` 3D `heatGrid` hotspots + warm engines + glowing brake rotors (zero-alloc O(1) lookup).
        vehicleMapBuiltThisFrame = false
        refreshVehicleMap()
        tmEx = ex; tmEy = ey; tmEz = ez; tmNowSec = nowSec; tmEmitCount = emitCount
        tmCarWheels = deps.getCarWheels?.() ?? null
        moving.forEach(visitMovingThermal)
        emitCount = tmEmitCount
        // 6c. Nearby ambient street traffic cars (warm engines + exhausts).
        const streetCars = getStreetLife()?.snapshot(ex, ez, 850) ?? null
        if (streetCars) {
          for (let i = 0; i < streetCars.length && emitCount < MAX_THERMAL_EMITTERS; i++) {
            const c = streetCars[i]
            const hx = Math.sin(c.heading), hz = Math.cos(c.heading)
            const engX = c.x + hx * 13.5
            const engY = c.y + 5.0
            const engZ = c.z + hz * 13.5
            emitCount = pushEmitter(
              emitCount,
              engX - hx * 4.0, engY, engZ - hz * 4.0,
              engX + hx * 4.0, engY + 1.2, engZ + hz * 4.0,
              7.2, 0.78, THERMAL_KIND_ENGINE,
            )
          }
        }
        // 6d. Hot firearm barrel signature when sustained firing in thermal mode.
        if (feed && feed.barrelHeat > 0.18 && feed.barrelPos && feed.barrelDir && emitCount < MAX_THERMAL_EMITTERS) {
          const b = feed.barrelPos
          const d = feed.barrelDir
          emitCount = pushEmitter(
            emitCount,
            b[0], b[1], b[2],
            b[0] + d[0] * 3.0, b[1] + d[1] * 3.0, b[2] + d[2] * 3.0,
            2.6, Math.min(1.25, 0.55 + feed.barrelHeat * 0.75), THERMAL_KIND_FIRE,
          )
        }
      }
    }

    opticsOutScratch.view = v
    opticsOutScratch.time = t
    opticsOutScratch.depth = to.depth
    opticsOutScratch.depthSize[0] = to.size[0]
    opticsOutScratch.depthSize[1] = to.size[1]
    opticsOutScratch.night = night
    opticsOutScratch.adsBokeh = effBokeh
    // Lock ADS focus plane to projected reticle's forward view depth when locked onto a target (else 0 = auto-focus).
    opticsOutScratch.adsFocusDepth = reticle
      ? Math.max(4, (reticle.pos[0] - v.eye[0]) * v.forward[0] + (reticle.pos[1] - v.eye[1]) * v.forward[1] + (reticle.pos[2] - v.eye[2]) * v.forward[2])
      : 0
    opticsOutScratch.thermalMode = thermalMode
    opticsOutScratch.reticle = reticle
    opticsOutScratch.ambientRim = wantRim
    opticsOutScratch.hitPulse = hitPulseNow
    opticsOutScratch.hitAngleRad = hitPulseAngle
    opticsOutScratch.suppression = suppNow
    opticsOutScratch.reducedFlash = reduce
    opticsOutScratch.wakeCount = wakeCount
    opticsOutScratch.emitterCount = emitCount
    return isCombatOpticsActive(opticsOutScratch) ? opticsOutScratch : null
  }

  /** Converts a world-space damage origin into a screen-space directional hit pulse, or radial suppression for self-origin collisions (#1566). */
  const onPlayerDamage = (from: { readonly x: number; readonly z: number }, strength = 0.75) => {
    const v = view()
    const ridePos = alive.riding ? moving.get(alive.riding.id)?.pos : null
    const selfX = ridePos ? ridePos[0] : (me.feet ? me.feet.at[0] : v.eye[0])
    const selfZ = ridePos ? ridePos[2] : (me.feet ? me.feet.at[2] : v.eye[2])
    const dx = from.x - selfX, dz = from.z - selfZ
    if (dx * dx + dz * dz < 2.25) {
      // Self-origin damage (e.g. vehicle collision passing player position) has no external bearing:
      // emit a non-directional radial impact jolt instead of a misleading top-of-screen directional arrow.
      shooterApi.setSuppression(Math.min(1, (Number(strength) || 0.5) * 0.55))
      return
    }
    const rightDot = dx * v.right[0] + dz * v.right[2]
    const fwdDot = dx * v.forward[0] + dz * v.forward[2]
    // Screen-space angle matching combat-optics.ts `atan2(-ndc.y, ndc.x)`: 0 = right, -pi/2 = ahead/top, pi/2 = behind/bottom, pi = left.
    const angle = Math.atan2(-fwdDot, rightDot)
    shooterApi.triggerHitPulse(angle, strength)
  }

  // Small Magic (#226) and the live tools (#166), for the checks and the Studio: each null until it is made.
  const shooterApi: ShooterApi = {
    get active() { return lastShooterTelemetry.active },
    get hudMode() {
      return activeHudMode({
        interior: !!getInteriorSys()?.active,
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
    get thermalMode() { return thermalMode },
    setThermalMode(mode: CombatThermalMode) {
      thermalMode = mode === 'thermal' || mode === 'breach' ? mode : 'off'
    },
    cycleThermalMode() {
      thermalMode = thermalMode === 'off' ? 'thermal' : thermalMode === 'thermal' ? 'breach' : 'off'
      over.notice(
        thermalMode === 'thermal' ? 'Thermal optic' : thermalMode === 'breach' ? 'Breach scanner' : 'Optic off',
        1800,
      )
      return thermalMode
    },
    get reducedFlash() { return isReducedFlash() },
    setReducedFlash(on: boolean | null) {
      reducedFlashOverride = on === null ? null : Boolean(on)
      combat?.setReducedFlash(isReducedFlash())
    },
    get projectedReticle() { return projectedReticleOn },
    setProjectedReticle(on: boolean) { projectedReticleOn = Boolean(on) },
    get adsBokeh() { return adsBokehOverride },
    setAdsBokeh(strength: number | null) {
      adsBokehOverride = strength === null ? null : Math.max(0, Math.min(1, Number(strength) || 0))
    },
    get ambientRim() { return ambientRimStrength },
    setAmbientRim(strength: number) {
      ambientRimStrength = Math.max(0, Math.min(1, Number(strength) || 0))
    },
    triggerHitPulse(angleRad: number, strength = 0.75) {
      hitPulseAngle = Number.isFinite(angleRad) ? angleRad : 0
      const nowSec = performance.now() * 0.001
      const gated = gateHitPulseTrigger(Number(strength) || 0, rawSuppression, isReducedFlash(), nowSec, lastHitFlashAt)
      lastHitFlashAt = gated.nextLastFlashAt
      rawHitPulse = Math.max(rawHitPulse, gated.hitPulse)
    },
    setSuppression(strength: number) {
      const gated = gateHitPulseTrigger(0, Number(strength) || 0, isReducedFlash(), 0, lastHitFlashAt)
      rawSuppression = Math.max(rawSuppression, gated.suppression)
    },
  }

  return {
    limp,
    ragdollMade,
    cleftWaiters,
    localRagdolls,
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
    bootPillars,
    emitGunshotShock,
    shoot,
    knockByVehicle,
    knock,
    shootFolk,
    blasted,
    cleft,
    cut,
    groundSample,
    syncWeapon,
    stepShooter,
    stepSpells,
    stepFight,
    drawSpells,
    combatOptics,
    onPlayerDamage,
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
