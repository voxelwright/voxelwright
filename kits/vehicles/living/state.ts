// Shared state & internal types for the living vehicles controller.
import type { PanelCrumbHeat } from "../../../engine/page/crumbs.ts"
import type { EnterStand, Footprint } from "../../../engine/page/hud-enter.ts"
import type { CoarseOccupancyGrid, VehicleHero, HeroOwnership, HeroSubMeshDescriptor, WornHero } from "../../../engine/page/hero-vehicle.ts"
import type { cockpit } from "../../../engine/page/cockpit.ts"
import type { BulletGlassEvent, VehicleDamageSnapshot } from "../../../engine/page/vehicle-damage.ts"
import type { HeroPlane, HeroSkin } from "../../../engine/page/hero-vehicle.ts"
import type { CrashWheel, DeformState, VehicleDeformation } from "../../../engine/page/crash-field.ts"
import type { DriveCamMode, createDriveCam } from "../drive-cam.ts"
import type { DriveTouch } from "../../../engine/page/drive-touch.ts"
import type { Hud } from "../../../engine/page/hud.ts"
import type { Piece } from "../../../engine/page/pieces.ts"
import type { Born, Placed, SkinClip, Struck } from "../../../engine/page/told.ts"
import type { WheelProfile } from "../../../engine/page/wheel-carve.ts"
import type { GlassPanes, VehicleFront, WindowZone } from "../../../engine/page/skin-clip.ts"
import type { LookKit } from "../../../engine/page/look-kit.ts"
import type { standsBy } from "../../../engine/page/eye.ts"
import type { Tyres } from "../../../engine/page/living/tyres.ts"
import type { Scrape } from "../../../engine/page/living/scrape.ts"
import type { Answered } from "../../../engine/page/living/blows.ts"
import { HERO_ALL_PARTS } from "../../../engine/page/hero-limits.ts"
import { huskStreet } from "../../../engine/page/husk-car.ts"
import {
  computeSculptedHiddenMask,
  detachedWheelCornersFromFeet,
  isSculptedCarId,
  sculptedCrashRestBox,
} from "../../../engine/page/vehicle-damage-map.ts"
import { getSculptedCarManifest } from "../../../engine/page/sculpted-car-manifest.ts"
import { applyShreddedTiresToPartMask, tireCornerIndex, tireFootMaskToCornerMask } from "../../../engine/page/vehicle-damage-tires.ts"
import { computeOccupantSurvivalEnvelope } from "../../../engine/page/vehicle-damage-understructure.ts"
import { wheelHealthByCornerFromFeet } from "../../../engine/page/vehicle-damage-wheels.ts"
import { HEAD_ROOM, SITTING_EYE, turned, type DriveTune, type Fine, type FineKept, type Living, type Making, type Motor, type Scheme, type Thing, type createPoliceHornSirenState } from "../../../engine/page/living/types.ts"
import type { Air } from "../../../engine/page/living/cabin.ts"
import type { driveReadout } from "../../../engine/page/living/readout.ts"

import type { LivingOptions } from "../../../engine/page/living/options.ts"
import type { Seat } from "../../../engine/page/link.ts"
import type { createLivingSeats } from "./seats.ts"
import type { SculptedWrecks } from "./sculpted-wreck.ts"
export type { LivingOptions }

