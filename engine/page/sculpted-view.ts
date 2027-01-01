// Workbench, Car Podium, and Valet portrait display pass for 5-tier sculpted VLOD1 vehicles (#2161, #2162, #2163).
// Renders the vehicle's L0 hero GLB with the exact unified sculpted PBR shader (`SCULPTED_CAR_COLOR_WGSL`),
// dual main + planar-floor-reflection uniform/pose slots (`slots[0]` / `slots[1]`), flat role-ID debug views
// (`fs_sculpted_role*`) for `sf/valet-podium.ts` and `test/valet-portraits.mjs`, and live paint/door/lamp overrides.
// Strictly erasable TypeScript syntax (Node stripTypeScriptTypes).
import { DEPTH, FAR, NEAR } from '../probe/gpu.ts'
import type { HuskCarPose } from './husk-car.ts'
import type { HuskPaintOverride } from './husk-materials.ts'
import { createHuskGpu, type HuskWorld } from './husk-view.ts'
import { VELOCITY_FORMAT, VIS_NORMAL_FORMAT } from './march.ts'
import { LIT_WORDS, writeLitSampling, writeLitViewProj, type SourceDisplayInput, type SourceDisplayPass } from './oracle-glb.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'
import {
  SCULPTED_VERTEX_STRIDE,
  type SculptedCarDecoded,
  type SculptedDecodedBatch,
  type SculptedRigBone,
} from './sculpted-car-decode.ts'
import {
  defaultSculptedCarManifest,
  getSculptedCarManifest,
  type SculptedCarManifest,
} from './sculpted-car-manifest.ts'
import {
  fillSculptedRig,
  SCULPTED_MODEL_PARAMS_WORDS,
  SCULPTED_POSE_LAYOUT,
  SCULPTED_POSE_WORDS,
  writeSculptedModelParams,
} from './sculpted-car-rig.ts'
import { decodeSculptedGlbOffThread } from './sculpted-car-runtime.ts'
import { renderMaterials } from './sculpted-car-runtime/upload.ts'
import { SCULPTED_BINDINGS, SCULPTED_CAR_COLOR_WGSL } from './sculpted-car-shader.ts'
import { plateAtlasView } from './vehicle-plate-atlas.ts'
import { plates } from './vehicle-plates.ts'
import { SCULPTED_CRASH_META_WORDS, writeIntactCrashMeta } from './vehicle-damage-bridge.ts'
import type { Piece } from './pieces.ts'

export interface SculptedDisplaySpec {
  readonly name: string
  readonly base: string
  readonly baseSha256?: string
  readonly hi: string
  readonly hiSha256?: string
  readonly understructure?: string
  readonly understructureSha256?: string
  readonly fit?: number
}

export interface SculptedViewLoadResult {
  readonly bytes: number
  readonly triangles: number
  readonly batches: number
  readonly uploadMs: number
  readonly url: string
}

export interface SculptedView extends SourceDisplayPass {
  load(spec: SculptedDisplaySpec, current?: () => boolean): Promise<SculptedViewLoadResult>
  setDisplay(on: boolean): void
  setDoors(left: number, right: number): boolean
  setLamps(head: number, brake: number, reverse?: number): void
  setStrobes(red: number | null, blue?: number): void
  setPaint(paint: HuskPaintOverride | null): void
  setAnchor(xz: readonly [number, number] | null): void
  stats(): { draws: number; triangles: number; loaded: boolean; hiReady: boolean }
  unload(): void
}

/** The one body on the podium, to the plate register: no living thing or street car has this id. */
const PODIUM_BODY = -0x7fffffff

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

type ViewPipeKey =
  | 'solid0'
  | 'solid1'
  | 'glass0'
  | 'glass1'
  | 'solidClip'
  | 'glassClip'
  | 'aux'
  | 'role0'
  | 'role1'
  | 'roleGlass0'
  | 'roleGlass1'

