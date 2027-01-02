import { fleetCarLoader } from './fleet-car.ts'
import { waitForHuskModelReady } from './tier2-husk-residency.ts'
// World reset & mover-loss recovery (`reset`, `askReset`, `moverLost`), local realm UI/HUD/entry/eggs
// (`if (LOCAL)`), `globalThis.engine` gameplay/world properties, `carSummon` / `summonCarNow`,
// saved-place memory & `arriveHome`, and mobile summon / radio triggers extracted from `engine/page/main.ts`
// (#255, #385, #450, #524, #526, #709, #711, #715).
import { names as streets } from '../bay.ts'
import { behind, behindNames, behindSettled, headway } from './behind-loader.ts'
import type { PlaceManifest, WeatherAdapter } from '../../../../../engine/runtime/place-manifest.ts'
import type { CompatHarness } from './compat-global.ts'
import type { EggsServiceHandle } from './services.ts'
import type { Emote } from '../../../../../engine/page/emotes.ts'
import { actions } from '../../../../../engine/page/actions.ts'
import {
  CATENARY_WIRES_ON,
  DEVICE,
  HOLD,
  ON as BAY_ON,
  STREAM,
  end,
  lists,
  memory,
  offlineTier,
  releasePointer,
  tally,
  underfoot,
  warm,
  water as seaAsked,
  where,
} from '../../../../../engine/page/bay.ts'
import { DROP_SOUND, homecoming, startAsked } from '../../../../../engine/page/homecoming.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { LOCAL, MASTER, RULES } from '../../../../../engine/page/local.ts'
import { OfflinePlace, trickle } from '../../../../../engine/page/offline.ts'
import { save, type CarKind } from '../../../../../engine/page/save.ts'
import { SIDE, type World } from '../../../../../engine/page/world.ts'
import { clockHour } from '../../../../../engine/page/weather.ts'
import type { Heavens, Almanac } from '../../../../../engine/page/sky-api.ts'
import type { footing as footingFn } from '../../../../../engine/page/arrival.ts'
import type { AvbdRubble } from '../../../../../engine/page/avbd-rubble.ts'
import { fallenTrees } from '../../../../../engine/page/fallen-trees.ts'
import { furniture, furnitureView, sparksView, type Fallen, type Furniture, type Thing as StreetThing } from '../../../../../engine/page/street-furniture.ts'
import type { CatenaryWires } from '../../../../../engine/page/catenary-wires.ts'
import type { Cleave } from '../../../../../engine/page/cleave.ts'
import type { CombatTools } from '../../../../../engine/page/combat-api.ts'
import type { Connect } from '../../../../../engine/page/connect.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import { replayEdits, type Edit } from '../../../../../engine/page/edits.ts'
import type { WindowEffect } from '../../../../../engine/page/eggs-pictures.ts'
import type { EntryController } from '../../../../../engine/page/entry.ts'
import type { Explore } from '../../../../../engine/page/explore.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import type { CarPlayFeature } from '../../../../../engine/page/features/carplay.ts'
import type { PacingFeature } from '../../../../../engine/page/features/pacing.ts'
import type { FeedbackUi } from '../../../../../engine/page/feedback.ts'
import type { First } from '../../../../../engine/page/first.ts'
import type { Grass } from '../../../../../engine/page/grass.ts'
import type { GroundTrails } from '../../../../../engine/page/ground-trails.ts'
import type { BrickSurfacePass } from '../../../../../engine/page/brick-surface.ts'
import type { WindFieldPass } from '../../../../../engine/page/wind-field.ts'
import type { ClothBanners } from '../../../../../engine/page/cloth-banners.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import { highwayTest } from '../intro/opening.ts'
import { isStarter, starterCar, STARTERS } from '../../../../../engine/page/driver.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Making, Thing } from '../../../../../engine/page/living.ts'
import type { LookThemeId } from '../../../../../engine/page/looks.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import type { MapSystem } from '../../../../../engine/page/minimap.ts'
import type { Answer, Ask } from '../../../../../engine/page/mover.ts'
import type { Neighborhood } from '../../../src/neighborhood.ts'
import type { Respray, coatOf as coatOfFn, paintName as paintNameFn } from '../../../../../engine/page/paint.ts'
import type { Person } from '../../../../../engine/page/people.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { PlayHud } from '../../../../../engine/page/play-hud.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { initPwa } from '../../../../../engine/page/pwa.ts'
import { createRadioWaveMarkup, syncRadioOctagonState, type QuickRadioTuner } from '../../../../../engine/page/radio-tuner.ts'
import type { RagdollLiveController } from '../../../../../engine/page/ragdoll-live.ts'
import type { realmControls as realmControlsFn } from '../../../../../engine/page/realm-ui.ts'
import type { Pose, Realms } from '../../../../../engine/page/realms.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type {
  Remember,
  forgetPlace as forgetPlaceFn,
  introAddress as introAddressFn,
  remember as rememberFn,
  replayIntro as replayIntroFn,
} from '../../../../../engine/page/remember.ts'
import type { Shock } from '../../../../../engine/page/residents.ts'
import type { Rewind } from '../../../../../engine/page/rewind.ts'
import type { ShaderProbeBreakdown } from '../../../../../engine/page/shader-probe.ts'
import type { Signs } from '../../../../../engine/page/signs.ts'
import type { ProviderId, RadioState } from '../../../../../engine/page/sound/radio.ts'
import type { Sound } from '../../../../../engine/page/sound/sound.ts'
import type { AudioPrefs, AudioPrefsPatch } from '../../../../../engine/page/sound/audio-prefs.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { Stunts } from '../../../../../engine/page/stunts.ts'
import type {
  CarChoice,
  CarSummon,
  Remade,
  carColors as carColorsVal,
  carModels as carModelsVal,
  createCarSummon as createCarSummonFn,
  summonKey as summonKeyFn,
  defaultCar as defaultCarVal,
} from '../../../../../engine/page/summon.ts'
import type { Born } from '../../../../../engine/page/told.ts'
import type { Tracks } from '../../../../../engine/page/tracks.ts'
import type { fleetModels as fleetModelsVal, meshFleet as meshFleetVal } from '../../../../../engine/page/valet-models.ts'
import type { Wand } from '../../../../../engine/page/wand.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import type { MoodInput, RealmLook } from '../../../../../engine/page/main/atmosphere.ts'
import type { ShooterApi } from './shooter-api.ts'
import type { EngineGraphicsApi, GraphicsApi, WindowEffectSetting } from './graphics-settings.ts'
import type { FaceAnswer } from './smoother.ts'
import type { Kept } from './street-kept.ts'
import { FOV_MAX, FOV_MIN, loadSavedFov, saveFov } from '../../../../../engine/page/fov.ts'
import { M, type Core, type Signboards } from '../../../../../engine/page/main/types.ts'


export type PwaController = ReturnType<typeof initPwa>
export type RealmControls = ReturnType<typeof realmControlsFn>

/** `engine.mended`: what has been put right since the page began. */
export interface Mended { movers: number; makers: number; shadows: number; smoothers: number; staleAnswers: number }

/** `engine.tiles`: the city tiles' counts, for checks. */
export interface TilesSurface { tally: typeof tally; memory: typeof memory; water: typeof seaAsked; where: typeof where; device: typeof DEVICE; hold: typeof HOLD }

type FurnitureStats<View extends () => { stats: object } | null> = NonNullable<ReturnType<View>>['stats'] | null

/** `engine.furniture`: the street's lamps, stop signs and poles (#1450). */
export interface FurnitureSurface {
  readonly known: number
  near: (x: number, z: number, within: number) => StreetThing[]
  readonly fallen: { id: Fallen['id']; what: StreetThing['what']; how: Fallen['how']; unlit: boolean; at: number[]; lies: number[]; rot: number[]; foot: ReturnType<Furniture['foot']>; under: number; within: number }[]
  inCar: Furniture['inCar']
  lit: (x: number, z: number, within: number) => number
  lines: (at: readonly number[], within: number) => number[][]
  readonly hung: Furniture['hung']
  readonly arcing: Furniture['arcing']
  readonly glow: Furniture['glow']
  readonly clock: Furniture['clock']
  readonly drawn: FurnitureStats<typeof furnitureView>
  readonly sparks: FurnitureStats<typeof sparksView>
}

export interface SunRoomStats {
  tileMs: number
  share: number
  owed: number
  most: number
  drew: number
  moving: boolean
  fixed: number | null
}

export interface SavedGameController {
  forget(): void
  playIntro(): void
}