export interface Worn {
  piece: Piece
  kinds: Uint16Array
  size: [number, number, number]
  low: [number, number, number]
  per: number
  glass: Int16Array
  surface?: Uint32Array
  heroPlanes?: HeroPlane[]
  heroPartMask?: number
  /** Bitmask of breakaway panels (0..5) already stripped from `kinds`. */
  strippedPanels?: number
  /** Signatures of durable geometric cuts (cutKind 1/2/3) already clipped onto `kinds`. */
  appliedCutKeys?: Set<string>
  shatteredGlass: number
  detail?: number
  /** True when this worn look is a coarse-only mesh car (zero 2.5 cm fine voxel skin, #1141). */
  coarseHero?: boolean
  /** True when this coarse-only mesh car is drawn by `husk-street.ts` (HSK1) rather than `hero-mesh.ts` (HMS1). */
  coarseHusk?: boolean
  /** Persisted carved/window-shattered coarse 10 cm grid for coarse mesh cars (survives late `loadHero` & chained carves). */
  coarseLive?: { kinds: Uint16Array; size: [number, number, number]; origin: [number, number, number] }
  /** Monotonic revision counter bumped whenever `coarseLive` changes (used by `husk-street.ts` 3D occupancy cache). */
  coarseLiveRev?: number
  /** Its kinds and glass as it was worn, which cars of one model share: what its panes are found from (#958). */
  pristine: { readonly kinds: Uint16Array; readonly size: readonly [number, number, number]; readonly glass: Int16Array }
}
export interface OrigSkin {
  hero?: { root: HeroSkin; subs: { sub: HeroSubMeshDescriptor; root: HeroSkin }[]; lod1?: HeroSkin; original: HeroOwnership; paint: Pick<VehicleHero, 'tint' | 'paintMaterialId' | 'livery' | 'liveryOn' | 'lamps'> }
  heroGeneration?: number
  /** Renderer ids of the sub-mesh roots loading or loaded under `heroGeneration`, so a release cancels them too. */
  heroSubIds?: string[]
  /** True when this hero vehicle uses only its 10 cm coarse core (no 2.5 cm fine voxel array, #1141). */
  coarseHero?: boolean
  exteriorAir?: Uint8Array
  kinds: Uint16Array
  size: [number, number, number]
  low: [number, number, number]
  per: number
  detail?: number
  surfaceB64?: string
  surfaceRef?: Uint32Array
  carveWheels: boolean
  motor: Motor
  wheelProfile?: WheelProfile
  thingLow: [number, number, number]
  coarseSize: [number, number, number]
  front: VehicleFront
  inside?: {
    kinds: Uint16Array
    size: [number, number, number]
    low: [number, number, number]
    per: number
    surfaceB64?: string
    surfaceRef?: Uint32Array
  }
}
export interface ChunkSkin {
  parentId: number
  cutKind: number
  coarseHero?: boolean
  coarseCarved?: boolean
  heroPlanes?: HeroPlane[]
  heroPartMask?: number
  charred: number
  piece: Piece
  cabinPiece?: Piece
  cabinPer?: number
  cabinOriginInOrig?: [number, number, number]
  kinds: Uint16Array
  size: [number, number, number]
  surface?: Uint32Array
  per: number
  off: [number, number, number]
  texOffset: [number, number, number]
  fineOriginInOrig: [number, number, number]
  seenOnce: boolean
  waitTicks: number
}

export type WearPart = {
  kinds: Uint16Array
  size: [number, number, number]
  per: number
  low: [number, number, number]
  detail?: number
  surface?: string | Uint32Array
  wheelProfile?: WheelProfile
  carvedFallback?: Uint16Array
  kit?: LookKit
}

export type Broke = {
  w: Worn
  z: WindowZone
  at: [number, number, number]
  rot: [number, number, number, number]
  speed: number
}

