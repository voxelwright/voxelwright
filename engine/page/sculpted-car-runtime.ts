// Vehicle-agnostic WebGPU pipeline & asset manager for sculpted glTF 2.0 cars (#2162, #2163).
// All pipelines route through `pipeline-registry.ts` (`createRenderPipelineAsync`, `warmPhase: 'first5m'`).
// Keeps settled opaque Early-Z pipelines (`LOD_DITHER = 0`, zero discard) strictly separate from
// dithered LOD cross-fade pipelines (`LOD_DITHER = 1`), skips detached panels and shattered panes
// via contiguous `batch.partRanges` with zero `discard`, and pre-sizes pose buffers for 256 instances.
import { DEPTH } from '../probe/gpu.ts'
import { VELOCITY_FORMAT, VIS_NORMAL_FORMAT } from './march.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'
import type { createHuskGpu, HuskLoaded } from './husk-view.ts'
import type { HuskStreetInput } from './husk-street.ts'
import { huskModelMatrix, type HuskCarPose, type HuskPlanned } from './husk-car.ts'
import type { HuskPaintOverride } from './husk-materials.ts'
import { writeVehicleSurface } from './vehicle-surface.ts'
import type { Wheels } from './wheels.ts'
import type { DeformState } from './crash-field.ts'
import {
  computeSculptedCrashTransform,
  createVehicleDamageBridge,
  extractCarDeformState,
  SCULPTED_CRASH_META_WORDS,
  writeIntactCrashMeta,
  writeSculptedCrashMeta,
  type SculptedCrashBinding,
  type SculptedCrashTransform,
  type VehicleDamageBridge,
  type VehicleDamageBridgeOptions,
  type VehicleDamageBridgeStats,
} from './vehicle-damage-bridge.ts'
import {
  computeSculptedHiddenMaskInto,
  type MutableSculptedHiddenMask,
} from './vehicle-damage-map.ts'
import {
  createPanelSpringState,
  hasActivePanelDamage,
  resetPanelSpringState,
  type PanelSpringState,
} from './vehicle-damage-panels.ts'
import {
  collectVehicleWheelSparks,
  DetachedWheelTracker,
  detachedWheelVisiblePartRangesInto,
  kmhToMps,
  WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD,
  wheelSparkAnchorWorld,
  writeDetachedWheelMatrix,
  type DetachedWheelRenderInstance,
  type DetachedWheelVisibleSpan,
  type WheelSparkSample,
} from './vehicle-damage-wheels.ts'
import { applyShreddedTiresToPartMask, TIRE_RIM_SPARK_MIN_SPEED_KMH } from './vehicle-damage-tires.ts'
import {
  emitGlassShatterShards,
  evaluateVehicleGlassDamage,
  extractSculptedPaneGeometry,
  type SculptedPaneGeometry,
} from './vehicle-damage-glass.ts'
import {
  computeUnderstructureRevealMask,
  filterUnderstructureRangesInto,
  resolveUnderstructurePipelineMode,
  UNDERSTRUCTURE_REVEAL_BIT,
  type UnderstructureVisibleSpan,
} from './vehicle-damage-understructure.ts'
import {
  decodeSculptedGlb,
  decodeSculptedVlod,
  SCULPTED_LOD_COUNT,
  SCULPTED_PART_ID,
  SCULPTED_VERTEX_STRIDE,
  type SculptedCarDecodeOptions,
  type SculptedCarDecoded,
  type SculptedDecodedBatch,
  type SculptedDecodedInfo,
  type SculptedRigBone,
  type SculptedTierKind,
  type SculptedUnderstructureAnchors,
  type SculptedVlodDecodeOptions,
  type SculptedVlodDecoded,
} from './sculpted-car-decode.ts'
import { withReleaseAssets, type ShippedSculpts } from './sculpted-car-release.ts'
import {
  createSculptedHiStreamTracker,
  SCULPTED_HI_EVICT_HOLD_SEC,
  SCULPTED_LOD_CAMERA_CUT_M,
  SculptedLodController,
  sculptedShadowTierFor,
  stepSculptedHiStream,
  type SculptedHiStreamState,
  type SculptedHiStreamTracker,
  type SculptedLodInput,
} from './sculpted-car-lod.ts'
import {
  defaultSculptedCarManifest,
  getSculptedCarManifest,
  resolveSculptedCarAssets,
  sculptedCarFit,
  type ResolvedSculptedCarAssets,
  type ResolvedSculptedTierAsset,
  type SculptedCarManifest,
  type ShippedSculptedPackage,
  type Vec3,
} from './sculpted-car-manifest.ts'
import {
  fillSculptedRig,
  SCULPTED_MODEL_PARAMS_WORDS,
  SCULPTED_POSE_LAYOUT,
  SCULPTED_POSE_WORDS,
  sculptedDriverCabin,
  sculptedDriverDoor,
  sculptedSteeringGripLocal,
  sculptedVisiblePartRanges,
  sculptedWheelKey,
  writeSculptedDamageScalars,
  writeSculptedLodDither,
  writeSculptedModelParams,
  writeSculptedPaintOverride,
  type SculptedDamageScalars,
  type SculptedDriverTelemetry,
  type SculptedVisibleSpan,
} from './sculpted-car-rig.ts'
import { SCULPTED_BINDINGS, SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from './sculpted-car-shader.ts'

/** Frozen per-model instance buffer capacity (50+ cars including 2x draws during LOD cross-fades). */
export const SCULPTED_MAX_INSTANCES = 256

type SculptedPipeKey =
  | 'solid0'
  | 'solid1'
  | 'glass0'
  | 'glass1'
  | 'aux'
  | 'solidDamaged0'
  | 'solidDamaged1'
  | 'glassDamaged0'
  | 'glassDamaged1'
  | 'auxDamaged'
  | 'solidDither0'
  | 'solidDither1'
  | 'glassDither0'
  | 'glassDither1'
  | 'auxDither'
  | 'solidDamagedDither0'
  | 'solidDamagedDither1'
  | 'glassDamagedDither0'
  | 'glassDamagedDither1'
  | 'auxDamagedDither'
  | 'shadow'
  | 'shadowDamaged'

interface TierInstanceRange {
  first: number
  count: number
}

interface RuntimeBatch extends SculptedDecodedBatch {
  group?: GPUBindGroup
  damagedGroups?: WeakMap<GPUTextureView, WeakMap<GPUTextureView, GPUBindGroup>>
}

interface TierTiming {
  fetchMs: number
  decodeMs: number
  stageMs: number
  geometryBytes: number
  textureBytes: number
  materialBytes: number
}

interface SculptedTierMesh {
  readonly tierKind: SculptedTierKind
  readonly info: SculptedDecodedInfo
  readonly rig: readonly SculptedRigBone[]
  readonly batches: RuntimeBatch[]
  readonly shadowCount: number
  readonly model: HuskLoaded
  readonly views: GPUTextureView[]
  readonly clamp: readonly boolean[]
  readonly timing: TierTiming
  readonly url: string
  /** True when this tier owns `model.frame` and `model.textures` (false for VLOD1 L2..L4 sharing L1's tables). */
  readonly ownsShared: boolean
}

interface PoseHistory {
  at: number
  readonly m: Float32Array
  ox: number
  oy: number
  oz: number
}

interface SculptedModelSlot {
  readonly id: string
  readonly manifest: SculptedCarManifest
  readonly assets: ResolvedSculptedCarAssets
  readonly modelParamsBuf: GPUBuffer
  /** Fixed L0..L4 tier slots (null when unloaded/absent; never shifted across LOD indices). */
  readonly tiers: (SculptedTierMesh | null)[]
  /** Optional mechanical under-structure GLB mesh revealed selectively on damage/door open (0 intact draws, #2188). */
  understructure: SculptedTierMesh | null
  /** Extracted or manifest-supplied radiator & engine-bay effect anchors (meters). */
  understructureAnchors: SculptedUnderstructureAnchors | null
  /** Measured decoded glass pane geometry & 4-corner windshield aperture from L0 hero GLB (#2186). */
  paneGeometry: SculptedPaneGeometry | null
  readonly dynamicBuf: GPUBuffer
  readonly dynamicCap: number
  readonly cpu: Float32Array
  readonly crashMetaBuf: GPUBuffer
  readonly crashMetaCpu: Float32Array
  readonly shadowBuf: GPUBuffer
  readonly shadowCap: number
  readonly shadowCrashMetaBuf: GPUBuffer
  readonly shadowCrashMetaCpu: Float32Array
  readonly shadowGroup: GPUBindGroup
  damagedShadowGroups: WeakMap<GPUTextureView, GPUBindGroup>
  readonly sunCpu: Float32Array
  readonly instPartMask: Uint32Array
  readonly instShatteredGlass: Uint8Array
  readonly instUnderstructureMask: Uint8Array
  readonly instCrashViews: (GPUTextureView | null)[]
  readonly instPrevCrashViews: (GPUTextureView | null)[]
  readonly detachedWheelRange: TierInstanceRange
  readonly detachedWheelCorners: Uint8Array
  readonly detachedWheelShredded: Uint8Array
  readonly shadowLod: Uint8Array
  readonly shadowDistM: Float32Array
  readonly shadowPartMask: Uint32Array
  readonly shadowShatteredGlass: Uint8Array
  readonly shadowCrashViews: (GPUTextureView | null)[]
  readonly shadowDetachedWheels: number[]
  readonly shadowDetachedWheelCorners: Uint8Array
  readonly shadowDetachedWheelShredded: Uint8Array
  readonly lod: SculptedLodController
  readonly hiStream: SculptedHiStreamTracker
  vlodMode: boolean
  hiSeq: number
  hiError: string | null
  hiPinned: boolean
  allowEvict: boolean
  evictHoldSec: number
  fadeEnabled: boolean
  forceTier: number | null
  baseGpuBytes: number
  hiGpuBytes: number
  baseRig: readonly SculptedRigBone[] | null
  lastEye: [number, number, number] | null
  lastStepMs: number
  preparedThisFrame: boolean
  nearestPlannedDistM: number
  lastByTier: readonly number[]
  lastActiveTransitions: number
  lastL0HeldAtL1: number
  lastNearestDistM: number
  ditherDrawsNow: number
  readonly history: Map<number, PoseHistory>
  readonly panelSprings: Map<number, PanelSpringState>
  readonly glassPaneMasks: Map<number, number>
  readonly carShreddedTires: Map<number, number>
  readonly ordered: HuskPlanned[]
  readonly settledRanges: TierInstanceRange[]
  readonly damagedSettledRanges: TierInstanceRange[]
  readonly fadingRanges: TierInstanceRange[]
  readonly damagedFadingRanges: TierInstanceRange[]
  readonly castCascades: [number[], number[]]
  readonly damagedCastCascades: [number[], number[]]
  totalCount: number
  carCount: number
  settledCount: number
  damagedSettledCount: number
  fadingCount: number
  damagedFadingCount: number
  casts: number
  boundLightBuf: GPUBuffer | null
  boundKnobBuf: GPUBuffer | null
  drawsNow: number
  solidDrawsNow: number
  trianglesNow: number
  shadowDrawsNow: number
  damagedCarsNow: number
  damagedDrawsNow: number
  understructureDrawsNow: number
  detachedWheelDrawsNow: number
}

export interface SculptedCrossFadeDraw {
  readonly planned: HuskPlanned
  /** Target fixed LOD tier index (`0..4`) for this half of the complementary cross-fade pair. */
  readonly tier: number
  /** `-1` outgoing mesh (keeps mask < cut), `+1` incoming mesh (keeps mask >= cut). */
  readonly mode: -1 | 1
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
  loadModel(modelId: string): Promise<SculptedLoadAssetResult>
  ensureHiLoaded(modelId: string): Promise<boolean>
  resetFrame(): void
  tickStreams(dtSec: number, heroModelIds?: ReadonlySet<string>): void
  sweepDamage(): number
  damageBridgeStats(): VehicleDamageBridgeStats
  planCar(modelId: string, planned: HuskPlanned, heroCarKey?: number): void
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
  draw(pass: GPURenderPassEncoder, kind: 'solid' | 'glass' | 'aux'): void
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
  /** Shipped 5-tier VLOD1 packages from `realm.sculpted` (`sf/build.mjs`). */
  readonly shipped?: readonly ShippedSculptedPackage[]
  /** Per-model pose buffer capacity (defaults to `SCULPTED_MAX_INSTANCES = 256`). */
  readonly maxInstances?: number
  /** Optional crash-grid 3D texture cache tuning (`rebuildGap`, `keepFrames`). */
  readonly damageBridge?: VehicleDamageBridgeOptions
  /** Optional override for the L0 far-hold eviction window in seconds (defaults to 4.0 s). */
  readonly vlodEvictHoldSec?: number
  /** Maximum concurrent L0 cars (`0` on phones to stay on L1–L4 `_base.vlod` without downloading `_hi.glb`). */
  readonly maxL0?: number
}

const VERTEX_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: SCULPTED_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x3' },
    { shaderLocation: 1, offset: 12, format: 'snorm16x4' },
    { shaderLocation: 2, offset: 20, format: 'snorm16x4' },
    { shaderLocation: 3, offset: 28, format: 'float32x2' },
    { shaderLocation: 4, offset: 36, format: 'unorm8x4' },
    { shaderLocation: 5, offset: 40, format: 'uint8x4' },
  ],
}

const SHADOW_VERTEX_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: SCULPTED_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x3' },
    { shaderLocation: 5, offset: 40, format: 'uint8x4' },
  ],
}

/** Decodes a sculpted GLB off the main thread in `sculpted-car-decode.ts` (falls back to sync in Node). */
export async function decodeSculptedGlbOffThread(
  bytes: ArrayBuffer,
  options: SculptedCarDecodeOptions,
): Promise<SculptedCarDecoded> {
  return decodeBytesOffThread(bytes, options)
}

async function decodeBytesOffThread(
  bytes: ArrayBuffer,
  options: SculptedCarDecodeOptions,
): Promise<SculptedCarDecoded> {
  if (typeof Worker === 'undefined') {
    return decodeSculptedGlb(bytes, options)
  }
  const worker = new Worker(new URL('./sculpted-car-decode.ts', import.meta.url), {
    type: 'module',
    name: 'sculpted-car-decode',
  })
  return new Promise<SculptedCarDecoded>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<SculptedCarDecoded | { error: string }>) => {
      const payload = ev.data
      if ('error' in payload) reject(new Error(payload.error))
      else resolve(payload)
    }
    worker.onerror = (ev: ErrorEvent) => reject(new Error(`SculptedCar decode worker error: ${ev.message}`))
    worker.postMessage({ kind: 'glb', bytes, options }, [bytes])
  }).finally(() => worker.terminate())
}

async function decodeVlodOffThread(
  bytes: ArrayBuffer,
  options: SculptedVlodDecodeOptions,
): Promise<SculptedVlodDecoded> {
  if (typeof Worker === 'undefined') {
    return decodeSculptedVlod(bytes, options)
  }
  const worker = new Worker(new URL('./sculpted-car-decode.ts', import.meta.url), {
    type: 'module',
    name: 'sculpted-car-vlod-decode',
  })
  return new Promise<SculptedVlodDecoded>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<SculptedVlodDecoded | { error: string }>) => {
      const payload = ev.data
      if ('error' in payload) reject(new Error(payload.error))
      else resolve(payload)
    }
    worker.onerror = (ev: ErrorEvent) => reject(new Error(`SculptedCar VLOD1 decode worker error: ${ev.message}`))
    worker.postMessage({ kind: 'vlod', bytes, options }, [bytes])
  }).finally(() => worker.terminate())
}

async function fetchAndDecodeVlod(
  asset: ResolvedSculptedTierAsset,
  manifest: SculptedCarManifest,
): Promise<{ decoded: SculptedVlodDecoded; fetchMs: number; decodeMs: number; url: string }> {
  let bytes: ArrayBuffer | null = null
  let chosenUrl = ''
  let lastError: unknown = null
  const fetchStart = performance.now()
  const fetchInit: RequestInit = asset.sha256 ? { cache: 'force-cache' } : { cache: 'no-store' }
  for (const url of asset.urls) {
    try {
      const response = await fetch(url, fetchInit)
      if (!response.ok) {
        lastError = new Error(`HTTP ${response.status} fetching ${url}`)
        continue
      }
      bytes = await response.arrayBuffer()
      chosenUrl = url
      break
    } catch (err) {
      lastError = err
    }
  }
  if (!bytes) {
    const detail = lastError instanceof Error ? lastError.message : String(lastError ?? 'no asset URLs')
    throw new Error(`SculptedCar "${manifest.id}": failed to fetch VLOD1 base (${detail})`)
  }
  const fetchMs = performance.now() - fetchStart
  const decodeStart = performance.now()
  const decoded = await decodeVlodOffThread(bytes, {
    expectedSha256: asset.sha256,
    defaultDoorOpenDegrees: manifest.door.defaultOpenDegrees,
  })
  return { decoded, fetchMs, decodeMs: performance.now() - decodeStart, url: chosenUrl }
}

