// Tools roster, fighting input mode, diagnostic step/screenshot probes, spells & hands wiring,
// live WASM core hot-swap (`recore`), `globalThis.engine` public console/test API, `ownHold`,
// `fine`/`beside` cell handover, and `playHooks` assembly extracted from `engine/page/main.ts`.
import { behind } from './behind-loader.ts'
import type { Neighborhood } from '../../../src/neighborhood.ts'
import type { CompatHarness } from './compat-global.ts'
import { actions } from '../../../../../engine/page/actions.ts'
import { offscreen, pace, type Gpu } from '../../../../../engine/probe/gpu.ts'
import type { Asker } from '../../../../../engine/page/ask.ts'
import { bootCoreURL, compileCore, dropped, keepsCore, open, ownRules, runsOn, setRulesPack, STREAM, streamedRules, untilCancelled, workerBuild, workerBuilds } from '../../../../../engine/page/bay.ts'
import type { Cleave } from '../../../../../engine/page/cleave.ts'
import type { CombatTools, ToolName } from '../../../../../engine/page/combat-api.ts'
import { crashFieldStatus, crashSettings, setCrashMode } from '../../../../../engine/page/crash-field.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import { drill, type DigCore } from '../../../../../engine/page/dig-tool.ts'
import type { Door } from '../../../../../engine/page/door.ts'
import type { DynamicShadows } from '../../../../../engine/page/dynamic-shadows.ts'
import { replayEdits } from '../../../../../engine/page/edits.ts'
import type { ball as ballFn, Edit, fineRows as fineRowsFn, stream as streamFn } from '../../../../../engine/page/edits.ts'
import { isEnvProbeSize, type EnvProbeSize } from '../../../../../engine/page/env-probe.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import type { PacingFeature } from '../../../../../engine/page/features/pacing.ts'
import type { FrameCost, GpuPassBreakdown } from '../../../../../engine/page/gpu-frame-cost.ts'
import type { restedRows as restedRowsFn, rowsOf as rowsOfFn, thing as thingFn } from '../../../../../engine/page/fine.ts'
import { useFineCore } from '../../../../../engine/page/fine-core.ts'
import type { Fittings } from '../../../../../engine/page/fittings.ts'
import { attachHouseTuning, clampHouseTuning, HOUSE_TUNING_DEFAULTS, hasTrailingHtun, isDefaultHouseTuning, readHouseTuning, stripTrailingHtun, type HouseTuning } from '../../../../../engine/page/house-tuning.ts'
import type { Fog } from '../../../../../engine/page/fog.ts'
import type { FroxelFogPass } from '../../../../../engine/page/froxel-fog.ts'
import type { Gather } from '../../../../../engine/page/gather.ts'
import type { VoxelGIPass } from '../../../../../engine/page/gi.ts'
import type { GlowPass } from '../../../../../engine/page/glow.ts'
import type { Hands, hands as handsFn } from '../../../../../engine/page/hands.ts'
import type { before as beforeEyeFn, block as blockFn, inHand as carriedFn } from '../../../../../engine/page/held.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import { loadExperimentalTools } from '../../../../../engine/page/hud-shell.ts'
import { unlocked } from '../../../../../engine/page/unlocks.ts'
import { GOLDEN_RPG, offered } from '../../../../../engine/page/weapon-roster.ts'
import type { Input, Mode } from '../../../../../engine/page/input.ts'
import type { Kept } from '../../../../../engine/page/kept.ts'
import type { link as linkFn } from '../../../../../engine/page/link.ts'
import type { car as carFn, fineCar as fineCarFn, Living } from '../../../../../engine/page/living.ts'
import { LOCAL, MASTER, RULES } from '../../../../../engine/page/local.ts'
import type { Making } from '../../../../../engine/page/making.ts'
import { COUNT, HEAT, MIRRORS, PICK, SHADOWS, type Marcher, type View } from '../../../../../engine/page/march.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { People } from '../../../../../engine/page/people.ts'
import type { BudgetTier, QualityFeatures } from '../../../../../engine/page/perf-mode.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { SimClock } from '../../../../../engine/runtime/sim-clock.ts'
import type { Passes } from '../../../../../engine/page/plugins.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import { GOVERNOR_FEED_FIELDS, QUALITY_STEPS } from '../../../../../engine/page/res-governor.ts'
import type { Governor, QualityStep } from '../../../../../engine/page/res-governor.ts'
import type { RestirDIPass } from '../../../../../engine/page/restir.ts'
import type { shots as shotsFn } from '../../../../../engine/page/shots.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'
import { getSkyControls, resetSkyControls, setSkyControls, skyFadeRange, type SkyControls } from '../../../../../engine/page/style.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import type { Spell } from '../../../../../engine/page/spells.ts'
import type { Stunts } from '../../../../../engine/page/stunts.ts'
import { jitterPhaseCount, UPSCALE_MODES, UPSCALE_PRESETS, type UpscaleMode, type UpscalePreset } from '../../../../../engine/page/taa-config.ts'
import type { TaaPass } from '../../../../../engine/page/taa.ts'
import type { Things } from '../../../../../engine/page/things.ts'
import type { Under } from '../../../../../engine/page/under.ts'
import type { VolumetricClouds } from '../../../../../engine/page/volumetric-clouds.ts'
import type { Target as Aim, Wand } from '../../../../../engine/page/wand.ts'
import { supportsDisplayCuts, wasmView, writeWorldEdit } from '../../../../../engine/page/wasm.ts'
import type { Flowing } from '../../../../../engine/page/water.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import type { World } from '../../../../../engine/page/world.ts'
import { governorBudgetMs } from './frame-loop.ts'
import type { EngineGraphicsApi } from './graphics-settings.ts'
import { M, type Core, type PlayHooks } from '../../../../../engine/page/main/types.ts'
import { film } from './film.ts'



const FIGHTS: Readonly<Record<string, ToolName>> = {
  '6.7 Pistol': 'sixSeven',
  'Deagle .50': 'deagle',
  'Mac-10': 'mac10',
  AK47: 'ak47',
  AWP: 'awp',
  Lightsaber: 'saber',
  Rocket: 'rocket',
  [GOLDEN_RPG]: 'rocket',
  Laser: 'laser',
}
const FIREARM_TOOLS = new Set<ToolName>(['rifle', 'sixSeven', 'deagle', 'mac10', 'ak47', 'awp'])
/** What does nothing yet in a shared world: a rope is a joint of the world's own solver, which takes none from a page. */
const LOCAL_ONLY_WEAPONS = new Set<ToolName>(['grapple'])
const TOOL_HOTKEYS = ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Minus', 'Equal'] as const

export interface ToolEntry {
  readonly name: string
  readonly use: () => unknown
}

