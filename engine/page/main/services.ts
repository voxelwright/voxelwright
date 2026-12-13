// Strongly-typed `GameServices` registry passed to `createEngine<GameServices>(config)` (#1506, Wave 3C).
//
// Replaces `main.ts`'s 30-slot late-bound callback bag (`Tier2Slots`) and eliminates internal
// `globalThis.engine` service-locator lookups across `engine/page/main/*.ts`.
import type { GameRuntime } from '../app-shell-boot.ts'
import type { AvbdRubble } from '../avbd-rubble.ts'
import type { Cleave } from '../cleave.ts'
import type { CombatTools } from '../combat-api.ts'
import type { Edit } from '../edits.ts'
import type { EngineFrame, FeatureRegistry } from '../feature-registry.ts'
import type { CarPlayFeature, carplayFeature } from '../features/carplay.ts'
import type { PacingFeature, pacingFeature } from '../features/pacing.ts'
import type { RacingMixFeature, racingMixFeature } from '../features/racing-mix.ts'
import type { RacingFeature } from '../features/racing.ts'
import type { TireRubberFeature, tireRubberFeature } from '../features/tire-rubber.ts'
import type { FeedbackUi } from '../feedback.ts'
import type { Grass } from '../grass.ts'
import type { Hud } from '../hud.ts'
import type { HwUiMount } from '../hw-ui/mount.ts'
import type { Input } from '../input.ts'
import type { InteriorSystem } from '../interiors.ts'
import type { KeyGate } from '../key-gate.ts'
import type { MapSystem } from '../minimap.ts'
import type { Neighborhood } from '../neighborhood.ts'
import type { SourceDisplayPass } from '../oracle-glb.ts'
import type { Person } from '../people.ts'
import type { PhoneOS } from '../phone.ts'
import type { PillarsLoop } from '../pillars-loop.ts'
import type { PlayHud } from '../play-hud.ts'
import type { Passes } from '../plugins.ts'
import type { PodiumHost } from '../podium.ts'
import type { realmControls as realmControlsFn } from '../realm-ui.ts'
type RealmControls = ReturnType<typeof realmControlsFn>
import type { Recorder } from '../recorder.ts'
import type { Rewind } from '../rewind.ts'
import type { FixedStepInfo } from '../../runtime/create-engine.ts'
import type { ShaderProbeBreakdown } from '../shader-probe.ts'
import type { SocialController } from '../social.ts'
import type { RadioState } from '../sound/radio.ts'
import type { Street } from '../street-api.ts'
import type { StudioExtension } from '../studio/types.ts'
import type { WalkInManager } from '../walkin-interiors.ts'
import type { World } from '../world.ts'
import type { Gpu } from '../../probe/gpu.ts'
import type { Report } from '../../probe/tell.ts'
import type { Atmosphere } from './atmosphere.ts'
import type { BootGateController } from './boot-gate.ts'
import type { BootShell } from './boot.ts'
import type { CameraAndEntryController } from './camera.ts'
import type { CompatHarness } from './compat-global.ts'
import type { DeviceLossState } from './fail-card.ts'
import type { FrameLoopController, SeenTimestamps } from './frame-loop.ts'
import type { OverlayRenderer } from './frame-overlays.ts'
import type { SceneRenderer } from './frame-scene.ts'
import type { GraphicsSettingsController } from './graphics-settings.ts'
import type { LocalLightsController } from './local-lights.ts'
import type { PwaController } from './local-ui.ts'
import type { PipelinesController, SharedAudioOwner } from './pipelines.ts'
import type { PortalDrawFn } from './realms-making.ts'
import type { PlayHooks } from './types.ts'

export interface GpuRebindPayload {
  readonly gpu: Gpu
  readonly device: GPUDevice
  readonly world: World
  readonly march: PipelinesController['march']
  readonly farModel: PipelinesController['farModel']
  readonly pipelines: PipelinesController
}