export interface LocalRealmUiDeps {
  readonly almanac: Almanac
  readonly query: URLSearchParams
  readonly canvas: HTMLCanvasElement
  readonly laid: { readonly w: number; readonly h: number }
  readonly device: GPUDevice
  readonly core: Core
  readonly getInner: () => Core
  readonly world: World
  readonly march: Marcher
  readonly farModel: Far
  readonly far: Link | null
  readonly joined: unknown
  readonly over: Hud
  readonly controls: Input
  readonly own: { readonly keys: Map<string, (e?: KeyboardEvent) => void> }
  readonly pwa: PwaController
  readonly pacing: PacingFeature
  readonly graphics: GraphicsApi
  readonly engineGraphics: EngineGraphicsApi
  readonly windowEffectSetting: WindowEffectSetting
  readonly getWindowEffect: () => WindowEffect
  readonly setWindowEffect: (mode: WindowEffect, keep?: boolean) => void
  readonly onSettingsOpenChanged: (open: boolean) => void
  readonly recovery?: { available(): boolean; unstuck(): boolean }
  readonly shooterApi: ShooterApi
  readonly audio: {
    get(): AudioPrefs
    set(patch: AudioPrefsPatch): AudioPrefs
    subscribe(fn: (prefs: AudioPrefs) => void): () => void
  }
  readonly soundEnabled: boolean
  readonly getSoundVoice: () => Sound | null
  readonly getEars: () => ReturnType<typeof rawHearingFn> | null
  readonly openRadioPicker: (tab?: ProviderId) => void
  readonly quickTuner?: QuickRadioTuner | null
  readonly podiumHost: boolean
  readonly agreed: (what: 'join' | 'list') => boolean
  readonly grid: readonly [number, number, number]
  readonly nearMain: (core: object, x: number, z: number, velocity?: readonly [number, number]) => Promise<boolean>
  readonly first: First | null
  readonly firstEye: () => { at: readonly number[]; yaw: number; pitch: number; fov: number }
  readonly firstStill: () => boolean
  readonly arrivalAsked: boolean
  readonly boardsWanted: boolean
  readonly boardsPromise: Promise<Signboards | null>
  readonly directLL: boolean
  readonly deliveryAsked: boolean
  readonly introAsked: boolean
  readonly scenarioAsked: string
  readonly marksAsked: boolean
  readonly markRoads: (tries: number) => void
  readonly afterNearPaint: Promise<void>
  readonly neighborhoodReady: Promise<void>
  readonly finishLoading: () => void
  readonly unveil: (() => void) | null
  readonly noWayIn: () => void
  readonly setDeaf: (deaf: boolean) => void
  readonly pose: Pose
  readonly began: Pose
  readonly view: () => View
  readonly jumpEye: (to: Partial<Pose>) => void
  readonly jumped: () => void
  readonly project: (at: readonly [number, number, number]) => [number, number] | null
  readonly getFov: () => number
  readonly setFov: (v: number) => void
  readonly getScale: () => number
  readonly setScale: (v: number) => void
  readonly getRests: () => boolean
  readonly setRests: (on: boolean) => void
  readonly getResting: () => boolean
  readonly getAhead: () => readonly [number, number, number] | null
  readonly setAhead: (at: readonly [number, number, number] | null) => void
  readonly getAheadOn: () => boolean
  readonly setAheadOn: (on: boolean) => void
  readonly setShot: (by: { before?(): void; after(dt: number): void } | null) => void
  readonly getWay: () => Explore | null
  readonly setWay: (way: Explore | null) => void
  readonly getMeant: () => boolean
  readonly getAskedAct: () => boolean
  readonly setAskedAct: (v: boolean) => void
  readonly watchers: Set<(gap: number) => void>
  readonly isLost: () => boolean
  readonly seen: { first: number; near: number; whole: number }
  readonly sunRoom: SunRoomStats
  readonly probePixels: (uvs: readonly (readonly [number, number])[]) => Promise<ShaderProbeBreakdown[]>
  readonly resetTaa: () => void
  readonly getHour: () => number | null
  readonly setHour: (h: number | null) => void
  readonly setSky: (h: number, sky: Heavens, ease?: number) => boolean
  readonly ownLight: () => void
  readonly setMood: (m: MoodInput | null) => void
  readonly realmLook: RealmLook
  readonly realm: Realms | null
  readonly signs: Signs
  readonly getSignboards: () => Signboards | null
  readonly setPortal: (on: boolean) => void
  readonly getMapSys: () => MapSystem | null
  readonly ensureMapSystem: () => Promise<MapSystem | null>
  readonly ensureMap: () => Promise<boolean>
  readonly carplay: Pick<CarPlayFeature, 'unit'>
  readonly ensureCarplay: () => void
  readonly getPillars: () => PillarsLoop | null
  readonly startPillars: () => Promise<PillarsLoop | null>
  readonly makesHere: boolean
  readonly connecting: () => Promise<Connect>
  readonly ensureTelemetry: () => Promise<void>
  readonly getTelemetry: () => Recorder | null
  readonly getFeedback: () => FeedbackUi | null
  readonly released: { readonly release?: string | null } | null
  readonly me: Me
  readonly alive: Living
  readonly stuntHud: Stunts
  readonly staff: Wand
  readonly falling: Pieces
  readonly smoke: Puffs
  readonly debris: Crumbs
  readonly roadTracks: Tracks
  readonly carWheels: Wheels
  readonly ragdolls: RagdollLiveController
  readonly limp: Map<number, unknown>
  readonly folkSeen: Map<number, Person>
  readonly wheelsOff: Map<number, number>
  readonly ragdollMade: ((id: number) => void)[]
  readonly cleftWaiters: (() => void)[]
  readonly moving: Map<number, Piece>
  readonly getLying: () => readonly { piece: Piece; shown: number }[]
  readonly clearLying: () => void
  readonly clearPutting: () => void
  readonly asked: boolean[]
  readonly shocks: Shock[]
  readonly cuts: unknown[]
  readonly placedLamps: unknown[]
  readonly shotFolkSeeds: Set<number>
  readonly spoiled: Pick<Edit, 'box'>[]
  readonly getCleave: () => Cleave | null
  readonly getRewind: () => Rewind | null
  readonly getRubble: () => AvbdRubble | null
  readonly getCombat: () => CombatTools | null
  readonly getMagic: () => { clear(): void } | null
  readonly getGrass: () => Grass | null
  readonly getGroundTrails?: () => GroundTrails | null
  readonly getBrickSurface?: () => BrickSurfacePass | null
  readonly getWindField?: () => WindFieldPass | null
  readonly getClothBanners?: () => ClothBanners | null
  readonly getUpperWindows?: () => { readonly enabled: boolean; readonly materializedCount: number; hasMaterialized(key: string): boolean; breachAt(wx: number, wy: number, wz: number, radius?: number): boolean | Promise<boolean>; reset(): void } | null
  readonly setGrassNeedsRefresh: (v: boolean) => void
  readonly setLastBlast: (v: null) => void
  readonly setHangOwed: (v: number) => void
  readonly setMoverHanging: (v: number) => void
  readonly setAsleepUnsupported: (v: null) => void
  readonly setHeard: (v: number) => void
  readonly setWaiting: (v: number) => void
  readonly setBodies: (v: number) => void
  readonly setBurning: (v: number) => void
  readonly setRunning: (v: boolean) => void
  readonly setTicking: (v: boolean) => void
  readonly setTickSentAt: (v: number) => void
  readonly setOwed: (v: number) => void
  readonly setFlames: (v: Float32Array<ArrayBuffer>) => void
  readonly spellsReady: Promise<unknown>
  readonly getSpellRate: () => number
  readonly getCatenaryWires: () => CatenaryWires | null
  readonly ensureCatenaryWires: () => void
  readonly getCatenaryEnabled: () => boolean
  readonly setCatenaryEnabled: (v: boolean) => void
  readonly getCatenaryShadowsEnabled: () => boolean
  readonly setCatenaryShadowsEnabled: (v: boolean) => void
  readonly getLastCatenaryActive: () => boolean
  readonly getLastCatenaryShadowActive: () => boolean
  readonly getTools: () => readonly { readonly name: string }[]
  readonly getTool: () => number
  readonly pickTool: (i: number) => void
  readonly getExperimentalTools: () => boolean
  readonly setExperimentalTools: (v: boolean) => void
  readonly experimentalNames: ReadonlySet<string>
  readonly getCombatHitmarkers: () => boolean
  readonly setCombatHitmarkers: (v: boolean) => void
  readonly mover: { postMessage(ask: Ask): void; rise?: () => void }
  readonly getMoverWorker: () => Worker | null
  readonly bumpMoverAge: () => void
  readonly setMoverPatience: (ms: number) => void
  readonly getShadow: () => { postMessage(ask: unknown): void } | null
  readonly getShadowLossesTotal: () => number
  readonly getSmootherLosses: () => number
  readonly stale: { readonly answers: number }
  readonly getSetDownGen: () => number
  readonly nextSetDownGen: () => number
  readonly nextFrame: () => Promise<void>
  readonly setDown: (gen?: number) => Promise<unknown>
  readonly getStreetLife: () => Street | null
  readonly getNeighborhood: () => Neighborhood | null
  readonly decodeKept: (file: string, m: Kept, paint?: number, matte?: boolean, respray?: { hex?: string | null; finish?: number | null }) => Promise<Omit<Making, 'low'>>
  readonly askSmoother: (msg: Record<string, unknown>, timeoutMs?: number, transfer?: Transferable[]) => Promise<FaceAnswer>
  readonly prebakeLook: (kinds: Uint16Array, size: readonly [number, number, number], smooth: boolean, surface?: string) => Promise<Born>
  readonly lookFaces: WeakMap<Uint16Array, Map<string, Born>>
  readonly carKinds: WeakMap<Thing, CarKind>
  readonly onEntryCtrl?: (ctrl: EntryController) => void
  /** Given once in a page that came in without the first view: makes the controller for trips from the map, the first time one is asked for. */
  readonly onTrips?: (make: () => Promise<EntryController | null>) => void
  // Tier 2 runtime dependencies (injected from main.ts after Tier 2 loads).
  readonly createCarSummon: typeof createCarSummonFn
  readonly carEye: NonNullable<Parameters<typeof createCarSummonFn>[0]['eye']>
  readonly summonKey: typeof summonKeyFn
  readonly carModels: typeof carModelsVal
  readonly carColors: typeof carColorsVal
  readonly defaultCar: typeof defaultCarVal
  readonly fleetModels: typeof fleetModelsVal
  readonly meshFleet: readonly string[] & typeof meshFleetVal
  readonly remember: typeof rememberFn
  readonly forgetPlace: typeof forgetPlaceFn
  readonly introAddress: typeof introAddressFn
  readonly replayIntro: typeof replayIntroFn
  readonly coatOf: typeof coatOfFn
  readonly paintName: typeof paintNameFn
  readonly footing: typeof footingFn
  readonly place?: PlaceManifest | null
  readonly weatherAdapter?: WeatherAdapter | null
  readonly compat: CompatHarness
  readonly getEggs?: () => EggsServiceHandle | null
  readonly onEggsReady?: (eggs: EggsServiceHandle | null) => void
  readonly onRealmControlsReady?: (ui: RealmControls) => void
  readonly onPlayHudReady?: (hud: PlayHud) => void
  readonly onSyncRadioTriggersReady?: (fn: (st: RadioState) => void) => void
  readonly getPhone?: () => { toggle(): void; readonly open: boolean } | null
  /** The emotes the loaded donor pack holds (#1968). */
  readonly getEmotes?: () => readonly Emote[]
  readonly ensurePlayFeatures?: () => Promise<void>
  readonly isBootGateReady?: () => boolean
  readonly awaitBootGate?: () => Promise<void>
  readonly onArrivalGoal?: (atCells: readonly [number, number, number]) => void
}

