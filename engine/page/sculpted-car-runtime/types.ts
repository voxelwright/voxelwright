import type { HuskLoaded } from '../husk-view.ts'
import type { HuskGlassFilter, HuskStreetInput } from '../husk-street.ts'
import type { HuskCarPose, HuskPlanned } from '../husk-car.ts'
import type { HuskPaintOverride } from '../husk-materials.ts'
import type { DeformState } from '../crash-field.ts'
import type { GhostDraw } from '../ghost-look.ts'
import type {
  VehicleDamageBridge,
  VehicleDamageBridgeOptions,
  VehicleDamageBridgeStats,
} from '../vehicle-damage-bridge.ts'
import type { DetachedWheelTracker, WheelSparkSample } from '../vehicle-damage-wheels.ts'
import type { SculptedPaneGeometry } from '../sculpted-car-measure.ts'
import type { SculptedUnderstructureAnchors } from '../sculpted-car-decode.ts'
import type { ShippedSculpts } from '../sculpted-car-release.ts'
import type { SculptedHiStreamState } from '../sculpted-car-lod.ts'
import type { SculptedCarManifest, ShippedSculptedPackage, Vec3 } from '../sculpted-car-manifest.ts'
import type { SculptedDriverTelemetry } from '../sculpted-car-rig.ts'

/** Frozen per-model instance buffer capacity (50+ cars including 2x draws during LOD cross-fades). */
export const SCULPTED_MAX_INSTANCES = 256

export interface SculptedCrossFadeDraw {
  readonly planned: HuskPlanned
  /** Target fixed LOD tier index (`0..4`) for this half of the complementary cross-fade pair. */
  readonly tier: number
  /** `-1` outgoing mesh (keeps mask < cut), `+1` incoming mesh (keeps mask >= cut), `-2` no cross-fade but a passive player's car, `cut` of a ghost (ghost-look.ts), and `-3` the same one blended. */
  readonly mode: -3 | -2 | -1 | 1
  /** Cut threshold `1 - t` in `(0, 1)`. */
  readonly cut: number
}

export interface SculptedLoadAssetResult {
  readonly loaded: HuskLoaded
  readonly secondary?: HuskLoaded
  /** Every loaded tier model (L0..L4) so callers account full GPU byte footprints accurately. */
  readonly allTiers: readonly HuskLoaded[]
  readonly bytes: number
  readonly uploadMs: number
  readonly url: string
}

export interface SculptedModelDrawStats {
  readonly draws: number
  readonly solid: number
  readonly triangles: number
  readonly shadowDraws: number
  readonly damagedCars: number
  readonly damagedDraws: number
  readonly understructureDraws: number
  readonly detachedWheelDraws: number
  readonly ditherDraws?: number
}

export interface SculptedStreamStats {
  readonly vlodMode: boolean
  readonly hiState: SculptedHiStreamState
  readonly hiError: string | null
  readonly hiLoads: number
  readonly hiEvictions: number
  readonly farSeconds: number
  readonly baseGpuBytes: number
  readonly hiGpuBytes: number
  readonly byTier: readonly number[]
  readonly activeTransitions: number
  readonly l0HeldAtL1: number
  readonly nearestDistM: number
  readonly ditherDraws: number
}

export interface SculptedLodControls {
  readonly allowEvict?: boolean
  readonly evictHoldSec?: number
  readonly fadeEnabled?: boolean
  readonly fadeSec?: number
  readonly forceTier?: number | null
  readonly hiPinned?: boolean
  readonly forceEvictHi?: boolean
}