export interface LivingShared {
  o: LivingOptions
  M: number
  things: Thing[]
  waiting: { making: Making; done: (thing: Thing) => void }[]
  struck: Struck[]
  riding: Thing | null
  /** Which seat of it this page's person is in (#2447); the scheme of what they ride; and seats.ts, which asks for one. */
  seatName: Seat
  schemeNow: Scheme | null
  company: ReturnType<typeof createLivingSeats>
  moveOver(seat: Seat): void
  /** The car the player got out of as it went, and how long it has stood still since (the solver's seconds). */
  left: Thing | null
  leftStill: number
  leftBrakeIn: number
  /** Answers of the solver that moved time (`Thing.toldAt`). */
  advanced: number
  near: Thing | null
  room: number
  was: number[] | null
  stands: ReturnType<typeof standsBy>
  reducedMotion: MediaQueryList
  roadPulse: number
  seatRoll: number
  boostFovPunch: number
  boostEnergyPunch: number
  tune: DriveTune
  race: { hold: boolean; boost: boolean | null; keep: boolean }
  keptId: number
  gripTold: Thing | null
  gripToldK: number
  /** The car last told to slide as before (the tuner's `slideHold` at 0), if any. */
  slidesOld: Thing | null
  /** The car last told to stop at a fence as before (the tuner's `breakThrough` at 0), if any. */
  breaksOld: Thing | null
  /** The car last told to carry its weight as before (the tuner's `weightBalance` at 0), if any. */
  balanceOld: Thing | null
  cam: ReturnType<typeof createDriveCam>
  prevAt: [number, number, number] | null
  velSm: [number, number, number]
  prevFwd: number
  awaitingDrivePose: boolean
  prevAtScratch: [number, number, number]
  AXES_3: readonly ["go", "turn", "rise"]
  GEAR_RATIOS: readonly number[]
  brokeSetScratch: Set<number>
  selfSkinClipsScratch: Map<number, SkinClip>
  preTickSkinsScratch: Map<number, { kinds: Uint16Array; surface?: Uint32Array }>
  air: Air
  /** What the tyres of the ridden car do, as the core tells it (#2017). */
  tyres: Tyres
  /** The crashes answered in the last few frames (#2017). */
  crashes: Answered[]
  /** What the eye outside is still to be thrown by of a change of speed `up` (cells a second): the wheels tell a landing and the hull tells it again, and it is one. */
  raised(up: number): number
  /** Its body rubbing along something (#2017). */
  scrape: Scrape
  /** How long the core has said nothing of the driven car's wheels (the world's seconds). While it sleeps there is nothing to say, and it is -Infinity. */
  unheard: number
  gear: number
  rpm: number
  shiftCool: number
  shiftCut: number
  loadSmooth: number
  popCool: number
  handbrakeCool: number
  wasThrottle: number
  wasDrifting: boolean
  wasHandbraking: boolean
  hornOn: boolean
  sirenAudioOn: boolean
  smokeAcc: number
  wasBoosting: boolean
  wasLaunching: boolean
  policeHornSiren: ReturnType<typeof createPoliceHornSirenState>
  lightMode: "auto" | "low" | "high" | "off"
  lampState: [number, number, number, number]
  telemetryNow: Living["telemetry"]
  wheelDriveNow: Living["wheelDrive"]
  drivingVisualsNow: Living["drivingVisuals"]
  dvCenter: [number, number, number]
  dvRight: [number, number, number]
  dvUp: [number, number, number]
  dvFwd: [number, number, number]
  dvHalf: [number, number, number]
  dvWheels: [number, number, number, number][]
  dvAero: [number, number, number][]
  dvExhaustTips: [number, number, number][]
  dvExhaustDir: [number, number, number]
  dvScratch: {
    center: [number, number, number]
    right: [number, number, number]
    up: [number, number, number]
    forward: [number, number, number]
    halfExtents: [number, number, number]
    wheels: [number, number, number, number][]
    aeroAnchors: [number, number, number][]
    exhaustTips: [number, number, number][]
    exhaustDir: [number, number, number]
    kmh: number
    slip: number
    drifting: boolean
    boosting: boolean
    boostEnergy: number
    rainWet: number
  }
  saidGo: number
  saidTurn: number
  saidRise: number
  saidBoost: number
  since: number
  facing: number
  once: "roll" | "jump" | "leave" | undefined
  /** How long the driver has been stopping the car to get out of it (seconds), or null. */
  leaving: number | null
  /** How long of that every wheel has been off the ground, without a break (seconds). */
  leavingAir: number
  /** The seat's keys go to the body on foot as they are held. */
  keepHeld: boolean
  reached: Thing | null
  leave: (() => void) | null
  outline: Footprint
  coarse: MediaQueryList
  held: { rise: number; horn: boolean; flip: boolean }
  touch: DriveTouch
  buttons: HTMLElement
  cabin: ReturnType<typeof cockpit>
  drivePanel: HTMLElement
  dhCam: ReturnType<typeof driveReadout>["cam"]
  dhNote: ReturnType<typeof driveReadout>["note"]
  updateDriveHud: ReturnType<typeof driveReadout>["update"]
  lastNote: string
  camToastTimer: ReturnType<typeof setTimeout> | undefined
  clearEntryNotice: (() => void) | void
  swallowClickUntil: number
  seat: HTMLButtonElement | null
  repairBtn: HTMLButtonElement | null
  /** The touch button that flips a car lying over back onto its wheels (#1738, flip.ts); hidden until offered. */
  flipBtn: HTMLButtonElement | null
  disposeRadioBtn: (() => void) | null
  beside: (() => void) | null
  where: Living["where"]
  EMPTY_GLASS: Int16Array
  EMPTY_FINE_CELLS: Uint16Array
  glassCache: WeakMap<Uint16Array, Int16Array>
  filledCache: WeakMap<Uint16Array, number>
  facesCache: WeakMap<Uint16Array, number>
  stripped: WeakMap<Uint16Array, Uint16Array>
  carvedSurfaces: WeakMap<Uint16Array, Map<string | Uint32Array, Uint32Array<ArrayBuffer> | null>>
  dents: VehicleDeformation
  looks: Map<Thing, Worn[]>
  origBorns: Map<number, [number, number, number]>
  origSkins: Map<number, OrigSkin>
  heroGeneration: number
  heroStatus: WeakMap<Thing, { status: "loading" | "ready" | "failed"; error?: string }>
  chunkSkins: Map<number, ChunkSkin>
  smolderingWrecks: Map<number, { age: number; maxAge: number; hoodFromCom: [number, number, number] }>
  /** What is left of sculpted cars a blast broke (#2590). */
  wrecks: SculptedWrecks
  lampClock: number
  rimSparkAcc: number
  carvedBodies: Map<number, Born["low"]>
  lampsOf: WeakMap<Thing, [number, number, number, number] | undefined>
  pendingSelfClips: Map<number, SkinClip[]>
  PENDING_IMPACTS: number
  pendingDents: Map<Thing, { at: readonly [number, number, number]; normal?: readonly [number, number, number]; speed: number; push: number; pose?: Placed }[]>
  arrivalsWorn: { kit: boolean; late: boolean; ms: number; at: number; scans: number; cells: number; faces: number; glass: number; dents: number; windows: number }[]
  panes: WeakMap<Int16Array, { steps: Generator<void, GlassPanes | null, void> | null; found: GlassPanes | null }>
  windowsOwed: (Broke & { thing: Thing })[]
  frameCount: number
  windowBrokeAt: number
  fetched: Map<string, Promise<Uint16Array | null>>
  seatEnabled: boolean
  inside: boolean
  upright: MediaQueryList
  head: number[]
  outside: DriveCamMode
  refreshCard: (() => void) | null
  lastWindowAt: number
  hoped: Map<string, (thing: Thing) => void>
  dismountSuppressed: boolean
  /** What is left of the last drive's speed zoom (degrees), eased out on foot. */
  fovLeft: number

