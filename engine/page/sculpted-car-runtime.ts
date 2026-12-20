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
import type { HuskCarPose, HuskPlanned } from './husk-car.ts'
import type { Wheels } from './wheels.ts'
import {
  computeSculptedHiddenMaskInto,
  type MutableSculptedHiddenMask,
} from './vehicle-damage-map.ts'
import {
  decodeSculptedGlb,
  SCULPTED_LOD_COUNT,
  SCULPTED_VERTEX_STRIDE,
  type SculptedCarDecodeOptions,
  type SculptedCarDecoded,
  type SculptedDecodedBatch,
  type SculptedDecodedInfo,
  type SculptedRigBone,
  type SculptedTierKind,
} from './sculpted-car-decode.ts'
import {
  getSculptedCarManifest,
  resolveSculptedCarAssets,
  sculptedCarFit,
  type ResolvedSculptedCarAssets,
  type ResolvedSculptedTierAsset,
  type SculptedCarManifest,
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
  writeSculptedLodDither,
  writeSculptedModelParams,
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
  | 'solidDither0'
  | 'solidDither1'
  | 'glassDither0'
  | 'glassDither1'
  | 'auxDither'
  | 'shadow'

interface TierInstanceRange {
  first: number
  count: number
}

interface RuntimeBatch extends SculptedDecodedBatch {
  group?: GPUBindGroup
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
  readonly dynamicBuf: GPUBuffer
  readonly dynamicCap: number
  readonly cpu: Float32Array
  readonly shadowBuf: GPUBuffer
  readonly shadowCap: number
  readonly shadowGroup: GPUBindGroup
  readonly sunCpu: Float32Array
  readonly instPartMask: Uint32Array
  readonly instShatteredGlass: Uint8Array
  readonly shadowLod: Uint8Array
  readonly shadowPartMask: Uint32Array
  readonly shadowShatteredGlass: Uint8Array
  readonly history: Map<number, PoseHistory>
  readonly ordered: HuskPlanned[]
  readonly settledRanges: TierInstanceRange[]
  readonly fadingRanges: TierInstanceRange[]
  readonly castCascades: [number[], number[]]
  totalCount: number
  settledCount: number
  fadingCount: number
  casts: number
  boundLightBuf: GPUBuffer | null
  boundKnobBuf: GPUBuffer | null
  drawsNow: number
  solidDrawsNow: number
  trianglesNow: number
  shadowDrawsNow: number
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
}

export interface SculptedCarRuntime {
  readonly activeIds: readonly string[]
  handles(modelId: string): boolean
  manifestFor(modelId: string): SculptedCarManifest | null
  paintFallbackFor(modelId: string): Vec3 | null
  cabinFracFor(modelId: string): number | null
  warm(format: GPUTextureFormat, warmShadows?: boolean, warmDither?: boolean): Promise<void>
  loadModel(modelId: string): Promise<SculptedLoadAssetResult>
  resetFrame(): void
  planCar(modelId: string, planned: HuskPlanned, heroCarKey?: number): void
  beginPrepare(input: HuskStreetInput, worldGroup: GPUBindGroup): void
  prepareModel(
    modelId: string,
    shown: readonly HuskPlanned[],
    input: HuskStreetInput,
    origin: Vec3,
    driver?: SculptedDriverTelemetry,
    fading?: readonly SculptedCrossFadeDraw[],
  ): SculptedModelDrawStats
  draw(pass: GPURenderPassEncoder, kind: 'solid' | 'glass' | 'aux'): void
  beginCastShadows(): void
  castShadow(modelId: string, planned: HuskPlanned, mask: number, origin: Vec3): void
  finishCast(): void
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
  totalStats(): SculptedModelDrawStats
  unload(): void
}

export interface SculptedCarRuntimeOptions {
  readonly query?: Pick<URLSearchParams, 'get' | 'has'> | null
  readonly baseHref?: string
  /** Per-model pose buffer capacity (defaults to `SCULPTED_MAX_INSTANCES = 256`). */
  readonly maxInstances?: number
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
    worker.postMessage({ bytes, options }, [bytes])
  }).finally(() => worker.terminate())
}

