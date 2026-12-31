// The street's mesh car pass (#961, #1141, #2161, #2239): sculpted VLOD1 cars drawn in place of their voxel records,
// imported by tier2.ts only when at least one sculpted car is active (husk-car.ts holds the switches, pose maths, the
// global LOD planner, damage classification and the slot). The HSK1 packs, their upload slices, the GPU-driven
// culling of HSK1 batches and the LOD2 polygon fleet were retired in #2239; sculpted-car-runtime.ts draws every car.
// - All loaded models share one `createHuskGpu(device)`, one per-frame view/sun uniform, and one world bind group.
// - Each frame `collectAll` gathers EVERY street car of each loaded model (intact AND damaged, zero voxel pop-back),
//   plans LODs across all cars with one global L0 limit (2 desktop, 0 phone), and hides their voxel looks
//   (`Piece.meshDrawn = true`).
import { LIT_WORDS, writeLitSampling, writeLitViewProj, type SourceDisplayInput } from './oracle-glb.ts'
import type { HuskPaintOverride } from './husk-materials.ts'
import { createHuskGpu, type HuskLoaded, type HuskWorld } from './husk-view.ts'
import { estimateTextureBytes } from '../probe/gpu.ts'
import {
  HUSK_LEVEL_COUNT, HUSK_MAX_L0, huskCarHasDamage, huskExhaustTips, huskLampAt, planHuskLevelsMulti,
  type HuskCamera, type HuskCarPose, type HuskModelStats, type HuskPlanGroup, type HuskPlanned, type HuskStreetPass,
  type HuskStreetStats, type HuskVariant,
} from './husk-car.ts'
import { FACTORY_BASE_PAINT } from './car-paint.ts'
import type { CarReflBody } from './car-reflections.ts'
import type { Wheels } from './wheels.ts'
import type { VehicleLampAt } from './lights.ts'
import type { Piece } from './pieces.ts'
import type { GhostDraw } from './ghost-look.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import { FAR, NEAR } from '../probe/gpu.ts'
import { createSculptedCarRuntime, type SculptedLodControls, type SculptedStreamStats } from './sculpted-car-runtime.ts'
import { streetSculptIds, type ShippedSculpts } from './sculpted-car-release.ts'
import type { ShippedSculptedPackage } from './sculpted-car-manifest.ts'
import type { SculptedDriverTelemetry } from './sculpted-car-rig.ts'
import { extractCarDeformState } from './vehicle-damage-bridge.ts'
import type { Crumbs } from './crumbs.ts'
import type { GlassShatterAudioTarget } from './vehicle-damage-glass.ts'
import type { DetachedWheelPiece } from './vehicle-damage-wheels.ts'

/** Accumulated across prepared model slots, after LOD and broken-pane selection. */
export interface HuskGlassSplit {
  carKey: number
  hasCockpit: boolean
  hasOther: boolean
}

export interface HuskGlassFilter {
  carKey: number
  mode: 'only' | 'except'
}