async function fetchAndDecodeTier(
  tier: ResolvedSculptedTierAsset,
  manifest: SculptedCarManifest,
  tierKind: SculptedTierKind,
  optional: boolean,
  understructure = false,
): Promise<{ decoded: SculptedCarDecoded; fetchMs: number; decodeMs: number; url: string } | null> {
  let bytes: ArrayBuffer | null = null
  let chosenUrl = ''
  let lastError: unknown = null
  const fetchStart = performance.now()
  const fetchInit: RequestInit = tier.sha256 ? { cache: 'force-cache' } : { cache: 'no-store' }
  for (const url of tier.urls) {
    try {
      const response = await fetch(url, fetchInit)
      if (!response.ok) {
        lastError = new Error(`HTTP ${response.status} fetching ${url}`)
        continue
      }
      bytes = await response.arrayBuffer()
      chosenUrl = url
      break
    } catch (err) {
      lastError = err
    }
  }
  if (!bytes) {
    if (optional) return null
    const detail = lastError instanceof Error ? lastError.message : String(lastError ?? 'no asset URLs')
    throw new Error(`SculptedCar "${manifest.id}": failed to fetch GLB (${detail})`)
  }
  const fetchMs = performance.now() - fetchStart
  const decodeStart = performance.now()
  const decodeOptions: SculptedCarDecodeOptions = {
    expectedSha256: tier.sha256,
    materials: manifest.materials,
    rig: manifest.rig,
    display: manifest.display,
    defaultDoorOpenDegrees: manifest.door.defaultOpenDegrees,
    tierKind,
    expectedWheelbaseMeters: understructure ? undefined : manifest.wheelbaseMeters,
    ...(understructure ? { understructure: true, strictRig: false } : {}),
  }
  let decoded: SculptedCarDecoded
  try {
    decoded = await decodeBytesOffThread(bytes, decodeOptions)
  } catch (err) {
    if (optional) {
      const detail = err instanceof Error ? err.message : String(err)
      console.warn(`[SculptedCar] "${manifest.id}": optional ${understructure ? 'under-structure' : tierKind} tier failed to decode (${detail}); skipping tier`)
      return null
    }
    throw err
  }
  const decodeMs = performance.now() - decodeStart
  return { decoded, fetchMs, decodeMs, url: chosenUrl }
}

/**
 * Creates a unified, vehicle-agnostic WebGPU runtime for one or more opted-in sculpted car ids.
 * Returns `null` when no registered sculpted car ids are requested so stock HSK1 paths allocate nothing.
 */
