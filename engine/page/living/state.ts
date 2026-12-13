// Shared state & internal types for the living vehicles controller.
import type { PanelCrumbHeat } from "../crumbs.ts"
import type { Footprint } from "../hud-enter.ts"
import type { CoarseOccupancyGrid, VehicleHero, HeroOwnership, HeroSubMeshDescriptor, WornHero } from "../hero-vehicle.ts"
import type { cockpit } from "../cockpit.ts"
import type { VehicleDamageSnapshot } from "../vehicle-damage.ts"
import type { HeroPlane, HeroRenderer, HeroSkin } from "../hero-mesh.ts"
import type { CrashWheel, DeformState, VehicleDeformation } from "../crash-field.ts"
import type { DriveCamMode, createDriveCam } from "../drive-cam.ts"
import type { DriveTouch } from "../drive-touch.ts"
import type { Hud } from "../hud.ts"
import type { Input } from "../input.ts"
import type { Ask } from "../mover.ts"
import type { Piece } from "../pieces.ts"
import type { Born, Placed, SkinClip, Struck } from "../told.ts"
import type { Link } from "../link.ts"
import type { Things } from "../things.ts"
import type { WheelProfile } from "../wheel-carve.ts"
import type { GlassPanes, VehicleFront, WindowZone } from "../skin-clip.ts"
import type { LookKit } from "../look-kit.ts"
import type { standsBy } from "../eye.ts"
import type {
  DriveTune, Fine, FineKept, Living, Making, Motor, Powertrain, Scheme, Thing,
  createPoliceHornSirenState,
} from "./types.ts"
import type { Air } from "./cabin.ts"
import type { driveReadout } from "./readout.ts"

