// Generated cars' HSK1 meshes drawn on the street in place of their voxel records (#961, #1141), imported by tier2.ts only
// when `?huskCar=<name>`, `?huskCars=a,b,c`, or `HUSK_STREET_MODELS` enables one or more models (husk-car.ts holds the
// switches, phone variant rules, pose maths, global LOD planner, damage classification, range visibility, and the slot).
//
// Multi-model instancing, unified mesh damage, Early-Z split & sliced upload budget (#1141):
// - All loaded models share one `createHuskGpu(device)`, one per-frame view/sun uniform, and one world bind group.
// - Each frame `collectAll` gathers EVERY street car of each loaded model (intact AND damaged — zero `huskCarDamaged`
//   voxel pop-back), plans LODs across all cars with one global L0 limit (2 desktop, 0 phone), and hides their voxel
//   looks (`Piece.meshDrawn = true`).
// - Intact and crumpled-only cars render through Early-Z-preserving solid pipelines (`fs_lit_solid`, `fs_lit_vel_solid`,
//   `fs_glass_solid`, `fs_aux` — zero `discard`, zero 3D occupancy fetches). Detached breakaway panels and shattered
//   window panes skip their HSK1 v3 `(part, pane)` ranges cleanly without leaving the Early-Z solid pipeline.
// - Only actively cleaved or non-planar carved cars bind the separate carved pipeline (`fs_lit`, `fs_lit_vel`,
//   `fs_glass`, `fs_aux_carved`) with analytic Cleave planes and optional coarse 10 cm `r8uint` occupancy.
import {
  CAR_REC_BOX_OFFSET, CAR_REC_CRASH_OFFSET, CAR_REC_DAMAGE_OFFSET, CAR_REC_OCC_OFFSET, CAR_REC_PLANES_OFFSET,
  CAR_REC_STROBE_OFFSET, CAR_REC_SURFACE_OFFSET, CAR_REC_WORDS, LIT_WORDS, writeLitSampling, writeLitViewProj, type SourceDisplayInput,
} from './oracle-glb.ts'
import {
  buildCrashField, crashSettings, crashSettingsRevision, hideCrashGrid, showCrashGrid,
  type CrashGridShown, type DeformState,
} from './crash-field.ts'
import { upholsteryFor, VEHICLE_NEAR_FADE_START, writeCarPaintRec, type HuskPaintOverride } from './husk-materials.ts'
import { VIS_NORMAL_FORMAT } from './march.ts'
import { createHuskGpu, drawHuskRanges, movingHuskDoors, writeHuskDoors, type HuskDraw, type HuskLoaded, type HuskSlices, type HuskTextureSet, type HuskWorld } from './husk-view.ts'
import { estimateTextureBytes } from '../probe/gpu.ts'
import {
  fleetLod2SlotName, huskDoorCount, HUSK_LEVEL_COUNT, HUSK_MAX_L0, HUSK_PHONE_MAX_BYTES,
  huskCarHasDamage, huskCarHasHiddenRanges, huskCarNeedsCarved, huskExhaustTips, huskLampAt,
  huskModelMatrix, isFleetLod2SlotName, markFleetLod2Ready, planHuskLevelsMulti, resetFleetLod2Ready,
  type FleetArchetypeId, type FleetLod2ReadyInfo, type HuskCamera, type HuskCarCoarseLive, type HuskCarPose,
  type HuskModelStats, type HuskPlanGroup, type HuskPlanned, type HuskStreetPass, type HuskStreetStats, type HuskVariant,
} from './husk-car.ts'
import { FACTORY_BASE_PAINT, FLEET_ARCHETYPES, uploadFleetLod2 } from './fleet-lod2.ts'
import type { CarReflBody } from './car-reflections.ts'
import { STREET_WHEEL_ID, surfaceUnit, writeVehicleSurface } from './vehicle-surface.ts'
import type { Wheels } from './wheels.ts'
import type { VehicleLampAt } from './lights.ts'
import type { Piece } from './pieces.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import type { HiZSnapshot } from './hiz-cull.ts'
import {
  createHuskIndirectCuller, createHuskMegaSlabs, extractHuskFrustumPlanes,
  HUSK_BATCH_META_WORDS, HUSK_CULL_INST_WORDS, HUSK_DRAW_TEMPLATE_WORDS, HUSK_MAT_WORDS,
} from './husk-cull.ts'
import { FAR, NEAR } from '../probe/gpu.ts'
import { createSculptedCarRuntime, type SculptedLodControls, type SculptedStreamStats } from './sculpted-car-runtime.ts'
import { streetSculptIds, type ShippedSculpts } from './sculpted-car-release.ts'
import type { ShippedSculptedPackage } from './sculpted-car-manifest.ts'
import type { SculptedDriverTelemetry } from './sculpted-car-rig.ts'
import { extractCarDeformState } from './vehicle-damage-bridge.ts'
import type { Crumbs } from './crumbs.ts'
import type { GlassShatterAudioTarget } from './vehicle-damage-glass.ts'
import type { DetachedWheelPiece } from './vehicle-damage-wheels.ts'

type V3 = readonly [number, number, number]
export type HuskStreetInput = Pick<SourceDisplayInput, 'width' | 'height' | 'format' | 'view' | 'prevView' | 'prevAspect' | 'ndcJitter' | 'temporal' | 'writeVelocity' | 'cameraCut' | 'sun' | 'sunColour' | 'ambient' | 'tubeLights' | 'knobs'> & {
  world: HuskWorld
  wheels?: Wheels['state']
  rain?: number
  driver?: SculptedDriverTelemetry
  /** Monotonic simulation clock in seconds (used for deterministic sculpted lamp flicker & panel spring rattle). */
  simTimeSec?: number
  /** Frame step duration in seconds (used for frame-rate-independent sculpted panel springs). */
  dtSec?: number
  /** Candidate physical detached wheel rigid-body pieces for `DetachedWheelTracker` binding (#2187, #2189). */
  detachedPieces?: readonly DetachedWheelPiece[]
  /** Live physical piece lookup by `born.id` for reconciling/pruning detached rolling GLB wheels (#2187, #2189). */
  livePieceById?: ReadonlyMap<number, DetachedWheelPiece> | ((bodyId: number) => DetachedWheelPiece | undefined)
  /** Live physical body ID set/predicate for pruning despawned detached rolling GLB wheels (#2187, #2189). */
  livePieceIds?: ReadonlySet<number> | ((bodyId: number) => boolean)
  /** Optional tumbling debris particle sink for newly shattered sculpted glass panes (#2186, #2189). */
  crumbs?: Pick<Crumbs, 'burst'> | null
  /** Optional glass shatter audio sink for newly shattered sculpted glass panes (#2186, #2189). */
  glassAudio?: GlassShatterAudioTarget | null
  /** True when reduced-motion accessibility mode suppresses glass shard bursts. */
  reducedMotion?: boolean
  /** Read-only opaque scene-color snapshot view (mirrors `world.sceneColorTex`, or 1×1 fallback when disabled, #2181). */
  sceneColorTex?: GPUTextureView | null
  /** Linear clamp-to-edge sampler for `sceneColorTex` (mirrors `world.sceneColorSampler`, #2181). */
  sceneColorSampler?: GPUSampler | null
  /** True when `sceneColorTex` holds this frame's opaque scene-color snapshot (tier >= `med`, #2181). */
  sceneColorEnabled?: boolean
  /** Active viewport UV scale `[size / allocSize]` into grow-only `sceneColorTex` (#2181). */
  sceneColorUvScale?: readonly [number, number] | null
  /** Half-texel-inset max UV `[(size - 0.5) / allocSize]` for linear sampling of `sceneColorTex` (#2181). */
  sceneColorUvClamp?: readonly [number, number] | null
  /** Optional explicit frame delta time in seconds (deterministic tests/replays; falls back to wall-clock). */
  frameDtSec?: number
}

export interface HuskLoadResult {
  name: string
  url: string
  variant: HuskVariant
  bytes: number
  gpuBytes: number
  triangles: number
  levelTriangles: number[]
  uploadMs: number
}

export interface HuskStreet extends HuskStreetPass {
  /** Loads the first model from one URL (backwards-compatible single-model API). */
  load(url: string): Promise<HuskLoadResult>
  /** Loads a named model from the first succeeding candidate URL (e.g. `.phone.bin` then `.bin`). */
  loadModel(name: string, urls: string | readonly string[]): Promise<HuskLoadResult>
  /** Preloads the lightweight LOD2/LOD3 polygon fleet for all vehicle archetypes at boot (~1.5 MB GPU, #1612). */
  preloadFleetLod2(archetypes?: readonly FleetArchetypeId[]): FleetLod2ReadyInfo
  /** True once the preloaded LOD2/LOD3 polygon fleet is uploaded to GPU memory (#1612). */
  readonly fleetLod2Ready: boolean
  /** Total GPU bytes held by the preloaded LOD2/LOD3 polygon fleet (#1612). */
  readonly fleetLod2Bytes: number
  /** True when `name` has a full HSK1 `.bin` pack on the GPU. Pass `allLevels` for a close-up preview. */
  hasFullPackReady(name: string, allLevels?: boolean): boolean
  /** True when `name` is a configured HSK1 model slot in this session (never fleet fallback slots, #1645). */
  knowsModel(name: string): boolean
  /** Sets priority model ids (player/opening/summoned cars) whose upload slices finish ahead of ambient traffic (#1645). */
  setPriorityModels(names: readonly string[]): void
  /** Drains up to `maxSteps` upload slices while covered or in overhead map view (live `prepare()` stays <= 1 slice/frame, #1645). */
  tickUploads(maxSteps?: number): boolean
  /** Demotes a full HSK1 `.bin` model back to the preloaded LOD2/LOD3 polygon fleet under memory pressure (never voxels, #1612). */
  demoteToLod2(name: string): boolean
  /** Resolves once every level of every loaded model is on the GPU. */
  whenReady(): Promise<void>
  /** Resolves once every level of one named model is on the GPU. */
  whenModelReady(name: string): Promise<void>
  /** Pre-warms lit, glass, and aux pipelines one per turn at boot so neither boot nor first visible mesh draw stalls mid-frame. */
  warm(format: GPUTextureFormat): Promise<void>
  prepare(input: HuskStreetInput): boolean
  /** Dispatches GPU frustum + Reversed-Z Hi-Z culling and mega-slab sync before `record` (#1495). */
  dispatchCull(encoder: GPUCommandEncoder, hiz?: HiZSnapshot | null): boolean
  /** Enables or disables GPU-driven culling + `drawIndexedIndirect` (default true when supported; false forces legacy direct path for A/B benchmarks). */
  gpuIndirectEnabled: boolean
  record(pass: GPURenderPassEncoder): void
  recordGlass(pass: GPURenderPassEncoder): void
  recordAux(pass: GPURenderPassEncoder): void
  /** Queues LOD2 (Cascade 0) and LOD3 (Cascade 1) instanced directional shadow casters for all meshed cars (#1141). */
  castShadows(shadows: DynamicShadows): boolean
  /** Records depth-only mesh shadow draws into the active cascade pass (#1141). */
  recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1): void
  /** Sets or clears a per-car paint colour & finish override by stable `HuskCarPose.key` (`null` restores pose/baked livery). */
  setCarPaint(key: number, paint: HuskPaintOverride | null): void
  /** True when at least one ready mesh car is visible in the frustum this frame (zero-allocation check for envProbe gating). */
  readonly hasVisible: boolean
  /** True when the prepared frame has at least one transparent vehicle glass draw (gates scene-color refraction copy, #2181). */
  readonly hasGlass?: boolean
  /** Reusable wheel asset ID recorded in a loaded HSK1 pack's header, if any (#1094). */
  wheelIdOf?(name: string): string | undefined
  /** Active sculpted car model ids handled by the unified sculpted runtime (#2162). */
  readonly sculptedModels?: readonly string[]
  /** Live two-file VLOD1 streaming & LOD telemetry for a sculpted model (#2161, #2163). */
  sculptedStreamStats?(modelName: string): SculptedStreamStats | null
  /** Optional runtime/verification controls for a sculpted model's LOD & eviction behavior. */
  setSculptedLodControls?(modelName: string, controls: SculptedLodControls): boolean
  /** Pre-loads a sculpted model's on-demand `<id>_hi.glb` (L0) tier without waiting for proximity. */
  ensureSculptedHiLoaded?(modelName: string): Promise<boolean>
  /** Shows the voxel looks again and lets go of every model's GPU resources. */
  unload(): void
}

interface Last { pos: [number, number, number]; rot: [number, number, number, number]; off: [number, number, number]; size: V3; doorFL: number; doorFR: number; seen: number; brakeRamp: number }

/** Advances a car's smooth LED brake-ramp envelope (crisp ~38 ms turn-on, smooth ~115 ms trailing release). */
export function stepCarBrakeRamp(prev: number, targetBrake: number, dtSec = 1 / 60): number {
  const target = Number.isFinite(targetBrake) ? Math.max(0, Math.min(1.5, targetBrake)) : 0
  const cur = Number.isFinite(prev) ? Math.max(0, Math.min(1.5, prev)) : 0
  const dt = Number.isFinite(dtSec) ? Math.max(1 / 240, Math.min(0.1, dtSec)) : 1 / 60
  const tau = target >= cur ? 0.038 : 0.115
  const alpha = 1 - Math.exp(-dt / tau)
  const next = cur + (target - cur) * alpha
  return Math.abs(next - target) < 0.002 ? target : next
}

/**
 * Encodes smooth brake-ramp (`0..1.5` at 0.001 resolution) and subtle idle LED blade sheen phase (`0.001..0.999`)
 * into one float (`CarRec.strobe.z`, `o + CAR_REC_STROBE_OFFSET + 2`), keeping `0` as the static/unset sentinel.
 */
export function packCarLedPhase(brakeRamp: number, phase01: number): number {
  const rampSteps = Math.round(Math.max(0, Math.min(1.5, Number.isFinite(brakeRamp) ? brakeRamp : 0)) * 1000)
  const wrapped = Number.isFinite(phase01) ? ((phase01 % 1) + 1) % 1 : 0
  return rampSteps + 0.001 + wrapped * 0.998
}

/**
 * Packs per-car lamp channels into `CarRec` with zero struct/ABI growth (#2096):
 * - `lamps.x` (`o + 32`): head lamp (`car.lamps[2]`, 0..2)
 * - `lamps.y` (`o + 33`): brake lamp (`car.lamps[0]`, 0..1.5)
 * - `lamps.z` (`o + 34`): reverse lamp (`car.lamps[1]`, 0..1)
 * - `lamps.w` (`o + 35`): carved occupancy flag
 * - `strobe.x/y` (`o + 80..81`): red/blue warning strobes
 * - `strobe.z` (`o + 82`): packed smooth brake-ramp + LED blade sheen phase
 * (`strobe.w` at `o + 83` is `CAR_REC_REF_LUM_OFFSET`, written by `writeCarPaintRec`.)
 */
export function packCarLampChannels(
  recs: Float32Array,
  o: number,
  lamps: readonly [number, number, number, number] | undefined,
  strobe: readonly [number, number] | undefined,
  hasOcc: boolean,
  brakeRamp: number,
  ledPhase: number,
): void {
  recs[o + 32] = lamps ? Math.max(0, lamps[2]) : 0
  recs[o + 33] = lamps ? Math.max(0, lamps[0]) : 0
  recs[o + 34] = lamps ? Math.max(0, Math.min(1.5, lamps[1])) : 0
  recs[o + 35] = hasOcc ? 1 : 0
  recs[o + CAR_REC_STROBE_OFFSET] = strobe ? strobe[0] || -1 : 0
  recs[o + CAR_REC_STROBE_OFFSET + 1] = strobe ? strobe[1] || -1 : 0
  recs[o + CAR_REC_STROBE_OFFSET + 2] = packCarLedPhase(brakeRamp, ledPhase)
}

interface SpecialDraw {
  readonly level: number
  readonly instance: number
  /** Moving panels occupy the slots immediately following the body. */
  readonly doors: number
  readonly partMask: number
  readonly shatteredGlass: number
  readonly occEntry: OccEntry | null
  readonly crashEntry: HuskCrashEntry | null
}

interface HuskCrashEntry {
  texture: GPUTexture | null
  view: GPUTextureView | null
  dims: readonly [number, number, number] | null
  revision: number
  repairEpoch: number
  settings: number
  texel: number
  seen: number
  built: number
  cpu: CrashGridShown | null
}

interface OccEntry {
  readonly texture: GPUTexture
  readonly view: GPUTextureView
  readonly size: readonly [number, number, number]
  revision: number
  planesKey: string
  seen: number
}

