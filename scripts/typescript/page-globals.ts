// What the page puts on `globalThis`, for the functions a check hands to the browser (page.evaluate). Only
// tsconfig.page-scripts.json reads this file: in the page itself a bare `engine` stays an error.
//
// The page attaches to `engine` from many modules (games/voxels-world/places/sf/main/compat-global.ts). Each member here
// takes its type from the module that attaches it: `X | null` is what the page's own getter says, `| undefined` marks a
// member that only some boots have. Any other name is `unknown`: add its type here, from that module.
import type { AvatarController } from '../../engine/page/avatar-api.ts'
import type { Billows } from '../../engine/page/billows.ts'
import type { CombatTools } from '../../engine/page/combat-api.ts'
import type { Lobby } from '../../engine/page/door.ts'
import type { WindowEffect } from '../../engine/page/eggs-pictures.ts'
import type { Explore } from '../../engine/page/explore.ts'
import type { Far } from '../../engine/page/far.ts'
import type { FeedbackUi } from '../../engine/page/feedback.ts'
import type { First } from '../../engine/page/first.ts'
import type { Grass } from '../../engine/page/grass.ts'
import type { Hands } from '../../engine/page/hands.ts'
import type { Arrived } from '../../engine/page/homecoming.ts'
import type { Kept } from '../../engine/page/kept.ts'
import type { LocalLightsStats } from '../../engine/page/lights.ts'
import type { Loader } from '../../engine/page/loading.ts'
import type { MapSystem } from '../../engine/page/minimap/types.ts'
import type { PhoneOS } from '../../engine/page/phone.ts'
import type { Pieces } from '../../engine/page/pieces/types.ts'
import type { PillarsLoop } from '../../engine/page/pillars-loop.ts'
import type { PipelineRegistrySnapshot } from '../../engine/page/pipeline-registry.ts'
import type { PlayHud } from '../../engine/page/play-hud/weapons.ts'
import type { Plugins } from '../../engine/page/plugins.ts'
import type { Realms } from '../../engine/page/realms.ts'
import type { Recorder } from '../../engine/page/recorder.ts'
import type { Remember } from '../../engine/page/remember.ts'
import type { Rewind } from '../../engine/page/rewind.ts'
import type { Save } from '../../engine/page/save.ts'
import type { ScenariosApi } from '../../engine/page/scenarios.ts'
import type { hearing } from '../../engine/page/sound/world.ts'
import type { caster } from '../../engine/page/spells.ts'
import type { Street } from '../../engine/page/street-api.ts'
import type { StudioRuntimeHandle } from '../../engine/page/studio/index.ts'
import type { CarSummon } from '../../engine/page/summon.ts'
import type { WalkInManager } from '../../engine/page/walkin-interiors.ts'
import type { Wheel } from '../../engine/page/wheel.ts'
import type { StreetKeptController } from '../../games/voxels-world/places/sf/main/street-kept.ts'
import type { BootChoice } from '../../engine/page/auto-detect-runtime.ts'
import type { motionDump, motionReset } from '../../engine/page/pace-probe.ts'
import type { eggs } from '../../engine/page/eggs.ts'
import type { FeatureRegistry } from '../../engine/page/feature-registry.ts'
import type { RacingFeature } from '../../engine/page/features/racing.ts'
import type { AssetWorkbench } from '../../engine/page/workbench.ts'
import type { GpuLedgerSnapshot } from '../../engine/probe/gpu.ts'
import type { Engine } from '../../engine/runtime/create-engine.ts'
import type { DeliveryController } from '../../games/voxels-world/places/sf/delivery.ts'
import type { GaragesFeature } from '../../games/voxels-world/places/sf/features/garages.ts'
import type { HeistFeature } from '../../games/voxels-world/places/sf/features/heist.ts'
import type { IntroFeature } from '../../games/voxels-world/places/sf/features/intro.ts'
import type { PoliceFeature } from '../../games/voxels-world/places/sf/features/police.ts'
import type { BootGateSnapshot } from '../../games/voxels-world/places/sf/main/boot-gate.ts'
import type { PluginSurface } from '../../games/voxels-world/places/sf/main/compat-plugin.ts'
import type { EngineGraphicsApi } from '../../games/voxels-world/places/sf/main/graphics-settings.ts'
import type { FurnitureSurface, Mended, RealmControls, SunRoomStats, TilesSurface } from '../../games/voxels-world/places/sf/main/local-ui.ts'
import type { PortalGate } from '../../games/voxels-world/places/sf/main/realms-making.ts'
import type { BootFeatureRegistry, GameServices } from '../../games/voxels-world/places/sf/main/services.ts'
import type { ShooterApi } from '../../games/voxels-world/places/sf/main/shooter-api.ts'
import type { HuskLoadStamps, HuskStreetReport } from '../../games/voxels-world/places/sf/main/tier2-husk-residency.ts'
import type { PerfSurface } from '../../games/voxels-world/places/sf/main/tier2-recovery.ts'
import type { ToolsApiDeps } from '../../games/voxels-world/places/sf/main/tools-api.ts'
import type { ToolsSurface } from '../../games/voxels-world/places/sf/main/tools-surface.ts'
import type { Neighborhood } from '../../games/voxels-world/src/neighborhood.ts'

type Gpu = GameServices['gpu']
// The boot's manifest, and racing, which registers itself once asked for (main/racing-boot.ts).
type BootFeatures = BootFeatureRegistry extends FeatureRegistry<infer M> ? M : never