export function createSculptedCarRuntime(
  device: GPUDevice,
  gpu: ReturnType<typeof createHuskGpu>,
  uniform: GPUBuffer,
  requestedIds: readonly string[],
  opts: SculptedCarRuntimeOptions = {},
): SculptedCarRuntime | null {
  const shippedList = opts.shipped ?? (opts.shippedSculpts as readonly ShippedSculptedPackage[] | undefined)
  const shippedById = new Map<string, ShippedSculptedPackage>()
  if (shippedList) {
    for (let i = 0; i < shippedList.length; i++) {
      const pkg = shippedList[i]
      // 5-GLB release sets (`lods.length === 4`) use `withReleaseAssets`;
      // two-file VLOD1 packages (`base` + `hi` without `lods`) use on-demand VLOD1 streaming.
      if (pkg && pkg.format === 'vlod1' && pkg.base?.url && !pkg.lods?.length) shippedById.set(pkg.id, pkg)
    }
  }
  const manifests: SculptedCarManifest[] = []
  const seen = new Set<string>()
  for (let i = 0; i < requestedIds.length; i++) {
    const id = requestedIds[i]
    if (seen.has(id)) continue
    const shippedPkg = shippedById.get(id)
    const manifest = getSculptedCarManifest(id) ?? (shippedPkg ? defaultSculptedCarManifest(id, shippedPkg.fit) : null)
    if (!manifest) continue
    seen.add(id)
    manifests.push(withReleaseAssets(manifest, opts.shippedSculpts ?? (opts.shipped as ShippedSculpts)))
  }
  if (!manifests.length) return null

  const maxInstances = Math.max(
    1,
    Math.min(
      SCULPTED_MAX_INSTANCES,
      typeof opts.maxInstances === 'number' && Number.isFinite(opts.maxInstances)
        ? Math.floor(opts.maxInstances)
        : SCULPTED_MAX_INSTANCES,
    ),
  )
  const F = GPUShaderStage.FRAGMENT
  const V = GPUShaderStage.VERTEX
  const damageBridge = createVehicleDamageBridge(device, opts.damageBridge)
  const drawLayout = device.createBindGroupLayout({
    label: 'sculpted-car-draw',
    entries: [
      { binding: SCULPTED_BINDINGS.UNIFORM, visibility: F | V, buffer: {} },
      { binding: SCULPTED_BINDINGS.ALBEDO_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, visibility: F, sampler: {} },
      { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, visibility: F, buffer: {} },
      { binding: SCULPTED_BINDINGS.KNOBS, visibility: F, buffer: {} },
      { binding: SCULPTED_BINDINGS.NORMAL_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.MATERIAL_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, visibility: V | F, texture: { viewDimension: '3d' } },
      { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, visibility: V | F, sampler: {} },
      { binding: SCULPTED_BINDINGS.POSE_STORAGE, visibility: F | V, buffer: { type: 'read-only-storage' } },
      { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, visibility: F, buffer: { type: 'read-only-storage' } },
      { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.SHEEN_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, visibility: F, sampler: {} },
      { binding: SCULPTED_BINDINGS.MODEL_PARAMS, visibility: F | V, buffer: {} },
      { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, visibility: V | F, buffer: { type: 'read-only-storage' } },
      { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, visibility: V, texture: { viewDimension: '3d' } },
    ],
  })
  const colorLayout = device.createPipelineLayout({
    label: 'sculpted-car-color',
    bindGroupLayouts: [drawLayout, gpu.worldLayout],
  })
  const shadowModelLayout = device.createBindGroupLayout({
    label: 'sculpted-car-shadow',
    entries: [
      { binding: SCULPTED_BINDINGS.SHADOW_CRASH_GRID_TEX, visibility: V, texture: { viewDimension: '3d' } },
      { binding: SCULPTED_BINDINGS.SHADOW_CRASH_SAMPLER, visibility: V, sampler: {} },
      { binding: SCULPTED_BINDINGS.SHADOW_POSE_STORAGE, visibility: V, buffer: { type: 'read-only-storage' } },
      { binding: SCULPTED_BINDINGS.SHADOW_CRASH_META_STORAGE, visibility: V, buffer: { type: 'read-only-storage' } },
    ],
  })

  const repeatSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    maxAnisotropy: 8,
    addressModeU: 'repeat',
    addressModeV: 'repeat',
  })
  const clampSampler = device.createSampler({
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    maxAnisotropy: 4,
  })
  const nearestSampler = device.createSampler({
    magFilter: 'nearest',
    minFilter: 'nearest',
    mipmapFilter: 'nearest',
  })

  const createPoseBuffer = (label: string, cap: number): GPUBuffer =>
    device.createBuffer({
      label,
      size: cap * SCULPTED_POSE_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })

  const createCrashMetaBuffer = (label: string, cap: number): GPUBuffer =>
    device.createBuffer({
      label,
      size: cap * SCULPTED_CRASH_META_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })

  const createShadowGroup = (
    id: string,
    poseBuffer: GPUBuffer,
    crashMetaBuffer: GPUBuffer,
    crashView: GPUTextureView,
    tag = 'intact',
  ): GPUBindGroup =>
    device.createBindGroup({
      label: `sculpted-shadow-bg-${id}-${tag}`,
      layout: shadowModelLayout,
      entries: [
        { binding: SCULPTED_BINDINGS.SHADOW_CRASH_GRID_TEX, resource: crashView },
        { binding: SCULPTED_BINDINGS.SHADOW_CRASH_SAMPLER, resource: damageBridge.sampler },
        { binding: SCULPTED_BINDINGS.SHADOW_POSE_STORAGE, resource: { buffer: poseBuffer } },
        { binding: SCULPTED_BINDINGS.SHADOW_CRASH_META_STORAGE, resource: { buffer: crashMetaBuffer } },
      ],
    })

  const slots: SculptedModelSlot[] = []
  const byId = new Map<string, SculptedModelSlot>()
  const defaultEvictHoldSec = typeof opts.vlodEvictHoldSec === 'number' && Number.isFinite(opts.vlodEvictHoldSec) && opts.vlodEvictHoldSec > 0
    ? opts.vlodEvictHoldSec
    : SCULPTED_HI_EVICT_HOLD_SEC

  for (const manifest of manifests) {
    const assets = resolveSculptedCarAssets(manifest, opts.query, opts.baseHref, shippedById.get(manifest.id) ?? null)
    const paramsData = writeSculptedModelParams(new Float32Array(SCULPTED_MODEL_PARAMS_WORDS), manifest)
    const modelParamsBuf = device.createBuffer({
      label: `sculpted-params-${manifest.id}`,
      size: SCULPTED_MODEL_PARAMS_WORDS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    device.queue.writeBuffer(modelParamsBuf, 0, paramsData)

    const dynamicBuf = createPoseBuffer(`sculpted-poses-${manifest.id}`, maxInstances)
    const crashMetaBuf = createCrashMetaBuffer(`sculpted-crash-meta-${manifest.id}`, maxInstances)
    const shadowBuf = createPoseBuffer(`sculpted-shadow-poses-${manifest.id}`, maxInstances)
    const shadowCrashMetaBuf = createCrashMetaBuffer(`sculpted-shadow-crash-meta-${manifest.id}`, maxInstances)
    const slot: SculptedModelSlot = {
      id: manifest.id,
      manifest,
      assets,
      modelParamsBuf,
      tiers: Array.from({ length: SCULPTED_LOD_COUNT }, () => null),
      understructure: null,
      understructureAnchors: manifest.understructureAnchors
        ? {
          radiatorAnchor: manifest.understructureAnchors.radiatorAnchor ?? null,
          engineBaySteamAnchor: manifest.understructureAnchors.engineBaySteamAnchor ?? null,
        }
        : null,
      paneGeometry: null,
      dynamicBuf,
      dynamicCap: maxInstances,
      cpu: new Float32Array(maxInstances * SCULPTED_POSE_WORDS),
      crashMetaBuf,
      crashMetaCpu: new Float32Array(maxInstances * SCULPTED_CRASH_META_WORDS),
      shadowBuf,
      shadowCap: maxInstances,
      shadowCrashMetaBuf,
      shadowCrashMetaCpu: new Float32Array(maxInstances * SCULPTED_CRASH_META_WORDS),
      shadowGroup: createShadowGroup(manifest.id, shadowBuf, shadowCrashMetaBuf, damageBridge.fallbackView, 'intact'),
      damagedShadowGroups: new WeakMap(),
      sunCpu: new Float32Array(maxInstances * SCULPTED_POSE_WORDS),
      instPartMask: new Uint32Array(maxInstances),
      instShatteredGlass: new Uint8Array(maxInstances),
      instUnderstructureMask: new Uint8Array(maxInstances),
      instCrashViews: Array.from({ length: maxInstances }, () => null),
      instPrevCrashViews: Array.from({ length: maxInstances }, () => null),
      detachedWheelRange: { first: 0, count: 0 },
      detachedWheelCorners: new Uint8Array(maxInstances),
      detachedWheelShredded: new Uint8Array(maxInstances),
      shadowLod: new Uint8Array(maxInstances),
      shadowDistM: new Float32Array(maxInstances),
      shadowPartMask: new Uint32Array(maxInstances),
      shadowShatteredGlass: new Uint8Array(maxInstances),
      shadowCrashViews: Array.from({ length: maxInstances }, () => null),
      shadowDetachedWheels: [],
      shadowDetachedWheelCorners: new Uint8Array(maxInstances),
      shadowDetachedWheelShredded: new Uint8Array(maxInstances),
      lod: new SculptedLodController({ ...(opts.maxL0 !== undefined ? { maxL0: Math.max(0, Math.floor(opts.maxL0)) } : {}) }),
      hiStream: createSculptedHiStreamTracker(),
      vlodMode: Boolean(assets.vlodBase),
      hiSeq: 0,
      hiError: null,
      hiPinned: false,
      allowEvict: true,
      evictHoldSec: defaultEvictHoldSec,
      fadeEnabled: true,
      forceTier: null,
      baseGpuBytes: 0,
      hiGpuBytes: 0,
      baseRig: null,
      lastEye: null,
      lastStepMs: 0,
      preparedThisFrame: false,
      nearestPlannedDistM: Infinity,
      lastByTier: [0, 0, 0, 0, 0, 0],
      lastActiveTransitions: 0,
      lastL0HeldAtL1: 0,
      lastNearestDistM: Infinity,
      ditherDrawsNow: 0,
      history: new Map(),
      panelSprings: new Map(),
      glassPaneMasks: new Map(),
      carShreddedTires: new Map(),
      ordered: [],
      settledRanges: Array.from({ length: SCULPTED_LOD_COUNT }, () => ({ first: 0, count: 0 })),
      damagedSettledRanges: Array.from({ length: SCULPTED_LOD_COUNT }, () => ({ first: 0, count: 0 })),
      fadingRanges: Array.from({ length: SCULPTED_LOD_COUNT }, () => ({ first: 0, count: 0 })),
      damagedFadingRanges: Array.from({ length: SCULPTED_LOD_COUNT }, () => ({ first: 0, count: 0 })),
      castCascades: [[], []],
      damagedCastCascades: [[], []],
      totalCount: 0,
      carCount: 0,
      settledCount: 0,
      damagedSettledCount: 0,
      fadingCount: 0,
      damagedFadingCount: 0,
      casts: 0,
      boundLightBuf: null,
      boundKnobBuf: null,
      drawsNow: 0,
      solidDrawsNow: 0,
      trianglesNow: 0,
      shadowDrawsNow: 0,
      damagedCarsNow: 0,
      damagedDrawsNow: 0,
      understructureDrawsNow: 0,
      detachedWheelDrawsNow: 0,
    }
    slots.push(slot)
    byId.set(manifest.id, slot)
  }

  let unloaded = false
  let frameNo = 0
  let frameAdvancedSincePrepare = false
  let detachedUpdatedFrame = -1
  let velocityFlag = 0
  let worldGroupNow: GPUBindGroup | null = null
  let wheelsNow: HuskStreetInput['wheels']
  let rainNow = 0
  let simTimeNow = 0
  let dtSecNow = 1 / 60
  const detachedWheelTracker = new DetachedWheelTracker()
  const EMPTY_WHEEL_SPARKS: readonly WheelSparkSample[] = Object.freeze([])
  const wheelSparksBuf: WheelSparkSample[] = []
  let wheelSparkCount = 0
  let shadowOriginNow: Vec3 | null = null
  const wheelSparkPerCarScratch: WheelSparkSample[] = []
  const detachedWheelListScratch: DetachedWheelRenderInstance[] = []
  const detachedWheelSpanScratch: DetachedWheelVisibleSpan[] = []
  const underSpanScratch: UnderstructureVisibleSpan[] = []
  const rollsScratch: [number, number, number, number] = [0, 0, 0, 0]
  const rootSparkScratch = new Float64Array(16)
  const ownedWheelIds = new Set<number>()
  const warnedCap = new Set<string>()
  const warnedShadowCap = new Set<string>()
  const warnedTrafficFallback = new Set<string>()
  const visibleSpanScratch: SculptedVisibleSpan[] = []
  const glassCrackScratch: [number, number, number, number] = [0, 0, 0, 0]
  const hiddenMaskInputScratch: {
    partMask?: number
    shatteredGlass?: number
    detachedPanels?: number
    detachedWheels?: number
    wrecked?: boolean
    glassCrack?: ArrayLike<number> | null
  } = {}
  const hiddenMaskOutScratch: MutableSculptedHiddenMask = {
    partMask: 0xffffffff,
    hiddenPartMask: 0,
    shatteredGlass: 0,
    hiddenPaneMask: 0,
    hasHidden: false,
    tierKind: 'hero',
  }
  const rigKinScratch: {
    speedKmh?: number
    dtSec?: number
    simTimeSec?: number
    frameNo?: number
  } = {}
  const rigDamageScratch: {
    panelHealth?: readonly number[] | null
    detachedPanels?: number
    wheelHealth?: readonly number[] | null
    detachedWheels?: number
    tirePressure?: readonly number[] | null
    tireShredded?: number
    front?: 0 | 1 | 2 | 3
    wrecked?: boolean
    speedMps?: number
    grounded?: boolean
    paintOverride?: HuskPaintOverride | null
    kinematics?: typeof rigKinScratch
    simTimeSec?: number
    frameNo?: number
    springState?: PanelSpringState | null
  } = {}
  const underRevealInputScratch: {
    panelHealth?: readonly number[] | null
    detachedPanels?: number
    detachedWheels?: number
    wheelHealth?: readonly number[] | null
    doorFL?: number
    doorFR?: number
    hoodDamage?: number
    hullCrush?: readonly number[] | null
    front?: 0 | 1 | 2 | 3
    deform?: DeformState | null
    partMask?: number
  } = {}

  const detachedWheelsMaskForCar = (
    car: HuskCarPose,
    wheels: Wheels['state'] | undefined,
  ): number => {
    let mask = (car.detachedWheels ?? 0) & 0x0f
    const st = wheels?.get(sculptedWheelKey(car.key))
    const corners = st?.wheels
    if (corners) {
      for (let c = 0; c < 4; c++) {
        if (corners[c]?.detached) mask |= 1 << c
      }
    }
    return mask & 0x0f
  }

  const hiddenMaskForCar = (
    car: HuskCarPose,
    tierKind: SculptedTierKind,
    wheels: Wheels['state'] | undefined,
  ) => {
    const detachedWheels = detachedWheelsMaskForCar(car, wheels)
    let anyGlass = false
    glassCrackScratch[0] = 0
    glassCrackScratch[1] = 0
    glassCrackScratch[2] = 0
    glassCrackScratch[3] = 0
    const hide = car.hide
    for (let h = 0; h < hide.length; h++) {
      const gc = hide[h]?.deform?.glassCrack
      if (!gc) continue
      for (let z = 0; z < 4; z++) {
        const v = gc[z] ?? 0
        if (Number.isFinite(v) && v > glassCrackScratch[z]) {
          glassCrackScratch[z] = v
          anyGlass = true
        }
      }
    }
    const shredded = (car.tireShredded ?? 0) & 0x0f
    hiddenMaskInputScratch.partMask =
      shredded !== 0 ? applyShreddedTiresToPartMask(car.partMask ?? 0xffffffff, shredded) : car.partMask
    hiddenMaskInputScratch.shatteredGlass = car.shatteredGlass
    hiddenMaskInputScratch.detachedPanels = car.detachedPanels
    hiddenMaskInputScratch.detachedWheels = detachedWheels
    hiddenMaskInputScratch.wrecked = Boolean(car.wrecked)
    hiddenMaskInputScratch.glassCrack = anyGlass ? glassCrackScratch : null
    return computeSculptedHiddenMaskInto(hiddenMaskInputScratch, tierKind, hiddenMaskOutScratch)
  }

  const pipes: Partial<Record<SculptedPipeKey, GPURenderPipeline>> = {}
  let warmedFormat: GPUTextureFormat | null = null
  let colorModuleCache: GPUShaderModule | null = null
  let warmInFlight: Promise<void> | null = null

  const hasVlodModels = slots.some((s) => s.vlodMode)
  const hasAnyLoadedTier = (slot: SculptedModelSlot): boolean => {
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      if (slot.tiers[t]) return true
    }
    return false
  }
  const destroyTier = (tier: SculptedTierMesh): void => {
    if (tier.ownsShared) {
      gpu.destroy(tier.model)
    } else {
      tier.model.vertex.destroy()
      tier.model.index.destroy()
    }
  }
  const destroyAllTiers = (slot: SculptedModelSlot): void => {
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      const tier = slot.tiers[t]
      if (tier) destroyTier(tier)
      slot.tiers[t] = null
    }
    if (slot.understructure) {
      destroyTier(slot.understructure)
      slot.understructure = null
    }
    slot.baseGpuBytes = 0
    slot.hiGpuBytes = 0
    slot.baseRig = null
  }

  const resolveLoadedTierIdx = (slot: SculptedModelSlot, wanted: number): number => {
    const start = Math.max(0, Math.min(wanted, SCULPTED_LOD_COUNT - 1))
    for (let t = start; t >= 0; t--) {
      if (slot.tiers[t]) return t
    }
    for (let t = start + 1; t < SCULPTED_LOD_COUNT; t++) {
      if (slot.tiers[t]) return t
    }
    return -1
  }

  const coarsestLoadedTierIdx = (slot: SculptedModelSlot): number => {
    for (let t = SCULPTED_LOD_COUNT - 1; t >= 0; t--) {
      if (slot.tiers[t]) return t
    }
    return -1
  }

  async function compileShaderModule(code: string, label: string): Promise<GPUShaderModule> {
    const module = device.createShaderModule({ label, code })
    const info = await module.getCompilationInfo()
    const errors = info.messages.filter((m) => m.type === 'error')
    if (errors.length) {
      throw new Error(`SculptedCar shader "${label}": ${errors.map((e) => `${e.lineNum}: ${e.message}`).join(' | ')}`)
    }
    return module
  }

  async function warm(format: GPUTextureFormat, warmShadows = true, warmDither = false): Promise<void> {
    if (unloaded) return
    const wantDither = warmDither || hasVlodModels
    const baseReady =
      warmedFormat === format &&
      Boolean(
        pipes.solid0 &&
          pipes.solid1 &&
          pipes.glass0 &&
          pipes.glass1 &&
          pipes.aux &&
          pipes.solidDamaged0 &&
          pipes.solidDamaged1 &&
          pipes.glassDamaged0 &&
          pipes.glassDamaged1 &&
          pipes.auxDamaged,
      )
    const shadowReady = !warmShadows || Boolean(pipes.shadow && pipes.shadowDamaged)
    const ditherReady =
      !wantDither ||
      Boolean(
        pipes.solidDither0 &&
          pipes.solidDither1 &&
          pipes.glassDither0 &&
          pipes.glassDither1 &&
          pipes.auxDither &&
          pipes.solidDamagedDither0 &&
          pipes.solidDamagedDither1 &&
          pipes.glassDamagedDither0 &&
          pipes.glassDamagedDither1 &&
          pipes.auxDamagedDither,
      )
    if (baseReady && shadowReady && ditherReady) return
    if (warmInFlight) {
      await warmInFlight
      return warm(format, warmShadows, wantDither)
    }

    warmInFlight = (async () => {
      const needColor = !colorModuleCache || warmedFormat !== format
      const needShadow = warmShadows && (!pipes.shadow || !pipes.shadowDamaged)
      const [colorModule, shadowModule]: [GPUShaderModule, GPUShaderModule | null] = await Promise.all([
        needColor ? compileShaderModule(SCULPTED_CAR_COLOR_WGSL, 'sculpted-car-pbr') : Promise.resolve(colorModuleCache!),
        needShadow ? compileShaderModule(SCULPTED_CAR_SHADOW_WGSL, 'sculpted-car-shadow') : Promise.resolve(null),
      ])
      if (unloaded) return
      colorModuleCache = colorModule

      const reg = (key: SculptedPipeKey, desc: GPURenderPipelineDescriptor) =>
        createRenderPipelineAsync(device, { ...desc, label: `sculpted-car-${key}` }, { warmPhase: 'first5m' }).then((p) => {
          if (!unloaded) pipes[key] = p
        })

      const makeColor = (glass: boolean, vel: boolean, dither: boolean, damaged: boolean, aux = false) => {
        const blend: GPUBlendState = {
          color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        }
        const targets: GPUColorTargetState[] = [{ format: aux ? VIS_NORMAL_FORMAT : format, ...(glass ? { blend } : {}) }]
        if (vel) targets.push({ format: VELOCITY_FORMAT, ...(glass ? { writeMask: 0 } : {}) })
        const suffix = dither ? '_dither' : ''
        // Settled Early-Z entry points (`fs_sculpted*`) contain zero `discard` statements;
        // optional cross-fade entry points (`fs_sculpted*_dither`) apply complementary IGN dither.
        const entryPoint =
          (aux
            ? 'fs_sculpted_aux'
            : glass
              ? (vel ? 'fs_sculpted_glass_vel' : 'fs_sculpted_glass')
              : (vel ? 'fs_sculpted_vel' : 'fs_sculpted')) + suffix
        const key: SculptedPipeKey = aux
          ? (damaged ? (dither ? 'auxDamagedDither' : 'auxDamaged') : (dither ? 'auxDither' : 'aux'))
          : glass
            ? (damaged
              ? (dither ? (vel ? 'glassDamagedDither1' : 'glassDamagedDither0') : (vel ? 'glassDamaged1' : 'glassDamaged0'))
              : (dither ? (vel ? 'glassDither1' : 'glassDither0') : (vel ? 'glass1' : 'glass0')))
            : (damaged
              ? (dither ? (vel ? 'solidDamagedDither1' : 'solidDamagedDither0') : (vel ? 'solidDamaged1' : 'solidDamaged0'))
              : (dither ? (vel ? 'solidDither1' : 'solidDither0') : (vel ? 'solid1' : 'solid0')))
        const deformConstants = { SCULPTED_CRASH_DEFORM: damaged ? 1 : 0 }
        return reg(key, {
          layout: colorLayout,
          vertex: { module: colorModule, entryPoint: 'vs_sculpted', buffers: [VERTEX_LAYOUT], constants: deformConstants },
          fragment: { module: colorModule, entryPoint, targets, ...(aux ? {} : { constants: deformConstants }) },
          primitive: { cullMode: 'none' },
          depthStencil: {
            format: DEPTH,
            depthWriteEnabled: !glass && !aux,
            depthCompare: aux ? 'greater-equal' : 'greater',
          },
        })
      }

      const tasks: Promise<unknown>[] = []
      if (!baseReady) {
        // Settled opaque/glass Early-Z intact AND damaged pipelines (guaranteed zero discard, prewarmed together).
        for (const damaged of [false, true]) {
          tasks.push(
            makeColor(false, false, false, damaged),
            makeColor(false, true, false, damaged),
            makeColor(true, false, false, damaged),
            makeColor(true, true, false, damaged),
            makeColor(false, false, false, damaged, true),
          )
        }
      }
      if (wantDither && (!ditherReady || warmedFormat !== format)) {
        // Optional LOD cross-fade intact AND damaged pipelines (dedicated *_dither entry points).
        for (const damaged of [false, true]) {
          tasks.push(
            makeColor(false, false, true, damaged),
            makeColor(false, true, true, damaged),
            makeColor(true, false, true, damaged),
            makeColor(true, true, true, damaged),
            makeColor(false, false, true, damaged, true),
          )
        }
      }
      if (warmShadows && shadowModule) {
        tasks.push(
          gpu.warmShadowPipelineFor('solid').then((standard) => {
            const cascadeLayout = device.createPipelineLayout({
              label: 'sculpted-car-cascade',
              bindGroupLayouts: [standard.getBindGroupLayout(0), shadowModelLayout],
            })
            const makeShadow = (key: 'shadow' | 'shadowDamaged', damaged: boolean) =>
              reg(key, {
                layout: cascadeLayout,
                vertex: {
                  module: shadowModule,
                  entryPoint: 'vs_sculpted_shadow',
                  buffers: [SHADOW_VERTEX_LAYOUT],
                  constants: { SCULPTED_CRASH_DEFORM: damaged ? 1 : 0 },
                },
                primitive: { cullMode: 'none' },
                depthStencil: {
                  format: 'depth32float',
                  depthWriteEnabled: true,
                  depthCompare: 'less',
                  depthBias: 1,
                  depthBiasSlopeScale: 1.5,
                },
              })
            return Promise.all([makeShadow('shadow', false), makeShadow('shadowDamaged', true)])
          }),
        )
      }

      await Promise.all(tasks)
      if (!unloaded) warmedFormat = format
    })().finally(() => {
      warmInFlight = null
    })

    return warmInFlight
  }

  function uploadTier(
    slot: SculptedModelSlot,
    decoded: SculptedCarDecoded,
    fetchMs: number,
    decodeMs: number,
    url: string,
    tierIdx: number,
  ): SculptedTierMesh {
    const stageStart = performance.now()
    const { info, images, geo, indices, mats, rig, batches, shadowCount } = decoded
    const tierTag = tierIdx === 0 ? '' : tierIdx === 1 ? 'traffic-' : `lod${tierIdx}-`
    const prefix = `sculpted-${slot.id}-${tierTag}`
    const alloc = (name: string, src: ArrayBuffer, usage: GPUBufferUsageFlags): GPUBuffer => {
      const alignedSize = Math.max(4, (src.byteLength + 3) & ~3)
      const buf = device.createBuffer({ label: prefix + name, usage, size: alignedSize, mappedAtCreation: true })
      new Uint8Array(buf.getMappedRange(), 0, src.byteLength).set(new Uint8Array(src))
      buf.unmap()
      return buf
    }
    const vbo = alloc('vertex', geo, GPUBufferUsage.VERTEX)
    const ibo = alloc('index', indices.buffer as ArrayBuffer, GPUBufferUsage.INDEX)
    const matBuf = alloc('materials', mats.buffer as ArrayBuffer, GPUBufferUsage.STORAGE)

    let textureBytes = 0
    const allImages = [
      ...images,
      {
        name: 'white-fallback',
        levels: [new Uint8Array([255, 255, 255, 255])],
        width: 1,
        height: 1,
        srgb: false,
        nearest: true,
        kind: 'linear' as const,
        clamp: true,
      },
    ]
    const textures = allImages.map((im) => {
      const tex = device.createTexture({
        label: `${prefix}${im.name}`,
        format: im.srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
        size: [im.width, im.height],
        mipLevelCount: im.levels.length,
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      })
      for (let k = 0; k < im.levels.length; k++) {
        const level = im.levels[k]
        const w = Math.max(1, im.width >> k)
        const h = Math.max(1, im.height >> k)
        device.queue.writeTexture({ texture: tex, mipLevel: k }, level as Uint8Array<ArrayBuffer>, { bytesPerRow: w * 4 }, [w, h])
        textureBytes += level.byteLength
      }
      return tex
    })

    const { fineCellsPerMeter } = sculptedCarFit(slot.manifest)
    const mirrorPair = (p: Vec3): [number, number, number][] => [
      [p[0] * fineCellsPerMeter, p[1] * fineCellsPerMeter, -p[2] * fineCellsPerMeter],
      [p[0] * fineCellsPerMeter, p[1] * fineCellsPerMeter, p[2] * fineCellsPerMeter],
    ]
    const exhaustTips: [number, number, number][] = slot.manifest.lamps.exhaustTipsMeters.map((p) => [
      p[0] * fineCellsPerMeter,
      p[1] * fineCellsPerMeter,
      p[2] * fineCellsPerMeter,
    ])

    const views = textures.map((t) => t.createView())
    const clamp = allImages.map((im) => im.clamp)
    const model: HuskLoaded = {
      vertex: vbo,
      index: ibo,
      frame: matBuf,
      textures,
      driverDoor: rig[1]?.present ? sculptedDriverDoor(rig[1], slot.manifest) : undefined,
      passengerDoor: rig[2]?.present ? sculptedDriverDoor(rig[2], slot.manifest) : undefined,
      paintRefLum: 1,
      levelRanges: [],
      draws: [],
      levels: [{ level: 0, triangles: info.triangles, draws: [] }],
      header: {
        parts: [],
        wheels: [],
        lengthMm: slot.manifest.lengthMm,
        lamps: {
          head: mirrorPair(slot.manifest.lamps.headMeters),
          tail: mirrorPair(slot.manifest.lamps.tailMeters),
        },
        exhaustTips,
      },
    }

    const runtimeBatches: RuntimeBatch[] = batches.map((b) => ({ ...b }))
    const timing: TierTiming = {
      fetchMs,
      decodeMs,
      stageMs: performance.now() - stageStart,
      geometryBytes: vbo.size + ibo.size,
      textureBytes,
      materialBytes: matBuf.size,
    }
    return {
      tierKind: info.tierKind,
      info,
      rig,
      batches: runtimeBatches,
      shadowCount,
      model,
      views,
      clamp,
      timing,
      url,
      ownsShared: true,
    }
  }

  function uploadVlodBase(
    slot: SculptedModelSlot,
    decoded: SculptedVlodDecoded,
    fetchMs: number,
    decodeMs: number,
    url: string,
  ): { primary: SculptedTierMesh; allTiers: HuskLoaded[] } {
    const stageStart = performance.now()
    const prefix = `sculpted-${slot.id}-vlod-`
    const alloc = (name: string, src: ArrayBuffer, usage: GPUBufferUsageFlags): GPUBuffer => {
      const alignedSize = Math.max(4, (src.byteLength + 3) & ~3)
      const buf = device.createBuffer({ label: prefix + name, usage, size: alignedSize, mappedAtCreation: true })
      new Uint8Array(buf.getMappedRange(), 0, src.byteLength).set(new Uint8Array(src))
      buf.unmap()
      return buf
    }
    const matBuf = alloc('materials', decoded.mats.buffer as ArrayBuffer, GPUBufferUsage.STORAGE)

    let textureBytes = 0
    const allImages = [
      ...decoded.images,
      {
        name: 'white-fallback',
        levels: [new Uint8Array([255, 255, 255, 255])],
        width: 1,
        height: 1,
        srgb: false,
        nearest: true,
        kind: 'linear' as const,
        clamp: true,
      },
    ]
    const sharedTextures = allImages.map((im) => {
      const tex = device.createTexture({
        label: `${prefix}${im.name}`,
        format: im.srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
        size: [im.width, im.height],
        mipLevelCount: im.levels.length,
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      })
      for (let k = 0; k < im.levels.length; k++) {
        const level = im.levels[k]
        const w = Math.max(1, im.width >> k)
        const h = Math.max(1, im.height >> k)
        device.queue.writeTexture({ texture: tex, mipLevel: k }, level as Uint8Array<ArrayBuffer>, { bytesPerRow: w * 4 }, [w, h])
        textureBytes += level.byteLength
      }
      return tex
    })
    const views = sharedTextures.map((t) => t.createView())
    const clamp = allImages.map((im) => im.clamp)

    const { fineCellsPerMeter } = sculptedCarFit(slot.manifest)
    const mirrorPair = (p: Vec3): [number, number, number][] => [
      [p[0] * fineCellsPerMeter, p[1] * fineCellsPerMeter, -p[2] * fineCellsPerMeter],
      [p[0] * fineCellsPerMeter, p[1] * fineCellsPerMeter, p[2] * fineCellsPerMeter],
    ]
    const exhaustTips: [number, number, number][] = slot.manifest.lamps.exhaustTipsMeters.map((p) => [
      p[0] * fineCellsPerMeter,
      p[1] * fineCellsPerMeter,
      p[2] * fineCellsPerMeter,
    ])
    const baseHeader: HuskLoaded['header'] = {
      parts: [],
      wheels: [],
      lengthMm: slot.manifest.lengthMm,
      lamps: {
        head: mirrorPair(slot.manifest.lamps.headMeters),
        tail: mirrorPair(slot.manifest.lamps.tailMeters),
      },
      exhaustTips,
    }

    let totalGeomBytes = 0
    const allTiers: HuskLoaded[] = []
    let primary: SculptedTierMesh | null = null
    const levelSummaries: { level: number; triangles: number; draws: [] }[] = []

    for (const td of decoded.tiers) {
      const ownsShared = td.level === 1
      const vbo = alloc(`l${td.level}-vertex`, td.geo, GPUBufferUsage.VERTEX)
      const ibo = alloc(`l${td.level}-index`, td.indices.buffer as ArrayBuffer, GPUBufferUsage.INDEX)
      totalGeomBytes += vbo.size + ibo.size
      const model: HuskLoaded = {
        vertex: vbo,
        index: ibo,
        frame: matBuf,
        textures: ownsShared ? sharedTextures : [],
        driverDoor: decoded.rig[1]?.present ? sculptedDriverDoor(decoded.rig[1], slot.manifest) : undefined,
        passengerDoor: decoded.rig[2]?.present ? sculptedDriverDoor(decoded.rig[2], slot.manifest) : undefined,
        paintRefLum: 1,
        levelRanges: [],
        draws: [],
        levels: [{ level: td.level, triangles: td.triangles, draws: [] }],
        header: baseHeader,
      }
      const info: SculptedDecodedInfo = {
        sha256: decoded.info.sha256,
        sceneName: decoded.info.name,
        tierKind: td.tierKind,
        bytes: decoded.info.bytes,
        vertices: td.vertices,
        triangles: td.triangles,
        counts: td.counts,
        shadowTriangles: Math.round(td.shadowCount / 3),
        batches: td.batches.length,
        primitives: td.batches.length,
        nodes: decoded.rig.length,
        materials: decoded.info.materials,
        textures: decoded.info.textures,
        rigPresentMask: 0xffff,
        missingBones: [],
        hasInterior: td.counts.interior > 0,
        hasGlass: td.counts.glass > 0,
        hasCabinControls: td.level === 1,
        hasSeparateRotors: false,
        wheelbaseMeters: null,
        geometryMs: decoded.info.geometryMs,
        decodeMs: decoded.info.decodeMs,
      }
      const mesh: SculptedTierMesh = {
        tierKind: td.tierKind,
        info,
        rig: decoded.rig,
        batches: td.batches.map((b) => ({ ...b })),
        shadowCount: td.shadowCount,
        model,
        views,
        clamp,
        timing: {
          fetchMs,
          decodeMs,
          stageMs: performance.now() - stageStart,
          geometryBytes: vbo.size + ibo.size,
          textureBytes: ownsShared ? textureBytes : 0,
          materialBytes: ownsShared ? matBuf.size : 0,
        },
        url,
        ownsShared,
      }
      slot.tiers[td.level] = mesh
      allTiers.push(model)
      levelSummaries.push({ level: td.level, triangles: td.triangles, draws: [] })
      if (td.level === 1) primary = mesh
    }

    if (!primary) throw new Error(`SculptedCar "${slot.id}": VLOD1 base missing required L1 tier`)
    primary.model.levels = levelSummaries
    slot.baseRig = decoded.rig
    slot.baseGpuBytes = totalGeomBytes + textureBytes + matBuf.size
    return { primary, allTiers }
  }

  function evictHi(slot: SculptedModelSlot, countEviction = false): void {
    slot.hiSeq++
    const doomed = slot.tiers[0]
    slot.tiers[0] = null
    slot.hiGpuBytes = 0
    if (countEviction && doomed) {
      slot.hiStream.evictions++
    }
    slot.hiStream.state = 'unloaded'
    slot.hiStream.farSeconds = 0
    if (doomed) {
      void device.queue.onSubmittedWorkDone().then(
        () => { destroyTier(doomed) },
        () => { destroyTier(doomed) },
      )
    }
  }

  async function requestHiLoad(slot: SculptedModelSlot): Promise<boolean> {
    if (unloaded) return false
    if (slot.tiers[0] && slot.hiStream.state === 'resident') return true
    const seq = ++slot.hiSeq
    slot.hiStream.state = 'loading'
    slot.hiError = null
    try {
      const [data, underData] = await Promise.all([
        fetchAndDecodeTier(slot.assets.near, slot.manifest, 'hero', false),
        !slot.understructure && slot.assets.understructure
          ? fetchAndDecodeTier(slot.assets.understructure, slot.manifest, 'coarse', !slot.assets.understructure.sha256, true)
          : Promise.resolve(null),
      ])
      if (unloaded || seq !== slot.hiSeq || !data) return false
      const uploaded = uploadTier(slot, data.decoded, data.fetchMs, data.decodeMs, data.url, 0)
      let underMesh: SculptedTierMesh | null = null
      if (underData && !slot.understructure) {
        underMesh = uploadTier(slot, underData.decoded, underData.fetchMs, underData.decodeMs, underData.url, 9)
      }
      await device.queue.onSubmittedWorkDone()
      if (unloaded || seq !== slot.hiSeq) {
        destroyTier(uploaded)
        if (underMesh) destroyTier(underMesh)
        return false
      }
      const prev = slot.tiers[0]
      slot.tiers[0] = uploaded
      slot.paneGeometry = extractSculptedPaneGeometry(data.decoded)
      if (underMesh && underData && !slot.understructure) {
        slot.understructure = underMesh
        const parsedAnchors = underData.decoded.understructureAnchors
        slot.understructureAnchors = {
          radiatorAnchor: parsedAnchors?.radiatorAnchor ?? slot.manifest.understructureAnchors?.radiatorAnchor ?? null,
          engineBaySteamAnchor:
            parsedAnchors?.engineBaySteamAnchor ?? slot.manifest.understructureAnchors?.engineBaySteamAnchor ?? null,
        }
        if (slot.boundLightBuf && slot.boundKnobBuf) {
          for (const batch of underMesh.batches) {
            batch.damagedGroups = undefined
            batch.group = createBatchBindGroup(
              slot,
              underMesh,
              batch,
              slot.boundLightBuf,
              slot.boundKnobBuf,
              damageBridge.fallbackView,
              damageBridge.fallbackView,
              'under-intact',
            )
          }
        }
      }
      slot.hiGpuBytes = uploaded.timing.geometryBytes + uploaded.timing.textureBytes + uploaded.timing.materialBytes
      slot.hiStream.state = 'resident'
      if (slot.boundLightBuf && slot.boundKnobBuf) {
        for (const batch of uploaded.batches) {
          batch.damagedGroups = undefined
          batch.group = createBatchBindGroup(
            slot,
            uploaded,
            batch,
            slot.boundLightBuf,
            slot.boundKnobBuf,
            damageBridge.fallbackView,
            damageBridge.fallbackView,
            'intact',
          )
        }
      }
      if (prev) {
        void device.queue.onSubmittedWorkDone().then(
          () => { destroyTier(prev) },
          () => { destroyTier(prev) },
        )
      }
      return true
    } catch (err) {
      if (seq === slot.hiSeq) {
        slot.hiError = err instanceof Error ? err.message : String(err)
        slot.hiStream.state = 'error'
        slot.hiStream.errorSeconds = 0
        console.warn(`[SculptedCar] "${slot.id}": on-demand _hi.glb load failed (${slot.hiError}); holding L1`)
      }
      return false
    }
  }

  async function ensureHiLoaded(modelId: string): Promise<boolean> {
    const slot = byId.get(modelId)
    if (!slot || unloaded) return false
    if (slot.tiers[0]) {
      slot.hiStream.state = 'resident'
      return true
    }
    if (!slot.vlodMode) return false
    if (slot.hiStream.state === 'unloaded' || slot.hiStream.state === 'error') {
      slot.hiStream.loads++
    }
    return requestHiLoad(slot)
  }

  async function loadModel(modelId: string): Promise<SculptedLoadAssetResult> {
    const slot = byId.get(modelId)
    if (!slot) throw new Error(`SculptedCar: model "${modelId}" is not active`)
    const uploadStart = performance.now()

    // Two-file VLOD1 streaming mode: load ONLY `<id>_base.vlod` (L1..L4) at boot; stream `<id>_hi.glb` (L0) + optional understructure on demand!
    if (slot.assets.vlodBase) {
      slot.vlodMode = true
      const baseData = await fetchAndDecodeVlod(slot.assets.vlodBase, slot.manifest)
      if (unloaded) {
        const err = new Error(`SculptedCar "${modelId}" arrived after street was unloaded`)
        err.name = 'AbortError'
        throw err
      }
      slot.hiSeq++
      destroyAllTiers(slot)
      slot.hiStream.state = 'unloaded'
      slot.hiStream.farSeconds = 0
      slot.hiError = null
      slot.lod.reset()
      slot.boundLightBuf = null
      slot.boundKnobBuf = null

      const { primary, allTiers } = uploadVlodBase(slot, baseData.decoded, baseData.fetchMs, baseData.decodeMs, baseData.url)
      await device.queue.onSubmittedWorkDone()
      if (unloaded) {
        destroyAllTiers(slot)
        const err = new Error(`SculptedCar "${modelId}" unloaded while waiting for GPU upload`)
        err.name = 'AbortError'
        throw err
      }
      return {
        loaded: primary.model,
        allTiers,
        bytes: baseData.decoded.info.bytes,
        uploadMs: performance.now() - uploadStart,
        url: baseData.url,
      }
    }

    const nearPromise = fetchAndDecodeTier(slot.assets.near, slot.manifest, 'hero', false)
    const trafficOptional = slot.assets.traffic ? slot.assets.traffic.sha256 === null && !opts.query?.get('sculptedCarTrafficUrl') : true
    const trafficPromise = slot.assets.traffic
      ? fetchAndDecodeTier(slot.assets.traffic, slot.manifest, 'traffic', trafficOptional)
      : Promise.resolve(null)
    const underPromise = slot.assets.understructure
      ? fetchAndDecodeTier(slot.assets.understructure, slot.manifest, 'coarse', !slot.assets.understructure.sha256, true)
      : Promise.resolve(null)
    const coarsePromises = slot.assets.coarse.map((c) => fetchAndDecodeTier(c, slot.manifest, 'coarse', !c.sha256))

    const [nearData, trafficData, underData, ...coarseData] = await Promise.all([
      nearPromise,
      trafficPromise,
      underPromise,
      ...coarsePromises,
    ])
    if (unloaded) {
      const err = new Error(`SculptedCar "${modelId}" arrived after street was unloaded`)
      err.name = 'AbortError'
      throw err
    }

    // Release any previously uploaded tiers & under-structure for this slot on reload.
    slot.hiSeq++
    destroyAllTiers(slot)
    slot.boundLightBuf = null
    slot.boundKnobBuf = null

    slot.paneGeometry = extractSculptedPaneGeometry(nearData!.decoded)
    const primary = uploadTier(slot, nearData!.decoded, nearData!.fetchMs, nearData!.decodeMs, nearData!.url, 0)
    slot.tiers[0] = primary
    slot.hiGpuBytes = primary.timing.geometryBytes + primary.timing.textureBytes + primary.timing.materialBytes
    slot.hiStream.state = 'resident'
    const allTiers: HuskLoaded[] = [primary.model]
    let secondary: SculptedTierMesh | undefined
    if (trafficData) {
      secondary = uploadTier(slot, trafficData.decoded, trafficData.fetchMs, trafficData.decodeMs, trafficData.url, 1)
      slot.tiers[1] = secondary
      allTiers.push(secondary.model)
      primary.model.levels.push({ level: 1, triangles: secondary.info.triangles, draws: [] })
    } else if (slot.assets.traffic && !warnedTrafficFallback.has(slot.id)) {
      warnedTrafficFallback.add(slot.id)
      console.warn(`[SculptedCar] "${slot.id}": optional traffic GLB unavailable; rendering traffic distances with L0 near tier`)
    }
    for (let ci = 0; ci < coarseData.length; ci++) {
      const cd = coarseData[ci]
      const tierIdx = 2 + ci
      if (!cd || tierIdx >= SCULPTED_LOD_COUNT) continue
      const coarseTier = uploadTier(slot, cd.decoded, cd.fetchMs, cd.decodeMs, cd.url, tierIdx)
      slot.tiers[tierIdx] = coarseTier
      allTiers.push(coarseTier.model)
      primary.model.levels.push({ level: tierIdx, triangles: coarseTier.info.triangles, draws: [] })
    }
    if (underData) {
      const underMesh = uploadTier(slot, underData.decoded, underData.fetchMs, underData.decodeMs, underData.url, 9)
      slot.understructure = underMesh
      allTiers.push(underMesh.model)
      const parsedAnchors = underData.decoded.understructureAnchors
      slot.understructureAnchors = {
        radiatorAnchor: parsedAnchors?.radiatorAnchor ?? slot.manifest.understructureAnchors?.radiatorAnchor ?? null,
        engineBaySteamAnchor:
          parsedAnchors?.engineBaySteamAnchor ?? slot.manifest.understructureAnchors?.engineBaySteamAnchor ?? null,
      }
    }
    await device.queue.onSubmittedWorkDone()
    if (unloaded) {
      destroyAllTiers(slot)
      const err = new Error(`SculptedCar "${modelId}" unloaded while waiting for GPU upload`)
      err.name = 'AbortError'
      throw err
    }
    return {
      loaded: primary.model,
      secondary: secondary?.model,
      allTiers,
      bytes: primary.info.bytes,
      uploadMs: performance.now() - uploadStart,
      url: primary.url,
    }
  }

  function clampDynamicCount(slot: SculptedModelSlot, count: number): number {
    if (count > slot.dynamicCap) {
      if (!warnedCap.has(slot.id)) {
        warnedCap.add(slot.id)
        console.warn(`[SculptedCar] "${slot.id}": clamping visible count ${count} to capacity ${slot.dynamicCap}`)
      }
      return slot.dynamicCap
    }
    return count
  }

  function hasShadowCapacity(slot: SculptedModelSlot, count: number): boolean {
    if (count > slot.shadowCap) {
      if (!warnedShadowCap.has(slot.id)) {
        warnedShadowCap.add(slot.id)
        console.warn(`[SculptedCar] "${slot.id}": clamping shadow casters to capacity ${slot.shadowCap}`)
      }
      return false
    }
    return true
  }

  function createBatchBindGroup(
    slot: SculptedModelSlot,
    tier: SculptedTierMesh,
    batch: RuntimeBatch,
    tubeLights: GPUBuffer,
    knobs: GPUBuffer,
    crashView: GPUTextureView,
    prevCrashView: GPUTextureView,
    tag: string,
  ): GPUBindGroup {
    const fallbackView = tier.views[tier.views.length - 1]
    const texEntry = (binding: number, idx: number): GPUBindGroupEntry => ({
      binding,
      resource: idx >= 0 && idx < tier.views.length ? tier.views[idx] : fallbackView,
    })
    const albedoIdx = batch.tex[0]
    const albedoSampler = albedoIdx >= 0 && tier.clamp[albedoIdx] ? clampSampler : repeatSampler
    return device.createBindGroup({
      layout: drawLayout,
      label: `sculpted-bg-${slot.id}-${batch.first}-${tag}`,
      entries: [
        { binding: SCULPTED_BINDINGS.UNIFORM, resource: { buffer: uniform } },
        texEntry(SCULPTED_BINDINGS.ALBEDO_TEX, batch.tex[0]),
        { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, resource: albedoSampler },
        { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, resource: { buffer: tubeLights } },
        { binding: SCULPTED_BINDINGS.KNOBS, resource: { buffer: knobs } },
        texEntry(SCULPTED_BINDINGS.NORMAL_TEX, batch.tex[2]),
        texEntry(SCULPTED_BINDINGS.MATERIAL_TEX, batch.tex[1]),
        { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, resource: crashView },
        { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, resource: damageBridge.sampler },
        { binding: SCULPTED_BINDINGS.POSE_STORAGE, resource: { buffer: slot.dynamicBuf } },
        { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, resource: { buffer: tier.model.frame } },
        texEntry(SCULPTED_BINDINGS.EMISSIVE_TEX, batch.tex[3]),
        texEntry(SCULPTED_BINDINGS.COAT_ROUGH_TEX, batch.tex[4]),
        texEntry(SCULPTED_BINDINGS.SHEEN_TEX, batch.tex[5]),
        { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, resource: nearestSampler },
        { binding: SCULPTED_BINDINGS.MODEL_PARAMS, resource: { buffer: slot.modelParamsBuf } },
        { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, resource: { buffer: slot.crashMetaBuf } },
        { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, resource: prevCrashView },
      ],
    })
  }

  function damagedBatchGroupFor(
    slot: SculptedModelSlot,
    tier: SculptedTierMesh,
    batch: RuntimeBatch,
    crashView: GPUTextureView,
    prevCrashView: GPUTextureView,
  ): GPUBindGroup | null {
    if (!slot.boundLightBuf || !slot.boundKnobBuf) return null
    let byCur = batch.damagedGroups
    if (!byCur) {
      byCur = new WeakMap()
      batch.damagedGroups = byCur
    }
    let byPrev = byCur.get(crashView)
    if (!byPrev) {
      byPrev = new WeakMap()
      byCur.set(crashView, byPrev)
    }
    let group = byPrev.get(prevCrashView)
    if (!group) {
      group = createBatchBindGroup(
        slot,
        tier,
        batch,
        slot.boundLightBuf,
        slot.boundKnobBuf,
        crashView,
        prevCrashView,
        'damaged',
      )
      byPrev.set(prevCrashView, group)
    }
    return group
  }

  function damagedShadowGroupFor(slot: SculptedModelSlot, crashView: GPUTextureView): GPUBindGroup {
    let group = slot.damagedShadowGroups.get(crashView)
    if (!group) {
      group = createShadowGroup(slot.id, slot.shadowBuf, slot.shadowCrashMetaBuf, crashView, 'damaged')
      slot.damagedShadowGroups.set(crashView, group)
    }
    return group
  }

  function bindSlot(slot: SculptedModelSlot, input: HuskStreetInput): void {
    if (!hasAnyLoadedTier(slot)) return
    const buffersChanged = slot.boundLightBuf !== input.tubeLights || slot.boundKnobBuf !== input.knobs
    slot.boundLightBuf = input.tubeLights
    slot.boundKnobBuf = input.knobs
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      const tier = slot.tiers[t]
      if (!tier) continue
      const needsBind = buffersChanged || tier.batches.some((b) => !b.group)
      if (!needsBind) continue
      for (const batch of tier.batches) {
        batch.damagedGroups = undefined
        batch.group = createBatchBindGroup(
          slot,
          tier,
          batch,
          input.tubeLights,
          input.knobs,
          damageBridge.fallbackView,
          damageBridge.fallbackView,
          'intact',
        )
      }
    }
    if (slot.understructure) {
      const under = slot.understructure
      for (const batch of under.batches) {
        batch.damagedGroups = undefined
        batch.group = createBatchBindGroup(
          slot,
          under,
          batch,
          input.tubeLights,
          input.knobs,
          damageBridge.fallbackView,
          damageBridge.fallbackView,
          'under-intact',
        )
      }
    }
  }

  function resetFrame(): void {
    ownedWheelIds.clear()
    wheelSparkCount = 0
    damageBridge.beginFrame()
    frameAdvancedSincePrepare = true
    for (const slot of slots) {
      slot.ordered.length = 0
      slot.totalCount = 0
      slot.carCount = 0
      slot.settledCount = 0
      slot.damagedSettledCount = 0
      slot.fadingCount = 0
      slot.damagedFadingCount = 0
      slot.detachedWheelRange.first = 0
      slot.detachedWheelRange.count = 0
      for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
        slot.settledRanges[t].first = 0
        slot.settledRanges[t].count = 0
        slot.damagedSettledRanges[t].first = 0
        slot.damagedSettledRanges[t].count = 0
        slot.fadingRanges[t].first = 0
        slot.fadingRanges[t].count = 0
        slot.damagedFadingRanges[t].first = 0
        slot.damagedFadingRanges[t].count = 0
      }
      slot.casts = 0
      slot.castCascades[0].length = 0
      slot.castCascades[1].length = 0
      slot.damagedCastCascades[0].length = 0
      slot.damagedCastCascades[1].length = 0
      slot.shadowDetachedWheels.length = 0
      slot.drawsNow = 0
      slot.solidDrawsNow = 0
      slot.trianglesNow = 0
      slot.shadowDrawsNow = 0
      slot.damagedCarsNow = 0
      slot.damagedDrawsNow = 0
      slot.understructureDrawsNow = 0
      slot.detachedWheelDrawsNow = 0
      slot.ditherDrawsNow = 0
      slot.preparedThisFrame = false
      slot.nearestPlannedDistM = Infinity
    }
  }

  function tickStreams(dtSec: number, heroModelIds?: ReadonlySet<string>): void {
    if (unloaded) return
    const nowSec = performance.now() / 1000
    for (const slot of slots) {
      if (!slot.vlodMode || !hasAnyLoadedTier(slot)) continue
      // Slots that already stepped inside `prepareModel` this frame don't double-tick.
      if (slot.preparedThisFrame) {
        slot.preparedThisFrame = false
        continue
      }
      const nearestDistM = slot.nearestPlannedDistM
      if (slot.lod.maxL0 > 0) {
        const pinned = slot.hiPinned || Boolean(heroModelIds && heroModelIds.has(slot.id))
        const action = stepSculptedHiStream(
          slot.hiStream,
          nearestDistM,
          pinned,
          dtSec,
          nowSec,
          { evictHoldSec: slot.evictHoldSec, allowEvict: slot.allowEvict },
        )
        if (action === 'load') {
          void requestHiLoad(slot)
        } else if (action === 'evict') {
          evictHi(slot, false)
        }
      }
      slot.lastByTier = [0, 0, 0, 0, 0, 0]
      slot.lastActiveTransitions = 0
      slot.lastL0HeldAtL1 = 0
      slot.lastNearestDistM = nearestDistM
    }
  }

  function planCar(modelId: string, planned: HuskPlanned, heroCarKey?: number): void {
    const slot = byId.get(modelId)
    if (!slot || !hasAnyLoadedTier(slot)) return
    ownedWheelIds.add(sculptedWheelKey(planned.car.key))
    const distM = Math.sqrt(planned.d2) * 0.1
    if (distM < slot.nearestPlannedDistM) slot.nearestPlannedDistM = distM
    if (slot.vlodMode) {
      // In two-file VLOD1 mode, `SculptedLodController` owns exact hysteretic L0..L4 & cross-fade tiers;
      // still provide a valid initial level here so `m.byLevel` and shadow casts see a loaded tier.
      const isHero = (heroCarKey !== undefined && planned.car.key === heroCarKey)
      const want = slot.forceTier !== null
        ? slot.forceTier
        : isHero
          ? 0
          : (slot.lod.states.get(planned.car.key)?.tier ?? (distM < 15 ? 0 : distM < 30 ? 1 : distM < 65 ? 2 : distM < 135 ? 3 : 4))
      planned.level = resolveLoadedTierIdx(slot, want)
      return
    }
    const keepNear =
      (heroCarKey !== undefined && planned.car.key === heroCarKey) ||
      (planned.car.key > 0 && planned.d2 < 120 * 120) ||
      (planned.level === 0 && planned.px > 1150)
    if (keepNear) {
      planned.level = resolveLoadedTierIdx(slot, 0)
      return
    }
    const wanted = Math.max(1, Math.min(planned.level, SCULPTED_LOD_COUNT - 1))
    planned.level = resolveLoadedTierIdx(slot, wanted)
  }

  function beginPrepare(input: HuskStreetInput, worldGroup: GPUBindGroup): void {
    if (!frameAdvancedSincePrepare) damageBridge.beginFrame()
    frameAdvancedSincePrepare = false
    frameNo++
    wheelSparkCount = 0
    worldGroupNow = worldGroup
    wheelsNow = input.wheels
    rainNow = input.rain ?? 0
    simTimeNow = typeof input.simTimeSec === 'number' && Number.isFinite(input.simTimeSec) ? input.simTimeSec : frameNo / 60
    dtSecNow = typeof input.dtSec === 'number' && Number.isFinite(input.dtSec) && input.dtSec > 0 ? input.dtSec : 1 / 60
    velocityFlag = input.writeVelocity ? 1 : 0
    if (input.livePieceIds && detachedWheelTracker.count > 0) {
      detachedWheelTracker.pruneDespawned(input.livePieceIds)
    } else if (input.livePieceById && detachedWheelTracker.count > 0) {
      const lookup = input.livePieceById
      detachedWheelTracker.pruneDespawned((id) => Boolean(typeof lookup === 'function' ? lookup(id) : lookup.has(id)))
    }
  }

  function populateRigDamage(
    slot: SculptedModelSlot,
    car: HuskCarPose,
    detachedWheelsMask: number,
    paintOverride: HuskPaintOverride | null | undefined,
    updateSprings: boolean,
  ): SculptedDamageScalars {
    let springState: PanelSpringState | null = null
    if (updateSprings && hasActivePanelDamage(car.panelHealth, car.detachedPanels)) {
      springState = slot.panelSprings.get(car.key) ?? null
      if (!springState) {
        springState = createPanelSpringState()
        slot.panelSprings.set(car.key, springState)
      }
    } else if (updateSprings) {
      const existing = slot.panelSprings.get(car.key)
      if (existing) resetPanelSpringState(existing)
    }
    rigKinScratch.dtSec = dtSecNow
    rigKinScratch.simTimeSec = simTimeNow
    rigKinScratch.frameNo = frameNo
    rigDamageScratch.panelHealth = car.panelHealth ?? null
    rigDamageScratch.detachedPanels = car.detachedPanels
    rigDamageScratch.wheelHealth = car.wheelHealth ?? null
    rigDamageScratch.detachedWheels = detachedWheelsMask
    rigDamageScratch.tirePressure = car.tirePressure ?? null
    rigDamageScratch.tireShredded = car.tireShredded
    rigDamageScratch.front = car.front
    rigDamageScratch.wrecked = car.wrecked
    rigDamageScratch.speedMps = car.speedMps
    rigDamageScratch.grounded = car.grounded
    rigDamageScratch.paintOverride = paintOverride
    rigDamageScratch.kinematics = rigKinScratch
    rigDamageScratch.simTimeSec = simTimeNow
    rigDamageScratch.frameNo = frameNo
    rigDamageScratch.springState = springState
    return rigDamageScratch
  }

  function detachedWheelSpansForCorner(
    ranges: readonly { readonly partId: number; readonly first: number; readonly count: number }[],
    cornerIdx: number,
    shredded: boolean,
    out: DetachedWheelVisibleSpan[],
  ): number {
    const rawCount = detachedWheelVisiblePartRangesInto(ranges, cornerIdx, out)
    if (!shredded || rawCount === 0) return rawCount
    // Shredded detached wheel hides rubber `TIRE_<C>` while keeping alloy `WHEEL_<C>` forged rim visible.
    const wheelPartId = SCULPTED_PART_ID.WHEEL_FL + cornerIdx
    let written = 0
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i]
      if (r.count <= 0 || r.partId !== wheelPartId) continue
      if (written > 0) {
        const prev = out[written - 1]
        if (prev.first + prev.count === r.first) {
          prev.count += r.count
          continue
        }
      }
      if (written < out.length) {
        out[written].first = r.first
        out[written].count = r.count
      } else {
        out.push({ first: r.first, count: r.count })
      }
      written++
    }
    return written
  }

  interface ResolvedInstanceMeta {
    readonly tierIdx: number
    readonly mode: -1 | 0 | 1
    readonly cut: number
    readonly crash: SculptedCrashBinding | null
    readonly transform: SculptedCrashTransform | null
  }

  function prepareModel(
    modelId: string,
    shown: readonly HuskPlanned[],
    input: HuskStreetInput,
    origin: Vec3,
    driver?: SculptedDriverTelemetry,
    fading?: readonly SculptedCrossFadeDraw[],
    deformOf: (car: HuskCarPose) => DeformState | undefined = extractCarDeformState,
    allPlanned?: readonly HuskPlanned[],
    paintOf?: (car: HuskCarPose) => HuskPaintOverride | null | undefined,
  ): SculptedModelDrawStats {
    const slot = byId.get(modelId)
    if (!slot || !hasAnyLoadedTier(slot)) {
      return {
        draws: 0,
        solid: 0,
        triangles: 0,
        shadowDraws: 0,
        damagedCars: 0,
        damagedDraws: 0,
        understructureDraws: 0,
        detachedWheelDraws: 0,
        ditherDraws: 0,
      }
    }

    slot.ordered.length = 0
    slot.totalCount = 0
    slot.carCount = 0
    slot.settledCount = 0
    slot.damagedSettledCount = 0
    slot.fadingCount = 0
    slot.damagedFadingCount = 0
    slot.detachedWheelRange.first = 0
    slot.detachedWheelRange.count = 0
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      slot.settledRanges[t].first = 0
      slot.settledRanges[t].count = 0
      slot.damagedSettledRanges[t].first = 0
      slot.damagedSettledRanges[t].count = 0
      slot.fadingRanges[t].first = 0
      slot.fadingRanges[t].count = 0
      slot.damagedFadingRanges[t].first = 0
      slot.damagedFadingRanges[t].count = 0
    }
    slot.drawsNow = 0
    slot.solidDrawsNow = 0
    slot.trianglesNow = 0
    slot.damagedCarsNow = 0
    slot.damagedDrawsNow = 0
    slot.understructureDrawsNow = 0
    slot.detachedWheelDrawsNow = 0
    slot.ditherDrawsNow = 0
    slot.preparedThisFrame = true

    if (detachedUpdatedFrame !== frameNo) {
      detachedUpdatedFrame = frameNo
      if (detachedWheelTracker.count > 0) {
        detachedWheelTracker.update(origin, input.livePieceById)
      }
    }
    const existingDetachedForModel = detachedWheelTracker.instancesForModel(slot.id, detachedWheelListScratch)

    let effectiveShown: readonly HuskPlanned[] = shown
    let fadeList: readonly SculptedCrossFadeDraw[] | null = fading && fading.length > 0 ? fading : null

    if (slot.vlodMode && fading === undefined) {
      const nowMs = performance.now()
      const dtSec =
        typeof input.frameDtSec === 'number' && Number.isFinite(input.frameDtSec) && input.frameDtSec >= 0
          ? Math.min(0.1, input.frameDtSec)
          : (slot.lastStepMs > 0 ? Math.max(1 / 240, Math.min(0.1, (nowMs - slot.lastStepMs) / 1000)) : 1 / 60)
      slot.lastStepMs = nowMs
      const eyeNow = input.view.eye
      let cameraCut = Boolean(input.cameraCut)
      if (!cameraCut && slot.lastEye) {
        const jumpM = Math.hypot(eyeNow[0] - slot.lastEye[0], eyeNow[1] - slot.lastEye[1], eyeNow[2] - slot.lastEye[2]) * 0.1
        if (jumpM > SCULPTED_LOD_CAMERA_CUT_M) cameraCut = true
      }
      if (!slot.lastEye) slot.lastEye = [eyeNow[0], eyeNow[1], eyeNow[2]]
      else {
        slot.lastEye[0] = eyeNow[0]
        slot.lastEye[1] = eyeNow[1]
        slot.lastEye[2] = eyeNow[2]
      }

      const candidates = allPlanned && allPlanned.length > 0 ? allPlanned : shown
      const heroKey = driver?.carKey
      const lodInputs: SculptedLodInput[] = new Array(candidates.length)
      for (let i = 0; i < candidates.length; i++) {
        const p = candidates[i]
        const distM = Math.sqrt(p.d2) * 0.1
        const isHero = (heroKey !== undefined && p.car.key === heroKey)
        lodInputs[i] = {
          key: p.car.key,
          distM,
          visible: p.visible,
          isHero,
          ...(slot.forceTier !== null ? { forceTier: slot.forceTier } : {}),
        }
      }
      const hiReady = Boolean(slot.tiers[0])
      const plan = slot.lod.step(lodInputs, {
        hiReady,
        dtSec,
        cameraCut,
        maxTier: SCULPTED_LOD_COUNT - 1,
        fadeEnabled: slot.fadeEnabled,
      })
      slot.lastByTier = plan.byTier
      slot.lastActiveTransitions = plan.activeTransitions
      slot.lastL0HeldAtL1 = plan.l0HeldAtL1
      slot.lastNearestDistM = plan.nearestDistM

      if (slot.lod.maxL0 > 0 || slot.forceTier === 0) {
        const streamAction = stepSculptedHiStream(
          slot.hiStream,
          plan.nearestDistM,
          plan.hasHero || slot.hiPinned || slot.forceTier === 0,
          dtSec,
          nowMs / 1000,
          { evictHoldSec: slot.evictHoldSec, allowEvict: slot.allowEvict },
        )
        if (streamAction === 'load') {
          void requestHiLoad(slot)
        } else if (streamAction === 'evict') {
          evictHi(slot, false)
        }
      }

      const settledPlanned: HuskPlanned[] = new Array(plan.settled.length)
      for (let i = 0; i < plan.settled.length; i++) {
        const d = plan.settled[i]
        const p = candidates[d.index]
        p.level = d.tier
        settledPlanned[i] = p
      }
      effectiveShown = settledPlanned
      if (plan.fading.length > 0) {
        const fadingDraws: SculptedCrossFadeDraw[] = new Array(plan.fading.length)
        for (let i = 0; i < plan.fading.length; i++) {
          const d = plan.fading[i]
          const p = candidates[d.index]
          if (d.mode > 0) p.level = d.tier
          fadingDraws[i] = { planned: p, tier: d.tier, mode: d.mode === -1 ? -1 : 1, cut: d.cut }
        }
        fadeList = fadingDraws
      } else {
        fadeList = null
      }
    }

    if (!effectiveShown.length && !fadeList && existingDetachedForModel.length === 0) {
      return {
        draws: 0,
        solid: 0,
        triangles: 0,
        shadowDraws: 0,
        damagedCars: 0,
        damagedDraws: 0,
        understructureDraws: 0,
        detachedWheelDraws: 0,
        ditherDraws: 0,
      }
    }

    // Resolve each car's crash-grid binding + GLB->fine transform once so intact cars stay strictly
    // batched on the instanced Early-Z path and damaged cars partition cleanly onto the per-car path.
    const resolveCrash = (car: HuskCarPose): { crash: SculptedCrashBinding | null; transform: SculptedCrashTransform | null } => {
      const deform = deformOf(car)
      const crash = damageBridge.acquire(deform, true)
      if (!crash) return { crash: null, transform: null }
      const transform = computeSculptedCrashTransform(slot.manifest, car.size, deform)
      return transform ? { crash, transform } : { crash: null, transform: null }
    }
    const shownCrash = effectiveShown.map((p) => resolveCrash(p.car))
    const fadeCrash = fadeList ? fadeList.map((fd) => resolveCrash(fd.planned.car)) : null

    const resolvedMeta: ResolvedInstanceMeta[] = []

    // 1. Settled intact instances grouped contiguously by fixed L0..L4 tier slot (fast instanced Early-Z).
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      if (!slot.tiers[t]) continue
      const start = slot.ordered.length
      for (let i = 0; i < effectiveShown.length; i++) {
        if (shownCrash[i].crash !== null) continue
        if (resolveLoadedTierIdx(slot, effectiveShown[i].level) === t) {
          slot.ordered.push(effectiveShown[i])
          resolvedMeta.push({ tierIdx: t, mode: 0, cut: 0, crash: null, transform: null })
        }
      }
      slot.settledRanges[t].first = start
      slot.settledRanges[t].count = slot.ordered.length - start
    }
    const rawSettledIntact = slot.ordered.length

    // 2. Settled damaged instances grouped contiguously by fixed L0..L4 tier slot (per-car crashGrid Early-Z).
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      if (!slot.tiers[t]) continue
      const start = slot.ordered.length
      for (let i = 0; i < effectiveShown.length; i++) {
        const c = shownCrash[i]
        if (c.crash === null) continue
        if (resolveLoadedTierIdx(slot, effectiveShown[i].level) === t) {
          slot.ordered.push(effectiveShown[i])
          resolvedMeta.push({ tierIdx: t, mode: 0, cut: 0, crash: c.crash, transform: c.transform })
        }
      }
      slot.damagedSettledRanges[t].first = start
      slot.damagedSettledRanges[t].count = slot.ordered.length - start
    }
    const rawSettledDamagedEnd = slot.ordered.length

    // 3. Active LOD cross-fade intact instances.
    if (fadeList && fadeCrash) {
      for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
        if (!slot.tiers[t]) continue
        const start = slot.ordered.length
        for (let i = 0; i < fadeList.length; i++) {
          if (fadeCrash[i].crash !== null) continue
          const fd = fadeList[i]
          if (resolveLoadedTierIdx(slot, fd.tier) === t) {
            slot.ordered.push(fd.planned)
            resolvedMeta.push({ tierIdx: t, mode: fd.mode, cut: fd.cut, crash: null, transform: null })
          }
        }
        slot.fadingRanges[t].first = start
        slot.fadingRanges[t].count = slot.ordered.length - start
      }
    }
    const rawFadingIntactEnd = slot.ordered.length

    // 4. Active LOD cross-fade damaged instances.
    if (fadeList && fadeCrash) {
      for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
        if (!slot.tiers[t]) continue
        const start = slot.ordered.length
        for (let i = 0; i < fadeList.length; i++) {
          const c = fadeCrash[i]
          if (c.crash === null) continue
          const fd = fadeList[i]
          if (resolveLoadedTierIdx(slot, fd.tier) === t) {
            slot.ordered.push(fd.planned)
            resolvedMeta.push({ tierIdx: t, mode: fd.mode, cut: fd.cut, crash: c.crash, transform: c.transform })
          }
        }
        slot.damagedFadingRanges[t].first = start
        slot.damagedFadingRanges[t].count = slot.ordered.length - start
      }
    }

    slot.totalCount = clampDynamicCount(slot, slot.ordered.length)
    slot.carCount = slot.totalCount
    slot.settledCount = Math.min(rawSettledIntact, slot.totalCount)
    slot.damagedSettledCount = Math.max(0, Math.min(rawSettledDamagedEnd, slot.totalCount) - slot.settledCount)
    slot.fadingCount = Math.max(0, Math.min(rawFadingIntactEnd, slot.totalCount) - rawSettledDamagedEnd)
    slot.damagedFadingCount = Math.max(0, slot.totalCount - rawFadingIntactEnd)
    const clampRange = (r: TierInstanceRange) => {
      if (r.first >= slot.totalCount) {
        r.first = slot.totalCount
        r.count = 0
      } else if (r.first + r.count > slot.totalCount) {
        r.count = slot.totalCount - r.first
      }
    }
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      clampRange(slot.settledRanges[t])
      clampRange(slot.damagedSettledRanges[t])
      clampRange(slot.fadingRanges[t])
      clampRange(slot.damagedFadingRanges[t])
    }
    bindSlot(slot, input)

    const boneFloats = SCULPTED_POSE_LAYOUT.BONE_FLOATS
    const prevOff = SCULPTED_POSE_LAYOUT.PREV_OFFSET
    const ditherPhase = input.writeVelocity ? (frameNo & 63) : 0
    const { cellsPerMeter, fineCellsPerMeter } = sculptedCarFit(slot.manifest)
    const updatedHistoryThisFrame = new Set<number>()
    const processedEventsThisFrame = new Set<number>()
    const damagedKeysThisFrame = new Set<number>()
    for (let i = 0; i < slot.carCount; i++) {
      const p = slot.ordered[i]
      const meta = resolvedMeta[i]
      const car = p.car
      const o = i * SCULPTED_POSE_WORDS
      const mo = i * SCULPTED_CRASH_META_WORDS
      const tier = slot.tiers[meta.tierIdx]!
      const detachedWheelsMask = detachedWheelsMaskForCar(car, input.wheels)
      const hiddenMask = hiddenMaskForCar(car, tier.tierKind, input.wheels)
      slot.instPartMask[i] = hiddenMask.partMask
      slot.instShatteredGlass[i] = hiddenMask.shatteredGlass
      slot.carShreddedTires.set(car.key, (car.tireShredded ?? 0) & 0x0f)

      const deform = deformOf(car) ?? null
      if (slot.understructure) {
        underRevealInputScratch.panelHealth = car.panelHealth ?? null
        underRevealInputScratch.detachedPanels = car.detachedPanels
        underRevealInputScratch.detachedWheels = detachedWheelsMask
        underRevealInputScratch.wheelHealth = car.wheelHealth ?? null
        underRevealInputScratch.doorFL = car.doorFL
        underRevealInputScratch.doorFR = car.doorFR
        underRevealInputScratch.hoodDamage = deform?.hoodDamage
        underRevealInputScratch.hullCrush = car.hullCrush ?? null
        underRevealInputScratch.front = car.front ?? deform?.front
        underRevealInputScratch.deform = deform
        underRevealInputScratch.partMask = hiddenMask.partMask
        slot.instUnderstructureMask[i] = computeUnderstructureRevealMask(underRevealInputScratch)
      } else {
        slot.instUnderstructureMask[i] = UNDERSTRUCTURE_REVEAL_BIT.NONE
      }

      let prev = slot.history.get(car.key)
      if (!prev) {
        prev = { at: -1, m: new Float32Array(boneFloats), ox: 0, oy: 0, oz: 0 }
        slot.history.set(car.key, prev)
      }
      const hasPrevPose = !input.cameraCut && prev.at === frameNo - 1
      const effectivePrevDiffers = hasPrevPose && Boolean(meta.crash?.prevDiffers)
      if (
        meta.crash &&
        meta.transform &&
        writeSculptedCrashMeta(slot.crashMetaCpu, mo, meta.crash, meta.transform, effectivePrevDiffers)
      ) {
        slot.instCrashViews[i] = meta.crash.view
        slot.instPrevCrashViews[i] = effectivePrevDiffers ? meta.crash.prevView : meta.crash.view
        damagedKeysThisFrame.add(car.key)
      } else {
        writeIntactCrashMeta(slot.crashMetaCpu, mo)
        slot.instCrashViews[i] = null
        slot.instPrevCrashViews[i] = null
      }
      const carDriver = driver && (driver.carKey === undefined || driver.carKey === car.key) ? driver : undefined
      const paintOverride = paintOf ? paintOf(car) : undefined
      const damageScalars = populateRigDamage(slot, car, detachedWheelsMask, paintOverride, !processedEventsThisFrame.has(car.key))
      fillSculptedRig(
        slot.cpu,
        o,
        car,
        origin,
        tier.rig,
        slot.manifest,
        input.wheels,
        input.rain ?? 0,
        null,
        carDriver,
        tier.tierKind,
        damageScalars,
      )
      writeSculptedLodDither(slot.cpu, o, meta.cut, meta.mode, ditherPhase, meta.tierIdx)

      if (!processedEventsThisFrame.has(car.key)) {
        processedEventsThisFrame.add(car.key)

        // 1. Glass shatter evaluation & single-fire tempered-glass shard emission (W3.2).
        const prevGlassMask = slot.glassPaneMasks.has(car.key) ? slot.glassPaneMasks.get(car.key)! : null
        const glassEval = evaluateVehicleGlassDamage(
          {
            glassCrack: deform?.glassCrack ?? null,
            shatteredGlass: hiddenMask.shatteredGlass,
            partMask: hiddenMask.partMask,
            detachedPanels: car.detachedPanels,
            wrecked: car.wrecked,
          },
          car.detachedPanels ?? 0,
          prevGlassMask,
          { tierKind: tier.tierKind },
        )
        slot.glassPaneMasks.set(car.key, glassEval.shatteredPaneMask)
        if (glassEval.newlyShattered.length > 0 && (input.crumbs || input.glassAudio)) {
          huskModelMatrix(rootSparkScratch, car, origin)
          emitGlassShatterShards(
            input.crumbs ?? null,
            glassEval.newlyShattered,
            {
              at: [
                rootSparkScratch[12] + origin[0],
                rootSparkScratch[13] + origin[1],
                rootSparkScratch[14] + origin[2],
              ],
              rot: car.rot,
              size: car.size,
              manifest: slot.manifest,
              paneGeometry: slot.paneGeometry,
              originMode: 'bottom-center',
              reducedMotion: input.reducedMotion,
            },
            input.glassAudio ?? null,
          )
        }

        // 2. Wheel buckling / detached hub / shredded bare-rim asphalt scrape sparks & detached rolling GLB wheels (W3.3 + W3.5).
        const wh = car.wheelHealth
        const shreddedBits = ((car.tireShredded ?? 0) & 0x0f & ~detachedWheelsMask) >>> 0
        const needWheelSparks =
          detachedWheelsMask !== 0 ||
          shreddedBits !== 0 ||
          Boolean(
            wh &&
              ((wh[0] ?? 1) < WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD ||
                (wh[1] ?? 1) < WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD ||
                (wh[2] ?? 1) < WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD ||
                (wh[3] ?? 1) < WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD),
          )
        const needDetachedSync = Boolean(input.detachedPieces && (detachedWheelsMask !== 0 || detachedWheelTracker.count > 0))
        if (needWheelSparks || needDetachedSync) {
          huskModelMatrix(rootSparkScratch, car, origin)
          for (let k = 0; k < 12; k++) rootSparkScratch[k] *= fineCellsPerMeter
          const heroRig = slot.tiers[0]!.rig
          if (needDetachedSync && input.detachedPieces) {
            detachedWheelTracker.syncCarDetachedWheels(
              car.key,
              detachedWheelsMask,
              rootSparkScratch,
              heroRig,
              input.detachedPieces,
              slot.id,
              cellsPerMeter,
              origin,
            )
          }
          if (needWheelSparks) {
            const st = input.wheels?.get(sculptedWheelKey(car.key))
            const corners = st?.wheels
            for (let c = 0; c < 4; c++) rollsScratch[c] = corners?.[c]?.roll ?? 0
            const speedMps =
              car.speedMps !== undefined && Number.isFinite(car.speedMps)
                ? Math.abs(car.speedMps)
                : kmhToMps(Math.abs(carDriver?.kmh ?? st?.surface.speedKmh ?? 0))
            const grounded = car.grounded ?? true
            const sparkCount = collectVehicleWheelSparks(
              wheelSparkPerCarScratch,
              rootSparkScratch,
              heroRig,
              wh ?? null,
              detachedWheelsMask,
              rollsScratch,
              speedMps,
              grounded,
            )
            let emittedCornerMask = 0
            for (let si = 0; si < sparkCount; si++) {
              const src = wheelSparkPerCarScratch[si]
              emittedCornerMask |= 1 << src.cornerIdx
              let dst = wheelSparksBuf[wheelSparkCount]
              if (!dst) {
                dst = {
                  cornerIdx: src.cornerIdx,
                  detached: src.detached,
                  anchorLocal: [0, 0, 0],
                  anchorWorld: [0, 0, 0],
                  intensity: 0,
                  rate: 0,
                }
                wheelSparksBuf[wheelSparkCount] = dst
              }
              dst.cornerIdx = src.cornerIdx
              dst.detached = src.detached
              dst.anchorLocal[0] = src.anchorLocal[0]
              dst.anchorLocal[1] = src.anchorLocal[1]
              dst.anchorLocal[2] = src.anchorLocal[2]
              dst.anchorWorld[0] = src.anchorWorld[0] + origin[0]
              dst.anchorWorld[1] = src.anchorWorld[1] + origin[1]
              dst.anchorWorld[2] = src.anchorWorld[2] + origin[2]
              dst.intensity = src.intensity
              dst.rate = src.rate
              wheelSparkCount++
            }
            // Shredded bare alloy rims spark against asphalt even if suspension wheelHealth stayed intact (shot tire, #2168).
            const speedKmh = speedMps * 3.6
            if (shreddedBits !== 0 && grounded && speedKmh >= TIRE_RIM_SPARK_MIN_SPEED_KMH) {
              const speedNorm = Math.max(0.08, Math.min(1, (speedKmh - TIRE_RIM_SPARK_MIN_SPEED_KMH) / 72))
              const rimRate = 12 + speedNorm * 28
              for (let c = 0; c < 4; c++) {
                if ((shreddedBits & (1 << c)) === 0 || (emittedCornerMask & (1 << c)) !== 0) continue
                const fixedBone = heroRig[3 + c * 2]
                if (!fixedBone?.present) continue
                let dst = wheelSparksBuf[wheelSparkCount]
                if (!dst) {
                  dst = {
                    cornerIdx: c as 0 | 1 | 2 | 3,
                    detached: false,
                    anchorLocal: [0, 0, 0],
                    anchorWorld: [0, 0, 0],
                    intensity: 0,
                    rate: 0,
                  }
                  wheelSparksBuf[wheelSparkCount] = dst
                }
                dst.cornerIdx = c as 0 | 1 | 2 | 3
                dst.detached = false
                dst.anchorLocal[0] = fixedBone.pivot[0]
                dst.anchorLocal[1] = 0.02
                dst.anchorLocal[2] = fixedBone.pivot[2]
                wheelSparkAnchorWorld(dst.anchorWorld, rootSparkScratch, dst.anchorLocal)
                dst.anchorWorld[0] += origin[0]
                dst.anchorWorld[1] += origin[1]
                dst.anchorWorld[2] += origin[2]
                dst.intensity = speedNorm
                dst.rate = rimRate
                wheelSparkCount++
              }
            }
          }
        }
      }

      if (hasPrevPose) {
        slot.cpu.set(prev.m, o + prevOff)
        const dx = prev.ox - origin[0]
        const dy = prev.oy - origin[1]
        const dz = prev.oz - origin[2]
        const prevEnd = o + prevOff + boneFloats
        for (let j = o + prevOff; j < prevEnd; j += 16) {
          slot.cpu[j + 12] += dx
          slot.cpu[j + 13] += dy
          slot.cpu[j + 14] += dz
        }
      } else {
        slot.cpu.copyWithin(o + prevOff, o, o + boneFloats)
      }
      // Two-tier cross-fade emits two instances for the same car.key; record history once after
      // both halves have read last frame's pose so incoming and outgoing tiers share identical motion.
      if (!updatedHistoryThisFrame.has(car.key)) {
        updatedHistoryThisFrame.add(car.key)
      }
    }
    slot.damagedCarsNow = damagedKeysThisFrame.size
    for (let i = 0; i < slot.carCount; i++) {
      const key = slot.ordered[i].car.key
      if (!updatedHistoryThisFrame.has(key)) continue
      updatedHistoryThisFrame.delete(key)
      const prev = slot.history.get(key)
      if (!prev) continue
      const o = i * SCULPTED_POSE_WORDS
      prev.m.set(slot.cpu.subarray(o, o + boneFloats))
      prev.ox = origin[0]
      prev.oy = origin[1]
      prev.oz = origin[2]
      prev.at = frameNo
    }

    // 5. Pack active detached rolling GLB wheels (`*_Roll`) into trailing pose slots of this model.
    const activeDetached = detachedWheelTracker.instancesForModel(slot.id, detachedWheelListScratch)
    if (activeDetached.length > 0 && slot.carCount < slot.dynamicCap) {
      const dwFirst = slot.carCount
      const dwCount = Math.min(activeDetached.length, slot.dynamicCap - dwFirst)
      slot.detachedWheelRange.first = dwFirst
      slot.detachedWheelRange.count = dwCount
      for (let k = 0; k < dwCount; k++) {
        const dw = activeDetached[k]
        const inst = dwFirst + k
        const o = inst * SCULPTED_POSE_WORDS
        const mo = inst * SCULPTED_CRASH_META_WORDS
        slot.cpu.fill(0, o, o + SCULPTED_POSE_WORDS)
        detachedWheelTracker.writePoseRecord(dw, slot.cpu, o)
        writeVehicleSurface(slot.cpu, o + SCULPTED_POSE_LAYOUT.SURFACE_OFFSET, undefined, input.rain ?? 0)
        writeSculptedPaintOverride(slot.cpu, o, null)
        writeSculptedDamageScalars(slot.cpu, o, null)
        writeSculptedLodDither(slot.cpu, o, 0, 0, 0, 0)
        writeIntactCrashMeta(slot.crashMetaCpu, mo)
        slot.instPartMask[inst] = dw.partMask
        slot.instShatteredGlass[inst] = 0
        slot.instUnderstructureMask[inst] = 0
        slot.instCrashViews[inst] = null
        slot.instPrevCrashViews[inst] = null
        slot.detachedWheelCorners[k] = dw.cornerIdx
        const carShredBits = slot.carShreddedTires.get(dw.carId) ?? 0
        slot.detachedWheelShredded[k] = (carShredBits & (1 << dw.cornerIdx)) !== 0 ? 1 : 0
      }
      slot.totalCount = dwFirst + dwCount
    }

    if (slot.history.size > slot.carCount + 8) {
      for (const [key, entry] of slot.history) {
        if (entry.at < frameNo - 2) {
          slot.history.delete(key)
          slot.panelSprings.delete(key)
          slot.glassPaneMasks.delete(key)
          slot.carShreddedTires.delete(key)
        }
      }
    }
    if (slot.totalCount > 0) {
      device.queue.writeBuffer(slot.dynamicBuf, 0, slot.cpu.buffer, 0, slot.totalCount * SCULPTED_POSE_WORDS * 4)
      device.queue.writeBuffer(slot.crashMetaBuf, 0, slot.crashMetaCpu.buffer, 0, slot.totalCount * SCULPTED_CRASH_META_WORDS * 4)
    }

    // Precompute frame draw/triangle stats matching what `draw()` will issue (intact + damaged, settled + fading).
    const tallyRanges = (ranges: readonly TierInstanceRange[], perCarDamaged: boolean) => {
      for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
        const tier = slot.tiers[tierIdx]
        const range = ranges[tierIdx]
        if (!tier || range.count <= 0) continue
        const batches = tier.batches
        for (let bi = 0; bi < batches.length; bi++) {
          const batch = batches[bi]
          let run = 0
          for (let k = 0; k < range.count; k++) {
            const inst = range.first + k
            const partMask = slot.instPartMask[inst]
            const shattered = slot.instShatteredGlass[inst]
            if (perCarDamaged) {
              if (partMask === 0xffffffff && shattered === 0) {
                slot.drawsNow++
                slot.damagedDrawsNow++
                if (!batch.glass) slot.solidDrawsNow++
                slot.trianglesNow += batch.count / 3
              } else {
                const spans = sculptedVisiblePartRanges(
                  batch.partRanges,
                  partMask,
                  shattered,
                  batch.glass || tier.tierKind === 'coarse',
                  visibleSpanScratch,
                )
                for (let si = 0; si < spans.length; si++) {
                  slot.drawsNow++
                  slot.damagedDrawsNow++
                  if (!batch.glass) slot.solidDrawsNow++
                  slot.trianglesNow += spans[si].count / 3
                }
              }
              continue
            }
            if (partMask !== 0xffffffff || shattered !== 0) {
              if (run > 0) {
                slot.drawsNow++
                if (!batch.glass) slot.solidDrawsNow++
                slot.trianglesNow += (batch.count * run) / 3
                run = 0
              }
              const spans = sculptedVisiblePartRanges(
                batch.partRanges,
                partMask,
                shattered,
                batch.glass || tier.tierKind === 'coarse',
                visibleSpanScratch,
              )
              for (let si = 0; si < spans.length; si++) {
                slot.drawsNow++
                if (!batch.glass) slot.solidDrawsNow++
                slot.trianglesNow += spans[si].count / 3
              }
            } else {
              run++
            }
          }
          if (run > 0) {
            slot.drawsNow++
            if (!batch.glass) slot.solidDrawsNow++
            slot.trianglesNow += (batch.count * run) / 3
          }
        }
      }
    }
    if (slot.settledCount > 0) tallyRanges(slot.settledRanges, false)
    if (slot.damagedSettledCount > 0) tallyRanges(slot.damagedSettledRanges, true)
    const beforeDither = slot.drawsNow
    if (slot.fadingCount > 0) tallyRanges(slot.fadingRanges, false)
    if (slot.damagedFadingCount > 0) tallyRanges(slot.damagedFadingRanges, true)
    slot.ditherDrawsNow = slot.drawsNow - beforeDither
    // Tally selectively revealed mechanical under-structure draws (0 when intact!).
    if (slot.understructure && slot.carCount > 0) {
      const uBatches = slot.understructure.batches
      for (let i = 0; i < slot.carCount; i++) {
        const revealMask = slot.instUnderstructureMask[i]
        if (revealMask === 0) continue
        const hasCrash = slot.instCrashViews[i] !== null
        if (resolveUnderstructurePipelineMode(revealMask, hasCrash) === 'culled') continue
        for (let bi = 0; bi < uBatches.length; bi++) {
          const batch = uBatches[bi]
          if (batch.glass || !batch.understructureRanges?.length) continue
          const nSpans = filterUnderstructureRangesInto(batch.understructureRanges, revealMask, underSpanScratch)
          for (let si = 0; si < nSpans; si++) {
            slot.drawsNow++
            slot.solidDrawsNow++
            slot.understructureDrawsNow++
            if (hasCrash) slot.damagedDrawsNow++
            slot.trianglesNow += underSpanScratch[si].count / 3
          }
        }
      }
    }
    // Tally detached rolling GLB wheel (`*_Roll`) draws (works on L0 or L1 fallback in VLOD1/phone mode).
    const wheelTierForTally = slot.tiers[0] ?? slot.tiers[1]
    if (slot.detachedWheelRange.count > 0 && wheelTierForTally) {
      const batches = wheelTierForTally.batches
      for (let bi = 0; bi < batches.length; bi++) {
        const batch = batches[bi]
        if (batch.glass) continue
        for (let k = 0; k < slot.detachedWheelRange.count; k++) {
          const nSpans = detachedWheelSpansForCorner(
            batch.partRanges,
            slot.detachedWheelCorners[k],
            slot.detachedWheelShredded[k] !== 0,
            detachedWheelSpanScratch,
          )
          for (let si = 0; si < nSpans; si++) {
            slot.drawsNow++
            slot.solidDrawsNow++
            slot.detachedWheelDrawsNow++
            slot.trianglesNow += detachedWheelSpanScratch[si].count / 3
          }
        }
      }
    }
    return {
      draws: slot.drawsNow,
      solid: slot.solidDrawsNow,
      triangles: slot.trianglesNow,
      shadowDraws: slot.shadowDrawsNow,
      damagedCars: slot.damagedCarsNow,
      damagedDraws: slot.damagedDrawsNow,
      understructureDraws: slot.understructureDrawsNow,
      detachedWheelDraws: slot.detachedWheelDrawsNow,
      ditherDraws: slot.ditherDrawsNow,
    }
  }

  function recordTierBatches(
    pass: GPURenderPassEncoder,
    pipe: GPURenderPipeline,
    slot: SculptedModelSlot,
    tier: SculptedTierMesh,
    range: TierInstanceRange,
    wantGlass: boolean,
    boundPipeRef: { bound: boolean },
    perCarDamaged: boolean,
  ): void {
    if (range.count <= 0) return
    let boundGeo = false
    for (const batch of tier.batches) {
      if (batch.glass !== wantGlass || !batch.group) continue
      if (perCarDamaged) {
        for (let k = 0; k < range.count; k++) {
          const inst = range.first + k
          const crashView = slot.instCrashViews[inst]
          const prevCrashView = slot.instPrevCrashViews[inst] ?? damageBridge.fallbackView
          const bg = crashView ? damagedBatchGroupFor(slot, tier, batch, crashView, prevCrashView) : batch.group
          if (!bg) continue
          const partMask = slot.instPartMask[inst]
          const shattered = slot.instShatteredGlass[inst]
          if (partMask === 0xffffffff && shattered === 0) {
            if (!boundPipeRef.bound) {
              pass.setPipeline(pipe)
              pass.setBindGroup(1, worldGroupNow!)
              boundPipeRef.bound = true
            }
            if (!boundGeo) {
              pass.setVertexBuffer(0, tier.model.vertex)
              pass.setIndexBuffer(tier.model.index, 'uint32')
              boundGeo = true
            }
            pass.setBindGroup(0, bg)
            pass.drawIndexed(batch.count, 1, batch.first, 0, inst)
          } else {
            const spans = sculptedVisiblePartRanges(
              batch.partRanges,
              partMask,
              shattered,
              batch.glass || tier.tierKind === 'coarse',
              visibleSpanScratch,
            )
            if (!spans.length) continue
            if (!boundPipeRef.bound) {
              pass.setPipeline(pipe)
              pass.setBindGroup(1, worldGroupNow!)
              boundPipeRef.bound = true
            }
            if (!boundGeo) {
              pass.setVertexBuffer(0, tier.model.vertex)
              pass.setIndexBuffer(tier.model.index, 'uint32')
              boundGeo = true
            }
            pass.setBindGroup(0, bg)
            for (let si = 0; si < spans.length; si++) {
              pass.drawIndexed(spans[si].count, 1, spans[si].first, 0, inst)
            }
          }
        }
        continue
      }

      let runStart = -1
      let runCount = 0
      const flushIntact = () => {
        if (runCount <= 0) return
        if (!boundPipeRef.bound) {
          pass.setPipeline(pipe)
          pass.setBindGroup(1, worldGroupNow!)
          boundPipeRef.bound = true
        }
        if (!boundGeo) {
          pass.setVertexBuffer(0, tier.model.vertex)
          pass.setIndexBuffer(tier.model.index, 'uint32')
          boundGeo = true
        }
        pass.setBindGroup(0, batch.group!)
        pass.drawIndexed(batch.count, runCount, batch.first, 0, runStart)
        runStart = -1
        runCount = 0
      }

      for (let k = 0; k < range.count; k++) {
        const inst = range.first + k
        const partMask = slot.instPartMask[inst]
        const shattered = slot.instShatteredGlass[inst]
        if (partMask !== 0xffffffff || shattered !== 0) {
          flushIntact()
          const spans = sculptedVisiblePartRanges(
            batch.partRanges,
            partMask,
            shattered,
            batch.glass || tier.tierKind === 'coarse',
            visibleSpanScratch,
          )
          if (!spans.length) continue
          if (!boundPipeRef.bound) {
            pass.setPipeline(pipe)
            pass.setBindGroup(1, worldGroupNow!)
            boundPipeRef.bound = true
          }
          if (!boundGeo) {
            pass.setVertexBuffer(0, tier.model.vertex)
            pass.setIndexBuffer(tier.model.index, 'uint32')
            boundGeo = true
          }
          pass.setBindGroup(0, batch.group)
          for (let si = 0; si < spans.length; si++) {
            pass.drawIndexed(spans[si].count, 1, spans[si].first, 0, inst)
          }
        } else {
          if (runStart < 0) runStart = inst
          runCount++
        }
      }
      flushIntact()
    }
  }

  function draw(pass: GPURenderPassEncoder, kind: 'solid' | 'glass' | 'aux'): void {
    if (unloaded || !worldGroupNow) return
    const wantGlass = kind === 'glass'
    const settledKey: SculptedPipeKey =
      kind === 'aux' ? 'aux' : wantGlass ? (velocityFlag ? 'glass1' : 'glass0') : (velocityFlag ? 'solid1' : 'solid0')
    const damagedSettledKey: SculptedPipeKey =
      kind === 'aux'
        ? 'auxDamaged'
        : wantGlass
          ? (velocityFlag ? 'glassDamaged1' : 'glassDamaged0')
          : (velocityFlag ? 'solidDamaged1' : 'solidDamaged0')
    const ditherKey: SculptedPipeKey =
      kind === 'aux'
        ? 'auxDither'
        : wantGlass
          ? (velocityFlag ? 'glassDither1' : 'glassDither0')
          : (velocityFlag ? 'solidDither1' : 'solidDither0')
    const damagedDitherKey: SculptedPipeKey =
      kind === 'aux'
        ? 'auxDamagedDither'
        : wantGlass
          ? (velocityFlag ? 'glassDamagedDither1' : 'glassDamagedDither0')
          : (velocityFlag ? 'solidDamagedDither1' : 'solidDamagedDither0')

    // 1. Settled intact opaque/glass Early-Z pass (zero discard, zero crash-grid sampling).
    const settledPipe = pipes[settledKey]
    if (settledPipe) {
      const boundRef = { bound: false }
      for (const slot of slots) {
        if (!hasAnyLoadedTier(slot) || !slot.settledCount) continue
        for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
          const tier = slot.tiers[tierIdx]
          if (!tier) continue
          recordTierBatches(pass, settledPipe, slot, tier, slot.settledRanges[tierIdx], wantGlass, boundRef, false)
        }
      }
    }

    // 2. Settled damaged per-car Early-Z pass (binds each car's 3D crashGrid & prevCrashGrid).
    const damagedSettledPipe = pipes[damagedSettledKey]
    if (damagedSettledPipe) {
      const boundRef = { bound: false }
      for (const slot of slots) {
        if (!hasAnyLoadedTier(slot) || !slot.damagedSettledCount) continue
        for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
          const tier = slot.tiers[tierIdx]
          if (!tier) continue
          recordTierBatches(pass, damagedSettledPipe, slot, tier, slot.damagedSettledRanges[tierIdx], wantGlass, boundRef, true)
        }
      }
    }

    // 3. Active LOD cross-fade intact dither pass (separate pipeline using dedicated *_dither entry points).
    const ditherPipe = pipes[ditherKey]
    if (ditherPipe) {
      const boundRef = { bound: false }
      for (const slot of slots) {
        if (!hasAnyLoadedTier(slot) || !slot.fadingCount) continue
        for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
          const tier = slot.tiers[tierIdx]
          if (!tier) continue
          recordTierBatches(pass, ditherPipe, slot, tier, slot.fadingRanges[tierIdx], wantGlass, boundRef, false)
        }
      }
    }

    // 4. Active LOD cross-fade damaged per-car dither pass.
    const damagedDitherPipe = pipes[damagedDitherKey]
    if (damagedDitherPipe) {
      const boundRef = { bound: false }
      for (const slot of slots) {
        if (!hasAnyLoadedTier(slot) || !slot.damagedFadingCount) continue
        for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
          const tier = slot.tiers[tierIdx]
          if (!tier) continue
          recordTierBatches(pass, damagedDitherPipe, slot, tier, slot.damagedFadingRanges[tierIdx], wantGlass, boundRef, true)
        }
      }
    }

    // 5. Selectively revealed mechanical under-structure (`understructure.glb`, 0 intact draws, W3.4).
    if (!wantGlass) {
      for (const slot of slots) {
        const under = slot.understructure
        if (!under || slot.carCount <= 0) continue
        let boundGeo = false
        let lastPipe: GPURenderPipeline | null = null
        for (let i = 0; i < slot.carCount; i++) {
          const revealMask = slot.instUnderstructureMask[i]
          if (revealMask === 0) continue
          const crashView = slot.instCrashViews[i]
          const mode = resolveUnderstructurePipelineMode(revealMask, crashView !== null)
          if (mode === 'culled') continue
          const pipe = mode === 'crash_deformed' ? damagedSettledPipe : settledPipe
          if (!pipe) continue
          const prevCrashView = slot.instPrevCrashViews[i] ?? damageBridge.fallbackView
          for (let bi = 0; bi < under.batches.length; bi++) {
            const batch = under.batches[bi]
            if (batch.glass || !batch.group || !batch.understructureRanges?.length) continue
            const nSpans = filterUnderstructureRangesInto(batch.understructureRanges, revealMask, underSpanScratch)
            if (nSpans === 0) continue
            const bg =
              mode === 'crash_deformed' && crashView
                ? damagedBatchGroupFor(slot, under, batch, crashView, prevCrashView)
                : batch.group
            if (!bg) continue
            if (lastPipe !== pipe) {
              pass.setPipeline(pipe)
              pass.setBindGroup(1, worldGroupNow!)
              lastPipe = pipe
            }
            if (!boundGeo) {
              pass.setVertexBuffer(0, under.model.vertex)
              pass.setIndexBuffer(under.model.index, 'uint32')
              boundGeo = true
            }
            pass.setBindGroup(0, bg)
            for (let si = 0; si < nSpans; si++) {
              pass.drawIndexed(underSpanScratch[si].count, 1, underSpanScratch[si].first, 0, i)
            }
          }
        }
      }

      // 6. Detached rolling GLB wheels (`*_Roll` forged rim + tire sub-mesh on physical rigid bodies, W3.3).
      if (settledPipe) {
        let boundPipe = false
        for (const slot of slots) {
          const tier = slot.tiers[0] ?? slot.tiers[1]
          const range = slot.detachedWheelRange
          if (!tier || range.count <= 0) continue
          let boundGeo = false
          for (let bi = 0; bi < tier.batches.length; bi++) {
            const batch = tier.batches[bi]
            if (batch.glass || !batch.group) continue
            let boundBatchBg = false
            for (let k = 0; k < range.count; k++) {
              const nSpans = detachedWheelSpansForCorner(
                batch.partRanges,
                slot.detachedWheelCorners[k],
                slot.detachedWheelShredded[k] !== 0,
                detachedWheelSpanScratch,
              )
              if (nSpans === 0) continue
              if (!boundPipe) {
                pass.setPipeline(settledPipe)
                pass.setBindGroup(1, worldGroupNow!)
                boundPipe = true
              }
              if (!boundGeo) {
                pass.setVertexBuffer(0, tier.model.vertex)
                pass.setIndexBuffer(tier.model.index, 'uint32')
                boundGeo = true
              }
              if (!boundBatchBg) {
                pass.setBindGroup(0, batch.group)
                boundBatchBg = true
              }
              const inst = range.first + k
              for (let si = 0; si < nSpans; si++) {
                pass.drawIndexed(detachedWheelSpanScratch[si].count, 1, detachedWheelSpanScratch[si].first, 0, inst)
              }
            }
          }
        }
      }
    }
  }

  function beginCastShadows(): void {
    shadowOriginNow = null
    for (const slot of slots) {
      slot.casts = 0
      slot.castCascades[0].length = 0
      slot.castCascades[1].length = 0
      slot.damagedCastCascades[0].length = 0
      slot.damagedCastCascades[1].length = 0
      slot.shadowDetachedWheels.length = 0
      slot.shadowDrawsNow = 0
    }
  }

  function castShadow(modelId: string, planned: HuskPlanned, mask: number, origin: Vec3, deform?: DeformState): void {
    const slot = byId.get(modelId)
    if (!slot || !hasAnyLoadedTier(slot)) return
    shadowOriginNow = origin
    const idx = slot.casts
    if (!hasShadowCapacity(slot, idx + 1)) return
    const distM = Math.sqrt(planned.d2) * 0.1
    const wantedLod = slot.vlodMode
      ? (slot.forceTier !== null ? slot.forceTier : sculptedShadowTierFor(distM, (mask & 1) ? 0 : 1))
      : planned.level
    const lod = resolveLoadedTierIdx(slot, wantedLod)
    if (lod < 0) return
    const tier = slot.tiers[lod]!
    const detachedWheelsMask = detachedWheelsMaskForCar(planned.car, wheelsNow)
    const hiddenMask = hiddenMaskForCar(planned.car, tier.tierKind, wheelsNow)
    slot.shadowLod[idx] = lod
    slot.shadowDistM[idx] = distM
    slot.shadowPartMask[idx] = hiddenMask.partMask
    slot.shadowShatteredGlass[idx] = hiddenMask.shatteredGlass
    const carDeform = deform !== undefined ? deform : extractCarDeformState(planned.car)
    const crash = damageBridge.acquire(carDeform, true)
    const transform = crash ? computeSculptedCrashTransform(slot.manifest, planned.car.size, carDeform) : null
    const mo = idx * SCULPTED_CRASH_META_WORDS
    const hasCrash = Boolean(crash && transform && writeSculptedCrashMeta(slot.shadowCrashMetaCpu, mo, crash, transform, false))
    if (hasCrash && crash) {
      slot.shadowCrashViews[idx] = crash.view
    } else {
      writeIntactCrashMeta(slot.shadowCrashMetaCpu, mo)
      slot.shadowCrashViews[idx] = null
    }
    const damageScalars = populateRigDamage(slot, planned.car, detachedWheelsMask, undefined, false)
    fillSculptedRig(
      slot.sunCpu,
      idx * SCULPTED_POSE_WORDS,
      planned.car,
      origin,
      tier.rig,
      slot.manifest,
      wheelsNow,
      rainNow,
      null,
      undefined,
      tier.tierKind,
      damageScalars,
    )
    const targetCascades = hasCrash ? slot.damagedCastCascades : slot.castCascades
    if (mask & 1) targetCascades[0].push(idx)
    if (mask & 2) targetCascades[1].push(idx)
    slot.casts = idx + 1
  }

  function finishCast(shadowOriginFallback?: Vec3): void {
    const shadowOrigin = shadowOriginNow ?? shadowOriginFallback ?? null
    for (const slot of slots) {
      // Append active detached rolling GLB wheels to Cascade 0 shadow casters in the exact shadow anchor frame.
      const activeDetached = shadowOrigin
        ? detachedWheelTracker.instancesForModel(slot.id, detachedWheelListScratch)
        : []
      if (activeDetached.length > 0 && slot.tiers[0] && shadowOrigin) {
        for (let k = 0; k < activeDetached.length; k++) {
          const idx = slot.casts
          if (!hasShadowCapacity(slot, idx + 1)) break
          const dw = activeDetached[k]
          const o = idx * SCULPTED_POSE_WORDS
          const mo = idx * SCULPTED_CRASH_META_WORDS
          slot.sunCpu.fill(0, o, o + SCULPTED_POSE_WORDS)
          writeDetachedWheelMatrix(
            slot.sunCpu,
            o + dw.rollBone * 16,
            dw.piece.pos,
            dw.piece.rot,
            dw.pivot,
            dw.cellsPerMeter,
            shadowOrigin,
          )
          writeIntactCrashMeta(slot.shadowCrashMetaCpu, mo)
          slot.shadowCrashViews[idx] = null
          const dwPos = slot.shadowDetachedWheels.length
          slot.shadowDetachedWheels.push(idx)
          slot.shadowDetachedWheelCorners[dwPos] = dw.cornerIdx
          const carShredBits = slot.carShreddedTires.get(dw.carId) ?? 0
          slot.shadowDetachedWheelShredded[dwPos] = (carShredBits & (1 << dw.cornerIdx)) !== 0 ? 1 : 0
          slot.casts = idx + 1
        }
      }
      if (slot.casts > 0) {
        device.queue.writeBuffer(slot.shadowBuf, 0, slot.sunCpu.buffer, 0, slot.casts * SCULPTED_POSE_WORDS * 4)
        device.queue.writeBuffer(slot.shadowCrashMetaBuf, 0, slot.shadowCrashMetaCpu.buffer, 0, slot.casts * SCULPTED_CRASH_META_WORDS * 4)
      }
    }
  }

  function recordShadowList(
    pass: GPURenderPassEncoder,
    pipe: GPURenderPipeline,
    cascade: 0 | 1,
    cascadeGroup: GPUBindGroup,
    perCarDamaged: boolean,
  ): number {
    let draws = 0
    let boundPipe = false
    for (const slot of slots) {
      const list = perCarDamaged ? slot.damagedCastCascades[cascade] : slot.castCascades[cascade]
      if (!hasAnyLoadedTier(slot) || !list.length) continue
      if (!boundPipe) {
        pass.setPipeline(pipe)
        pass.setBindGroup(0, cascadeGroup)
        boundPipe = true
      }
      if (!perCarDamaged) {
        pass.setBindGroup(1, slot.shadowGroup)
      }
      let lastTier = -1
      const coarsest = coarsestLoadedTierIdx(slot)
      let runTier = -1
      let runStart = -1
      let runCount = 0
      const flushIntactShadow = () => {
        if (runCount <= 0 || runTier < 0) return
        const tier = slot.tiers[runTier]
        if (tier && tier.shadowCount > 0) {
          if (runTier !== lastTier) {
            pass.setVertexBuffer(0, tier.model.vertex)
            pass.setIndexBuffer(tier.model.index, 'uint32')
            lastTier = runTier
          }
          pass.drawIndexed(tier.shadowCount, runCount, 0, 0, runStart)
          draws++
          slot.shadowDrawsNow++
        }
        runTier = -1
        runStart = -1
        runCount = 0
      }

      for (let i = 0; i < list.length; i++) {
        const inst = list[i]
        const tierIdx = slot.vlodMode
          ? resolveLoadedTierIdx(slot, slot.forceTier !== null ? slot.forceTier : sculptedShadowTierFor(slot.shadowDistM[inst], cascade))
          : (cascade === 1 ? coarsest : resolveLoadedTierIdx(slot, slot.shadowLod[inst]))
        const tier = tierIdx >= 0 ? slot.tiers[tierIdx] : null
        if (!tier || tier.shadowCount <= 0) continue
        const partMask = slot.shadowPartMask[inst]
        const shattered = slot.shadowShatteredGlass[inst]
        if (!perCarDamaged && partMask === 0xffffffff && shattered === 0) {
          if (runCount > 0 && runTier === tierIdx && runStart + runCount === inst) {
            runCount++
          } else {
            flushIntactShadow()
            runTier = tierIdx
            runStart = inst
            runCount = 1
          }
          continue
        }
        flushIntactShadow()
        if (perCarDamaged) {
          const crashView = slot.shadowCrashViews[inst]
          pass.setBindGroup(1, crashView ? damagedShadowGroupFor(slot, crashView) : slot.shadowGroup)
        }
        if (tierIdx !== lastTier) {
          pass.setVertexBuffer(0, tier.model.vertex)
          pass.setIndexBuffer(tier.model.index, 'uint32')
          lastTier = tierIdx
        }
        if (partMask === 0xffffffff && shattered === 0) {
          pass.drawIndexed(tier.shadowCount, 1, 0, 0, inst)
          draws++
          slot.shadowDrawsNow++
        } else {
          for (let bi = 0; bi < tier.batches.length; bi++) {
            const batch = tier.batches[bi]
            if (batch.glass || batch.cabin) continue
            const spans = sculptedVisiblePartRanges(
              batch.partRanges,
              partMask,
              shattered,
              tier.tierKind === 'coarse',
              visibleSpanScratch,
            )
            for (let si = 0; si < spans.length; si++) {
              pass.drawIndexed(spans[si].count, 1, spans[si].first, 0, inst)
              draws++
              slot.shadowDrawsNow++
            }
          }
        }
      }
      flushIntactShadow()
    }
    return draws
  }

  function recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1, cascadeGroup: GPUBindGroup): number {
    if (unloaded) return 0
    let draws = 0
    if (pipes.shadow) {
      draws += recordShadowList(pass, pipes.shadow, cascade, cascadeGroup, false)
      if (cascade === 0) {
        let boundPipe = false
        for (const slot of slots) {
          const tier = slot.tiers[0] ?? slot.tiers[1]
          if (!tier || !slot.shadowDetachedWheels.length) continue
          if (!boundPipe) {
            pass.setPipeline(pipes.shadow)
            pass.setBindGroup(0, cascadeGroup)
            boundPipe = true
          }
          pass.setBindGroup(1, slot.shadowGroup)
          pass.setVertexBuffer(0, tier.model.vertex)
          pass.setIndexBuffer(tier.model.index, 'uint32')
          for (let bi = 0; bi < tier.batches.length; bi++) {
            const batch = tier.batches[bi]
            if (batch.glass || batch.cabin) continue
            for (let k = 0; k < slot.shadowDetachedWheels.length; k++) {
              const nSpans = detachedWheelSpansForCorner(
                batch.partRanges,
                slot.shadowDetachedWheelCorners[k],
                slot.shadowDetachedWheelShredded[k] !== 0,
                detachedWheelSpanScratch,
              )
              const inst = slot.shadowDetachedWheels[k]
              for (let si = 0; si < nSpans; si++) {
                pass.drawIndexed(detachedWheelSpanScratch[si].count, 1, detachedWheelSpanScratch[si].first, 0, inst)
                draws++
                slot.shadowDrawsNow++
              }
            }
          }
        }
      }
    }
    if (pipes.shadowDamaged) {
      draws += recordShadowList(pass, pipes.shadowDamaged, cascade, cascadeGroup, true)
    }
    return draws
  }

  function repairVehicle(carKey: number): void {
    // Orphan still-live detached street wheel pieces instead of unbinding them so they remain
    // sculpted GLB wheels (meshDrawn = true, zero voxel pop-back) until the solver despawns them (#2189).
    detachedWheelTracker.repairVehicle(carKey, { orphanLive: true })
    for (const slot of slots) {
      slot.panelSprings.delete(carKey)
      if (slot.glassPaneMasks.has(carKey)) slot.glassPaneMasks.set(carKey, 0)
      slot.carShreddedTires.delete(carKey)
    }
  }

  function unload(): void {
    if (unloaded) return
    unloaded = true
    ownedWheelIds.clear()
    wheelSparkCount = 0
    detachedWheelTracker.clear()
    for (const slot of slots) {
      slot.hiSeq++
      slot.modelParamsBuf.destroy()
      slot.dynamicBuf.destroy()
      slot.crashMetaBuf.destroy()
      slot.shadowBuf.destroy()
      slot.shadowCrashMetaBuf.destroy()
      slot.damagedShadowGroups = new WeakMap()
      slot.instCrashViews.fill(null)
      slot.instPrevCrashViews.fill(null)
      slot.shadowCrashViews.fill(null)
      slot.history.clear()
      slot.panelSprings.clear()
      slot.glassPaneMasks.clear()
      slot.carShreddedTires.clear()
      slot.lod.reset()
      destroyAllTiers(slot)
    }
    damageBridge.destroy()
  }

  return {
    activeIds: slots.map((s) => s.id),
    damageBridge,
    detachedWheelTracker,
    hasVlodModels,
    handles: (id) => byId.has(id),
    manifestFor: (id) => byId.get(id)?.manifest ?? null,
    paintFallbackFor: (id) => byId.get(id)?.manifest.paintFallbackRgb ?? null,
    cabinFracFor: (id) => byId.get(id)?.manifest.cabinFrac ?? null,
    paneGeometryFor: (id) => byId.get(id)?.paneGeometry ?? null,
    understructureAnchorsFor: (id) => byId.get(id)?.understructureAnchors ?? null,
    wheelSparks: () => (wheelSparkCount === 0 ? EMPTY_WHEEL_SPARKS : wheelSparksBuf.slice(0, wheelSparkCount)),
    repairVehicle,
    warm,
    loadModel,
    ensureHiLoaded,
    resetFrame,
    tickStreams,
    sweepDamage: () => damageBridge.sweep(),
    damageBridgeStats: () => damageBridge.stats(),
    planCar,
    beginPrepare,
    prepareModel,
    draw,
    beginCastShadows,
    castShadow,
    finishCast,
    recordShadow,
    ownsWheel: (wheelId) => ownedWheelIds.has(wheelId),
    driverCabinFor(modelId, size, baseCabin) {
      const slot = byId.get(modelId)
      if (!slot || !hasAnyLoadedTier(slot)) return undefined
      return sculptedDriverCabin(size, baseCabin, slot.manifest)
    },
    steeringGripLocalFor(modelId, size, steerRad) {
      const slot = byId.get(modelId)
      if (!slot || !hasAnyLoadedTier(slot)) return null
      return sculptedSteeringGripLocal(size, steerRad, slot.manifest)
    },
    statsFor(modelId) {
      const slot = byId.get(modelId)
      if (!slot) return null
      return {
        draws: slot.drawsNow,
        solid: slot.solidDrawsNow,
        triangles: slot.trianglesNow,
        shadowDraws: slot.shadowDrawsNow,
        damagedCars: slot.damagedCarsNow,
        damagedDraws: slot.damagedDrawsNow,
        understructureDraws: slot.understructureDrawsNow,
        detachedWheelDraws: slot.detachedWheelDrawsNow,
        ditherDraws: slot.ditherDrawsNow,
      }
    },
    streamStatsFor(modelId) {
      const slot = byId.get(modelId)
      if (!slot) return null
      return {
        vlodMode: slot.vlodMode,
        hiState: slot.hiStream.state,
        hiError: slot.hiError,
        hiLoads: slot.hiStream.loads,
        hiEvictions: slot.hiStream.evictions,
        farSeconds: slot.hiStream.farSeconds,
        baseGpuBytes: slot.baseGpuBytes,
        hiGpuBytes: slot.hiGpuBytes,
        byTier: slot.lastByTier,
        activeTransitions: slot.lastActiveTransitions,
        l0HeldAtL1: slot.lastL0HeldAtL1,
        nearestDistM: slot.lastNearestDistM,
        ditherDraws: slot.ditherDrawsNow,
      }
    },
    setLodControlsFor(modelId, controls) {
      const slot = byId.get(modelId)
      if (!slot) return false
      if (controls.allowEvict !== undefined) slot.allowEvict = Boolean(controls.allowEvict)
      if (controls.evictHoldSec !== undefined && Number.isFinite(controls.evictHoldSec) && controls.evictHoldSec > 0) {
        slot.evictHoldSec = controls.evictHoldSec
      }
      if (controls.fadeEnabled !== undefined) slot.fadeEnabled = Boolean(controls.fadeEnabled)
      if (controls.fadeSec !== undefined && Number.isFinite(controls.fadeSec) && controls.fadeSec >= 0) {
        slot.lod.fadeSec = controls.fadeSec
      }
      if (controls.forceTier !== undefined) {
        slot.forceTier = controls.forceTier === null ? null : Math.max(0, Math.min(SCULPTED_LOD_COUNT - 1, Math.floor(controls.forceTier)))
      }
      if (controls.hiPinned !== undefined) slot.hiPinned = Boolean(controls.hiPinned)
      if (controls.forceEvictHi) evictHi(slot, true)
      return true
    },
    totalStats() {
      let draws = 0
      let solid = 0
      let triangles = 0
      let shadowDraws = 0
      let damagedCars = 0
      let damagedDraws = 0
      let understructureDraws = 0
      let detachedWheelDraws = 0
      let ditherDraws = 0
      for (const slot of slots) {
        draws += slot.drawsNow
        solid += slot.solidDrawsNow
        triangles += slot.trianglesNow
        shadowDraws += slot.shadowDrawsNow
        damagedCars += slot.damagedCarsNow
        damagedDraws += slot.damagedDrawsNow
        understructureDraws += slot.understructureDrawsNow
        detachedWheelDraws += slot.detachedWheelDrawsNow
        ditherDraws += slot.ditherDrawsNow
      }
      return {
        draws,
        solid,
        triangles,
        shadowDraws,
        damagedCars,
        damagedDraws,
        understructureDraws,
        detachedWheelDraws,
        ditherDraws,
      }
    },
    unload,
  }
}