async function fetchAndDecodeTier(
  tier: ResolvedSculptedTierAsset,
  manifest: SculptedCarManifest,
  tierKind: SculptedTierKind,
  optional: boolean,
): Promise<{ decoded: SculptedCarDecoded; fetchMs: number; decodeMs: number; url: string } | null> {
  let bytes: ArrayBuffer | null = null
  let chosenUrl = ''
  let lastError: unknown = null
  const fetchStart = performance.now()
  for (const url of tier.urls) {
    try {
      const response = await fetch(url, { cache: 'no-store' })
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
    expectedWheelbaseMeters: manifest.wheelbaseMeters,
  }
  let decoded: SculptedCarDecoded
  try {
    decoded = await decodeBytesOffThread(bytes, decodeOptions)
  } catch (err) {
    if (optional) {
      const detail = err instanceof Error ? err.message : String(err)
      console.warn(`[SculptedCar] "${manifest.id}": optional ${tierKind} tier failed to decode (${detail}); skipping tier`)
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
  const manifests: SculptedCarManifest[] = []
  const seen = new Set<string>()
  for (let i = 0; i < requestedIds.length; i++) {
    const id = requestedIds[i]
    if (seen.has(id)) continue
    const manifest = getSculptedCarManifest(id)
    if (!manifest) continue
    seen.add(id)
    manifests.push(manifest)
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
      { binding: SCULPTED_BINDINGS.POSE_STORAGE, visibility: F | V, buffer: { type: 'read-only-storage' } },
      { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, visibility: F, buffer: { type: 'read-only-storage' } },
      { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.SHEEN_TEX, visibility: F, texture: {} },
      { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, visibility: F, sampler: {} },
      { binding: SCULPTED_BINDINGS.MODEL_PARAMS, visibility: F | V, buffer: {} },
    ],
  })
  const colorLayout = device.createPipelineLayout({
    label: 'sculpted-car-color',
    bindGroupLayouts: [drawLayout, gpu.worldLayout],
  })
  const shadowModelLayout = device.createBindGroupLayout({
    label: 'sculpted-car-shadow',
    entries: [{ binding: SCULPTED_BINDINGS.SHADOW_POSE_STORAGE, visibility: V, buffer: { type: 'read-only-storage' } }],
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

  const createShadowGroup = (id: string, buffer: GPUBuffer): GPUBindGroup =>
    device.createBindGroup({
      label: `sculpted-shadow-bg-${id}`,
      layout: shadowModelLayout,
      entries: [{ binding: SCULPTED_BINDINGS.SHADOW_POSE_STORAGE, resource: { buffer } }],
    })

  const slots: SculptedModelSlot[] = []
  const byId = new Map<string, SculptedModelSlot>()

  for (const manifest of manifests) {
    const assets = resolveSculptedCarAssets(manifest, opts.query, opts.baseHref)
    const paramsData = writeSculptedModelParams(new Float32Array(SCULPTED_MODEL_PARAMS_WORDS), manifest)
    const modelParamsBuf = device.createBuffer({
      label: `sculpted-params-${manifest.id}`,
      size: SCULPTED_MODEL_PARAMS_WORDS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    device.queue.writeBuffer(modelParamsBuf, 0, paramsData)

    const dynamicBuf = createPoseBuffer(`sculpted-poses-${manifest.id}`, maxInstances)
    const shadowBuf = createPoseBuffer(`sculpted-shadow-poses-${manifest.id}`, maxInstances)
    const slot: SculptedModelSlot = {
      id: manifest.id,
      manifest,
      assets,
      modelParamsBuf,
      tiers: Array.from({ length: SCULPTED_LOD_COUNT }, () => null),
      dynamicBuf,
      dynamicCap: maxInstances,
      cpu: new Float32Array(maxInstances * SCULPTED_POSE_WORDS),
      shadowBuf,
      shadowCap: maxInstances,
      shadowGroup: createShadowGroup(manifest.id, shadowBuf),
      sunCpu: new Float32Array(maxInstances * SCULPTED_POSE_WORDS),
      instPartMask: new Uint32Array(maxInstances),
      instShatteredGlass: new Uint8Array(maxInstances),
      shadowLod: new Uint8Array(maxInstances),
      shadowPartMask: new Uint32Array(maxInstances),
      shadowShatteredGlass: new Uint8Array(maxInstances),
      history: new Map(),
      ordered: [],
      settledRanges: Array.from({ length: SCULPTED_LOD_COUNT }, () => ({ first: 0, count: 0 })),
      fadingRanges: Array.from({ length: SCULPTED_LOD_COUNT }, () => ({ first: 0, count: 0 })),
      castCascades: [[], []],
      totalCount: 0,
      settledCount: 0,
      fadingCount: 0,
      casts: 0,
      boundLightBuf: null,
      boundKnobBuf: null,
      drawsNow: 0,
      solidDrawsNow: 0,
      trianglesNow: 0,
      shadowDrawsNow: 0,
    }
    slots.push(slot)
    byId.set(manifest.id, slot)
  }

  let unloaded = false
  let frameNo = 0
  let velocityFlag = 0
  let worldGroupNow: GPUBindGroup | null = null
  let wheelsNow: HuskStreetInput['wheels']
  let rainNow = 0
  const ownedWheelIds = new Set<number>()
  const warnedCap = new Set<string>()
  const warnedShadowCap = new Set<string>()
  const warnedTrafficFallback = new Set<string>()
  const visibleSpanScratch: SculptedVisibleSpan[] = []
  const glassCrackScratch: [number, number, number, number] = [0, 0, 0, 0]
  const hiddenMaskInputScratch: {
    partMask?: number
    shatteredGlass?: number
    detachedWheels?: number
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

  const hiddenMaskForCar = (
    car: HuskCarPose,
    tierKind: SculptedTierKind,
    wheels: Wheels['state'] | undefined,
  ) => {
    let detachedWheels = 0
    const st = wheels?.get(sculptedWheelKey(car.key))
    const corners = st?.wheels
    if (corners) {
      for (let c = 0; c < 4; c++) {
        if (corners[c]?.detached) detachedWheels |= 1 << c
      }
    }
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
    hiddenMaskInputScratch.partMask = car.partMask
    hiddenMaskInputScratch.shatteredGlass = car.shatteredGlass
    hiddenMaskInputScratch.detachedWheels = detachedWheels
    hiddenMaskInputScratch.glassCrack = anyGlass ? glassCrackScratch : null
    return computeSculptedHiddenMaskInto(hiddenMaskInputScratch, tierKind, hiddenMaskOutScratch)
  }

  const pipes: Partial<Record<SculptedPipeKey, GPURenderPipeline>> = {}
  let warmedFormat: GPUTextureFormat | null = null
  let colorModuleCache: GPUShaderModule | null = null
  let warmInFlight: Promise<void> | null = null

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
    const baseReady = warmedFormat === format && Boolean(pipes.solid0 && pipes.glass0 && pipes.aux)
    const shadowReady = !warmShadows || Boolean(pipes.shadow)
    const ditherReady = !warmDither || Boolean(pipes.solidDither0 && pipes.glassDither0 && pipes.auxDither)
    if (baseReady && shadowReady && ditherReady) return
    if (warmInFlight) {
      await warmInFlight
      return warm(format, warmShadows, warmDither)
    }

    warmInFlight = (async () => {
      const needColor = !colorModuleCache || warmedFormat !== format
      const needShadow = warmShadows && !pipes.shadow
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

      const makeColor = (glass: boolean, vel: boolean, dither: boolean, aux = false) => {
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
          ? (dither ? 'auxDither' : 'aux')
          : glass
            ? (dither ? (vel ? 'glassDither1' : 'glassDither0') : (vel ? 'glass1' : 'glass0'))
            : (dither ? (vel ? 'solidDither1' : 'solidDither0') : (vel ? 'solid1' : 'solid0'))
        return reg(key, {
          layout: colorLayout,
          vertex: { module: colorModule, entryPoint: 'vs_sculpted', buffers: [VERTEX_LAYOUT] },
          fragment: { module: colorModule, entryPoint, targets },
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
        // Settled opaque/glass Early-Z fast-path pipelines (guaranteed zero discard).
        tasks.push(
          makeColor(false, false, false),
          makeColor(false, true, false),
          makeColor(true, false, false),
          makeColor(true, true, false),
          makeColor(false, false, false, true),
        )
      }
      if (warmDither && (!ditherReady || warmedFormat !== format)) {
        // Optional LOD cross-fade pipelines (dedicated *_dither entry points).
        tasks.push(
          makeColor(false, false, true),
          makeColor(false, true, true),
          makeColor(true, false, true),
          makeColor(true, true, true),
          makeColor(false, false, true, true),
        )
      }
      if (warmShadows && shadowModule) {
        tasks.push(
          gpu.warmShadowPipelineFor('solid').then((standard) =>
            reg('shadow', {
              layout: device.createPipelineLayout({
                label: 'sculpted-car-cascade',
                bindGroupLayouts: [standard.getBindGroupLayout(0), shadowModelLayout],
              }),
              vertex: {
                module: shadowModule,
                entryPoint: 'vs_sculpted_shadow',
                buffers: [SHADOW_VERTEX_LAYOUT],
              },
              primitive: { cullMode: 'none' },
              depthStencil: {
                format: 'depth32float',
                depthWriteEnabled: true,
                depthCompare: 'less',
                depthBias: 1,
                depthBiasSlopeScale: 1.5,
              },
            }),
          ),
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
    return { tierKind: info.tierKind, info, rig, batches: runtimeBatches, shadowCount, model, views, clamp, timing, url }
  }

  async function loadModel(modelId: string): Promise<SculptedLoadAssetResult> {
    const slot = byId.get(modelId)
    if (!slot) throw new Error(`SculptedCar: model "${modelId}" is not active`)
    const uploadStart = performance.now()
    const nearPromise = fetchAndDecodeTier(slot.assets.near, slot.manifest, 'hero', false)
    const trafficOptional = slot.assets.traffic ? slot.assets.traffic.sha256 === null && !opts.query?.get('sculptedCarTrafficUrl') : true
    const trafficPromise = slot.assets.traffic
      ? fetchAndDecodeTier(slot.assets.traffic, slot.manifest, 'traffic', trafficOptional)
      : Promise.resolve(null)
    const coarsePromises = slot.assets.coarse.map((c) => fetchAndDecodeTier(c, slot.manifest, 'coarse', true))

    const [nearData, trafficData, ...coarseData] = await Promise.all([nearPromise, trafficPromise, ...coarsePromises])
    if (unloaded) {
      const err = new Error(`SculptedCar "${modelId}" arrived after street was unloaded`)
      err.name = 'AbortError'
      throw err
    }

    // Release any previously uploaded tiers for this slot on reload.
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      const prev = slot.tiers[t]
      if (prev) gpu.destroy(prev.model)
      slot.tiers[t] = null
    }
    slot.boundLightBuf = null
    slot.boundKnobBuf = null

    const primary = uploadTier(slot, nearData!.decoded, nearData!.fetchMs, nearData!.decodeMs, nearData!.url, 0)
    slot.tiers[0] = primary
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
    await device.queue.onSubmittedWorkDone()
    if (unloaded) {
      for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
        const tier = slot.tiers[t]
        if (tier) gpu.destroy(tier.model)
        slot.tiers[t] = null
      }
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

  function bindSlot(slot: SculptedModelSlot, input: HuskStreetInput): void {
    if (
      !slot.tiers[0] ||
      (slot.boundLightBuf === input.tubeLights && slot.boundKnobBuf === input.knobs)
    ) {
      return
    }
    slot.boundLightBuf = input.tubeLights
    slot.boundKnobBuf = input.knobs
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      const tier = slot.tiers[t]
      if (!tier) continue
      const fallbackView = tier.views[tier.views.length - 1]
      const texEntry = (binding: number, idx: number): GPUBindGroupEntry => ({
        binding,
        resource: idx >= 0 && idx < tier.views.length ? tier.views[idx] : fallbackView,
      })
      for (const batch of tier.batches) {
        const albedoIdx = batch.tex[0]
        const albedoSampler = albedoIdx >= 0 && tier.clamp[albedoIdx] ? clampSampler : repeatSampler
        batch.group = device.createBindGroup({
          layout: drawLayout,
          label: `sculpted-bg-${slot.id}-${batch.first}`,
          entries: [
            { binding: SCULPTED_BINDINGS.UNIFORM, resource: { buffer: uniform } },
            texEntry(SCULPTED_BINDINGS.ALBEDO_TEX, batch.tex[0]),
            { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, resource: albedoSampler },
            { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, resource: { buffer: input.tubeLights } },
            { binding: SCULPTED_BINDINGS.KNOBS, resource: { buffer: input.knobs } },
            texEntry(SCULPTED_BINDINGS.NORMAL_TEX, batch.tex[2]),
            texEntry(SCULPTED_BINDINGS.MATERIAL_TEX, batch.tex[1]),
            { binding: SCULPTED_BINDINGS.POSE_STORAGE, resource: { buffer: slot.dynamicBuf } },
            { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, resource: { buffer: tier.model.frame } },
            texEntry(SCULPTED_BINDINGS.EMISSIVE_TEX, batch.tex[3]),
            texEntry(SCULPTED_BINDINGS.COAT_ROUGH_TEX, batch.tex[4]),
            texEntry(SCULPTED_BINDINGS.SHEEN_TEX, batch.tex[5]),
            { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, resource: nearestSampler },
            { binding: SCULPTED_BINDINGS.MODEL_PARAMS, resource: { buffer: slot.modelParamsBuf } },
          ],
        })
      }
    }
  }

  function resetFrame(): void {
    ownedWheelIds.clear()
    for (const slot of slots) {
      slot.ordered.length = 0
      slot.totalCount = 0
      slot.settledCount = 0
      slot.fadingCount = 0
      for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
        slot.settledRanges[t].first = 0
        slot.settledRanges[t].count = 0
        slot.fadingRanges[t].first = 0
        slot.fadingRanges[t].count = 0
      }
      slot.casts = 0
      slot.castCascades[0].length = 0
      slot.castCascades[1].length = 0
      slot.drawsNow = 0
      slot.solidDrawsNow = 0
      slot.trianglesNow = 0
      slot.shadowDrawsNow = 0
    }
  }

  function planCar(modelId: string, planned: HuskPlanned, heroCarKey?: number): void {
    const slot = byId.get(modelId)
    if (!slot || !slot.tiers[0]) return
    ownedWheelIds.add(sculptedWheelKey(planned.car.key))
    const keepNear =
      (heroCarKey !== undefined && planned.car.key === heroCarKey) ||
      (planned.car.key > 0 && planned.d2 < 120 * 120) ||
      (planned.level === 0 && planned.px > 1150)
    if (keepNear) {
      planned.level = 0
      return
    }
    const wanted = Math.max(1, Math.min(planned.level, SCULPTED_LOD_COUNT - 1))
    planned.level = resolveLoadedTierIdx(slot, wanted)
  }

  function beginPrepare(input: HuskStreetInput, worldGroup: GPUBindGroup): void {
    frameNo++
    worldGroupNow = worldGroup
    wheelsNow = input.wheels
    rainNow = input.rain ?? 0
    velocityFlag = input.writeVelocity ? 1 : 0
  }

  function prepareModel(
    modelId: string,
    shown: readonly HuskPlanned[],
    input: HuskStreetInput,
    origin: Vec3,
    driver?: SculptedDriverTelemetry,
    fading?: readonly SculptedCrossFadeDraw[],
  ): SculptedModelDrawStats {
    const slot = byId.get(modelId)
    if (!slot || !slot.tiers[0]) return { draws: 0, solid: 0, triangles: 0, shadowDraws: 0 }

    slot.ordered.length = 0
    slot.totalCount = 0
    slot.settledCount = 0
    slot.fadingCount = 0
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      slot.settledRanges[t].first = 0
      slot.settledRanges[t].count = 0
      slot.fadingRanges[t].first = 0
      slot.fadingRanges[t].count = 0
    }
    slot.drawsNow = 0
    slot.solidDrawsNow = 0
    slot.trianglesNow = 0
    const fadeList = fading && fading.length > 0 ? fading : null
    if (!shown.length && !fadeList) return { draws: 0, solid: 0, triangles: 0, shadowDraws: 0 }

    const resolvedMeta: { tierIdx: number; mode: -1 | 0 | 1; cut: number }[] = []

    // 1. Group settled instances contiguously by fixed L0..L4 tier slot (resolving missing tiers finer).
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      if (!slot.tiers[t]) continue
      const start = slot.ordered.length
      for (let i = 0; i < shown.length; i++) {
        if (resolveLoadedTierIdx(slot, shown[i].level) === t) {
          slot.ordered.push(shown[i])
          resolvedMeta.push({ tierIdx: t, mode: 0, cut: 0 })
        }
      }
      slot.settledRanges[t].first = start
      slot.settledRanges[t].count = slot.ordered.length - start
    }
    const rawSettledCount = slot.ordered.length

    // 2. Group active LOD cross-fade instances contiguously after settled instances.
    if (fadeList) {
      for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
        if (!slot.tiers[t]) continue
        const start = slot.ordered.length
        for (let i = 0; i < fadeList.length; i++) {
          const fd = fadeList[i]
          if (resolveLoadedTierIdx(slot, fd.tier) === t) {
            slot.ordered.push(fd.planned)
            resolvedMeta.push({ tierIdx: t, mode: fd.mode, cut: fd.cut })
          }
        }
        slot.fadingRanges[t].first = start
        slot.fadingRanges[t].count = slot.ordered.length - start
      }
    }

    slot.totalCount = clampDynamicCount(slot, slot.ordered.length)
    slot.settledCount = Math.min(rawSettledCount, slot.totalCount)
    slot.fadingCount = Math.max(0, slot.totalCount - slot.settledCount)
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
      clampRange(slot.fadingRanges[t])
    }
    bindSlot(slot, input)

    const boneFloats = SCULPTED_POSE_LAYOUT.BONE_FLOATS
    const prevOff = SCULPTED_POSE_LAYOUT.PREV_OFFSET
    const ditherPhase = frameNo & 63
    const updatedHistoryThisFrame = new Set<number>()
    for (let i = 0; i < slot.totalCount; i++) {
      const p = slot.ordered[i]
      const meta = resolvedMeta[i]
      const car = p.car
      const o = i * SCULPTED_POSE_WORDS
      const tier = slot.tiers[meta.tierIdx]!
      const hiddenMask = hiddenMaskForCar(car, tier.tierKind, input.wheels)
      slot.instPartMask[i] = hiddenMask.partMask
      slot.instShatteredGlass[i] = hiddenMask.shatteredGlass
      const carDriver = driver && (driver.carKey === undefined || driver.carKey === car.key) ? driver : undefined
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
      )
      writeSculptedLodDither(slot.cpu, o, meta.cut, meta.mode, ditherPhase, meta.tierIdx)

      let prev = slot.history.get(car.key)
      if (!prev) {
        prev = { at: -1, m: new Float32Array(boneFloats), ox: 0, oy: 0, oz: 0 }
        slot.history.set(car.key, prev)
      }
      if (!input.cameraCut && prev.at === frameNo - 1) {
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
    for (let i = 0; i < slot.totalCount; i++) {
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

    if (slot.history.size > slot.totalCount + 8) {
      for (const [key, entry] of slot.history) {
        if (entry.at < frameNo - 2) slot.history.delete(key)
      }
    }
    device.queue.writeBuffer(slot.dynamicBuf, 0, slot.cpu.buffer, 0, slot.totalCount * SCULPTED_POSE_WORDS * 4)

    // Precompute frame draw/triangle stats matching what `draw()` will issue (settled + fading).
    const tallyRanges = (ranges: readonly TierInstanceRange[]) => {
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
                true,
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
    tallyRanges(slot.settledRanges)
    if (slot.fadingCount > 0) tallyRanges(slot.fadingRanges)
    return {
      draws: slot.drawsNow,
      solid: slot.solidDrawsNow,
      triangles: slot.trianglesNow,
      shadowDraws: slot.shadowDrawsNow,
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
  ): void {
    if (range.count <= 0) return
    let boundGeo = false
    for (const batch of tier.batches) {
      if (batch.glass !== wantGlass || !batch.group) continue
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
            true,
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
    const ditherKey: SculptedPipeKey =
      kind === 'aux'
        ? 'auxDither'
        : wantGlass
          ? (velocityFlag ? 'glassDither1' : 'glassDither0')
          : (velocityFlag ? 'solidDither1' : 'solidDither0')

    // 1. Settled opaque/glass Early-Z pass (zero discard in shader).
    const settledPipe = pipes[settledKey]
    if (settledPipe) {
      const boundRef = { bound: false }
      for (const slot of slots) {
        if (!slot.tiers[0] || !slot.settledCount) continue
        for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
          const tier = slot.tiers[tierIdx]
          if (!tier) continue
          recordTierBatches(pass, settledPipe, slot, tier, slot.settledRanges[tierIdx], wantGlass, boundRef)
        }
      }
    }

    // 2. Active LOD cross-fade dither pass (separate pipeline using dedicated *_dither entry points).
    const ditherPipe = pipes[ditherKey]
    if (ditherPipe) {
      const boundRef = { bound: false }
      for (const slot of slots) {
        if (!slot.tiers[0] || !slot.fadingCount) continue
        for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
          const tier = slot.tiers[tierIdx]
          if (!tier) continue
          recordTierBatches(pass, ditherPipe, slot, tier, slot.fadingRanges[tierIdx], wantGlass, boundRef)
        }
      }
    }
  }

  function beginCastShadows(): void {
    for (const slot of slots) {
      slot.casts = 0
      slot.castCascades[0].length = 0
      slot.castCascades[1].length = 0
      slot.shadowDrawsNow = 0
    }
  }

  function castShadow(modelId: string, planned: HuskPlanned, mask: number, origin: Vec3): void {
    const slot = byId.get(modelId)
    if (!slot || !slot.tiers[0]) return
    const idx = slot.casts
    if (!hasShadowCapacity(slot, idx + 1)) return
    const lod = resolveLoadedTierIdx(slot, planned.level)
    if (lod < 0) return
    const tier = slot.tiers[lod]!
    const hiddenMask = hiddenMaskForCar(planned.car, tier.tierKind, wheelsNow)
    slot.shadowLod[idx] = lod
    slot.shadowPartMask[idx] = hiddenMask.partMask
    slot.shadowShatteredGlass[idx] = hiddenMask.shatteredGlass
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
    )
    if (mask & 1) slot.castCascades[0].push(idx)
    if (mask & 2) slot.castCascades[1].push(idx)
    slot.casts = idx + 1
  }

  function finishCast(): void {
    for (const slot of slots) {
      if (slot.casts > 0) {
        device.queue.writeBuffer(slot.shadowBuf, 0, slot.sunCpu.buffer, 0, slot.casts * SCULPTED_POSE_WORDS * 4)
      }
    }
  }

  function recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1, cascadeGroup: GPUBindGroup): number {
    if (unloaded || !pipes.shadow) return 0
    let draws = 0
    let boundPipe = false
    for (const slot of slots) {
      const list = slot.castCascades[cascade]
      if (!slot.tiers[0] || !list.length) continue
      if (!boundPipe) {
        pass.setPipeline(pipes.shadow)
        pass.setBindGroup(0, cascadeGroup)
        boundPipe = true
      }
      pass.setBindGroup(1, slot.shadowGroup)
      let lastTier = -1
      const coarsest = coarsestLoadedTierIdx(slot)
      for (let i = 0; i < list.length; i++) {
        const inst = list[i]
        const tierIdx = cascade === 1 ? coarsest : resolveLoadedTierIdx(slot, slot.shadowLod[inst])
        const tier = tierIdx >= 0 ? slot.tiers[tierIdx] : null
        if (!tier || tier.shadowCount <= 0) continue
        if (tierIdx !== lastTier) {
          pass.setVertexBuffer(0, tier.model.vertex)
          pass.setIndexBuffer(tier.model.index, 'uint32')
          lastTier = tierIdx
        }
        const partMask = slot.shadowPartMask[inst]
        const shattered = slot.shadowShatteredGlass[inst]
        if (partMask === 0xffffffff && shattered === 0) {
          pass.drawIndexed(tier.shadowCount, 1, 0, 0, inst)
          draws++
          slot.shadowDrawsNow++
        } else {
          for (let bi = 0; bi < tier.batches.length; bi++) {
            const batch = tier.batches[bi]
            if (batch.glass || batch.cabin) continue
            const spans = sculptedVisiblePartRanges(batch.partRanges, partMask, shattered, true, visibleSpanScratch)
            for (let si = 0; si < spans.length; si++) {
              pass.drawIndexed(spans[si].count, 1, spans[si].first, 0, inst)
              draws++
              slot.shadowDrawsNow++
            }
          }
        }
      }
    }
    return draws
  }

  function unload(): void {
    if (unloaded) return
    unloaded = true
    ownedWheelIds.clear()
    for (const slot of slots) {
      slot.modelParamsBuf.destroy()
      slot.dynamicBuf.destroy()
      slot.shadowBuf.destroy()
      slot.history.clear()
      for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
        const tier = slot.tiers[t]
        if (tier) gpu.destroy(tier.model)
        slot.tiers[t] = null
      }
    }
  }

  return {
    activeIds: slots.map((s) => s.id),
    handles: (id) => byId.has(id),
    manifestFor: (id) => byId.get(id)?.manifest ?? null,
    paintFallbackFor: (id) => byId.get(id)?.manifest.paintFallbackRgb ?? null,
    cabinFracFor: (id) => byId.get(id)?.manifest.cabinFrac ?? null,
    warm,
    loadModel,
    resetFrame,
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
      if (!slot || !slot.tiers[0]) return undefined
      return sculptedDriverCabin(size, baseCabin, slot.manifest)
    },
    steeringGripLocalFor(modelId, size, steerRad) {
      const slot = byId.get(modelId)
      if (!slot || !slot.tiers[0]) return null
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
      }
    },
    totalStats() {
      let draws = 0
      let solid = 0
      let triangles = 0
      let shadowDraws = 0
      for (const slot of slots) {
        draws += slot.drawsNow
        solid += slot.solidDrawsNow
        triangles += slot.trianglesNow
        shadowDraws += slot.shadowDrawsNow
      }
      return { draws, solid, triangles, shadowDraws }
    },
    unload,
  }
}