export interface ToolsApiDeps {
  readonly query: URLSearchParams
  readonly canvas: HTMLCanvasElement
  readonly gpu: Gpu
  readonly device: GPUDevice
  readonly core: Core
  readonly getInner: () => Core
  readonly swapInner: (next: Core) => void
  readonly applyMainBudget: (core: Core) => void
  readonly nearMain: (core: object, x: number, z: number, velocity?: readonly [number, number]) => Promise<boolean>
  readonly world: World
  readonly getPodiumActive: () => boolean
  readonly getAhead: () => readonly [number, number, number] | null
  readonly setRecoreState: (url: string, mod: WebAssembly.Module) => void
  readonly getShadow: () => Worker | null
  readonly getShadowAge: () => number
  readonly getShadowCoreReverted: () => boolean
  readonly budgetTier: BudgetTier
  readonly hasCompute: boolean
  readonly march: Marcher
  readonly blit: GlowPass
  readonly farModel: Far
  readonly marine: Fog
  readonly falling: Pieces
  readonly folk: People
  readonly folkClock: { now(): number }
  readonly clocks: { readonly started: number; readonly sim: SimClock; readonly solving: boolean }
  readonly staff: Wand
  readonly debris: Crumbs
  readonly smoke: Puffs
  readonly water: Flowing
  readonly carWheels: Wheels
  readonly streaks: ReturnType<typeof shotsFn>
  readonly pluginDraws: Passes
  readonly shades: PlayHooks['shades']
  readonly groundUnder: (x: number, y: number, z: number) => number
  readonly groundSample: (x: number, z: number, out?: { y: number; kind: number }) => { y: number; kind: number }
  readonly off: Set<string>
  readonly overlayPasses: { passes: number; merged: number; mask: number; readonly stages: string[] }
  readonly spent: Record<string, number>
  readonly laps: Record<string, number>
  readonly pacing: PacingFeature
  readonly engineGraphics: EngineGraphicsApi
  readonly getScale: () => number
  readonly setScale: (v: number) => void
  readonly getFlags: () => number
  readonly setFlags: (v: number) => void
  readonly getHour: () => number | null
  readonly setHour: (h: number | null) => void
  readonly getFov: () => number
  readonly getDriveFov: () => number
  readonly getLampPhaseOverride: () => number | null
  readonly setLampPhaseOverride: (mask: number | null) => number | null
  readonly getPaused: () => boolean
  readonly setPaused: (on: boolean) => void
  readonly isMenuPaused: () => boolean
  readonly getGpuMs: () => number
  readonly getTotalGpuMs: () => number
  readonly getGpuPassMs: () => GpuPassBreakdown
  /** The frame's whole GPU cost (gpu-frame-cost.ts), where passes are stamped. */
  readonly getFrameCost: () => FrameCost | null
  readonly getDrawnFrames: () => number
  readonly getDrawnAt: () => number
  readonly getWindowMs: () => number
  readonly getCpuMs: () => number
  readonly getFrameMs: () => number
  readonly getTaaEnabled: () => boolean
  readonly getTaaSharpness: () => number
  readonly getTaaPass: () => TaaPass | null
  readonly getTaaMs: () => number
  readonly getUpscaleMode: () => UpscaleMode
  readonly setUpscaleMode: (next: UpscaleMode, keep?: boolean) => void
  readonly setUpscaleSharpness: (v: number, keep?: boolean) => void
  readonly currentUpscalePreset: () => UpscalePreset | 'custom'
  readonly setUpscalePreset: (id: UpscalePreset, keep?: boolean) => void
  readonly resetTaa: () => void
  readonly getGtaoMs: () => number
  readonly getClusterLightsEnabled: () => boolean
  readonly setClusterLightsEnabled: (v: boolean) => void
  readonly ensureClusterLights: () => void
  readonly getLastClusterActive: () => boolean
  readonly getClusterLightsMs: () => number
  readonly getDynShadowsEnabled: () => boolean
  readonly setDynShadowsEnabled: (v: boolean) => void
  readonly getDynShadows: () => DynamicShadows | null
  readonly ensureDynShadows: (size?: number) => void
  readonly getLastDynShadowActive: () => boolean
  readonly getDynShadowsMs: () => number
  readonly getSkyLutEnabled: () => boolean
  readonly setSkyLutEnabled: (v: boolean) => void
  readonly getSkyLut: () => SkyLut | null
  readonly ensureSkyLut: () => void
  readonly getLastSkyLutActive: () => boolean
  readonly getVolCloudsEnabled: () => boolean
  readonly setVolCloudsEnabled: (v: boolean) => void
  readonly getVolClouds: () => VolumetricClouds | null
  readonly ensureVolClouds: () => void
  readonly resetVolumetrics: () => void
  readonly getLastVolCloudsActive: () => boolean
  readonly setVolCloudsNeedsReset: (v: boolean) => void
  readonly getVolCloudsMs: () => number
  readonly getFroxelFogEnabled: () => boolean
  readonly setFroxelFogEnabled: (v: boolean) => void
  readonly getFroxelFog: () => FroxelFogPass | null
  readonly ensureFroxelFog: (dims?: readonly [number, number, number]) => void
  readonly getLastFroxelFogActive: () => boolean
  readonly setFroxelFogNeedsReset: (v: boolean) => void
  readonly getFroxelFogMs: () => number
  readonly getGiOverride: () => boolean | null
  readonly setGiOverride: (v: boolean | null) => void
  readonly getActiveFeatures: () => QualityFeatures
  readonly getGiPass: () => VoxelGIPass | null
  readonly ensureGiPass: () => void
  readonly resetGi: () => void
  readonly getLastGiActive: () => boolean
  readonly getGiMs: () => number
  readonly getGiCascadeMs: () => number
  readonly getGiTraceMs: () => number
  readonly getGiSvgfMs: () => number
  readonly getRestirOverride: () => boolean | null
  readonly setRestirOverride: (v: boolean | null) => void
  readonly getRestirPass: () => RestirDIPass | null
  readonly ensureRestirPass: () => void
  readonly resetRestir: () => void
  readonly getLastRestirActive: () => boolean
  readonly getPillars: () => PillarsLoop | null
  readonly pose: Pose & { tilt?: [number, number, number, number] }
  readonly view: () => View
  readonly baseAimForward: () => readonly [number, number, number]
  readonly controls: Input
  readonly own: { use: () => boolean | void; actionKey?: (code: string, e?: KeyboardEvent) => boolean; readonly keys: Map<string, () => void> }
  readonly over: Hud
  readonly alive: Living
  readonly me: Me
  readonly stuntHud: Stunts
  readonly gathering: Gather
  readonly made: Things
  readonly wishes: Asker
  readonly wish: Making
  readonly ghost: Kept
  readonly makesHere: boolean
  readonly makingSeam: { model: import('../../../../../engine/page/maker.ts').Model | null }
  readonly far: ReturnType<typeof linkFn> | null
  readonly joined: Door | null
  readonly arrival: { state: 'waiting' | 'standing' | 'eye' | 'moved'; round?: 'host' | 'own'; at?: number[]; yaw?: number }
  readonly others: { readonly count: number; say(text: string): void; where(by: string): readonly [number, number, number] | null; everyone(): readonly import('../../../../../engine/page/presence.ts').Here[] } | null
  readonly takenOff: Set<number>
  readonly tempo: { rate: number }
  readonly moving: Map<number, Piece>
  readonly fell: { asks: number; pieces: number; cells: number; dust: number; ms: number; stepMs: number; worstMs: number; tried: number; most: number; bursts: number }
  readonly leaning: () => number
  readonly loose: () => number
  readonly getLyingCount: () => number
  readonly getLying?: () => readonly { readonly piece: Piece; readonly shown: number }[]
  readonly getPuttingCount: () => number
  readonly getBodies: () => number
  readonly getBurning: () => number
  readonly getRunning: () => boolean
  readonly getWaiting: () => number
  readonly getResetInProgress: () => boolean
  readonly blockIfShielded: () => boolean
  readonly mover: { postMessage(ask: Ask): void }
  readonly getMoverWorker?: () => Worker | null
  readonly getTileWorker?: () => Worker | null
  readonly getNeighborhood?: () => Neighborhood | null
  readonly getFittings?: () => Fittings | null
  readonly refreshLandmarkLamps?: () => void
  readonly afterDissolve: Promise<void>
  readonly getCombat: () => CombatTools | null
  readonly getCleave: () => Cleave | null
  readonly getEars: () => ReturnType<typeof rawHearingFn> | null
  readonly getTelemetry: () => Recorder | null
  readonly setWeaponEquipTool: (t: ToolName | null) => void
  readonly setWeaponHeldFor: (t: number) => void
  readonly setTimeKey: (v: boolean) => void
  readonly blast: (radius?: number, spark?: boolean) => Promise<unknown>
  readonly ignite: (radius?: number) => Promise<unknown>
  readonly strike: (at: readonly [number, number, number], radius?: number, spark?: boolean) => void
  readonly make: (edit: Edit, at: [number, number, number]) => void
  readonly put: () => void
  readonly change: (edit: Edit, farToo?: boolean) => void | Promise<boolean>
  readonly burst: (n?: number) => Promise<{ frames: number; ms: number; cpuMs: number; lost: string | null }>
  readonly registerRegion: (spec: NonNullable<Ask['regionRegister']>) => Promise<number>
  readonly detachRegion: (spec: NonNullable<Ask['regionDetach']>) => void
  readonly registerBreakaway: (spec: NonNullable<Ask['breakawayRegister']>) => Promise<number>
  readonly checkBrickStructure: (spec: NonNullable<Ask['structuralBrickCheck']>) => void
  readonly shoot: () => void
  readonly cut: (at?: readonly number[], radius?: number) => Promise<unknown>
  readonly place: () => Promise<unknown>
  readonly wheelVehicles: PlayHooks['wheelVehicles']
  readonly drawAhead: PlayHooks['drawAhead']
  readonly fallOn: PlayHooks['fallOn']
  readonly stepSpells: PlayHooks['stepSpells']
  readonly stepFight: PlayHooks['stepFight']
  readonly drawSpells: PlayHooks['drawSpells']
  readonly combatOptics?: PlayHooks['combatOptics']
  readonly cycleThermalOptic?: () => void
  readonly syncWeapon: PlayHooks['syncWeapon']
  readonly worldPace: PlayHooks['worldPace']
  readonly shade: Under
  readonly car: typeof carFn
  readonly fineCar: typeof fineCarFn
  readonly hands: typeof handsFn
  readonly carried: typeof carriedFn
  readonly block: typeof blockFn
  readonly beforeEye: typeof beforeEyeFn
  readonly thing: typeof thingFn
  readonly restedRows: typeof restedRowsFn
  readonly rowsOf: typeof rowsOfFn
  readonly fineRows: typeof fineRowsFn
  readonly ball: typeof ballFn
  readonly stream: typeof streamFn
  readonly compat: CompatHarness
}

type Stats<P extends { stats(): unknown }> = ReturnType<P['stats']> | null

/** A render pass a check switches, reads and times (`engine.froxelFog`, `engine.volClouds`). */
interface PassSwitch<S> { enabled: boolean; readonly active: boolean; stats: () => S }

/** What the tools put on `globalThis.engine` for checks and Studio: `satisfies` below holds the values to it, and
 *  scripts/typescript/page-globals.ts gives it to the scripts that run in the page. */
export interface ToolsSurface {
  readonly pose: ToolsApiDeps['pose']
  readonly input: Input
  readonly hud: Hud
  readonly things: Things
  readonly asker: Asker
  readonly ask: Asker['ask']
  readonly wish: Making
  readonly gathering: Gather
  readonly wand: Wand
  readonly view: ToolsApiDeps['view']
  readonly alive: Living
  readonly stunts: Stunts
  readonly car: ToolsApiDeps['car']
  readonly fineCar: ToolsApiDeps['fineCar']
  readonly me: Me
  readonly tempo: ToolsApiDeps['tempo']
  readonly folk: People
  readonly folkClock: ToolsApiDeps['folkClock']
  readonly fell: ToolsApiDeps['fell']
  readonly debris: Crumbs
  readonly smoke: Puffs
  readonly off: Set<string>
  readonly laps: Record<string, number>
  readonly graphics: EngineGraphicsApi
  feet: (x: number, z: number) => number
  top: (x: number, z: number) => number
  kind: (x: number, y: number, z: number) => number
  ground: (x: number, z: number) => number
  set: (at: [number, number, number], radius: number, kind: number) => void
  paced: (withFlags?: number, withPeople?: boolean, withWand?: boolean, withPieces?: boolean, withPasses?: boolean, withUnder?: boolean) => Promise<number>
  burst: (n?: number) => Promise<{ frames: number; ms: number; cpuMs: number; lost: string | null }>
  steps: (withFlags?: number) => Promise<{ mean: number; most: number }>
  stepsBy: (asDrawn?: boolean, withFlags?: number) => Promise<{ size: [number, number]; asDrawn: boolean; mean: number; p95: number; most: number }>
  marchShot: (against?: Uint8Array, mirrors?: boolean) => Promise<{ bytes: Uint8Array; differ: number; most: number }>
  quiet: () => Promise<number>
  blast: (radius?: number, spark?: boolean) => Promise<unknown>
  strike: (at: readonly [number, number, number], radius?: number, spark?: boolean) => void
  ignite: (radius?: number) => Promise<unknown>
  pick: (right?: number, up?: number, plain?: boolean) => ReturnType<Marcher['pick']>
  pickTool: (i: number) => void
  say: (text: string) => void
  readonly tool: string
  readonly burning: number
  readonly others: number
  readonly dropping: number
  readonly bodies: number
  readonly settling: boolean
  readonly gpuMs: number
  readonly totalGpuMs: number
  readonly gpuPassMs: GpuPassBreakdown
  readonly cpuMs: number
  readonly frameMs: number
  readonly frames: number
  hour: number | null
  rain: number
  resting: boolean
  scale: number
  flags: number
  readonly governor: Pick<Governor, 'role' | 'scale' | 'floor' | 'shed' | 'clocked' | 'whole' | 'paceMs' | 'lockMs' | 'lockChanges' | 'visits' | 'given' | 'grow' | 'changes' | 'lateShare' | 'costPerScale2' | 'fixedMs' | 'range'> & {
    steps: readonly QualityStep[]
    heldFps: number
    cost: ReturnType<FrameCost['state']> | null
    readonly costTrace: ReturnType<FrameCost['trace']> | null
    readonly feed: { fields: typeof GOVERNOR_FEED_FIELDS; rows: ReturnType<PacingFeature['feed']['rows']> }
  }
  readonly taa: { enabled: boolean; sharpness: number; reset: () => void; stats: () => Stats<TaaPass>; readonly ms: number }
  readonly upscaler: {
    readonly modes: typeof UPSCALE_MODES
    readonly presets: typeof UPSCALE_PRESETS
    mode: UpscaleMode
    preset: UpscalePreset | 'custom'
    sharpness: number
    readonly phaseCount: number
    readonly ms: number
    reset: () => void
    stats: () => Stats<TaaPass>
  }
  readonly dynShadows: PassSwitch<Stats<DynamicShadows>> & { readonly ms: number }
  readonly skyLut: PassSwitch<Stats<SkyLut>> & { invalidate: () => void }
  readonly style: {
    readonly sky: SkyControls
    readonly fadeRange: { lo: number; hi: number }
    setSky: (patch: Partial<SkyControls>) => SkyControls
    resetSky: () => SkyControls
  }
  readonly envProbe: { stats: () => Marcher['envProbeStats']; invalidate: () => void; setSize: (size: number) => void }
  readonly volClouds: PassSwitch<Stats<VolumetricClouds>> & { reset: () => void; readonly ms: number }
  readonly froxelFog: PassSwitch<Stats<FroxelFogPass>> & { reset: () => void; readonly ms: number }
  readonly gi: PassSwitch<Stats<VoxelGIPass>> & { readonly ms: number; readonly cascadeMs: number; readonly traceMs: number; readonly svgfMs: number; readonly resets: number; reset: () => void }
  readonly restir: PassSwitch<Stats<RestirDIPass>> & { readonly lights: number; readonly resets: number; reset: () => void }
  readonly held: { readonly shown: { id: string; pos: Piece['pos']; rot: Piece['rot']; cell: number } | null }
}