export interface LocalRealmUiController {
  readonly resetting: Set<() => void>
  reset(): Promise<void>
  askReset(): Promise<void>
  moverLost(): void
  readonly moversLost: number
  readonly resetInProgress: boolean
  readonly resetGen: number
  readonly resettingNow: Promise<void> | null
  readonly resetTeardown: Promise<void> | null
  resetWarmFrames: number
  readonly entryCtrl: EntryController | null
  readonly realmUiRef: RealmControls | null
  readonly playedHud: PlayHud | null
  readonly uiReady: Promise<{ readonly realmUi: boolean; readonly playHud: boolean }>
  readonly carSummon: CarSummon
  readonly garageChoice: CarChoice
  summonCarNow(): Promise<Thing | null>
  carKindOf(r: Thing): CarKind
  /** Cars the player drives and the save never remembers (a mission's). */
  readonly onLoan: WeakSet<Thing>
  remadeOf(kind: CarKind, paint: Respray | null): Remade | null
  readonly remembering: Remember
  readonly savedGame: SavedGameController
  readonly syncRadioTriggers: ((st: RadioState) => void) | null
}

/**
 * Wires world reset, mover-loss recovery, local realm HUD/controls/entry/eggs,
 * `globalThis.engine` public properties, `carSummon`, `remember`, `arriveHome`,
 * and summon/radio HUD trigger buttons for `engine/page/main.ts`.
 */