  // Cross-module functions
  syncKeep: () => void
  tellGrip: (thing: Thing, k: number) => void
  syncGrip: () => void
  confirmEntry: (thing: Thing, changed: boolean) => void
  showCamToast: () => void
  resetDriveState: () => void
  isDamaged: (thing: Thing | null) => boolean
  syncRepairBtn: () => void
  showButtons: (scheme: Scheme | null) => void
  enterThing: (thing: Thing) => void
  reach: (thing: Thing | null, stand?: EnterStand) => void
  rotVecQuat: (q: readonly number[], vx: number, vy: number, vz: number, out: [number, number, number]) => void
  placeOfInto: (thing: Thing, px: number, py: number, pz: number, out: [number, number, number] | [number, number, number, number]) => boolean
  placeOf: (thing: Thing, p: readonly number[]) => [number, number, number] | null
  strippedTyres: (kinds: Uint16Array, size: [number, number, number], per: number, low: [number, number, number], motor: Motor, profile: WheelProfile) => Uint16Array
  filledOf: (kinds: Uint16Array) => number
  facesOf: (kinds: Uint16Array, size: readonly number[]) => number
  glassOf: (kinds: Uint16Array, size: readonly number[]) => Int16Array
  dentId: (thing: Thing, part: number) => number
  rootId: (id: number) => string
  subRootId: (id: number, index: number) => string
  subPieceId: (id: number, index: number) => string
  lod1RootId: (id: number) => string
  lod1PieceId: (id: number) => string
  isCarved: (thing: Thing) => boolean
  fineShiftOf: (orig: OrigSkin, parentId: number) => [number, number, number]
  pruneEmptySurfaceCorners: (surface: Uint32Array, size: readonly number[], kinds: Uint16Array) => Uint32Array
  decodeOrigSurface: (orig: { kinds: Uint16Array; size: readonly number[]; carveWheels?: boolean; surfaceB64?: string; surfaceRef?: Uint32Array }) => Uint32Array | undefined
  ensureWornSurface: (thingId: number, w: Worn) => Uint32Array | undefined
  releaseHero: (id: number, orig: OrigSkin | undefined) => void
  attachHero: (
    piece: Piece,
    orig: OrigSkin,
    id: number,
    preserveExterior: boolean,
    planes?: HeroPlane[],
    parent?: WornHero,
    partMask?: number,
    isHulk?: boolean,
    coarseLive?: CoarseOccupancyGrid,
  ) => void
  loadHero: (thing: Thing, orig: OrigSkin) => void
  maybePruneOrigSkin: (parentId: number) => void
  remeshPiece: (
    piece: Piece,
    newKinds: Uint16Array,
    newSize: [number, number, number],
    newSurface: Uint32Array | undefined,
    assign: (p: Piece) => void,
    preserve?: {
      texOffset?: [number, number, number]
      detailSpan?: [number, number, number]
      croppedDetail?: boolean
      charred?: number
      lampMask?: readonly [number, number, number, number]
    },
  ) => void
  remeshWorn: (w: Worn, newKinds: Uint16Array, newSize: readonly number[], newSurface: Uint32Array | undefined, preserveHero?: boolean) => void
  computeLampMask: (deform: DeformState | undefined, nowSec: number, idSeed: number) => [number, number, number, number]
  shiftCutParams: (cutKind: number, params: readonly number[], shift: readonly number[]) => number[]
  cloneDeform: (src: DeformState | undefined, texOffset: readonly [number, number, number]) => DeformState | undefined
  makeHulkDeform: (
    src: DeformState | undefined,
    texOffset: readonly [number, number, number],
    chunkSize: readonly [number, number, number],
    per: number,
    front: VehicleFront,
  ) => DeformState
  repairLook: (thing: Thing) => boolean
  repairByHand: () => void
  chassisOf: (thing: Thing) => Thing["state"] | undefined
  repairCar: (thing: Thing, wear?: number) => boolean
  wearHero: (thing: Thing) => void
  cutSignature: (kind: number, params: readonly number[]) => string
  applySelfSkinClip: (thing: Thing, orig: OrigSkin, w: Worn, clip: SkinClip) => boolean
  applyLocalImpact: (thing: Thing, localHit: readonly [number, number, number], localNormal: readonly [number, number, number], speed: number, push: number, partMask: number) => void
  reconcileDamage: (thing: Thing, snap: VehicleDamageSnapshot) => void
  popcount8: (b: number) => number
  canClipCarved: (thing: Thing) => boolean
  wear: (thing: Thing, parts: WearPart[], late?: boolean) => void
  unwear: (thing: Thing, keepPrimaryDent?: boolean) => void
  cut: (thing: Thing) => void
  partAt: (thing: Thing, body: Piece, w: Worn, pos: readonly number[], rot: readonly number[]) => [number, number, number]
  crashWheels: (thing: Thing, low: readonly number[], per: number) => CrashWheel[]
  paneJob: (thing: Thing, w: Worn) => { steps: Generator<void, GlassPanes | null, void> | null; found: GlassPanes | null }
  panesNow: (thing: Thing, w: Worn) => GlassPanes | null
  tendPanes: () => void
  replayDents: (thing: Thing, queued: readonly { at: readonly [number, number, number]; normal?: readonly [number, number, number]; speed: number; push: number; pose?: Placed }[]) => number
  breakWindow: (thing: Thing, broke: Broke) => void
  breakOwedWindow: () => void
  applyDent: (thing: Thing, hitAt: readonly [number, number, number], worldNormal: readonly [number, number, number] | undefined, speed: number, push: number, pose: Placed | undefined, broke?: Broke[]) => void
  sendBulletGlass: (thing: Thing, event: BulletGlassEvent) => void
  applyBulletGlass: (
    thing: Thing,
    hitAt: readonly [number, number, number],
    worldNormal?: readonly [number, number, number],
    rayOrigin?: readonly [number, number, number],
    rayDir?: readonly [number, number, number],
  ) => {
    readonly paneId: number
    readonly glassType: 'laminated' | 'tempered'
    readonly shattered: boolean
    readonly crackWebCount: number
    readonly hitWorld: readonly [number, number, number]
    readonly normalWorld: readonly [number, number, number]
  } | null
  dent: (thing: Thing, s: Struck, pose: Placed | undefined) => void
  panelHeatAt: (thing: Thing, at: readonly [number, number, number]) => PanelCrumbHeat | undefined
  setLamps: (thing: Thing | null, lamps?: [number, number, number, number]) => void
  headlightLevel: (dark: number) => number
  cycleLights: () => void
  follow: () => void
  fetchKinds: (f: FineKept) => Promise<Uint16Array | null>
  keep: (f: Fine) => Promise<FineKept | null>
  offered: () => boolean
  eyeOf: (thing: Thing) => [number, number, number]
  view: (on: boolean, next?: DriveCamMode, silent?: boolean) => void
  nextView: () => void
  tell: (thing: Thing, go: number, turn: number, rise: number, once?: "roll" | "jump", boost?: boolean, wetness?: number, handbrake?: boolean, surface?: number) => void
  /** What the driver asks this frame of a car in a world on a server: told when its pace says so (drive-pace.ts). */
  tellPaced: (thing: Thing, go: number, turn: number, rise: number, once?: "roll" | "jump", boost?: boolean) => void
  tellWrecked: (thing: Thing) => void
  rows: (m: Making) => number[]
  offAt: (thing: Thing, at: { at: readonly number[]; front: readonly number[] }) => [number, number, number]
  mount: Living['mount']
  setSeat: (enabled: boolean) => void
  huskCars: Living["huskCars"]
  huskNeeds: Living["huskNeeds"]
  forget: Living["forget"]
  heard: Living["heard"]
  hit: Living["hit"]
  lights: Living["lights"]
  frame: Living["frame"]
}