export interface ToolsApiController {
  readonly tools: readonly ToolEntry[]
  readonly tool: number
  experimentalTools: boolean
  pickTool(i: number): void
  readonly grip: Hands
  readonly magic: ReturnType<typeof import('../../../../../engine/page/spells.ts').caster> | null
  readonly playHooks: PlayHooks
  recore(url: string): Promise<number>
  setEnvProbeSize(size: number): Promise<EnvProbeSize | null>
  taken(edit: Edit): boolean | Promise<boolean>
  /** Rebinds wand actions (`powers`/`oncast`) and GPU pass refs onto the replacement device after `device.lost` recovery (#1495). */
  rebindGpu(next: {
    readonly gpu: Gpu
    readonly device: GPUDevice
    readonly world: World
    readonly march: Marcher
    readonly blit: GlowPass
    readonly farModel: Far
    readonly marine: Fog | null
    readonly falling: Pieces | null
    readonly folk: People | null
    readonly staff: Wand | null
    readonly debris: Crumbs | null
    readonly smoke: Puffs | null
    readonly water: Flowing | null
    readonly carWheels: Wheels | null
  }): void
}

/** Reload the page, sector workers and foot shadow together. Loose bodies stay in the mover. */
export function createRecore(deps: Pick<ToolsApiDeps,
  'getInner' | 'getNeighborhood' | 'swapInner' | 'getShadowCoreReverted' | 'applyMainBudget' | 'nearMain' | 'world' | 'getPodiumActive' | 'getAhead' |
  'setRecoreState' | 'getShadow' | 'getShadowAge' | 'pose' | 'me' | 'controls' | 'march'
> & { readonly getWorld?: () => World; readonly getMarch?: () => Marcher }, stream = STREAM, manualTimeoutMs = 12_000) {
  const { getInner, swapInner, applyMainBudget, nearMain, getPodiumActive, getAhead,
    setRecoreState, getShadow, getShadowAge, pose, me, controls } = deps
  const currentWorld = () => deps.getWorld ? deps.getWorld() : deps.world
  const currentMarch = () => deps.getMarch ? deps.getMarch() : deps.march
  let latest: AbortController | undefined, manual: AbortController | undefined, installed = bootCoreURL
  const superseded = () => new Error('Core reload superseded')
  // A Studio attempt is provisional. A failed attempt leaves the realm's
  // candidate and receipt intact. A later realm announcement owns both.
  return async (url: string, onRetry?: () => void, streamSignal?: AbortSignal) => {
    streamSignal?.throwIfAborted()
    const request = new AbortController()
    manual?.abort(superseded())
    if (streamSignal) {
      latest?.abort(superseded())
      latest = request
      manual = undefined
    } else manual = request
    // Wake a waiting realm only once the manual candidate has been released.
    const timeout = streamSignal ? undefined : new AbortController()
    const signal = AbortSignal.any([request.signal, streamSignal ?? timeout!.signal])
    const deadline = timeout && setTimeout(() => timeout.abort(new Error('Studio core reload timed out')), manualTimeoutMs)
    try {
      return await install(url, request, signal, onRetry, !!streamSignal)
    } finally {
      clearTimeout(deadline)
      if (latest === request) latest = undefined
      if (manual === request) manual = undefined
      request.abort()
    }
  }

  async function install(url: string, request: AbortController, signal: AbortSignal, onRetry: (() => void) | undefined, realm: boolean) {
    const began = performance.now()
    const startWorld = currentWorld()
    const checkCurrent = () => {
      signal.throwIfAborted()
      if (realm ? request !== latest : request !== manual) throw superseded()
      if (currentWorld() !== startWorld) throw superseded()
    }
    // A matching join notification confirms boot without remaking the world.
    // Manual reloads and recovery from a failed worker still replace the core.
    if (realm && url === installed && !startWorld.coreReverted && !deps.getShadowCoreReverted()) return 0
    if (startWorld.options.pagedCore) throw new Error('Reload the page to replace the paged world core')
    // In a shared world the server owns the edits, and swaps no core under a bound release itself (serve.mjs). The page
    // follows it, and then names no release for a snapshot (bay.ts `buildingRelease`).
    const kept = realm ? undefined : keepsCore()
    if (kept) { await untilCancelled(kept, signal); checkCurrent() }
    const mod = await untilCancelled(compileCore(url), signal)
    checkCurrent()
    const next = await open<Core>(url, { module: mod, signal })
    try {
      checkCurrent()
      // The solo mover stays on its boot module. Never leave grouped
      // shells resident on just the page when Studio rolls back the core.
      if (startWorld.onRetireWalkIns && !supportsDisplayCuts(next)) throw new Error('This core cannot retire streamed shop edits')
      applyMainBudget(next)
      if (stream) {
        // Only realm notifications retry. Reuse the unpublished core and follow
        // the player, who can keep moving on the old build during a tile outage.
        const target = () => {
          const ahead = getAhead()
          return [Math.round(ahead ? ahead[0] : pose.x * M), Math.round(ahead ? ahead[2] : pose.z * M)]
        }
        let delay = 500
        for (;;) {
          const [bx, bz] = target()
          const ready = await untilCancelled(nearMain(next, bx, bz), signal)
          checkCurrent()
          if (ready) {
            // Wait for a provisional replacement before publishing, then
            // check the eye again in case the player moved in the meantime.
            if (realm && manual) {
              await untilCancelled(new Promise<void>(r => manual!.signal.addEventListener('abort', () => r(), { once: true })), signal)
              checkCurrent()
              continue
            }
            // The previous core fielded any movement while these tiles loaded.
            const [x, z] = target()
            if (x !== bx || z !== bz) continue
            break
          }
          if (!onRetry) throw new Error('Core reload could not load nearby tiles')
          if (delay === 500) onRetry()
          await new Promise<void>(resolve => {
            const timer = setTimeout(finish, delay)
            function finish() {
              clearTimeout(timer)
              signal.removeEventListener('abort', finish)
              resolve()
            }
            signal.addEventListener('abort', finish, { once: true })
            if (signal.aborted) finish()
          })
          checkCurrent()
          delay = Math.min(15_000, delay * 2)
        }
      }
      // The live core kept receiving edits while this one was loading.
      checkCurrent()
      if (getPodiumActive()) next.world_podium?.(1)
      if (startWorld.options.bricks) next.fine_cells(1)
      for (const edit of startWorld.done()) writeWorldEdit(next, edit)
    } catch (err) {
      dropped(next)
      throw err
    }
    // No await between the last ownership check and notifying all consumers.
    if (!realm) latest?.abort(superseded())
    const prev = getInner()
    swapInner(next)
    runsOn(url)
    dropped(prev)
    useFineCore(next)
    setRecoreState(url, mod)
    startWorld.recore(url, mod)
    const shadow = getShadow()
    if (shadow) {
      const moveCodes = [
        actions.codeOf('moveForward'),
        actions.codeOf('moveLeft'),
        actions.codeOf('moveBack'),
        actions.codeOf('moveRight'),
        actions.codeOf('sprint'),
        'ShiftRight',
      ]
      const on = me.on, held = on ? moveCodes.filter((code) => controls.held(code)) : []
      if (on) me.walk(false)
      shadow.postMessage({ core: url, module: mod } as never)
      shadow.postMessage({ env: { sea: 0, rain: Math.round(currentMarch().rain * 20) / 20 } } satisfies Ask)
      if (stream) shadow.postMessage({ bay: [Math.round(pose.x * M), Math.round(pose.z * M)] } as never)
      for (const batch of replayEdits(startWorld.done())) shadow.postMessage({ ...batch, age: getShadowAge() } satisfies Ask)
      if (on) { me.walk(true); for (const code of held) dispatchEvent(new KeyboardEvent('keydown', { code })) }
    }
    deps.getNeighborhood?.()?.refreshHouseLots(next)
    installed = url
    return performance.now() - began
  }
}

