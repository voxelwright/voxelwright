// Vehicle-agnostic WebGPU pipeline & asset manager for sculpted glTF 2.0 cars (#2162).
// All pipelines route through `pipeline-registry.ts` (`createRenderPipelineAsync`, `warmPhase: 'first5m'`).
// Zero `globalThis` state and zero vehicle-specific constants live here: multiple sculpted
// vehicles share one compiled shader module & pipeline set, differentiated purely by manifest data.
import { DEPTH } from '../probe/gpu.ts'
import { VELOCITY_FORMAT, VIS_NORMAL_FORMAT } from './march.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'
import type { createHuskGpu, HuskLoaded } from './husk-view.ts'
import type { HuskStreetInput } from './husk-street.ts'
import type { HuskPlanned } from './husk-car.ts'
import {
  decodeSculptedGlb,
  SCULPTED_VERTEX_STRIDE,
  type SculptedCarDecodeOptions,
  type SculptedCarDecoded,
  type SculptedDecodedBatch,
  type SculptedDecodedInfo,
  type SculptedRigBone,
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
  SCULPTED_POSE_WORDS,
  sculptedDriverCabin,
  sculptedDriverDoor,
  sculptedSteeringGripLocal,
  sculptedWheelKey,
  writeSculptedModelParams,
  type SculptedDriverTelemetry,
} from './sculpted-car-rig.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from './sculpted-car-shader.ts'

const INITIAL_CAR_CAP = 16
const MAX_SCULPTED_CARS = 256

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
  readonly tiers: SculptedTierMesh[]
  dynamicBuf: GPUBuffer
  dynamicCap: number
  dynamicVersion: number
  cpu: Float32Array
  shadowBuf: GPUBuffer
  shadowCap: number
  shadowGroup: GPUBindGroup
  sunCpu: Float32Array
  shadowLod: Uint8Array
  readonly history: Map<number, PoseHistory>
  readonly ordered: HuskPlanned[]
  readonly castCascades: [number[], number[]]
  nearCount: number
  totalCount: number
  casts: number
  boundLightBuf: GPUBuffer | null
  boundKnobBuf: GPUBuffer | null
  boundDynamicVersion: number
  drawsNow: number
  solidDrawsNow: number
  trianglesNow: number
  shadowDrawsNow: number
}