export interface LivingOptions {
  /** Optional ambient vehicle cap override (defaults to `BUDGET.maxLiving`, #255). */
  maxAmbient?: number
  heroRenderer?: () => Promise<HeroRenderer>
  send(ask: Ask): void
  /** Says that something is to move, so that the solver is asked for steps again. */
  wake(): void
  piece(id: number): Piece | undefined
  /** The page's keys and pointer (input.ts): riding is a mode of its own there. */
  input: Input
  /** What is shown over the picture (hud.ts): the cue beside a thing, the card while riding. */
  hud: Hud
  /** The eye: metres, and which way it looks; `tilt` turns its whole frame (main.ts `view`), as it does in the seat. */
  pose: { x: number; y: number; z: number; yaw: number; pitch: number; tilt?: [number, number, number, number] }
  /** Draws a block of finer cells as a piece (pieces.ts), for a thing's fine look: placed each frame where the body is. */
  look?: (kinds: Uint16Array, size: [number, number, number], opts?: { smooth?: boolean; fallback?: Uint16Array; surface?: Uint32Array; meshOnly?: boolean }) => Piece
  /** Updates an existing fine-look Piece in place after local skin destruction or repair (#584). */
  refitLook?: (piece: Piece, kinds: Uint16Array, size: [number, number, number], surface?: Uint32Array) => void
  /** How high the ground is at a place (metres). */
  ground(x: number, z: number): number
  /** Where the person's own body is when they are on foot (cells, at the height of their chest), or null: what is near is near that. */
  body?: () => [number, number, number] | null
  /** Whether a solver body id belongs to a person's figure on foot (never dents cars or throws metal crash sparks). */
  person?: (id: number) => boolean
  /** Optional physical car-entry hook (#1279): returns true when an animated entry sequence owns mounting `thing`. */
  onEnter?: (thing: Thing) => boolean
  /** A voluntary exit only. Wrecks and scripted dismounts must still release immediately. */
  onExit?: (thing: Thing) => boolean
  /** Suppresses the enter-vehicle prompt while an entry sequence is already underway (#1279). */
  suppressEnter?: () => boolean
  /** What a cell of the world is made of (0: nothing), as this page has it: for keeping the eye that rides out of what stands. */
  kind?: (x: number, y: number, z: number) => number
  /** Single-call Wasm camera clearance ray (`core.world_clear_way`), returning `< 0` when unavailable to fall back to `kind`. */
  clearWay?: (hx: number, hy: number, hz: number, ox: number, oy: number, oz: number) => number
  /** In a shared world: the page's line to it, and the made things it knows. The world's own process moves every living thing; this page only says what a rider asks. */
  world?: Link | null
  /** The page's person gets on a thing (true) or is set down off it (false): a body on foot is taken up and put down. */
  ridden?: (on: boolean) => void
  made?: () => Things
  /** A body taken out of the solver with nothing told of it (`vanish`): whoever keeps its piece lets it go. */
  dropped?: (id: number) => void
  /**
   * Whether the eye may be put in the seat at all (Experimental Settings toggle or `?seat=1`). Off by default: from
   * the seat the car's own flat gauge hood filled the lower picture, its A-pillar drew as loose cubes (its inside
   * lies against the glass, and a face is made only onto air) and its side mirror floated; the view is kept as an
   * opt-in experimental toggle for its work to go on.
   */
  seat?: boolean
  /** Dynamic camera lens effects while driving: extra FOV (degrees), roll (radians), speed-energy (0..1), and signed lateral drift blur (-1..1). */
  lens?: (fovAdd: number, rollAdd: number, energy: number, driftBlur?: number) => void
  /** Current world time scale (default 1); tyre smoke and boost exhaust spawn on it, so slow motion and a frozen world do not emit at wall-clock speed (#414). Engine smoke is put on world time by puffs.ts. */
  rate?: () => number
  /** Driving visual FX: tire smoke, exhaust pops, persistent skidmarks, sparks, and weather/surface reads. */
  fx?: {
    smoke(at: readonly [number, number, number], vel: readonly [number, number, number], intensity: number, colour?: readonly [number, number, number]): void
    exhaust(at: readonly [number, number, number], dir: readonly [number, number, number], pop?: boolean, boost?: boolean): void
    /** Velocity-scaled rain tire rooster-tail spray off a grounded tire on wet asphalt (#1567). */
    roosterTail?(at: readonly [number, number, number], carVel: readonly [number, number, number], rightAxis: readonly [number, number, number], speedKmh: number, rainWet: number): void
    /** Volumetric 3D froxel drift-smoke wake lit from inside by red taillights & streetlamps (#1567). */
    driftWake?(at: readonly [number, number, number], vel: readonly [number, number, number], intensity: number): void
    track(wheel: number, at: readonly [number, number, number], strength: number, colour?: readonly [number, number, number]): void
    lift(wheel?: number): void
    /** Rubber that lasts lap after lap (decals.ts `tireSkid`), laid by a wheel sliding sideways past `RUBBER_SLIP` on a paved road; `slip` is its lateral slip 0..1. */
    rubber?(wheel: number, at: readonly [number, number, number], slip: number): void
    /** The wheel's rubber stops (it gripped again or left the ground): the next mark starts afresh. */
    rubberLift?(wheel: number): void
    sparks(at: readonly [number, number, number], strength: number): void
    /** A hard crash (#37): dust, chips of the paint it was struck on (`kind`), and shards of glass if a window cracked. */
    crash?(at: readonly [number, number, number], strength: number, kind: number, glass: boolean, panel?: PanelCrumbHeat): void
    /** Reflective window glass shatter shards triggered at real glass cluster centroids (#584). */
    shatterGlass?(at: readonly [number, number, number], strength: number): void
    /** A damaged engine under the bonnet (#37, #584), for one frame of `dt` seconds: steam, then dark smoke, then flames as `level` goes from 0.25 to 1. */
    engine?(at: readonly [number, number, number], level: number, dt: number, source?: Piece): void
    rain(): number
    day(): number
    surface(x: number, z: number): number
  }
  /** Driving audio hooks: continuous engine/motor/tire/road beds, powertrain-aware one-shot events, horn/bell, and car radio. */
  audio?: {
    drive(v: { rpm: number; load: number; tone: number; slip: number; roll: number; rough: number; boost?: number; kind?: Powertrain; car?: string } | null): void
    event(kind: 'door' | 'start' | 'shift' | 'pop' | 'thump' | 'exit' | 'handbrake' | 'stop' | 'window' | 'seatbelt' | 'trunk' | 'wiper', force?: number, powertrain?: Powertrain): void
    horn(on: boolean, powertrain?: Powertrain): void
    siren?(info: { at: readonly [number, number, number]; intensity: number; yelp: boolean } | null): void
    radio?(action: 'cycle' | 'next' | 'prev' | 'open' | 'enter' | 'exit', car?: { carId?: number; ambient?: boolean }): void
    radioKey?(code: string, e?: KeyboardEvent): boolean
    bindRadioButton?(el: HTMLElement): () => void
  }
}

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
  cam: ReturnType<typeof createDriveCam>
  prevAt: [number, number, number] | null
  velSm: [number, number, number]
  prevFwd: number
  prevAtScratch: [number, number, number]
  AXES_3: readonly ["go", "turn", "rise"]
  GEAR_RATIOS: readonly number[]
  brokeSetScratch: Set<number>
  selfSkinClipsScratch: Map<number, SkinClip>
  preTickSkinsScratch: Map<number, { kinds: Uint16Array; surface?: Uint32Array }>
  air: Air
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
  reached: Thing | null
  leave: (() => void) | null
  outline: Footprint
  coarse: MediaQueryList
  held: { rise: number; horn: boolean }
  touch: DriveTouch
  buttons: HTMLElement
  cabin: ReturnType<typeof cockpit>
  drivePanel: HTMLElement
  dhCam: ReturnType<typeof driveReadout>["cam"]
  dhNote: ReturnType<typeof driveReadout>["note"]
  updateDriveHud: ReturnType<typeof driveReadout>["update"]
  lastNote: string
  camToastTimer: ReturnType<typeof setTimeout> | undefined
  clearEntryNotice: ReturnType<Hud["notice"]>
  swallowClickUntil: number
  seat: HTMLButtonElement | null
  repairBtn: HTMLButtonElement | null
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
  heroRenderer: HeroRenderer | undefined
  heroStatus: WeakMap<Thing, { status: "loading" | "ready" | "failed"; error?: string }>
  chunkSkins: Map<number, ChunkSkin>
  smolderingWrecks: Map<number, { age: number; maxAge: number; hoodFromCom: [number, number, number] }>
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
  reach: (thing: Thing | null) => void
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
  tellWrecked: (thing: Thing) => void
  rows: (m: Making) => number[]
  offAt: (thing: Thing, at: { at: readonly number[]; front: readonly number[] }) => [number, number, number]
  mount: (thing: Thing | null, opts?: { instant?: boolean; byPlayer?: boolean }) => void
  setSeat: (enabled: boolean) => void
  huskCars: Living["huskCars"]
  forget: Living["forget"]
  heard: Living["heard"]
  hit: Living["hit"]
  lights: Living["lights"]
  frame: Living["frame"]
}