export async function createToolsAndApi(deps: ToolsApiDeps): Promise<ToolsApiController> {
  const {
    query, canvas, core, getShadowCoreReverted,
    budgetTier, hasCompute, folkClock, clocks,
    streaks, pluginDraws, shades, groundUnder, groundSample,
    off, overlayPasses, spent, laps, pacing, engineGraphics,
    getScale, setScale, getFlags, setFlags, getHour, setHour, getFov, getDriveFov,
    getLampPhaseOverride, setLampPhaseOverride, getPaused, setPaused, isMenuPaused,
    getGpuMs, getTotalGpuMs, getGpuPassMs, getFrameCost, getDrawnFrames, getDrawnAt, getWindowMs, getCpuMs, getFrameMs,
    getTaaEnabled, getTaaSharpness, getTaaPass, getTaaMs,
    getUpscaleMode, setUpscaleMode, setUpscaleSharpness, currentUpscalePreset, setUpscalePreset, resetTaa,
    getGtaoMs, getClusterLightsEnabled, setClusterLightsEnabled, ensureClusterLights, getLastClusterActive, getClusterLightsMs,
    getDynShadowsEnabled, setDynShadowsEnabled, getDynShadows, ensureDynShadows, getLastDynShadowActive, getDynShadowsMs,
    getSkyLutEnabled, setSkyLutEnabled, getSkyLut, ensureSkyLut, getLastSkyLutActive,
    getVolCloudsEnabled, setVolCloudsEnabled, getVolClouds, ensureVolClouds, resetVolumetrics, getLastVolCloudsActive, setVolCloudsNeedsReset, getVolCloudsMs,
    getFroxelFogEnabled, setFroxelFogEnabled, getFroxelFog, ensureFroxelFog, getLastFroxelFogActive, setFroxelFogNeedsReset, getFroxelFogMs,
    getGiOverride, setGiOverride, getActiveFeatures, getGiPass, ensureGiPass, resetGi, getLastGiActive, getGiMs, getGiCascadeMs, getGiTraceMs, getGiSvgfMs,
    getRestirOverride, setRestirOverride, getRestirPass, ensureRestirPass, resetRestir, getLastRestirActive, getPillars,
    pose, view, baseAimForward, controls, own, over, alive, me, stuntHud, gathering, made,
    wishes, wish, ghost, makesHere, makingSeam, far, joined, arrival, others, takenOff,
    tempo, moving, fell, leaning, loose, getLyingCount, getLying, getPuttingCount, getBodies, getBurning, getRunning, getWaiting,
    getResetInProgress, blockIfShielded, mover, afterDissolve,
    getCombat, getCleave, getEars, getTelemetry,
    setWeaponEquipTool, setWeaponHeldFor, setTimeKey,
    blast, ignite, strike, make, put, change, burst, shoot, cut, place,
    registerRegion, detachRegion, registerBreakaway, checkBrickStructure,
    wheelVehicles, drawAhead, fallOn, stepSpells, stepFight, drawSpells, combatOptics, cycleThermalOptic, syncWeapon, worldPace,
    shade, car, fineCar, hands, carried, block, beforeEye, thing, restedRows, rowsOf, fineRows, ball, stream,
  } = deps
  let { gpu, device, world, march, blit, farModel, marine, falling, folk, staff, debris, smoke, water, carWheels } = deps

  // ── Tools ───────────────────────────────────────────────────────────────
  // Where each stands on the weapon wheel, and which wait behind the Experimental switch: engine/page/weapon-roster.ts.
  let experimentalTools = loadExperimentalTools()
  let toldLocalWeapon = false
  const noteLocalWeapon = (weapon: ToolName | null) => {
    if (!far || toldLocalWeapon || !weapon || !LOCAL_ONLY_WEAPONS.has(weapon)) return
    toldLocalWeapon = true
    over.notice('The rope does not hold in a shared city yet.', 4500)
  }
  /** A weapon used once (a tap, a check): pressed and let go. */
  const fire = () => {
    const combat = getCombat()
    noteLocalWeapon(combat?.tool ?? null)
    const v = view(), aim = baseAimForward()
    combat?.primary(v.eye, aim, true)
    combat?.primary(v.eye, aim, false)
    return null
  }
  const castFireball = () => {
    const v = view()
    void march.pick(v).then(async (hit) => {
      if (!hit) { over.notice('Aim at something first'); return }
      const { mod } = await ensureSpellsMod()
      const to: [number, number, number] = [v.eye[0] + v.forward[0] * hit.t, v.eye[1] + v.forward[1] * hit.t, v.eye[2] + v.forward[2] * hit.t]
      spell(mod.LIBRARY[0], { how: 'point', at: to, cell: null, normal: [0, 1, 0] })
    })
    return null
  }
  // The core itself, not the page's narrowed view of it: `make` tells the mover and everyone else.
  const drilling = drill(() => deps.getInner() as unknown as DigCore, make)
  const dig = async () => {
    if (getResetInProgress()) return null
    const v = view(), hit = await march.pick(v)
    if (!hit || getResetInProgress()) return null
    const dug = drilling.dig(v.eye, v.forward, hit.t)
    if (!dug) { over.notice('Nothing to dig here'); return null }
    over.notice(dug.gave)
    return { at: dug.at, ...hit }
  }
  const tools: ToolEntry[] = [
    { name: '6.7 Pistol', use: fire },
    { name: 'Deagle .50', use: fire },
    { name: 'Mac-10', use: fire },
    { name: 'AK47', use: fire },
    { name: 'AWP', use: fire },
    { name: 'Lightsaber', use: fire },
    { name: 'Rocket', use: fire },
    { name: 'Laser', use: fire },
    { name: 'Charge', use: () => blast(12) },
    { name: 'Big charge', use: () => blast(32) },
    { name: 'Fireball', use: castFireball },
    { name: 'Cleave', use: () => { getCleave()?.tap(); return null } },
    { name: 'Torch', use: () => ignite(4) },
    { name: GOLDEN_RPG, use: fire },
    { name: 'Drill', use: dig },
  ]
  /** While a weapon is in hand the picture's button is its: held, full-auto firearms & lasers fire continuously, R reloads, and holding aim gives zoom the wheel. */
  const fighting: Mode = {
    name: 'fighting',
    // Drawing or holstering mid-walk keeps W down (#1330). The trigger and zoom are let go by pickTool.
    keepHeld: true,
    pointerDown: () => { const combat = getCombat(); noteLocalWeapon(combat?.tool ?? null); const v = view(); combat?.primary(v.eye, baseAimForward(), true); return true },
    pointerUp: () => { const v = view(); getCombat()?.primary(v.eye, baseAimForward(), false); return true },
    rightDown: () => getCombat()?.setAim(true) ?? false,
    rightUp: () => getCombat()?.setAim(false),
    zoom: (direction) => getCombat()?.zoomBy(direction) ?? false,
    rightClick: () => { getCombat()?.secondary(view().eye, baseAimForward()); return true },
    key: (code) => {
      const combat = getCombat()
      if (actions.matches('reload', code) && combat?.tool && FIREARM_TOOLS.has(combat.tool)) {
        combat.reload()
        return true
      }
      if (actions.matches('thermalOptic', code) && combat?.tool && FIREARM_TOOLS.has(combat.tool)) {
        cycleThermalOptic?.()
        return true
      }
      return false
    },
    wheel: (deltaY) => { const combat = getCombat(); if (combat?.tool !== 'grapple') return false; combat.reel(deltaY < 0 ? 1 : -1); return true },
    use: () => { fire(); return true },
  }
  let tool = 0, putCleaveAway: (() => void) | null = null, putWeaponAway: (() => void) | null = null
  const bar = over.tools(tools.map((t) => t.name), (i) => pickTool(i))
  const pickTool = (i: number) => {
    tool = i; bar.picked(i)
    const name = tools[i]?.name ?? ''
    const cleave = getCleave()
    // The Cleave's gesture is the picture's while it is in hand; put away, whatever was begun comes to nothing.
    if (name === 'Cleave' && cleave) { putCleaveAway ??= controls.push(cleave.mode()) } else { cleave?.cancel(); putCleaveAway?.(); putCleaveAway = null }
    const weapon = FIGHTS[name] ?? null
    noteLocalWeapon(weapon)
    const combat = getCombat()
    combat?.select(weapon)
    if (!weapon) { setWeaponEquipTool(null); setWeaponHeldFor(0); me.weapon = null }
    if (weapon && combat) { putWeaponAway ??= controls.push(fighting) } else { putWeaponAway?.(); putWeaponAway = null }
  }
  pickTool(tool)
  controls.setHasFirearm?.(() => {
    const c = getCombat()
    return Boolean(c?.tool && FIREARM_TOOLS.has(c.tool))
  })
  tools.forEach((t, i) => { if (i < TOOL_HOTKEYS.length) own.keys.set(TOOL_HOTKEYS[i], () => { if (offered(t.name, experimentalTools, unlocked)) pickTool(i) }) })
  // Time (#226): T with nothing in the hands to throw (hands.ts has it then). Tapped it stops, held it winds back.
  own.actionKey = (code) => {
    if (actions.matches('ignite', code)) { void ignite(); return true }
    if (actions.matches('rewind', code)) { setTimeKey(true); return true }
    return false
  }
  own.use = () => {
    const entry = tools[tool]
    if (!entry) return false
    const { name, use } = entry
    void Promise.resolve(use()).then((hit) => {
      getTelemetry()?.event('tool', { name, ...(hit && typeof hit === 'object' ? { at: (hit as { at?: number[] }).at, material: (hit as { material?: number }).material } : {}) })
      const ears = getEars()
      ears?.used(name, hit as Parameters<NonNullable<typeof ears>['used']>[1])
    })
    return true
  }

  /** What is ahead when the head is turned a little (radians right and up) from where it looks: for the checks. */
  const pick = async (right = 0, up = 0, plain = false) => {
    pose.yaw += right; pose.pitch += up
    const v = view()
    pose.yaw -= right; pose.pitch -= up
    return march.pick(v, plain)
  }

  /**
   * How many steps the rays of a picture from here take (with the flags given): the mean for a pixel and the most. Time on the GPU is steps times what a step costs: this says which
   * of the two a change moved. For the bench and for finding what is slow.
   */
  const steps = async (withFlags = getFlags()) => {
    // At the size the page draws at: what is drawn as one block goes by how big a pixel is.
    const size: [number, number] = [canvas.width, canvas.height], v = view(), row = Math.ceil((size[0] * 4) / 256) * 256
    const to = offscreen(gpu, size, 'rgba8unorm'), read = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const encoder = device.createCommandEncoder()
    setPaused(true)
    march.draw(encoder, to, v, (withFlags & ~HEAT) | COUNT, 0)
    encoder.copyTextureToBuffer({ texture: to.texture }, { buffer: read, bytesPerRow: row }, size)
    device.queue.submit([encoder.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const bytes = new Uint8Array(read.getMappedRange().slice(0))
    read.unmap(); read.destroy(); to.destroy()
    setPaused(false)
    let sum = 0, most = 0
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = y * row + x * 4
      const n = bytes[i] + bytes[i + 1] * 256; sum += n; most = Math.max(most, n)
    }
    return { mean: sum / (size[0] * size[1]), most }
  }

  /**
   * Debug (#704): the rays of the picture from here counted as a frame traces them (`march.countAsDrawn`: the beam's
   * head start, the sparse visibility's flat fill, the look through glass), at the size the march draws at, and sorted
   * by how far off what each met is. `filled` is the share of pixels the flat fill answered without a ray (they count
   * one step); `stepShare` is a band's share of every step taken, which is where the trace's time goes. `asDrawn`
   * false counts one plain ray a pixel, as `steps` does. A still view only: it draws two pictures of its own.
   */
  const stepsBy = async (asDrawn = true, withFlags = getFlags()) => {
    const scale = getScale()
    const size: [number, number] = [Math.max(32, Math.round(canvas.width * scale)), Math.max(32, Math.round(canvas.height * scale))], v = view(), row = Math.ceil((size[0] * 4) / 256) * 256
    const shot = async (f: number) => {
      const to = offscreen(gpu, size, 'rgba8unorm'), read = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const encoder = device.createCommandEncoder()
      march.draw(encoder, to, v, f, 0)
      encoder.copyTextureToBuffer({ texture: to.texture }, { buffer: read, bytesPerRow: row }, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const bytes = new Uint8Array(read.getMappedRange().slice(0))
      read.unmap(); read.destroy(); to.destroy()
      return bytes
    }
    setPaused(true)
    let counts: Uint8Array, picks: Uint8Array
    try {
      march.countAsDrawn = asDrawn
      counts = await shot((withFlags & ~(HEAT | PICK)) | COUNT)
      march.countAsDrawn = false
      picks = await shot((withFlags & ~(HEAT | COUNT)) | PICK)
    } finally { march.countAsDrawn = false; setPaused(false) }
    // Bands by distance, metres (a cell is 10 cm; a pick's distance is in eighths of a cell): the last is the sky.
    const ENDS = [10, 30, 100, 300, 1000, Infinity], bands = [...ENDS, -1].map((to) => ({ to, pixels: 0, steps: 0, filled: 0 }))
    const hist = new Uint32Array(1025)
    let sum = 0, most = 0, filled = 0
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = y * row + x * 4, n = counts[i] + counts[i + 1] * 256
      const pick = (picks[i] | (picks[i + 1] << 8) | (picks[i + 2] << 16) | (picks[i + 3] << 24)) >>> 0
      const m = (pick & 0xfffff) / 80
      const band = bands[pick === 0 ? ENDS.length : ENDS.findIndex((end) => m < end)]
      band.pixels++; band.steps += n; sum += n; most = Math.max(most, n); hist[Math.min(n, 1024)]++
      if (n === 1) { band.filled++; filled++ }
    }
    const all = size[0] * size[1]
    let seen = 0, p95 = 0
    for (let n = 0; n <= 1024 && seen < all * 0.95; n++) { seen += hist[n]; p95 = n }
    const r = (x: number) => Math.round(x * 1000) / 1000
    return { size, asDrawn, mean: r(sum / all), p95, most, filled: r(filled / all), bands: bands.map((b) => ({ to: b.to < 0 ? 'sky' : b.to, share: r(b.pixels / all), mean: r(b.pixels ? b.steps / b.pixels : 0), stepShare: r(sum ? b.steps / sum : 0), filled: r(b.pixels ? b.filled / b.pixels : 0) })) }
  }

  /**
   * Debug (#704, test/march-cuts.mjs): the march alone from here, one picture of 640 x 360 with shadows and no mirrors,
   * no jitter, no local lights and none of a frame's histories (GTAO starts afresh; one full-size ray a pixel, not the
   * sparse fill, so two shots trace alike whatever has compiled), as bytes. Hold the sun's tiles still meanwhile
   * (`engine.off.add('sun')`): a tile drawn again between two shots moves a shadow's edge. With a shot taken before, how the two differ: the share
   * of pixels with any channel more than 2 in 255 apart, and the most any is apart. A cut that changes what a frame
   * costs and not what it shows is held to this. With `mirrors` the glass and the traced reflections are in it,
   * whose noise moves from shot to shot: two such shots of one view differ a little, and say by how much.
   */
  const marchShot = async (against?: Uint8Array, mirrors = false) => {
    const size: [number, number] = [640, 360], v = view(), row = Math.ceil((size[0] * 4) / 256) * 256, sparse = march.sparseVis
    const shot = async () => {
      const hdr = offscreen(gpu, size, gpu.sceneFormat), ldr = offscreen(gpu, size, gpu.format)
      const read = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const encoder = device.createCommandEncoder()
      // (No local lights: a passing car's headlamps would make two shots of one view two pictures.)
      march.draw(encoder, hdr, v, SHADOWS | (mirrors ? MIRRORS : 0), 0, undefined, undefined, undefined, { resetHistory: true, skipLocalLights: true })
      blit(encoder, hdr, ldr.color, 0, 0, [1, 0], 0)
      encoder.copyTextureToBuffer({ texture: ldr.texture }, { buffer: read, bytesPerRow: row }, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const bytes = new Uint8Array(read.getMappedRange().slice(0))
      read.unmap(); read.destroy(); ldr.destroy(); hdr.destroy()
      return bytes
    }
    setPaused(true)
    let bytes: Uint8Array
    try {
      march.sparseVis = false
      bytes = await shot()
      // (A shading variant still compiling is stood in for by another: wait for the one meant.)
      for (let tries = 0; tries < 60 && (!march.shadeDrawn.wanted || !march.glassReady); tries++) { await new Promise((done) => setTimeout(done, 100)); bytes = await shot() }
    } finally { march.sparseVis = sparse; setPaused(false) }
    if (!against) return { bytes, differ: 0, most: 0 }
    let differ = 0, most = 0
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = y * row + x * 4, d = Math.max(Math.abs(bytes[i] - against[i]), Math.abs(bytes[i + 1] - against[i + 1]), Math.abs(bytes[i + 2] - against[i + 2]))
      if (d > 2) differ++
      most = Math.max(most, d)
    }
    return { bytes, differ: differ / (size[0] * size[1]), most }
  }

  /**
   * How much of the picture from here differs between shadows from the sun's maps and shadows traced: the share
   * of pixels (of a small picture) that differ by more than a tenth of the range in any colour. For the checks.
   */
  const shadowsDiffer = async () => {
    const size: [number, number] = [640, 360], v = view(), was = march.maps, row = Math.ceil((size[0] * 4) / 256) * 256
    const shot = async (maps: boolean) => {
      march.maps = maps
      const hdr = offscreen(gpu, size, gpu.sceneFormat), ldr = offscreen(gpu, size, gpu.format)
      const read = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const encoder = device.createCommandEncoder()
      march.draw(encoder, hdr, v, SHADOWS, 0)
      blit(encoder, hdr, ldr.color, 0, 0, [1, 0], 0)
      encoder.copyTextureToBuffer({ texture: ldr.texture }, { buffer: read, bytesPerRow: row }, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const bytes = new Uint8Array(read.getMappedRange().slice(0))
      read.unmap(); read.destroy(); ldr.destroy(); hdr.destroy()
      return bytes
    }
    setPaused(true)
    const a = await shot(true), b = await shot(false)
    setPaused(false)
    march.maps = was
    let differ = 0
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = y * row + x * 4
      if (Math.abs(a[i] - b[i]) > 24 || Math.abs(a[i + 1] - b[i + 1]) > 24 || Math.abs(a[i + 2] - b[i + 2]) > 24) differ++
    }
    return differ / (size[0] * size[1])
  }

  /** The march from here at the device's own pace, ms a frame at the canvas's full size: for comparing two settings fairly. */
  const paced = async (withFlags = getFlags(), withPeople = false, withWand = false, withPieces = false, withPasses = false, withUnder = false) => {
    const to = offscreen(gpu, [canvas.width, canvas.height], gpu.sceneFormat), v = view()
    setPaused(true)
    // With the people in sight drawn over it too, if asked: what they cost the GPU is the difference.
    const p = await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, withFlags, 0); if (withPeople) folk.draw(encoder, target, v, 0); if (withWand) staff.draw(encoder, target, v, 0); if (withUnder) shade.draw(encoder, target, v, shades(), groundUnder, march.day, march.sun.s); if (withPieces) falling.draw(encoder, target, v, march.sun.s, undefined, (withFlags & MIRRORS) !== 0); if (withPasses) pluginDraws.draw(encoder, target, v, 0) }, 100)
    setPaused(false)
    to.destroy()
    return p.ms
  }

  /**
   * The GPU's own time for the march and for the bodies drawn over it, each pass by its own clock, at the canvas's full
   * size: the least and the middle of `times` frames, ms. On a GPU other threads share, the wall clock of `paced` says
   * how busy they are; a pass's own least time says more nearly what the pass costs (#259).
   */
  const passes = async (withFlags = getFlags(), times = 40) => {
    if (!gpu.canTime) return null
    const to = offscreen(gpu, [canvas.width, canvas.height], gpu.sceneFormat), v = view()
    const set = device.createQuerySet({ type: 'timestamp', count: 4 }), resolved = device.createBuffer({ size: 32, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }), read = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const march_: number[] = [], bodies_: number[] = []
    setPaused(true)
    for (let i = 0; i < times; i++) {
      const encoder = device.createCommandEncoder()
      march.draw(encoder, to, v, withFlags, 0, { querySet: set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 })
      falling.draw(encoder, to, v, march.sun.s, { querySet: set, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 }, (withFlags & MIRRORS) !== 0)
      encoder.resolveQuerySet(set, 0, 4, resolved, 0)
      encoder.copyBufferToBuffer(resolved, 0, read, 0, 32)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const [a, b, c, d] = new BigUint64Array(read.getMappedRange().slice(0))
      read.unmap()
      march_.push(Number(b - a) / 1e6)
      if (falling.count) bodies_.push(Number(d - c) / 1e6)
    }
    setPaused(false)
    to.destroy(); set.destroy(); resolved.destroy(); read.destroy()
    const sum = (xs: number[]) => { const s = [...xs].sort((x, y) => x - y); return s.length ? { least: s[0], middle: s[s.length >> 1] } : null }
    return { march: sum(march_), bodies: sum(bodies_) }
  }

  /**
   * A fixed piece of work that is none of the engine's (four layers of lit pixels at the canvas's size) at the device's
   * own pace, ms a frame: how busy the GPU is with other things, so that a timing taken beside it can be trusted or not.
   */
  let filler: ReturnType<typeof import('../../../../../engine/probe/fill.ts').fill> | null = null
  const quiet = async () => {
    const { fill } = await import('../../../../../engine/probe/fill.ts')
    const to = offscreen(gpu, [canvas.width, canvas.height]), draw = (await (filler ??= fill(gpu))).draw(4)
    setPaused(true)
    const p = await pace(gpu, to, draw, 60)
    setPaused(false)
    to.destroy()
    return p.ms
  }

  // ── Spells (#246) ───────────────────────────────────────────────────────
  // A known spell is done at once from the kept library (spells.ts). Loaded lazily on first use in SF realms,
  // or eagerly in synthetic city / dev sessions so `engine.magic` and `engine.spell()` are synchronous.
  let spellsMod: typeof import('../../../../../engine/page/spells.ts') | null = null
  let magic: ReturnType<typeof import('../../../../../engine/page/spells.ts').caster> | null = null
  let inHand: Spell | null = null
  const ensureSpellsMod = async () => {
    if (spellsMod && magic) return { mod: spellsMod, magic }
    const mod = await import('../../../../../engine/page/spells.ts')
    spellsMod = mod
    if (!magic) {
      magic = mod.caster({
        kind: staff.kind, feet: (x, z) => core.feet_at(x, z), make, strike,
        light: (at, radius) => { if (getResetInProgress() || blockIfShielded()) return; mover.postMessage({ ignite: at, radius, tick: 0 } satisfies Ask) },
        ball: smoke.ball, flash: smoke.glint,
      })
      inHand ??= mod.LIBRARY[0]
      casts()
    }
    return { mod, magic }
  }
  // What a realm's rules offer to do (hands.ts): keys and buttons, and the aimed ones entries of the wand's wheel
  // beside the spell in hand.
  const grip = hands(far, controls, over, () => { const v = view(); return { from: v.eye, to: v.forward } }, made, async () => {
    // The first cell the eye meets: the marcher says how far, and the cell is a little past that along the look.
    const v = view(), hit = await march.pick(v)
    if (!hit) return null
    const cell = v.eye.map((e, a) => Math.floor(e + v.forward[a] * (hit.t + 0.3))) as [number, number, number]
    // How far off it is, is from the person: on foot the eye may be three metres behind them, and what lay at their feet was out of reach (#366).
    const feet = me.on ? me.feet?.at : null
    return { cell, far: feet ? Math.hypot(cell[0] - feet[0], cell[1] - (feet[1] + 10), cell[2] - feet[2]) : hit.t }
  })
  const casts = () => { staff.powers = [{ name: inHand?.name ?? 'Fireball' }, ...grip.offered.filter((o) => o.aim).map((o) => ({ name: o.word, offer: o }))] }
  grip.onchange = casts
  if (!LOCAL) await ensureSpellsMod()
  else void behind('spell tools', afterDissolve.then(() => ensureSpellsMod()))
  /** Casts a spell at a target, and says why not if it could not be. */
  const spell = (which: Spell, target: Aim | null) => { if (!magic) return 'spells loading'; const why = magic.cast(which, target, view()); if (why) over.notice(why); return why }
  const bindStaffHandlers = (s: Wand) => {
    casts()
    s.oncast = (target) => {
      const offer = (s.powers[s.power] as { offer?: (typeof grip.offered)[number] } | undefined)?.offer
      if (!offer) {
        if (inHand && magic) spell(inHand, target)
        else void ensureSpellsMod().then(({ mod }) => { inHand ??= mod.LIBRARY[0]; spell(inHand, target) })
        return
      }
      grip.do(offer)
      if (offer.hold) grip.do(offer, 'up')
    }
  }
  bindStaffHandlers(staff)
  // Words alone that call a known spell are taken before they are a wish; anything else is the making lane's wish.
  over.line.take((ask, dry) => {
    if (!staff.held) return false
    const called = ask.wish && !ask.picture && !ask.link && spellsMod ? spellsMod.known(ask.wish) : null
    if (!called || dry) return !!called
    inHand = called
    casts()
    staff.power = 0
    staff.cast()
    return true
  }, 'Cast')

  /** Rebuilds the env-probe cubemap at 64, 128 or 256 px a face (#584); rejects anything else. */
  const setEnvProbeSize = (size: number): Promise<EnvProbeSize | null> => {
    const n = Number(size)
    if (!isEnvProbeSize(n)) return Promise.reject(new Error(`setEnvProbeSize: size must be 64, 128 or 256 (got ${String(size)})`))
    return march.setEnvProbeSize(n)
  }

  // Expose tools & diagnostic properties on the single compatibility harness facade (never overwriting `globalThis.engine`
  // or clobbering the live `world`/`gpu`/`march`/`shaders` getters defined by `compat-harness`).
  deps.compat.define({
      pose, input: controls, hud: over, things: made, asker: wishes, ask: wishes.ask, wish, gathering, wand: staff, view, alive, stunts: stuntHud, car, fineCar, me, tempo, shots: streaks, wheels: carWheels,
      feet: (x: number, z: number) => core.feet_at(x, z),
      /** What the ground's top is made of at a column, by the land's rule (cells). */
      top: (x: number, z: number) => core.top_at(Math.round(x), Math.round(z)),
      /** What a cell is made of as this page has it (0: nothing), for the checks: whether the eye is in something. */
      /** What the hands fired in a shared world, as told to it (fired.ts). */
      fired: far?.shots.stats ?? null,
      kind: (x: number, y: number, z: number) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)),
      folk, folkClock,
      /** What the picture's own motion is counted from (`started`, page ms: clouds, wind) the world's clock (`sim`), and whether the solver's worker has yet to answer (`solving`), for a take made again to the instant (sf/loading-postcards.mjs). */
      clocks,
      paced, burst, steps, stepsBy, marchShot, quiet, blast, strike, ignite, shoot, cut, place,
      registerRegion, detachRegion, registerBreakaway, checkBrickStructure,
      set: (at: [number, number, number], radius: number, kind: number) => make(ball(at[0], at[1], at[2], radius, kind), at),
      pickTool,
      /** The tools' names, at the places `pickTool` takes. */
      getTools: () => tools.map((t) => t.name),
      get tool() { return tools[tool]?.name ?? 'Holstered' },
      ground: (x: number, z: number) => core.ground_at(Math.round(x * M), Math.round(z * M)) / M,
      pick, debris, smoke,
      get burning() { return getBurning() },
      get flowing() { return getRunning() },
      water,
      get others() { return others?.count ?? 0 },
      /** Everyone else in this shared world, as they are shown now (presence.ts `Here`). */
      folkHere: () => others?.everyone() ?? [],
      say: (text: string) => others?.say(text),
      shadowsDiffer, fell,
      get dropping() { return loose() + getLyingCount() + getPuttingCount() },
      get bodies() { return getBodies() },
      get leaning() { return leaning() },
      get hour() { return getHour() },
      set hour(h: number | null) { setHour(h) },
      get rain() { return march.rain },
      set rain(v: number) { march.rain = v },
      get settling() { return getWaiting() > 0 },
      /** Whether the page has stopped drawing (#367): set while another page on the same GPU is being timed (test/paired.mjs). */
      get resting() { return getPaused() },
      set resting(on: boolean) { setPaused(on) },
      get gpuMs() { return getGpuMs() },
      get totalGpuMs() { return getTotalGpuMs() },
      get gpuPassMs() { return getGpuPassMs() },
      get windowMs() { return getWindowMs() },
      get cpuMs() { return getCpuMs() },
      off, overlayPasses, spent, laps,
      get frameMs() { return getFrameMs() },
      get scale() { return getScale() },
      set scale(v: number) { setScale(v); pacing.governor.pin(v) },
      /** The dynamic resolution governor (res-governor.ts): role, scale, shed quality steps, its cost model. */
      get governor() {
        const g = pacing.governor, cost = getFrameCost()
        return {
          role: g.role, scale: g.scale, floor: g.floor, shed: g.shed, steps: QUALITY_STEPS.slice(0, g.shed), clocked: g.clocked, whole: g.whole, paceMs: g.paceMs, lockMs: g.lockMs, lockChanges: g.lockChanges, visits: g.visits, heldFps: pacing.heldFps, given: g.given, grow: g.grow, changes: g.changes, lateShare: g.lateShare, costPerScale2: g.costPerScale2, fixedMs: g.fixedMs, range: g.range,
          /** The frame's whole GPU cost against the frame the mode aims at (gpu-frame-cost.ts), null where passes are not stamped. */
          cost: cost ? cost.state(governorBudgetMs(pacing)) : null,
          /** The last frames, each `[gap, thread's work, wait to present, the passes' GPU time added up]` ms: built only when read (a check keeps it at the run's end). */
          get costTrace() { return cost ? cost.trace() : null },
          /** What the governor was fed, frame by frame, and what it answered (res-governor.ts `createGovernorFeed`): built only when read. */
          get feed() { return { fields: GOVERNOR_FEED_FIELDS, rows: pacing.feed.rows() } },
        }
      },
      /** Frames drawn since the page began: a refresh the pacer let go by is not one. */
      get frames() { return getDrawnFrames() },
      /** The display's time of the last frame drawn, ms: a check reads frame gaps from it. */
      get frameAt() { return getDrawnAt() },
      graphics: engineGraphics,
      get flags() { return getFlags() },
      set flags(v: number) { setFlags(v) },
      taa: {
        get enabled() { return getTaaEnabled() },
        set enabled(v: boolean) { setUpscaleMode(v ? 'tsr' : 'off', false) },
        get sharpness() { return getTaaSharpness() },
        set sharpness(v: number) { setUpscaleSharpness(v, false) },
        reset: resetTaa,
        stats: () => getTaaPass()?.stats() ?? null,
        get ms() { return getTaaMs() },
      },
      upscaler: {
        get modes() { return UPSCALE_MODES },
        get presets() { return UPSCALE_PRESETS },
        get mode() { return getUpscaleMode() },
        set mode(m: UpscaleMode) { setUpscaleMode(m) },
        get preset() { return currentUpscalePreset() },
        set preset(p: UpscalePreset | 'custom') { if (p !== 'custom') setUpscalePreset(p) },
        get sharpness() { return getTaaSharpness() },
        set sharpness(v: number) { setUpscaleSharpness(v) },
        get phaseCount() { const rw = getTaaPass()?.stats().renderSize[0] || Math.max(1, Math.round(canvas.width * getScale())); return jitterPhaseCount(rw, canvas.width) },
        get ms() { return getTaaMs() },
        reset: resetTaa,
        stats: () => getTaaPass()?.stats() ?? null,
      },
      gtao: { stats: () => march.gtaoStats, get ms() { return getGtaoMs() } },
      sunCompute: { stats: () => march.sunComputeStats },
      clusterLights: {
        get enabled() { return getClusterLightsEnabled() },
        set enabled(v: boolean) { const next = !!v && hasCompute; setClusterLightsEnabled(next); if (next && !march.localLights.clustered) ensureClusterLights() },
        get active() { return getLastClusterActive() },
        get count() { return march.localLights.clusterCount },
        stats: () => march.localLights.clustered?.stats() ?? null,
        get ms() { return getClusterLightsMs() },
      },
      dynShadows: {
        get enabled() { return getDynShadowsEnabled() },
        set enabled(v: boolean) { const next = !!v; setDynShadowsEnabled(next); if (next && !getDynShadows()) ensureDynShadows() },
        get active() { return getLastDynShadowActive() },
        stats: () => getDynShadows()?.stats() ?? null,
        get ms() { return getDynShadowsMs() },
      },
      skyLut: {
        get enabled() { return getSkyLutEnabled() },
        set enabled(v: boolean) { const next = !!v && hasCompute; setSkyLutEnabled(next); if (next && !getSkyLut()) ensureSkyLut() },
        get active() { return getLastSkyLutActive() },
        invalidate: () => getSkyLut()?.invalidate(),
        stats: () => getSkyLut()?.stats() ?? null,
      },
      style: {
        get sky() { return getSkyControls() },
        /** Sun heights between which the launch day sky fades in (`{ lo, hi }`, live for sweeps). */
        get fadeRange() { return skyFadeRange },
        setSky: (patch: Partial<SkyControls>) => {
          const prev = getSkyControls()
          const next = setSkyControls(patch)
          if (next.atmoHazeFloor !== prev.atmoHazeFloor || next.rayleighScale !== prev.rayleighScale || next.horizonWhiten !== prev.horizonWhiten) getSkyLut()?.invalidate()
          march.invalidateEnvProbe()
          resetTaa()
          return next
        },
        resetSky: () => {
          const prev = getSkyControls()
          const next = resetSkyControls()
          if (next.atmoHazeFloor !== prev.atmoHazeFloor || next.rayleighScale !== prev.rayleighScale || next.horizonWhiten !== prev.horizonWhiten) getSkyLut()?.invalidate()
          march.invalidateEnvProbe()
          resetTaa()
          return next
        },
      },
      envProbe: { stats: () => march.envProbeStats, invalidate: () => march.invalidateEnvProbe(), setSize: (size: number) => setEnvProbeSize(size) },
      setEnvProbeSize,
      /** Always `field` (the 10 cm crash field, #584; legacy 6-dent mode removed in #1147). */
      setCrashMode,
      /** Draw hero exteriors with their per-pixel paint/trim mask or without it (#584). */
      /** Pins the patrol's strobes to a 4-bit mask (bits 0-1 red, 2-3 blue) or, with null, frees them to the clock; returns the mask in force (#584). */
      setLampPhases: (mask: number | null) => setLampPhaseOverride(mask === null ? null : mask & 15),
      /** The camera a capture was taken with, and the screen it was taken on (#584): the eye, its angles, the lens and the viewport, pixel ratio and canvas that must not change a shot. */
      shotCamera: () => ({ x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw, pitch: pose.pitch, tilt: pose.tilt ? [...pose.tilt] : null, fov: getFov(), driveFov: getDriveFov(), lampPhases: getLampPhaseOverride(), viewport: [innerWidth, innerHeight], dpr: devicePixelRatio || 1, canvas: [canvas.width, canvas.height] }),
      crash: { get settings() { return crashSettings() }, status: crashFieldStatus },
      volClouds: {
        get enabled() { return getVolCloudsEnabled() },
        set enabled(v: boolean) { const next = !!v && hasCompute; setVolCloudsEnabled(next); if (next && !getVolClouds()) ensureVolClouds(); resetVolumetrics() },
        get active() { return getLastVolCloudsActive() },
        reset: () => { setVolCloudsNeedsReset(true); getVolClouds()?.reset() },
        stats: () => getVolClouds()?.stats() ?? null,
        get ms() { return getVolCloudsMs() },
      },
      froxelFog: {
        get enabled() { return getFroxelFogEnabled() },
        set enabled(v: boolean) { const next = !!v && hasCompute; setFroxelFogEnabled(next); if (next && !getFroxelFog()) ensureFroxelFog(); resetVolumetrics() },
        get active() { return getLastFroxelFogActive() },
        reset: () => { setFroxelFogNeedsReset(true); getFroxelFog()?.reset() },
        stats: () => getFroxelFog()?.stats() ?? null,
        get ms() { return getFroxelFogMs() },
      },
      gi: {
        get enabled() { const ov = getGiOverride(); return ov !== null ? ov : (getActiveFeatures().gi && !getActiveFeatures().fastShade) },
        set enabled(v: boolean) { setGiOverride(!!v); if (v && !getGiPass() && hasCompute) ensureGiPass(); resetGi() },
        get active() { return getLastGiActive() },
        get ms() { return getGiMs() },
        get cascadeMs() { return getGiCascadeMs() },
        get traceMs() { return getGiTraceMs() },
        get svgfMs() { return getGiSvgfMs() },
        get resets() { return getGiPass()?.stats().resets ?? 0 },
        reset: resetGi,
        stats: () => getGiPass()?.stats() ?? null,
      },
      restir: {
        get enabled() { const ov = getRestirOverride(); return ov !== null ? ov : (getActiveFeatures().gi && !getActiveFeatures().fastShade && budgetTier !== 'xr') },
        set enabled(v: boolean) { setRestirOverride(!!v); if (v && !getRestirPass() && hasCompute) ensureRestirPass(); resetRestir() },
        get active() { return getLastRestirActive() },
        get lights() { return getLastRestirActive() ? march.localLights.clusterCount : 0 },
        get resets() { return getRestirPass()?.stats().resets ?? 0 },
        reset: resetRestir,
        stats: () => getRestirPass()?.stats() ?? null,
      },
  } satisfies Partial<ToolsSurface> & Record<string, unknown>)
  const engineObj = deps.compat.target
  Object.defineProperty(engineObj, 'ears', { get: () => getEars() })
  Object.defineProperty(engineObj, 'pillars', { get: () => getPillars(), configurable: true, enumerable: true })
  Object.assign(engineObj, {
    captureBuffers: () => { const p = getPillars(); return p ? p.captureBuffers() : Promise.resolve(null) },
  })
  if (joined) Object.assign(engineObj, { lobby: joined.lobby, arrival, refused: far?.refused })
  // In a lobby: whose server this is in the corner, who is here, what it says, the way out (lobbies.ts).
  if (joined) void import('../../../../../engine/page/lobbies.ts').then((l) => l.inside({ master: MASTER!, hud: over, input: controls, door: joined }))
  Object.assign(engineObj, { kept: ghost })
  // The last thing made in this page, taken out again (page/maker.ts; "undo" on the bar does the same).
  if (makesHere) Object.assign(engineObj, { unmake: () => wishes.rule('', { undo: true }), making: makingSeam })
  // A voice for what people say (#264: being tried, off unless asked for): others' words, not this page's own.
  if (far && query.has('voices')) { const shown = far.onsaid; far.onsaid = (v) => { shown?.(v); if (v.by !== far.me) getEars()?.spoke({ ...v, at: others?.where(v.by) ?? v.at }, query.get('voices')) } }
  const recore = createRecore({ ...deps, getWorld: () => world, getMarch: () => march })
  Object.defineProperties(engineObj, Object.getOwnPropertyDescriptors({
    recore,
    get coreReverted() { return world.coreReverted || getShadowCoreReverted() },
  }))
  // The workshop (#264, workshop.ts): what the engine could not do yet, and sending it to a development session.
  if (RULES.models) {
    const { workshop } = await import('../../../../../engine/page/workshop.ts')
    Object.assign(engineObj, { workshop: workshop(over, wishes) })
  }
  // The engine's plugins (#264, plugins.ts): page sides the world says to have, imported as it says so; and what they draw with.
  Object.assign(engineObj, { draws: pluginDraws })
  if (far) {
    const { plugins } = await import('../../../../../engine/page/plugins.ts')
    Object.assign(engineObj, { plugins: plugins(far, recore, {
      changes: workerBuilds,
      read: () => ({ sectors: world.sectorBuild, shadow: workerBuild(deps.getShadow()) }),
    }) })
  }
  // For filming (#2365): the lens the page draws from while one is set, and what makes a prop out of cells.
  Object.assign(engineObj, { film, prop: thing })
  // People (#218): which residents a rule of the world has taken off their rounds.
  Object.assign(engineObj, { takenOff })
  // The wand's spells, on a line of their own (#246).
  Object.defineProperty(engineObj, 'magic', { get: () => magic, configurable: true, enumerable: true })
  Object.assign(engineObj, { hands: grip, spell: (words: string, target: Aim | null = staff.target) => { const s = spellsMod?.known(words); return s ? spell(s, target) : 'not a known spell' } })

  // What this page's person holds, as they see it themselves (#246, held.ts). With a figure of their own in view
  // (the eye behind), the figure carries it as everyone's does. With the eye in the head, or flying as an eye with
  // no body, the thing itself is drawn before the eye: low and to the right, pointing where they look.
  let inView: { id: string; piece: Piece; size: [number, number, number]; grain: number } | null = null
  const ownHold = (v: View) => {
    const h = grip.holding
    if (h?.id !== inView?.id || (h && !me.carry)) {
      inView?.piece.destroy()
      inView = null
      // A thing of finer cells (#372) is carried and seen at its own grain.
      me.carry = h ? carried(h.cells, h.grain ?? 1) : undefined
      if (h) { const b = block(h.cells), born = thing(b.kinds, b.size); born.com = [b.size[0] / 2, b.size[1] / 2, b.size[2] / 2]; inView = { id: h.id, piece: falling.add(born), size: b.size, grain: h.grain ?? 1 } }
    }
    if (!inView) return
    // Behind one's own figure it is in the figure's hand: the thing before the eye is put out of sight (no cell of it has any size).
    const ownView = me.feet !== null && me.view === 'behind'
    Object.assign(inView.piece, ownView ? { cell: 0 } : beforeEye(v, inView.size, inView.grain))
  }
  Object.assign(engineObj, { held: { get shown() { return inView && inView.piece.cell > 0 ? { id: inView.id, pos: inView.piece.pos, rot: inView.piece.rot, cell: inView.piece.cell } : null } } satisfies ToolsSurface['held'] })
  // Wire the live Tier 2 simulation hooks into `frame()`, `updateLocalLights()`, and `startSound()`.
  const playHooks: PlayHooks = {
    alive,
    me,
    stuntHud,
    gathering,
    grip,
    moving,
    getLying,
    shades,
    wheelVehicles,
    groundUnder,
    groundSample,
    drawAhead,
    fallOn,
    stepSpells,
    stepFight,
    drawSpells,
    combatOptics,
    syncWeapon,
    ownHold,
    worldPace,
    getMagic: () => magic,
    getMade: () => made,
    getWishes: () => wishes,
    getFar: () => far,
    getOthers: () => others,
  }

  // A thing of finer cells stood beside the world (#259, fine.ts): cells as base64 of 16-bit kinds, its size, where
  // the middle of its foot is (the world's cells), how many of its cells make one of the world's, a turn about y.
  const fine = (cells: string, size: [number, number, number], at: [number, number, number], per = 4, turn: number | [number, number, number, number] = 0) => {
    const kinds = new Uint16Array(Uint8Array.from(atob(cells), (c) => c.charCodeAt(0)).buffer)
    const piece = falling.add(thing(kinds, size))
    Object.assign(piece, { pos: at, rot: typeof turn === 'number' ? [0, Math.sin(turn / 2), 0, Math.cos(turn / 2)] : turn, cell: 1 / per })
    beside.set(piece, { kinds, size, per })
    return piece
  }
  // The handover (#259, `?bricks=1`): such a thing, where it lies and as it is turned, becomes finer cells of the
  // world, and is no longer drawn beside it. One edit of rows, known to this page's picture only.
  const beside = new Map<object, { kinds: Uint16Array; size: [number, number, number]; per: number }>()
  // An edit of finer cells is taken whole or not at all. Each sector of the finest box it reaches is made with it
  // here first, on the page's own core, after the edits already there: if one refuses it (the switch is off, or the
  // sector would hold more blocks or words than it may: the core's scratch.rs `FINE_BLOCKS`, `TREE_WORDS`) it is not
  // made part of the world, and the caller is told. A sector that has refused an edit from elsewhere refuses these too.
  const taken = (edit: Edit) => {
    // The paged writer checks the actual resident FINE blocks as part
    // of its atomic commit, including blocks outside the stroke.
    if (world.paged) return change(edit) ?? true
    core.fine_cells(world.options.bricks ? 1 : 0)
    const lo = [0, 1, 2].map((a) => Math.floor(edit.box[a] / 64)), hi = [3, 4, 5].map((a) => Math.floor((edit.box[a] - 1) / 64))
    for (let sz = lo[2]; sz <= hi[2]; sz++) for (let sx = lo[0]; sx <= hi[0]; sx++) {
      const words = stream([...world.reaching(sx, sz), edit]), room = core.edits_room(words.length)
      wasmView(Int32Array, core.memory, room, words.length).set(words)
      for (let sy = lo[1]; sy <= hi[1]; sy++) {
        core.make_sector(sx, sy, sz, 0)
        if (core.fine_refused()) { console.warn(`an edit of finer cells was refused: ${world.options.bricks ? `sector ${sx} ${sy} ${sz} would hold too much` : 'cells hold no finer cells here (bricks=1)'}`); return false }
      }
    }
    change(edit)
    return true
  }
  const fineRest = async (grain = 4) => {
    let rows = 0, cells = 0, refused = 0
    for (const [piece, t] of beside) {
      const p = piece as { born: { com: [number, number, number] }; pos: [number, number, number]; rot: [number, number, number, number]; destroy(): void }
      const r = restedRows(t.kinds, t.size, p.born.com, p.pos, p.rot, t.per, grain)
      put()
      // One the world refuses stays as it was, beside the world.
      if (!await taken(fineRows(r.runs, r.box, grain))) { refused++; continue }
      p.destroy()
      beside.delete(piece)
      rows += r.runs.length / 5; cells += r.cells
    }
    return { rows, cells, refused }
  }
  // The same thing as cells of the world itself, a quarter or an eighth the size (#259, `?bricks=1`): one edit of rows, known to
  // this page's picture only (the solver, a shared world and other pages are not told). Returns how many rows it was: 0
  // when the world refused it.
  const fineEdit = (cells: string, size: [number, number, number], at: [number, number, number], quarters = 0, grain = 4) => {
    const { runs, box } = rowsOf(new Uint16Array(Uint8Array.from(atob(cells), (c) => c.charCodeAt(0)).buffer), size, at, quarters, grain)
    put()
    const accepted = taken(fineRows(runs, box, grain))
    const count = (ok: boolean) => ok ? runs.length / 5 : 0
    return typeof accepted === 'boolean' ? count(accepted) : accepted.then(count)
  }
  /**
   * The far model (#450) as measured: each pixel's building over the whole picture at `size`, four bytes a pixel, rows
   * from the top. A face of the far model gives its building's number (three bytes) and which way it looks (the fourth,
   * 1 to 5); a cell the march met gives number 1 and way 6; sky and sea give nothing (all four 0).
   */
  const farIds = async (size: [number, number]) => {
    const v = view(), to = offscreen(gpu, size, 'rgba8unorm'), row = Math.ceil((size[0] * 4) / 256) * 256
    const read = [0, 1].map(() => device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }))
    setPaused(true)
    const encoder = device.createCommandEncoder()
    march.draw(encoder, to, v, PICK, 0)
    encoder.copyTextureToBuffer({ texture: to.texture }, { buffer: read[0], bytesPerRow: row }, size)
    farModel.drawIds(encoder, to.color, to.depth, size, v)
    encoder.copyTextureToBuffer({ texture: to.texture }, { buffer: read[1], bytesPerRow: row }, size)
    device.queue.submit([encoder.finish()])
    await Promise.all(read.map((r) => r.mapAsync(GPUMapMode.READ)))
    const [cells, faces] = read.map((r) => new Uint8Array(r.getMappedRange().slice(0)))
    read.forEach((r) => { r.unmap(); r.destroy() }); to.destroy()
    setPaused(false)
    const out = new Uint8Array(size[0] * size[1] * 4)
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = y * row + x * 4, o = (y * size[0] + x) * 4
      if (faces[i] | faces[i + 1] | faces[i + 2] | faces[i + 3]) { out[o] = faces[i]; out[o + 1] = faces[i + 1]; out[o + 2] = faces[i + 2]; out[o + 3] = faces[i + 3] }
      else if (cells[i] | cells[i + 1] | cells[i + 2] | cells[i + 3]) { out[o] = 1; out[o + 3] = 6 }
    }
    return out
  }
  /**
   * The windows of the far model the eye sees now, as the eggs' lockers know them (#450, lockers.ts `Key`): for each,
   * its key and style, how many pixels of a picture `size` big its bay covers and how many of them are its glass, the
   * box they lie in (pixels from the top left), and where its glass is (cells: the middle of the points of it). Only
   * walls with windows, and only windows with at least `least` pixels of glass. For sf/lockers.mjs, which places them.
   */
  const lockerWindows = async (size: [number, number], least = 4) => {
    const v = view(), to = offscreen(gpu, size, 'rgba8unorm'), row = Math.ceil((size[0] * 16) / 256) * 256
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    const keys = device.createTexture({ size, format: 'rgba32uint', usage }), at = device.createTexture({ size, format: 'rgba32float', usage })
    const read = [0, 1].map(() => device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }))
    setPaused(true)
    const encoder = device.createCommandEncoder()
    march.draw(encoder, to, v, PICK, 0)
    await farModel.drawKeys(encoder, keys.createView(), at.createView(), to.depth, size, v)
    encoder.copyTextureToBuffer({ texture: keys }, { buffer: read[0], bytesPerRow: row }, size)
    encoder.copyTextureToBuffer({ texture: at }, { buffer: read[1], bytesPerRow: row }, size)
    device.queue.submit([encoder.finish()])
    await Promise.all(read.map((r) => r.mapAsync(GPUMapMode.READ)))
    const k = new Uint32Array(read[0].getMappedRange()), p = new Float32Array(read[1].getMappedRange())
    const seen = new Map<string, { key: [number, number, number, number]; style: number; bay: number; glass: number; sum: [number, number, number]; box: [number, number, number, number] }>()
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = (y * row) / 4 + x * 4, w = k[i], flags = w >>> 28
      if (!(flags & 1)) continue
      const key: [number, number, number, number] = [w & 0xffffff, (w >>> 24) & 7, k[i + 1] | 0, k[i + 2] | 0], name = key.join()
      let f = seen.get(name)
      if (!f) seen.set(name, (f = { key, style: k[i + 3], bay: 0, glass: 0, sum: [0, 0, 0], box: [x, y, x, y] }))
      f.bay++
      f.box = [Math.min(f.box[0], x), Math.min(f.box[1], y), Math.max(f.box[2], x), Math.max(f.box[3], y)]
      if (flags & 2) { f.glass++; f.sum[0] += p[i]; f.sum[1] += p[i + 1]; f.sum[2] += p[i + 2] }
    }
    read.forEach((r) => { r.unmap(); r.destroy() }); keys.destroy(); at.destroy(); to.destroy()
    setPaused(false)
    return [...seen.values()].filter((f) => f.glass >= least).map(({ key, style, bay, glass, sum, box }) => ({ key, style, bay, glass, box, at: sum.map((s, a) => Math.round((v.eye[a] + s / glass) * 10) / 10) }))
  }
  /**
   * What the far model costs the GPU here, at the canvas's full size and the device's own pace: the march alone and
   * the march with the far model, turn about, the middle of `rounds` each, ms a frame (a pass's own clock says the
   * march's time on this GPU, not the pass's: #423).
   */
  const farPasses = async (rounds = 5) => {
    const to = offscreen(gpu, [canvas.width, canvas.height], gpu.sceneFormat), v = view(), alone: number[] = [], both: number[] = [], fogged: number[] = []
    setPaused(true)
    for (let i = 0; i < rounds; i++) {
      alone.push((await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, getFlags(), 0) }, 100)).ms)
      both.push((await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, getFlags(), 0); farModel.draw(encoder, target, v) }, 100)).ms)
      // And the marine layer over both, where it is on (fog.ts).
      if (marine.strength > 0) fogged.push((await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, getFlags(), 0); farModel.draw(encoder, target, v); marine.draw(encoder, target, farModel.depth, v, 0) }, 100)).ms)
    }
    setPaused(false)
    to.destroy()
    const middle = (xs: number[]) => [...xs].sort((x, y) => x - y)[xs.length >> 1]
    return { march: middle(alone), withFar: middle(both), withFog: fogged.length ? middle(fogged) : null, size: [canvas.width, canvas.height], ...farModel.stats }
  }
  Object.assign(engineObj, {
    fine, fineEdit, fineRest, falling, passes, far: farModel, farIds, lockerWindows, farPasses,
    ...createLiveRules(deps, () => world, () => march.sun.spoilAll()),
    pause: (on: boolean) => { setPaused(on) },
  })
  // (Defined, not assigned: `Object.assign` copies what a getter says once, and this read false for good.)
  Object.defineProperty(engineObj, 'menuPaused', { get: isMenuPaused, enumerable: true, configurable: true })
  // How thick the marine layer is, 0 to 1 (fog.ts): a property, as the hour and the rain are.
  Object.defineProperty(engineObj, 'fog', { get: () => marine.strength, set: (v: number) => { marine.strength = Math.max(0, Math.min(1, v)) } })

  // `?living=car` (or `?living=finecar`): a fine-look car to drive stands in the street ahead of where the page starts, with no console needed (#61).
  if (query.get('living') === 'car' || query.get('living') === 'finecar') void (async () => {
    if (far) while (!far.live) await new Promise((done) => setTimeout(done, 100))
    // In a shared world one is enough: whoever comes later finds the one that is there.
    if (far && [...made.all.values()].some((t) => t.name === 'car')) return
    const x = Math.round(pose.x * M) + 60, z = Math.round(pose.z * M) + 4
    await alive.spawn(car([x, core.ground_at(x, z) + 5, z]))
  })()

  return {
    tools,
    get tool() { return tool },
    get experimentalTools() { return experimentalTools },
    set experimentalTools(v: boolean) { experimentalTools = v },
    pickTool,
    grip,
    get magic() { return magic },
    playHooks,
    recore,
    setEnvProbeSize,
    taken,
    rebindGpu(next) {
      gpu = next.gpu
      device = next.device
      world = next.world
      march = next.march
      blit = next.blit
      farModel = next.farModel
      if (next.marine) marine = next.marine
      if (next.falling) falling = next.falling
      if (next.folk) folk = next.folk
      if (next.staff) {
        staff = next.staff
        bindStaffHandlers(staff)
      }
      if (next.debris) debris = next.debris
      if (next.smoke) smoke = next.smoke
      if (next.water) water = next.water
      if (next.carWheels) carWheels = next.carWheels
      deps.compat.attach({ wand: staff, falling, far: farModel, wheels: carWheels })
    },
  }
}