export interface GpuLifecycleHook {
  destroy?(): void
  rebind?(next: GpuRebindPayload): void | Promise<void>
}

export interface EggsServiceHandle {
  open?(): void
  letSkyGo?(): void
  shielded?(): boolean
  wakeAudio?(): void
}

export interface IntroServiceHandle {
  readonly state?: string
  readonly scene?: string | null
}

export interface StudioServiceHandle {
  registerExtension(ext: StudioExtension): () => void
}

export type BootFeatureRegistry = FeatureRegistry<
  readonly [typeof pacingFeature, typeof carplayFeature, typeof tireRubberFeature, typeof racingMixFeature]
>

export interface GameEnvServices {
  readonly query: URLSearchParams
  readonly canvas: HTMLCanvasElement
  readonly laid: { w: number; h: number }
  readonly phone: boolean
  readonly heroGlassMax: number
  readonly keys: KeyGate
  readonly controls: Input
  readonly over: Hud
  readonly pwa: PwaController
  readonly report: Report
  readonly post: (stage: string) => Promise<boolean>
  readonly stageWorkbench: boolean
  readonly headlessSession: boolean
  readonly flying: boolean
  readonly podiumHost: PodiumHost | undefined
  podiumActive: boolean
  readonly fromColdStudio: boolean
  readonly started: number
  readonly off: Set<string>
  readonly spoiled: Pick<Edit, 'box'>[]
  readonly folkSeen: Map<number, Person>
  readonly seen: SeenTimestamps
  readonly pluginDraws: Passes
  readonly engineFrame: EngineFrame
  readonly features: BootFeatureRegistry
  pacing: PacingFeature | null
  readonly carplay: CarPlayFeature
  readonly tireRubber: TireRubberFeature
  readonly racingMix: RacingMixFeature
  readonly tempo: { rate: number }
  flags: number
}

export interface GameGpuServices {
  shell: BootShell | null
  gpu: Gpu | null
  device: GPUDevice | null
  context: GPUCanvasContext | null
  world: World | null
  hasCompute: boolean
  gpuGeneration: number
  deviceLoss: DeviceLossState | null
  pipelines: PipelinesController | null
  graphics: GraphicsSettingsController | null
  atmos: Atmosphere | null
  localLights: LocalLightsController | null
  sceneRenderer: SceneRenderer | null
  overlayRenderer: OverlayRenderer | null
  frameLoop: FrameLoopController | null
  bootGate: BootGateController | null
  hwUi: HwUiMount | null
  readonly sharedAudio: SharedAudioOwner
  probePixels: ((uvs: readonly (readonly [number, number])[]) => Promise<ShaderProbeBreakdown[]>) | null
  recoverReadyPromise: Promise<void>
  recoverGpu: ((info: { reason: string; message: string }, signal?: AbortSignal) => Promise<boolean>) | null
  silenceAudio: (() => void) | null
  worldChunksReleased: boolean
  worldCoreReleased: boolean
  shellSuspended: boolean
  readonly lifecycleHooks: Set<GpuLifecycleHook>
  addLifecycleHook(hook: GpuLifecycleHook): () => void
  readonly fixedStepHooks: Set<(step: FixedStepInfo) => void>
  addFixedStepHook(fn: (step: FixedStepInfo) => void): () => void
}

export interface GameCameraServices {
  controller: CameraAndEntryController | null
  explores: (() => void) | null
  explored: boolean
  dismissArrivalCover: (() => void) | null
  onCanvasResize: ((w: number, h: number) => void) | null
}

export interface GameSimServices {
  playHooks: PlayHooks | null
  ticking: boolean
  tickSentAt: number
  bodies: number
  flames: Float32Array<ArrayBuffer>
}