/** Single-owner check: true ONLY when `thing` matches an actively opted-in sculpted-car model (`huskStreet()?.sculptedModels`). */
export function isSculptedThing(thing: Pick<Thing, 'husk' | 'modelId'>): boolean {
  const active = huskStreet()?.sculptedModels
  return isSculptedCarId(thing.husk?.id, active) || isSculptedCarId(thing.modelId, active)
}

/** Single-owner damage mask resolution for an active sculpted vehicle (`huskCars` & `pieces`). */
export function sculptedPoseMasks(
  thing: Thing,
  w0: Worn | undefined,
  deform: DeformState | undefined,
  bodyDeform: DeformState | undefined,
): { partMask: number | undefined; shatteredGlass: number } {
  const dmg = thing.durableDamage
  const basePartMask = ((thing.partMask ?? HERO_ALL_PARTS) & (w0?.heroPartMask ?? HERO_ALL_PARTS) & (dmg?.partMask ?? HERO_ALL_PARTS)) >>> 0
  const footBits = (thing.state?.detachedWheels ?? 0) | (dmg?.detached_wheels ?? 0)
  const detachedWheelCorners = detachedWheelCornersFromFeet(footBits, thing.motor.feet, thing.motor.front)
  const rawShredded = (thing.tireState?.shredded ?? dmg?.tire_shredded ?? 0) & 0x0f
  const shreddedCorners = rawShredded !== 0 ? tireFootMaskToCornerMask(rawShredded, thing.motor.feet, thing.motor.front) : 0
  const hidden = computeSculptedHiddenMask({
    partMask: basePartMask,
    detachedPanels: (thing.detachedPanels ?? 0) | (w0?.strippedPanels ?? 0) | (dmg?.detached_panels ?? 0),
    detachedWheels: detachedWheelCorners,
    shatteredGlass: (thing.shatteredGlass ?? 0) | (w0?.shatteredGlass ?? 0),
    glassCrack: deform?.glassCrack ?? bodyDeform?.glassCrack ?? dmg?.glassCrack,
    wrecked: Boolean(thing.state?.wrecked || dmg?.wrecked),
  })
  const finalPartMask = shreddedCorners !== 0 ? applyShreddedTiresToPartMask(hidden.partMask, shreddedCorners) : hidden.partMask
  const partMask = finalPartMask !== (HERO_ALL_PARTS >>> 0) || thing.partMask !== undefined || w0?.heroPartMask !== undefined
    ? finalPartMask
    : undefined
  return { partMask, shatteredGlass: hidden.shatteredGlass }
}