export interface SculptedCarRuntime {
  readonly activeIds: readonly string[]
  readonly damageBridge: VehicleDamageBridge
  readonly detachedWheelTracker: DetachedWheelTracker
  readonly hasVlodModels: boolean
  handles(modelId: string): boolean
  manifestFor(modelId: string): SculptedCarManifest | null
  paintFallbackFor(modelId: string): Vec3 | null
  cabinFracFor(modelId: string): number | null
  paneGeometryFor(modelId: string): SculptedPaneGeometry | null
  understructureAnchorsFor(modelId: string): SculptedUnderstructureAnchors | null
  wheelSparks(): readonly WheelSparkSample[]
  repairVehicle(carKey: number): void
  warm(format: GPUTextureFormat, warmShadows?: boolean, warmDither?: boolean): Promise<void>
  /** `onDecoded` runs as the upload starts. */
  loadModel(modelId: string, onDecoded?: () => void): Promise<SculptedLoadAssetResult>
  /** Fetches and decodes one car while another uploads; null lets it go (#2269). */
  readAhead(modelId: string | null): void
  ensureHiLoaded(modelId: string): Promise<boolean>
  evictModel(modelId: string): boolean
  resetFrame(): void
  tickStreams(dtSec: number, heroModelIds?: ReadonlySet<string>): void
  sweepDamage(): number
  damageBridgeStats(): VehicleDamageBridgeStats
  planCar(modelId: string, planned: HuskPlanned, heroCarKey?: number): void
  evaluateProbeSkyCover(
    probePos: readonly [number, number, number] | null | undefined,
    skyLos: HuskStreetInput['skyLos'],
    dtSec: number,
    cameraCut: boolean,
    editSeq?: number,
    roadEpoch?: number,
    probeSize?: readonly [number, number, number] | null,
    probeOff?: readonly [number, number, number] | null,
  ): number
  beginPrepare(input: HuskStreetInput, worldGroup: GPUBindGroup): void
  prepareModel(
    modelId: string,
    shown: readonly HuskPlanned[],
    input: HuskStreetInput,
    origin: Vec3,
    driver?: SculptedDriverTelemetry,
    fading?: readonly SculptedCrossFadeDraw[],
    deformOf?: (car: HuskCarPose) => DeformState | undefined,
    allPlanned?: readonly HuskPlanned[],
    paintOf?: (car: HuskCarPose) => HuskPaintOverride | null | undefined,
  ): SculptedModelDrawStats
  draw(pass: GPURenderPassEncoder, kind: 'solid' | 'glass' | 'aux', withReactive?: boolean, filter?: HuskGlassFilter): void
  /** True when the 3-target sculpted glass velocity+reactive pipeline (`glass1React`) is compiled and ready. */
  glassReactiveReady(): boolean
  /** Adds the cars of people in passive mode, to be drawn after all that is solid (ghost-look.ts `drawGhosts`). */
  ghosts(out: GhostDraw[]): void
  beginCastShadows(): void
  castShadow(modelId: string, planned: HuskPlanned, mask: number, origin: Vec3, deform?: DeformState): void
  finishCast(shadowOriginFallback?: Vec3): void
  recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1, cascadeGroup: GPUBindGroup): number
  ownsWheel(wheelId: number): boolean
  driverCabinFor<T extends { readonly seat: Vec3; readonly floorY: number; readonly ceilY: number; readonly halfW: number }>(
    modelId: string,
    size: Vec3,
    baseCabin: T,
  ): T | undefined
  seatPlacesFor(modelId: string, size: Vec3): { front?: Vec3; rearLeft?: Vec3; rearRight?: Vec3 } | undefined
  steeringGripLocalFor(
    modelId: string,
    size: Vec3,
    steerRad: number,
  ): { readonly left: Vec3; readonly right: Vec3 } | null
  statsFor(modelId: string): SculptedModelDrawStats | null
  streamStatsFor(modelId: string): SculptedStreamStats | null
  setLodControlsFor(modelId: string, controls: SculptedLodControls): boolean
  totalStats(): SculptedModelDrawStats
  unload(): void
}

export interface SculptedCarRuntimeOptions {
  readonly query?: Pick<URLSearchParams, 'get' | 'has'> | null
  readonly shippedSculpts?: ShippedSculpts
  readonly baseHref?: string
  /** Shipped 5-tier VLOD1 packages from `realm.sculpted` (`sf/build.ts`). */
  readonly shipped?: readonly ShippedSculptedPackage[]
  /** Per-model pose buffer capacity (defaults to `SCULPTED_MAX_INSTANCES = 256`). */
  readonly maxInstances?: number
  /** Optional crash-grid 3D texture cache tuning (`rebuildGap`, `keepFrames`). */
  readonly damageBridge?: VehicleDamageBridgeOptions
  /** Optional override for the L0 far-hold eviction window in seconds (defaults to 4.0 s). */
  readonly vlodEvictHoldSec?: number
  /** Maximum concurrent L0 cars (`0` on phones to stay on L1–L4 `_base.vlod` without downloading `_hi.glb`). */
  readonly maxL0?: number
  /** True while the opaque loader hides the world: uploads are not spread over frames then (`sliced-upload.ts`). */
  readonly unseen?: () => boolean
}