export interface GameWorldUiServices {
  interiors: InteriorSystem | null
  walkIn: WalkInManager | null
  phone: PhoneOS | null
  rewind: Rewind | null
  combat: CombatTools | null
  rubble: AvbdRubble | null
  grass: Grass | null
  cleave: Cleave | null
  pillars: PillarsLoop | null
  streetLife: Street | null
  neighborhood: Neighborhood | null
  social: SocialController | null
  mapSys: MapSystem | null
  racing: RacingFeature | null
  playedHud: PlayHud | null
  realmControls: RealmControls | null
  syncRadioTriggers: ((st: RadioState) => void) | null
  eggs: EggsServiceHandle | null
  intro: IntroServiceHandle | null
  studio: StudioServiceHandle | null
  telemetry: Recorder | null
  feedback: FeedbackUi | null
  portalDraw: PortalDrawFn | null
  sourceDisplay: SourceDisplayPass | null
  streetMeshOn: () => boolean
  resetInProgress: boolean
  resetWarmFrames: number
  decResetWarmFrames(): void
}

export interface GameServices extends Record<string, unknown> {
  readonly env: GameEnvServices
  readonly gpu: GameGpuServices
  readonly camera: GameCameraServices
  readonly sim: GameSimServices
  readonly worldUi: GameWorldUiServices
  readonly compat: CompatHarness
  runtime: GameRuntime | null
}

export function createGameServices(init: {
  readonly env: GameEnvServices
  readonly compat: CompatHarness
  readonly initialStreetMeshOn: boolean
}): GameServices {
  const lifecycleHooks = new Set<GpuLifecycleHook>()
  const fixedStepHooks = new Set<(step: FixedStepInfo) => void>()

  const gpuServices: GameGpuServices = {
    shell: null,
    gpu: null,
    device: null,
    context: null,
    world: null,
    hasCompute: false,
    gpuGeneration: 0,
    deviceLoss: null,
    pipelines: null,
    graphics: null,
    atmos: null,
    localLights: null,
    sceneRenderer: null,
    overlayRenderer: null,
    frameLoop: null,
    bootGate: null,
    hwUi: null,
    sharedAudio: { ears: null, soundVoice: null, soundPromise: null, silenceAudioFn: null },
    probePixels: null,
    recoverReadyPromise: Promise.resolve(),
    recoverGpu: null,
    silenceAudio: null,
    worldChunksReleased: false,
    worldCoreReleased: false,
    shellSuspended: false,
    lifecycleHooks,
    addLifecycleHook(hook) {
      lifecycleHooks.add(hook)
      return () => { lifecycleHooks.delete(hook) }
    },
    fixedStepHooks,
    addFixedStepHook(fn) {
      fixedStepHooks.add(fn)
      return () => { fixedStepHooks.delete(fn) }
    },
  }

  const worldUi: GameWorldUiServices = {
    interiors: null,
    walkIn: null,
    phone: null,
    rewind: null,
    combat: null,
    rubble: null,
    grass: null,
    cleave: null,
    pillars: null,
    streetLife: null,
    neighborhood: null,
    social: null,
    mapSys: null,
    racing: null,
    playedHud: null,
    realmControls: null,
    syncRadioTriggers: null,
    eggs: null,
    intro: null,
    studio: null,
    telemetry: null,
    feedback: null,
    portalDraw: null,
    sourceDisplay: null,
    streetMeshOn: () => init.initialStreetMeshOn,
    resetInProgress: false,
    resetWarmFrames: 0,
    decResetWarmFrames() {
      if (worldUi.resetWarmFrames > 0) worldUi.resetWarmFrames--
    },
  }

  return {
    env: init.env,
    gpu: gpuServices,
    camera: {
      controller: null,
      explores: null,
      explored: false,
      dismissArrivalCover: null,
      onCanvasResize: null,
    },
    sim: {
      playHooks: null,
      ticking: false,
      tickSentAt: 0,
      bodies: 0,
      flames: new Float32Array(0) as Float32Array<ArrayBuffer>,
    },
    worldUi,
    compat: init.compat,
    runtime: null,
  }
}