export interface PageEngine extends ToolsSurface, PluginSurface {
  // The compat harness plugin's getters (main/compat-plugin.ts).
  readonly pose: NonNullable<GameServices['camera']['controller']>['pose']
  readonly runtime: Engine<GameServices>
  readonly gpu: Gpu['gpu']
  readonly world: Gpu['world']
  readonly march: NonNullable<Gpu['pipelines']>['march'] | null
  readonly shaders: NonNullable<Gpu['pipelines']>['shaders'] | null
  readonly pipelines: PipelineRegistrySnapshot | null
  readonly first: First | null
  readonly seen: GameServices['env']['seen']
  scale: number
  recoveryCount(): number
  drawnFrames(): number

  // Play features (main/play-features.ts).
  readonly phone: PhoneOS | null
  readonly delivery: DeliveryController | null
  readonly walkIn: WalkInManager | null
  readonly garages: GaragesFeature | null
  readonly police: PoliceFeature | null
  readonly heist: HeistFeature | null
  readonly carSummon: CarSummon
  readonly intro: IntroFeature | null

  // Telemetry (main/telemetry.ts).
  readonly recorder: Recorder | null
  readonly feedback: FeedbackUi | null
  readonly map: MapSystem | null
  readonly carplay: NonNullable<GameServices['env']['carplay']['unit']>['state'] | null
  readonly scenarios: ScenariosApi
  summonCar(): Promise<Awaited<ReturnType<ToolsSurface['alive']['spawn']>> | null>
  gpuLedger(): GpuLedgerSnapshot
  pipelineRegistry(): PipelineRegistrySnapshot
  coreMem(): Record<string, number> | null
  replayEdit(e: { op: string; at?: [number, number, number]; radius?: number; spark?: boolean; kind?: number; from?: [number, number, number]; speed?: [number, number, number] }): void

  // The local UI (main/local-ui.ts).
  readonly mended: Mended
  readonly realmControls: RealmControls | null
  readonly playHud: PlayHud | null
  windowEffect: WindowEffect
  readonly billows: Billows
  readonly shooter: ShooterApi
  readonly spells: Promise<unknown>
  readonly furniture: FurnitureSurface
  readonly tiles: TilesSurface
  readonly localLights: LocalLightsStats
  readonly sunRoom: SunRoomStats
  reset(): Promise<void>
  project(at: readonly [number, number, number]): [number, number] | null
  readonly street: Street | null
  fov: number
  rests: boolean
  watch(each: (gap: number) => void): () => boolean
  readonly realms: Realms | null
  pieces(): number
  readonly save: Save
  readonly remembering: Remember
  /** Once the way in has been made (not on a joined or linked boot). */
  readonly explore: Explore | undefined
  /** Once the eggs have loaded, after the park is shown. */
  readonly eggs: ReturnType<typeof eggs> | null | undefined
  /** An arrival by car only. */
  readonly homecoming: Arrived | undefined

  // Combat and its worlds (main/tier2.ts), null while off.
  readonly rewind: Rewind | null
  readonly combat: CombatTools | null
  readonly grass: Grass | null
  readonly pillars: PillarsLoop | null
  readonly neighborhood: Neighborhood | null

  // The tools' own additions (main/tools-api.ts).
  readonly ears: ReturnType<typeof hearing> | null
  readonly magic: ReturnType<typeof caster> | null
  readonly hands: Hands
  readonly kept: Kept
  readonly falling: Pieces
  readonly far: Far
  pause(on: boolean): void
  readonly menuPaused: boolean
  /** How thick the marine layer is, 0 to 1. */
  fog: number
  /** A joined world only. */
  readonly lobby: Lobby | undefined
  /** A shared world only. */
  readonly plugins: Plugins | undefined
  /** A joined world only: where this person stands on arrival. */
  readonly arrival: ToolsApiDeps['arrival'] | undefined
  /** A page that makes here only. */
  readonly making: ToolsApiDeps['makingSeam'] | undefined
  /** A page that makes here only. */
  unmake: (() => ReturnType<ToolsSurface['asker']['rule']>) | undefined

  // Boot, racing and recovery (main/tier2*.ts, main/realms-making.ts, main/stage-boot.ts, main/street-kept.ts).
  readonly avatar: AvatarController
  readonly features: FeatureRegistry<readonly [...BootFeatures, RacingFeature]>
  readonly perf: PerfSurface
  readonly bootGate: BootGateSnapshot | null
  readonly huskLoad: HuskLoadStamps
  readonly huskStreet: HuskStreetReport
  readonly portal: PortalGate | null
  readonly wheel: Wheel
  readonly boards: StreetKeptController['signboards']
  /** A page asked for a workbench or Studio only. */
  readonly workbench: AssetWorkbench | undefined
  /** A page with Studio only (engine/page/studio). */
  readonly studio: StudioRuntimeHandle | undefined

  readonly [name: string]: unknown
}

declare global {
  var engine: PageEngine
  /** The loading screen (engine/page/loading.html). */
  var villageLoading: Loader
  /** Set once the boot has chosen a quality tier (engine/page/auto-detect-runtime.ts). */
  var __vwBoot: BootChoice | undefined
  /** The pace probe's recording (engine/page/pace-probe.ts), once it is installed. */
  var __motion: { dump: typeof motionDump; reset: typeof motionReset } | undefined
}