interface LoadedSculptedStage {
  readonly name: string
  readonly manifest: SculptedCarManifest
  readonly rig: readonly SculptedRigBone[]
  readonly batches: readonly SculptedDecodedBatch[]
  readonly triangles: number
  readonly vertex: GPUBuffer
  readonly index: GPUBuffer
  readonly materials: GPUBuffer
  readonly modelParams: GPUBuffer
  readonly textures: readonly GPUTexture[]
  readonly views: readonly GPUTextureView[]
  readonly clamp: readonly boolean[]
  readonly groups: [GPUBindGroup[], GPUBindGroup[]]
}

function pieceForward(piece: Piece): [number, number, number] {
  const [x, y, z, w] = piece.rot
  return [1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)]
}

function resolveStageManifest(spec: SculptedDisplaySpec): SculptedCarManifest {
  const registered = getSculptedCarManifest(spec.name)
  if (registered) {
    if (typeof spec.fit === 'number' && Number.isFinite(spec.fit) && spec.fit > 0) {
      const regFit = (registered.lengthMm / 1000) / registered.authoredLengthMeters
      if (Math.abs(spec.fit - regFit) > 1e-4) {
        return { ...registered, lengthMm: Math.max(1000, Math.round(registered.authoredLengthMeters * 1000 * spec.fit)) }
      }
    }
    return registered
  }
  return defaultSculptedCarManifest(spec.name, spec.fit ?? 1)
}