export function createLocalRealmUi(deps: LocalRealmUiDeps): LocalRealmUiController {
  const {
    query, canvas, laid, device, core, getInner, world, march, farModel, far, joined,
    over, controls, own, pwa, pacing, graphics, engineGraphics,
    windowEffectSetting, getWindowEffect, setWindowEffect, onSettingsOpenChanged,
    shooterApi, soundEnabled,
    getSoundVoice, getEars, openRadioPicker, quickTuner,
    podiumHost, agreed, grid, nearMain, first, firstEye, firstStill,
    arrivalAsked, boardsWanted, boardsPromise, directLL, deliveryAsked,
    introAsked, scenarioAsked, marksAsked, markRoads,
    afterNearPaint, neighborhoodReady, finishLoading, unveil, noWayIn, setDeaf,
    pose, began, view, jumpEye, jumped, project, getFov, setFov, getScale, setScale,
    getRests, setRests, getResting, getAhead, setAhead, getAheadOn, setAheadOn, setShot,
    getWay, setWay, getMeant, getAskedAct, setAskedAct,
    watchers, isLost, seen, sunRoom, probePixels, resetTaa,
    getHour, setHour, setSky, ownLight, setMood, realmLook, realm, signs,
    getSignboards, setPortal, getMapSys, ensureMapSystem, ensureMap,
    carplay, ensureCarplay, getPillars, startPillars, makesHere, connecting,
    ensureTelemetry, getTelemetry, getFeedback, released,
    me, alive, stuntHud, staff, falling, smoke, debris, roadTracks, carWheels,
    ragdolls, limp, folkSeen, wheelsOff, ragdollMade, cleftWaiters, moving,
    getLying, clearLying, clearPutting, asked, shocks, cuts, placedLamps,
    shotFolkSeeds, spoiled, getCleave, getRewind, getRubble, getCombat, getMagic,
    getGrass, getGroundTrails, getBrickSurface, getWindField, getClothBanners, getUpperWindows, setGrassNeedsRefresh, setLastBlast, setHangOwed, setMoverHanging,
    setAsleepUnsupported, setHeard, setWaiting, setBodies, setBurning, setRunning,
    setTicking, setTickSentAt, setOwed, setFlames, spellsReady, getSpellRate,
    getCatenaryWires, ensureCatenaryWires, getCatenaryEnabled, setCatenaryEnabled,
    getCatenaryShadowsEnabled, setCatenaryShadowsEnabled,
    getLastCatenaryActive, getLastCatenaryShadowActive,
    getTools, getTool, pickTool, getExperimentalTools, setExperimentalTools,
    experimentalNames, getCombatHitmarkers, setCombatHitmarkers,
    mover, getMoverWorker,
    bumpMoverAge,
    setMoverPatience, getShadow, getShadowLossesTotal, getSmootherLosses, stale,
    getSetDownGen, nextSetDownGen, nextFrame, setDown,
    getStreetLife,
    getNeighborhood, decodeKept,
    askSmoother, prebakeLook, lookFaces, carKinds, onEntryCtrl, onTrips,
    createCarSummon, carEye, summonKey, carModels, carColors, defaultCar, fleetModels, meshFleet,
    remember, forgetPlace, introAddress, replayIntro, coatOf, paintName, footing,
  } = deps

  const engineObj = deps.compat.target

  let entryCtrl: EntryController | null = null
  let realmUiRef: RealmControls | null = null
  let playedHud: PlayHud | null = null
  let syncRadioTriggers: ((st: RadioState) => void) | null = null
  let uiReady: Promise<{ readonly realmUi: boolean; readonly playHud: boolean }> = Promise.resolve({ realmUi: false, playHud: false })

  let resetInProgress = false
  let resetWarmFrames = 0
  let resetGen = 0
  let resettingNow: Promise<void> | null = null
  let resetQueued: Promise<void> | null = null
  let resetAgain = false
  let resetWantAfoot: boolean | null = null
  let releaseResetInput: (() => void) | null = null
  let resetTeardown: Promise<void> | null = null

  /**
   * The world as the realm has it again (#450): what was broken, burnt, flooded and thrown is forgotten, and so is
   * every living thing and loose body. The world is the tiles as they came plus the edits made since (world.ts, every
   * core): letting go of the edits is the whole of it, and nothing is sent anywhere. The eye goes back to where the
   * realm begins, on foot if it was, and the kept things are set down again.
   */
  /** What else is put back with the world (the eggs, eggs.ts). */
  const resetting = new Set<() => void>()
  const reset = (): Promise<void> => {
    if (far) {
      over.notice('A shared world is put back by its keeper, not by one page', 5000)
      return Promise.resolve()
    }
    if (resettingNow) {
      // A second reset during an active reset (including its setDown() tail) must never falsely resolve with the
      // earlier reset's promise while leaving post-teardown edits behind: abort any running setDown() and queue a
      // fresh reset pass (#255).
      resetAgain = true
      nextSetDownGen()
      const next = () => {
        resetQueued = null
        resetAgain = false
        return reset()
      }
      return (resetQueued ??= resettingNow.then(next, next))
    }
    let finishTeardown!: () => void
    const teardownDone = new Promise<void>((r) => {
      finishTeardown = r
    })
    resetTeardown = teardownDone
    resettingNow = (async () => {
      resetInProgress = true
      const myResetGen = ++resetGen
      nextSetDownGen()
      try {
        // Spread teardown and rebuild across frames so Night + Rain + GI resets stay under 33 ms per frame (#255).
        const afoot = resetWantAfoot ?? me.on
        resetWantAfoot = afoot
        entryCtrl?.cancelDive()
        for (const each of resetting) each()
        alive.forget()
        roadTracks.clear()
        carWheels.clear()
        if (me.on) me.walk(false)
        // Keep mover forget, moverAge bump, world swap, farModel forget, and core.world_forget in one atomic turn
        // so no strike/make/set/answer can land between them and desync mover vs world/core (#255).
        mover.postMessage({ forget: true } satisfies Ask)
        // What the spells and weapons held of the world before (#226, #166) is let go with it.
        const rewind = getRewind()
        const combat = getCombat()
        getCleave()?.clear()
        rewind?.end()
        rewind?.forget()
        getRubble()?.clear()
        combat?.clear()
        getMagic()?.clear()
        smoke.clear()
        debris.clear()
        getGrass()?.clear()
        getGroundTrails?.()?.clear()
        getBrickSurface?.()?.reset()
        getWindField?.()?.reset()
        getClothBanners?.()?.clear()
        getUpperWindows?.()?.reset()
        setGrassNeedsRefresh(true)
        setLastBlast(null)
        combat?.select(null)
        ragdolls.clear(); limp.clear(); folkSeen.clear(); wheelsOff.clear()
        setHangOwed(0)
        setMoverHanging(0)
        setAsleepUnsupported(null)
        for (const done of ragdollMade.splice(0)) done(0)
        pickTool(getTool())
        // Push solid input block after pickTool() so movement/tools are blocked during frames 0-3 while Backspace still queues.
        releaseResetInput ??= controls.push({
          name: 'resetting',
          solid: true,
          key: (code) => {
            if (code === 'Backspace') {
              void reset()
              return true
            }
            return true
          },
        })
        for (const piece of moving.values()) piece.destroy()
        for (const l of getLying()) l.piece.destroy()
        moving.clear()
        furniture.clear()
        fallenTrees.clear()
        clearLying()
        clearPutting()
        asked.length = 0
        shocks.length = 0
        cuts.length = 0
        placedLamps.length = 0
        shotFolkSeeds.clear()
        // Invariant (frame-worker-fixes D2): reset() clears ticking = false; tickSentAt = 0; owed = 0; flames = new Float32Array(0).
        setHeard(0)
        setWaiting(0)
        setBodies(0)
        setBurning(0)
        setRunning(false)
        setTicking(false)
        setTickSentAt(0)
        setOwed(0)
        setFlames(new Float32Array(0))
        for (const e of world.swap([])) spoiled.push({ box: e.box })
        farModel.forget()
        core.world_forget()
        await nextFrame()
        getStreetLife()?.reset()
        await nextFrame()
        getNeighborhood()?.reset()
        await nextFrame()
        jumpEye(began)
        resetTaa()
        resetWarmFrames = 4
        resetInProgress = false
        releaseResetInput?.()
        releaseResetInput = null
        finishTeardown()
        if (resetTeardown === teardownDone) resetTeardown = null
        if (resetAgain) return
        await nextFrame()
        if (resetAgain) return
        if (afoot) me.walk(true)
        resetWantAfoot = null
        await nextFrame()
        if (resetAgain) return
        getSignboards()?.relay()
        await nextFrame()
        if (resetAgain) return
        const sdGen = nextSetDownGen()
        await setDown(sdGen)
        if (resetAgain || resetGen !== myResetGen) return
        over.notice('The world is as it was', 3000)
      } finally {
        resetInProgress = false
        releaseResetInput?.()
        releaseResetInput = null
        finishTeardown()
        if (resetTeardown === teardownDone) resetTeardown = null
        if (!resetAgain) resetWantAfoot = null
        resettingNow = null
      }
    })()
    return resettingNow
  }

  /**
   * The mover was lost and another hired (#450, `loseMover`): it knows nothing, so it is told every edit the world
   * has, and what was moving (loose pieces, living things, someone's body) is let go and set down again, as reset
   * does, but nothing broken is mended.
   */
  let moversLost = 0
  const moverLost = () => {
    moversLost++
    bumpMoverAge()
    nextSetDownGen()
    const afoot = me.on
    alive.forget()
    roadTracks.clear()
    carWheels.clear()
    if (afoot) me.walk(false)
    // The cables and the stunt run held bodies of the lost mover (#412): let go, as reset does. The new mover holds no
    // joints, so there is none to remove from it.
    getCombat()?.clear()
    stuntHud.reset()
    ragdolls.clear(); limp.clear(); wheelsOff.clear()
    setHangOwed(0)
    setMoverHanging(0)
    setAsleepUnsupported(null)
    for (const done of ragdollMade.splice(0)) done(0)
    for (const done of cleftWaiters.splice(0)) done()
    for (const piece of moving.values()) piece.destroy()
    for (const l of getLying()) l.piece.destroy()
    moving.clear()
    furniture.bodiless()
    fallenTrees.bodiless()
    clearLying()
    clearPutting()
    asked.length = 0
    setHeard(0)
    setWaiting(world.pendingDisplayHits?.size ?? 0)
    setBodies(0)
    setBurning(0)
    setRunning(false)
    setTicking(false)
    setTickSentAt(0)
    setOwed(0)
    setFlames(new Float32Array(0))
    const ahead = getAhead()
    if (STREAM) mover.postMessage({ bay: [Math.round(ahead ? ahead[0] : pose.x * M), Math.round(ahead ? ahead[2] : pose.z * M)] } as never)
    for (const batch of replayEdits(world.done(), world.pendingDisplayHits)) mover.postMessage(batch satisfies Ask)
    if (!resetInProgress) {
      if (afoot) me.walk(true)
      void setDown(getSetDownGen())
    }
    over.notice('Something went wrong with what moves: it was set down again', 4000)
  }

  // Defined, not assigned: Object.assign would copy what a getter says once, and drop a setter.
  Object.defineProperties(engineObj, Object.getOwnPropertyDescriptors({
    /** For the checks (#450): ends a worker without a word, as a tab out of memory would, to see the page carry on. */
    kill: (which: 'mover' | 'maker') =>
      end(which === 'mover' ? getMoverWorker() : (world as unknown as { workers: { worker: Worker }[] }).workers[0]?.worker),
    get mended() {
      return {
        movers: moversLost,
        makers: world.stats.crashed,
        shadows: getShadowLossesTotal(),
        smoothers: getSmootherLosses(),
        staleAnswers: stale.answers,
      } satisfies Mended
    },
    set patience(ms: number) {
      setMoverPatience(ms)
      world.patience = ms
    },
  }))

  // Putting the world back loses every Make and every break (#385): a player is asked first, by the key and by
  // Settings' Reset world alike, and keeping the world is the first and plain answer. (A check or Studio calls `reset`
  // itself.) One question at a time.
  let askingReset = false
  const askReset = async () => {
    if (askingReset || resettingNow) return
    askingReset = true
    try {
      if (await over.choose('Put the world back as it was? Everything made or broken here goes.', ['Keep playing', 'Reset the world']) === 1) {
        await reset()
      }
    } finally {
      askingReset = false
    }
  }


  // What the arrival asked street life to make ready (its models, the squares round the landing): street life may still be
  // loading behind the loader when it asks (main/behind-loader.ts), so it is asked again once it is there.
  const lifeWarm: { shared: boolean; at: [number, number] | null; watching: boolean } = { shared: false, at: null, watching: false }
  const warmLife = () => {
    const life = getStreetLife()
    if (!life) {
      // (Asked again on the first frame it is there.)
      if (!lifeWarm.watching) {
        lifeWarm.watching = true
        const each = () => { if (getStreetLife()) { watchers.delete(each); lifeWarm.watching = false; warmLife() } }
        watchers.add(each)
      }
      return
    }
    if (lifeWarm.shared) { lifeWarm.shared = false; life.prewarm() }
    if (lifeWarm.at) { life.warmAt(lifeWarm.at[0], lifeWarm.at[1]); lifeWarm.at = null }
  }
  /**
   * What the held loader still waits for before the arrival shows the map (entry.ts `Arrival.playable`): the loads said in
   * main/behind-loader.ts, every box of the world the eye wants made (it is all made under the map within seconds, and
   * made under the drops it held them to 3-5 fps on an iGPU, #1063), and street life's roads and cars round the eye.
   * Those two are waited for only while they get on: a pool with no room, a tile backing off or a fetch that failed
   * stands still, and after `STALL_MS` of that the map is shown as things are, not at the arrival's last resort.
   */
  const worldOn = headway(true), lifeOn = headway(false)
  /** With `stalled`, those no longer waited for are named too, as `<name> (stalled)` (`engine.behind`, for the checks). */
  const loaderWaits = (stalled = false): string[] => {
    const now = performance.now(), life = getStreetLife(), left = world.stats.wanted + world.stats.stale, out = behindNames()
    const still = (name: string, waiting: boolean, on: boolean) => { if (waiting && (on || stalled)) out.push(on ? name : `${name} (stalled)`) }
    if (left === 0) worldOn.reset()
    still('world', left > 0, left > 0 && worldOn(left, now))
    still('street life squares', !!life && !life.ready, !!life && !life.ready && lifeOn(life.progress, now))
    return out
  }
  if (LOCAL) {
    const localCfg = LOCAL, blogAt = localCfg.signs?.boards.find((b) => b.id === 'blog')?.to
    own.keys.set('Backspace', () => void askReset())
    // Sync mobile status bar & desktop PWA titlebar theme-color to the live sky zenith, and hold Screen Wake Lock in play.
    watchers.add(() => pwa.theme.update({
      day: march.day,
      cloud: march.cloud,
      fog: march.fog,
      rain: march.rain,
      ownSky: march.air.sky?.zenith ?? null,
    }))
    if (first) first.during(() => { pwa.wakeLock.release(); return () => pwa.wakeLock.engage() })
    if (!first || first.engaged) pwa.wakeLock.engage()

    Object.defineProperties(engineObj, Object.getOwnPropertyDescriptors({
      pwa,
      graphics: engineGraphics,
      get realmControls() { return realmUiRef },
      get playHud() { return playedHud },
      get windowEffect() { return getWindowEffect() },
      set windowEffect(m: WindowEffect) { setWindowEffect(m) },
    }))
    Object.defineProperty(engineObj, 'engineSound', {
      configurable: true,
      enumerable: true,
      get: () => getSoundVoice()?.ai?.liveEngine ?? null,
    })

    // The landing's easter eggs (#450, eggs.ts): on the city's windows, its sky and the banner its plane tows
    // (signs.ts, boards.ts). Fetched once the park is shown, so that nothing of them is in the bytes before it.
    let hushed: AudioContext | null = null
    let said: { open(): void } | null = null
    // The eggs' line in the first view, where no key means what it means in the realm: Enter or the slash opens it and
    // does nothing else. Not from a key, a link or a field in focus (Enter on the board's button is the button's: it
    // asks for the way in), nor a key held until it repeats. What is typed is the line's, and its Enter shuts it.
    if (first && !first.engaged) {
      addEventListener('keydown', (e) => {
        if (first.engaged || getMapSys()?.open || !said || e.repeat || e.metaKey || e.ctrlKey || e.altKey || !['Enter', 'NumpadEnter', 'Slash'].includes(e.code)) return
        if (e.target instanceof Element && e.target.closest('button, a, input, textarea, select, [contenteditable]')) return
        e.preventDefault()
        getWay()?.disarm()
        said.open()
      })
    }
    if (!boardsWanted && !arrivalAsked) noWayIn()
    // The arrival held the loader at the first near picture (main.ts `releaseBehindLoader`), and only its `shown` lets it
    // go. If the arrival is not run after all (asked in some other way first), let it go once what it waited for is in.
    const arrivalDropped = () => {
      if (!arrivalAsked) return
      setAhead(null)
      void (deps.awaitBootGate ? deps.awaitBootGate() : afterNearPaint.then(() => Promise.race([behindSettled(), new Promise<void>((r) => setTimeout(r, 45_000))])))
        .then(() => { finishLoading(); unveil?.() })
    }

    // Launch the entry/arrival controller immediately once Tier 2 is ready — never gated behind `boardsPromise`
    // (billboards are unused by `entry.ts`) or `realm-ui.ts`, so `voxels.world` drops straight onto the 3D map.
    const makeEntry = (first: First, tripsOnly: boolean) => Promise.all([import('../../../../../engine/page/entry.ts'), lists(), ensureMapSystem(), neighborhoodReady]).then(([{ createEntry }, within, readyMap]) => {
        let sharedWarmed = false
        return { within, ctrl: createEntry({
          first, tripsOnly,
          input: controls,
          canvas,
          pose,
          view,
          me,
          get ui() { return realmUiRef },
          home: firstEye,
          alight: () => { if (alive.riding) alive.mount(null) },
          jumped,
          fov: getFov,
          setFov,
          feet: (x, z) => core.roof_at(x, z),
          // Round the destination: this page's own core and the mover hold it, and the finest tiles the makers of sectors
          // will want there are fetched ahead of them (as far out as the boxes of cells up to 80 cm reach: bay.ts `need`).
          near: (x, z) => {
            mover.postMessage({ bay: [x, z] } as never)
            getShadow()?.postMessage({ bay: [x, z] } as never)
            return Promise.all([
              nearMain(getInner(), x, z),
              warm(x, z, (grid[0] * SIDE * 8) / 2 + 96),
            ]).then(([had]) => had)
          },
          focus: (at) => { setAhead(at) },
          whole: () => world.stats.wanted === 0 && world.stats.stale === 0 && farModel.whole,
          shot: (by) => { setShot(by) },
          watch: (each) => { watchers.add(each); return () => void watchers.delete(each) },
          hush: () => { setDeaf(true) },
          map: readyMap,
          ensureMap,
          leaveFar: () => farModel.left(),
          prewarmShared: () => {
            if (sharedWarmed) return
            sharedWarmed = true
            farModel.left()
            if (BAY_ON && !marksAsked) markRoads(4)
            lifeWarm.shared = true
            warmLife()
            carSummon.prewarm()
          },
          prewarmSpot: (xM, zM) => {
            lifeWarm.at = [Math.round(xM * M), Math.round(zM * M)]
            warmLife()
          },
          ground: {
            within,
            feet: (x, z) => core.roof_at(Math.round(x), Math.round(z)),
            kind: (x, y, z) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)),
          },
          terrainAt: (x, z) => core.ground_at(Math.round(x), Math.round(z)),
          hold: (x, z) => {
            mover.postMessage({ bay: [x, z] } as never)
            getShadow()?.postMessage({ bay: [x, z] } as never)
            return STREAM ? underfoot(getInner(), x, z) : Promise.resolve(true)
          },
          day: () => march.day,
        }) }
    })
    if (first?.engaged && far) onTrips?.(() => makeEntry(first, true).then(({ ctrl }) => ctrl))
    if (!(first && !first.engaged)) arrivalDropped()
    else if (arrivalAsked || boardsWanted) {
      void makeEntry(first, false).then(({ ctrl, within }) => {
        entryCtrl = ctrl
        onEntryCtrl?.(entryCtrl)
        const nextWay = entryCtrl.explore
        setWay(nextWay)
        Object.assign(engineObj, { explore: nextWay, entry: entryCtrl })
        if (getMeant()) { arrivalDropped(); void nextWay.go() }
        else if (getAskedAct()) { arrivalDropped(); setAskedAct(false); nextWay.act() }
        else if (arrivalAsked) { arriveHome(entryCtrl, within) }
      }).catch((e) => {
        console.error('entry init failed:', e)
        setAhead(null)
        finishLoading()
        unveil?.()
        noWayIn()
      })
    }

    // Load realm-ui.ts and play-hud.ts eagerly for playable SF so the Boot P0 gate (#1611) finishes mounting
    // them behind the opaque loading cover.
    // The Place kept on this device (#1623): offered where the page reads a release; a paused download or a newer
    // release carries on by itself on an unmetered desktop or the installed app (offline.ts `trickle`).
    const offlinePointer = releasePointer()
    const offlinePlace = offlinePointer && deps.place
      ? new OfflinePlace({ id: deps.place.id, name: deps.place.name, pointer: offlinePointer }, { tier: offlineTier(), storage: navigator.storage })
      : null
    if (offlinePlace) trickle(offlinePlace)
    uiReady = behind('ui', Promise.resolve().then(() => Promise.all([
      import('../../../../../engine/page/realm-ui.ts'),
      import('../../../../../engine/page/play-hud.ts'),
    ])).then(([{ realmControls }, { playHud }]) => {
      const realmUi = realmControls({
        march,
        controls,
        hour: getHour,
        setHour,
        east: () => pose.x * M,
        tools: getTools().map((t) => t.name),
        tool: getTool,
        pickTool,
        reset: askReset,
        recovery: deps.recovery,
        watch: (each) => void watchers.add(each),
        graphics,
        windowEffect: windowEffectSetting,
        // (As main/tier2.ts dresses the player: `?avatar=` names a body for this visit, and there is none to pick then.)
        character: Boolean((LOCAL ? LOCAL.playerAvatar : true) && !query.get('avatar')),
        audio: deps.audio,
        fov: {
          min: FOV_MIN,
          max: FOV_MAX,
          get: () => loadSavedFov() ?? (getFov() >= FOV_MIN && getFov() <= FOV_MAX ? Math.round(getFov()) : innerHeight > innerWidth ? 80 : 58),
          set: (deg) => { const kept = saveFov(deg); setFov(kept); return kept },
        },
        report: async () => {
          await ensureTelemetry()
          const fb = getFeedback()
          if (!fb) {
            over.notice('Could not load the bug reporter — check your connection and try again.', 5000)
            return false
          }
          fb.open()
          return true
        },
        driveControls: () => alive.touch.open(),
        install: pwa.install,
        onSettings: (open) => {
          getTelemetry()?.event(open ? 'settings_opened' : 'settings_closed')
          onSettingsOpenChanged(open)
        },
        onShooterPrefs: (p) => {
          setCombatHitmarkers(p.combatHitmarkers)
          playedHud?.setHitmarkers(p.combatHitmarkers)
        },
        onExperimentalTools: (enabled) => {
          setExperimentalTools(enabled)
          playedHud?.setExperimental(enabled)
          if (!enabled) {
            if (staff.held) staff.held = false
            if (experimentalNames.has(getTools()[getTool()]?.name ?? '')) pickTool(0)
          }
        },
        onExperimentalDriverCam: (enabled) => {
          alive.setSeat(enabled)
          carplay.unit?.setEnabled(enabled)
          if (enabled) ensureCarplay()
        },
        say: () => deps.getEggs?.()?.open?.(),
        // Settings has the way to the blog, which stands on a site of its own: the game has no BLOG board.
        ...(blogAt ? { blog: blogAt } : {}),
        onLookTheme: (theme: LookThemeId) => {
          const pillars = getPillars()
          if (pillars) pillars.realmLookOptions.onLookTheme?.(theme)
          else {
            march.setLookTheme(theme, true)
            void startPillars()
          }
        },
        get dof() { return getPillars()?.realmLookOptions.dof ?? false },
        get frameInterp() { return getPillars()?.realmLookOptions.frameInterp ?? march.frameInterp },
        onDof: (on: boolean) => {
          const pillars = getPillars()
          if (pillars) pillars.realmLookOptions.onDof?.(on)
          else void startPillars().then((p) => p?.realmLookOptions.onDof?.(on))
        },
        onFrameInterp: (on: boolean) => {
          const pillars = getPillars()
          if (pillars) pillars.realmLookOptions.onFrameInterp?.(on)
          else {
            march.setFrameInterp(on)
            void startPillars()
          }
        },
        photo: () => { void startPillars().then((p) => p?.realmLookOptions.photo?.()) },
        sharePhoto: () => {
          const pillars = getPillars()
          if (pillars) pillars.realmLookOptions.sharePhoto?.()
          else over.notice('Take a cinema photo first.')
        },
        snapshot: () => { void startPillars().then((p) => p?.realmLookOptions.snapshot?.()) },
        // Light, Dark or Place live sky (#524, #1506): timezone, geo, and weather adapter come from `PlaceManifest`.
        modes: localCfg.air?.sun ? {
          almanac: deps.almanac,
          setSky,
          claim: () => deps.getEggs?.()?.letSkyGo?.(),
          weather: deps.place?.weather.kind === 'http-observation'
            ? new URL(deps.place.weather.endpoint, location.href).href
            : new URL('/weather', location.href).href,
          place: deps.place ?? null,
          weatherAdapter: deps.weatherAdapter ?? null,
          pinned: query.has('hour') || query.has('rain') || localCfg.look?.hour !== undefined || localCfg.look?.rain !== undefined,
        } : undefined,
        ...(makesHere ? { ai: () => void connecting().then((c) => c.open()) } : {}),
        ...(query.get('sound') !== '0' ? { radio: () => openRadioPicker() } : {}),
        // The servers (#526, lobbies.ts): where the realm's rule allows lobbies and a master is known, out of any lobby; fetched when first pressed.
        saved: { forget: () => savedGame.forget(), playIntro: () => savedGame.playIntro() },
        // Keep the Place on this device (#1623, offline.ts): whatever Place this page runs, by its manifest's id and name.
        ...(offlinePlace ? { offline: offlinePlace } : {}),
        ...(MASTER && !joined ? {
          servers: () => {
            if (agreed('list')) void import('../../../../../engine/page/lobbies.ts').then((l) => l.open({ master: MASTER!, hud: over, input: controls, door: null }))
          },
        } : {}),
        // In a server, its console takes that key's place: the phrase to bring friends by, who is here, the way out.
        ...(MASTER && joined ? { invite: () => void import('../../../../../engine/page/lobbies.ts').then((l) => l.open({ master: MASTER!, hud: over, input: controls, door: null })) } : {}),
      })
      realmUiRef = realmUi
      deps.onRealmControlsReady?.(realmUi)
      if (alive.seatEnabled !== realmUi.experimentalDriverCam) realmUi.syncExperimentalDriverCam(alive.seatEnabled)
      // Where nobody was brought down (the first view, a key pressed) the console opens as they engage. One who lands from
      // the map keeps it folded: opened there, entry.ts folded it away again in the same frame, and laying it out for
      // nothing was most of the longest frame of the arrival (#2504).
      const landing = () => entryCtrl?.state === 'going' || entryCtrl?.state === 'in'
      // An address that says where the eye is (`?at=`, #2612) is a link into the picture, as `?ll=` is: folded, and left so.
      const atLink = !!query.get('at')
      first?.during(() => { realmUi.fold(true); return () => { if (!joined && !atLink && !landing()) realmUi.rest() } })
      if (joined || directLL || atLink || deliveryAsked || introAsked || landing()) realmUi.fold(true)
      entryCtrl?.syncUi()
      const played = playHud({
        ui: realmUi,
        me,
        input: controls,
        project,
        fine: 1,
        tools: getTools().map((t) => t.name),
        tool: getTool,
        pickTool,
        emotes: () => deps.getEmotes?.() ?? [],
        watch: (each) => void watchers.add(each),
        engaged: () => first?.engaged ?? true,
        wand: staff,
        vehicle: () => alive.riding ? (alive.inside ? [] : alive.corners(alive.riding) ?? []) : null,
        experimental: getExperimentalTools(),
        quickActions: {
          summonCar: () => {
            if (!alive.riding && !(first && !first.engaged)) void summonCarNow()
          },
          canSummonCar: () => !alive.riding && !(first && !first.engaged),
          repairCar: () => {
            const car = alive.riding
            if (car && !alive.race.keep) alive.repair(car)
          },
          canRepairCar: () => {
            const car = alive.riding
            if (!car || alive.race.keep) return false
            const dmg = alive.damage(car)
            return Boolean(car.state?.needsRepair || (dmg && (dmg.impactCount > 0 || dmg.scuff > 0.05 || dmg.hoodDamage > 0.05 || dmg.glassCrack.some((c) => c > 0.05))))
          },
          toggleRain: () => realmUi.sky.set(realmUi.sky.weather === 'rain' ? 'clear' : 'rain'),
          stepHour: (delta) => realmUi.sky.glide(clockHour(realmUi.sky.hour ?? getHour()) + delta),
          openSettings: () => realmUi.fold(false),
          openPhone: () => {
            const toggle = () => deps.getPhone?.()?.toggle()
            if (deps.getPhone?.()) toggle(); else void deps.ensurePlayFeatures?.().then(toggle)
          },
        },
      })
      playedHud = played
      deps.onPlayHudReady?.(played)
      played.setHitmarkers(getCombatHitmarkers())
      // The kept sky, once the park is shown: the loader clears onto the day it was pictured in, and the clock goes on from there.
      realmUi.modes?.start()
      if (!arrivalAsked) {
        void boardsPromise.then((sb) => {
          const leads = sb?.records.find((b) => b.does === 'explore')
          if (!leads) noWayIn()
        })
      }
      void import('../../../../../engine/page/eggs.ts').then(({ eggs }) => {
        if (isLost()) return
        let savedScale: { scale: number; pinned: boolean } | null = null
        said = eggs({
            device,
            march,
            controls,
            makes: makesHere,
            sky: realmUi.sky,
            ui: realmUi.root,
            hour: getHour,
            setHour,
            ownLight,
            view,
            pose,
            signs,
            // (In the first view its plane is kept in the picture whatever an egg says: what starts and ends them is tapped there, eggs-first.ts.)
            callPlane: (on) => {
              const plane = getSignboards()?.plane
              if (plane) {
                plane.call(on || !!(first && !first.engaged))
                plane.loud = on
              }
            },
            planeSeen: () => {
              const plane = getSignboards()?.plane
              return plane ? plane.readable && (!plane.loud || plane.come >= 1) : true
            },
            mood: (m) => {
              setMood(m ?? null)
            },
            notice: (text, ms) => over.notice(text, ms),
            aspect: () => laid.w / Math.max(1, laid.h),
            watch: (each) => void watchers.add(each),
            onReset: (each) => void resetting.add(each),
            base: location.href,
            canvas,
            plane: () => getSignboards()?.plane ?? null,
            planes: () => getSignboards()?.planes ?? [],
            onPlaneClick: (fn) => {
              const signboards = getSignboards()
              if (signboards) signboards.onPlaneClick = fn
            },
            calm: () => getWay()?.disarm(),
            darkBoards: (on) => {
              const signboards = getSignboards()
              if (signboards) signboards.dark = on
            },
            still: firstStill,
            pieces: falling,
            smoke,
            debris,
            hud: over,
            fov: getFov,
            setFov,
            overrideScale: (next) => {
              if (next !== null) {
                if (!savedScale) savedScale = { scale: getScale(), pinned: pacing.governor.pinned }
                setScale(next)
                pacing.governor.pin(next)
              } else if (savedScale) {
                setScale(savedScale.scale)
                if (savedScale.pinned) pacing.governor.pin(getScale())
                else {
                  pacing.governor.unpin()
                  setScale(pacing.governor.scale)
                }
                savedScale = null
              }
            },
            feet: () => me.feet?.at ?? null,
            ground: (x, z) => core.roof_at(Math.round(x), Math.round(z)),
            far: farModel,
            windowEffect: getWindowEffect,
            setPortal,
            // The city's sound steps aside for an egg's: taken off the speakers, and put back.
            hush: (on) => {
              const voice = getEars()?.voice
              if (!voice) return
              if (on && !hushed) {
                try {
                  voice.out.disconnect(voice.context.destination)
                  hushed = voice.context
                } catch { /* not connected */ }
              } else if (!on && hushed) {
                voice.out.connect(hushed.destination)
                hushed = null
              }
            },
          })
        deps.onEggsReady?.(said)
        Object.assign(engineObj, { signs, eggs: said })
      }).catch((e: unknown) => { console.warn('eggs init failed:', e) })
      return { realmUi: true, playHud: true }
    }).catch((e: unknown) => {
      console.warn('realm UI init failed:', e)
      if (!arrivalAsked) noWayIn()
      return { realmUi: Boolean(realmUiRef), playHud: Boolean(playedHud) }
    }))
  }

  Object.defineProperties(engineObj, Object.getOwnPropertyDescriptors({
    get cleave() { return getCleave() },
    get rewind() { return getRewind() },
    get grass() { return getGrass() },
    get groundTrails() { return getGroundTrails?.() ?? null },
    get brickSurface() { return getBrickSurface?.() ?? null },
    get windField() { return getWindField?.() ?? null },
    get clothBanners() { return getClothBanners?.() ?? null },
    get upperWindows() { return getUpperWindows?.() ?? null },
    get avbd() { return getRubble() },
    get billows() { return smoke.billows },
    get combat() { return getCombat() },
    shooter: shooterApi,
    ragdolls,
    get limp() { return limp.size },
    spells: spellsReady,
    get spellRate() { return getSpellRate() },
    catenaryWires: {
      get enabled() { return getCatenaryEnabled() },
      set enabled(v: boolean) {
        const next = !!v && BAY_ON && CATENARY_WIRES_ON
        setCatenaryEnabled(next)
        if (next && !getCatenaryWires()) ensureCatenaryWires()
      },
      get shadowsEnabled() { return getCatenaryShadowsEnabled() },
      set shadowsEnabled(v: boolean) { setCatenaryShadowsEnabled(!!v) },
      get active() { return getLastCatenaryActive() },
      get shadowActive() { return getLastCatenaryShadowActive() },
      get count() { return getCatenaryWires()?.count ?? 0 },
      stats: () => getCatenaryWires()?.stats() ?? null,
    },
    /** The street's lamps, stop signs and poles (#1450): how many are known, which have fallen and lie as what body, how bright they arc, and what is drawn. */
    furniture: {
      get known() { return [...furniture.things].length },
      near: (x: number, z: number, within: number) => [...furniture.things].filter((t) => Math.hypot(t.x - x, t.z - z) < within),
      get fallen() { return [...furniture.fallen.values()].map((f) => ({ id: f.id, what: f.thing.what, how: f.how, unlit: f.piece.unlit === true, at: [f.thing.x, f.thing.y, f.thing.z], lies: [...f.piece.pos], rot: [...f.piece.rot], foot: furniture.foot(f), under: furniture.under(f), within: furniture.within(f) })) },
      inCar: furniture.inCar,
      /** How many street lamps shine within `within` cells of a column. */
      lit: (x: number, z: number, within: number) => furniture.lamps(x, z, within).length / 3,
      /** The ends of the overhead lines within `within` cells of a point, as they were last drawn. */
      lines(at: readonly number[], within: number) {
        const spans = furniture.hung, out: number[][] = []
        for (let o = 0; o < spans.length; o += 8) for (const e of [o, o + 3]) if (Math.hypot(spans[e] - at[0], spans[e + 1] - at[1], spans[e + 2] - at[2]) < within) out.push(spans.slice(e, e + 3))
        return out
      },
      /** Every line as it was last drawn, eight numbers a span (`slack`). */
      get hung() { return furniture.hung },
      get arcing() { return furniture.arcing },
      get glow() { return furniture.glow },
      /** Seconds of the world it has been moved on by. */
      get clock() { return furniture.clock },
      get drawn() { const view = furnitureView(); return view ? { ...view.stats } : null },
      /** The sparks and bolts in the last picture that had any. */
      get sparks() { const view = sparksView(); return view ? { ...view.stats } : null },
    } satisfies FurnitureSurface,
  }))

  Object.defineProperties(engineObj, Object.getOwnPropertyDescriptors({
    tiles: { tally, memory, water: seaAsked, where, device: DEVICE, hold: HOLD } satisfies TilesSurface,
    /** Dynamic local lights stats (vehicles, SF street lamps, systemic emissives; active preset budget). */
    get localLights() { return march.localLights.stats },
    /** The sun's maps' share of a frame (#73): what a tile was last measured to take on the GPU (`tileMs`), the share of a moving frame (`share`, ms), whether the eye moved in the last frame, and how many tiles it had room for and drew. */
    sunRoom,
    /** Whether a thing the last step moved is drawn on to the time of the frame (#73, `drawAhead`; `?ahead=0` turns it off). */
    get ahead() { return getAheadOn() },
    set ahead(on: boolean) { setAheadOn(on) },
    reset,
    local: LOCAL,
    rules: RULES,
    setDown,
    /** Where a place in the world (cells) is drawn on the screen (CSS pixels), by the lens drawn with, or null behind the eye. */
    project,
    get street() { return getStreetLife() },
    /** What drew each of `uvs` on the next frame (shader-probe.ts): 'hero-solid' is a hero mesh, 'piece-solid' a voxel look. */
    probePixels,
    get neighborhood() { return getNeighborhood() },
    seen,
    get fov() { return getFov() },
    set fov(v: number) { setFov(v) },
    /** Whether the first view left alone is drawn 30 times a second (`?rest=0` turns it off), and whether it is now. */
    get rests() { return getRests() },
    set rests(on: boolean) { setRests(on) },
    get idling() { return getResting() },
    watch: (each: (gap: number) => void) => { watchers.add(each); return () => watchers.delete(each) },
  }))
  // Realms (#264), on a line of their own.
  Object.assign(engineObj, {
    realms: realm,
    pieces: () => moving.size,
    look: () => ({ hour: getHour(), rain: march.rain, ...realmLook }),
  })

  const carSummon = createCarSummon({
    event: (kind, data) => {
      const recorder = getTelemetry()
      if (recorder) recorder.event(kind, data)
      else void ensureTelemetry().then(() => getTelemetry()?.event(kind, data))
    },
    introGate: () => introAsked && !highwayTest(query) && save.get('intro')?.state === 'unseen',
    shared: !!far,
    requireSculpted: !!LOCAL?.street,
    land: core,
    alive,
    hud: over,
    origin: () => {
      const f = me.feet
      return f ? { x: f.at[0], z: f.at[2], yaw: f.yaw } : { x: pose.x * M, z: pose.z * M, yaw: pose.yaw }
    },
    eye: carEye,
    street: () => getStreetLife(),
    ways: BAY_ON ? (at, r) => streets(at, r) : undefined,
    loadFleetCar: fleetCarLoader(meshFleet, decodeKept),
  })

  // A car of the fleet as a maker takes it, for a check or a script: `engine.alive.spawn({ ...await engine.fleetCar('saloon'), low })`.
  Object.assign(engineObj, { fleetCar: fleetCarLoader(meshFleet, decodeKept) })

  const driver = !far && LOCAL ? save.get('driver') : null
  const garageChoice: CarChoice = driver ? starterCar(driver.starter) : { ...defaultCar }
  const summonCarNow = async () => {
    const choice: CarChoice = { ...garageChoice }
    const thing = await carSummon.summon(choice)
    if (thing) { carKinds.set(thing, { from: 'summon', ...choice }); mine = thing }
    return thing
  }
  /** The car this player last had brought or drove (#2447), alone and in a shared world: what it is called there and where it is now (cells), or null. */
  let mine: Thing | null = null
  watchers.add(() => { const r = alive.driving; if (r && (r.controls ?? 'drive') === 'drive') mine = r })
  const myCar = (): { id: string; at: [number, number, number] } | null => {
    const car = mine?.alive ? mine : carSummon.car
    const at = car?.alive ? alive.where(car)?.at : null
    return car && at ? { id: car.ref ?? String(car.id), at: [at[0], at[1], at[2]] } : null
  }
  Object.assign(engineObj, { carSummon, garageChoice, myCar })

  /**
   * What a car is, for the save (#711): the garage's car in its choice, a car made again from the save as it was, a
   * street car (or the realm's kept car) by its model and paint, else a name only.
   */
  const carKindOf = (r: Thing): CarKind => carKinds.get(r)
    ?? (r === carSummon.car ? { from: 'summon', model: garageChoice.model, color: garageChoice.color } : null)
    ?? (() => { const c = getStreetLife()?.carOf(r); return c ? { from: 'street' as const, ...c } : null })()
    ?? { from: 'other', name: (r.name || 'car').slice(0, 128) }

  const onLoan = new WeakSet<Thing>()
  // What the game remembers of where the player was (#709, remember.ts): the place on foot, the last car and where it
  // was left, the visits. Not in a shared world, a scenario, or the first view (the intro, #712, and the arrival, #711, hold it too).
  const remembering = remember<Thing>({
    save,
    pinned: () => ({ realm: LOCAL?.id ?? null, release: released?.release ?? null }),
    feet: () => {
      const f = me.on && !alive.riding ? me.feet : null
      return f ? { x: f.at[0], y: f.at[1], z: f.at[2], yaw: f.yaw } : null
    },
    riding: () => {
      const r = alive.riding
      return r && !onLoan.has(r) ? { thing: r, car: carKindOf(r) } : null
    },
    where: (t) => {
      const w = t.alive ? alive.where(t) : null
      return w ? { x: w.at[0], y: w.at[1], z: w.at[2], yaw: Math.atan2(w.front[0], -w.front[2]) } : null
    },
  })
  if (far) remembering.hold('shared', true)
  if (scenarioAsked) remembering.hold('scenario', true)
  if (introAsked && !highwayTest(query)) remembering.hold('intro', true)
  // A start asked for by name (#2504) is a visit to one side: the player's own place and car stay as they were saved.
  const start = arrivalAsked ? startAsked(query) : null
  if (start) remembering.hold('start', true)
  remembering.visit()
  watchers.add(() => {
    remembering.hold('first', !!first && !first.engaged)
    remembering.tick()
  })

  /**
   * The arrival (#711, homecoming.ts): from the save, to entry.ts's camera. Nothing is remembered while it plays; the
   * last car is made again beside where the player lands, and kept as what it was.
   */
  /** How to make a car of this kind again (summon.ts `Remade`), in a garage's respray (#711), or null for one that cannot be. */
  const remadeOf = (kind: CarKind, paint: Respray | null): Remade | null => {
    const respray = paint ? { respray: coatOf(paint) } : {}
    if (kind.from === 'summon') {
      return (isStarter(kind.model) || Object.hasOwn(carModels, kind.model)) && Object.hasOwn(carColors, kind.color)
        ? { model: kind.model as CarChoice['model'], color: kind.color as keyof typeof carColors, rims: kind.rims, ...respray }
        : null
    }
    if (kind.from === 'street') {
      return Object.hasOwn(fleetModels, kind.model)
        ? { model: kind.model as keyof typeof fleetModels, coat: kind.coat, ...respray }
        : null
    }
    return null
  }

  // Nobody arrives home in a shared world, so the car they had last alone is what the valet brings first there.
  const last = far ? save.get('car')?.car : null, again = last?.from === 'summon' ? remadeOf(last, null) : null
  if (last?.from === 'summon' && again && 'color' in again) Object.assign(garageChoice, { model: again.model, color: again.color, rims: again.rims, respray: last.respray })

  const arriveHome = (ctrl: EntryController, within: (x: number, z: number) => boolean) => {
    const ground = {
      within,
      feet: (x: number, z: number) => core.roof_at(Math.round(x), Math.round(z)),
      kind: (x: number, y: number, z: number) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)),
    }
    const home = homecoming({
      place: save.get('place'),
      car: save.get('car'),
      realm: LOCAL?.id ?? null,
      start,
      inside: within,
      footing: (x, z) => footing(ground, x, z),
      spots: (xM, zM, r) => getNeighborhood()?.spots(xM, zM, r) ?? [],
      claim: (at) => getNeighborhood()?.claim(at),
      hold: (at) => getNeighborhood()?.hold(at),
      settled: () => getNeighborhood()?.built ?? true,
      playable: () => {
        // Calling playable means the map, footing and neighborhood are ready.
        const waiting = loaderWaits()
        const detail = waiting.includes('world') ? 'Streaming the street view'
          : waiting.includes('street life squares') ? 'Preparing traffic' : 'Opening the city map'
        loading.stageProgress?.('handoff', 0.5, detail)
        return waiting.length === 0
      },
      restore: async ({ kind, left }, by) => {
        const ask = remadeOf(kind, kind.respray ?? null)
        if (!ask) return null
        const thing = await carSummon.restore(ask, by, left)
        if (thing?.husk) await waitForHuskModelReady(thing.husk.id)
        if (thing && !thing.alive) return null
        if (thing) carKinds.set(thing, kind)
        if (thing && 'color' in ask) Object.assign(garageChoice, { model: ask.model, color: ask.color, rims: ask.rims, respray: kind.respray })
        return thing
      },
      sit: (on) => {
        me.limbs = on ? { ...me.limbs, move: { n: 7110, name: 'sit' } } : { ...me.limbs, move: undefined }
      },
      phone: (on) => { me.phoneReading = on },
      moving: () => !me.on || !!alive.riding || (me.feet?.speed ?? 0) > 3,
      watch: (each) => { watchers.add(each); return () => void watchers.delete(each) },
      drop: () => {
        const v = view()
        getEars()?.voice.play(DROP_SOUND, { at: v.eye, force: 0.6, size: 1, reach: 40, travels: false })
      },
      shown: () => { finishLoading(); unveil?.() },
      pointOut: () => {
        const car = carSummon.car
        const k = car ? carKindOf(car) : null
        // (In the colour it wears: a garage's respray, by its swatch's name, over the colour it was made in, #752.)
        const sprayed = k && k.from !== 'other' ? paintName(k.respray) : null
        const name = k?.from === 'summon'
          ? `${(sprayed ?? k.color).toLowerCase()} ${(isStarter(k.model) ? STARTERS[k.model].name : carModels[k.model as keyof typeof carModels] ?? 'car').toLowerCase()}`
          : k?.from === 'street'
            ? (sprayed ? `${sprayed.toLowerCase()} ${k.name}` : k.name)
            : 'car'
        over.notice(`Your ${name} is parked nearby`, 5000)
      },
    })
    mover.rise = () => { if (!deps.getPhone?.()?.open) home.arrived.rise() }
    Object.assign(engineObj, { homecoming: home.arrived, carSummon, behind: () => loaderWaits(true) })
    deps.onArrivalGoal?.([Math.round(home.arrived.goal.x * M), 0, Math.round(home.arrived.goal.z * M)])
    remembering.hold('arrival', true)
    void ctrl.arrive({ ...home.arrival, bootReady: deps.isBootGateReady }).finally(() => remembering.hold('arrival', false))
  }

  // The settings' Saved game row: forgetting also holds what is remembered for the rest of this page.
  // "Play the intro" replays the bridge, Bay 2 and the Valet handoff.
  const savedGame: SavedGameController = {
    forget: () => {
      forgetPlace(save)
      remembering.hold('reset', true)
    },
    playIntro: () => {
      replayIntro(save)
      location.assign(introAddress(location.href))
    },
  }
  Object.assign(engineObj, { save, remembering, savedGame })
  const onSummonKey = summonKey(() => {
    if (!alive.riding && !(first && !first.engaged)) void summonCarNow()
  })
  let boundSummonCode = actions.codeOf('grab')
  own.keys.set(boundSummonCode, onSummonKey)

  // Mobile touch trigger for Summon Car (G): sleek 44x44 slim voxel key beside Make at bottom-left (play-hud.ts).
  const summonPanel = over.panel('summon')
  const summonBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button' })
  summonBtn.dataset.vxIcon = 'car'
  summonBtn.setAttribute('data-vx-icon-only', '')
  summonBtn.setAttribute('aria-label', 'Summon car')
  summonBtn.title = `Summon car (${actions.glyph('grab', 'keyboard')})`
  summonBtn.addEventListener('click', () => {
    if (!alive.riding && !(first && !first.engaged)) void summonCarNow()
  })
  summonPanel.append(summonBtn)

  let syncRadioBinding: (() => void) | null = null
  actions.onChange(() => {
    summonBtn.title = `Summon car (${actions.glyph('grab', 'keyboard')})`
    const nextSummon = actions.codeOf('grab')
    if (nextSummon !== boundSummonCode) {
      if (own.keys.get(boundSummonCode) === onSummonKey) own.keys.delete(boundSummonCode)
      boundSummonCode = nextSummon
      own.keys.set(boundSummonCode, onSummonKey)
    }
    syncRadioBinding?.()
  })

  // On-foot & desktop HUD trigger for Radio (slim voxel key beside Phone & Settings; touch driving uses `.drive-util`).
  if (soundEnabled) {
    const radioPanel = over.panel('radio-trigger')
    const radioTrig = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button rt-trig' })
    radioTrig.setAttribute('aria-haspopup', 'dialog')
    const rk0 = actions.glyph('radioNext', 'keyboard')
    radioTrig.setAttribute('aria-label', `Open Radio (${rk0})`)
    radioTrig.title = `Radio (${rk0} to tune, Shift+${rk0} for playlists)`
    radioTrig.innerHTML = quickTuner && !podiumHost
      ? `${createRadioWaveMarkup('Radio').replace('rt-oct-lbl', 'rt-trig-lbl')}<span class="rt-trig-kbd"></span><span class="rt-trig-dot" hidden></span>`
      : '<svg class="rt-trig-ic" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="7" width="14" height="9" rx="1.5"/><path d="M6 7l7-3.5"/><circle cx="7.5" cy="11.5" r="2"/><path d="M12 10h2.5M12 13h2.5"/></svg><span class="rt-trig-lbl">Radio</span><span class="rt-trig-kbd"></span><span class="rt-trig-dot" hidden></span>'
    const radioLabel = radioTrig.querySelector<HTMLElement>('.rt-trig-lbl')!
    const radioKbd = radioTrig.querySelector<HTMLElement>('.rt-trig-kbd')
    if (radioKbd) radioKbd.textContent = rk0
    if (podiumHost) radioTrig.querySelector('.rt-trig-kbd')?.remove()
    const radioDot = radioTrig.querySelector<HTMLElement>('.rt-trig-dot')!
    if (quickTuner && !podiumHost) {
      radioTrig.dataset.radioWaveform = '1'
      quickTuner.bindOctagon(radioTrig, { compact: true })
      radioTrig.addEventListener('click', (e) => {
        if (e.isTrusted) return
        e.preventDefault()
        e.stopPropagation()
        openRadioPicker()
      })
    } else {
      radioTrig.addEventListener('pointerdown', (e) => e.stopPropagation())
      radioTrig.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        openRadioPicker()
      })
    }
    radioPanel.append(radioTrig)
    if (podiumHost) {
      radioPanel.classList.add('podium-radio')
      document.body.append(radioPanel)
    }
    syncRadioTriggers = (st) => {
      const rk = actions.glyph('radioNext', 'keyboard')
      if (radioKbd && !podiumHost) radioKbd.textContent = rk
      radioTrig.style.setProperty('--radio-accent', st.station.accent)
      radioTrig.classList.toggle('playing', st.playing)
      syncRadioOctagonState(radioTrig, st)
      quickTuner?.syncState(st)
      radioDot.hidden = !st.playing
      if (podiumHost) radioLabel.textContent = st.playing ? st.station.name : 'Radio'
      radioTrig.title = podiumHost
        ? 'Choose a radio station'
        : st.playing
          ? `Radio · ${st.station.name} (${rk} to tune, Shift+${rk} for playlists)`
          : `Radio (${rk} to tune, Shift+${rk} for playlists)`
      radioTrig.setAttribute('aria-label', st.playing ? `Radio: ${st.station.name}` : podiumHost ? 'Open radio' : `Open Radio (${rk})`)
    }
    syncRadioBinding = () => {
      const earsNow = getEars()
      if (earsNow && syncRadioTriggers) { syncRadioTriggers(earsNow.radio.state); return }
      const rk = actions.glyph('radioNext', 'keyboard')
      if (radioKbd && !podiumHost) radioKbd.textContent = rk
      if (!podiumHost) {
        radioTrig.title = `Radio (${rk} to tune, Shift+${rk} for playlists)`
        radioTrig.setAttribute('aria-label', `Open Radio (${rk})`)
      }
    }
    const ears = getEars()
    if (ears) syncRadioTriggers(ears.radio.state)
  }

  return {
    resetting,
    reset,
    askReset,
    moverLost,
    get moversLost() { return moversLost },
    get resetInProgress() { return resetInProgress },
    get resetGen() { return resetGen },
    get resettingNow() { return resettingNow },
    get resetTeardown() { return resetTeardown },
    get resetWarmFrames() { return resetWarmFrames },
    set resetWarmFrames(v: number) { resetWarmFrames = v },
    get entryCtrl() { return entryCtrl },
    get realmUiRef() { return realmUiRef },
    get playedHud() { return playedHud },
    uiReady,
    carSummon,
    garageChoice,
    summonCarNow,
    carKindOf,
    remadeOf,
    remembering,
    onLoan,
    savedGame,
    get syncRadioTriggers() { return syncRadioTriggers },
  }
}