export function createLiveRules(
  deps: Pick<ToolsApiDeps, 'getInner' | 'getMoverWorker' | 'getTileWorker' | 'getFittings' | 'getNeighborhood' | 'refreshLandmarkLamps' | 'resetTaa'>,
  getWorld: () => World, spoilSun: () => void,
) {
  const { getMoverWorker, getTileWorker, getFittings, refreshLandmarkLamps, resetTaa } = deps
  let baseRulesBytes: Uint8Array<ArrayBuffer> | null = null
  let activeHouseTuning: HouseTuning = { ...HOUSE_TUNING_DEFAULTS }
  const getRulesBytes = async (): Promise<Uint8Array<ArrayBuffer> | null> => {
    if (!baseRulesBytes) {
      const loaded = await streamedRules()
      // A live reload may already have installed newer bytes while we waited.
      if (loaded && !baseRulesBytes) {
        const raw = new Uint8Array(loaded)
        baseRulesBytes = stripTrailingHtun(raw)
        activeHouseTuning = readHouseTuning(raw)
      }
    }
    return baseRulesBytes?.slice() ?? null
  }
  /** Reload a complete place rules pack across the main core, workers, fittings, lamps and sun maps. */
  const reloadRules = async (
    source: string | ArrayBuffer | Uint8Array,
    opts?: { wait?: boolean; timeoutMs?: number; preserveTuning?: boolean },
  ): Promise<{ ok: boolean; houses: number; bytes: number; ms: number; settled: boolean }> => {
    const t0 = performance.now()
    let incoming: Uint8Array<ArrayBuffer>
    if (typeof source === 'string') {
      const res = await fetch(source, { cache: 'no-store' })
      if (!res.ok) throw new Error(`reloadRules: fetch ${source} returned HTTP ${res.status}`)
      incoming = new Uint8Array(await res.arrayBuffer())
    } else if (source instanceof Uint8Array) {
      const copy = new Uint8Array(new ArrayBuffer(source.byteLength))
      copy.set(source)
      incoming = copy
    } else {
      incoming = new Uint8Array(source.slice(0))
    }
    const bare = stripTrailingHtun(incoming)
    const bytes = (opts?.preserveTuning !== false && !hasTrailingHtun(incoming) && !isDefaultHouseTuning(activeHouseTuning))
      ? attachHouseTuning(bare, activeHouseTuning)
      : incoming
    // Before the main core, the cache or any worker has them. The cache already holds a bound release's own.
    const bound = ownRules(bytes), own = bound && await bound
    const inner = deps.getInner()
    if (!inner.bay_room || !inner.world_rules_load) throw new Error('reloadRules: core does not export bay_room/world_rules_load')
    const at = inner.bay_room(bytes.byteLength)
    if (!at) throw new Error('reloadRules: bay_room allocation failed')
    wasmView(Uint8Array, inner.memory, at, bytes.byteLength).set(bytes)
    const rc = inner.world_rules_load()
    if (rc < 0) throw new Error(`reloadRules: core rejected rules pack (code ${rc})`)
    // A rejected pack must never become the base of a later tuning change.
    baseRulesBytes = bare
    activeHouseTuning = readHouseTuning(bytes)
    if (!own) setRulesPack(bytes.buffer.slice(0))
    getWorld().reloadRules(bytes)
    const tileWorker = getTileWorker?.() ?? null
    if (tileWorker) {
      const copy = bytes.slice()
      tileWorker.postMessage({ rules: copy.buffer }, [copy.buffer])
    }
    getFittings?.()?.reset()
    const moverW = getMoverWorker?.() ?? null
    if (moverW) {
      const copy = bytes.slice()
      moverW.postMessage({ rules: copy.buffer }, [copy.buffer])
    }
    deps.getNeighborhood?.()?.refreshHouseLots(inner)
    refreshLandmarkLamps?.()
    spoilSun()
    resetTaa()
    let houses = 0
    if (inner.whole_house_count) houses = inner.whole_house_count()
    else while (!Number.isNaN(inner.whole_house(houses, 0))) houses++
    let settled = false
    if (opts?.wait) {
      const deadline = performance.now() + Math.max(500, opts.timeoutMs ?? 10_000)
      let frames = 0
      while (performance.now() < deadline) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
        frames++
        if (frames >= 2 && getWorld().rulesSettled()) { settled = true; break }
      }
      if (settled) {
        spoilSun()
        resetTaa()
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      }
    }
    return { ok: true, houses, bytes: bytes.byteLength, ms: Math.round(performance.now() - t0), settled }
  }
  const getHouseTuning = (): HouseTuning => ({ ...activeHouseTuning })
  const setHouseTuning = async (
    patch: Partial<HouseTuning>,
    opts?: { wait?: boolean; timeoutMs?: number },
  ): Promise<{ ok: boolean; tuning: HouseTuning; houses: number; bytes: number; ms: number; settled: boolean }> => {
    const base = await getRulesBytes()
    if (!base) throw new Error('setHouseTuning: no streamed place rules pack is loaded')
    const tuning = clampHouseTuning(patch, activeHouseTuning)
    const packed = attachHouseTuning(base, tuning)
    const res = await reloadRules(packed, { ...opts, preserveTuning: false })
    return { ...res, tuning: { ...activeHouseTuning } }
  }
  const resetHouseTuning = async (opts?: { wait?: boolean; timeoutMs?: number }) => {
    return setHouseTuning(HOUSE_TUNING_DEFAULTS, opts)
  }
  return { reloadRules, getRulesBytes, setHouseTuning, getHouseTuning, resetHouseTuning }
}