interface ShadowCascadePlan {
  level: number
  batchFirst: number
  batchCount: number
  readonly solidRanges: SpecialDraw[]
  readonly carvedDraws: SpecialDraw[]
}

interface ModelSlot {
  readonly name: string
  slice: HuskSlices | null
  loadError: string | null
  loaded: HuskLoaded | null
  lampAt: VehicleLampAt | null
  url: string | null
  packVariant: HuskVariant
  gpuBytes: number
  readonly activeCars: HuskCarPose[]
  readonly planned: HuskPlanned[]
  readonly shown: HuskPlanned[]
  readonly levelOf: Map<number, number>
  readonly byLevel: number[]
  readonly batchedByLevel: number[]
  readonly firstOf: number[]
  readonly countOf: number[]
  readonly cursor: number[]
  readonly solidRangeDraws: SpecialDraw[]
  readonly carvedDrawsList: SpecialDraw[]
  carsSeen: number
  carsMeshed: number
  carsDamaged: number
  drawsNow: number
  solidDrawsNow: number
  carvedDrawsNow: number
  trianglesNow: number
  queueBytes: number
  readonly last: Map<number, Last>
  readonly occ: Map<number, OccEntry>
  readonly crash: Map<DeformState, HuskCrashEntry>
  cars: GPUBuffer | null
  carCap: number
  recs: Float32Array
  /** Packed anchor-relative bounds per batched car slot (`[cx, cy, cz, rad, minX, minY, minZ, maxX, maxY, maxZ]`) for GPU culling (#1495). */
  bounds: Float32Array
  readonly groups: Map<HuskTextureSet, { group: GPUBindGroup; version: number }>
  specialGroups: WeakMap<GPUTextureView, WeakMap<GPUTextureView, Map<HuskTextureSet, { group: GPUBindGroup; version: number }>>>
  shadowCars: GPUBuffer | null
  shadowCarCap: number
  shadowRecs: Float32Array
  shadowSolidGroup: GPUBindGroup | null
  shadowSpecialGroups: WeakMap<GPUTextureView, WeakMap<GPUTextureView, GPUBindGroup>>
  readonly shadowCascades: readonly [ShadowCascadePlan, ShadowCascadePlan]
  readonly planGroup: HuskPlanGroup
}

/** Exact GPU allocation of a loaded pack's buffers and textures (compressed ASTC/BC7 or uncompressed RGBA8, #1613). */
function loadedGpuBytes(loaded: HuskLoaded): number {
  let total = loaded.vertex.size + loaded.frame.size + loaded.index.size
  for (let i = 0; i < loaded.textures.length; i++) {
    const t = loaded.textures[i]
    total += estimateTextureBytes({
      size: [t.width, t.height, t.depthOrArrayLayers],
      format: t.format,
      mipLevelCount: t.mipLevelCount,
      dimension: t.dimension,
      usage: t.usage,
    })
  }
  return total
}

function hasLevelNo(levels: readonly { level: number }[], targetLevel: number): boolean {
  for (let i = 0; i < levels.length; i++) if (levels[i].level === targetLevel) return true
  return false
}