export interface SculptedLoadAssetResult {
  readonly loaded: HuskLoaded
  readonly secondary?: HuskLoaded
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
  warm(format: GPUTextureFormat, warmShadows?: boolean): Promise<void>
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
    expectedWheelbaseMeters: manifest.wheelbaseMeters,
  }
  const decoded = await decodeBytesOffThread(bytes, decodeOptions)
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

  const F = GPUShaderStage.FRAGMENT
  const V = GPUShaderStage.VERTEX
  const drawLayout = device.createBindGroupLayout({
    label: 'sculpted-car-draw',
    entries: [
      { binding: 0, visibility: F | V, buffer: {} },
      { binding: 1, visibility: F, texture: {} },
      { binding: 2, visibility: F, sampler: {} },
      { binding: 3, visibility: F, buffer: {} },
      { binding: 4, visibility: F, buffer: {} },
      { binding: 5, visibility: F, texture: {} },
      { binding: 8, visibility: F, texture: {} },
      { binding: 15, visibility: F | V, buffer: { type: 'read-only-storage' } },
      { binding: 16, visibility: F, buffer: { type: 'read-only-storage' } },
      { binding: 17, visibility: F, texture: {} },
      { binding: 18, visibility: F, texture: {} },
      { binding: 19, visibility: F, texture: {} },
      { binding: 20, visibility: F, sampler: {} },
      { binding: 21, visibility: F | V, buffer: {} },
    ],
  })
  const colorLayout = device.createPipelineLayout({
    label: 'sculpted-car-color',
    bindGroupLayouts: [drawLayout, gpu.worldLayout],
  })
  const shadowModelLayout = device.createBindGroupLayout({
    label: 'sculpted-car-shadow',
    entries: [{ binding: 4, visibility: V, buffer: { type: 'read-only-storage' } }],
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
      entries: [{ binding: 4, resource: { buffer } }],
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

    const dynamicBuf = createPoseBuffer(`sculpted-poses-${manifest.id}`, INITIAL_CAR_CAP)
    const shadowBuf = createPoseBuffer(`sculpted-shadow-poses-${manifest.id}`, INITIAL_CAR_CAP)
    const slot: SculptedModelSlot = {
      id: manifest.id,
      manifest,
      assets,
      modelParamsBuf,
      tiers: [],
      dynamicBuf,
      dynamicCap: INITIAL_CAR_CAP,
      dynamicVersion: 1,
      cpu: new Float32Array(INITIAL_CAR_CAP * SCULPTED_POSE_WORDS),
      shadowBuf,
      shadowCap: INITIAL_CAR_CAP,
      shadowGroup: createShadowGroup(manifest.id, shadowBuf),
      sunCpu: new Float32Array(INITIAL_CAR_CAP * SCULPTED_POSE_WORDS),
      shadowLod: new Uint8Array(INITIAL_CAR_CAP),
      history: new Map(),
      ordered: [],
      castCascades: [[], []],
      nearCount: 0,
      totalCount: 0,
      casts: 0,
      boundLightBuf: null,
      boundKnobBuf: null,
      boundDynamicVersion: -1,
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

  const pipes: Partial<Record<'solid0' | 'solid1' | 'glass0' | 'glass1' | 'aux' | 'shadow', GPURenderPipeline>> = {}
  let warmedFormat: GPUTextureFormat | null = null
  let warmInFlight: Promise<void> | null = null

  async function compileShaderModule(code: string, label: string): Promise<GPUShaderModule> {
    const module = device.createShaderModule({ label, code })
    const info = await module.getCompilationInfo()
    const errors = info.messages.filter((m) => m.type === 'error')
    if (errors.length) {
      throw new Error(`SculptedCar shader "${label}": ${errors.map((e) => `${e.lineNum}: ${e.message}`).join(' | ')}`)
    }
    return module
  }

  async function warm(format: GPUTextureFormat, warmShadows = true): Promise<void> {
    if (unloaded) return
    if (warmedFormat === format && pipes.solid0 && pipes.glass0 && pipes.aux && (!warmShadows || pipes.shadow)) return
    if (warmInFlight) return warmInFlight

    warmInFlight = (async () => {
      const [colorModule, shadowModule]: [GPUShaderModule, GPUShaderModule | null] = warmShadows
        ? await Promise.all([
          compileShaderModule(SCULPTED_CAR_COLOR_WGSL, 'sculpted-car-pbr'),
          compileShaderModule(SCULPTED_CAR_SHADOW_WGSL, 'sculpted-car-shadow'),
        ])
        : [await compileShaderModule(SCULPTED_CAR_COLOR_WGSL, 'sculpted-car-pbr'), null]
      if (unloaded) return

      const reg = (
        key: 'solid0' | 'solid1' | 'glass0' | 'glass1' | 'aux' | 'shadow',
        desc: GPURenderPipelineDescriptor,
      ) =>
        createRenderPipelineAsync(device, { ...desc, label: `sculpted-car-${key}` }, { warmPhase: 'first5m' }).then((p) => {
          if (!unloaded) pipes[key] = p
        })

      const makeColor = (glass: boolean, vel: boolean, aux = false) => {
        const blend: GPUBlendState = {
          color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        }
        const targets: GPUColorTargetState[] = [{ format: aux ? VIS_NORMAL_FORMAT : format, ...(glass ? { blend } : {}) }]
        if (vel) targets.push({ format: VELOCITY_FORMAT, ...(glass ? { writeMask: 0 } : {}) })
        const entryPoint = aux
          ? 'fs_sculpted_aux'
          : glass
            ? (vel ? 'fs_sculpted_glass_vel' : 'fs_sculpted_glass')
            : (vel ? 'fs_sculpted_vel' : 'fs_sculpted')
        const key: 'solid0' | 'solid1' | 'glass0' | 'glass1' | 'aux' = aux
          ? 'aux'
          : glass
            ? (vel ? 'glass1' : 'glass0')
            : (vel ? 'solid1' : 'solid0')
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

      const tasks: Promise<unknown>[] = [
        makeColor(false, false),
        makeColor(false, true),
        makeColor(true, false),
        makeColor(true, true),
        makeColor(false, false, true),
      ]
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
    const prefix = `sculpted-${slot.id}-${tierIdx ? 'traffic-' : ''}`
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
    return { info, rig, batches: runtimeBatches, shadowCount, model, views, clamp, timing, url }
  }

  async function loadModel(modelId: string): Promise<SculptedLoadAssetResult> {
    const slot = byId.get(modelId)
    if (!slot) throw new Error(`SculptedCar: model "${modelId}" is not active`)
    const uploadStart = performance.now()
    const nearPromise = fetchAndDecodeTier(slot.assets.near, slot.manifest, false)
    const trafficOptional = slot.assets.traffic ? slot.assets.traffic.sha256 === null && !opts.query?.get('sculptedCarTrafficUrl') : true
    const trafficPromise = slot.assets.traffic
      ? fetchAndDecodeTier(slot.assets.traffic, slot.manifest, trafficOptional)
      : Promise.resolve(null)

    const [nearData, trafficData] = await Promise.all([nearPromise, trafficPromise])
    if (unloaded) {
      const err = new Error(`SculptedCar "${modelId}" arrived after street was unloaded`)
      err.name = 'AbortError'
      throw err
    }

    // Release any previously uploaded tiers for this slot on reload.
    for (const prev of slot.tiers) gpu.destroy(prev.model)
    slot.tiers.length = 0
    slot.boundLightBuf = null
    slot.boundKnobBuf = null

    const primary = uploadTier(slot, nearData!.decoded, nearData!.fetchMs, nearData!.decodeMs, nearData!.url, 0)
    slot.tiers.push(primary)
    let secondary: SculptedTierMesh | undefined
    if (trafficData) {
      secondary = uploadTier(slot, trafficData.decoded, trafficData.fetchMs, trafficData.decodeMs, trafficData.url, 1)
      slot.tiers.push(secondary)
      primary.model.levels.push({ level: 1, triangles: secondary.info.triangles, draws: [] })
    } else if (slot.assets.traffic && !warnedTrafficFallback.has(slot.id)) {
      warnedTrafficFallback.add(slot.id)
      console.warn(`[SculptedCar] "${slot.id}": optional traffic GLB unavailable; rendering all distances with near tier`)
    }
    await device.queue.onSubmittedWorkDone()
    if (unloaded) {
      for (const t of slot.tiers) gpu.destroy(t.model)
      slot.tiers.length = 0
      const err = new Error(`SculptedCar "${modelId}" unloaded while waiting for GPU upload`)
      err.name = 'AbortError'
      throw err
    }
    return {
      loaded: primary.model,
      secondary: secondary?.model,
      bytes: primary.info.bytes,
      uploadMs: performance.now() - uploadStart,
      url: primary.url,
    }
  }

  function ensureDynamicCapacity(slot: SculptedModelSlot, count: number): number {
    let clamped = count
    if (clamped > MAX_SCULPTED_CARS) {
      if (!warnedCap.has(slot.id)) {
        warnedCap.add(slot.id)
        console.warn(`[SculptedCar] "${slot.id}": clamping visible count ${count} to capacity ${MAX_SCULPTED_CARS}`)
      }
      clamped = MAX_SCULPTED_CARS
    }
    if (clamped <= slot.dynamicCap) return clamped
    let nextCap = slot.dynamicCap
    while (nextCap < clamped) nextCap = Math.min(MAX_SCULPTED_CARS, nextCap * 2)
    const oldBuf = slot.dynamicBuf
    void device.queue.onSubmittedWorkDone().then(() => oldBuf.destroy(), () => oldBuf.destroy())
    slot.dynamicBuf = createPoseBuffer(`sculpted-poses-${slot.id}`, nextCap)
    slot.dynamicCap = nextCap
    slot.dynamicVersion++
    slot.cpu = new Float32Array(nextCap * SCULPTED_POSE_WORDS)
    return clamped
  }

  function ensureShadowCapacity(slot: SculptedModelSlot, count: number): boolean {
    if (count > MAX_SCULPTED_CARS) {
      if (!warnedShadowCap.has(slot.id)) {
        warnedShadowCap.add(slot.id)
        console.warn(`[SculptedCar] "${slot.id}": clamping shadow casters to capacity ${MAX_SCULPTED_CARS}`)
      }
      return false
    }
    if (count <= slot.shadowCap) return true
    let nextCap = slot.shadowCap
    while (nextCap < count) nextCap = Math.min(MAX_SCULPTED_CARS, nextCap * 2)
    const oldBuf = slot.shadowBuf
    void device.queue.onSubmittedWorkDone().then(() => oldBuf.destroy(), () => oldBuf.destroy())
    const nextSunCpu = new Float32Array(nextCap * SCULPTED_POSE_WORDS)
    nextSunCpu.set(slot.sunCpu)
    const nextLod = new Uint8Array(nextCap)
    nextLod.set(slot.shadowLod)
    slot.shadowBuf = createPoseBuffer(`sculpted-shadow-poses-${slot.id}`, nextCap)
    slot.shadowCap = nextCap
    slot.shadowGroup = createShadowGroup(slot.id, slot.shadowBuf)
    slot.sunCpu = nextSunCpu
    slot.shadowLod = nextLod
    return true
  }

  function bindSlot(slot: SculptedModelSlot, input: HuskStreetInput): void {
    if (
      !slot.tiers.length ||
      (slot.boundLightBuf === input.tubeLights &&
        slot.boundKnobBuf === input.knobs &&
        slot.boundDynamicVersion === slot.dynamicVersion)
    ) {
      return
    }
    slot.boundLightBuf = input.tubeLights
    slot.boundKnobBuf = input.knobs
    slot.boundDynamicVersion = slot.dynamicVersion
    for (const tier of slot.tiers) {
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
            { binding: 0, resource: { buffer: uniform } },
            texEntry(1, batch.tex[0]),
            { binding: 2, resource: albedoSampler },
            { binding: 3, resource: { buffer: input.tubeLights } },
            { binding: 4, resource: { buffer: input.knobs } },
            texEntry(5, batch.tex[2]),
            texEntry(8, batch.tex[1]),
            { binding: 15, resource: { buffer: slot.dynamicBuf } },
            { binding: 16, resource: { buffer: tier.model.frame } },
            texEntry(17, batch.tex[3]),
            texEntry(18, batch.tex[4]),
            texEntry(19, batch.tex[5]),
            { binding: 20, resource: nearestSampler },
            { binding: 21, resource: { buffer: slot.modelParamsBuf } },
          ],
        })
      }
    }
  }

  function resetFrame(): void {
    ownedWheelIds.clear()
    for (const slot of slots) {
      slot.ordered.length = 0
      slot.nearCount = 0
      slot.totalCount = 0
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
    if (!slot || !slot.tiers.length) return
    ownedWheelIds.add(sculptedWheelKey(planned.car.key))
    const hasTraffic = slot.tiers.length > 1
    const keepNear =
      !hasTraffic ||
      (heroCarKey !== undefined && planned.car.key === heroCarKey) ||
      (planned.car.key > 0 && planned.d2 < 120 * 120) ||
      (planned.level === 0 && planned.px > 1150)
    planned.level = keepNear ? 0 : 1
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
  ): SculptedModelDrawStats {
    const slot = byId.get(modelId)
    if (!slot || !slot.tiers.length) return { draws: 0, solid: 0, triangles: 0, shadowDraws: 0 }

    slot.ordered.length = 0
    slot.nearCount = 0
    slot.totalCount = shown.length
    slot.drawsNow = 0
    slot.solidDrawsNow = 0
    slot.trianglesNow = 0
    if (!shown.length) return { draws: 0, solid: 0, triangles: 0, shadowDraws: 0 }

    // Order tier 0 (near) instances contiguously ahead of tier 1 (traffic) without mutating `m.shown`.
    for (let i = 0; i < shown.length; i++) {
      if (shown[i].level === 0) {
        slot.ordered.push(shown[i])
        slot.nearCount++
      }
    }
    for (let i = 0; i < shown.length; i++) {
      if (shown[i].level !== 0) slot.ordered.push(shown[i])
    }

    slot.totalCount = ensureDynamicCapacity(slot, slot.ordered.length)
    slot.nearCount = Math.min(slot.nearCount, slot.totalCount)
    bindSlot(slot, input)

    for (let i = 0; i < slot.totalCount; i++) {
      const p = slot.ordered[i]
      const car = p.car
      const o = i * SCULPTED_POSE_WORDS
      const tier = slot.tiers[Math.min(p.level, slot.tiers.length - 1)]
      const carDriver = driver && (driver.carKey === undefined || driver.carKey === car.key) ? driver : undefined
      fillSculptedRig(slot.cpu, o, car, origin, tier.rig, slot.manifest, input.wheels, input.rain ?? 0, null, carDriver)

      let prev = slot.history.get(car.key)
      if (!prev) {
        prev = { at: -1, m: new Float32Array(256), ox: 0, oy: 0, oz: 0 }
        slot.history.set(car.key, prev)
      }
      if (!input.cameraCut && prev.at === frameNo - 1) {
        slot.cpu.set(prev.m, o + 256)
        const dx = prev.ox - origin[0]
        const dy = prev.oy - origin[1]
        const dz = prev.oz - origin[2]
        for (let j = o + 256; j < o + 512; j += 16) {
          slot.cpu[j + 12] += dx
          slot.cpu[j + 13] += dy
          slot.cpu[j + 14] += dz
        }
      } else {
        slot.cpu.copyWithin(o + 256, o, o + 256)
      }
      prev.m.set(slot.cpu.subarray(o, o + 256))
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

    // Precompute frame draw/triangle stats matching what `draw()` will issue.
    for (let tierIdx = 0; tierIdx < slot.tiers.length; tierIdx++) {
      const count = tierIdx === 0 ? slot.nearCount : slot.totalCount - slot.nearCount
      if (count <= 0) continue
      const batches = slot.tiers[tierIdx].batches
      for (let bi = 0; bi < batches.length; bi++) {
        slot.drawsNow++
        if (!batches[bi].glass) slot.solidDrawsNow++
        slot.trianglesNow += (batches[bi].count * count) / 3
      }
    }
    return {
      draws: slot.drawsNow,
      solid: slot.solidDrawsNow,
      triangles: slot.trianglesNow,
      shadowDraws: slot.shadowDrawsNow,
    }
  }

  function draw(pass: GPURenderPassEncoder, kind: 'solid' | 'glass' | 'aux'): void {
    if (unloaded || !worldGroupNow) return
    const pipeKey = kind === 'aux' ? 'aux' : kind === 'glass' ? (velocityFlag ? 'glass1' : 'glass0') : (velocityFlag ? 'solid1' : 'solid0')
    const pipe = pipes[pipeKey]
    if (!pipe) return
    const wantGlass = kind === 'glass'
    let boundPipe = false

    for (const slot of slots) {
      if (!slot.tiers.length || !slot.totalCount) continue
      for (let tierIdx = 0; tierIdx < slot.tiers.length; tierIdx++) {
        const count = tierIdx === 0 ? slot.nearCount : slot.totalCount - slot.nearCount
        if (count <= 0) continue
        const firstInstance = tierIdx === 0 ? 0 : slot.nearCount
        const tier = slot.tiers[tierIdx]
        let boundGeo = false
        for (const batch of tier.batches) {
          if (batch.glass !== wantGlass || !batch.group) continue
          if (!boundPipe) {
            pass.setPipeline(pipe)
            pass.setBindGroup(1, worldGroupNow)
            boundPipe = true
          }
          if (!boundGeo) {
            pass.setVertexBuffer(0, tier.model.vertex)
            pass.setIndexBuffer(tier.model.index, 'uint32')
            boundGeo = true
          }
          pass.setBindGroup(0, batch.group)
          pass.drawIndexed(batch.count, count, batch.first, 0, firstInstance)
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
    if (!slot || !slot.tiers.length) return
    const idx = slot.casts
    if (!ensureShadowCapacity(slot, idx + 1)) return
    const lod = Math.min(planned.level, slot.tiers.length - 1)
    slot.shadowLod[idx] = lod
    fillSculptedRig(
      slot.sunCpu,
      idx * SCULPTED_POSE_WORDS,
      planned.car,
      origin,
      slot.tiers[lod].rig,
      slot.manifest,
      wheelsNow,
      rainNow,
      null,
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
      if (!slot.tiers.length || !list.length) continue
      if (!boundPipe) {
        pass.setPipeline(pipes.shadow)
        pass.setBindGroup(0, cascadeGroup)
        boundPipe = true
      }
      pass.setBindGroup(1, slot.shadowGroup)
      let lastTier = -1
      for (let i = 0; i < list.length; i++) {
        const inst = list[i]
        const tierIdx = cascade === 1 ? slot.tiers.length - 1 : Math.min(slot.shadowLod[inst], slot.tiers.length - 1)
        const tier = slot.tiers[tierIdx]
        if (tier.shadowCount <= 0) continue
        if (tierIdx !== lastTier) {
          pass.setVertexBuffer(0, tier.model.vertex)
          pass.setIndexBuffer(tier.model.index, 'uint32')
          lastTier = tierIdx
        }
        pass.drawIndexed(tier.shadowCount, 1, 0, 0, inst)
        draws++
        slot.shadowDrawsNow++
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
      for (const tier of slot.tiers) gpu.destroy(tier.model)
      slot.tiers.length = 0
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
      if (!slot || !slot.tiers.length) return undefined
      return sculptedDriverCabin(size, baseCabin, slot.manifest)
    },
    steeringGripLocalFor(modelId, size, steerRad) {
      const slot = byId.get(modelId)
      if (!slot || !slot.tiers.length) return null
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