/** Single-owner canonical sculpted damage telemetry forwarded onto `HuskCarPose` (`heard.ts` & `models-render.ts`). */
export function sculptedPoseDamageFields(thing: Thing, w0?: Worn): {
  panelHealth?: readonly number[]
  detachedPanels?: number
  wheelHealth?: readonly number[]
  detachedWheels?: number
  tirePressure?: readonly number[]
  tireShredded?: number
  hullCrush?: readonly number[]
  front?: 0 | 1 | 2 | 3
  wrecked?: boolean
  speedMps?: number
  grounded?: boolean
} {
  const dmg = thing.durableDamage, hurt = dmg ?? thing.coreHurt
  const front = (thing.motor.front & 3) as 0 | 1 | 2 | 3
  const feet = thing.motor.feet
  const detachedPanels = ((thing.detachedPanels ?? 0) | (w0?.strippedPanels ?? 0) | (dmg?.detached_panels ?? 0)) & 0x3f
  const rawDetachedWheels = ((thing.state?.detachedWheels ?? 0) | (dmg?.detached_wheels ?? 0)) & 0x0f
  const detachedWheels = rawDetachedWheels !== 0 ? detachedWheelCornersFromFeet(rawDetachedWheels, feet, front) : 0
  let wheelHealth: [number, number, number, number] | undefined
  if (hurt?.wheel_health && hurt.wheel_health.some((h) => h < 0.999)) {
    wheelHealth = wheelHealthByCornerFromFeet([1, 1, 1, 1], hurt.wheel_health, feet, front)
  }
  const rawTirePressure = thing.tireState?.pressure ?? dmg?.tire_pressure
  const rawTireShredded = (thing.tireState?.shredded ?? dmg?.tire_shredded ?? 0) & 0x0f
  const tireShredded = rawTireShredded !== 0 ? tireFootMaskToCornerMask(rawTireShredded, feet, front) : 0
  let tirePressure: [number, number, number, number] | undefined
  if (rawTirePressure && (tireShredded !== 0 || rawTirePressure.some((p) => p < 0.999))) {
    tirePressure = [1, 1, 1, 1]
    for (let i = 0; i < 4; i++) {
      const c = feet && feet.length >= 4 ? tireCornerIndex(i, feet, front) : i
      tirePressure[c] = rawTirePressure[i] ?? 1
    }
  }
  const panelHealth = hurt?.panel_health && hurt.panel_health.some((h) => h < 0.999) ? hurt.panel_health : undefined
  const hullCrush = hurt?.hull_crush && hurt.hull_crush.some((c) => c > 0) ? hurt.hull_crush : undefined
  const wrecked = Boolean(thing.state?.wrecked || dmg?.wrecked)
  const speedMps = thing.state ? Math.abs(thing.state.horizontalSpeed ?? thing.state.speed) * 0.1 : undefined
  const grounded = thing.state ? !thing.state.aloft : undefined
  return {
    ...(panelHealth ? { panelHealth } : {}),
    ...(detachedPanels ? { detachedPanels } : {}),
    ...(wheelHealth ? { wheelHealth } : {}),
    ...(detachedWheels ? { detachedWheels } : {}),
    ...(tirePressure ? { tirePressure } : {}),
    ...(tireShredded ? { tireShredded } : {}),
    ...(hullCrush ? { hullCrush } : {}),
    ...(front !== 0 ? { front } : {}),
    ...(wrecked ? { wrecked: true } : {}),
    ...(speedMps !== undefined ? { speedMps } : {}),
    ...(grounded !== undefined ? { grounded } : {}),
  }
}