export type HuskStreetInput = Pick<SourceDisplayInput, 'width' | 'height' | 'format' | 'view' | 'prevView' | 'prevAspect' | 'ndcJitter' | 'temporal' | 'writeVelocity' | 'cameraCut' | 'sun' | 'sunColour' | 'ambient' | 'tubeLights' | 'knobs'> & {
  world: HuskWorld
  wheels?: Wheels['state']
  rain?: number
  driver?: SculptedDriverTelemetry
  glassSplit?: HuskGlassSplit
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
  /** Optional voxel sky line-of-sight query (`core.world_los`) for per-car & envProbe sky/horizon cover IBL occlusion. */
  skyLos?: (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => number | boolean
  /** Active envProbe world origin in 10 cm cells so cars near the probe are never darkened twice. */
  probePos?: readonly [number, number, number] | null
  /** Anchored car bounding size in 10 cm cells matching `probePos` so probe & car share exact ray origin height. */
  probeSize?: readonly [number, number, number] | null
  /** Anchored car COM offset in 10 cm cells matching `probePos` so probe & car share exact ray origin height. */
  probeOff?: readonly [number, number, number] | null
  /** True when the envProbe itself snapped (cameraCut or >60 m jump) so probe sky cover snaps in sync. */
  probeCut?: boolean
  /** World edit sequence for invalidating cached parked-car sky cover samples. */
  worldEditSeq?: number
  /** Bay terrain pack load epoch (`core.bay_road_epoch()`) for invalidating cached parked-car sky cover samples. */
  worldRoadEpoch?: number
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
  /** Loads a named model from the first succeeding candidate URL (e.g. `.phone.bin` then `.bin`). `onDecoded` runs as its upload starts. */
  loadModel(name: string, urls: string | readonly string[], onDecoded?: () => void): Promise<HuskLoadResult>
  /** Fetches and decodes one car while another uploads; null lets it go (#2269). */
  readAhead(name: string | null): void
  /** True when `name` (a sculpted car) is on the GPU. Pass `allLevels` for a close-up preview. */
  hasFullPackReady(name: string, allLevels?: boolean): boolean
  /** True when `name` is a configured mesh car slot in this session (#1645). */
  knowsModel(name: string): boolean
  /** Sets priority model ids (player/opening/summoned cars) whose upload slices finish ahead of ambient traffic (#1645). */
  setPriorityModels(names: readonly string[]): void
  /** Residency eviction hook: sculpted cars are never demoted, so it returns false (#1612, #2239). */
  demoteToLod2(name: string): boolean
  /** Evicts a far sculpted car's GPU tiers when residency sheds models over cap (#2509). */
  evictModel(name: string): boolean
  /** Resolves once every level of every loaded model is on the GPU. */
  whenReady(): Promise<void>
  /** Resolves once every level of one named model is on the GPU. */
  whenModelReady(name: string): Promise<void>
  /** Pre-warms the sculpted car pipelines at boot so neither boot nor first visible mesh draw stalls mid-frame. */
  warm(format: GPUTextureFormat): Promise<void>
  prepare(input: HuskStreetInput): boolean
  record(pass: GPURenderPassEncoder): void
  /** Adds the cars of people in passive mode, which `record` leaves out: ghost-look.ts `drawGhosts`. */
  ghosts(out: GhostDraw[]): void
  recordGlass(pass: GPURenderPassEncoder, withReactive?: boolean, filter?: HuskGlassFilter): void
  /** True when the 3-target sculpted glass velocity+reactive pipeline is ready for TAA reactive output. */
  glassReactiveReady?(): boolean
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

interface ModelSlot {
  readonly name: string
  loadError: string | null
  loaded: HuskLoaded | null
  lampAt: VehicleLampAt | null
  url: string | null
  gpuBytes: number
  readonly activeCars: HuskCarPose[]
  readonly planned: HuskPlanned[]
  readonly shown: HuskPlanned[]
  readonly levelOf: Map<number, number>
  readonly byLevel: number[]
  carsSeen: number
  carsMeshed: number
  carsDamaged: number
  drawsNow: number
  solidDrawsNow: number
  carvedDrawsNow: number
  trianglesNow: number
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
    warmShadows?: boolean
    shippedSculpts?: ShippedSculpts
    sculptedCars?: readonly string[]
    sculptedQuery?: Pick<URLSearchParams, 'get' | 'has'> | null
    shippedSculpted?: readonly ShippedSculptedPackage[]
    vlodEvictHoldSec?: number
    /** True while the opaque loader hides the world: model uploads are not spread over frames then (sliced-upload.ts). */
    unseen?: () => boolean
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
      loadError: null,
      loaded: null,
      lampAt: null,
      url: null,
      gpuBytes: 0,
      activeCars,
      planned,
      shown: [],
      levelOf,
      byLevel: new Array<number>(HUSK_LEVEL_COUNT).fill(0),
      carsSeen: 0,
      carsMeshed: 0,
      carsDamaged: 0,
      drawsNow: 0,
      solidDrawsNow: 0,
      carvedDrawsNow: 0,
      trianglesNow: 0,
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
    const id = rawName
    if (id === 'bus' || id === 'trolley' || id === 'tram' || id === 'cable') return 0.62
    if (id === 'suv' || id === 'van' || id === 'truck' || id === 'delivery') return 0.52
    return 0.42
  }
  const factoryPaintForModel = (rawName: string): readonly [number, number, number] => {
    const id = rawName.toLowerCase()
    return FACTORY_BASE_PAINT[id] ?? DEFAULT_REFL_PAINT
  }
  let carsSeen = 0, carsMeshed = 0, carsDamaged = 0, totalVisible = 0, hasGlassNow = false
  let frameNo = 0
  let lastLampMs = 0
  let lampClockSec = 0
  let velocity = false, auxFrames = 0
  let drawsNow = 0, solidDrawsNow = 0, carvedDrawsNow = 0, trianglesNow = 0
  let directDrawsNow = 0
  let shadowCastersNow = 0, shadowDrawsNow = 0
  let shadowCascadeGroupsNow: readonly [GPUBindGroup, GPUBindGroup] | null = null
  const shadowAnchor: [number, number, number] = [0, 0, 0]
  const priorityModels = new Set<string>()
  let unloaded = false
  let cachedNames: string[] = []
  const rebuildCachedNames = () => {
    cachedNames = models.filter((m) => m.loaded !== null).map((m) => m.name)
  }
  let active: { world: GPUBindGroup } | null = null
  const resolvedProbeScratch: {
    texture: GPUTextureView
    sampler: GPUSampler
    weight?: number
    maxMip: number
    exposureScale?: number
    softboxGain?: number
    skyCover?: number
  } = {
    texture: null as unknown as GPUTextureView,
    sampler: null as unknown as GPUSampler,
    weight: 1,
    maxMip: 0,
    exposureScale: 1,
    softboxGain: 1,
    skyCover: 0,
  }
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

  const words = new Float32Array(LIT_WORDS)
  const vp = new Float32Array(16), prevVp = new Float32Array(16)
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
      unseen: opts.unseen,
      maxL0: variant === 'phone' ? 0 : undefined,
      baseHref: typeof location !== 'undefined' && typeof location.href === 'string' ? location.href : undefined,
    })
    : null
  if (sculpted) {
    for (const sid of sculpted.activeIds) if (!byName.has(sid)) makeSlot(sid)
  }

  /** True when level `l` of `m` (a sculpted car) is uploaded and ready on GPU. */
  const isLevelReady = (m: ModelSlot, level: number): boolean => {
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
    // A model that carries no level as coarse as the one asked for keeps its coarsest instead of vanishing.
    if (m.loaded) {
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
      if (!sculpted?.handles(m.name) || !m.loaded || !m.carsMeshed) continue
      const lvl0 = shadowLevelFor(m, 2)
      const lvl1 = shadowLevelFor(m, 3)
      if (lvl0 < 0 && lvl1 < 0) continue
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
        sculpted.castShadow(m.name, m.planned[i], mask, shadowAnchor, extractCarDeformState(car))
      }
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
    if (sculpted) shadowDrawsNow += sculpted.recordShadow(pass, cascade, shadowCascadeGroupsNow[cascade])
  }

  function setPriorityModels(names: readonly string[]) {
    priorityModels.clear()
    for (let i = 0; i < names.length; i++) {
      const n = names[i]
      if (n) priorityModels.add(n)
    }
  }

  function knowsModel(modelName: string): boolean {
    return byName.has(modelName)
  }

  function collectAll(carsOf: (id: string, out: HuskCarPose[]) => readonly HuskCarPose[], cam: HuskCamera, width: number, height: number) {
    for (const p of hidden) p.meshDrawn = false
    hidden.clear()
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
      m.carsSeen = 0; m.carsMeshed = 0; m.carsDamaged = 0
      if (!m.loaded) continue
      poseScratch.length = 0
      const list = carsOf(m.name, poseScratch)
      m.carsSeen = list.length
      carsSeen += list.length
      // Unified mesh damage (#1141): damaged cars NEVER pop back to voxel `pieces.ts` — all cars stay on their mesh across all LODs.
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
      if (!m.loaded || !m.activeCars.length || !sculpted?.handles(m.name)) continue
      // Every car of the model (intact or damaged) draws as its mesh (`Piece.meshDrawn = true`), so none ever pops back to voxels (#1141).
      for (let i = 0; i < m.planned.length; i++) {
        const p = m.planned[i]
        sculpted.planCar(m.name, p)
        m.carsMeshed++
        carsMeshed++
        for (let h = 0; h < p.car.hide.length; h++) { const piece = p.car.hide[h]; piece.meshDrawn = true; hidden.add(piece) }
        if (!p.visible) continue
        m.shown.push(p)
        m.byLevel[p.level]++
        byLevel[p.level]++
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
    if (input.glassSplit) input.glassSplit.hasCockpit = input.glassSplit.hasOther = false
    directDrawsNow = 0
    sculpted?.sweepDamage()
    const nowMs = typeof performance !== 'undefined' ? performance.now() : (frameNo + 1) * (1000 / 60)
    const frameDtSec =
      typeof input.frameDtSec === 'number' && Number.isFinite(input.frameDtSec) && input.frameDtSec >= 0
        ? Math.min(0.1, input.frameDtSec)
        : (lastLampMs > 0 ? Math.max(1 / 240, Math.min(0.1, (nowMs - lastLampMs) / 1000)) : 1 / 60)
    lastLampMs = nowMs
    // Still advance two-file VLOD1 far-hold eviction timers when zero sculpted cars are visible.
    if (!totalVisible) sculpted?.tickStreams(frameDtSec, priorityModels)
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

    drawsNow = 0; solidDrawsNow = 0; carvedDrawsNow = 0; trianglesNow = 0
    for (let mi = 0; mi < models.length; mi++) {
      const m = models[mi]
      m.drawsNow = 0; m.solidDrawsNow = 0; m.carvedDrawsNow = 0; m.trianglesNow = 0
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
    const probeSkyCover = worldIn.envProbe && input.probePos && sculpted
      ? sculpted.evaluateProbeSkyCover(
        input.probePos,
        input.skyLos,
        frameDtSec,
        Boolean(input.probeCut ?? input.cameraCut),
        input.worldEditSeq ?? 0,
        input.worldRoadEpoch ?? 0,
        input.probeSize,
        input.probeOff,
      )
      : worldIn.envProbe?.skyCover
    const needsProbeCover = Boolean(worldIn.envProbe && probeSkyCover !== worldIn.envProbe.skyCover)
    if (
      needsProbeCover
      || (worldIn.sceneColorTex === undefined && input.sceneColorTex !== undefined)
      || (worldIn.sceneColorSampler === undefined && input.sceneColorSampler !== undefined)
      || (worldIn.sceneColorEnabled === undefined && input.sceneColorEnabled !== undefined)
      || (worldIn.sceneColorUvScale === undefined && input.sceneColorUvScale !== undefined)
      || (worldIn.sceneColorUvClamp === undefined && input.sceneColorUvClamp !== undefined)
    ) {
      resolvedWorldScratch.globals = worldIn.globals
      resolvedWorldScratch.sunMap = worldIn.sunMap
      resolvedWorldScratch.localLights = worldIn.localLights
      if (worldIn.envProbe && needsProbeCover) {
        resolvedProbeScratch.texture = worldIn.envProbe.texture
        resolvedProbeScratch.sampler = worldIn.envProbe.sampler
        resolvedProbeScratch.weight = worldIn.envProbe.weight
        resolvedProbeScratch.maxMip = worldIn.envProbe.maxMip
        resolvedProbeScratch.exposureScale = worldIn.envProbe.exposureScale
        resolvedProbeScratch.softboxGain = worldIn.envProbe.softboxGain
        resolvedProbeScratch.skyCover = probeSkyCover
        resolvedWorldScratch.envProbe = resolvedProbeScratch
      } else {
        resolvedWorldScratch.envProbe = worldIn.envProbe
      }
      resolvedWorldScratch.skySh = worldIn.skySh
      resolvedWorldScratch.sceneColorTex = worldIn.sceneColorTex ?? input.sceneColorTex ?? null
      resolvedWorldScratch.sceneColorSampler = worldIn.sceneColorSampler ?? input.sceneColorSampler ?? null
      resolvedWorldScratch.sceneColorEnabled = worldIn.sceneColorEnabled ?? input.sceneColorEnabled ?? false
      resolvedWorldScratch.sceneColorUvScale = worldIn.sceneColorUvScale ?? input.sceneColorUvScale ?? null
      resolvedWorldScratch.sceneColorUvClamp = worldIn.sceneColorUvClamp ?? input.sceneColorUvClamp ?? null
      worldBound = resolvedWorldScratch
    }
    active = { world: gpu.worldGroup(worldBound) }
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
    return true
  }

  async function loadModel(modelName: string, _urls?: string | readonly string[], onDecoded?: () => void): Promise<HuskLoadResult> {
    const slot = byName.get(modelName) ?? makeSlot(modelName)
    slot.loadError = null
    if (sculpted?.handles(modelName)) {
      try {
        const asset = await sculpted.loadModel(modelName, onDecoded)
        if (unloaded) {
          const error = new Error(`sculpted car ${modelName} arrived after its street was unloaded`)
          error.name = 'AbortError'
          throw error
        }
        slot.loaded = asset.loaded
        slot.lampAt = huskLampAt(asset.loaded.header.lamps)
        slot.url = asset.url
        slot.gpuBytes = asset.allTiers.reduce((sum, t) => sum + loadedGpuBytes(t), 0)
        slot.shown.length = 0
        slot.activeCars.length = 0
        slot.planned.length = 0
        slot.levelOf.clear()
        rebuildCachedNames()
        const triangles = asset.loaded.levels[0]?.triangles ?? 0
        return {
          name: modelName,
          url: asset.url,
          variant,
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
    // The HSK1 pack path was retired (#2239): only sculpted cars load on the street.
    const error = new Error(`${modelName} is not a sculpted car; the HSK1 pack path was retired (#2239)`)
    slot.loadError = error.message
    throw error
  }

  function hasFullPackReady(modelName: string, allLevels = false): boolean {
    const m = byName.get(modelName)
    if (!m || !m.loaded) return false
    const levels = m.loaded.levels
    if (allLevels) {
      if (levels.length === 0) return false
      for (let i = 0; i < levels.length; i++) if (!isLevelReady(m, levels[i].level)) return false
      return true
    }
    // Wait for L3 or finer so street cars never dip `3 -> 4 -> 3` for a frame while only L4 is in (#1924).
    // Keep an L4 fallback for models that carry no level <= 3 so callers never hang.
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

  /** Sculpted cars are never demoted to the retired HSK1 LOD2 fleet; use `evictModel` when residency evicts a far model. */
  function demoteToLod2(_modelName: string): boolean {
    return false
  }

  /** Frees GPU geometry and textures for a far sculpted car evicted by `husk-residency` (#2509). */
  function evictModel(modelName: string): boolean {
    const m = byName.get(modelName)
    if (!m) return false
    if (sculpted?.handles(modelName)) {
      const evicted = sculpted.evictModel(modelName)
      m.loaded = null
      m.gpuBytes = 0
      m.shown.length = 0
      m.activeCars.length = 0
      m.planned.length = 0
      m.levelOf.clear()
      m.lampAt = null
      return evicted
    }
    return demoteToLod2(modelName)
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
    for (const m of models) {
      m.shown.length = 0
      m.activeCars.length = 0
      m.planned.length = 0
      m.levelOf.clear()
      if (m.loaded) gpu.destroy(m.loaded)
      m.loaded = null
      m.lampAt = null
      m.gpuBytes = 0
    }
    cachedNames = []
    gpu.destroyShadow()
    shadowCascadeGroupsNow = null
    uniform.destroy()
    totalVisible = 0
    hasGlassNow = false
    paintOverrides.clear()
  }

  return {
    get name() { return models.find((m) => m.loaded !== null)?.name ?? '' },
    get names() { return cachedNames },
    hasFullPackReady,
    knowsModel,
    setPriorityModels,
    packError(name) {
      return byName.get(name)?.loadError ?? null
    },
    demoteToLod2,
    evictModel,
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
    readAhead: (name) => { sculpted?.readAhead(name) },
    // Sculpted tiers upload inside `loadModel` and stream on their own, so a loaded model is ready.
    whenReady: () => Promise.resolve(),
    whenModelReady: () => Promise.resolve(),
    async warm(format) {
      if (unloaded || !sculpted) return
      await sculpted.warm(format, opts.warmShadows !== false)
    },
    collect,
    collectAll,
    castShadows,
    recordShadow,
    prepare,
    record(pass) {
      if (!active) return
      sculpted?.draw(pass, 'solid')
    },
    ghosts(out) { if (active) sculpted?.ghosts(out) },
    recordGlass(pass, withReactive = false, filter) {
      if (!active) return
      sculpted?.draw(pass, 'glass', withReactive, filter)
    },
    glassReactiveReady() {
      return Boolean(active && sculpted?.glassReactiveReady())
    },
    recordAux(pass) {
      if (!active) return
      auxFrames++
      sculpted?.draw(pass, 'aux')
    },
    stats(): HuskStreetStats {
      const loadedModels = models.filter((m) => m.loaded !== null)
      const levels: number[][] = []
      const modelStats: Record<string, HuskModelStats> = {}
      let uploadError: string | null = null
      let totalGpuBytes = 0
      for (const m of models) {
        const ss = sculpted?.handles(m.name) ? sculpted.streamStatsFor(m.name) : null
        const liveGpuBytes = ss?.vlodMode ? (ss.baseGpuBytes + ss.hiGpuBytes) : m.gpuBytes
        totalGpuBytes += liveGpuBytes
        const err = ss?.hiError ?? null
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
          uploadQueueBytes: 0,
          levelsReady: Array.from({ length: HUSK_LEVEL_COUNT }, (_, l) => isLevelReady(m, l)),
          uploadError: err,
          gpuBytes: liveGpuBytes,
          variant,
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
        directDraws: directDrawsNow,
        shadowCasters: shadowCastersNow,
        shadowDraws: shadowDrawsNow,
        ...(sculptedTotals ? {
          damagedCars: sculptedTotals.damagedCars,
          damagedDraws: sculptedTotals.damagedDraws,
          understructureDraws: sculptedTotals.understructureDraws,
          detachedWheelDraws: sculptedTotals.detachedWheelDraws,
        } : {}),
        triangles: trianglesNow,
        velocity,
        auxFrames,
        uploadQueueBytes: 0,
        levelsReady,
        uploadError,
        gpuBytes: totalGpuBytes,
        variant,
        models: modelStats,
      }
    },
    get lampAt() { return (models.find((m) => m.loaded !== null) ?? models[0])?.lampAt ?? null },
    lampAtFor: (modelName) => byName.get(modelName)?.lampAt ?? null,
    exhaustTipsFor: (modelName) => huskExhaustTips(byName.get(modelName)?.loaded?.header.exhaustTips),
    driverDoorFor(name, size, side = 'fl') {
      const model = byName.get(name)?.loaded
      const door = side === 'fl' ? model?.driverDoor : side === 'fr' ? model?.passengerDoor : side === 'rl' ? model?.rearLeftDoor : model?.rearRightDoor
      if (!door) return undefined
      const [x, y, z] = door.hinge
      return { ...door, hinge: [size[0] / 2 + x, y, size[2] / 2 + z] }
    },
    seatPlacesFor: (modelName, size) => sculpted?.seatPlacesFor(modelName, size),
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
    unload,
  }
}
