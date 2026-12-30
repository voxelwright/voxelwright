// The type of what tools-api.ts puts on the page's `engine`. Types only: nothing here is in the built page.
import type { Asker } from '../../../../../engine/page/ask.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { DynamicShadows } from '../../../../../engine/page/dynamic-shadows.ts'
import type { PacingFeature } from '../../../../../engine/page/features/pacing.ts'
import type { FrameCost, GpuPassBreakdown } from '../../../../../engine/page/gpu-frame-cost.ts'
import type { FroxelFogPass } from '../../../../../engine/page/froxel-fog.ts'
import type { Gather } from '../../../../../engine/page/gather.ts'
import type { VoxelGIPass } from '../../../../../engine/page/gi.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { Living } from '../../../../../engine/page/living.ts'
import type { Making } from '../../../../../engine/page/making.ts'
import type { Marcher } from '../../../../../engine/page/march.ts'
import type { People } from '../../../../../engine/page/people.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { GOVERNOR_FEED_FIELDS } from '../../../../../engine/page/res-governor.ts'
import type { Governor, QualityStep } from '../../../../../engine/page/res-governor.ts'
import type { RestirDIPass } from '../../../../../engine/page/restir.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'
import type { SkyControls } from '../../../../../engine/page/style.ts'
import type { Stunts } from '../../../../../engine/page/stunts.ts'
import type { UPSCALE_MODES, UPSCALE_PRESETS, UpscaleMode, UpscalePreset } from '../../../../../engine/page/taa-config.ts'
import type { TaaPass } from '../../../../../engine/page/taa.ts'
import type { Things } from '../../../../../engine/page/things.ts'
import type { VolumetricClouds } from '../../../../../engine/page/volumetric-clouds.ts'
import type { Wand } from '../../../../../engine/page/wand.ts'
import type { EngineGraphicsApi } from './graphics-settings.ts'
import type { ToolsApiDeps } from './tools-api.ts'

type Stats<P extends { stats(): unknown }> = ReturnType<P['stats']> | null

/** A render pass a check switches, reads and times (`engine.froxelFog`, `engine.volClouds`). */
interface PassSwitch<S> { enabled: boolean; readonly active: boolean; stats: () => S }

/** What the tools put on the page's `engine` for checks and Studio: `satisfies` there holds the values to it, and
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