export function createHuskStreet(
  device: GPUDevice,
  nameOrNames: string | readonly string[],
  opts: {
    variant?: HuskVariant
    indirect?: boolean
    warmShadows?: boolean
    warmVelocity?: boolean
    shippedSculpts?: ShippedSculpts
    sculptedCars?: readonly string[]
    sculptedQuery?: Pick<URLSearchParams, 'get' | 'has'> | null
    shippedSculpted?: readonly ShippedSculptedPackage[]
    vlodEvictHoldSec?: number
  } = {},
): HuskStreet {
  const gpu = createHuskGpu(device)
  const variant: HuskVariant = opts.variant ?? 'desktop'
  const maxL0 = variant === 'phone' ? 0 : HUSK_MAX_L0
  const initialNames = typeof nameOrNames === 'string' ? [nameOrNames] : [...nameOrNames]
  const models: ModelSlot[] = []
  const byName = new Map<string, ModelSlot>()

  const makeSlot = (modelName: string): ModelSlot => {
    const activeCars: HuskCarPose[] = []
    const planned: HuskPlanned[] = []
    const levelOf = new Map<number, number>()
    const slot: ModelSlot = {
      name: modelName,
      slice: null,
      loadError: null,
      loaded: null,
      lampAt: null,
      url: null,
      packVariant: variant,
      gpuBytes: 0,
      activeCars,
      planned,
      shown: [],
      levelOf,
      byLevel: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      batchedByLevel: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      firstOf: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      countOf: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      cursor: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      solidRangeDraws: [],
      carvedDrawsList: [],
      carsSeen: 0,
      carsMeshed: 0,
      carsDamaged: 0,
      drawsNow: 0,
      solidDrawsNow: 0,
      carvedDrawsNow: 0,
      trianglesNow: 0,
      queueBytes: 0,
      last: new Map<number, Last>(),
      occ: new Map<number, OccEntry>(),
      crash: new Map<DeformState, HuskCrashEntry>(),
      cars: null,
      carCap: 0,
      recs: new Float32Array(0),
      bounds: new Float32Array(0),
      groups: new Map(),
      specialGroups: new WeakMap(),
      shadowCars: null,
      shadowCarCap: 0,
      shadowRecs: new Float32Array(0),
      shadowSolidGroup: null,
      shadowSpecialGroups: new WeakMap(),
      shadowCascades: [
        { level: -1, batchFirst: 0, batchCount: 0, solidRanges: [], carvedDraws: [] },
        { level: -1, batchFirst: 0, batchCount: 0, solidRanges: [], carvedDraws: [] },
      ],
      planGroup: { cars: activeCars, lengthCells: 44, last: levelOf, out: planned },
    }
    models.push(slot)
    byName.set(modelName, slot)
    return slot
  }
  for (const n of initialNames) if (!byName.has(n)) makeSlot(n)

  const hidden = new Set<Piece>()
  const byLevel = new Array<number>(HUSK_LEVEL_COUNT).fill(0)
  const poseScratch: HuskCarPose[] = []
  const activePlanGroups: HuskPlanGroup[] = []
  const paintOverrides = new Map<number, HuskPaintOverride>()
  type MutableCarReflBody = { -readonly [K in keyof CarReflBody]: CarReflBody[K] }
  const reflBodyPool: MutableCarReflBody[] = []
  const DEFAULT_REFL_PAINT: readonly [number, number, number] = [0.36, 0.38, 0.42]
  const cabinFracForModel = (rawName: string): number => {
    const id = rawName.startsWith('fleet:') ? rawName.slice(6) : rawName
    if (id === 'bus' || id === 'trolley' || id === 'tram' || id === 'cable') return 0.62
    if (id === 'suv' || id === 'van' || id === 'truck' || id === 'delivery') return 0.52
    return 0.42
  }
  const factoryPaintForModel = (rawName: string): readonly [number, number, number] => {
    const id = (rawName.startsWith('fleet:') ? rawName.slice(6) : rawName).toLowerCase()
    return FACTORY_BASE_PAINT[id] ?? DEFAULT_REFL_PAINT
  }
  const rangeScratch: { firstIndex: number; indexCount: number }[] = []
  let carsSeen = 0, carsMeshed = 0, carsDamaged = 0, totalVisible = 0, hasGlassNow = false
  let frameNo = 0
  let lastLampMs = 0
  let lampClockSec = 0
  let occEpoch = 0
  let velocity = false, auxFrames = 0
  let drawsNow = 0, solidDrawsNow = 0, carvedDrawsNow = 0, trianglesNow = 0, queueBytes = 0
  let indirectDrawsNow = 0, directDrawsNow = 0, hizActiveNow = false
  let shadowCastersNow = 0, shadowDrawsNow = 0
  let shadowCascadeGroupsNow: readonly [GPUBindGroup, GPUBindGroup] | null = null
  const shadowAnchor: [number, number, number] = [0, 0, 0]
  let uploadCursor = 0
  const priorityModels = new Set<string>()
  const tickSkipScratch = new Set<string>()
  const tickStallScratch = new Map<string, number>()
  let unloaded = false
  // Direct instancing reads each pack in place. The indirect path copies the
  // same vertices, frames and indices into a second set of grow-only buffers.
  let gpuIndirectEnabled = opts.indirect ?? true
  let indirectDispatched = false
  let fleetLod2InfoNow: FleetLod2ReadyInfo | null = null
  let fleetLod2Pack: ReturnType<typeof uploadFleetLod2> | null = null
  let fleetSharedTextures: GPUTexture[] = []
  let cachedNames: string[] = []
  const rebuildCachedNames = () => {
    cachedNames = models.filter((m) => m.loaded !== null && !isFleetLod2SlotName(m.name)).map((m) => m.name)
  }
  let active: {
    litSolid: GPURenderPipeline
    litSolidIndirect: GPURenderPipeline | null
    litCarved: GPURenderPipeline
    glassSolid: GPURenderPipeline
    glassSolidIndirect: GPURenderPipeline | null
    glassCarved: GPURenderPipeline
    world: GPUBindGroup
  } | null = null
  let drawInput: HuskStreetInput | null = null
  const resolvedWorldScratch: HuskWorld = {
    globals: null as unknown as GPUBuffer,
    sunMap: null as unknown as GPUTextureView,
    localLights: null as unknown as GPUBuffer,
    envProbe: null,
    skySh: null,
    sceneColorTex: null,
    sceneColorSampler: null,
    sceneColorEnabled: false,
    sceneColorUvScale: null,
    sceneColorUvClamp: null,
  }

  let megaSlabs = createHuskMegaSlabs(device)
  const culler = createHuskIndirectCuller(device, gpuIndirectEnabled)
  const visAlignSlots = Math.max(256, device.limits?.minStorageBufferOffsetAlignment ?? 256) >>> 3
  let megaCars: GPUBuffer | null = null
  let megaCarLimit = 0
  let megaCarsVersion = 0
  let megaRecs = new Float32Array(0)
  let cullInstF32 = new Float32Array(64 * HUSK_CULL_INST_WORDS)
  let cullInstU32 = new Uint32Array(cullInstF32.buffer)
  let cullBatchU32 = new Uint32Array(32 * HUSK_BATCH_META_WORDS)
  let cullTmplU32 = new Uint32Array(64 * HUSK_DRAW_TEMPLATE_WORDS)
  let cullTmplI32 = new Int32Array(cullTmplU32.buffer)
  let cullMatF32 = new Float32Array(32 * HUSK_MAT_WORDS)
  const frustumPlanes = new Float32Array(24)
  const scheduledOpaqueDraws: { drawSlot: number; visByteOffset: number; set: HuskTextureSet }[] = []
  let scheduledOpaqueCount = 0
  let scheduledGlassSlots = new Uint32Array(64)
  let scheduledGlassOffsets = new Uint32Array(64)
  let scheduledGlassCount = 0
  const dynOffsetScratch: [number] = [0]
  const zeroDynOffset: readonly [number] = [0]
  const megaOpaqueGroups = new Map<HuskTextureSet, { group: GPUBindGroup; setVer: number; bufVer: number; carsVer: number }>()
  let megaGlassGroup: { group: GPUBindGroup; bufVer: number; carsVer: number } | null = null

  const words = new Float32Array(LIT_WORDS)
  const vp = new Float32Array(16), prevVp = new Float32Array(16), world = new Float32Array(16), prevWorld = new Float32Array(16)
  const eye: [number, number, number] = [0, 0, 0], prevEye: [number, number, number] = [0, 0, 0], origin: [number, number, number] = [0, 0, 0]
  // One shared uniform for the view and the sun; each model owns its own storage buffer of per-car records read by `instance_index`.
  const uniform = device.createBuffer({ label: 'husk-street-u', size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const pageQuery = opts.sculptedQuery !== undefined
    ? opts.sculptedQuery
    : (typeof location !== 'undefined' && typeof location.href === 'string' ? new URL(location.href).searchParams : null)
  const shippedList = (opts.shippedSculpted ?? opts.shippedSculpts) as ShippedSculpts
  const sculptedIds = opts.sculptedCars !== undefined
    ? opts.sculptedCars
    : streetSculptIds(pageQuery, variant, initialNames, shippedList)
  const sculpted = sculptedIds.length
    ? createSculptedCarRuntime(device, gpu, uniform, sculptedIds, {
      query: pageQuery,
      shipped: opts.shippedSculpted ?? (opts.shippedSculpts as readonly ShippedSculptedPackage[] | undefined),
      shippedSculpts: shippedList,
      vlodEvictHoldSec: opts.vlodEvictHoldSec,
      maxL0: variant === 'phone' ? 0 : undefined,
      baseHref: typeof location !== 'undefined' && typeof location.href === 'string' ? location.href : undefined,
    })
    : null
  if (sculpted) {
    for (const sid of sculpted.activeIds) if (!byName.has(sid)) makeSlot(sid)
  }
  let tube: GPUBuffer | null = null, knobs: GPUBuffer | null = null

  const groupFor = (
    m: ModelSlot,
    set: HuskTextureSet,
    input: HuskStreetInput,
    occView: GPUTextureView | null = null,
    crashView: GPUTextureView | null = null,
  ) => {
    let cache: Map<HuskTextureSet, { group: GPUBindGroup; version: number }>
    if (!occView && !crashView) {
      cache = m.groups
    } else {
      const ov = occView ?? gpu.dummyOccView
      const cv = crashView ?? gpu.dummyCrashView
      let byCrash = m.specialGroups.get(ov)
      if (!byCrash) { byCrash = new WeakMap(); m.specialGroups.set(ov, byCrash) }
      let bySet = byCrash.get(cv)
      if (!bySet) { bySet = new Map(); byCrash.set(cv, bySet) }
      cache = bySet
    }
    const g = cache.get(set)
    if (g && g.version === set.version) return g.group
    const group = device.createBindGroup({ label: `husk-street-bg-${m.name}`, layout: gpu.bindLayout, entries: [
      { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: set.colour }, { binding: 2, resource: gpu.sampler },
      { binding: 3, resource: { buffer: input.tubeLights } }, { binding: 4, resource: { buffer: input.knobs } }, { binding: 5, resource: set.normal },
      { binding: 6, resource: set.mask }, { binding: 7, resource: { buffer: m.cars! } }, { binding: 8, resource: set.material },
      { binding: 9, resource: occView ?? gpu.dummyOccView },
      { binding: 10, resource: crashView ?? gpu.dummyCrashView },
      { binding: 11, resource: gpu.crashSampler },
      { binding: 12, resource: { buffer: gpu.dummyVisibleIds } },
      { binding: 13, resource: { buffer: gpu.dummyMaterials } },
      { binding: 14, resource: { buffer: gpu.partEdges[set.edges ? 1 : 0]! } },
    ] })
    cache.set(set, { group, version: set.version })
    return group
  }

  const megaOpaqueGroupFor = (set: HuskTextureSet, input: HuskStreetInput): GPUBindGroup => {
    const bufVer = culler.bufferVersion
    const hit = megaOpaqueGroups.get(set)
    if (hit && hit.setVer === set.version && hit.bufVer === bufVer && hit.carsVer === megaCarsVersion) return hit.group
    const group = device.createBindGroup({
      label: 'husk-mega-opaque-bg',
      layout: gpu.bindLayout,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: set.colour },
        { binding: 2, resource: gpu.sampler },
        { binding: 3, resource: { buffer: input.tubeLights } },
        { binding: 4, resource: { buffer: input.knobs } },
        { binding: 5, resource: set.normal },
        { binding: 6, resource: set.mask },
        { binding: 7, resource: { buffer: megaCars! } },
        { binding: 8, resource: set.material },
        { binding: 9, resource: gpu.dummyOccView },
        { binding: 10, resource: gpu.dummyCrashView },
        { binding: 11, resource: gpu.crashSampler },
        { binding: 12, resource: { buffer: culler.visibleCarIdsBuffer!, offset: 0, size: culler.visibleSliceBytes } },
        { binding: 13, resource: { buffer: culler.materialsBuffer! } },
        { binding: 14, resource: { buffer: gpu.partEdges[set.edges ? 1 : 0]! } },
      ],
    })
    megaOpaqueGroups.set(set, { group, setVer: set.version, bufVer, carsVer: megaCarsVersion })
    return group
  }

  const megaGlassGroupFor = (input: HuskStreetInput): GPUBindGroup => {
    const bufVer = culler.bufferVersion
    if (megaGlassGroup && megaGlassGroup.bufVer === bufVer && megaGlassGroup.carsVer === megaCarsVersion) return megaGlassGroup.group
    const group = device.createBindGroup({
      label: 'husk-mega-glass-bg',
      layout: gpu.bindLayout,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: gpu.noMaskView },
        { binding: 2, resource: gpu.sampler },
        { binding: 3, resource: { buffer: input.tubeLights } },
        { binding: 4, resource: { buffer: input.knobs } },
        { binding: 5, resource: gpu.flatView },
        { binding: 6, resource: gpu.noMaskView },
        { binding: 7, resource: { buffer: megaCars! } },
        { binding: 8, resource: gpu.defaultMatView },
        { binding: 9, resource: gpu.dummyOccView },
        { binding: 10, resource: gpu.dummyCrashView },
        { binding: 11, resource: gpu.crashSampler },
        { binding: 12, resource: { buffer: culler.visibleCarIdsBuffer!, offset: 0, size: culler.visibleSliceBytes } },
        { binding: 13, resource: { buffer: culler.materialsBuffer! } },
        { binding: 14, resource: { buffer: gpu.partEdges[0]! } },
      ],
    })
    megaGlassGroup = { group, bufVer, carsVer: megaCarsVersion }
    return group
  }

  /** Pace subsequent per-car crash-field rebuilds to at most once every 4 frames (matching `hero-mesh.ts` `CRASH_FIELD_GAP`). */
  const HUSK_CRASH_GAP = 4
  /** Builds/reuses a per-car `crash_field.rs` 3D displacement texture and registers it for CPU readers (`showCrashGrid`, #1147). */
  const crashEntryFor = (m: ModelSlot, state: DeformState | undefined, allowRebuild: boolean): HuskCrashEntry | null => {
    if (!state || !state.impactCount) return null
    let entry = m.crash.get(state)
    const settingsRev = crashSettingsRevision()
    const repEpoch = state.repairEpoch ?? 0
    const needsRebuild = !entry || entry.settings !== settingsRev || entry.repairEpoch !== repEpoch
      || (entry.revision !== state.revision && occEpoch - entry.built >= HUSK_CRASH_GAP)
    if (needsRebuild && allowRebuild) {
      const built = buildCrashField(state, crashSettings().halfRes)
      let texture: GPUTexture | null = null
      let view: GPUTextureView | null = null
      let dims: readonly [number, number, number] | null = null
      let texel = 1
      let cpu: CrashGridShown | null = null
      if (built) {
        dims = [built.dims[0], built.dims[1], built.dims[2]]
        const canReuse = entry?.texture && entry.dims
          && entry.dims[0] === dims[0] && entry.dims[1] === dims[1] && entry.dims[2] === dims[2]
        if (canReuse) {
          texture = entry!.texture
          view = entry!.view
        } else {
          if (entry?.texture) {
            const oldTex = entry.texture
            void device.queue.onSubmittedWorkDone().then(() => oldTex.destroy(), () => oldTex.destroy())
          }
          texture = device.createTexture({
            label: `husk-crash-${m.name}`,
            size: built.dims,
            dimension: '3d',
            format: 'rgba16float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
          })
          view = texture.createView({ dimension: '3d' })
        }
        device.queue.writeTexture({ texture: texture! }, built.view, { bytesPerRow: built.dims[0] * 8, rowsPerImage: built.dims[1] }, built.dims)
        texel = built.texel
        cpu = showCrashGrid(state, built)
      } else if (entry?.texture && entry.repairEpoch === repEpoch) {
        texture = entry.texture
        view = entry.view
        dims = entry.dims
        texel = entry.texel
        cpu = entry.cpu
      } else {
        if (entry?.texture) {
          const oldTex = entry.texture
          void device.queue.onSubmittedWorkDone().then(() => oldTex.destroy(), () => oldTex.destroy())
        }
        hideCrashGrid(state, entry?.cpu ?? null)
      }
      entry = { texture, view, dims, revision: state.revision, repairEpoch: repEpoch, settings: settingsRev, texel, seen: occEpoch, built: occEpoch, cpu }
      m.crash.set(state, entry)
    }
    if (!entry) return null
    entry.seen = occEpoch
    // A grid the core refused leaves the car in its rest pose (legacy 6-dent fallback retired in #1147).
    return entry.view ? entry : null
  }
  const carDeformOf = (car: HuskCarPose): DeformState | undefined => {
    for (let h = 0; h < car.hide.length; h++) {
      const d = car.hide[h].deform
      if (d && d.impactCount > 0) return d
    }
    return undefined
  }

  /** Uploads or reuses a per-car coarse 10 cm `r8uint` occupancy texture ONLY when non-planar carving is active (#1141). */
  const occEntryFor = (
    m: ModelSlot,
    carKey: number,
    live: HuskCarCoarseLive,
    planes?: readonly (readonly [number, number, number, number])[],
  ): OccEntry => {
    const [w, h, d] = live.size
    let entry = m.occ.get(carKey)
    const sameDims = entry && entry.size[0] === w && entry.size[1] === h && entry.size[2] === d
    if (!entry || !sameDims) {
      if (entry) {
        const oldTex = entry.texture
        void device.queue.onSubmittedWorkDone().then(() => oldTex.destroy(), () => oldTex.destroy())
      }
      // Store y-z-x voxel array as WebGPU 3D texture [w, d, h] (x, z, y) so rowsPerImage = d and height = h match exact byte layout.
      const texture = device.createTexture({
        label: `husk-occ-${m.name}-${carKey}`,
        size: [w, d, h],
        dimension: '3d',
        format: 'r8uint',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      entry = { texture, view: texture.createView({ dimension: '3d' }), size: [w, h, d], revision: -1, planesKey: '', seen: occEpoch }
      m.occ.set(carKey, entry)
    }
    entry.seen = occEpoch
    const planesKey = planes && planes.length ? planes.map((p) => `${p[0]},${p[1]},${p[2]},${p[3]}`).join(';') : ''
    if (entry.revision !== live.revision || entry.planesKey !== planesKey) {
      const bytes = new Uint8Array(w * h * d)
      const kinds = live.kinds
      for (let i = 0; i < bytes.length; i++) bytes[i] = kinds[i] !== 0 ? 1 : 0
      // Tag live boundary cells bordering a REMOVED non-glass pristine solid cell with rim flag + 6-face mask
      // (`2 | (faceMask << 2)`, or `3 | (diagMask << 2)` for diagonal-only 26-connected neighbors) for continuous
      // distance-driven torn-metal / charred rims (skipping planar Cleave cuts and ordinary outside/cabin air, #1141, #1146).
      const pristine = live.pristine
      const pSize = live.pristineSize
      if (pristine && pSize) {
        const [pw, ph, pd] = pSize
        const [ox, oy, oz] = live.origin
        const wh = w * d
        const isRemovedSolid = (lx: number, ly: number, lz: number): boolean => {
          const px = Math.floor(lx + ox + 0.5)
          const py = Math.floor(ly + oy + 0.5)
          const pz = Math.floor(lz + oz + 0.5)
          if (px < 0 || px >= pw || py < 0 || py >= ph || pz < 0 || pz >= pd) return false
          const pk = pristine[(py * pd + pz) * pw + px]
          if (!pk || (pk & 15) === 11) return false
          if (lx >= 0 && lx < w && ly >= 0 && ly < h && lz >= 0 && lz < d && bytes[ly * wh + lz * w + lx] !== 0) return false
          if (planes && planes.length) {
            const rx = (lx + ox + 0.5) * 4, ry = (ly + oy + 0.5) * 4, rz = (lz + oz + 0.5) * 4
            for (let k = 0; k < planes.length; k++) {
              const pl = planes[k]
              if (pl[0] * rx + pl[1] * ry + pl[2] * rz + pl[3] < 4) return false
            }
          }
          return true
        }
        // Record the bounding box of removed non-glass solid cells directly so sparse shells with only diagonal
        // surviving neighbors still receive diagonal rim tags (`3 | (diagMask << 2)`) even with zero face neighbors.
        let hasRemoved = false
        let minX = w, minY = h, minZ = d, maxX = -1, maxY = -1, maxZ = -1
        for (let py = 0; py < ph; py++) {
          const ly = py - oy
          if (ly < -1 || ly > h) continue
          for (let pz = 0; pz < pd; pz++) {
            const lz = pz - oz
            if (lz < -1 || lz > d) continue
            const pRow = (py * pd + pz) * pw
            for (let px = 0; px < pw; px++) {
              const lx = px - ox
              if (lx < -1 || lx > w) continue
              const pk = pristine[pRow + px]
              if (!pk || (pk & 15) === 11) continue
              if (lx >= 0 && lx < w && ly >= 0 && ly < h && lz >= 0 && lz < d && bytes[ly * wh + lz * w + lx] !== 0) continue
              if (!isRemovedSolid(lx, ly, lz)) continue
              hasRemoved = true
              if (lx < minX) minX = lx; if (lx > maxX) maxX = lx
              if (ly < minY) minY = ly; if (ly > maxY) maxY = ly
              if (lz < minZ) minZ = lz; if (lz > maxZ) maxZ = lz
            }
          }
        }
        if (hasRemoved) {
          const dx0 = Math.max(0, minX - 1), dx1 = Math.min(w - 1, maxX + 1)
          const dy0 = Math.max(0, minY - 1), dy1 = Math.min(h - 1, maxY + 1)
          const dz0 = Math.max(0, minZ - 1), dz1 = Math.min(d - 1, maxZ + 1)
          for (let y = dy0; y <= dy1; y++) {
            for (let z = dz0; z <= dz1; z++) {
              for (let x = dx0; x <= dx1; x++) {
                const idx = y * wh + z * w + x
                if (bytes[idx] !== 1) continue
                let faceMask = 0
                if (isRemovedSolid(x - 1, y, z)) faceMask |= 1
                if (isRemovedSolid(x + 1, y, z)) faceMask |= 2
                if (isRemovedSolid(x, y - 1, z)) faceMask |= 4
                if (isRemovedSolid(x, y + 1, z)) faceMask |= 8
                if (isRemovedSolid(x, y, z - 1)) faceMask |= 16
                if (isRemovedSolid(x, y, z + 1)) faceMask |= 32
                if (faceMask !== 0) {
                  bytes[idx] = 2 | (faceMask << 2)
                } else {
                  let diagMask = 0
                  for (let oy2 = -1; oy2 <= 1; oy2++) {
                    for (let oz2 = -1; oz2 <= 1; oz2++) {
                      for (let ox2 = -1; ox2 <= 1; ox2++) {
                        if ((ox2 === 0 ? 0 : 1) + (oy2 === 0 ? 0 : 1) + (oz2 === 0 ? 0 : 1) < 2) continue
                        if (isRemovedSolid(x + ox2, y + oy2, z + oz2)) {
                          if (ox2 < 0) diagMask |= 1; else if (ox2 > 0) diagMask |= 2
                          if (oy2 < 0) diagMask |= 4; else if (oy2 > 0) diagMask |= 8
                          if (oz2 < 0) diagMask |= 16; else if (oz2 > 0) diagMask |= 32
                        }
                      }
                    }
                  }
                  if (diagMask !== 0) {
                    // Clear ambiguous opposite-sign masks (e.g. opposite carved corners on a sparse shell) so the decoder
                    // never combines signs from distinct diagonal neighbors into an uncarved corner.
                    if ((diagMask & 3) === 3 || (diagMask & 12) === 12 || (diagMask & 48) === 48) diagMask = 0
                    bytes[idx] = 3 | (diagMask << 2)
                  }
                }
              }
            }
          }
        }
      }
      device.queue.writeTexture({ texture: entry.texture }, bytes, { bytesPerRow: w, rowsPerImage: d }, [w, d, h])
      entry.revision = live.revision
      entry.planesKey = planesKey
    }
    return entry
  }

  /** True when level `l` of `m` is uploaded and ready on GPU (either sliced HSK1 pack, sculpted VLOD1, or preloaded fleet LOD2/LOD3). */
  const isLevelReady = (m: ModelSlot, level: number): boolean => {
    if (m.slice) return m.slice.ready(level)
    if (sculpted?.handles(m.name)) {
      const ss = sculpted.streamStatsFor(m.name)
      if (ss?.vlodMode) {
        if (!m.loaded) return false
        return level === 0 ? ss.hiState === 'resident' : hasLevelNo(m.loaded.levels, level)
      }
    }
    return Boolean(m.loaded && hasLevelNo(m.loaded.levels, level))
  }
  /** The best level on the GPU at or below (coarser than) the one asked for; -1 while none is. */
  const readyFrom = (m: ModelSlot, level: number) => {
    for (let l = level; l < HUSK_LEVEL_COUNT; l++) if (isLevelReady(m, l)) return l
    // Preloaded fleet LOD2/LOD3 slots carry [2, 3] synchronously; when distant planning asks for L4, keep L3 instead of vanishing.
    if (!m.slice && m.loaded) {
      for (let l = level - 1; l >= 0; l--) if (hasLevelNo(m.loaded.levels, l)) return l
    }
    return -1
  }
  /** Shadow LOD picker: prefers LOD2 (Cascade 0) or LOD3 (Cascade 1), falling back coarser then finer if absent. */
  const shadowLevelFor = (m: ModelSlot, preferred: number) => {
    const coarse = readyFrom(m, preferred)
    if (coarse >= 0) return coarse
    for (let l = preferred - 1; l >= 0; l--) if (isLevelReady(m, l)) return l
    return -1
  }
  const shadowGroupFor = (m: ModelSlot, occView: GPUTextureView | null, crashView: GPUTextureView | null = null) => {
    if (!occView && !crashView) return (m.shadowSolidGroup ??= gpu.shadowModelGroup(m.shadowCars!, null, null))
    const ov = occView ?? gpu.dummyOccView
    const cv = crashView ?? gpu.dummyCrashView
    let byCrash = m.shadowSpecialGroups.get(ov)
    if (!byCrash) { byCrash = new WeakMap(); m.shadowSpecialGroups.set(ov, byCrash) }
    let g = byCrash.get(cv)
    if (!g) { g = gpu.shadowModelGroup(m.shadowCars!, occView, crashView); byCrash.set(cv, g) }
    return g
  }
  /** Packs a car's shadow record (`world`, `lamps.w` = hasOcc, `damage.w` = planeCount, `boxOffset`, `planes`, `occOrigin`, `crashInfo`). */
  const writeShadowRec = (
    recs: Float32Array,
    slotIdx: number,
    car: HuskCarPose,
    hasOcc: boolean,
    crashEntry: HuskCrashEntry | null,
    doors = 0,
    hinges?: HuskLoaded['header']['doors'],
  ) => {
    const o = slotIdx * CAR_REC_WORDS
    huskModelMatrix(world, car, shadowAnchor)
    recs.set(world, o)
    recs[o + 32] = 0; recs[o + 33] = 0; recs[o + 34] = 0; recs[o + 35] = hasOcc ? 1 : 0
    const deform = carDeformOf(car)
    const planes = car.planes
    const planeCount = planes ? Math.min(4, planes.length) : 0
    const planeStart = planes ? planes.length - planeCount : 0
    recs[o + CAR_REC_DAMAGE_OFFSET] = 0
    recs[o + CAR_REC_DAMAGE_OFFSET + 1] = 0
    recs[o + CAR_REC_DAMAGE_OFFSET + 2] = 0
    recs[o + CAR_REC_DAMAGE_OFFSET + 3] = planeCount
    recs[o + CAR_REC_BOX_OFFSET] = car.size[0] * 2
    recs[o + CAR_REC_BOX_OFFSET + 1] = 0
    recs[o + CAR_REC_BOX_OFFSET + 2] = car.size[2] * 2
    recs[o + CAR_REC_BOX_OFFSET + 3] = deform && deform.front >= 2 ? 1 : 0
    for (let k = 0; k < 4; k++) {
      const po = o + CAR_REC_PLANES_OFFSET + k * 4
      if (planes && k < planeCount) {
        const pl = planes[planeStart + k]
        const len = Math.hypot(pl[0], pl[1], pl[2]) || 1
        recs[po] = pl[0] / len; recs[po + 1] = pl[1] / len; recs[po + 2] = pl[2] / len; recs[po + 3] = pl[3] / len
      } else {
        recs[po] = 0; recs[po + 1] = 0; recs[po + 2] = 0; recs[po + 3] = 0
      }
    }
    const occOrigin = car.coarseLive?.origin
    recs[o + CAR_REC_OCC_OFFSET] = occOrigin ? occOrigin[0] : 0
    recs[o + CAR_REC_OCC_OFFSET + 1] = occOrigin ? occOrigin[1] : 0
    recs[o + CAR_REC_OCC_OFFSET + 2] = occOrigin ? occOrigin[2] : 0
    recs[o + CAR_REC_OCC_OFFSET + 3] = 0.25
    recs[o + CAR_REC_CRASH_OFFSET] = crashEntry?.texel ?? 1
    recs[o + CAR_REC_CRASH_OFFSET + 1] = crashEntry ? 1 : 0
    recs[o + CAR_REC_CRASH_OFFSET + 2] = Number(crashSettings().detail)
    recs[o + CAR_REC_CRASH_OFFSET + 3] = 0
    if (doors) writeHuskDoors(recs, slotIdx, doors, hinges!, car, 0, 0)
  }

  function castShadows(shadows: DynamicShadows): boolean {
    shadowCastersNow = 0
    shadowDrawsNow = 0
    shadowCascadeGroupsNow = null
    sculpted?.beginCastShadows()
    if (unloaded || !carsMeshed) return false
    const st = shadows.stats()
    const [sx, sy, sz] = st.sunDir
    const across = Math.hypot(sz, sx)
    const ux = across > 1e-4 ? sz / across : 1
    const uz = across > 1e-4 ? -sx / across : 0
    const vx = sy * uz, vy = sz * ux - sx * uz, vz = -sy * ux
    const o0 = st.snappedOrigins[0], o1 = st.snappedOrigins[1]
    const r0 = st.cascadeRadii[0], r1 = st.cascadeRadii[1], alone0 = st.cascade0Alone
    shadowAnchor[0] = Math.floor(o0[0] / 64) * 64
    shadowAnchor[1] = Math.floor(o0[1] / 64) * 64
    shadowAnchor[2] = Math.floor(o0[2] / 64) * 64

    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      const c0Plan = m.shadowCascades[0], c1Plan = m.shadowCascades[1]
      c0Plan.level = -1; c0Plan.batchFirst = 0; c0Plan.batchCount = 0; c0Plan.solidRanges.length = 0; c0Plan.carvedDraws.length = 0
      c1Plan.level = -1; c1Plan.batchFirst = 0; c1Plan.batchCount = 0; c1Plan.solidRanges.length = 0; c1Plan.carvedDraws.length = 0
      if (!m.loaded || !m.carsMeshed) continue
      const lvl0 = shadowLevelFor(m, 2)
      const lvl1 = shadowLevelFor(m, 3)
      if (lvl0 < 0 && lvl1 < 0) continue
      c0Plan.level = lvl0
      c1Plan.level = lvl1

      const c0Batch: HuskCarPose[] = []
      const c1Batch: HuskCarPose[] = []
      const specials: { car: HuskCarPose; mask: number; carved: boolean; crashEntry: HuskCrashEntry | null; doors: number }[] = []
      let extraDoorSlots = 0
      for (let i = 0; i < m.planned.length; i++) {
        const car = m.planned[i].car
        const [qx, qy, qz, qw] = car.rot
        const lx = car.size[0] * 0.5 - car.off[0], ly = car.size[1] * 0.5 - car.off[1], lz = car.size[2] * 0.5 - car.off[2]
        const cx = car.pos[0] + (1 - 2 * (qy * qy + qz * qz)) * lx + 2 * (qx * qy - qz * qw) * ly + 2 * (qx * qz + qy * qw) * lz
        const cy = car.pos[1] + 2 * (qx * qy + qz * qw) * lx + (1 - 2 * (qx * qx + qz * qz)) * ly + 2 * (qy * qz - qx * qw) * lz
        const cz = car.pos[2] + 2 * (qx * qz - qy * qw) * lx + 2 * (qy * qz + qx * qw) * ly + (1 - 2 * (qx * qx + qy * qy)) * lz
        const rad = Math.hypot(car.size[0], car.size[1], car.size[2]) * 0.5
        const d0x = cx - o0[0], d0y = cy - o0[1], d0z = cz - o0[2]
        const span0 = Math.max(Math.abs(d0x * ux + d0z * uz), Math.abs(d0x * vx + d0y * vy + d0z * vz))
        const d1x = cx - o1[0], d1y = cy - o1[1], d1z = cz - o1[2]
        const span1 = Math.max(Math.abs(d1x * ux + d1z * uz), Math.abs(d1x * vx + d1y * vy + d1z * vz))
        let mask = 0
        if (lvl0 >= 0 && span0 - rad <= r0) mask |= 1
        if (lvl1 >= 0 && span1 - rad <= r1 && !((mask & 1) && span0 + rad <= alone0)) mask |= 2
        if (!mask) continue
        shadowCastersNow++
        if (sculpted?.handles(m.name)) {
          sculpted.castShadow(m.name, m.planned[i], mask, shadowAnchor, extractCarDeformState(car))
          continue
        }
        const needsCarved = huskCarNeedsCarved(car)
        const hasHidden = huskCarHasHiddenRanges(car)
        const crashEntry = crashEntryFor(m, carDeformOf(car), true)
        const doors = ((mask & 1) ? movingHuskDoors(m.loaded, lvl0, car) : 0) | ((mask & 2) ? movingHuskDoors(m.loaded, lvl1, car) : 0)
        if (!needsCarved && !hasHidden && !crashEntry && !doors) {
          if (mask & 1) c0Batch.push(car)
          if (mask & 2) c1Batch.push(car)
        } else {
          extraDoorSlots += huskDoorCount(doors)
          specials.push({ car, mask, carved: needsCarved, crashEntry, doors })
        }
      }
      const totalSlots = c0Batch.length + c1Batch.length + specials.length + extraDoorSlots
      if (!totalSlots) continue
      if (totalSlots > m.shadowCarCap || !m.shadowCars) {
        m.shadowCars?.destroy()
        m.shadowCarCap = Math.max(64, 1 << Math.ceil(Math.log2(totalSlots)))
        m.shadowCars = device.createBuffer({
          label: `husk-shadow-cars-${m.name}`,
          size: m.shadowCarCap * CAR_REC_WORDS * 4,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        })
        m.shadowRecs = new Float32Array(m.shadowCarCap * CAR_REC_WORDS)
        m.shadowSolidGroup = null
        m.shadowSpecialGroups = new WeakMap()
      }
      let cursor = 0
      c0Plan.batchFirst = cursor
      c0Plan.batchCount = c0Batch.length
      for (let i = 0; i < c0Batch.length; i++) writeShadowRec(m.shadowRecs, cursor++, c0Batch[i], false, null)
      c1Plan.batchFirst = cursor
      c1Plan.batchCount = c1Batch.length
      for (let i = 0; i < c1Batch.length; i++) writeShadowRec(m.shadowRecs, cursor++, c1Batch[i], false, null)
      for (let i = 0; i < specials.length; i++) {
        const s = specials[i]
        const slotIdx = cursor++
        cursor += huskDoorCount(s.doors)
        const occEntry = s.carved && s.car.coarseLive ? occEntryFor(m, s.car.key, s.car.coarseLive, s.car.planes) : null
        const crashEntry = s.crashEntry
        writeShadowRec(m.shadowRecs, slotIdx, s.car, occEntry !== null, crashEntry, s.doors, m.loaded.header.doors)
        const partMask = (s.car.partMask ?? 0xffffffff) >>> 0
        const shatteredGlass = (s.car.shatteredGlass ?? 0) >>> 0
        if (s.mask & 1) {
          const item: SpecialDraw = { level: lvl0, instance: slotIdx, doors: s.doors, partMask, shatteredGlass, occEntry, crashEntry }
          if (s.carved) c0Plan.carvedDraws.push(item); else c0Plan.solidRanges.push(item)
        }
        if (s.mask & 2) {
          const item: SpecialDraw = { level: lvl1, instance: slotIdx, doors: s.doors, partMask, shatteredGlass, occEntry, crashEntry }
          if (s.carved) c1Plan.carvedDraws.push(item); else c1Plan.solidRanges.push(item)
        }
      }
      device.queue.writeBuffer(m.shadowCars, 0, m.shadowRecs.buffer, 0, totalSlots * CAR_REC_WORDS * 4)
    }

    shadowCastersNow += sculpted?.detachedWheelTracker.count ?? 0
    if (!shadowCastersNow) return false
    sculpted?.finishCast(shadowAnchor)
    gpu.writeShadowCascadeSel(0, shadowAnchor[0] - o0[0], shadowAnchor[1] - o0[1], shadowAnchor[2] - o0[2])
    gpu.writeShadowCascadeSel(1, shadowAnchor[0] - o1[0], shadowAnchor[1] - o1[1], shadowAnchor[2] - o1[2])
    shadowCascadeGroupsNow = gpu.shadowCascadeGroups(shadows.uniformBuffer)
    return true
  }

  function recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1) {
    if (unloaded || !shadowCastersNow || !shadowCascadeGroupsNow) return
    let boundPipe: GPURenderPipeline | null = null
    if (sculpted) shadowDrawsNow += sculpted.recordShadow(pass, cascade, shadowCascadeGroupsNow[cascade])
    let cascadeBound = false
    const usePipe = (p: GPURenderPipeline) => {
      if (boundPipe !== p) {
        pass.setPipeline(p)
        boundPipe = p
        if (!cascadeBound) { pass.setBindGroup(0, shadowCascadeGroupsNow![cascade]); cascadeBound = true }
      }
    }
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      if (sculpted?.handles(m.name)) continue
      const plan = m.shadowCascades[cascade]
      if (!m.loaded || !m.shadowCars || plan.level < 0) continue
      if (!plan.batchCount && !plan.solidRanges.length && !plan.carvedDraws.length) continue
      const L = m.loaded.levels.find((x) => x.level === plan.level)
      if (!L) continue
      pass.setVertexBuffer(0, m.loaded.vertex)
      pass.setIndexBuffer(m.loaded.index, 'uint32')

      if (plan.batchCount > 0) {
        const solidPipe = gpu.shadowPipelineIfReady('solid')
        if (solidPipe) {
          usePipe(solidPipe)
          pass.setBindGroup(1, shadowGroupFor(m, null))
          for (let di = 0; di < L.draws.length; di++) {
            const d = L.draws[di]
            pass.drawIndexed(d.indexCount, plan.batchCount, d.firstIndex, 0, plan.batchFirst)
            shadowDrawsNow++
          }
        }
      }
      const drawShadowItem = (item: SpecialDraw, d: HuskDraw) => {
        shadowDrawsNow += drawHuskRanges(pass, d, item.instance, item.doors, item.partMask, item.shatteredGlass, rangeScratch)
      }
      if (plan.solidRanges.length > 0) {
        const solidPipe = gpu.shadowPipelineIfReady('solid')
        if (solidPipe) {
          usePipe(solidPipe)
          for (let si = 0; si < plan.solidRanges.length; si++) {
            const item = plan.solidRanges[si]
            pass.setBindGroup(1, shadowGroupFor(m, null, item.crashEntry?.view ?? null))
            for (let di = 0; di < L.draws.length; di++) drawShadowItem(item, L.draws[di])
          }
        }
      }
      if (plan.carvedDraws.length > 0) {
        const carvedPipe = gpu.shadowPipelineIfReady('carved')
        if (carvedPipe) {
          usePipe(carvedPipe)
          for (let ci = 0; ci < plan.carvedDraws.length; ci++) {
            const item = plan.carvedDraws[ci]
            pass.setBindGroup(1, shadowGroupFor(m, item.occEntry?.view ?? null, item.crashEntry?.view ?? null))
            for (let di = 0; di < L.draws.length; di++) drawShadowItem(item, L.draws[di])
          }
        }
      }
    }
  }

  function refreshQueueBytes() {
    let totalQueue = 0
    for (let i = 0; i < models.length; i++) {
      const m = models[i]
      if (m.slice) m.queueBytes = m.slice.queueBytes()
      totalQueue += m.queueBytes
    }
    queueBytes = totalQueue
  }

  /** Steps strictly at most ONE model's upload slice (priority models first, then coarsest unready level round-robin). */
  function stepOneUpload(skip?: ReadonlySet<string>): ModelSlot | null {
    let stepped = false
    let steppedModel: ModelSlot | null = null
    // Finish priority models (player's car, opening/summoned car) across all levels ahead of ambient traffic (#1645).
    if (priorityModels.size > 0) {
      for (let targetLevel = HUSK_LEVEL_COUNT - 1; targetLevel >= 0 && !stepped; targetLevel--) {
        for (let i = 0; i < models.length; i++) {
          const m = models[i]
          if (!priorityModels.has(m.name) || skip?.has(m.name) || !m.slice || !m.loaded) continue
          if (!hasLevelNo(m.loaded.levels, targetLevel) || m.slice.ready(targetLevel) || m.slice.failed()) continue
          steppedModel = m
          m.slice.step()
          stepped = true
          break
        }
      }
    }
    // Prioritise coarsest unready levels across all models so every model switches to a mesh within a few frames.
    // Always break after stepping one model so multi-model loads never execute >1 GPU upload slice in a single frame.
    for (let targetLevel = HUSK_LEVEL_COUNT - 1; targetLevel >= 0 && !stepped; targetLevel--) {
      for (let i = 0; i < models.length; i++) {
        const idx = (uploadCursor + i) % models.length
        const m = models[idx]
        if (skip?.has(m.name) || !m.slice || !m.loaded) continue
        if (!hasLevelNo(m.loaded.levels, targetLevel) || m.slice.ready(targetLevel) || m.slice.failed()) continue
        steppedModel = m
        m.slice.step()
        uploadCursor = (idx + 1) % models.length
        stepped = true
        break
      }
    }
    refreshQueueBytes()
    return steppedModel
  }

  /** Advances strictly at most ONE model's upload slice per frame (coarsest unready level first, round-robin; zero allocations). */
  function stepUploads() {
    stepOneUpload()
  }

  /** Drains up to `maxSteps` upload slices while covered or in overhead map view (skipping models awaiting async decode, #1645). */
  function tickUploads(maxSteps = 8): boolean {
    if (unloaded || maxSteps <= 0) return false
    tickSkipScratch.clear()
    tickStallScratch.clear()
    let any = false
    for (let s = 0; s < maxSteps; s++) {
      const prevQueue = queueBytes
      const m = stepOneUpload(tickSkipScratch)
      if (!m) break
      any = true
      if (queueBytes < prevQueue) {
        tickStallScratch.set(m.name, 0)
      } else {
        // Allow up to 2 unchanged steps per model per tick so up to 2 concurrent texture decodes can start before yielding.
        const stalls = (tickStallScratch.get(m.name) ?? 0) + 1
        tickStallScratch.set(m.name, stalls)
        if (stalls >= 2) tickSkipScratch.add(m.name)
      }
    }
    tickSkipScratch.clear()
    tickStallScratch.clear()
    return any
  }

  function setPriorityModels(names: readonly string[]) {
    priorityModels.clear()
    for (let i = 0; i < names.length; i++) {
      const n = names[i]
      if (n && !isFleetLod2SlotName(n)) priorityModels.add(n)
    }
  }

  function knowsModel(modelName: string): boolean {
    return !isFleetLod2SlotName(modelName) && byName.has(modelName)
  }

  function sweepExpiredOcc() {
    sculpted?.sweepDamage()
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      for (const [k, e] of m.occ) {
        if (e.seen < occEpoch - 2) {
          e.texture.destroy()
          m.occ.delete(k)
        }
      }
      for (const [st, e] of m.crash) {
        if (e.seen < occEpoch - 600) {
          if (e.texture) {
            const oldTex = e.texture
            void device.queue.onSubmittedWorkDone().then(() => oldTex.destroy(), () => oldTex.destroy())
          }
          hideCrashGrid(st, e.cpu)
          m.crash.delete(st)
        }
      }
    }
  }

  function collectAll(carsOf: (id: string, out: HuskCarPose[]) => readonly HuskCarPose[], cam: HuskCamera, width: number, height: number) {
    for (const p of hidden) p.meshDrawn = false
    hidden.clear()
    occEpoch++
    carsSeen = 0; carsMeshed = 0; carsDamaged = 0; totalVisible = 0
    shadowCastersNow = 0; shadowDrawsNow = 0
    byLevel.fill(0)
    activePlanGroups.length = 0
    sculpted?.resetFrame()

    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      m.shown.length = 0
      m.activeCars.length = 0
      m.byLevel.fill(0)
      m.batchedByLevel.fill(0)
      m.solidRangeDraws.length = 0
      m.carvedDrawsList.length = 0
      m.carsSeen = 0; m.carsMeshed = 0; m.carsDamaged = 0
      if (!m.loaded) continue
      poseScratch.length = 0
      const list = carsOf(m.name, poseScratch)
      m.carsSeen = list.length
      carsSeen += list.length
      // Unified mesh damage (#1141): damaged cars NEVER pop back to voxel `pieces.ts` — all cars stay on their HSK1 mesh across all LODs.
      for (let i = 0; i < list.length; i++) {
        const car = list[i]
        if (huskCarHasDamage(car)) { m.carsDamaged++; carsDamaged++ }
        m.activeCars.push(car)
      }
      if (!m.activeCars.length) continue
      ;(m.planGroup as { lengthCells: number }).lengthCells = m.loaded.header.lengthMm / 100
      activePlanGroups.push(m.planGroup)
    }

    if (!activePlanGroups.length) {
      if (sculpted && sculpted.detachedWheelTracker.count > 0) totalVisible += sculpted.detachedWheelTracker.count
      return
    }
    planHuskLevelsMulti(activePlanGroups, cam, width, height, maxL0)

    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      if (!m.loaded || !m.activeCars.length) continue
      // Every car of the model (intact or damaged) draws as its mesh (`Piece.meshDrawn = true`) as soon as any level is
      // on the GPU, at the best ready level, so none ever pops back to voxels (#1141).
      for (let i = 0; i < m.planned.length; i++) {
        const p = m.planned[i]
        if (sculpted?.handles(m.name)) {
          sculpted.planCar(m.name, p)
          m.carsMeshed++
          carsMeshed++
          for (let h = 0; h < p.car.hide.length; h++) { const piece = p.car.hide[h]; piece.meshDrawn = true; hidden.add(piece) }
          if (!p.visible) continue
          m.shown.push(p)
          m.byLevel[p.level]++
          byLevel[p.level]++
          totalVisible++
          continue
        }
        const level = readyFrom(m, p.level)
        if (level < 0) continue
        p.level = level
        m.carsMeshed++
        carsMeshed++
        for (let h = 0; h < p.car.hide.length; h++) { const piece = p.car.hide[h]; piece.meshDrawn = true; hidden.add(piece) }
        if (!p.visible) continue
        m.shown.push(p)
        m.byLevel[level]++
        byLevel[level]++
        totalVisible++
      }
    }
    if (sculpted && sculpted.detachedWheelTracker.count > 0) totalVisible += sculpted.detachedWheelTracker.count
  }

  let singleCarsRef: readonly HuskCarPose[] = []
  const singleCarsLookup = (id: string, out: HuskCarPose[]) => {
    if (models.length && id === models[0].name) return singleCarsRef
    out.length = 0
    return out
  }
  function collect(carList: readonly HuskCarPose[], cam: HuskCamera, width: number, height: number) {
    singleCarsRef = carList
    collectAll(singleCarsLookup, cam, width, height)
  }

  function prepare(input: HuskStreetInput): boolean {
    active = null
    hasGlassNow = false
    indirectDispatched = false
    indirectDrawsNow = 0
    directDrawsNow = 0
    hizActiveNow = false
    // Upload at most one slice per frame across all models (before early return so loads with no cars in view finish).
    sweepExpiredOcc()
    const nowMs = typeof performance !== 'undefined' ? performance.now() : (frameNo + 1) * (1000 / 60)
    const frameDtSec =
      typeof input.frameDtSec === 'number' && Number.isFinite(input.frameDtSec) && input.frameDtSec >= 0
        ? Math.min(0.1, input.frameDtSec)
        : (lastLampMs > 0 ? Math.max(1 / 240, Math.min(0.1, (nowMs - lastLampMs) / 1000)) : 1 / 60)
    lastLampMs = nowMs
    // Still advance two-file VLOD1 far-hold eviction timers when zero sculpted cars are visible.
    if (!totalVisible) sculpted?.tickStreams(frameDtSec, priorityModels)
    stepUploads()
    if (!totalVisible) return false
    frameNo++
    lampClockSec += frameDtSec
    const v = input.view
    // The march's anchor (march.ts): the world hooks (husk-view.ts) read `in.world` as the sun maps and lights do, from it.
    origin[0] = Math.floor(v.eye[0] / 64) * 64; origin[1] = Math.floor(v.eye[1] / 64) * 64; origin[2] = Math.floor(v.eye[2] / 64) * 64
    eye[0] = v.eye[0] - origin[0]; eye[1] = v.eye[1] - origin[1]; eye[2] = v.eye[2] - origin[2]
    const aspect = input.width / input.height
    writeLitViewProj(vp, eye, v, aspect, NEAR, FAR)
    const usePrev = !input.cameraCut && input.prevView !== undefined
    if (usePrev && input.prevView) {
      const pv = input.prevView
      // The previous view against this frame's origin, as the previous model matrix is: both absolute, one rebase.
      prevEye[0] = pv.eye[0] - origin[0]; prevEye[1] = pv.eye[1] - origin[1]; prevEye[2] = pv.eye[2] - origin[2]
      writeLitViewProj(prevVp, prevEye, pv, input.prevAspect ?? aspect, NEAR, FAR)
    } else prevVp.set(vp)

    const globalsChanged = tube !== input.tubeLights || knobs !== input.knobs
    if (globalsChanged) {
      tube = input.tubeLights; knobs = input.knobs
      megaOpaqueGroups.clear()
      megaGlassGroup = null
    }

    drawsNow = 0; solidDrawsNow = 0; carvedDrawsNow = 0; trianglesNow = 0
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      m.drawsNow = 0; m.solidDrawsNow = 0; m.carvedDrawsNow = 0; m.trianglesNow = 0
      m.solidRangeDraws.length = 0
      m.carvedDrawsList.length = 0
      m.batchedByLevel.fill(0)
      if (globalsChanged) {
        m.groups.clear()
        m.specialGroups = new WeakMap()
      }
      if (!m.loaded || !m.shown.length || sculpted?.handles(m.name)) {
        for (const [k, e] of m.occ) if (e.seen < occEpoch - 2) { e.texture.destroy(); m.occ.delete(k) }
        continue
      }
      // Build per-car crash grids and open-door hinge lookups first so crumpled, open-door, or camera-near cars route
      // to special/dithered draws while chase-cam & mid/far intact cars keep Early-Z GPU-indirect instanced batches (#1147, #1409, #1557).
      const nearFadeSq = VEHICLE_NEAR_FADE_START * VEHICLE_NEAR_FADE_START
      const carNearCam = (car: HuskCarPose): boolean => {
        // Exact distance from camera eye to the car's oriented bounding box (OBB) so chase-cam (~5 m) stays strictly batched.
        const [qx, qy, qz, qw] = car.rot
        const r00 = 1 - 2 * (qy * qy + qz * qz), r10 = 2 * (qx * qy + qz * qw), r20 = 2 * (qx * qz - qy * qw)
        const r01 = 2 * (qx * qy - qz * qw), r11 = 1 - 2 * (qx * qx + qz * qz), r21 = 2 * (qy * qz + qx * qw)
        const r02 = 2 * (qx * qz + qy * qw), r12 = 2 * (qy * qz - qx * qw), r22 = 1 - 2 * (qx * qx + qy * qy)
        const hx = car.size[0] * 0.5, hy = car.size[1] * 0.5, hz = car.size[2] * 0.5
        const lx = hx - car.off[0], ly = hy - car.off[1], lz = hz - car.off[2]
        const ex = v.eye[0] - (car.pos[0] + r00 * lx + r01 * ly + r02 * lz)
        const ey = v.eye[1] - (car.pos[1] + r10 * lx + r11 * ly + r12 * lz)
        const ez = v.eye[2] - (car.pos[2] + r20 * lx + r21 * ly + r22 * lz)
        const dx = Math.max(0, Math.abs(r00 * ex + r10 * ey + r20 * ez) - hx)
        const dy = Math.max(0, Math.abs(r01 * ex + r11 * ey + r21 * ez) - hy)
        const dz = Math.max(0, Math.abs(r02 * ex + r12 * ey + r22 * ez) - hz)
        return dx * dx + dy * dy + dz * dz < nearFadeSq
      }
      const crashByCar: (HuskCrashEntry | null)[] = new Array(m.shown.length)
      const doorsByCar = new Uint8Array(m.shown.length)
      const nearCamByCar: boolean[] = new Array(m.shown.length)
      let openDoorCount = 0
      for (let i = 0; i < m.shown.length; i++) {
        const p = m.shown[i]
        const ce = crashEntryFor(m, carDeformOf(p.car), true)
        const doors = movingHuskDoors(m.loaded, p.level, p.car)
        const nc = carNearCam(p.car)
        crashByCar[i] = ce
        doorsByCar[i] = doors
        nearCamByCar[i] = nc
        openDoorCount += huskDoorCount(doors)
        if (!nc) {
          if (!huskCarNeedsCarved(p.car) && !huskCarHasHiddenRanges(p.car) && !ce && !doors) m.batchedByLevel[p.level]++
        }
      }
      const totalSlots = m.shown.length + openDoorCount
      if (totalSlots > m.carCap || !m.cars) {
        m.cars?.destroy()
        m.carCap = Math.max(64, 1 << Math.ceil(Math.log2(totalSlots)))
        m.cars = device.createBuffer({ label: `husk-street-cars-${m.name}`, size: m.carCap * CAR_REC_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
        m.recs = new Float32Array(m.carCap * CAR_REC_WORDS)
        m.bounds = new Float32Array(m.carCap * 10)
        m.groups.clear()
        m.specialGroups = new WeakMap()
      }
      let at = 0
      for (let l = 0; l < HUSK_LEVEL_COUNT; l++) {
        m.firstOf[l] = at
        m.cursor[l] = at
        m.countOf[l] = m.batchedByLevel[l]
        at += m.batchedByLevel[l]
      }
      let specialCursor = at
      const writeRec = (
        slotIdx: number,
        car: HuskCarPose,
        hasOcc: boolean,
        crashEntry: HuskCrashEntry | null,
        doors = 0,
      ) => {
        const o = slotIdx * CAR_REC_WORDS
        huskModelMatrix(world, car, origin)
        const curDoorFL = car.doorFL ?? 0, curDoorFR = car.doorFR ?? 0
        const targetBrake = car.lamps ? Math.max(0, Math.min(1.5, car.lamps[0])) : 0
        // Last frame's pose, absolute, rebased on this frame's origin; a car first seen (or after a cut) has no motion.
        const was = m.last.get(car.key)
        const hasPrev = Boolean(was && usePrev && was.seen === frameNo - 1)
        const prevDoorFL = hasPrev ? was!.doorFL : curDoorFL, prevDoorFR = hasPrev ? was!.doorFR : curDoorFR
        const brakeRamp = was && was.seen === frameNo - 1 ? stepCarBrakeRamp(was.brakeRamp, targetBrake, frameDtSec) : targetBrake
        const ledPhase = (lampClockSec * 0.35 + (((car.key * 0.1618034) % 1) + 1) % 1) % 1
        if (hasPrev) huskModelMatrix(prevWorld, was!, origin)
        else prevWorld.set(world)
        if (was) {
          was.pos[0] = car.pos[0]; was.pos[1] = car.pos[1]; was.pos[2] = car.pos[2]
          was.rot[0] = car.rot[0]; was.rot[1] = car.rot[1]; was.rot[2] = car.rot[2]; was.rot[3] = car.rot[3]
          was.off[0] = car.off[0]; was.off[1] = car.off[1]; was.off[2] = car.off[2]; was.size = car.size; was.doorFL = curDoorFL; was.doorFR = curDoorFR; was.seen = frameNo; was.brakeRamp = brakeRamp
        } else m.last.set(car.key, { pos: [...car.pos], rot: [...car.rot], off: [...car.off], size: car.size, doorFL: curDoorFL, doorFR: curDoorFR, seen: frameNo, brakeRamp })
        const recs = m.recs, loaded = m.loaded!
        recs.set(world, o); recs.set(prevWorld, o + 16)
        // Its lamps as the street drives its voxel look's (#961, #2096): head, brake, reverse, strobes, and smooth LED phase.
        packCarLampChannels(recs, o, car.lamps, car.strobe, hasOcc, brakeRamp, ledPhase)
        writeCarPaintRec(recs, o, paintOverrides.get(car.key) ?? car.paint ?? null, loaded.paintRefLum)
        // Extract unified damage state (crash field, scuff, glass cracks, charring, planes, coarse occupancy origin) (#1141, #1147).
        let deform: DeformState | undefined
        let charred = 0, scuff = 0, glassCrack = 0
        for (let h = 0; h < car.hide.length; h++) {
          const piece = car.hide[h]
          if (!deform && piece.deform && piece.deform.impactCount > 0) deform = piece.deform
          if (piece.deform) {
            scuff = Math.max(scuff, piece.deform.scuff)
            const gc = piece.deform.glassCrack
            if (gc) for (let g = 0; g < gc.length; g++) if (gc[g] > glassCrack) glassCrack = gc[g]
          }
          if (piece.charred && piece.charred > charred) charred = piece.charred
        }
        const planes = car.planes
        const planeCount = planes ? Math.min(4, planes.length) : 0
        const planeStart = planes ? planes.length - planeCount : 0
        const wheelId = car.key < 0 ? STREET_WHEEL_ID - 1 - car.key : car.key
        writeVehicleSurface(recs, o + CAR_REC_SURFACE_OFFSET, input.wheels?.get(wheelId)?.surface, input.rain)
        recs[o + CAR_REC_DAMAGE_OFFSET] = surfaceUnit(charred)
        recs[o + CAR_REC_DAMAGE_OFFSET + 1] = surfaceUnit(scuff)
        recs[o + CAR_REC_DAMAGE_OFFSET + 2] = surfaceUnit(glassCrack)
        recs[o + CAR_REC_DAMAGE_OFFSET + 3] = planeCount
        recs[o + CAR_REC_BOX_OFFSET] = car.size[0] * 2
        recs[o + CAR_REC_BOX_OFFSET + 1] = 0
        recs[o + CAR_REC_BOX_OFFSET + 2] = car.size[2] * 2
        recs[o + CAR_REC_BOX_OFFSET + 3] = deform && deform.front >= 2 ? 1 : 0
        for (let k = 0; k < 4; k++) {
          const po = o + CAR_REC_PLANES_OFFSET + k * 4
          if (planes && k < planeCount) {
            const pl = planes[planeStart + k]
            const len = Math.hypot(pl[0], pl[1], pl[2]) || 1
            recs[po] = pl[0] / len; recs[po + 1] = pl[1] / len; recs[po + 2] = pl[2] / len; recs[po + 3] = pl[3] / len
          } else {
            recs[po] = 0; recs[po + 1] = 0; recs[po + 2] = 0; recs[po + 3] = 0
          }
        }
        const occOrigin = car.coarseLive?.origin
        recs[o + CAR_REC_OCC_OFFSET] = occOrigin ? occOrigin[0] : 0
        recs[o + CAR_REC_OCC_OFFSET + 1] = occOrigin ? occOrigin[1] : 0
        recs[o + CAR_REC_OCC_OFFSET + 2] = occOrigin ? occOrigin[2] : 0
        recs[o + CAR_REC_OCC_OFFSET + 3] = 0.25
        recs[o + CAR_REC_CRASH_OFFSET] = crashEntry?.texel ?? 1
        recs[o + CAR_REC_CRASH_OFFSET + 1] = crashEntry ? 1 : 0
        recs[o + CAR_REC_CRASH_OFFSET + 2] = Number(crashSettings().detail)
        recs[o + CAR_REC_CRASH_OFFSET + 3] = upholsteryFor(car)
        if (doors) writeHuskDoors(recs, slotIdx, doors, loaded.header.doors!, car, prevDoorFL, prevDoorFR)
      }
      for (let i = 0; i < m.shown.length; i++) {
        const p = m.shown[i], car = p.car
        const needsCarved = huskCarNeedsCarved(car)
        const nearCam = nearCamByCar[i]
        const hasHidden = huskCarHasHiddenRanges(car)
        const crashEntry = crashByCar[i]
        const doors = doorsByCar[i]
        if (!needsCarved && !nearCam && !hasHidden && !crashEntry && !doors) {
          const slotIdx = m.cursor[p.level]++
          writeRec(slotIdx, car, false, null)
          // Anchor-relative world AABB + bounding sphere for GPU frustum & Hi-Z occlusion culling (#1495).
          const [qx, qy, qz, qw] = car.rot
          const r00 = 1 - 2 * (qy * qy + qz * qz), r10 = 2 * (qx * qy + qz * qw), r20 = 2 * (qx * qz - qy * qw)
          const r01 = 2 * (qx * qy - qz * qw), r11 = 1 - 2 * (qx * qx + qz * qz), r21 = 2 * (qy * qz + qx * qw)
          const r02 = 2 * (qx * qz + qy * qw), r12 = 2 * (qy * qz - qx * qw), r22 = 1 - 2 * (qx * qx + qy * qy)
          const hx = car.size[0] * 0.5, hy = car.size[1] * 0.5, hz = car.size[2] * 0.5
          const lx = hx - car.off[0], ly = hy - car.off[1], lz = hz - car.off[2]
          const cx = car.pos[0] - origin[0] + r00 * lx + r01 * ly + r02 * lz
          const cy = car.pos[1] - origin[1] + r10 * lx + r11 * ly + r12 * lz
          const cz = car.pos[2] - origin[2] + r20 * lx + r21 * ly + r22 * lz
          const ex = Math.abs(r00) * hx + Math.abs(r01) * hy + Math.abs(r02) * hz + 0.5
          const ey = Math.abs(r10) * hx + Math.abs(r11) * hy + Math.abs(r12) * hz + 0.5
          const ez = Math.abs(r20) * hx + Math.abs(r21) * hy + Math.abs(r22) * hz + 0.5
          const bo = slotIdx * 10
          m.bounds[bo] = cx; m.bounds[bo + 1] = cy; m.bounds[bo + 2] = cz
          m.bounds[bo + 3] = Math.hypot(hx + 0.5, hy + 0.5, hz + 0.5)
          m.bounds[bo + 4] = cx - ex; m.bounds[bo + 5] = cy - ey; m.bounds[bo + 6] = cz - ez
          m.bounds[bo + 7] = cx + ex; m.bounds[bo + 8] = cy + ey; m.bounds[bo + 9] = cz + ez
        } else {
          const slotIdx = specialCursor++
          specialCursor += huskDoorCount(doors)
          const occEntry = needsCarved && car.coarseLive ? occEntryFor(m, car.key, car.coarseLive, car.planes) : null
          writeRec(slotIdx, car, occEntry !== null, crashEntry, doors)
          const item: SpecialDraw = {
            level: p.level,
            instance: slotIdx,
            doors,
            partMask: (car.partMask ?? 0xffffffff) >>> 0,
            shatteredGlass: (car.shatteredGlass ?? 0) >>> 0,
            occEntry,
            crashEntry,
          }
          if (needsCarved || nearCam) m.carvedDrawsList.push(item)
          else m.solidRangeDraws.push(item)
        }
      }
      device.queue.writeBuffer(m.cars, 0, m.recs.buffer, 0, totalSlots * CAR_REC_WORDS * 4)
      if (m.last.size > 2 * m.carsSeen + 8) for (const [k, l] of m.last) if (l.seen < frameNo - 2) m.last.delete(k)
      for (const [k, e] of m.occ) if (e.seen < occEpoch - 2) { e.texture.destroy(); m.occ.delete(k) }
      for (let li = 0; li < m.loaded.levels.length; li++) {
        const L = m.loaded.levels[li]
        const n = m.countOf[L.level]
        if (n) {
          m.drawsNow += L.draws.length
          m.solidDrawsNow += L.draws.length
          m.trianglesNow += L.triangles * n
          if (!hasGlassNow) {
            for (let di = 0; di < L.draws.length; di++) if (L.draws[di].glass) { hasGlassNow = true; break }
          }
        }
      }
      for (let si = 0; si < m.solidRangeDraws.length; si++) {
        const item = m.solidRangeDraws[si]
        const L = m.loaded.levels.find((x) => x.level === item.level)
        if (!L) continue
        const extra = item.doors ? L.draws.reduce((a, d) => a + huskDoorCount(item.doors & (d.doorMask ?? 0)), 0) : 0
        m.drawsNow += L.draws.length + extra
        m.solidDrawsNow += L.draws.length + extra
        m.trianglesNow += L.triangles
        if (!hasGlassNow) {
          for (let di = 0; di < L.draws.length; di++) if (L.draws[di].glass) { hasGlassNow = true; break }
        }
      }
      for (let ci = 0; ci < m.carvedDrawsList.length; ci++) {
        const item = m.carvedDrawsList[ci]
        const L = m.loaded.levels.find((x) => x.level === item.level)
        if (!L) continue
        const extra = item.doors ? L.draws.reduce((a, d) => a + huskDoorCount(item.doors & (d.doorMask ?? 0)), 0) : 0
        m.drawsNow += L.draws.length + extra
        m.carvedDrawsNow += L.draws.length + extra
        m.trianglesNow += L.triangles
        if (!hasGlassNow) {
          for (let di = 0; di < L.draws.length; di++) if (L.draws[di].glass) { hasGlassNow = true; break }
        }
      }
      drawsNow += m.drawsNow
      solidDrawsNow += m.solidDrawsNow
      carvedDrawsNow += m.carvedDrawsNow
      trianglesNow += m.trianglesNow
    }
    words.set(vp, 0); words.set(prevVp, 32)
    writeLitSampling(words, input)
    words[68] = eye[0]; words[69] = eye[1]; words[70] = eye[2]; words[71] = usePrev ? 1 : 0
    words.set(input.sun, 72); words.set(input.sunColour, 76); words.set(input.ambient, 80)
    words[84] = -1e9; words[85] = 0.35; words[86] = 1.0; words[87] = 0.04
    words[88] = 1; words[89] = 1
    device.queue.writeBuffer(uniform, 0, words)
    velocity = input.writeVelocity
    const worldIn = input.world
    let worldBound = worldIn
    if (
      (worldIn.sceneColorTex === undefined && input.sceneColorTex !== undefined)
      || (worldIn.sceneColorSampler === undefined && input.sceneColorSampler !== undefined)
      || (worldIn.sceneColorEnabled === undefined && input.sceneColorEnabled !== undefined)
      || (worldIn.sceneColorUvScale === undefined && input.sceneColorUvScale !== undefined)
      || (worldIn.sceneColorUvClamp === undefined && input.sceneColorUvClamp !== undefined)
    ) {
      resolvedWorldScratch.globals = worldIn.globals
      resolvedWorldScratch.sunMap = worldIn.sunMap
      resolvedWorldScratch.localLights = worldIn.localLights
      resolvedWorldScratch.envProbe = worldIn.envProbe
      resolvedWorldScratch.skySh = worldIn.skySh
      resolvedWorldScratch.sceneColorTex = worldIn.sceneColorTex ?? input.sceneColorTex ?? null
      resolvedWorldScratch.sceneColorSampler = worldIn.sceneColorSampler ?? input.sceneColorSampler ?? null
      resolvedWorldScratch.sceneColorEnabled = worldIn.sceneColorEnabled ?? input.sceneColorEnabled ?? false
      resolvedWorldScratch.sceneColorUvScale = worldIn.sceneColorUvScale ?? input.sceneColorUvScale ?? null
      resolvedWorldScratch.sceneColorUvClamp = worldIn.sceneColorUvClamp ?? input.sceneColorUvClamp ?? null
      worldBound = resolvedWorldScratch
    }
    active = {
      litSolid: gpu.pipelineFor('lit-solid', input.format, input.writeVelocity),
      litSolidIndirect: gpuIndirectEnabled ? gpu.pipelineFor('lit-solid', input.format, input.writeVelocity, false, true) : null,
      litCarved: gpu.pipelineFor('lit', input.format, input.writeVelocity),
      glassSolid: gpu.pipelineFor('glass-solid', input.format, input.writeVelocity),
      glassSolidIndirect: gpuIndirectEnabled ? gpu.pipelineFor('glass-solid', input.format, input.writeVelocity, false, true) : null,
      glassCarved: gpu.pipelineFor('glass', input.format, input.writeVelocity),
      world: gpu.worldGroup(worldBound),
    }
    if (sculpted) {
      sculpted.beginPrepare(input, active.world)
      const paintForSculpted = (car: HuskCarPose) => paintOverrides.get(car.key) ?? car.paint ?? null
      for (let mi = 0; mi < models.length; mi++) {
        const m = models[mi]
        if (!m.loaded || !sculpted.handles(m.name)) continue
        const st = sculpted.prepareModel(
          m.name,
          m.shown,
          input,
          origin,
          input.driver,
          undefined,
          extractCarDeformState,
          m.planned,
          paintForSculpted,
        )
        m.drawsNow = st.draws
        m.solidDrawsNow = st.solid
        m.trianglesNow = st.triangles
        drawsNow += st.draws
        solidDrawsNow += st.solid
        directDrawsNow += st.draws
        trianglesNow += st.triangles
        if (st.draws > st.solid) hasGlassNow = true
      }
      sculpted.tickStreams(frameDtSec, priorityModels)
    }
    drawInput = input
    return true
  }

  /**
   * Consolidates ready model geometry into `HuskMegaSlabs`, packs batched intact street cars into one
   * unified `megaCars` storage buffer + `huskMaterials` table, and dispatches GPU frustum + Reversed-Z
   * Hi-Z culling (`cs_cull_husk` -> `cs_finalize_husk_indirect`) before `record` / `recordGlass` (#1495).
   */
  function dispatchCull(encoder: GPUCommandEncoder, hiz: HiZSnapshot | null = null): boolean {
    indirectDispatched = false
    indirectDrawsNow = 0
    hizActiveNow = false
    if (unloaded || !active || !drawInput || !gpuIndirectEnabled || !active.litSolidIndirect || !active.glassSolidIndirect || !culler.ready) return false

    let totalBatchedCars = 0
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      if (!m.loaded || !m.shown.length || sculpted?.handles(m.name)) continue
      for (let l = 0; l < HUSK_LEVEL_COUNT; l++) totalBatchedCars += m.countOf[l]
    }
    if (totalBatchedCars <= 0) return false

    if (totalBatchedCars > megaCarLimit || !megaCars) {
      if (megaCars) {
        const old = megaCars
        void device.queue.onSubmittedWorkDone().then(() => old.destroy(), () => old.destroy())
      }
      let nextLimit = 64
      while (nextLimit < totalBatchedCars) nextLimit <<= 1
      megaCarLimit = nextLimit
      megaCars = device.createBuffer({
        label: 'husk-mega-cars',
        size: megaCarLimit * CAR_REC_WORDS * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      megaRecs = new Float32Array(megaCarLimit * CAR_REC_WORDS)
      megaCarsVersion++
    }
    if (cullInstF32.length < totalBatchedCars * HUSK_CULL_INST_WORDS) {
      cullInstF32 = new Float32Array(megaCarLimit * HUSK_CULL_INST_WORDS)
      cullInstU32 = new Uint32Array(cullInstF32.buffer)
    }

    // Material index 0: opaque textured draws (`useStorageTint = 0`).
    cullMatF32[0] = 0; cullMatF32[1] = 0; cullMatF32[2] = 0; cullMatF32[3] = 0
    cullMatF32[4] = 1; cullMatF32[5] = 1; cullMatF32[6] = 1; cullMatF32[7] = 0
    let matCount = 1
    const internGlassMat = (tint: readonly number[] | null | undefined): number => {
      const r = tint?.[0] ?? 0.02, g = tint?.[1] ?? 0.025, b = tint?.[2] ?? 0.03, a = tint?.[3] ?? 0.75
      for (let i = 1; i < matCount; i++) {
        const mo = i * HUSK_MAT_WORDS
        if (Math.abs(cullMatF32[mo] - r) < 1e-5 && Math.abs(cullMatF32[mo + 1] - g) < 1e-5 && Math.abs(cullMatF32[mo + 2] - b) < 1e-5 && Math.abs(cullMatF32[mo + 3] - a) < 1e-5) {
          return i
        }
      }
      const idx = matCount++
      if (idx * HUSK_MAT_WORDS >= cullMatF32.length) {
        const next = new Float32Array(cullMatF32.length * 2)
        next.set(cullMatF32)
        cullMatF32 = next
      }
      const mo = idx * HUSK_MAT_WORDS
      cullMatF32[mo] = r; cullMatF32[mo + 1] = g; cullMatF32[mo + 2] = b; cullMatF32[mo + 3] = a
      cullMatF32[mo + 4] = 1; cullMatF32[mo + 5] = 1; cullMatF32[mo + 6] = 1; cullMatF32[mo + 7] = 1
      return idx
    }

    let megaCarCursor = 0
    let instCursor = 0
    let batchCount = 0
    let drawCount = 0
    let visSlotCursor = 0
    let maxSliceSlots = visAlignSlots
    scheduledOpaqueCount = 0
    scheduledGlassCount = 0

    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      if (!m.loaded || !m.shown.length || sculpted?.handles(m.name)) continue
      let readyMask = 0
      for (let l = 0; l < HUSK_LEVEL_COUNT; l++) {
        if (isLevelReady(m, l)) readyMask |= 1 << l
      }
      const alloc = megaSlabs.syncModel(
        encoder,
        m.name,
        m.loaded.vertex,
        m.loaded.frame,
        m.loaded.index,
        m.loaded.levelRanges,
        readyMask,
      )
      if (!alloc) return false

      for (let li = 0; li < m.loaded.levels.length; li++) {
        const L = m.loaded.levels[li]
        const n = m.countOf[L.level]
        if (!n) continue
        const firstSrc = m.firstOf[L.level]
        const batchId = batchCount++
        if (batchCount * HUSK_BATCH_META_WORDS > cullBatchU32.length) {
          const next = new Uint32Array(cullBatchU32.length * 2)
          next.set(cullBatchU32)
          cullBatchU32 = next
        }
        const batchBase = visSlotCursor
        const batchStrideSlots = Math.ceil(n / visAlignSlots) * visAlignSlots
        if (batchStrideSlots > maxSliceSlots) maxSliceSlots = batchStrideSlots
        visSlotCursor += batchStrideSlots
        const bo = batchId * HUSK_BATCH_META_WORDS
        cullBatchU32[bo] = batchBase
        cullBatchU32[bo + 1] = n
        cullBatchU32[bo + 2] = 0
        cullBatchU32[bo + 3] = 0

        megaRecs.set(
          m.recs.subarray(firstSrc * CAR_REC_WORDS, (firstSrc + n) * CAR_REC_WORDS),
          megaCarCursor * CAR_REC_WORDS,
        )
        for (let k = 0; k < n; k++) {
          const srcSlot = firstSrc + k
          const sb = srcSlot * 10
          const io = (instCursor++) * HUSK_CULL_INST_WORDS
          cullInstF32[io] = m.bounds[sb]; cullInstF32[io + 1] = m.bounds[sb + 1]; cullInstF32[io + 2] = m.bounds[sb + 2]; cullInstF32[io + 3] = m.bounds[sb + 3]
          cullInstF32[io + 4] = m.bounds[sb + 4]; cullInstF32[io + 5] = m.bounds[sb + 5]; cullInstF32[io + 6] = m.bounds[sb + 6]; cullInstF32[io + 7] = 0
          cullInstF32[io + 8] = m.bounds[sb + 7]; cullInstF32[io + 9] = m.bounds[sb + 8]; cullInstF32[io + 10] = m.bounds[sb + 9]; cullInstF32[io + 11] = 0
          cullInstU32[io + 12] = (megaCarCursor + k) >>> 0
          cullInstU32[io + 13] = batchId >>> 0
          cullInstU32[io + 14] = 0
          cullInstU32[io + 15] = 0
        }
        megaCarCursor += n

        for (let di = 0; di < L.draws.length; di++) {
          const d = L.draws[di]
          const drawSlot = drawCount++
          if (drawCount * HUSK_DRAW_TEMPLATE_WORDS > cullTmplU32.length) {
            const next = new Uint32Array(cullTmplU32.length * 2)
            next.set(cullTmplU32)
            cullTmplU32 = next
            cullTmplI32 = new Int32Array(cullTmplU32.buffer)
          }
          let firstInstBase = batchBase
          let matIdx = 0
          if (d.glass) {
            matIdx = internGlassMat(d.tint)
            firstInstBase = visSlotCursor
            visSlotCursor += batchStrideSlots
            if (scheduledGlassCount >= scheduledGlassSlots.length) {
              const nextSlots = new Uint32Array(scheduledGlassSlots.length * 2)
              nextSlots.set(scheduledGlassSlots)
              scheduledGlassSlots = nextSlots
              const nextOffsets = new Uint32Array(scheduledGlassOffsets.length * 2)
              nextOffsets.set(scheduledGlassOffsets)
              scheduledGlassOffsets = nextOffsets
            }
            scheduledGlassSlots[scheduledGlassCount] = drawSlot
            scheduledGlassOffsets[scheduledGlassCount] = (firstInstBase * 8) >>> 0
            scheduledGlassCount++
          } else {
            const recIdx = scheduledOpaqueCount++
            const byteOff = (firstInstBase * 8) >>> 0
            if (recIdx < scheduledOpaqueDraws.length) {
              scheduledOpaqueDraws[recIdx].drawSlot = drawSlot
              scheduledOpaqueDraws[recIdx].visByteOffset = byteOff
              scheduledOpaqueDraws[recIdx].set = d.set
            } else {
              scheduledOpaqueDraws.push({ drawSlot, visByteOffset: byteOff, set: d.set })
            }
          }
          const to = drawSlot * HUSK_DRAW_TEMPLATE_WORDS
          cullTmplU32[to] = d.indexCount >>> 0
          cullTmplU32[to + 1] = (alloc.firstIndex + d.firstIndex) >>> 0
          cullTmplI32[to + 2] = alloc.baseVertex | 0
          cullTmplU32[to + 3] = batchId >>> 0
          cullTmplU32[to + 4] = firstInstBase >>> 0
          cullTmplU32[to + 5] = matIdx >>> 0
          cullTmplU32[to + 6] = 0
          cullTmplU32[to + 7] = 0
        }
      }
    }

    if (drawCount <= 0 || instCursor <= 0) return false
    device.queue.writeBuffer(megaCars, 0, megaRecs.buffer, 0, megaCarCursor * CAR_REC_WORDS * 4)
    extractHuskFrustumPlanes(frustumPlanes, vp)
    culler.upload(
      vp,
      frustumPlanes,
      cullInstF32,
      instCursor,
      cullBatchU32,
      batchCount,
      cullTmplU32,
      drawCount,
      visSlotCursor,
      maxSliceSlots,
      cullMatF32,
      matCount,
      hiz,
    )
    indirectDispatched = culler.dispatch(encoder, hiz)
    if (indirectDispatched) {
      indirectDrawsNow = drawCount
      hizActiveNow = Boolean(hiz)
    }
    return indirectDispatched
  }

  /** Draws one special (crumpled, range-skipped, open-door, or carved) car using v3 `(part, pane, anim?)` ranges. */
  function drawSpecial(pass: GPURenderPassEncoder, m: ModelSlot, item: SpecialDraw, d: HuskDraw) {
    pass.setBindGroup(0, groupFor(m, d.set, drawInput!, item.occEntry?.view ?? null, item.crashEntry?.view ?? null), zeroDynOffset)
    drawHuskRanges(pass, d, item.instance, item.doors, item.partMask, item.shatteredGlass, rangeScratch)
  }

  /** One drawIndexed per model, level, and texture set for Early-Z solid cars, plus separate carved/cleaved pass (#1141). */
  function draw(pass: GPURenderPassEncoder, glass: boolean, solidPipe: GPURenderPipeline, carvedPipe: GPURenderPipeline) {
    if (!active || !drawInput) return
    pass.setBindGroup(1, active.world)
    let bound: GPURenderPipeline | null = null
    const usePipe = (p: GPURenderPipeline) => { if (bound !== p) { pass.setPipeline(p); bound = p } }
    const useIndirect = indirectDispatched && megaSlabs.vertex !== null && megaSlabs.frame !== null && megaSlabs.index !== null && culler.indirectBuffer !== null
    if (useIndirect) {
      // GPU-driven mega-slab + drawIndexedIndirect path (#1495): ONE vertex/frame/index bind across all models & LODs.
      const indirectPipe = glass
        ? active.glassSolidIndirect!
        : (solidPipe === active.litSolid ? active.litSolidIndirect! : gpu.pipelineFor('aux', VIS_NORMAL_FORMAT, false, false, true))
      pass.setVertexBuffer(0, megaSlabs.vertex!)
      pass.setVertexBuffer(1, megaSlabs.frame!)
      pass.setIndexBuffer(megaSlabs.index!, 'uint32')
      if (glass) {
        if (scheduledGlassCount > 0) {
          usePipe(indirectPipe)
          const glassBg = megaGlassGroupFor(drawInput)
          for (let di = 0; di < scheduledGlassCount; di++) {
            dynOffsetScratch[0] = scheduledGlassOffsets[di]
            pass.setBindGroup(0, glassBg, dynOffsetScratch)
            pass.drawIndexedIndirect(culler.indirectBuffer!, scheduledGlassSlots[di] * 20)
          }
        }
      } else if (scheduledOpaqueCount > 0) {
        usePipe(indirectPipe)
        let lastSet: HuskTextureSet | null = null
        let lastOff = -1
        for (let di = 0; di < scheduledOpaqueCount; di++) {
          const item = scheduledOpaqueDraws[di]
          if (item.set !== lastSet || item.visByteOffset !== lastOff) {
            dynOffsetScratch[0] = item.visByteOffset
            pass.setBindGroup(0, megaOpaqueGroupFor(item.set, drawInput), dynOffsetScratch)
            lastSet = item.set
            lastOff = item.visByteOffset
          }
          pass.drawIndexedIndirect(culler.indirectBuffer!, item.drawSlot * 20)
        }
      }
      // Special per-car draws (detached breakaway panels, open doors, crumpled crash grids, cleaved/carved) only when present.
      for (let mi = 0; mi < models.length; mi++) {
        const m = models[mi]
        if (!m.loaded || (!m.solidRangeDraws.length && !m.carvedDrawsList.length)) continue
        pass.setVertexBuffer(0, m.loaded.vertex)
        pass.setVertexBuffer(1, m.loaded.frame)
        pass.setIndexBuffer(m.loaded.index, 'uint32')
        for (let si = 0; si < m.solidRangeDraws.length; si++) {
          const item = m.solidRangeDraws[si]
          const L = m.loaded.levels.find((x) => x.level === item.level)
          if (!L) continue
          usePipe(solidPipe)
          for (let di = 0; di < L.draws.length; di++) {
            const d = L.draws[di]
            if (d.glass !== glass) continue
            drawSpecial(pass, m, item, d)
            directDrawsNow++
          }
        }
        for (let ci = 0; ci < m.carvedDrawsList.length; ci++) {
          const item = m.carvedDrawsList[ci]
          const L = m.loaded.levels.find((x) => x.level === item.level)
          if (!L) continue
          usePipe(carvedPipe)
          for (let di = 0; di < L.draws.length; di++) {
            const d = L.draws[di]
            if (d.glass !== glass) continue
            drawSpecial(pass, m, item, d)
            directDrawsNow++
          }
        }
      }
      return
    }
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      if (!m.loaded || !m.shown.length || sculpted?.handles(m.name)) continue
      pass.setVertexBuffer(0, m.loaded.vertex)
      pass.setVertexBuffer(1, m.loaded.frame)
      pass.setIndexBuffer(m.loaded.index, 'uint32')
      // 1. Early-Z solid instanced batch (intact & crumpled cars with zero discard).
      for (let li = 0; li < m.loaded.levels.length; li++) {
        const L = m.loaded.levels[li]
        const n = m.countOf[L.level]
        if (!n) continue
        usePipe(solidPipe)
        for (let di = 0; di < L.draws.length; di++) {
          const d = L.draws[di]
          if (d.glass !== glass) continue
          pass.setBindGroup(0, groupFor(m, d.set, drawInput), zeroDynOffset)
          pass.drawIndexed(d.indexCount, n, d.firstIndex, 0, m.firstOf[L.level])
          directDrawsNow++
        }
      }
      // 2. Early-Z solid per-range draws (detached breakaway panels & shattered windows, still zero discard).
      for (let si = 0; si < m.solidRangeDraws.length; si++) {
        const item = m.solidRangeDraws[si]
        const L = m.loaded.levels.find((x) => x.level === item.level)
        if (!L) continue
        usePipe(solidPipe)
        for (let di = 0; di < L.draws.length; di++) {
          const d = L.draws[di]
          if (d.glass !== glass) continue
          drawSpecial(pass, m, item, d)
          directDrawsNow++
        }
      }
      // 3. Carved/cleaved draws (analytic Cleave planes + optional coarse 10 cm occupancy).
      for (let ci = 0; ci < m.carvedDrawsList.length; ci++) {
        const item = m.carvedDrawsList[ci]
        const L = m.loaded.levels.find((x) => x.level === item.level)
        if (!L) continue
        usePipe(carvedPipe)
        for (let di = 0; di < L.draws.length; di++) {
          const d = L.draws[di]
          if (d.glass !== glass) continue
          drawSpecial(pass, m, item, d)
          directDrawsNow++
        }
      }
    }
  }

  async function loadModel(modelName: string, urls: string | readonly string[]): Promise<HuskLoadResult> {
    const slot = byName.get(modelName) ?? makeSlot(modelName)
    slot.loadError = null
    if (sculpted?.handles(modelName)) {
      try {
        const asset = await sculpted.loadModel(modelName)
        if (unloaded) {
          const error = new Error(`sculpted car ${modelName} arrived after its street was unloaded`)
          error.name = 'AbortError'
          throw error
        }
        slot.slice = null
        slot.loaded = asset.loaded
        slot.lampAt = huskLampAt(asset.loaded.header.lamps)
        slot.url = asset.url
        slot.packVariant = 'desktop'
        slot.gpuBytes = asset.allTiers.reduce((sum, t) => sum + loadedGpuBytes(t), 0)
        slot.queueBytes = 0
        slot.shown.length = 0
        slot.activeCars.length = 0
        slot.planned.length = 0
        slot.solidRangeDraws.length = 0
        slot.carvedDrawsList.length = 0
        slot.levelOf.clear()
        slot.last.clear()
        rebuildCachedNames()
        const triangles = asset.loaded.levels[0]?.triangles ?? 0
        return {
          name: modelName,
          url: asset.url,
          variant: 'desktop',
          bytes: asset.bytes,
          gpuBytes: slot.gpuBytes,
          triangles,
          levelTriangles: asset.loaded.levels.map((l) => l.triangles),
          uploadMs: asset.uploadMs,
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err))
        if (!slot.loaded) slot.loadError = error.message
        throw error
      }
    }
    const candidates = typeof urls === 'string' ? [urls] : urls
    let next: HuskSlices | null = null
    let chosenUrl = ''
    let lastErr: unknown = null
    for (const url of candidates) {
      try { next = await gpu.loadSliced(url); chosenUrl = url; break } catch (e) { lastErr = e }
    }
    if (!next) {
      const error = lastErr instanceof Error ? lastErr : new Error(`husk pack load failed for ${modelName}`)
      if (!slot.loaded) slot.loadError = error.message
      throw error
    }
    // The pass was let go (a lost device) while the pack was on its way: nothing here would ever free it.
    if (unloaded) {
      gpu.destroy(next.loaded)
      const error = new Error(`husk pack ${modelName} arrived after its street was unloaded`)
      error.name = 'AbortError'
      throw error
    }
    const gpuBytes = loadedGpuBytes(next.loaded)
    // Defensive runtime safety net (packHusk enforces <= 30 MB at build time and huskPackUrls requests `.phone.bin`
    // only on phone; because `husk-view.ts` `loadSliced` allocates before returning, reject and immediately destroy
    // buffers/textures if an over-budget pack somehow arrives on phone).
    if (variant === 'phone' && gpuBytes > HUSK_PHONE_MAX_BYTES) {
      gpu.destroy(next.loaded)
      const error = new Error(`husk pack ${modelName} (${chosenUrl}) allocates ${(gpuBytes / 1e6).toFixed(2)} MB GPU, over ${(HUSK_PHONE_MAX_BYTES / 1e6).toFixed(0)} MB phone budget`)
      if (!slot.loaded) slot.loadError = error.message
      throw error
    }
    if (slot.loaded) {
      gpu.destroy(slot.loaded)
      megaOpaqueGroups.clear()
    }
    megaSlabs.releaseModel(modelName)
    slot.shown.length = 0
    slot.activeCars.length = 0
    slot.planned.length = 0
    slot.solidRangeDraws.length = 0
    slot.carvedDrawsList.length = 0
    slot.levelOf.clear()
    slot.last.clear()
    for (const e of slot.occ.values()) e.texture.destroy()
    slot.occ.clear()
    for (const [st, e] of slot.crash) { e.texture?.destroy(); hideCrashGrid(st, e.cpu) }
    slot.crash.clear()
    slot.specialGroups = new WeakMap()
    slot.shadowSpecialGroups = new WeakMap()
    slot.shadowSolidGroup = null
    slot.slice = next
    slot.loaded = next.loaded
    slot.lampAt = huskLampAt(next.loaded.header.lamps)
    slot.url = chosenUrl
    slot.packVariant = (next.loaded.header as { variant?: HuskVariant }).variant ?? (next.loaded.levels.some((l) => l.level === 0) ? 'desktop' : 'phone')
    slot.gpuBytes = gpuBytes
    slot.queueBytes = next.queueBytes()
    slot.groups.clear()
    rebuildCachedNames()
    queueBytes = models.reduce((a, m) => a + m.queueBytes, 0)
    const top = next.loaded.levels.find((l) => l.level === 0) ?? next.loaded.levels[0]
    return {
      name: modelName,
      url: chosenUrl,
      variant: slot.packVariant,
      bytes: next.bytes,
      gpuBytes: slot.gpuBytes,
      triangles: top.triangles,
      levelTriangles: next.loaded.levels.map((l) => l.triangles),
      uploadMs: 0,
    }
  }

  function preloadFleetLod2(archetypes: readonly FleetArchetypeId[] = FLEET_ARCHETYPES): FleetLod2ReadyInfo {
    if (fleetLod2InfoNow) return fleetLod2InfoNow
    const pack = uploadFleetLod2(device, gpu, archetypes)
    fleetLod2Pack = pack
    fleetSharedTextures = pack.sharedTextures
    for (const [arch, entry] of pack.slots) {
      const slotName = fleetLod2SlotName(arch)
      const slot = byName.get(slotName) ?? makeSlot(slotName)
      if (slot.loaded) gpu.destroy(slot.loaded)
      slot.slice = null
      slot.loaded = entry.loaded
      slot.lampAt = huskLampAt(entry.loaded.header.lamps)
      slot.url = `fleet-lod2://${arch}`
      slot.packVariant = variant
      slot.gpuBytes = entry.gpuBytes
      slot.queueBytes = 0
      slot.groups.clear()
    }
    const info: FleetLod2ReadyInfo = {
      archetypes: pack.slots.size,
      gpuBytes: pack.totalGpuBytes,
      triangles: pack.totalTriangles,
      uploadMs: pack.uploadMs,
    }
    fleetLod2InfoNow = info
    markFleetLod2Ready(info)
    return info
  }

  function hasFullPackReady(modelName: string, allLevels = false): boolean {
    if (isFleetLod2SlotName(modelName)) return false
    const m = byName.get(modelName)
    if (!m || !m.loaded) return false
    const levels = m.loaded.levels
    if (allLevels) {
      if (levels.length === 0) return false
      for (let i = 0; i < levels.length; i++) if (!isLevelReady(m, levels[i].level)) return false
      return true
    }
    // Wait for L3 or finer before handing off from preloaded `fleet:*` (L2/L3) to the full pack so street cars
    // never dip `3 -> 4 -> 3` for a frame while only L4 has uploaded (#1924). Keep an L4 fallback for synthetic packs
    // that carry no level <= 3 so callers never hang.
    let hasL3OrFiner = false
    for (let i = 0; i < levels.length; i++) {
      const l = levels[i].level
      if (l <= 3) {
        hasL3OrFiner = true
        if (isLevelReady(m, l)) return true
      }
    }
    if (hasL3OrFiner) return false
    for (let l = HUSK_LEVEL_COUNT - 1; l >= 0; l--) if (isLevelReady(m, l)) return true
    return false
  }

  function demoteToLod2(modelName: string): boolean {
    if (isFleetLod2SlotName(modelName) || sculpted?.handles(modelName)) return false
    const slot = byName.get(modelName)
    if (!slot || !slot.loaded) return false
    // Preserve any real upload failure before `gpu.destroy` cancels the slice so `packError()` never loses it (#1645).
    const uploadErr = slot.slice?.failed() ?? null
    if (uploadErr && !slot.loadError) slot.loadError = uploadErr
    gpu.destroy(slot.loaded)
    megaOpaqueGroups.clear()
    megaSlabs.releaseModel(modelName)
    slot.loaded = null
    slot.slice = null
    slot.lampAt = null
    slot.url = null
    slot.gpuBytes = 0
    slot.queueBytes = 0
    slot.shown.length = 0
    slot.activeCars.length = 0
    slot.planned.length = 0
    slot.solidRangeDraws.length = 0
    slot.carvedDrawsList.length = 0
    slot.levelOf.clear()
    slot.last.clear()
    for (const e of slot.occ.values()) e.texture.destroy()
    slot.occ.clear()
    for (const [st, e] of slot.crash) { e.texture?.destroy(); hideCrashGrid(st, e.cpu) }
    slot.crash.clear()
    slot.groups.clear()
    slot.specialGroups = new WeakMap()
    slot.shadowSpecialGroups = new WeakMap()
    slot.shadowSolidGroup = null
    rebuildCachedNames()
    queueBytes = models.reduce((a, m) => a + m.queueBytes, 0)
    return true
  }

  function unload() {
    unloaded = true
    if (sculpted) {
      for (const m of models) if (sculpted.handles(m.name)) m.loaded = null
      sculpted.unload()
    }
    for (const p of hidden) p.meshDrawn = false
    hidden.clear()
    active = null
    if (fleetLod2Pack) {
      for (const m of models) if (isFleetLod2SlotName(m.name)) m.loaded = null
      fleetLod2Pack.destroy()
      fleetLod2Pack = null
      fleetSharedTextures = []
    }
    for (const m of models) {
      m.shown.length = 0
      m.activeCars.length = 0
      m.planned.length = 0
      m.solidRangeDraws.length = 0
      m.carvedDrawsList.length = 0
      m.levelOf.clear()
      m.last.clear()
      for (const e of m.occ.values()) e.texture.destroy()
      m.occ.clear()
      if (m.loaded) gpu.destroy(m.loaded)
      m.loaded = null
      m.slice = null
      m.lampAt = null
      m.cars?.destroy(); m.cars = null; m.carCap = 0
      m.shadowCars?.destroy(); m.shadowCars = null; m.shadowCarCap = 0
      m.shadowSolidGroup = null
      m.shadowSpecialGroups = new WeakMap()
      m.shadowCascades[0].solidRanges.length = 0; m.shadowCascades[0].carvedDraws.length = 0
      m.shadowCascades[1].solidRanges.length = 0; m.shadowCascades[1].carvedDraws.length = 0
      m.groups.clear()
      m.specialGroups = new WeakMap()
      for (const [st, e] of m.crash) { e.texture?.destroy(); hideCrashGrid(st, e.cpu) }
      m.crash.clear()
      m.queueBytes = 0
      m.gpuBytes = 0
    }
    for (const t of fleetSharedTextures) t.destroy()
    fleetSharedTextures = []
    cachedNames = []
    if (fleetLod2InfoNow) {
      fleetLod2InfoNow = null
      resetFleetLod2Ready()
    }
    gpu.destroyShadow()
    megaSlabs.destroy()
    culler.destroy()
    megaCars?.destroy(); megaCars = null; megaCarLimit = 0
    megaOpaqueGroups.clear()
    megaGlassGroup = null
    shadowCascadeGroupsNow = null
    uniform.destroy()
    queueBytes = 0
    totalVisible = 0
    hasGlassNow = false
    paintOverrides.clear()
  }

  // The overlay aux pass also requires TSR (frame-overlays.ts).
  let deferredFormat: GPUTextureFormat | undefined
  let retryVelocityAt = 0
  let velocityWarm: Promise<void> | undefined
  const warmVelocity = async (format: GPUTextureFormat) => {
    const tasks = [
      gpu.warmPipelineFor('lit-solid', format, true),
      gpu.warmPipelineFor('aux', VIS_NORMAL_FORMAT, false),
      gpu.warmPipelineFor('glass-solid', format, true),
      gpu.warmPipelineFor('lit', format, true),
      gpu.warmPipelineFor('glass', format, true),
      gpu.warmPipelineFor('aux-carved', VIS_NORMAL_FORMAT, false),
    ]
    if (gpuIndirectEnabled) tasks.push(
      gpu.warmPipelineFor('lit-solid', format, true, false, true),
      gpu.warmPipelineFor('glass-solid', format, true, false, true),
      gpu.warmPipelineFor('aux', VIS_NORMAL_FORMAT, false, false, true),
    )
    await Promise.all(tasks)
  }

  return {
    get name() { return models.find((m) => m.loaded !== null && !isFleetLod2SlotName(m.name))?.name ?? '' },
    get names() { return cachedNames },
    get fleetLod2Ready() { return fleetLod2InfoNow !== null },
    get fleetLod2Bytes() { return fleetLod2InfoNow?.gpuBytes ?? 0 },
    preloadFleetLod2,
    hasFullPackReady,
    knowsModel,
    setPriorityModels,
    tickUploads,
    packError(name) {
      const slot = byName.get(name)
      return slot?.loadError ?? slot?.slice?.failed() ?? null
    },
    demoteToLod2,
    get hasVisible() { return totalVisible > 0 },
    get hasGlass() { return hasGlassNow },
    ownsPiece(piece) { return hidden.has(piece) },
    clear() {
      sculpted?.resetFrame()
      for (const p of hidden) p.meshDrawn = false
      hidden.clear()
      totalVisible = 0
      carsSeen = 0; carsMeshed = 0; carsDamaged = 0
      shadowCastersNow = 0; shadowDrawsNow = 0
      byLevel.fill(0)
      for (let mi = 0; mi < models.length; mi++) {
        const m = models[mi]
        m.shown.length = 0; m.activeCars.length = 0
        m.carsSeen = 0; m.carsMeshed = 0; m.carsDamaged = 0
        m.byLevel.fill(0)
      }
    },
    setCarPaint(key, paint) {
      if (paint) paintOverrides.set(key, paint)
      else paintOverrides.delete(key)
    },
    collectReflectionBodies(out, playerPos) {
      let poolIdx = 0
      const startLen = out.length
      for (let mi = 0; mi < models.length; mi++) {
        const m = models[mi]
        // Collect from `activeCars` (all nearby ready mesh poses, not just frustum-visible `shown`)
        // so cars just outside the camera frustum still cast reflections onto wet roads and glass.
        if (!m.loaded || !m.activeCars.length) continue
        const fallbackPaint = sculpted?.paintFallbackFor(m.name) ?? factoryPaintForModel(m.name)
        const cabinFrac = sculpted?.cabinFracFor(m.name) ?? cabinFracForModel(m.name)
        for (let ci = 0; ci < m.activeCars.length; ci++) {
          const car = m.activeCars[ci]
          const override = paintOverrides.get(car.key) ?? car.paint
          const paint = override && (override.weight ?? 1) > 0 ? override.color : fallbackPaint
          const lamps = car.lamps
          const strobe = car.strobe
          let isPlayer = false
          if (playerPos) {
            const dx = car.pos[0] - playerPos[0], dy = car.pos[1] - playerPos[1], dz = car.pos[2] - playerPos[2]
            if (dx * dx + dy * dy + dz * dz < 900) isPlayer = true
          }
          let rec = reflBodyPool[poolIdx]
          if (!rec) {
            rec = {
              pos: car.pos, rot: car.rot, off: car.off, size: car.size, paint, cabinFrac,
              headLamp: 0, brakeLamp: 0, revLamp: 0, strobeRed: 0, strobeBlue: 0, isPlayer: false,
            }
            reflBodyPool[poolIdx] = rec
          } else {
            rec.pos = car.pos
            rec.rot = car.rot
            rec.off = car.off
            rec.size = car.size
            rec.paint = paint
            rec.cabinFrac = cabinFrac
          }
          rec.headLamp = lamps ? Math.max(0, lamps[2]) : 0
          rec.brakeLamp = lamps ? Math.max(0, lamps[0]) : 0
          rec.revLamp = lamps ? lamps[1] : 0
          rec.strobeRed = strobe ? Math.max(0, strobe[0]) : 0
          rec.strobeBlue = strobe ? Math.max(0, strobe[1]) : 0
          rec.isPlayer = isPlayer
          out.push(rec)
          poolIdx++
        }
      }
      return out.length - startLen
    },
    load(url) {
      const target = models[0]?.name ?? ''
      if (!target) return Promise.reject(new Error('husk street has no model name'))
      return loadModel(target, url)
    },
    loadModel,
    whenReady: () => Promise.all(models.map((m) => m.slice?.whenReady() ?? Promise.resolve())).then(() => undefined),
    whenModelReady: (modelName) => byName.get(modelName)?.slice?.whenReady() ?? Promise.resolve(),
    ensureVelocity() {
      if (!deferredFormat) return true
      if (unloaded || velocityWarm || performance.now() < retryVelocityAt) return false
      velocityWarm = warmVelocity(deferredFormat).then(() => {
        deferredFormat = undefined
        velocityWarm = undefined
      }, (e) => {
        velocityWarm = undefined
        retryVelocityAt = performance.now() + 5000
        console.error('husk velocity pipeline failed, keeping colour', e)
      })
      return false
    },
    async warm(format) {
      const withVelocity = opts.warmVelocity !== false
      if (unloaded) return
      const tasks: Promise<unknown>[] = [
        gpu.warmPipelineFor('lit-solid', format, false),
        gpu.warmPipelineFor('glass-solid', format, false),
        gpu.warmPipelineFor('lit', format, false),
        gpu.warmPipelineFor('glass', format, false),
      ]
      if (sculpted) tasks.push(sculpted.warm(format, opts.warmShadows !== false))
      if (withVelocity) tasks.push(warmVelocity(format))
      // shadowPipelineIfReady starts an asynchronous warm if shadows are enabled later.
      if (opts.warmShadows !== false) tasks.push(gpu.warmShadowPipelineFor('solid'), gpu.warmShadowPipelineFor('carved'))
      if (gpuIndirectEnabled) tasks.push(
        culler.warm(),
        gpu.warmPipelineFor('lit-solid', format, false, false, true),
        gpu.warmPipelineFor('glass-solid', format, false, false, true),
      )
      await Promise.all(tasks)
      deferredFormat = withVelocity ? undefined : format
    },
    collect,
    collectAll,
    castShadows,
    recordShadow,
    prepare,
    dispatchCull,
    get gpuIndirectEnabled() { return gpuIndirectEnabled },
    set gpuIndirectEnabled(v: boolean) {
      if (gpuIndirectEnabled && !v) {
        megaSlabs.destroy()
        megaSlabs = createHuskMegaSlabs(device)
        indirectDispatched = false
      }
      gpuIndirectEnabled = Boolean(v)
      if (gpuIndirectEnabled) void culler.warm().catch(() => {})
    },
    record(pass) {
      if (!active) return
      draw(pass, false, active.litSolid, active.litCarved)
      sculpted?.draw(pass, 'solid')
    },
    recordGlass(pass) {
      if (!active) return
      sculpted?.draw(pass, 'glass')
      if (!models.some((m) => !sculpted?.handles(m.name) && m.shown.length > 0 && m.loaded?.levels.some((l) => l.draws.some((d) => d.glass)))) return
      draw(pass, true, active.glassSolid, active.glassCarved)
    },
    recordAux(pass) {
      if (!active) return
      auxFrames++
      sculpted?.draw(pass, 'aux')
      draw(pass, false, gpu.pipelineFor('aux', VIS_NORMAL_FORMAT, false), gpu.pipelineFor('aux-carved', VIS_NORMAL_FORMAT, false))
    },
    stats(): HuskStreetStats {
      const loadedModels = models.filter((m) => m.loaded !== null)
      const levels: number[][] = []
      const modelStats: Record<string, HuskModelStats> = {}
      let uploadError: string | null = null
      let totalGpuBytes = fleetSharedTextures.reduce((a, t) => a + t.width * t.height * 4, 0)
      for (const m of models) {
        const ss = sculpted?.handles(m.name) ? sculpted.streamStatsFor(m.name) : null
        const liveGpuBytes = ss?.vlodMode ? (ss.baseGpuBytes + ss.hiGpuBytes) : m.gpuBytes
        totalGpuBytes += liveGpuBytes
        const err = m.slice?.failed() ?? ss?.hiError ?? null
        if (err && !uploadError) uploadError = `${m.name}: ${err}`
        for (const p of m.shown) levels.push([p.car.key, p.level, Math.round(p.px), ...p.car.pos, ...p.car.rot])
        modelStats[m.name] = {
          cars: m.carsSeen,
          drawn: m.carsMeshed,
          damaged: m.carsDamaged,
          visible: m.shown.length,
          culled: m.carsMeshed - m.shown.length,
          byLevel: ss?.vlodMode ? ss.byTier.slice(0, HUSK_LEVEL_COUNT) : [...m.byLevel],
          draws: m.drawsNow,
          solidDraws: m.solidDrawsNow,
          carvedDraws: m.carvedDrawsNow,
          triangles: m.trianglesNow,
          uploadQueueBytes: m.queueBytes,
          levelsReady: Array.from({ length: HUSK_LEVEL_COUNT }, (_, l) => isLevelReady(m, l)),
          uploadError: err,
          gpuBytes: liveGpuBytes,
          variant: m.packVariant,
          url: m.url,
        }
      }
      const levelsReady = Array.from({ length: HUSK_LEVEL_COUNT }, (_, l) => {
        const withLevel = loadedModels.filter((m) => m.loaded!.levels.some((L) => L.level === l))
        return withLevel.length > 0 && withLevel.every((m) => isLevelReady(m, l))
      })
      const sculptedTotals = sculpted?.totalStats()
      return {
        cars: carsSeen,
        drawn: carsMeshed,
        damaged: carsDamaged,
        visible: totalVisible,
        culled: carsMeshed - totalVisible,
        byLevel: [...byLevel],
        levels,
        draws: drawsNow,
        solidDraws: solidDrawsNow,
        carvedDraws: carvedDrawsNow,
        indirectDraws: indirectDrawsNow,
        directDraws: directDrawsNow,
        megaSlabBytes: megaSlabs.bytes,
        hizActive: hizActiveNow,
        cullReady: culler.ready,
        cullError: culler.error,
        shadowCasters: shadowCastersNow,
        shadowDraws: shadowDrawsNow,
        ...(sculptedTotals ? {
          damagedCars: sculptedTotals.damagedCars,
          damagedDraws: sculptedTotals.damagedDraws,
          understructureDraws: sculptedTotals.understructureDraws,
          detachedWheelDraws: sculptedTotals.detachedWheelDraws,
        } : {}),
        pipelines: gpu.pipelines.size,
        triangles: trianglesNow,
        velocity,
        auxFrames,
        uploadQueueBytes: queueBytes,
        decodes: gpu.decodeStats(),
        levelsReady,
        uploadError,
        gpuBytes: totalGpuBytes,
        fleetLod2Ready: fleetLod2InfoNow !== null,
        fleetLod2Bytes: fleetLod2InfoNow?.gpuBytes ?? 0,
        fleetLod2Archetypes: fleetLod2InfoNow?.archetypes ?? 0,
        variant,
        models: modelStats,
      }
    },
    get lampAt() { return (models.find((m) => m.loaded !== null) ?? models[0])?.lampAt ?? null },
    lampAtFor: (modelName) => byName.get(modelName)?.lampAt ?? null,
    exhaustTipsFor: (modelName) => huskExhaustTips(byName.get(modelName)?.loaded?.header.exhaustTips),
    driverDoorFor(name, size, side = 'fl') {
      const model = byName.get(name)?.loaded
      const door = side === 'fl' ? model?.driverDoor : model?.passengerDoor
      if (!door) return undefined
      const [x, y, z] = door.hinge
      return { ...door, hinge: [size[0] / 2 + x, y, size[2] / 2 + z] }
    },
    wheelIdOf: (modelName) => byName.get(modelName)?.loaded?.header.wheelId ?? undefined,
    ownsWheel: (wheelId) => Boolean(sculpted?.ownsWheel(wheelId)),
    driverCabinFor: (modelName, size, baseCabin) => sculpted?.driverCabinFor(modelName, size, baseCabin),
    steeringGripLocalFor: (modelName, size, steerRad) => sculpted?.steeringGripLocalFor(modelName, size, steerRad) ?? null,
    get sculptedModels() { return sculpted?.activeIds ?? [] },
    paneGeometryFor: (modelName) => sculpted?.paneGeometryFor(modelName) ?? null,
    understructureAnchorsFor: (modelName) => sculpted?.understructureAnchorsFor(modelName) ?? null,
    wheelSparks: () => sculpted?.wheelSparks() ?? [],
    repairSculptedVehicle: (carKey) => sculpted?.repairVehicle(carKey),
    sculptedStreamStats: (modelName) => sculpted?.streamStatsFor(modelName) ?? null,
    setSculptedLodControls: (modelName, controls) => sculpted?.setLodControlsFor(modelName, controls) ?? false,
    ensureSculptedHiLoaded: (modelName) => sculpted?.ensureHiLoaded(modelName) ?? Promise.resolve(false),
    warmDraw(encoder, ctx, world, format, tubeLights, knobs) {
      if (unloaded) return false
      return gpu.warmDrawPipelines(encoder, ctx, world, format, tubeLights, knobs)
    },
    unload,
  }
}