export function createSculptedView(
  device: GPUDevice,
  world: () => HuskWorld,
  _tubeLights: GPUBuffer,
  initialFormat: GPUTextureFormat,
): SculptedView {
  const gpu = createHuskGpu(device)
  const F = GPUShaderStage.FRAGMENT
  const V = GPUShaderStage.VERTEX
  const drawLayout = device.createBindGroupLayout({
    label: 'sculpted-view-draw',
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
    label: 'sculpted-view-color',
    bindGroupLayouts: [drawLayout, gpu.worldLayout],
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

  const dummyCrashTex = device.createTexture({
    label: 'sculpted-view-dummy-crash',
    format: 'rgba16float',
    dimension: '3d',
    size: [1, 1, 1],
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture(
    { texture: dummyCrashTex },
    new Uint16Array(4),
    { bytesPerRow: 8, rowsPerImage: 1 },
    [1, 1, 1],
  )
  const dummyCrashView = dummyCrashTex.createView({ dimension: '3d' })

  const crashMetaCpu = new Float32Array(SCULPTED_CRASH_META_WORDS)
  writeIntactCrashMeta(crashMetaCpu, 0)
  const crashMetaBuf = device.createBuffer({
    label: 'sculpted-view-crash-meta',
    size: SCULPTED_CRASH_META_WORDS * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(crashMetaBuf, 0, crashMetaCpu)

  const slots = [0, 1].map((i) => ({
    uniform: device.createBuffer({
      label: `sculpted-view-u-${i}`,
      size: LIT_WORDS * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    }),
    pose: device.createBuffer({
      label: `sculpted-view-pose-${i}`,
      size: SCULPTED_POSE_WORDS * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    }),
    tube: null as GPUBuffer | null,
    knobs: null as GPUBuffer | null,
  }))

  let shaderModule: GPUShaderModule | null = null
  let pipesFormat: GPUTextureFormat | null = null
  const pipes: Partial<Record<ViewPipeKey, GPURenderPipeline>> = {}
  let pipeWarm: Promise<void> | null = null

  async function ensurePipelines(format: GPUTextureFormat): Promise<void> {
    if (pipesFormat === format && pipes.solid0 && pipes.solid1 && pipes.glass0 && pipes.glass1 && pipes.solidClip && pipes.glassClip && pipes.aux && pipes.role0 && pipes.role1 && pipes.roleGlass0 && pipes.roleGlass1) {
      return
    }
    if (pipeWarm) {
      await pipeWarm
      if (pipesFormat === format) return
    }
    pipeWarm = (async () => {
      if (!shaderModule) {
        shaderModule = device.createShaderModule({ label: 'sculpted-view-pbr', code: SCULPTED_CAR_COLOR_WGSL })
        const info = await shaderModule.getCompilationInfo()
        const errors = info.messages.filter((m) => m.type === 'error')
        if (errors.length) {
          throw new Error(`SculptedView shader: ${errors.map((e) => `${e.lineNum}: ${e.message}`).join(' | ')}`)
        }
      }
      const mod = shaderModule
      const blend: GPUBlendState = {
        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
      }
      const glassVelBlend: GPUBlendState = {
        color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
        alpha: { srcFactor: 'one', dstFactor: 'zero' },
      }
      const make = (
        key: ViewPipeKey,
        entryPoint: string,
        opts: { glass?: boolean; vel?: boolean; aux?: boolean; deformFrag?: boolean } = {},
      ) => {
        const targets: GPUColorTargetState[] = [
          { format: opts.aux ? VIS_NORMAL_FORMAT : format, ...(opts.glass ? { blend } : {}) },
        ]
        const glassVelGated = Boolean(opts.glass && entryPoint === 'fs_sculpted_glass_vel')
        if (opts.vel) {
          targets.push({
            format: VELOCITY_FORMAT,
            ...(glassVelGated ? { blend: glassVelBlend } : opts.glass ? { writeMask: 0 } : {}),
          })
        }
        return createRenderPipelineAsync(
          device,
          {
            label: `sculpted-view-${key}`,
            layout: colorLayout,
            vertex: {
              module: mod,
              entryPoint: 'vs_sculpted',
              buffers: [VERTEX_LAYOUT],
              constants: { SCULPTED_CRASH_DEFORM: 0 },
            },
            fragment: {
              module: mod,
              entryPoint,
              targets,
              ...(opts.deformFrag ? { constants: { SCULPTED_CRASH_DEFORM: 0 } } : {}),
            },
            primitive: { cullMode: 'none' },
            depthStencil: {
              format: DEPTH,
              depthWriteEnabled: !opts.glass && !opts.aux,
              depthCompare: opts.aux ? 'greater-equal' : 'greater',
            },
          },
          { warmPhase: 'lazy' },
        ).then((p) => {
          pipes[key] = p
        })
      }
      await Promise.all([
        make('solid0', 'fs_sculpted', { deformFrag: true }),
        make('solid1', 'fs_sculpted_vel', { vel: true, deformFrag: true }),
        make('glass0', 'fs_sculpted_glass', { glass: true, deformFrag: true }),
        make('glass1', 'fs_sculpted_glass_vel', { glass: true, vel: true, deformFrag: true }),
        make('solidClip', 'fs_sculpted_clip', { deformFrag: true }),
        make('glassClip', 'fs_sculpted_glass_clip', { glass: true, deformFrag: true }),
        make('aux', 'fs_sculpted_aux', { aux: true }),
        make('role0', 'fs_sculpted_role'),
        make('role1', 'fs_sculpted_role_vel', { vel: true }),
        make('roleGlass0', 'fs_sculpted_role_glass', { glass: true }),
        make('roleGlass1', 'fs_sculpted_role_glass_vel', { glass: true, vel: true }),
      ])
      pipesFormat = format
    })().finally(() => {
      pipeWarm = null
    })
    await pipeWarm
  }

  let loaded: LoadedSculptedStage | null = null
  let displayOn = false
  let doorFL = 0
  let doorFR = 0
  let lampHead = 0
  let lampBrake = 0
  let lampReverse = 0
  let strobeOverride: [number, number] | null = null
  let paintOverride: HuskPaintOverride | null = null
  let anchor: readonly [number, number] | null = null
  let prevOrigin: [number, number, number] | null = null
  const prevMainBones = new Float32Array(SCULPTED_POSE_LAYOUT.PREV_OFFSET)
  const words = new Float32Array(LIT_WORDS)
  const vp = new Float32Array(16)
  const prevVp = new Float32Array(16)
  const eye: [number, number, number] = [0, 0, 0]
  const prevEye: [number, number, number] = [0, 0, 0]
  const poseCpu = new Float32Array(SCULPTED_POSE_WORDS)
  const zeroSize: [number, number, number] = [0, 0, 0]
  const zeroOff: [number, number, number] = [0, 0, 0]
  const zeroPos: [number, number, number] = [0, 0, 0]
  const zeroRot: [number, number, number, number] = [0, 0, 0, 1]
  const lampTuple: [number, number, number, number] = [0, 0, 0, 1]
  const strobeTuple: [number, number] = [0, 0]

  let active: {
    slot: number
    solid: GPURenderPipeline
    glass: GPURenderPipeline
  } | null = null
  let drawnOnce = false

  function destroyLoaded(stage: LoadedSculptedStage | null): void {
    if (!stage) return
    stage.vertex.destroy()
    stage.index.destroy()
    stage.materials.destroy()
    stage.modelParams.destroy()
    for (const tex of stage.textures) tex.destroy()
  }

  function uploadDecoded(name: string, manifest: SculptedCarManifest, decoded: SculptedCarDecoded): LoadedSculptedStage {
    const prefix = `sculpted-view-${name}-`
    const alloc = (label: string, src: ArrayBuffer, usage: GPUBufferUsageFlags): GPUBuffer => {
      const size = Math.max(4, (src.byteLength + 3) & ~3)
      const buf = device.createBuffer({ label: prefix + label, usage, size, mappedAtCreation: true })
      new Uint8Array(buf.getMappedRange(), 0, src.byteLength).set(new Uint8Array(src))
      buf.unmap()
      return buf
    }
    const vertex = alloc('vbo', decoded.geo, GPUBufferUsage.VERTEX)
    const index = alloc('ibo', decoded.indices.buffer as ArrayBuffer, GPUBufferUsage.INDEX)
    const materials = alloc('materials', renderMaterials(manifest, decoded).buffer as ArrayBuffer, GPUBufferUsage.STORAGE)
    const modelParamsCpu = new Float32Array(SCULPTED_MODEL_PARAMS_WORDS)
    writeSculptedModelParams(modelParamsCpu, manifest, decoded.rig)
    const modelParams = alloc('model-params', modelParamsCpu.buffer as ArrayBuffer, GPUBufferUsage.UNIFORM)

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
        device.queue.writeTexture(
          { texture: tex, mipLevel: k },
          level as Uint8Array<ArrayBuffer>,
          { bytesPerRow: w * 4 },
          [w, h],
        )
      }
      return tex
    })
    return {
      name,
      manifest,
      rig: decoded.rig,
      batches: decoded.batches,
      triangles: decoded.info.triangles,
      vertex,
      index,
      materials,
      modelParams,
      textures,
      views: textures.map((t) => t.createView()),
      clamp: allImages.map((im) => im.clamp),
      groups: [[], []],
    }
  }

  function bindSlot(stage: LoadedSculptedStage, si: number, tubeLights: GPUBuffer, knobs: GPUBuffer): void {
    const slot = slots[si]
    if (slot.tube === tubeLights && slot.knobs === knobs && stage.groups[si].length === stage.batches.length) return
    slot.tube = tubeLights
    slot.knobs = knobs
    const white = stage.views[stage.views.length - 1]
    stage.groups[si] = stage.batches.map((b, bi) => {
      const tex = (slotIdx: number) => {
        const idx = b.tex[slotIdx]
        return idx >= 0 && idx < stage.views.length ? stage.views[idx] : white
      }
      const primaryClamp = b.plate || (b.tex[0] >= 0 && stage.clamp[b.tex[0]])
      return device.createBindGroup({
        label: `sculpted-view-bg-${si}-${bi}`,
        layout: drawLayout,
        entries: [
          { binding: SCULPTED_BINDINGS.UNIFORM, resource: { buffer: slot.uniform } },
          { binding: SCULPTED_BINDINGS.ALBEDO_TEX, resource: b.plate ? plateAtlasView(device) : tex(0) },
          { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, resource: primaryClamp ? clampSampler : repeatSampler },
          { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, resource: { buffer: tubeLights } },
          { binding: SCULPTED_BINDINGS.KNOBS, resource: { buffer: knobs } },
          { binding: SCULPTED_BINDINGS.NORMAL_TEX, resource: tex(1) },
          { binding: SCULPTED_BINDINGS.MATERIAL_TEX, resource: tex(2) },
          { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, resource: dummyCrashView },
          { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, resource: gpu.crashSampler },
          { binding: SCULPTED_BINDINGS.POSE_STORAGE, resource: { buffer: slot.pose } },
          { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, resource: { buffer: stage.materials } },
          { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, resource: tex(3) },
          { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, resource: tex(4) },
          { binding: SCULPTED_BINDINGS.SHEEN_TEX, resource: tex(5) },
          { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, resource: nearestSampler },
          { binding: SCULPTED_BINDINGS.MODEL_PARAMS, resource: { buffer: stage.modelParams } },
          { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, resource: { buffer: crashMetaBuf } },
          { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, resource: dummyCrashView },
        ],
      })
    })
  }

  async function load(spec: SculptedDisplaySpec, current = () => true): Promise<SculptedViewLoadResult> {
    const start = performance.now()
    const manifest = resolveStageManifest(spec)
    const fetchInit: RequestInit = spec.hiSha256 && !spec.hi.includes('?t=') && !spec.hi.includes('&t=')
      ? { cache: 'force-cache' }
      : { cache: 'no-store' }
    const [res] = await Promise.all([
      fetch(spec.hi, fetchInit),
      ensurePipelines(pipesFormat ?? initialFormat),
    ])
    if (!res.ok) throw new Error(`SculptedView: failed to fetch ${spec.hi} (${res.status})`)
    const bytes = await res.arrayBuffer()
    const byteLength = bytes.byteLength
    const decoded = await decodeSculptedGlbOffThread(bytes, {
      expectedSha256: spec.hiSha256 ?? null,
      materials: manifest.materials,
      rig: manifest.rig,
      display: manifest.display,
      defaultDoorOpenDegrees: manifest.door.defaultOpenDegrees,
      tierKind: 'hero',
      expectedWheelbaseMeters: manifest.wheelbaseMeters,
      plates: manifest.plates,
    })
    if (!current()) {
      return {
        bytes: byteLength,
        triangles: decoded.info.triangles,
        batches: decoded.batches.length,
        uploadMs: performance.now() - start,
        url: spec.hi,
      }
    }
    const next = uploadDecoded(spec.name, manifest, decoded)
    destroyLoaded(loaded)
    loaded = next
    drawnOnce = false
    prevOrigin = null
    doorFL = 0
    doorFR = 0
    slots[0].tube = slots[0].knobs = null
    slots[1].tube = slots[1].knobs = null
    return {
      bytes: byteLength,
      triangles: next.triangles,
      batches: next.batches.length,
      uploadMs: performance.now() - start,
      url: spec.hi,
    }
  }

  function unload(): void {
    active = null
    drawnOnce = false
    prevOrigin = null
    destroyLoaded(loaded)
    loaded = null
  }

  function prepare(input: SourceDisplayInput): boolean {
    if (!displayOn || !loaded) return false
    if (pipesFormat !== input.format) {
      void ensurePipelines(input.format)
      return false
    }
    const si = input.reflected ? 1 : 0
    const slot = slots[si]
    bindSlot(loaded, si, input.tubeLights, input.knobs)

    const v = input.view
    const ox = Math.floor(v.eye[0] / 64) * 64
    const oy = Math.floor(v.eye[1] / 64) * 64
    const oz = Math.floor(v.eye[2] / 64) * 64
    eye[0] = v.eye[0] - ox
    eye[1] = v.eye[1] - oy
    eye[2] = v.eye[2] - oz
    const aspect = input.width / input.height
    writeLitViewProj(vp, eye, v, aspect, NEAR, FAR)

    const usePrev = input.main && !input.cameraCut && input.prevView !== undefined
    if (usePrev && input.prevView) {
      const pv = input.prevView
      prevEye[0] = pv.eye[0] - ox
      prevEye[1] = pv.eye[1] - oy
      prevEye[2] = pv.eye[2] - oz
      writeLitViewProj(prevVp, prevEye, pv, input.prevAspect ?? aspect, NEAR, FAR)
    } else {
      prevVp.set(vp)
    }

    words.set(vp, 0)
    words.set(prevVp, 32)
    writeLitSampling(words, input)
    words[68] = eye[0]
    words[69] = eye[1]
    words[70] = eye[2]
    words[71] = usePrev ? 1 : 0
    words.set(input.sun, 72)
    words.set(input.sunColour, 76)
    words.set(input.ambient, 80)
    words[84] = input.clipBelowY
    words[85] = 0.35
    words[86] = 1.0
    words[87] = 0.04
    words[88] = 1
    words[89] = 1
    device.queue.writeBuffer(slot.uniform, 0, words)

    const f = input.piece ? pieceForward(input.piece) : ([1, 0, 0] as [number, number, number])
    const yaw = Math.atan2(-f[2], f[0])
    const px = anchor?.[0] ?? input.piece?.pos[0] ?? 0
    const pz = anchor?.[1] ?? input.piece?.pos[2] ?? 0
    const floor = input.floorY ?? input.piece?.pos[1] ?? 0
    zeroPos[0] = px
    zeroPos[1] = floor
    zeroPos[2] = pz
    zeroRot[0] = 0
    zeroRot[1] = Math.sin(yaw / 2)
    zeroRot[2] = 0
    zeroRot[3] = Math.cos(yaw / 2)
    lampTuple[0] = lampBrake
    lampTuple[1] = lampReverse
    lampTuple[2] = lampHead
    let carStrobe: readonly [number, number] | undefined
    if (strobeOverride !== null) {
      carStrobe = strobeOverride
    } else if (input.lampPhases !== undefined && input.piece?.strobes !== false) {
      strobeTuple[0] = (input.lampPhases & 0b0011) !== 0 ? 1 : 0
      strobeTuple[1] = (input.lampPhases & 0b1100) !== 0 ? 1 : 0
      carStrobe = strobeTuple
    }
    const carPose: HuskCarPose = {
      key: -2161,
      pos: zeroPos,
      rot: zeroRot,
      off: zeroOff,
      size: zeroSize,
      lamps: lampTuple,
      ...(carStrobe ? { strobe: carStrobe } : {}),
      partMask: 0xffffffff,
      shatteredGlass: 0,
      doorFL,
      doorFR,
      paint: paintOverride,
      hide: [],
    }
    fillSculptedRig(
      poseCpu,
      0,
      carPose,
      [ox, oy, oz],
      loaded.rig,
      loaded.manifest,
      undefined,
      0,
      { left: doorFL, right: doorFR },
      undefined,
      'hero',
    )
    const L = SCULPTED_POSE_LAYOUT
    if (loaded.manifest.plates) plates.write(poseCpu, L.PLATE_OFFSET, { key: PODIUM_BODY, plate: `podium:${loaded.manifest.id}` }, loaded.manifest.id, loaded.manifest.plates.kind)
    if (usePrev && prevOrigin) {
      const dx = prevOrigin[0] - ox
      const dy = prevOrigin[1] - oy
      const dz = prevOrigin[2] - oz
      poseCpu.set(prevMainBones, L.PREV_OFFSET)
      if (dx !== 0 || dy !== 0 || dz !== 0) {
        for (let b = 0; b < 28; b++) {
          const mOff = L.PREV_OFFSET + b * 16
          poseCpu[mOff + 12] += dx
          poseCpu[mOff + 13] += dy
          poseCpu[mOff + 14] += dz
        }
      }
    } else {
      poseCpu.copyWithin(L.PREV_OFFSET, 0, L.PREV_OFFSET)
    }
    if (input.main) {
      prevMainBones.set(poseCpu.subarray(0, L.PREV_OFFSET))
      prevOrigin = [ox, oy, oz]
    }
    device.queue.writeBuffer(slot.pose, 0, poseCpu)

    const clipped = input.clipBelowY > -1e8
    const role = input.debug === 'role'
    const solid = role
      ? (input.writeVelocity ? pipes.role1 : pipes.role0)
      : clipped
        ? pipes.solidClip
        : (input.writeVelocity ? pipes.solid1 : pipes.solid0)
    const glass = role
      ? (input.writeVelocity ? pipes.roleGlass1 : pipes.roleGlass0)
      : clipped
        ? pipes.glassClip
        : (input.writeVelocity ? pipes.glass1 : pipes.glass0)
    if (!solid || !glass) return false
    active = { slot: si, solid, glass }
    return true
  }

  function drawBatches(pass: GPURenderPassEncoder, glass: boolean, slotIdx: number): void {
    if (!loaded) return
    pass.setBindGroup(1, gpu.worldGroup(world()))
    pass.setVertexBuffer(0, loaded.vertex)
    pass.setIndexBuffer(loaded.index, 'uint32')
    const groups = loaded.groups[slotIdx]
    for (let i = 0; i < loaded.batches.length; i++) {
      const b = loaded.batches[i]
      if (b.glass !== glass || !groups[i]) continue
      pass.setBindGroup(0, groups[i])
      pass.drawIndexed(b.count, 1, b.first, 0, 0)
    }
  }

  return {
    get active() { return displayOn && loaded !== null },
    get standalone() { return displayOn },
    // Sculpted vehicles render their own wheels & brakes — keep stock voxel/HSK1 wheels hidden.
    get bodyOnly() { return false },
    load,
    setDisplay(on: boolean) {
      displayOn = on
      if (!on) active = null
    },
    setDoors(left: number, right: number) {
      if (!loaded) return false
      doorFL = Math.max(0, Math.min(Math.PI / 2, left))
      doorFR = Math.max(0, Math.min(Math.PI / 2, right))
      return true
    },
    setLamps(head: number, brake: number, reverse = 0) {
      lampHead = Math.max(0, head)
      lampBrake = Math.max(0, brake)
      lampReverse = Math.max(0, reverse)
    },
    setStrobes(red: number | null, blue = 0) {
      if (red === null) {
        strobeOverride = null
        return
      }
      strobeOverride = [
        Number.isFinite(red) ? Math.max(0, Math.min(1, red)) : 0,
        Number.isFinite(blue) ? Math.max(0, Math.min(1, blue)) : 0,
      ]
    },
    setPaint(paint: HuskPaintOverride | null) {
      paintOverride = paint
    },
    setAnchor(xz: readonly [number, number] | null) {
      anchor = xz
    },
    stats() {
      return {
        draws: loaded?.batches.length ?? 0,
        triangles: loaded?.triangles ?? 0,
        loaded: loaded !== null,
        hiReady: loaded !== null && drawnOnce,
      }
    },
    prepare,
    record(pass) {
      if (!active || !loaded) return
      pass.setPipeline(active.solid)
      drawBatches(pass, false, active.slot)
      if (active.slot === 0) drawnOnce = true
    },
    recordGlass(pass) {
      if (!active || !loaded || !loaded.batches.some((b) => b.glass)) return
      pass.setPipeline(active.glass)
      drawBatches(pass, true, active.slot)
    },
    recordAux(pass) {
      if (!loaded || !pipes.aux || !loaded.groups[0].length) return
      pass.setPipeline(pipes.aux)
      drawBatches(pass, false, 0)
    },
    unload,
  }
}