/**
 * Single-owner `looks: []` sculpted impact recorder shared by live `applyDent` (world-space) and durable
 * `applyLocalImpact` (local-box-space). Uses `sculptedCrashRestBox` at `per = FINE_LOOK_PER` (or `coarseMesh`).
 */
export function recordSculptedNoLooksImpact(
  ls: LivingShared,
  thing: Thing,
  body: Piece | undefined,
  opts: {
    readonly localBox?: readonly [number, number, number]
    readonly worldHit?: readonly [number, number, number]
    readonly normal?: readonly [number, number, number]
    readonly pose?: Placed
    readonly speed: number
    readonly push: number
  },
): { readonly state: DeformState; readonly localInBox: [number, number, number] } | null {
  const rest = sculptedCrashRestBox(thing.size, thing.coarseMesh, thing.husk?.id ?? thing.modelId)
  const cell = 1 / rest.per
  let bodyPos: [number, number, number]
  let bodyRot: [number, number, number, number]
  let hitPoint: readonly [number, number, number]
  let local: [number, number, number]
  let hitNormal: [number, number, number]
  if (opts.localBox) {
    bodyPos = [0, 0, 0]
    bodyRot = [0, 0, 0, 1]
    local = [opts.localBox[0] - rest.low[0], opts.localBox[1] - rest.low[1], opts.localBox[2] - rest.low[2]]
    hitPoint = local
    if (opts.normal && Math.hypot(opts.normal[0], opts.normal[1], opts.normal[2]) > 1e-6) {
      hitNormal = [opts.normal[0], opts.normal[1], opts.normal[2]]
    } else {
      const out = local.map((v, a) => { const d = Math.max(-1, Math.min(1, (v / cell - rest.size[a] / 2) / (rest.size[a] / 2))); return d * d * d * (a === 1 ? 0.5 : 1) })
      if (Math.hypot(out[0], out[1], out[2]) < 1e-6) out[0] = 1
      hitNormal = [out[0], out[1], out[2]]
    }
  } else {
    if (!body || !opts.worldHit) return null
    const pos = opts.pose?.pos ?? body.pos
    const rot = opts.pose?.rot ?? body.rot
    const b = body.born
    const offV = turned(rot, [
      rest.low[0] - (b.low[0] - thing.low[0]) - b.com[0],
      rest.low[1] - (b.low[1] - thing.low[1]) - b.com[1],
      rest.low[2] - (b.low[2] - thing.low[2]) - b.com[2],
    ])
    bodyPos = [pos[0] + offV[0], pos[1] + offV[1], pos[2] + offV[2]]
    bodyRot = [rot[0], rot[1], rot[2], rot[3]]
    hitPoint = opts.worldHit
    local = turned([-rot[0], -rot[1], -rot[2], rot[3]], [hitPoint[0] - bodyPos[0], hitPoint[1] - bodyPos[1], hitPoint[2] - bodyPos[2]])
    if (opts.normal && Math.hypot(opts.normal[0], opts.normal[1], opts.normal[2]) > 1e-6) {
      hitNormal = [opts.normal[0], opts.normal[1], opts.normal[2]]
    } else {
      const out = local.map((v, a) => { const d = Math.max(-1, Math.min(1, (v / cell - rest.size[a] / 2) / (rest.size[a] / 2))); return d * d * d * (a === 1 ? 0.5 : 1) })
      if (Math.hypot(out[0], out[1], out[2]) < 1e-6) out[0] = 1
      hitNormal = turned(rot, out)
    }
  }
  const sculptedId = thing.husk?.id ?? thing.modelId
  const manifest = sculptedId ? getSculptedCarManifest(sculptedId) : null
  let cabin: { min: [number, number, number]; max: [number, number, number] }
  if (manifest) {
    const env = computeOccupantSurvivalEnvelope({
      manifest,
      coarseSize: thing.size,
      per: rest.per,
      low: rest.low,
      fineSize: rest.size,
    })
    cabin = {
      min: [env.cabinBox.min[0], env.cabinBox.min[1], env.cabinBox.min[2]],
      max: [env.cabinBox.max[0], env.cabinBox.max[1], env.cabinBox.max[2]],
    }
  } else {
    const eye = ls.eyeOf(thing)
    const lo = [eye[0] - HEAD_ROOM, eye[1] - SITTING_EYE / 2, eye[2] - HEAD_ROOM]
    const hi = [eye[0] + HEAD_ROOM, eye[1] + HEAD_ROOM, eye[2] + HEAD_ROOM]
    for (const seat of thing.seats ?? []) for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a], seat[a] - (a === 1 ? 0 : HEAD_ROOM))
      hi[a] = Math.max(hi[a], seat[a] + (a === 1 ? SITTING_EYE + HEAD_ROOM : HEAD_ROOM))
    }
    cabin = {
      min: lo.map((v, a) => (v - rest.low[a]) * rest.per) as [number, number, number],
      max: hi.map((v, a) => (v - rest.low[a]) * rest.per) as [number, number, number],
    }
  }
  const state = ls.dents.recordImpact(
    ls.dentId(thing, 0),
    { pos: bodyPos, rot: bodyRot, cell, born: { com: [0, 0, 0], size: rest.size }, front: thing.motor.front as 0 | 1 | 2 | 3 },
    hitPoint,
    hitNormal,
    opts.speed,
    opts.push,
    cabin,
    ls.crashWheels(thing, rest.low, rest.per),
  )
  if (!state) return null
  if (body) body.deform = state
  return { state, localInBox: [local[0] + rest.low[0], local[1] + rest.low[1], local[2] + rest.low[2]] }
}
