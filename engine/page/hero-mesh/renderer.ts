// Hero mesh WebGPU renderer, pipeline setup, per-instance slots, and frame/shadow draw (#1500).
import { HERO_ALL_PARTS, HERO_PART_ID } from "../hero-limits.mjs"
import { DEPTH, shader } from "../../probe/gpu.ts"
import { GLOBALS_BYTES, VELOCITY_FORMAT, VIS_NORMAL_FORMAT } from "../march.ts"
import { STYLE_C } from "../style.ts"
import { LIGHTS_BYTES } from "../lights.ts"
import { TUBE_LIGHTS_BYTES } from "../tube-lights.ts"
import { WORKBENCH_KNOBS_BYTES } from "../workbench-knobs.ts"
import { LAMP_AUX_WHITE, LAMP_HEAD, LAMP_HEAD_SHIFT, LAMP_NO_BROW, LAMP_TAIL, LAMP_TAIL_SHIFT, LIVERY_BARE_MOUNTS, LIVERY_BLANK_PLATES, LIVERY_GRILLE, LIVERY_GRILLE_SHIFT, LIVERY_ON, LIVERY_SECONDARY, packLamps, packLivery, type HeroLamps, type HeroLivery } from "../hero-livery.ts"
import { SHADER_PROBE_QUERY_BYTES, type ShaderProbeGpu } from "../shader-probe.ts"
import { SKY_LUT_DIMS, type SkyLut } from "../sky-lut.ts"
import type { DynamicShadows } from "../dynamic-shadows.ts"
import { buildCrashField, CRASH_RIG_OUT_FLOATS, type CrashGridShown, crashCpuCounts, crashGridShown, crashSettings, crashSettingsRevision, hideCrashGrid, showCrashGrid, type DeformState, type DeformVec3 } from "../crash-field.ts"
import { DEVICE } from "../bay.ts"
import type { DriverDoor } from "../car-entry.ts"
import { releaseBuffer } from "../wasm.ts"
import {
  CAP_VERTEX_BYTES, CRASH_FIELD_GAP, CRASH_RIG_NONE, HERO_BODY_PANEL_MASK, HERO_INSTANCE_BYTES, HERO_SHADOW_BYTES, HERO_VIEW_BYTES, VERTEX_BYTES, align, doorFLHingeOf, driverDoorOf, heroDoorFLPivot, heroLampSources, heroOccupancyWrites, patrolPulseMask, surfaceMaskOn, wholeWhy, windscreenFritOf, hasCentrePipes,
  crashGridStale, crashRigInput, crashRigLocalOf, heroDebugMode, occupancyWrites,
  type V3, type V4, type HeroAssetInput, type HeroCrop, type HeroGet, type HeroLamp, type HeroPlane, type ShaderDebugView,
} from "./format.ts"
import { acquire, extent, uploadBuffer, volume, writeVolume, type Asset, type HeroArchetypeBytes } from "./occupancy.ts"
import { ALPINE_WHITE, OEM_MATERIALS, HAS_PAINT_MATERIAL, PAINT_MATERIAL_SHIFT, HAS_PAINT_TINT, HAS_ALBEDO_ATLAS, OPAQUE_GLASS, WRECKED, STROBES_OFF, COARSE_SKIN, CENTRE_PIPES } from "./materials.ts"
import { HERO_SHADER, HERO_SHADOW_WGSL } from "./shaders.ts"
import { buildCarvedOccupancy, capThickness, checkCrop, makeCaps, makeCarveCaps, normalizePlanes, pickAsset, type HeroHit } from "./carve.ts"
import { BURN_SLABS, HEAT_UNSEEN, HeroHeat, settleHeroHeat } from "./heat.ts"
import { surfaceUnit, writeVehicleSurface, type VehicleSurface } from '../vehicle-surface.ts'
import { VEHICLE_NEAR_FADE_START } from "../husk-materials.ts"
import { createRenderPipeline, createRenderPipelineAsync, isLoaderDismissed } from '../pipeline-registry.ts'

export interface HeroSkin {
  driverDoor?(front: number, low: V3, per: number): DriverDoor | undefined
  readonly id: number | string
  readonly generation: number
  readonly lampSources: readonly HeroLamp[]
  readonly skinParent: number | string
  readonly heat: HeroHeat
  readonly bytes: HeroArchetypeBytes
  readonly hasEngineBay: boolean
  /** True when the skin has at least one glass (`layer === 1`) draw range (#957). */
  readonly hasGlass: boolean
  pick(instance: HeroInstance, eye: V3, dir: V3, maxDistance: number): HeroHit | undefined
  /** This skin's driver-door hinge pivot in its own rest cells (`heroDoorFLHinge`); `null` without `DOOR_FL` vertices. */
  doorFLHinge?(frontZ: boolean, frontNegative: boolean): V3 | null
  release(): void
}
export interface HeroInstance {
  readonly surface?: VehicleSurface
  readonly rain?: number
  readonly skin: HeroSkin
  /** Column-major, original primary fine coordinates to world cells relative to the current view origin. */
  readonly worldMat: ArrayLike<number>
  readonly deform?: DeformState
  readonly deformScale?: number
  readonly deformOrigin?: V3
  readonly live?: HeroCrop
  /** All retained half-spaces, in chronological order. Live kinds carry every cut. */
  readonly planes?: readonly HeroPlane[]
  readonly sheetThickness?: number
  readonly ejected?: boolean
  /** The worn vehicle has an engine bay (exterior or modular sub-mesh); defaults to the mesh's own ENGINE_BAY part. */
  readonly hasEngineBay?: boolean
  readonly frontZ?: boolean
  readonly frontNegative?: boolean
  /** Custom linear RGB paint colour and coat multiplier. Unit RGB preserves the selected paint. */
  readonly paintTint?: V4
  readonly paintMaterialId?: number
  /** Per-corner emission after running, brake, indicator, and damage state. */
  readonly lampMask?: V4
  readonly glassCrack?: number
  readonly crackCenter?: V4
  readonly heatGain?: number
  /** Bit `p` shows triangles whose vertex byte 19 is part `p`. Defaults to every part. */
  readonly partMask?: number
  /** Draw GLASS in the opaque pass as dark smoked glass, never in `recordGlass` (coarse far skin, capped glass, or empty cabin). */
  readonly opaqueGlass?: boolean
  /** Coarse far skin (`hero.lod1`), which merges exterior parts and uses the livery door box instead of per-part masks. */
  readonly coarse?: boolean
  /** A cabin sub-mesh (`visibility: 'cabin'`), seen only through its parent's see-through glass (#1214). */
  readonly cabin?: boolean
  /** A burned hulk or charred car: its bolt-on strobes are dark, as its running lamps are. */
  readonly wrecked?: boolean
  /** Patrol roof lightbar and bolt-on strobes: false turns them off (e.g. parked patrol car); omitted leaves them active. */
  readonly strobes?: boolean
  /** The hero's livery; its grille and plates always apply, its second colour only while `liveryOn`. */
  readonly livery?: HeroLivery
  readonly liveryOn?: boolean
  /** The car's drawn lamp signature (`packLamps`); none draws the look every hero had before. */
  readonly lamps?: HeroLamps
  /** Front-left (driver) door swing-open angle in radians (`0` closed, #1279). */
  readonly doorFLOpen?: number
  /**
   * The exterior's driver-door hinge pivot in THIS skin's rest cells, for a cockpit sub-mesh whose `DOOR_FL` card must
   * swing on the exterior panel's own line. Used only when the skin carries `DOOR_FL` vertices; unset, the pivot comes
   * from the skin's own `DOOR_FL` bounds as it always has.
   */
  readonly doorFLHinge?: V3
}
export interface HeroView {
  /** Main camera light grid offset from this view (also used by the mirrored podium camera). */
  readonly localLightOffset?: V3
  readonly lampPhases?: number
  readonly vp: ArrayLike<number>
  /** Eye, tube anchor and current instance matrices use this same origin. */
  readonly origin?: V3
  readonly eye: V3
  readonly sun: V4
  readonly sunColour: V4
  readonly ambient: V4
  readonly tubeAnchor: V3
  readonly clipBelowY?: number
  readonly tubeLights: GPUBuffer
  readonly knobs: GPUBuffer
  /** Optional shared v0 detail atlas. The caller owns the view and its texture. */
  readonly detailAtlas?: GPUTextureView
  readonly mirrored?: boolean
  readonly sky?: {
    readonly lut: Pick<SkyLut, 'skyView' | 'skyViewSampler' | 'shBuffer'>
    readonly sun: V3
    readonly exposure: number
    readonly blend: number
  }
  readonly envProbe?: {
    readonly texture: GPUTextureView
    readonly sampler: GPUSampler
    readonly weight: number
    readonly maxMip: number
    readonly exposureScale?: number
    readonly softboxGain?: number
  }
  readonly lighting?: { readonly globals: GPUBuffer; readonly sunMap: GPUTextureView; readonly localLights: GPUBuffer; readonly reflected?: boolean }
  /** False where the frame draws no voxel GI (Style C's night fill, #1117 round 5); unset is on, as on the workbench. */
  readonly giActive?: boolean
}
export interface HeroTarget {
  readonly width: number
  readonly height: number
  readonly format: GPUTextureFormat
}
export interface HeroTemporal {
  readonly textureScale?: number
  readonly ndcJitter: readonly [number,number]
  readonly prevVP?: ArrayLike<number>
  /** Origin used by prevVP. Pose history is rebased from the previous submitted view's origin. */
  readonly previousOrigin?: V3
  readonly writeVelocity: boolean
  readonly cameraCut?: boolean
  /** Reflection and probe views cannot advance pose history. */
  readonly main: boolean
}

interface Pose {
  readonly world: Float32Array<ArrayBuffer>
  readonly origin: V3
  readonly lamps: V4
}
interface Held<T> {
  readonly value: T
  readonly exclusive: boolean
  retain(): () => void
  release(): void
}
function hold<T>(value: T, destroy: (value: T) => void): Held<T> {
  let refs = 1
  const release = () => { if (--refs === 0) destroy(value) }
  return { value, release, get exclusive() { return refs === 1 }, retain() { refs++; return release } }
}
interface Lineage {
  readonly originId: HeroSkin['id']
  readonly asset: Asset
  readonly heat: HeroHeat
  heatTexture?: { revision: number; gpu: Held<GPUTexture>; view: GPUTextureView }
}
export interface SkinState {
  readonly skin: HeroSkin
  readonly lineage: Held<Lineage>
  /** Keep just the old pose key. The parent may release its own GPU resources on split. */
  readonly parent?: HeroSkin
  live?: {
    readonly grid: HeroCrop
    readonly revision: number
    readonly scale: number
    readonly planesKey: string
    readonly gpu: Held<GPUTexture>
    readonly view: GPUTextureView
    /** Conservative rest-space AABB of cells changed from intact baseline (`null` when cropped or full-car diff). */
    readonly dirtyBounds: readonly [number, number, number, number, number, number] | null
    /** Non-planar carve metadata cached for `makeCarveCaps` (`false` / `null` when only planar Cleave or glass shatter occurred). */
    readonly hasNonPlanarCarve: boolean
    readonly carvedBytes: Uint8Array<ArrayBuffer> | null
    readonly carveMask: Uint8Array<ArrayBuffer> | null
    readonly carveBox: readonly [number, number, number, number, number, number] | null
  }
  cap?: { readonly key: string; readonly gpu: Held<GPUBuffer> | null }
  capPrefs?: { readonly thick: number; readonly backWall: boolean }
  /** Cached per-slot `objectGroup` keyed by `slot.instances` buffer + bound views to avoid per-frame `createBindGroup`. */
  objGroups?: WeakMap<GPUBuffer, { occ: GPUTextureView; heat: GPUTextureView; crash: GPUTextureView; group: GPUBindGroup }>
}
interface Draw {
  readonly asset: Asset
  readonly skin: HeroSkin
  readonly assetGroup: GPUBindGroup
  readonly objectGroup: GPUBindGroup
  readonly offset: number
  readonly cap: GPUBuffer | null
  readonly opaqueGlass: boolean
  /** True when this instance needs fragment discard (active live carve, analytic cut planes, or reflection clip plane). */
  readonly carved: boolean
  /** True when camera approaches within camera-near dither fade band (#1557): enables blue-noise stipple while keeping backface culling. */
  readonly nearFade: boolean
  readonly ejected: boolean
  readonly crashActive: boolean
  /** True when a coarse-core mesh car has detached body panels (`cullMode: 'none'` keeps primed inner steel visible). */
  readonly shellOpened: boolean
}
interface Slot {
  readonly view: GPUBuffer
  readonly instances: GPUBuffer
  viewGroup?: {
    readonly tubeLights: GPUBuffer
    readonly knobs: GPUBuffer
    readonly globals: GPUBuffer
    readonly sunMap: GPUTextureView
    readonly localLights: GPUBuffer
    readonly skyView: GPUTextureView
    readonly skySampler: GPUSampler
    readonly skySh: GPUBuffer
    readonly detailAtlas: GPUTextureView
    readonly envTex: GPUTextureView
    readonly envSampler: GPUSampler
    readonly group: GPUBindGroup
  }
}

export interface HeroFrame {
  readonly count: number
  /** What this frame's record calls have drawn so far: draw calls, triangles, and Early-Z solid vs carved split (#957, #1141). */
  readonly drawn: { calls: number; triangles: number; solidCalls: number; carvedCalls: number }
  recordOpaque(pass: GPURenderPassEncoder): void
  /**
   * See-through panes, last in the pass that drew the scene behind them (#1155). Each range draws twice with hardware
   * blending, a multiply by its transmittance and an add of its reflection, so no copy of the scene and no pass of its
   * own. `side` 1 draws the far-side panes, 2 the near-side ones, 0 both.
   */
  recordGlass(pass: GPURenderPassEncoder, skins?: ReadonlySet<HeroSkin>, side?: 0 | 1 | 2): void
  /** Attach surfaceAux with load/store and the final depth attachment as read-only. */
  recordAux(pass: GPURenderPassEncoder): void
  /** Attach a scratch rgba16float colour target, with no depth attachment. */
  recordProbe(pass: GPURenderPassEncoder, query: ShaderProbeGpu, finalDepth: GPUTextureView,
    scissor: readonly [number,number,number,number]): void
  /** Call immediately after queue.submit. Only a main frame advances history. */
  submitted(): void
  /** Return this frame slot when an encoded frame is abandoned. */
  discard(): void
}

export interface HeroShadowCaster {
  readonly skin: HeroSkin
  /** Column-major, original primary fine coordinates to absolute world cells. */
  readonly worldMat: ArrayLike<number>
  readonly deform?: DeformState
  readonly deformScale?: number
  readonly deformOrigin?: V3
  readonly frontZ?: boolean
  readonly frontNegative?: boolean
  readonly doorFLOpen?: number
  /** As `HeroInstance.doorFLHinge`. */
  readonly doorFLHinge?: V3
  readonly partMask?: number
  readonly ejected?: boolean
  readonly planes?: readonly HeroPlane[]
  readonly live?: HeroCrop
  readonly sheetThickness?: number
  readonly hasEngineBay?: boolean
}

export interface HeroShadowStats {
  readonly casters: number
  readonly draws: number
  readonly solidDraws: number
  readonly carvedDraws: number
}

export interface HeroWarmOptions {
  /** Which velocity target mode to prewarm (`'colour'` when TAA off, `'colourVel'` when TAA on, `'both'` default). */
  readonly velocityMode?: 'colour' | 'colourVel' | 'both'
  /** Prewarm `aux` normal/roughness pass pipelines (`false` when aux pass is inactive, e.g. `min` tier). */
  readonly aux?: boolean
  /** Prewarm Podium floor reflection (`mirrored: true`) pipelines (`false` outside Podium). */
  readonly mirrored?: boolean
  /** Prewarm `detailAtlas: true` (surface mask) pipelines (`false` when surface masks are disabled). */
  readonly detailAtlas?: boolean
  /** Prewarm clipped/carved glass and cut-surface (`cap: true`) pipelines eagerly during boot. */
  readonly damageEager?: boolean
  /** Run non-essential background secondary prewarm loop (`merged`, unused variants); defaults to `!isWebKitBrowser`. */
  readonly backgroundSecondary?: boolean
}

export interface HeroRenderer {
  loadSkin(id: HeroSkin['id'], generation: number, input: HeroAssetInput): Promise<HeroSkin>
  forkSkin(parent: HeroSkin, id: HeroSkin['id'], generation: number): HeroSkin
  releaseSkin(id: HeroSkin['id'], generation: number): void
  /** Retained as a no-op under coarse 10 cm occupancy (#1141: zero pre-warmed 3D textures on intact cars). */
  warmLive(skin: HeroSkin, kinds: ArrayLike<number>): void
  /** How cars' live occupancy textures were written, and why each whole one was (`heroOccupancyWrites`): read by the play gate. */
  occupancyWrites(): ReturnType<typeof heroOccupancyWrites>
  prepare(view: HeroView, target: HeroTarget, temporal: HeroTemporal, instances: readonly HeroInstance[],
    debug?: ShaderDebugView): HeroFrame
  /** Queues HMS1 poly-mesh directional shadow casters (LOD1 when intact, full skin when crumpled/damaged/carved, #1141). */
  castShadows(shadows: DynamicShadows, casters: readonly HeroShadowCaster[]): boolean
  /** Records depth-only mesh shadow draws into the active cascade pass. */
  recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1): void
  /** Last frame's dynamic mesh shadow telemetry (casters and solid vs carved draws). */
  shadowStats(): HeroShadowStats
  /** Prewarms active-mode beauty/aux/mirrored/detailAtlas pipelines (including damage/glass) sequentially when display mode changes (tier, TAA, or Podium toggle, #1573). */
  warmMode?(opts: Pick<HeroWarmOptions, 'velocityMode' | 'aux' | 'mirrored' | 'detailAtlas'>): Promise<void>
  /** Resolves once all queued core, secondary, and `warmMode` hero pipelines have finished compiling (#1611). */
  whenWarm?(): Promise<void>
  /** Exercises already-compiled hero `colourVel` / `colour` beauty pipelines for `format` on hidden warmup targets (#1658, #1924). */
  warmDraw?(
    encoder: GPUCommandEncoder,
    ctx: {
      readonly colorView: GPUTextureView
      readonly velocityView: GPUTextureView
      readonly depthView: GPUTextureView
      readonly deferDestroy: (resource: { destroy(): void }) => void
    },
    format: GPUTextureFormat,
  ): boolean
  destroy(): void
}

const vStage = () => GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
const fStage = () => GPUShaderStage.FRAGMENT
const uniform = (binding: number, minBindingSize: number, visibility: GPUShaderStageFlags, hasDynamicOffset = false): GPUBindGroupLayoutEntry =>
  ({ binding, visibility, buffer: { type: 'uniform', minBindingSize, hasDynamicOffset } })
const tex = (binding: number, sampleType: GPUTextureSampleType, viewDimension: GPUTextureViewDimension = '2d', visibility = fStage()): GPUBindGroupLayoutEntry =>
  ({ binding, visibility, texture: { sampleType, viewDimension } })
const meshLayout: GPUVertexBufferLayout[] = [
  { arrayStride: VERTEX_BYTES, attributes: [
    { shaderLocation: 0, offset: 0, format: 'float16x4' },
    { shaderLocation: 1, offset: 8, format: 'snorm16x2' },
    { shaderLocation: 2, offset: 12, format: 'unorm16x2' },
    { shaderLocation: 3, offset: 16, format: 'uint8x4' },
  ] },
  { arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 4, offset: 0, format: 'float32x4' }] },
]
/** A skin drawn whole reads its chart rectangle a vertex (`Asset.vertexCharts`) instead of a range (#957). */
const mergedLayout: GPUVertexBufferLayout[] = [meshLayout[0], { arrayStride: 16, stepMode: 'vertex', attributes: [{ shaderLocation: 4, offset: 0, format: 'float32x4' }] }]
const capLayout: GPUVertexBufferLayout[] = [{ arrayStride: CAP_VERTEX_BYTES, attributes: [
  { shaderLocation: 0, offset: 0, format: 'float32x3' },
  { shaderLocation: 1, offset: 12, format: 'float32x3' },
  { shaderLocation: 2, offset: 24, format: 'float32x3' },
] }]
type PassKind = 'colour' | 'colourVel' | 'aux' | 'probe'
/** 0 unblended, 1 the pane's multiply by its transmittance, 2 the add of its reflection (#1155). */
type GlassStage = 0 | 1 | 2
/**
 * See-through glass as src0 + src1 * dst in two blended draws (#1155). Dual-source blending would do it in one, but
 * WebGPU allows it only with a single colour target, and the overlay pass carries TAA's velocity beside the colour.
 * Alpha keeps coverage over the target's: dst.a * (1 - coverage), then + coverage.
 */
export const GLASS_BLEND: Readonly<Record<1 | 2, GPUBlendState>> = {
  1: { color: { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'src-alpha', operation: 'add' } },
  2: { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' } },
}

// ── Depth-only mesh shadow caster pipelines (#1141) ──────────────────────────────────────────────────────────────────
// Made once a device and shared by the loader's warmup and every renderer (#1878): a `med` day compiled all three in
// play, the first time `dynShadows` drew a hero car. The warmup allocates no buffer or texture.

interface HeroShadowSetup {
  readonly cascadeLayout: GPUBindGroupLayout
  readonly objLayout: GPUBindGroupLayout
  readonly solid: GPURenderPipelineDescriptor
  readonly carved: GPURenderPipelineDescriptor
  readonly cap: GPURenderPipelineDescriptor
}
interface HeroShadowPipelines {
  readonly cascadeLayout: GPUBindGroupLayout
  readonly objLayout: GPUBindGroupLayout
  readonly solidPipe: GPURenderPipeline
  readonly carvedPipe: GPURenderPipeline
  readonly capPipe: GPURenderPipeline
}
const heroShadowSetups = new WeakMap<GPUDevice, HeroShadowSetup>()
const heroShadowWarms = new WeakMap<GPUDevice, Promise<void>>()
const heroShadowMade = new WeakMap<GPUDevice, HeroShadowPipelines>()

function heroShadowSetupFor(device: GPUDevice): HeroShadowSetup {
  let setup = heroShadowSetups.get(device)
  if (setup) return setup
  const cascadeLayout = device.createBindGroupLayout({
    label: 'hero-shadow-cascade-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform', minBindingSize: 16 } },
    ],
  })
  const objLayout = device.createBindGroupLayout({
    label: 'hero-shadow-obj-bgl',
    entries: [
      uniform(0, HERO_SHADOW_BYTES, vStage(), true),
      tex(1, 'float', '3d', GPUShaderStage.VERTEX),
      { binding: 2, visibility: GPUShaderStage.VERTEX, sampler: { type: 'filtering' } },
      tex(3, 'uint', '3d', fStage()),
    ],
  })
  const layout = device.createPipelineLayout({ label: 'hero-shadow-layout', bindGroupLayouts: [cascadeLayout, objLayout] })
  const module = device.createShaderModule({ label: 'hero-shadow', code: HERO_SHADOW_WGSL })
  const depthStencil: GPUDepthStencilState = {
    format: 'depth32float',
    depthWriteEnabled: true,
    depthCompare: 'less',
    depthBias: 1,
    depthBiasSlopeScale: 1.5,
  }
  const meshBuffers: GPUVertexBufferLayout[] = [meshLayout[0]]
  const primitive: GPUPrimitiveState = { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'none' }
  setup = {
    cascadeLayout,
    objLayout,
    solid: {
      label: 'hero-shadow-solid', layout, primitive, depthStencil,
      vertex: { module, entryPoint: 'vs_shadow_solid', buffers: meshBuffers },
    },
    carved: {
      label: 'hero-shadow-carved', layout, primitive, depthStencil,
      vertex: { module, entryPoint: 'vs_shadow_carved', buffers: meshBuffers },
      fragment: { module, entryPoint: 'fs_shadow_carved', targets: [] },
    },
    cap: {
      label: 'hero-shadow-cap', layout, primitive, depthStencil,
      vertex: { module, entryPoint: 'vs_shadow_cap', buffers: capLayout },
    },
  }
  heroShadowSetups.set(device, setup)
  return setup
}

/** Compiles the three hero shadow pipelines behind the loader. A failure is forgotten, so the next call builds again. */
export function warmHeroShadowPipelines(device: GPUDevice): Promise<void> {
  if (heroShadowMade.has(device)) return Promise.resolve()
  const inFlight = heroShadowWarms.get(device)
  if (inFlight) return inFlight
  const { cascadeLayout, objLayout, solid, carved, cap } = heroShadowSetupFor(device)
  const warming = Promise.all([
    createRenderPipelineAsync(device, solid, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, carved, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, cap, { warmPhase: 'first5m' }),
  ]).then(([solidPipe, carvedPipe, capPipe]) => {
    heroShadowMade.set(device, { cascadeLayout, objLayout, solidPipe, carvedPipe, capPipe })
  })
  heroShadowWarms.set(device, warming)
  void warming.catch(() => { if (heroShadowWarms.get(device) === warming) heroShadowWarms.delete(device) })
  return warming
}

/**
 * The pipelines a shadow draw uses now, or `null` while the warmup is compiling them. A device that was never warmed
 * (`dynShadows` turned on in play, a tool page) or whose warmup failed compiles them here, synchronously.
 */
function heroShadowPipelinesForDraw(device: GPUDevice): HeroShadowPipelines | null {
  const made = heroShadowMade.get(device)
  if (made) return made
  if (heroShadowWarms.has(device)) return null
  const { cascadeLayout, objLayout, solid, carved, cap } = heroShadowSetupFor(device)
  const compiled: HeroShadowPipelines = {
    cascadeLayout,
    objLayout,
    solidPipe: createRenderPipeline(device, solid, { warmPhase: 'first5m', allowSync: true }),
    carvedPipe: createRenderPipeline(device, carved, { warmPhase: 'first5m', allowSync: true }),
    capPipe: createRenderPipeline(device, cap, { warmPhase: 'first5m', allowSync: true }),
  }
  heroShadowMade.set(device, compiled)
  return compiled
}

export async function createHeroRenderer(
  device: GPUDevice,
  get: HeroGet = fetch,
  warmFormat?: GPUTextureFormat,
  warmOpts?: HeroWarmOptions,
): Promise<HeroRenderer> {
  const module = await shader(device,'hero-mesh',HERO_SHADER)
  const viewLayout = device.createBindGroupLayout({ label: 'hero-view', entries: [
    uniform(0,HERO_VIEW_BYTES,vStage()), uniform(1,TUBE_LIGHTS_BYTES,fStage()), uniform(2,WORKBENCH_KNOBS_BYTES,fStage()),
    uniform(3,GLOBALS_BYTES,fStage()), tex(4,'unfilterable-float','2d-array'), uniform(5,LIGHTS_BYTES,fStage()),
    tex(6,'float'), { binding: 7, visibility: fStage(), sampler: { type: 'filtering' } },
    uniform(8,SKY_LUT_DIMS.shBytes,fStage()), tex(9,'float'),
    tex(10,'float','cube'), { binding: 11, visibility: fStage(), sampler: { type: 'filtering' } },
  ] })
  const assetLayout = device.createBindGroupLayout({ label: 'hero-asset', entries: [
    tex(0,'float'), { binding: 1, visibility: fStage(), sampler: { type: 'filtering' } }, tex(3,'float'),
  ] })
  const objectLayout = device.createBindGroupLayout({ label: 'hero-object', entries: [
    uniform(0,HERO_INSTANCE_BYTES,vStage(),true), tex(1,'uint','3d'), tex(2,'unfilterable-float','3d'),
    tex(3,'float','3d',GPUShaderStage.VERTEX), { binding: 4, visibility: GPUShaderStage.VERTEX, sampler: { type: 'filtering' } },
  ] })
  const probeLayout = device.createBindGroupLayout({ label: 'hero-probe', entries: [
    uniform(0,SHADER_PROBE_QUERY_BYTES,fStage()), { binding: 1, visibility: fStage(), buffer: { type: 'storage' } }, tex(2,'depth'),
  ] })
  const beautyLayout = device.createPipelineLayout({ bindGroupLayouts: [viewLayout,assetLayout,objectLayout] })
  const probePipeLayout = device.createPipelineLayout({ bindGroupLayouts: [viewLayout,assetLayout,objectLayout,probeLayout] })
  const pipes = new Map<string,GPURenderPipeline>()
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear', mipmapFilter: 'linear' })
  const empty = [1,1,1] as const
  const dummyOcc = volume(device,empty,'r8uint',[0])
  const dummyHeat = volume(device,empty,'r8unorm',[0])
  const dummyScene = device.createTexture({ label: 'hero-no-sky', size: [1,1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  // WebGPU zero-initializes the fallback, including its alpha.
  const dummyDetail = device.createTexture({ label: 'hero-no-detail', size: [1,1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummyDetailView = dummyDetail.createView()
  const dummyOccView = dummyOcc.createView(), dummyHeatView = dummyHeat.createView(), dummySceneView = dummyScene.createView()
  // Every undamaged vehicle shares one zero texel; a crashed one has its own grid, shared by its sub-meshes and LOD.
  const dummyCrash = device.createTexture({ label: 'hero-no-crash', size: [1,1,1], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummyCrashView = dummyCrash.createView()
  const crashSampler = device.createSampler({ label: 'hero-crash', minFilter: 'linear', magFilter: 'linear' })
  interface CrashEntry { readonly revision: number; readonly repairEpoch: number; readonly settings: number; readonly gpu: Held<GPUTexture> | null; readonly view: GPUTextureView | null; readonly dims: readonly [number, number, number] | null; readonly texel: number
    /** The rig read from the same grid (`CRASH_RIG_OUT_FLOATS`), in the field's cells, shared by every skin of the car. */
    readonly rig: Float32Array<ArrayBuffer> | null
    /** A rig input was given to this build (asked once: a refused field or a core with no rig is not asked again). */
    readonly rigAsked: boolean
    /** The rig input that build used, kept for the next build of this state when its skin brings none. */
    readonly rigIn: Float32Array | null; used: number
    /** The main frame it was built on (`CRASH_FIELD_GAP`). */
    readonly built: number
    /** The copy of this grid the CPU reads (`showCrashGrid`), so dropping it never hides another renderer's. */
    readonly cpu: CrashGridShown | null }
  const crashGrids = new Map<DeformState,CrashEntry>()
  let crashFrame = 0
  /** Main views prepared (`HeroTemporal.main`): the clock `CRASH_FIELD_GAP` and the slabs ahead (`pumpWarm`) go by. */
  let mainFrame = 0
  /** State rebuilt during `castShadows` this frame so beauty + shadow passes share one 1-car rebuild budget (#1147). */
  let shadowRebuiltState: DeformState | null = null
  /** Its blows changed since its build, which was under `CRASH_FIELD_GAP` main frames ago: its next build waits (#958).
   * A repair (`repairEpoch` changed) bypasses the delay so the first hit after repair stays synchronized on CPU and GPU. */
  const crashGridWaits = (entry: CrashEntry, state: DeformState, settings: number, rig: Float32Array | null) =>
    entry.revision !== state.revision && entry.repairEpoch === (state.repairEpoch ?? 0) && entry.settings === settings && (entry.rigAsked || !rig) && mainFrame - entry.built < CRASH_FIELD_GAP
  /** The state's grid, rebuilt in the core only when its impacts or the settings change. */
  // `rig` is the drawing skin's rig input in the field's cells: a grid first built for a skin with no front parts (the
  // engine bay) builds again for the first one that has them, so the exterior always gets its rigid kidneys and hood.
  function crashGridFor(state: DeformState | undefined, rig: Float32Array | null, allowRebuild = true): CrashEntry | undefined {
    if (!state || !state.impactCount) return undefined
    let entry = crashGrids.get(state)
    const settingsRevision = crashSettingsRevision()
    const repEpoch = state.repairEpoch ?? 0
    if ((!entry || (crashGridStale(entry, state.revision, settingsRevision, rig) && !crashGridWaits(entry, state, settingsRevision, rig))) && allowRebuild) {
      const rigIn = crashRigInput(rig, entry?.rigIn)
      const built = buildCrashField(state,crashSettings().halfRes,rigIn)
      let gpu: Held<GPUTexture> | null = null
      let view: GPUTextureView | null = null
      let dims: readonly [number, number, number] | null = null
      let texel = 0
      let rigOut: Float32Array<ArrayBuffer> | null = null
      let cpu: CrashGridShown | null = null
      if (built) {
        dims = [built.dims[0], built.dims[1], built.dims[2]]
        const canReuse = entry?.gpu && entry.dims
          && entry.dims[0] === dims[0] && entry.dims[1] === dims[1] && entry.dims[2] === dims[2]
        if (canReuse) {
          gpu = entry!.gpu
          view = entry!.view
        } else {
          const texture = device.createTexture({ label: 'hero-crash-field', size: built.dims, dimension: '3d', format: 'rgba16float',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
          gpu = hold(texture,t => t.destroy())
          view = texture.createView()
          entry?.gpu?.release()
        }
        // `built.view` lives in the core's memory: upload (and keep the CPU's copy) before anything else calls the core.
        device.queue.writeTexture({ texture: gpu!.value }, built.view, { bytesPerRow: built.dims[0]*8, rowsPerImage: built.dims[1] }, built.dims)
        texel = built.texel
        rigOut = built.rig
        cpu = showCrashGrid(state, built)
      } else if (entry?.gpu && entry.repairEpoch === repEpoch) {
        // Preserve the last valid deformation when a subsequent rebuild is refused so accumulated damage never disappears.
        gpu = entry.gpu
        view = entry.view
        dims = entry.dims
        texel = entry.texel
        rigOut = entry.rig
        cpu = entry.cpu
      } else {
        entry?.gpu?.release()
        hideCrashGrid(state, entry?.cpu ?? null)
      }
      entry = { revision: state.revision, repairEpoch: repEpoch, settings: settingsRevision, gpu, view, dims, texel, rig: rigOut,
        rigAsked: !!rigIn, rigIn, used: crashFrame, built: mainFrame, cpu }
      crashGrids.set(state,entry)
    }
    if (!entry) return undefined
    entry.used = crashFrame
    // A grid the core refused leaves the mesh in its rest pose (legacy 6-dent fallback retired in #1147). So does one
    // from before a repair or reframe whose rebuild waits for the budget: it no longer fits (#1296).
    return entry.gpu && entry.repairEpoch === repEpoch ? entry : undefined
  }
  function forgetCrashGrids(all: boolean) {
    const keepFrames = DEVICE === 'phone' ? 180 : 600
    for (const [state, entry] of crashGrids) {
      if (!all && crashFrame - entry.used < keepFrames) continue
      entry.gpu?.release()
      crashGrids.delete(state)
      hideCrashGrid(state, entry.cpu)
    }
  }
  const dummyGlobals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const dummyLights = device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
  const dummySun = device.createTexture({ size: [1,1], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummySkySh = device.createBuffer({ size: SKY_LUT_DIMS.shBytes, usage: GPUBufferUsage.UNIFORM })
  const dummySunView = dummySun.createView({ dimension: '2d-array' })
  const dummyEnvProbe = device.createTexture({ label: 'hero-no-env-probe', size: [1,1,6], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
  const dummyEnvProbeView = dummyEnvProbe.createView({ dimension: 'cube' })
  const stride = align(HERO_INSTANCE_BYTES,device.limits.minUniformBufferOffsetAlignment)
  const shadowStride = align(HERO_SHADOW_BYTES,device.limits.minUniformBufferOffsetAlignment)
  const shadowStrideFloats = shadowStride / 4
  const freeSlots: Slot[] = []
  const pending = new Map<HeroSkin['id'], { generation: number; release(): void }>()
  const skins = new Map<HeroSkin['id'],SkinState>()
  const activeFrames = new Set<() => void>()
  let history = new Map<HeroSkin,Pose>()
  let dead = false

  // Lazily created depth-only mesh shadow caster pipelines & buffers (#1141).
  interface HeroShadowGpu extends HeroShadowPipelines {
    readonly selBufs: readonly [GPUBuffer, GPUBuffer]
  }
  interface HeroShadowDraw {
    readonly asset: Asset
    readonly objGroup: GPUBindGroup
    readonly offset: number
    readonly carved: boolean
    readonly cap: GPUBuffer | null
    readonly mask: number
  }
  let shadowGpu: HeroShadowGpu | null = null
  let shadowCascadeCache: { uniform: GPUBuffer; groups: readonly [GPUBindGroup, GPUBindGroup] } | null = null
  let shadowUniformBuf: GPUBuffer | null = null
  let shadowUniformCap = 0
  let shadowWordsBuf = new ArrayBuffer(Math.max(1, shadowStride))
  let shadowWordsF32 = new Float32Array(shadowWordsBuf)
  let shadowWordsU32 = new Uint32Array(shadowWordsBuf)
  const shadowSelData = new Float32Array(4)
  const shadowSelU32 = new Uint32Array(shadowSelData.buffer)
  const shadowDraws: HeroShadowDraw[] = []
  let shadowRetained: (() => void)[] = []
  const releaseShadowRetained = (batch: (() => void)[]) => {
    for (let i = 0; i < batch.length; i++) batch[i]()
  }
  const shadowObjGroups = new WeakMap<SkinState, { buf: GPUBuffer; occ: GPUTextureView; crash: GPUTextureView; group: GPUBindGroup }>()
  let shadowCasterCount = 0
  let shadowDrawCount = 0
  let shadowSolidDrawCount = 0
  let shadowCarvedDrawCount = 0

  /** `null` while the loader's warmup is still compiling: that frame draws no hero shadow rather than compile them twice. */
  function ensureShadowGpu(): HeroShadowGpu | null {
    if (shadowGpu) return shadowGpu
    const pipelines = heroShadowPipelinesForDraw(device)
    if (!pipelines) return null
    const selBufs: readonly [GPUBuffer, GPUBuffer] = [
      device.createBuffer({ label: 'hero-shadow-sel-0', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      device.createBuffer({ label: 'hero-shadow-sel-1', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
    ]
    shadowGpu = { ...pipelines, selBufs }
    return shadowGpu
  }

  function shadowCascadeGroups(sg: HeroShadowGpu, shadows: DynamicShadows): readonly [GPUBindGroup, GPUBindGroup] {
    if (shadowCascadeCache && shadowCascadeCache.uniform === shadows.uniformBuffer) return shadowCascadeCache.groups
    const groups: readonly [GPUBindGroup, GPUBindGroup] = [0, 1].map((c) => device.createBindGroup({
      label: `hero-shadow-cascade-${c}`,
      layout: sg.cascadeLayout,
      entries: [
        { binding: 0, resource: { buffer: shadows.uniformBuffer } },
        { binding: 1, resource: { buffer: sg.selBufs[c] } },
      ],
    })) as unknown as readonly [GPUBindGroup, GPUBindGroup]
    shadowCascadeCache = { uniform: shadows.uniformBuffer, groups }
    return groups
  }

  function shadowObjectGroupFor(sg: HeroShadowGpu, state: SkinState, buf: GPUBuffer, occ: GPUTextureView, crash: GPUTextureView): GPUBindGroup {
    const cached = shadowObjGroups.get(state)
    if (cached && cached.buf === buf && cached.occ === occ && cached.crash === crash) return cached.group
    const group = device.createBindGroup({
      label: 'hero-shadow-obj-bg',
      layout: sg.objLayout,
      entries: [
        { binding: 0, resource: { buffer: buf, size: HERO_SHADOW_BYTES } },
        { binding: 1, resource: crash },
        { binding: 2, resource: crashSampler },
        { binding: 3, resource: occ },
      ],
    })
    shadowObjGroups.set(state, { buf, occ, crash, group })
    return group
  }

  function syncSkinLive(state: SkinState, asset: Asset, live: HeroCrop, allPlanes: readonly HeroPlane[], occScaleVal: number) {
    const priorLive = state.live
    checkCrop(live,asset.size)
    if (priorLive && priorLive.revision > live.revision) throw new Error('Stale hero occupancy revision')
    const sameLayout = priorLive && priorLive.grid.origin.every((n,i) => n === live.origin[i])
      && priorLive.grid.size.every((n,i) => n === live.size[i])
    const planesKey = allPlanes.length
      ? allPlanes.map(p => `${p[0]},${p[1]},${p[2]},${p[3]}`).join(';')
      : ''
    const sameScale = priorLive ? Math.abs(priorLive.scale - occScaleVal) < 1e-6 : false
    const samePlanes = priorLive ? priorLive.planesKey === planesKey : false
    if (!sameLayout || priorLive.revision !== live.revision || !sameScale || !samePlanes) {
      const validContents = live.kinds.length === extent(device,live.size)
      const dirty = live.dirty
      if (!validContents || (dirty && dirty.low.some((n,i) => !Number.isSafeInteger(n) || n < 0
        || !Number.isSafeInteger(dirty.size[i]) || dirty.size[i] <= 0 || n+dirty.size[i] > live.size[i]))) {
        throw new RangeError('Invalid hero occupancy update')
      }
      const fullUnchangedLayout = live.origin[0] === 0 && live.origin[1] === 0 && live.origin[2] === 0
        && live.size[0] === asset.gridSize[0] && live.size[1] === asset.gridSize[1] && live.size[2] === asset.gridSize[2]
        && Math.abs(occScaleVal - 1 / (asset.gridPer || 1)) < 1e-4
      const invOcc = 1 / (occScaleVal || 1)
      const boxBounds = (b: { readonly low: V3; readonly size: V3 }): readonly [number, number, number, number, number, number] => [
        (b.low[0] + live.origin[0]) * invOcc,
        (b.low[1] + live.origin[1]) * invOcc,
        (b.low[2] + live.origin[2]) * invOcc,
        (b.low[0] + b.size[0] + live.origin[0]) * invOcc,
        (b.low[1] + b.size[1] + live.origin[1]) * invOcc,
        (b.low[2] + b.size[2] + live.origin[2]) * invOcc,
      ]
      const carved = buildCarvedOccupancy(live, asset, occScaleVal, allPlanes)
      const carvedBytes = carved.bytes
      if (sameLayout) {
        const box = sameScale && samePlanes && priorLive.revision+1 === live.revision ? dirty : undefined
        // Expand dirty upload by 1 cell so crater-rim tags (`2u` + face mask) on neighboring intact cells upload too.
        const uploadBox = box
          ? {
            low: [Math.max(0, box.low[0] - 1), Math.max(0, box.low[1] - 1), Math.max(0, box.low[2] - 1)] as V3,
            size: [
              Math.min(live.size[0], box.low[0] + box.size[0] + 1) - Math.max(0, box.low[0] - 1),
              Math.min(live.size[1], box.low[1] + box.size[1] + 1) - Math.max(0, box.low[1] - 1),
              Math.min(live.size[2], box.low[2] + box.size[2] + 1) - Math.max(0, box.low[2] - 1),
            ] as V3,
          }
          : undefined
        writeVolume(device,priorLive.gpu.value,live.size,carvedBytes,uploadBox,true)
        occupancyWrites[uploadBox ? 'box' : 'whole']++
        if (!uploadBox) { wholeWhy.skipped++; wholeWhy.mostCells = Math.max(wholeWhy.mostCells,live.kinds.length) }
        const prevB = priorLive.dirtyBounds
        const nextB = uploadBox ? boxBounds(uploadBox) : null
        const dirtyBounds = prevB && nextB && fullUnchangedLayout
          ? [
            Math.min(prevB[0], nextB[0]), Math.min(prevB[1], nextB[1]), Math.min(prevB[2], nextB[2]),
            Math.max(prevB[3], nextB[3]), Math.max(prevB[4], nextB[4]), Math.max(prevB[5], nextB[5]),
          ] as const
          : null
        state.live = {
          grid: live, revision: live.revision, scale: occScaleVal, planesKey, gpu: priorLive.gpu, view: priorLive.view, dirtyBounds,
          hasNonPlanarCarve: carved.hasNonPlanarCarve,
          carvedBytes: carved.hasNonPlanarCarve ? carvedBytes : null,
          carveMask: carved.carveMask,
          carveBox: carved.carveBox,
        }
        releaseBuffer(priorLive.carvedBytes?.buffer)
        releaseBuffer(priorLive.carveMask?.buffer)
        if (!carved.hasNonPlanarCarve) releaseBuffer(carvedBytes.buffer)
      } else {
        const texture = volume(device,live.size,'r8uint',carvedBytes,true)
        occupancyWrites.whole++
        wholeWhy[priorLive ? 'layout' : 'cold']++
        wholeWhy.mostCells = Math.max(wholeWhy.mostCells,live.kinds.length)
        priorLive?.gpu.release()
        releaseBuffer(priorLive?.carvedBytes?.buffer)
        releaseBuffer(priorLive?.carveMask?.buffer)
        const initBox = dirty
          ? {
            low: [Math.max(0, dirty.low[0] - 1), Math.max(0, dirty.low[1] - 1), Math.max(0, dirty.low[2] - 1)] as V3,
            size: [
              Math.min(live.size[0], dirty.low[0] + dirty.size[0] + 1) - Math.max(0, dirty.low[0] - 1),
              Math.min(live.size[1], dirty.low[1] + dirty.size[1] + 1) - Math.max(0, dirty.low[1] - 1),
              Math.min(live.size[2], dirty.low[2] + dirty.size[2] + 1) - Math.max(0, dirty.low[2] - 1),
            ] as V3,
          }
          : undefined
        const dirtyBounds = !priorLive && fullUnchangedLayout && initBox && live.base !== undefined ? boxBounds(initBox) : null
        state.live = {
          grid: live, revision: live.revision, scale: occScaleVal, planesKey, gpu: hold(texture,t => t.destroy()), view: texture.createView(), dirtyBounds,
          hasNonPlanarCarve: carved.hasNonPlanarCarve,
          carvedBytes: carved.hasNonPlanarCarve ? carvedBytes : null,
          carveMask: carved.carveMask,
          carveBox: carved.carveBox,
        }
        if (!carved.hasNonPlanarCarve) releaseBuffer(carvedBytes.buffer)
      }
    }
  }

  function ensureSkinCap(
    state: SkinState,
    asset: Asset,
    allPlanes: readonly HeroPlane[],
    live: HeroCrop | undefined,
    occScaleVal: number,
    partMask: number,
    thick: number,
    backWall: boolean,
  ): Held<GPUBuffer> | null {
    const hasCarveCaps = Boolean(live && state.live?.hasNonPlanarCarve)
    if (allPlanes.length === 0 && !hasCarveCaps) {
      if (state.cap?.gpu) { state.cap.gpu.release(); state.cap = undefined }
      return null
    }
    const liveTag = hasCarveCaps ? `${state.live!.revision}:${live!.origin.join(',')}:${live!.size.join(',')}:${occScaleVal}` : ''
    const capKey = JSON.stringify([allPlanes, thick, backWall, partMask, liveTag])
    if (state.cap?.key !== capKey) {
      const planeData = allPlanes.length ? makeCaps(asset.mesh, allPlanes, thick, backWall, partMask) : null
      const carveData = hasCarveCaps && state.live?.carveMask && state.live.carvedBytes && state.live.carveBox
        ? makeCarveCaps(asset, state.live.carveMask, state.live.carvedBytes, state.live.carveBox, live!, occScaleVal, allPlanes, thick, backWall, partMask)
        : null
      let data: Float32Array<ArrayBuffer>
      if (planeData && planeData.length && carveData && carveData.length) {
        data = new Float32Array(planeData.length + carveData.length)
        data.set(planeData, 0)
        data.set(carveData, planeData.length)
      } else {
        data = (planeData && planeData.length ? planeData : carveData) ?? new Float32Array()
      }
      const cap = data.length ? hold(uploadBuffer(device, 'hero-cut-strip', data, GPUBufferUsage.VERTEX), b => b.destroy()) : null
      releaseBuffer(planeData?.buffer)
      releaseBuffer(carveData?.buffer)
      releaseBuffer(data.buffer)
      state.cap?.gpu?.release()
      state.cap = { key: capKey, gpu: cap }
    }
    return state.cap?.gpu ?? null
  }

  function requireAlive() {
    if (dead) throw new Error('Hero renderer is destroyed')
  }
  function pipeDescriptor(
    kind: PassKind,
    format: GPUTextureFormat,
    mirrored: boolean,
    cap: boolean,
    debug: ShaderDebugView,
    sceneLighting: boolean,
    side: number,
    detailAtlas: boolean,
    merged = false,
    solid = false,
    cullMode: GPUCullMode = 'none',
    glassStage: GlassStage = 0,
  ): { key: string; desc: GPURenderPipelineDescriptor } {
    const useSolid = solid && kind !== 'probe' && !cap
    const effSide = useSolid ? 0 : side
    const stage: GlassStage = kind === 'colour' || kind === 'colourVel' ? glassStage : 0
    const key = `${kind}/${format}/${mirrored}/${cap}/${debug}/${sceneLighting}/${effSide}/${detailAtlas}${merged ? '/merged' : ''}${useSolid ? `/solid/${cullMode}` : ''}${stage ? `/glass${stage}` : ''}`
    const targets: GPUColorTargetState[] = [{ format, writeMask: kind === 'probe' ? 0 : GPUColorWrite.ALL, ...(stage ? { blend: GLASS_BLEND[stage] } : {}) }]
    // The multiply leaves motion to the add, which writes the pane's own (#1155).
    if (kind === 'colourVel') targets.push({ format: VELOCITY_FORMAT, ...(stage === 1 ? { writeMask: 0 } : {}) })
    const entryPoint = useSolid
      ? (kind === 'colourVel' ? 'colourVelSolid' : kind === 'aux' ? 'auxSolid' : 'colourSolid')
      : kind
    const fragConstants: Record<string, number> = {
      CAP: Number(cap),
      DETAIL_ATLAS: Number(detailAtlas),
      ...(useSolid ? {} : { PANE_SIDE: side }),
      ...(kind !== 'aux' ? { SCENE_LIGHTING: Number(sceneLighting) } : {}),
      ...(kind === 'colour' || kind === 'colourVel' ? { DEBUG: heroDebugMode(debug) } : {}),
      ...(stage ? { GLASS_STAGE: stage } : {}),
    }
    return {
      key,
      desc: {
        label: `hero-${key}`, layout: kind === 'probe' ? probePipeLayout : beautyLayout,
        vertex: { module, entryPoint: cap ? 'capVertex' : 'meshVertex', buffers: cap ? capLayout : merged ? mergedLayout : meshLayout,
          constants: { PREVIOUS: Number(kind === 'colourVel' || kind === 'probe') } },
        fragment: { module, entryPoint, targets, constants: fragConstants },
        primitive: { topology: 'triangle-list', frontFace: mirrored ? 'cw' : 'ccw', cullMode: useSolid ? cullMode : 'none' },
        // The multiply only tests depth; the add passes exactly where it did (the depth is unchanged between them) and
        // lays the pane's. A pane at the depth already there fails both, never only the multiply (#1155).
        depthStencil: kind === 'probe' ? undefined : {
          format: DEPTH, depthWriteEnabled: kind !== 'aux' && stage !== 1,
          depthCompare: kind === 'aux' ? 'equal' : 'greater',
        },
      },
    }
  }
  function pipe(
    kind: PassKind,
    format: GPUTextureFormat,
    mirrored: boolean,
    cap: boolean,
    debug: ShaderDebugView,
    sceneLighting: boolean,
    side: number,
    detailAtlas: boolean,
    solid = false,
    cullMode: GPUCullMode = 'none',
    glassStage: GlassStage = 0,
  ) {
    const { key, desc } = pipeDescriptor(kind, format, mirrored, cap, debug, sceneLighting, side, detailAtlas, false, solid, cullMode, glassStage)
    let pipeline = pipes.get(key)
    if (pipeline) return pipeline
    pipeline = createRenderPipeline(device, desc, { warmPhase: 'first5m', allowSync: true })
    pipes.set(key,pipeline)
    return pipeline
  }
  /** The whole-skin pipeline only once it is compiled (rule 11): until then a skin keeps its range draws. */
  function mergedPipe(
    kind: PassKind,
    format: GPUTextureFormat,
    mirrored: boolean,
    debug: ShaderDebugView,
    sceneLighting: boolean,
    detailAtlas: boolean,
    solid = false,
    cullMode: GPUCullMode = 'none',
  ) {
    return pipes.get(pipeDescriptor(kind, format, mirrored, false, debug, sceneLighting, 0, detailAtlas, true, solid, cullMode).key)
  }
  // Pre-compile scene-lighting pipeline variants sequentially (max 1 in-flight, paced across rAF + delay in browsers)
  // instead of dumping 24 `createRenderPipelineAsync` calls into `Promise.all`, which starved WebKit's serial Metal
  // work queue for 7-8 seconds on iPhone when the first hero car loaded (#903).
  // A skin can be damaged as soon as it arrives. Its first frame needs both intact and clipped glass (#1457).
  const inBrowser = typeof requestAnimationFrame === 'function'
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent ?? '') : ''
  const isWebKitBrowser = inBrowser && (/AppleWebKit/i.test(ua) && !/(?:Chrome|Chromium|Edg|OPR|Firefox)\//i.test(ua))
  const warmDelayMs = isWebKitBrowser ? 50 : inBrowser ? 16 : 0
  const yieldWarm = (): Promise<void> => new Promise<void>((resolve) => {
    if (!inBrowser) { resolve(); return }
    requestAnimationFrame(() => {
      if (warmDelayMs > 0) setTimeout(resolve, warmDelayMs)
      else resolve()
    })
  })
  type Variant = readonly [PassKind, GPUTextureFormat, boolean, boolean, number, boolean, boolean?, boolean?, GPUCullMode?, GlassStage?]
  const compileVariant = async ([kind, format, mirrored, cap, side, detailAtlas, merged, solid, cullMode, glassStage]: Variant, isSecondary = false) => {
    if (dead) return
    const { key, desc } = pipeDescriptor(kind, format, mirrored, cap, 'beauty', true, side, detailAtlas, merged, solid, cullMode, glassStage)
    if (pipes.has(key)) return
    try {
      const compiled = isSecondary
        ? await createRenderPipelineAsync(device, desc, { warmPhase: 'idle' })
        : await createRenderPipelineAsync(device, desc, { warmPhase: 'first5m' })
      if (!dead && !pipes.has(key)) pipes.set(key, compiled)
    } catch {
      // Ignore prewarm failures; synchronous fallback in `pipe()` handles unsupported/mocked variants.
    }
  }
  // Street cars can draw with or without a velocity attachment while temporal rendering starts or changes.
  // A miss in pipe() can hold the GPU process for seconds even when the call returns immediately (#1457).
  // On WebKit Metal, every cold `createRenderPipelineAsync` on the 147 KB hero shader blocks the serial
  // `WebGPU work queue` (and synchronous `prepareForDisplay()`) for 1.5-2.5 s (#1573), so only prewarm the
  // active velocity/aux/podium variants and never spam 40+ unused secondary compiles during gameplay.
  const velocityMode = warmOpts?.velocityMode ?? 'both'
  const warmAux = warmOpts?.aux ?? true
  const warmMirrored = warmOpts?.mirrored ?? true
  const warmDetail = warmOpts?.detailAtlas ?? true
  const warmDamage = warmOpts?.damageEager ?? true
  const warmSecondary = warmOpts?.backgroundSecondary ?? !isWebKitBrowser
  const streetVariants = (kind: 'colour' | 'colourVel', format: GPUTextureFormat, includeDamage: boolean, detail = false): readonly Variant[] => [
    [kind, format, false, false, 0, detail, false, true, 'back'],
    [kind, format, false, false, 0, detail, false, true, 'none'],
    [kind, format, false, false, 0, detail], // mixed single-sided and liner triangles, or a clipped body
    // Both sides of a pane take a multiply and an add. Intact panes use hardware culling, clipped ones PANE_SIDE.
    [kind, format, false, false, 0, detail, false, true, 'front', 1],
    [kind, format, false, false, 0, detail, false, true, 'front', 2],
    [kind, format, false, false, 0, detail, false, true, 'back', 1],
    [kind, format, false, false, 0, detail, false, true, 'back', 2],
    ...(includeDamage ? ([
      [kind, format, false, false, 1, detail, false, false, 'none', 1],
      [kind, format, false, false, 1, detail, false, false, 'none', 2],
      [kind, format, false, false, 2, detail, false, false, 'none', 1],
      [kind, format, false, false, 2, detail, false, false, 'none', 2],
    ] as readonly Variant[]) : []),
  ]
  const auxVariants = (includeDamage: boolean, detail = false): readonly Variant[] => [
    ['aux', VIS_NORMAL_FORMAT, false, false, 0, detail, false, true, 'back'],
    ['aux', VIS_NORMAL_FORMAT, false, false, 0, detail, false, true, 'none'],
    ['aux', VIS_NORMAL_FORMAT, false, false, 0, detail],
    ...(includeDamage && !detail ? ([['aux', VIS_NORMAL_FORMAT, false, true, 0, false] as Variant]) : []),
  ]
  const mirroredVariants = (format: GPUTextureFormat, withDetail: boolean): readonly Variant[] => [
    ['colour', format, true, false, 0, false],
    ['colour', format, true, false, 1, false, false, false, 'none', 1],
    ['colour', format, true, false, 1, false, false, false, 'none', 2],
    ['colour', format, true, false, 2, false, false, false, 'none', 1],
    ['colour', format, true, false, 2, false, false, false, 'none', 2],
    ...(withDetail ? ([
      ['colour', format, true, false, 0, true],
      ['colour', format, true, false, 1, true, false, false, 'none', 1],
      ['colour', format, true, false, 1, true, false, false, 'none', 2],
      ['colour', format, true, false, 2, true, false, false, 'none', 1],
      ['colour', format, true, false, 2, true, false, false, 'none', 2],
    ] as readonly Variant[]) : []),
    ['colour', format, true, true, 0, false],
    // The podium reflection's mirrored glass.
    ['colour', format, true, false, 0, false, false, true, 'front', 1],
    ['colour', format, true, false, 0, false, false, true, 'front', 2],
    ['colour', format, true, false, 0, false, false, true, 'back', 1],
    ['colour', format, true, false, 0, false, false, true, 'back', 2],
  ]
  const coreVariants: readonly Variant[] = warmFormat
    ? [
        ...(velocityMode === 'colour' || velocityMode === 'both' ? streetVariants('colour', warmFormat, warmDamage, false) : []),
        ...(velocityMode === 'colourVel' || velocityMode === 'both' ? streetVariants('colourVel', warmFormat, warmDamage, false) : []),
        ...(warmAux ? auxVariants(warmDamage, false) : []),
        // A cut through the body can expose a cross-section on the first damaged frame.
        ...(warmDamage ? ([
          ...(velocityMode === 'colourVel' || velocityMode === 'both' ? [['colourVel', warmFormat, false, true, 0, false] as Variant] : []),
          ...(velocityMode === 'colour' || velocityMode === 'both' ? [['colour', warmFormat, false, true, 0, false] as Variant] : []),
        ] as readonly Variant[]) : []),
        // When backgroundSecondary is disabled (WebKit), still warm active detailAtlas/mirrored variants if active so
        // surface-masked cars on Mac/iPad Safari and Podium boots never hit synchronous `pipe()` compiles (#1573).
        ...(!warmSecondary && warmDetail ? [
          ...(velocityMode === 'colour' || velocityMode === 'both' ? streetVariants('colour', warmFormat, warmDamage, true) : []),
          ...(velocityMode === 'colourVel' || velocityMode === 'both' ? streetVariants('colourVel', warmFormat, warmDamage, true) : []),
          ...(warmAux ? auxVariants(false, true) : []),
        ] : []),
        ...(!warmSecondary && warmMirrored ? mirroredVariants(warmFormat, warmDetail) : []),
      ]
    : []
  const secondaryVariants: readonly Variant[] = warmFormat && warmSecondary
    ? [
        // Far cars already have range draws while mergedPipe waits for the one-draw version (#957).
        ...(velocityMode === 'colour' || velocityMode === 'both' ? [['colour', warmFormat, false, false, 0, false, true, true, 'back'] as Variant] : []),
        ...(warmAux ? [['aux', VIS_NORMAL_FORMAT, false, false, 0, false, true, true, 'back'] as Variant] : []),
        ...(velocityMode === 'colourVel' || velocityMode === 'both' ? [['colourVel', warmFormat, false, false, 0, false, true, true, 'back'] as Variant] : []),
        ...(warmDetail ? ([
          ...(velocityMode === 'colourVel' || velocityMode === 'both' ? [['colourVel', warmFormat, false, false, 0, true, true, true, 'back'] as Variant] : []),
          ...(warmAux ? [['aux', VIS_NORMAL_FORMAT, false, false, 0, true, true, true, 'back'] as Variant] : []),
          ...(velocityMode === 'colour' || velocityMode === 'both' ? [['colour', warmFormat, false, false, 0, true, true, true, 'back'] as Variant] : []),
        ] as readonly Variant[]) : []),
        // Carved merged variants for damaged far LOD1 skins (#957, #1141).
        ...(velocityMode === 'colourVel' || velocityMode === 'both' ? [['colourVel', warmFormat, false, false, 0, false, true] as Variant] : []),
        ...(warmAux ? [['aux', VIS_NORMAL_FORMAT, false, false, 0, false, true] as Variant] : []),
        ...(velocityMode === 'colour' || velocityMode === 'both' ? [['colour', warmFormat, false, false, 0, false, true] as Variant] : []),
        ...(warmDetail ? ([
          ...(velocityMode === 'colourVel' || velocityMode === 'both' ? ([
            ['colourVel', warmFormat, false, false, 0, true, true],
            ['colourVel', warmFormat, false, false, 0, true, false, true, 'back'],
            ['colourVel', warmFormat, false, false, 0, true, false, true, 'none'],
            ['colourVel', warmFormat, false, false, 0, true],
            ['colourVel', warmFormat, false, false, 1, true, false, false, 'none', 1],
            ['colourVel', warmFormat, false, false, 1, true, false, false, 'none', 2],
            ['colourVel', warmFormat, false, false, 2, true, false, false, 'none', 1],
            ['colourVel', warmFormat, false, false, 2, true, false, false, 'none', 2],
          ] as readonly Variant[]) : []),
          ...(warmAux ? ([
            ['aux', VIS_NORMAL_FORMAT, false, false, 0, true, true],
            ['aux', VIS_NORMAL_FORMAT, false, false, 0, true],
          ] as readonly Variant[]) : []),
          ...(velocityMode === 'colour' || velocityMode === 'both' ? ([
            ['colour', warmFormat, false, false, 0, true, true],
            ['colour', warmFormat, false, false, 0, true],
            ['colour', warmFormat, false, false, 1, true, false, false, 'none', 1],
            ['colour', warmFormat, false, false, 1, true, false, false, 'none', 2],
            ['colour', warmFormat, false, false, 2, true, false, false, 'none', 1],
            ['colour', warmFormat, false, false, 2, true, false, false, 'none', 2],
          ] as readonly Variant[]) : []),
        ] as readonly Variant[]) : []),
        ...(warmMirrored ? mirroredVariants(warmFormat, warmDetail) : []),
      ]
    : []
  let warmCoreReady: Promise<void> = Promise.resolve()
  let warmReady: Promise<void> = Promise.resolve()
  let warmChain: Promise<void> = Promise.resolve()
  const runWarmList = (list: readonly Variant[], isSecondary = false): Promise<void> => {
    if (!warmFormat || typeof device.createRenderPipelineAsync !== 'function' || !list.length) return Promise.resolve()
    const next = warmChain.then(async () => {
      for (let i = 0; i < list.length; i++) {
        if (dead) return
        await compileVariant(list[i], isSecondary)
        // Skip artificial rAF + delayMs sleeps while behind the opaque boot loader so fleet mesh warmup
        // finishes rapidly while keeping max 1 hero pipeline in-flight at a time (#1796).
        if (inBrowser && i + 1 < list.length && !dead && (isSecondary || isLoaderDismissed(device))) {
          await yieldWarm()
        }
      }
    })
    warmChain = next.catch(() => {})
    return next
  }
  if (warmFormat && typeof device.createRenderPipelineAsync === 'function') {
    let resolveCore!: () => void
    warmCoreReady = new Promise<void>((r) => { resolveCore = r })
    warmReady = runWarmList(coreVariants, false)
      .finally(() => { resolveCore() })
      .then(() => secondaryVariants.length ? (inBrowser ? yieldWarm() : Promise.resolve()).then(() => runWarmList(secondaryVariants, true)) : undefined)
  }
  const warmGate = inBrowser ? warmCoreReady : warmReady
  // Persistent per-asset bind-group cache (keyed by the current `surfaceMaskOn` flag)
  // so steady-state hero draws avoid per-frame `createView()` + `createBindGroup()` churn.
  const cachedAssetGroups = new WeakMap<Asset, { maskOn: boolean; group: GPUBindGroup }>()
  /** `Asset.vertexCharts`, made once: each vertex takes its range's chart; a vertex two charts claim keeps range draws. */
  function vertexChartsOf(asset: Asset): GPUBuffer | null {
    if (asset.vertexCharts !== undefined) return asset.vertexCharts
    const { mesh, draws, rects } = asset
    const count = mesh.vertices.byteLength / VERTEX_BYTES
    const out = new Float32Array(count * 4), claimed = new Uint8Array(count)
    const index = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
    for (let k = 0; k < draws.length; k++) {
      const { first, count: n } = draws[k]
      const u = rects[k*4], v = rects[k*4+1], w = rects[k*4+2], h = rects[k*4+3]
      for (let i = first; i < first + n; i++) {
        const at = index.getUint16(i * 2, true) * 4
        if (claimed[at >> 2]) {
          if (out[at] !== u || out[at+1] !== v || out[at+2] !== w || out[at+3] !== h) return asset.vertexCharts = null
          continue
        }
        claimed[at >> 2] = 1
        out[at] = u; out[at+1] = v; out[at+2] = w; out[at+3] = h
      }
    }
    const buffer = device.createBuffer({ label: 'hero-vertex-charts', size: out.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(buffer, 0, out)
    return asset.vertexCharts = buffer
  }
  function assetGroup(asset: Asset) {
    const rec = cachedAssetGroups.get(asset)
    if (rec && rec.maskOn === surfaceMaskOn) return rec.group
    const atlasView = (asset.atlasView ??= asset.atlas.createView())
    const maskView = surfaceMaskOn && asset.surfaceMask ? (asset.surfaceMaskView ??= asset.surfaceMask.createView()) : dummyDetailView
    const group = device.createBindGroup({ layout: assetLayout, entries: [
      { binding: 0, resource: atlasView }, { binding: 1, resource: sampler },
      // No mask (sub-meshes, the LOD1, older bakes, a failed load, or switched off): the shared zero texel, whose
      // alpha keeps the coarse layers.
      { binding: 3, resource: maskView },
    ] })
    cachedAssetGroups.set(asset, { maskOn: surfaceMaskOn, group })
    return group
  }
  function objectGroupFor(state: SkinState, slotBuf: GPUBuffer, occ: GPUTextureView, heat: GPUTextureView, crash: GPUTextureView): GPUBindGroup {
    let map = state.objGroups
    if (!map) { map = new WeakMap(); state.objGroups = map }
    const cached = map.get(slotBuf)
    if (cached && cached.occ === occ && cached.heat === heat && cached.crash === crash) return cached.group
    const group = device.createBindGroup({ layout: objectLayout, entries: [
      { binding: 0, resource: { buffer: slotBuf, size: HERO_INSTANCE_BYTES } },
      { binding: 1, resource: occ },
      { binding: 2, resource: heat },
      { binding: 3, resource: crash },
      { binding: 4, resource: crashSampler },
    ] })
    map.set(slotBuf, { occ, heat, crash, group })
    return group
  }
  const viewWordsScratch = new Float32Array(HERO_VIEW_BYTES / 4)
  let instWordsBuf = new ArrayBuffer(Math.max(1, stride))
  let instWordsF32 = new Float32Array(instWordsBuf)
  let instWordsI32 = new Int32Array(instWordsBuf)
  let instWordsU32 = new Uint32Array(instWordsBuf)
  const EMPTY_PLANES: readonly HeroPlane[] = []
  const ZERO_V3_LOCAL: V3 = [0, 0, 0]
  const ZERO_V4_LOCAL: V4 = [0, 0, 0, 0]
  const ONE_V4_LOCAL: V4 = [1, 1, 1, 1]

  function dropSkin(state: SkinState) {
    if (skins.get(state.skin.id) !== state) return
    skins.delete(state.skin.id)
    state.live?.gpu.release()
    releaseBuffer(state.live?.carvedBytes?.buffer)
    releaseBuffer(state.live?.carveMask?.buffer)
    state.cap?.gpu?.release()
    state.lineage.release()
  }
  function register(id: HeroSkin['id'], generation: number, lineage: Held<Lineage>, parent?: HeroSkin): HeroSkin {
    const old = skins.get(id)
    if (old) dropSkin(old)
    const asset = lineage.value.asset
    const skin: HeroSkin = { id, generation, skinParent: lineage.value.originId, heat: lineage.value.heat,
      driverDoor: (front, low, per) => driverDoorOf(asset.mesh, asset.size, front, low, per),
      get lampSources() { return asset.lampSources ??= heroLampSources(asset.mesh, asset.size[2]/2) },
      doorFLHinge: (frontZ, frontNegative) => doorFLHingeOf(asset.mesh, asset.size, frontZ, frontNegative),
      bytes: lineage.value.asset.bytes, hasEngineBay: lineage.value.asset.mesh.hasEngineBay, hasGlass: asset.draws.some((r) => r.layer === 1), pick: (instance, eye, dir, max) => { const s = requireSkin(skin); return pickAsset(s.lineage.value.asset, instance, eye, dir, max, s.live) }, release: () => dropSkin(state) }
    const state: SkinState = { skin, lineage, parent }
    skins.set(id,state)
    return skin
  }
  function requireSkin(skin: HeroSkin): SkinState {
    const state = skins.get(skin.id)
    if (!state || state.skin !== skin) throw new Error('Hero skin generation is no longer active')
    return state
  }
  function destroySlot(slot: Slot) { slot.view.destroy(); slot.instances.destroy() }
  function destroy() {
    if (dead) return
    dead = true
    for (const entry of pending.values()) entry.release()
    pending.clear()
    for (const state of skins.values()) dropSkin(state)
    for (const release of activeFrames) release()
    for (const slot of freeSlots) destroySlot(slot)
    freeSlots.length = 0
    pipes.clear()
    history.clear()
    forgetCrashGrids(true)
    if (shadowGpu) {
      shadowGpu.selBufs[0].destroy()
      shadowGpu.selBufs[1].destroy()
      shadowGpu = null
    }
    shadowCascadeCache = null
    shadowUniformBuf?.destroy(); shadowUniformBuf = null; shadowUniformCap = 0
    shadowDraws.length = 0
    if (shadowRetained.length) { releaseShadowRetained(shadowRetained); shadowRetained = [] }
    dummyOcc.destroy(); dummyHeat.destroy(); dummyScene.destroy(); dummyDetail.destroy(); dummyCrash.destroy()
    dummyGlobals.destroy(); dummySun.destroy(); dummyLights.destroy(); dummySkySh.destroy(); dummyEnvProbe.destroy()
  }
  void device.lost.then(destroy)

  return {
    async loadSkin(id,generation,input) {
      requireAlive()
      // Acquire before releasing an older request so a same-hash update coalesces.
      const request = { ...acquire(device,input,get), generation }
      pending.get(id)?.release()
      pending.set(id,request)
      try {
        const [asset] = await Promise.all([request.loaded, warmGate])
        if (pending.get(id) !== request || dead) throw new Error('Hero skin generation superseded')
        const wantRest = input.baseline.restSize ?? input.baseline.size
        if (asset.size.some((n,i) => n !== wantRest[i])) throw new Error('Hero baseline extent differs for the same hash')
        // Shrink lineage heatGrid to coarse 10 cm resolution (61x smaller than 2.5 cm fine; small synthetic tests keep scale 1).
        const heatScale = Math.max(1, Math.round(asset.gridPer), asset.size[0] > 100 ? Math.max(1, Math.round(asset.size[0] / 50)) : 1)
        const lineage = hold<Lineage>({ originId: id, asset, heat: new HeroHeat(asset.size, heatScale) }, value => {
          value.heatTexture?.gpu.release()
          value.heat.release()
          request.release()
        })
        return register(id,generation,lineage)
      } catch (error) {
        request.release()
        throw new Error(`Hero ${id} generation ${generation} (${input.descriptor.sha256}): ${String(error)}`, { cause: error })
      } finally {
        if (pending.get(id) === request) pending.delete(id)
      }
    },
    forkSkin(parent,id,generation) {
      requireAlive()
      const { lineage } = requireSkin(parent)
      lineage.retain()
      pending.get(id)?.release()
      pending.delete(id)
      return register(id,generation,lineage,parent)
    },
    releaseSkin(id,generation) {
      const loading = pending.get(id)
      if (loading?.generation === generation) {
        pending.delete(id)
        loading.release()
      }
      const state = skins.get(id)
      if (state?.skin.generation === generation) dropSkin(state)
    },
    occupancyWrites: heroOccupancyWrites,
    warmLive() {
      // No-op (#1141): coarse 10 cm occupancy (~15 KiB) is uploaded on demand only when a car is carved.
    },
    prepare(view,target,temporal,instances,debug = 'beauty') {
      requireAlive()
      if (view.vp.length !== 16 || (temporal.prevVP && temporal.prevVP.length !== 16)) throw new RangeError('Hero view requires 4x4 projection matrices')
      const required = Math.max(1,instances.length)*stride
      const i = freeSlots.findIndex(s => s.instances.size >= required)
      const slot = i >= 0 ? freeSlots.splice(i,1)[0] : {
        view: device.createBuffer({ label: 'hero-view-uniforms', size: HERO_VIEW_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
        instances: device.createBuffer({ label: 'hero-instance-uniforms', size: required, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      }
      const releases: (() => void)[] = []
      const poses = new Map<HeroSkin,Pose>()
      const draws: Draw[] = []
      let ended = false
      const release = () => {
        activeFrames.delete(release)
        for (const drop of releases.splice(0)) drop()
        if (dead || (DEVICE === 'phone' && freeSlots.length >= 8)) destroySlot(slot)
        else freeSlots.push(slot)
      }
      activeFrames.add(release)
      const origin = view.origin ?? ZERO_V3_LOCAL
      const viewWords = viewWordsScratch
      viewWords.set(view.vp,0)
      viewWords.set(temporal.prevVP ?? view.vp,16)
      viewWords[32] = temporal.ndcJitter[0]; viewWords[33] = temporal.ndcJitter[1]; viewWords[34] = temporal.textureScale ?? 1; viewWords[35] = 0
      viewWords[36] = view.eye[0]; viewWords[37] = view.eye[1]; viewWords[38] = view.eye[2]; viewWords[39] = view.sky?.blend ?? 0
      viewWords[40] = view.sun[0]; viewWords[41] = view.sun[1]; viewWords[42] = view.sun[2]; viewWords[43] = view.sun[3]
      viewWords[44] = view.sunColour[0]; viewWords[45] = view.sunColour[1]; viewWords[46] = view.sunColour[2]; viewWords[47] = view.sunColour[3]
      viewWords[48] = view.ambient[0]; viewWords[49] = view.ambient[1]; viewWords[50] = view.ambient[2]; viewWords[51] = view.ambient[3]
      viewWords[52] = view.tubeAnchor[0]; viewWords[53] = view.tubeAnchor[1]; viewWords[54] = view.tubeAnchor[2]; viewWords[55] = view.clipBelowY ?? -1e9
      if (view.sky) {
        viewWords[56] = view.sky.sun[0]; viewWords[57] = view.sky.sun[1]; viewWords[58] = view.sky.sun[2]; viewWords[59] = view.sky.exposure
      } else {
        viewWords[56] = 1; viewWords[57] = 0; viewWords[58] = 0; viewWords[59] = 0
      }
      if (view.envProbe) {
        viewWords[60] = view.envProbe.weight; viewWords[61] = view.envProbe.maxMip; viewWords[62] = view.envProbe.exposureScale ?? 1; viewWords[63] = view.envProbe.softboxGain ?? 1
      } else {
        viewWords[60] = 0; viewWords[61] = 4; viewWords[62] = 1; viewWords[63] = 1
      }
      const llo = view.localLightOffset ?? ZERO_V3_LOCAL
      viewWords[64] = llo[0]; viewWords[65] = llo[1]; viewWords[66] = llo[2]; viewWords[67] = view.lampPhases ?? patrolPulseMask(0)
      if (STYLE_C) { viewWords[68] = view.giActive === false ? 0 : 1; viewWords[69] = 0; viewWords[70] = 0; viewWords[71] = 0 }
      device.queue.writeBuffer(slot.view,0,viewWords)
      const vGlobals = view.lighting?.globals ?? dummyGlobals
      const vSunMap = view.lighting && !view.lighting.reflected ? view.lighting.sunMap : dummySunView
      const vLocalLights = view.lighting?.localLights ?? dummyLights
      const vSkyView = view.sky?.lut.skyView ?? dummySceneView
      const vSkySampler = view.sky?.lut.skyViewSampler ?? sampler
      const vSkySh = view.sky?.lut.shBuffer ?? dummySkySh
      const vDetailAtlas = view.detailAtlas ?? dummyDetailView
      const vEnvTex = view.envProbe?.texture ?? dummyEnvProbeView
      const vEnvSampler = view.envProbe?.sampler ?? sampler
      let vg = slot.viewGroup
      if (!vg || vg.tubeLights !== view.tubeLights || vg.knobs !== view.knobs || vg.globals !== vGlobals
          || vg.sunMap !== vSunMap || vg.localLights !== vLocalLights || vg.skyView !== vSkyView
          || vg.skySampler !== vSkySampler || vg.skySh !== vSkySh || vg.detailAtlas !== vDetailAtlas
          || vg.envTex !== vEnvTex || vg.envSampler !== vEnvSampler) {
        const group = device.createBindGroup({ layout: viewLayout, entries: [
          { binding: 0, resource: { buffer: slot.view } }, { binding: 1, resource: { buffer: view.tubeLights } },
          { binding: 2, resource: { buffer: view.knobs } },
          { binding: 3, resource: { buffer: vGlobals } },
          { binding: 4, resource: vSunMap },
          { binding: 5, resource: { buffer: vLocalLights } },
          { binding: 6, resource: vSkyView },
          { binding: 7, resource: vSkySampler },
          { binding: 8, resource: { buffer: vSkySh } },
          { binding: 9, resource: vDetailAtlas },
          { binding: 10, resource: vEnvTex },
          { binding: 11, resource: vEnvSampler },
        ] })
        vg = slot.viewGroup = {
          tubeLights: view.tubeLights, knobs: view.knobs, globals: vGlobals, sunMap: vSunMap,
          localLights: vLocalLights, skyView: vSkyView, skySampler: vSkySampler, skySh: vSkySh,
          detailAtlas: vDetailAtlas, envTex: vEnvTex, envSampler: vEnvSampler, group,
        }
      }
      const viewGroup = vg.group

      if (temporal.main) { mainFrame++; settleHeroHeat() }
      crashFrame++
      if ((crashFrame & 63) === 0) forgetCrashGrids(false)
      // Rate-limit crash-field rebuilds to at most 1 dirty vehicle per frame across both `castShadows` and `prepare`,
      // prioritizing the nearest car to the camera (#929), and one car's to one every `CRASH_FIELD_GAP` frames after its first (#958).
      const alreadyShadowBuilt = shadowRebuiltState
      if (temporal.main) shadowRebuiltState = null
      let priorityCrashState: DeformState | null = null
      let priorityCrashRig: Float32Array | null = null
      let priorityCrashDistSq = Infinity
      if (crashSettings().mode === 'field') {
        const settingsRevision = crashSettingsRevision()
        const ex = view.eye[0], ey = view.eye[1], ez = view.eye[2]
        for (let k = 0; k < instances.length; k++) {
          const inst = instances[k]
          const st = inst.deform
          if (!st || !(st.impactCount ?? 0)) continue
          // If `castShadows` already spent this frame's 1-car rebuild budget, only allow upgrading that same state's rig.
          if (alreadyShadowBuilt && st !== alreadyShadowBuilt) continue
          const skinState = skins.get(inst.skin.id)
          if (!skinState || skinState.skin !== inst.skin) continue
          const rig = crashRigLocalOf(skinState.lineage.value.asset.mesh, inst.deformOrigin ?? ZERO_V3_LOCAL, inst.deformScale ?? 1)
          const entry = crashGrids.get(st)
          if (entry && (!crashGridStale(entry, st.revision, settingsRevision, rig) || crashGridWaits(entry, st, settingsRevision, rig))) continue
          const dx = inst.worldMat[12] - ex, dy = inst.worldMat[13] - ey, dz = inst.worldMat[14] - ez
          const distSq = dx * dx + dy * dy + dz * dz
          if (st === priorityCrashState) {
            if (distSq < priorityCrashDistSq) priorityCrashDistSq = distSq
            if (!priorityCrashRig && rig) priorityCrashRig = rig
          } else if (distSq < priorityCrashDistSq) {
            priorityCrashState = st
            priorityCrashDistSq = distSq
            priorityCrashRig = rig
          }
        }
        if (priorityCrashState && !priorityCrashRig) {
          for (let k = 0; k < instances.length; k++) {
            const inst = instances[k]
            if (inst.deform !== priorityCrashState) continue
            const skinState = skins.get(inst.skin.id)
            if (!skinState || skinState.skin !== inst.skin) continue
            const rig = crashRigLocalOf(skinState.lineage.value.asset.mesh, inst.deformOrigin ?? ZERO_V3_LOCAL, inst.deformScale ?? 1)
            if (rig) { priorityCrashRig = rig; break }
          }
        }
      }
      if (instWordsBuf.byteLength < required) {
        instWordsBuf = new ArrayBuffer(required)
        instWordsF32 = new Float32Array(instWordsBuf)
        instWordsI32 = new Int32Array(instWordsBuf)
        instWordsU32 = new Uint32Array(instWordsBuf)
      }
      const words = instWordsF32
      const ints = instWordsI32
      const uints = instWordsU32
      words.fill(0, 0, required / 4)
      try {
        for (let j = 0; j < instances.length; j++) {
          const instance = instances[j]
          const state = requireSkin(instance.skin)
          const lineage = state.lineage.value, { asset, heat } = lineage
          const { live } = instance
          const rawPlanes = instance.planes
          const allPlanes = rawPlanes && rawPlanes.length ? normalizePlanes(rawPlanes) : EMPTY_PLANES
          if (allPlanes.length > 4 && !live) throw new Error('More than four hero cuts require authoritative occupancy')
          const priorLive = state.live
          if (priorLive && !live) throw new Error('Repair a damaged hero with a fresh skin generation')
          const occScaleVal = live ? (live.scale ?? 1) : (1 / (asset.gridPer || 1))
          if (live) syncSkinLive(state, asset, live, allPlanes, occScaleVal)
          const field = heat.values
          if (field && heat.revision > 0 && lineage.heatTexture?.revision !== heat.revision) {
            // The field's size never changes, so its texture is made once and written again as the field changes: a
            // burning car's field changes for as long as it burns, and a new 3D texture each time was a texture made
            // and one destroyed on every one of those frames (#942).
            // Only the rows that changed are sent: a fire lays a slab of the field a frame (`HeroHeat.burn`).
            const dirty = heat.takeDirty()
            if (lineage.heatTexture) {
              if (dirty) writeVolume(device,lineage.heatTexture.gpu.value,heat.size,field,dirty)
              lineage.heatTexture.revision = heat.revision
            } else {
              const texture = volume(device,heat.size,'r8unorm',field)
              lineage.heatTexture = { revision: heat.revision, gpu: hold(texture,t => t.destroy()), view: texture.createView() }
            }
          }
          const partMask = instance.partMask ?? HERO_ALL_PARTS
          if (!Number.isInteger(partMask) || partMask < -0x80000000 || partMask > 0xffffffff) throw new RangeError('Hero part mask must be a 32-bit integer')
          const parts = packLivery(partMask, instance.livery, instance.liveryOn)
          const thick = capThickness(instance.sheetThickness)
          const backWall = asset.gridPer > 1 || (!!instance.ejected && (instance.hasEngineBay ?? asset.mesh.hasEngineBay))
          state.capPrefs = { thick, backWall }
          ensureSkinCap(state, asset, allPlanes, live, occScaleVal, parts[0], thick, backWall)

          const offset = j*stride
          const base = offset/4
          if (instance.worldMat.length !== 16 || poses.has(instance.skin)) throw new Error('Hero frame needs one matrix per unique skin')
          words.set(instance.worldMat,base)
          const previous = temporal.prevVP && !temporal.cameraCut
            ? history.get(instance.skin) ?? (state.parent ? history.get(state.parent) : undefined)
            : undefined
          const lamps = instance.lampMask ?? ZERO_V4_LOCAL
          if (previous) {
            words.set(previous.world,base+16)
            const oldOrigin = temporal.previousOrigin ?? previous.origin
            for (let a = 0; a < 3; a++) words[base+28+a] += previous.origin[a]-oldOrigin[a]
          }
          const planeCount = allPlanes.length > 4 ? 4 : allPlanes.length
          const planeStart = allPlanes.length - planeCount
          for (let k = 0; k < planeCount; k++) words.set(allPlanes[planeStart + k], base + 32 + k * 4)
          const materialId = instance.paintMaterialId
          if (materialId !== undefined && (!Number.isInteger(materialId) || materialId < 0 || materialId >= OEM_MATERIALS.length)) {
            throw new RangeError('Hero paint material ID is outside the OEM catalog')
          }
          const tint = instance.paintTint ?? ONE_V4_LOCAL
          const customColour = tint[0] !== 1 || tint[1] !== 1 || tint[2] !== 1
          const paintColour = materialId === undefined && !customColour ? ALPINE_WHITE : tint
          words[base+48] = paintColour[0]; words[base+49] = paintColour[1]; words[base+50] = paintColour[2]; words[base+51] = tint[3]
          words[base+52] = lamps[0]; words[base+53] = lamps[1]; words[base+54] = lamps[2]; words[base+55] = lamps[3]
          const status = previous
            ? (lamps[0] !== previous.lamps[0] || lamps[1] !== previous.lamps[1] || lamps[2] !== previous.lamps[2] || lamps[3] !== previous.lamps[3] ? 2 : 1)
            : 0
          words[base+56] = status
          words[base+57] = surfaceUnit(instance.glassCrack ?? 0)
          const heatGain = instance.heatGain ?? 1
          words[base+58] = Number.isFinite(heatGain) ? Math.min(8, Math.max(0, heatGain)) : 1
          words[base+59] = Number(instance.frontZ ?? ((instance.deform?.front ?? 0) >= 2))
          if (live) {
            ints[base+60] = live.origin[0]; ints[base+61] = live.origin[1]; ints[base+62] = live.origin[2]
          } else {
            ints[base+60] = 0; ints[base+61] = 0; ints[base+62] = 0
          }
          ints[base+63] = planeCount
          const frontZFlag = Boolean(instance.frontZ ?? ((instance.deform?.front ?? 0) >= 2))
          const frontNegFlag = Boolean(instance.frontNegative)
          const mode = Number(!!live) | (Number(heat.revision > 0)<<1) | (Number(!!instance.ejected)<<2) | (Number(!!instance.frontNegative)<<3)
            | (materialId === undefined ? 0 : HAS_PAINT_MATERIAL | (materialId << PAINT_MATERIAL_SHIFT))
            | (customColour || materialId === undefined ? HAS_PAINT_TINT : 0)
            | (asset.mesh.hasAlbedoAtlas ? HAS_ALBEDO_ATLAS : 0)
            | (instance.opaqueGlass ? OPAQUE_GLASS : 0)
            | (instance.coarse ? COARSE_SKIN : 0)
            | (hasCentrePipes(asset.mesh, asset.size, frontZFlag, frontNegFlag) ? CENTRE_PIPES : 0)
            | (instance.wrecked ? WRECKED : 0)
            | (instance.strobes === false ? STROBES_OFF : 0)
          const lsz = live?.size ?? empty
          uints[base+64] = lsz[0]; uints[base+65] = lsz[1]; uints[base+66] = lsz[2]; uints[base+67] = mode
          const cc = instance.crackCenter ?? ZERO_V4_LOCAL
          for (let j = 0; j < 4; j++) words[base+68+j] = Number.isFinite(cc[j]) ? cc[j] : 0
          parts[1] = (parts[1] | packLamps(instance.lamps)) >>> 0
          uints[base+72] = parts[0]; uints[base+73] = parts[1]; uints[base+74] = parts[2]; uints[base+75] = parts[3]
          const deformOrigin = instance.deformOrigin ?? ZERO_V3_LOCAL, deformScale = instance.deformScale ?? 1
          const localRig = crashRigLocalOf(asset.mesh, deformOrigin, deformScale)
          const allowCrashRebuild = instance.deform === priorityCrashState
          const crash = crashGridFor(instance.deform, allowCrashRebuild ? (priorityCrashRig ?? localRig) : localRig, allowCrashRebuild)
          words[base+76] = deformOrigin[0]; words[base+77] = deformOrigin[1]; words[base+78] = deformOrigin[2]; words[base+79] = deformScale
          words[base+80] = crash?.texel ?? 1; words[base+81] = Number(!!crash?.gpu); words[base+82] = Number(crashSettings().detail); words[base+83] = 0
          // Absent rig: every group, the hood and the seams read zero and the field bends every vertex as before.
          words.set(crash?.rig ?? CRASH_RIG_NONE,base+84)
          const db = live ? state.live?.dirtyBounds ?? null : null
          const heatInvScale = 1 / Math.max(1e-4, heat.scale)
          if (db) {
            // Pad by max encoded backing depth (3.75 baseline cells) + 1 occupancy cell margin.
            const pad = Math.max(6, Math.ceil(4 * Math.max(asset.gridPer || 1, 1 / Math.max(occScaleVal, 0.25))))
            words[base+180] = db[0] - pad; words[base+181] = db[1] - pad; words[base+182] = db[2] - pad; words[base+183] = 1
            words[base+184] = db[3] + pad; words[base+185] = db[4] + pad; words[base+186] = db[5] + pad; words[base+187] = heatInvScale
          } else {
            words[base+180] = 0; words[base+181] = 0; words[base+182] = 0; words[base+183] = 0
            words[base+184] = 0; words[base+185] = 0; words[base+186] = 0; words[base+187] = heatInvScale
          }
          // #1141: restSize (xyz, 1/y), occOrigin (xyz, coarseFlag), occScale (xyz = occ/rest, w = baseline cell size in rest cells).
          words[base+188] = asset.size[0]; words[base+189] = asset.size[1]; words[base+190] = asset.size[2]; words[base+191] = 1 / Math.max(1, asset.size[1])
          words[base+192] = live ? live.origin[0] : 0
          words[base+193] = live ? live.origin[1] : 0
          words[base+194] = live ? live.origin[2] : 0
          words[base+195] = occScaleVal < 0.99 ? 1 : 0
          words[base+196] = occScaleVal; words[base+197] = occScaleVal; words[base+198] = occScaleVal; words[base+199] = asset.gridPer || 1
          const ws = windscreenFritOf(asset.mesh, asset.size, frontZFlag, frontNegFlag)
          if (ws) {
            words[base+200] = ws.yFoot; words[base+201] = ws.yHeader; words[base+202] = ws.halfWFoot; words[base+203] = ws.halfWHeader
            words[base+204] = ws.alongMin; words[base+205] = ws.alongMax; words[base+206] = ws.rake; words[base+207] = 0
          } else {
            words[base+200] = 0; words[base+201] = 0; words[base+202] = 0; words[base+203] = 0
            words[base+204] = 0; words[base+205] = 0; words[base+206] = 0; words[base+207] = 0
          }
          const doorOpen = instance.doorFLOpen ?? 0
          const doorHinge = doorOpen > 0.005 ? heroDoorFLPivot(asset.mesh, asset.size, frontZFlag, frontNegFlag, instance.doorFLHinge) : null
          if (doorHinge) {
            words[base+208] = doorHinge[0]; words[base+209] = doorHinge[1]; words[base+210] = doorHinge[2]; words[base+211] = doorOpen
          } else {
            words[base+208] = 0; words[base+209] = 0; words[base+210] = 0; words[base+211] = 0
          }
          writeVehicleSurface(words, base + 212, instance.surface, instance.rain)
          poses.set(instance.skin,{ world: words.slice(base,base+16),
            origin: [origin[0], origin[1], origin[2]], lamps: [lamps[0], lamps[1], lamps[2], lamps[3]] })

          const occupancy = live ? state.live : undefined
          const heatEntry = lineage.heatTexture
          const cap = state.cap?.gpu
          releases.push(state.lineage.retain())
          if (occupancy) releases.push(occupancy.gpu.retain())
          if (heatEntry) releases.push(heatEntry.gpu.retain())
          if (crash?.gpu) releases.push(crash.gpu.retain())
          if (cap) releases.push(cap.retain())
          const objectGroup = objectGroupFor(
            state,
            slot.instances,
            occupancy?.view ?? dummyOccView,
            heatEntry?.view ?? dummyHeatView,
            crash?.view ?? dummyCrashView,
          )
          const hasClipPlane = (view.clipBelowY ?? -1e9) > -1e8
          const carved = Boolean(live || allPlanes.length > 0 || hasClipPlane)
          let nearFade = false
          if (!carved && (view.vp[0] !== 0 || view.vp[5] !== 0)) {
            // Exact OBB distance from camera eye to the car's [0..asset.size] local box so chase-cam (~5 m) keeps Early-Z solid.
            const m = instance.worldMat
            const hx = asset.size[0] * 0.5, hy = asset.size[1] * 0.5, hz = asset.size[2] * 0.5
            const sx = Math.hypot(m[0], m[1], m[2]) || 1
            const sy = Math.hypot(m[4], m[5], m[6]) || 1
            const sz = Math.hypot(m[8], m[9], m[10]) || 1
            const cx = m[12] + m[0] * hx + m[4] * hy + m[8] * hz
            const cy = m[13] + m[1] * hx + m[5] * hy + m[9] * hz
            const cz = m[14] + m[2] * hx + m[6] * hy + m[10] * hz
            const ex = view.eye[0] - cx, ey = view.eye[1] - cy, ez = view.eye[2] - cz
            const lx = (m[0] * ex + m[1] * ey + m[2] * ez) / sx
            const ly = (m[4] * ex + m[5] * ey + m[6] * ez) / sy
            const lz = (m[8] * ex + m[9] * ey + m[10] * ez) / sz
            const dx = Math.max(0, Math.abs(lx) - hx * sx)
            const dy = Math.max(0, Math.abs(ly) - hy * sy)
            const dz = Math.max(0, Math.abs(lz) - hz * sz)
            nearFade = dx * dx + dy * dy + dz * dz < VEHICLE_NEAR_FADE_START * VEHICLE_NEAR_FADE_START
          }
          const shellOpened = (asset.gridPer > 1 && ((parts[0] & HERO_BODY_PANEL_MASK) !== HERO_BODY_PANEL_MASK)) || Boolean(doorHinge)
          draws.push({ asset, skin: instance.skin, assetGroup: assetGroup(asset),
            objectGroup, offset, cap: cap?.value ?? null, opaqueGlass: !!instance.opaqueGlass,
            carved, nearFade, ejected: !!instance.ejected, crashActive: Boolean(crash?.gpu), shellOpened })
        }
        if (draws.length) device.queue.writeBuffer(slot.instances,0,words,0,required/4)
      } catch (error) {
        release()
        throw error
      }

      const mirrored = view.mirrored ?? false
      const beauty = temporal.writeVelocity ? 'colourVel' : 'colour'
      const requireFrame = () => {
        requireAlive()
        if (ended) throw new Error('Hero frame slot already released')
      }
      const drawn = { calls: 0, triangles: 0, solidCalls: 0, carvedCalls: 0 }
      function record(pass: GPURenderPassEncoder, kind: PassKind, glass: boolean, only?: ReadonlySet<HeroSkin>, side = 0) {
        requireFrame()
        if (!draws.length) return
        const format = kind === 'aux' || kind === 'probe' ? VIS_NORMAL_FORMAT : target.format
        const sceneLight = !!view.lighting, detailOn = !!view.detailAtlas
        // A skin whose panes draw opaque has every range in this pass: with each vertex's chart bound it is one call,
        // not one a range (#957). Intact/crumpled cars use Early-Z solid (`cullMode: 'back'`, zero discard, #1141).
        const wholeSolid = !glass && kind !== 'probe' ? mergedPipe(kind,format,mirrored,debug,sceneLight,detailOn,true,'back') : undefined
        const wholeNearFade = !glass && kind !== 'probe' && draws.some(d => d.nearFade && d.opaqueGlass)
          ? mergedPipe(kind,format,mirrored,debug,sceneLight,detailOn,false,'back') : undefined
        const wholeCarved = !glass && kind !== 'probe' ? mergedPipe(kind,format,mirrored,debug,sceneLight,detailOn,false,'none') : undefined
        let boundPipe: GPURenderPipeline | null = null
        let viewBound = false
        const bindPipe = (p: GPURenderPipeline) => {
          if (boundPipe !== p) {
            pass.setPipeline(p)
            boundPipe = p
            if (!viewBound) { pass.setBindGroup(0,viewGroup); viewBound = true }
          }
        }
        const wholeSkipped = new Set<Draw>()
        if (wholeSolid || wholeCarved || wholeNearFade) {
          for (const draw of draws) {
            if (!draw.opaqueGlass || (only && !only.has(draw.skin))) continue
            // Solid merged draw uses hardware backface culling; fall back to per-range when ejected, crash-opened, panel-detached, or carrying exposed double-sided liners.
            if (!draw.carved && (draw.ejected || draw.crashActive || draw.shellOpened || draw.asset.draws.some(r => r.hasLiner))) continue
            const p = draw.carved ? wholeCarved : (draw.nearFade ? wholeNearFade : wholeSolid)
            if (!p) continue
            const charts = vertexChartsOf(draw.asset)
            if (!charts) continue
            wholeSkipped.add(draw)
            bindPipe(p)
            pass.setBindGroup(1,draw.assetGroup)
            pass.setBindGroup(2,draw.objectGroup,[draw.offset])
            pass.setVertexBuffer(0,draw.asset.vertex)
            pass.setVertexBuffer(1,charts)
            pass.setIndexBuffer(draw.asset.index,'uint16')
            const n = draw.asset.indexCount
            pass.drawIndexed(n)
            drawn.calls++; drawn.triangles += n / 3
            if (draw.carved) drawn.carvedCalls++; else drawn.solidCalls++
          }
        }
        // See-through panes in the beauty pass draw each range twice: a multiply by the pane's transmittance, then an
        // add of its reflection (#1155). Aux and probe passes draw them once, unblended.
        const blended = glass && (kind === 'colour' || kind === 'colourVel')
        const firstStage: GlassStage = blended ? 1 : 0
        const solidPipes: Partial<Record<string, GPURenderPipeline>> = {}
        const nearFadePipes: Partial<Record<string, GPURenderPipeline>> = {}
        const carvedPipes: (GPURenderPipeline | undefined)[] = []
        const solidPipe = (cull: GPUCullMode, stage: GlassStage = 0) =>
          solidPipes[cull + stage] ??= pipe(kind,format,mirrored,false,debug,sceneLight,0,detailOn,true,cull,stage)
        const nearFadePipe = (cull: GPUCullMode, stage: GlassStage = 0) =>
          nearFadePipes[cull + stage] ??= pipe(kind,format,mirrored,false,debug,sceneLight,0,detailOn,false,cull,stage)
        const carvedPipe = (stage: GlassStage = 0) =>
          carvedPipes[stage] ??= pipe(kind,format,mirrored,false,debug,sceneLight,side,detailOn,false,'none',stage)
        // Far-side panes (side 1) are the back faces, so front faces are culled; near-side panes (side 2) the reverse.
        const paneCull: GPUCullMode = side === 1 ? 'front' : side === 2 ? 'back' : 'none'
        for (const draw of draws) {
          if (only && !only.has(draw.skin)) continue
          if (glass && draw.opaqueGlass) continue
          if (wholeSkipped.has(draw)) continue
          // Route camera-near dithered glass (`glass && draw.nearFade`) through `carvedPipe` (PANE_SIDE = 1|2, solid = false),
          // which is already prewarmed in `streetVariants` / `mirroredVariants` and culls far/near panes cleanly without
          // triggering an un-prewarmed synchronous `device.createRenderPipeline()` stall on WebKit (#1594).
          const useCarved = kind === 'probe' || draw.carved || (glass && draw.nearFade)
          const intactPipe = draw.nearFade ? nearFadePipe : solidPipe
          let groupBound = false
          for (const [k,range] of draw.asset.draws.entries()) {
            if ((range.layer === 1 && !draw.opaqueGlass) !== glass) continue
            let targetPipe: GPURenderPipeline
            let rangeCarved = useCarved
            if (useCarved) {
              targetPipe = carvedPipe(firstStage)
            } else if (glass) {
              targetPipe = intactPipe(paneCull,firstStage)
            } else {
              const allDouble = Boolean(range.allDoubleSided || draw.ejected || draw.shellOpened || (draw.crashActive && range.allCrashOpenable))
              const anyDouble = Boolean(range.doubleSided || draw.ejected || draw.shellOpened || (draw.crashActive && range.hasCrashOpenable))
              if (allDouble) {
                targetPipe = intactPipe('none')
              } else if (!anyDouble) {
                targetPipe = intactPipe('back')
              } else {
                // Mixed range (single-sided exterior + double-sided liner/crash-opened triangles): use per-fragment face test.
                targetPipe = carvedPipe()
                rangeCarved = true
              }
            }
            bindPipe(targetPipe)
            if (!groupBound) {
              pass.setBindGroup(1,draw.assetGroup)
              pass.setBindGroup(2,draw.objectGroup,[draw.offset])
              pass.setVertexBuffer(0,draw.asset.vertex)
              pass.setIndexBuffer(draw.asset.index,'uint16')
              groupBound = true
            }
            pass.setVertexBuffer(1,draw.asset.chart,k*16,16)
            pass.drawIndexed(range.count,1,range.first)
            drawn.calls++; drawn.triangles += range.count / 3
            if (rangeCarved) drawn.carvedCalls++; else drawn.solidCalls++
            if (blended) {
              // Bind groups and vertex buffers outlive a pipeline change: the add reuses them.
              bindPipe(useCarved ? carvedPipe(2) : intactPipe(paneCull,2))
              pass.drawIndexed(range.count,1,range.first)
              drawn.calls++; drawn.triangles += range.count / 3
              if (rangeCarved) drawn.carvedCalls++; else drawn.solidCalls++
            }
          }
        }
        if (!glass && draws.some(draw => draw.cap)) {
          bindPipe(pipe(kind,format,mirrored,true,debug,sceneLight,0,false,false,'none'))
          for (const draw of draws) {
            if (!draw.cap) continue
            pass.setBindGroup(1,draw.assetGroup)
            pass.setBindGroup(2,draw.objectGroup,[draw.offset])
            pass.setVertexBuffer(0,draw.cap)
            pass.draw(draw.cap.size/CAP_VERTEX_BYTES)
            drawn.calls++; drawn.triangles += draw.cap.size / CAP_VERTEX_BYTES / 3
            drawn.carvedCalls++
          }
        }
      }

      return {
        count: draws.length,
        drawn,
        recordOpaque(pass) { record(pass,beauty,false) },
        recordGlass(pass,only,side) { record(pass,beauty,true,only,side) },
        recordAux(pass) { record(pass,'aux',false); record(pass,'aux',true) },
        recordProbe(pass,query,finalDepth,scissor) {
          requireFrame()
          if (!draws.length) return
          pass.setScissorRect(...scissor)
          pass.setBindGroup(3,device.createBindGroup({ layout: probeLayout, entries: [
            { binding: 0, resource: { buffer: query.queryBuffer } }, { binding: 1, resource: { buffer: query.outBuffer } },
            { binding: 2, resource: finalDepth },
          ] }))
          record(pass,'probe',false)
          record(pass,'probe',true)
        },
        submitted() {
          requireFrame()
          ended = true
          if (temporal.main) history = poses
          void device.queue.onSubmittedWorkDone().then(
            () => { if (activeFrames.has(release)) release() },
            () => { if (activeFrames.has(release)) release() },
          )
        },
        discard() { requireFrame(); ended = true; release() },
      }
    },
    castShadows(shadows, casters) {
      if (shadowRetained.length) {
        const prevBatch = shadowRetained
        shadowRetained = []
        void device.queue.onSubmittedWorkDone().then(() => releaseShadowRetained(prevBatch), () => releaseShadowRetained(prevBatch))
      }
      shadowDraws.length = 0
      shadowCasterCount = 0
      shadowDrawCount = 0
      shadowSolidDrawCount = 0
      shadowCarvedDrawCount = 0
      shadowRebuiltState = null
      if (dead || !casters.length) return false
      const st = shadows.stats()
      const [sx, sy, sz] = st.sunDir
      const across = Math.hypot(sz, sx)
      const ux = across > 1e-4 ? sz / across : 1
      const uz = across > 1e-4 ? -sx / across : 0
      const vx = sy * uz, vy = sz * ux - sx * uz, vz = -sy * ux
      const o0 = st.snappedOrigins[0], o1 = st.snappedOrigins[1]
      const r0 = st.cascadeRadii[0], r1 = st.cascadeRadii[1], alone0 = st.cascade0Alone
      const ax = Math.floor(o0[0] / 64) * 64, ay = Math.floor(o0[1] / 64) * 64, az = Math.floor(o0[2] / 64) * 64

      // First pass: cull casters against Cascade 0 and Cascade 1 in light space.
      // Every HMS1 car casts its real poly mesh (LOD1 when intact/crumpled, full skin when damaged/carved) in both
      // cascades — zero OBB box fallback (#1141).
      const keep: { caster: HeroShadowCaster; state: SkinState; asset: Asset; mask: number }[] = []
      for (let i = 0; i < casters.length; i++) {
        const caster = casters[i]
        const state = skins.get(caster.skin.id)
        if (!state || state.skin !== caster.skin || caster.worldMat.length !== 16) continue
        const asset = state.lineage.value.asset
        const hx = asset.size[0] * 0.5, hy = asset.size[1] * 0.5, hz = asset.size[2] * 0.5
        const m = caster.worldMat
        const cx = m[0] * hx + m[4] * hy + m[8] * hz + m[12]
        const cy = m[1] * hx + m[5] * hy + m[9] * hz + m[13]
        const cz = m[2] * hx + m[6] * hy + m[10] * hz + m[14]
        const col0 = Math.hypot(m[0], m[1], m[2])
        const col1 = Math.hypot(m[4], m[5], m[6])
        const col2 = Math.hypot(m[8], m[9], m[10])
        const rad = Math.hypot(hx * col0, hy * col1, hz * col2)
        const d0x = cx - o0[0], d0y = cy - o0[1], d0z = cz - o0[2]
        const span0 = Math.max(Math.abs(d0x * ux + d0z * uz), Math.abs(d0x * vx + d0y * vy + d0z * vz))
        const d1x = cx - o1[0], d1y = cy - o1[1], d1z = cz - o1[2]
        const span1 = Math.max(Math.abs(d1x * ux + d1z * uz), Math.abs(d1x * vx + d1y * vy + d1z * vz))
        let mask = 0
        if (span0 - rad <= r0) mask |= 1
        if (span1 - rad <= r1 && !((mask & 1) && span0 + rad <= alone0)) mask |= 2
        if (!mask) continue
        keep.push({ caster, state, asset, mask })
      }
      if (!keep.length) return false

      const sg = ensureShadowGpu()
      if (!sg) return false
      shadowCascadeGroups(sg, shadows)
      for (let c = 0; c < 2; c++) {
        const o = st.snappedOrigins[c]
        shadowSelData[0] = ax - o[0]
        shadowSelData[1] = ay - o[1]
        shadowSelData[2] = az - o[2]
        shadowSelU32[3] = c
        device.queue.writeBuffer(sg.selBufs[c], 0, shadowSelData)
      }
      const needBytes = keep.length * shadowStride
      if (!shadowUniformBuf || keep.length > shadowUniformCap) {
        shadowUniformBuf?.destroy()
        shadowUniformCap = Math.max(16, 1 << Math.ceil(Math.log2(keep.length)))
        shadowUniformBuf = device.createBuffer({
          label: 'hero-shadow-instances',
          size: shadowUniformCap * shadowStride,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        })
      }
      if (shadowWordsBuf.byteLength < needBytes) {
        shadowWordsBuf = new ArrayBuffer(needBytes)
        shadowWordsF32 = new Float32Array(shadowWordsBuf)
        shadowWordsU32 = new Uint32Array(shadowWordsBuf)
      }
      shadowWordsF32.fill(0, 0, needBytes / 4)

      // Enforce the same 1-car-per-frame crash-grid rebuild budget in shadow casters as in `prepare()` (#1147):
      // pick at most the single nearest stale/unbuilt caster; others reuse their last valid grid until the next frame.
      let priorityShadowState: DeformState | null = null
      let priorityShadowRig: Float32Array | null = null
      let priorityShadowDistSq = Infinity
      const shadowSettingsRev = crashSettingsRevision()
      for (let j = 0; j < keep.length; j++) {
        const { caster, asset } = keep[j]
        const st = caster.deform
        if (!st || !st.impactCount) continue
        const deformOrigin = caster.deformOrigin ?? ZERO_V3_LOCAL
        const deformScale = caster.deformScale ?? 1
        const rig = crashRigLocalOf(asset.mesh, deformOrigin, deformScale)
        const entry = crashGrids.get(st)
        if (entry && (!crashGridStale(entry, st.revision, shadowSettingsRev, rig) || crashGridWaits(entry, st, shadowSettingsRev, rig))) continue
        const m = caster.worldMat
        const dx = m[12] - o0[0], dy = m[13] - o0[1], dz = m[14] - o0[2]
        const distSq = dx * dx + dy * dy + dz * dz
        if (st === priorityShadowState) {
          if (distSq < priorityShadowDistSq) priorityShadowDistSq = distSq
          if (!priorityShadowRig && rig) priorityShadowRig = rig
        } else if (distSq < priorityShadowDistSq) {
          priorityShadowState = st
          priorityShadowDistSq = distSq
          priorityShadowRig = rig
        }
      }

      for (let j = 0; j < keep.length; j++) {
        const { caster, state, asset, mask } = keep[j]
        const base = j * shadowStrideFloats
        const offset = j * shadowStride
        const m = caster.worldMat
        for (let k = 0; k < 12; k++) shadowWordsF32[base + k] = m[k]
        shadowWordsF32[base + 12] = m[12] - ax
        shadowWordsF32[base + 13] = m[13] - ay
        shadowWordsF32[base + 14] = m[14] - az
        shadowWordsF32[base + 15] = 1

        const rawPlanes = caster.planes
        let allPlanes: readonly HeroPlane[] = EMPTY_PLANES
        const live = caster.live
        const occScaleVal = live ? (live.scale ?? 1) : (1 / (asset.gridPer || 1))
        try {
          allPlanes = rawPlanes && rawPlanes.length ? normalizePlanes(rawPlanes) : EMPTY_PLANES
          if (live) syncSkinLive(state, asset, live, allPlanes, occScaleVal)
        } catch {
          continue
        }
        const planeCount = allPlanes.length > 4 ? 4 : allPlanes.length
        const planeStart = allPlanes.length - planeCount
        for (let k = 0; k < planeCount; k++) shadowWordsF32.set(allPlanes[planeStart + k], base + 16 + k * 4)

        const occupancy = live ? state.live : undefined

        const partMask = (caster.partMask ?? HERO_ALL_PARTS) >>> 0
        shadowWordsU32[base + 32] = planeCount
        shadowWordsU32[base + 33] = (occupancy ? 1 : 0) | (caster.ejected ? 2 : 0)
        shadowWordsU32[base + 34] = partMask
        shadowWordsU32[base + 35] = Number(caster.frontZ ?? ((caster.deform?.front ?? 0) >= 2))

        const deformOrigin = caster.deformOrigin ?? ZERO_V3_LOCAL
        const deformScale = caster.deformScale ?? 1
        const localRig = crashRigLocalOf(asset.mesh, deformOrigin, deformScale)
        const allowShadowRebuild = caster.deform === priorityShadowState
        const prevShadowEntry = allowShadowRebuild && caster.deform ? crashGrids.get(caster.deform) : undefined
        const crash = crashGridFor(caster.deform, allowShadowRebuild ? (priorityShadowRig ?? localRig) : localRig, allowShadowRebuild)
        if (allowShadowRebuild && caster.deform && crashGrids.get(caster.deform) !== prevShadowEntry) {
          shadowRebuiltState = caster.deform
        }
        shadowWordsF32[base + 36] = deformOrigin[0]
        shadowWordsF32[base + 37] = deformOrigin[1]
        shadowWordsF32[base + 38] = deformOrigin[2]
        shadowWordsF32[base + 39] = deformScale
        shadowWordsF32[base + 40] = crash?.texel ?? 1
        shadowWordsF32[base + 41] = Number(!!crash?.gpu)
        shadowWordsF32.set(crash?.rig ?? CRASH_RIG_NONE, base + 44)

        const db = occupancy?.dirtyBounds ?? null
        if (db) {
          const pad = Math.max(6, Math.ceil(4 * Math.max(asset.gridPer || 1, 1 / Math.max(occScaleVal, 0.25))))
          shadowWordsF32[base + 140] = db[0] - pad
          shadowWordsF32[base + 141] = db[1] - pad
          shadowWordsF32[base + 142] = db[2] - pad
          shadowWordsF32[base + 143] = 1
          shadowWordsF32[base + 144] = db[3] + pad
          shadowWordsF32[base + 145] = db[4] + pad
          shadowWordsF32[base + 146] = db[5] + pad
          shadowWordsF32[base + 147] = 0
        }
        shadowWordsF32[base + 148] = live ? live.origin[0] : 0
        shadowWordsF32[base + 149] = live ? live.origin[1] : 0
        shadowWordsF32[base + 150] = live ? live.origin[2] : 0
        shadowWordsF32[base + 151] = occScaleVal < 0.99 ? 1 : 0
        shadowWordsF32[base + 152] = occScaleVal
        shadowWordsF32[base + 153] = occScaleVal
        shadowWordsF32[base + 154] = occScaleVal
        shadowWordsF32[base + 155] = asset.gridPer || 1
        const shadowDoorOpen = caster.doorFLOpen ?? 0
        const shadowDoorHinge = shadowDoorOpen > 0.005
          ? heroDoorFLPivot(asset.mesh, asset.size, Boolean(caster.frontZ ?? ((caster.deform?.front ?? 0) >= 2)), Boolean(caster.frontNegative), caster.doorFLHinge)
          : null
        if (shadowDoorHinge) {
          shadowWordsF32[base + 156] = shadowDoorHinge[0]
          shadowWordsF32[base + 157] = shadowDoorHinge[1]
          shadowWordsF32[base + 158] = shadowDoorHinge[2]
          shadowWordsF32[base + 159] = shadowDoorOpen
        } else {
          shadowWordsF32[base + 156] = 0
          shadowWordsF32[base + 157] = 0
          shadowWordsF32[base + 158] = 0
          shadowWordsF32[base + 159] = 0
        }

        const objGroup = shadowObjectGroupFor(sg, state, shadowUniformBuf, occupancy?.view ?? dummyOccView, crash?.view ?? dummyCrashView)
        // Retain GPU resources bound into the shadow pass so a later `prepare()` rebuild in the same frame
        // cannot destroy an old crash/occupancy/cap buffer before `queue.submit()` completes (#1141, #1146).
        shadowRetained.push(state.lineage.retain())
        if (occupancy) shadowRetained.push(occupancy.gpu.retain())
        if (crash?.gpu) shadowRetained.push(crash.gpu.retain())
        const carved = Boolean(occupancy || planeCount > 0)
        const shadowThick = caster.sheetThickness !== undefined ? capThickness(caster.sheetThickness) : (state.capPrefs?.thick ?? capThickness(undefined))
        const shadowBackWall = caster.hasEngineBay !== undefined
          ? (asset.gridPer > 1 || (!!caster.ejected && caster.hasEngineBay))
          : (state.capPrefs?.backWall ?? (asset.gridPer > 1 || (!!caster.ejected && asset.mesh.hasEngineBay)))
        const shadowCapHeld = carved && shadowThick > 0
          ? ensureSkinCap(state, asset, allPlanes, live, occScaleVal, partMask, shadowThick, shadowBackWall)
          : null
        if (shadowCapHeld) shadowRetained.push(shadowCapHeld.retain())
        shadowDraws.push({ asset, objGroup, offset, carved, cap: shadowCapHeld?.value ?? null, mask })
      }
      device.queue.writeBuffer(shadowUniformBuf, 0, shadowWordsF32, 0, needBytes / 4)
      shadowCasterCount = shadowDraws.length
      return shadowCasterCount > 0
    },
    recordShadow(pass, cascade) {
      if (dead || !shadowGpu || !shadowCascadeCache || !shadowDraws.length) return
      const bit = cascade === 0 ? 1 : 2
      let boundPipe: GPURenderPipeline | null = null
      let cascadeBound = false
      for (let i = 0; i < shadowDraws.length; i++) {
        const d = shadowDraws[i]
        if (!(d.mask & bit)) continue
        const p = d.carved ? shadowGpu.carvedPipe : shadowGpu.solidPipe
        if (boundPipe !== p) {
          pass.setPipeline(p)
          boundPipe = p
          if (!cascadeBound) {
            pass.setBindGroup(0, shadowCascadeCache.groups[cascade])
            cascadeBound = true
          }
        }
        pass.setBindGroup(1, d.objGroup, [d.offset])
        pass.setVertexBuffer(0, d.asset.vertex)
        pass.setIndexBuffer(d.asset.index, 'uint16')
        pass.drawIndexed(d.asset.indexCount)
        shadowDrawCount++
        if (d.carved) shadowCarvedDrawCount++; else shadowSolidDrawCount++
        if (d.cap) {
          pass.setPipeline(shadowGpu.capPipe)
          boundPipe = shadowGpu.capPipe
          pass.setBindGroup(1, d.objGroup, [d.offset])
          pass.setVertexBuffer(0, d.cap)
          pass.draw(d.cap.size / CAP_VERTEX_BYTES)
          shadowDrawCount++
          shadowCarvedDrawCount++
        }
      }
    },
    shadowStats() {
      return {
        casters: shadowCasterCount,
        draws: shadowDrawCount,
        solidDraws: shadowSolidDrawCount,
        carvedDraws: shadowCarvedDrawCount,
      }
    },
    warmMode(opts) {
      if (!warmFormat || dead) return Promise.resolve()
      const extra: Variant[] = []
      const vm = opts.velocityMode
      const withDetail = opts.detailAtlas ?? warmDetail
      if (vm === 'colour' || vm === 'both') {
        extra.push(...streetVariants('colour', warmFormat, true, false), ['colour', warmFormat, false, true, 0, false])
        if (withDetail) extra.push(...streetVariants('colour', warmFormat, true, true))
      }
      if (vm === 'colourVel' || vm === 'both') {
        extra.push(...streetVariants('colourVel', warmFormat, true, false), ['colourVel', warmFormat, false, true, 0, false])
        if (withDetail) extra.push(...streetVariants('colourVel', warmFormat, true, true))
      }
      if (opts.aux) {
        extra.push(...auxVariants(true, false))
        if (withDetail) extra.push(...auxVariants(false, true))
      }
      if (opts.mirrored) {
        extra.push(...mirroredVariants(warmFormat, withDetail))
      }
      return runWarmList(extra)
    },
    whenWarm() {
      return warmReady.then(() => warmChain)
    },
    warmDraw(encoder, ctx, format) {
      if (dead || pipes.size === 0) return false
      const velPrefix = `colourVel/${format}/false/false/beauty/`
      const colPrefix = `colour/${format}/false/false/beauty/`
      const velPipes: GPURenderPipeline[] = []
      const colPipes: GPURenderPipeline[] = []
      for (const [key, p] of pipes) {
        if (key.includes('/merged')) continue
        if (key.startsWith(velPrefix)) velPipes.push(p)
        else if (key.startsWith(colPrefix)) colPipes.push(p)
      }
      if (velPipes.length === 0 && colPipes.length === 0) return false
      const viewBuf = device.createBuffer({ label: 'warmup-hero-view', size: HERO_VIEW_BYTES, usage: GPUBufferUsage.UNIFORM })
      const tubeBuf = device.createBuffer({ label: 'warmup-hero-tubes', size: TUBE_LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM })
      const knobsBuf = device.createBuffer({ label: 'warmup-hero-knobs', size: WORKBENCH_KNOBS_BYTES, usage: GPUBufferUsage.UNIFORM })
      const instBuf = device.createBuffer({ label: 'warmup-hero-inst', size: HERO_INSTANCE_BYTES, usage: GPUBufferUsage.UNIFORM })
      const vbo0 = device.createBuffer({ label: 'warmup-hero-v0', size: 3 * VERTEX_BYTES, usage: GPUBufferUsage.VERTEX })
      const vbo1 = device.createBuffer({ label: 'warmup-hero-v1', size: 16, usage: GPUBufferUsage.VERTEX })
      const ibo = device.createBuffer({ label: 'warmup-hero-ibo', size: 8, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(ibo, 0, new Uint16Array([0, 1, 2, 0]))
      ctx.deferDestroy(viewBuf)
      ctx.deferDestroy(tubeBuf)
      ctx.deferDestroy(knobsBuf)
      ctx.deferDestroy(instBuf)
      ctx.deferDestroy(vbo0)
      ctx.deferDestroy(vbo1)
      ctx.deferDestroy(ibo)
      const viewBg = device.createBindGroup({
        label: 'warmup-hero-view-bg',
        layout: viewLayout,
        entries: [
          { binding: 0, resource: { buffer: viewBuf } },
          { binding: 1, resource: { buffer: tubeBuf } },
          { binding: 2, resource: { buffer: knobsBuf } },
          { binding: 3, resource: { buffer: dummyGlobals } },
          { binding: 4, resource: dummySunView },
          { binding: 5, resource: { buffer: dummyLights } },
          { binding: 6, resource: dummySceneView },
          { binding: 7, resource: sampler },
          { binding: 8, resource: { buffer: dummySkySh } },
          { binding: 9, resource: dummyDetailView },
          { binding: 10, resource: dummyEnvProbeView },
          { binding: 11, resource: sampler },
        ],
      })
      const assetBg = device.createBindGroup({
        label: 'warmup-hero-asset-bg',
        layout: assetLayout,
        entries: [
          { binding: 0, resource: dummyDetailView },
          { binding: 1, resource: sampler },
          { binding: 3, resource: dummyDetailView },
        ],
      })
      const objBg = device.createBindGroup({
        label: 'warmup-hero-obj-bg',
        layout: objectLayout,
        entries: [
          { binding: 0, resource: { buffer: instBuf, offset: 0, size: HERO_INSTANCE_BYTES } },
          { binding: 1, resource: dummyOccView },
          { binding: 2, resource: dummyHeatView },
          { binding: 3, resource: dummyCrashView },
          { binding: 4, resource: crashSampler },
        ],
      })
      const drawBatch = (label: string, batch: readonly GPURenderPipeline[], colorAttachments: GPURenderPassColorAttachment[]) => {
        const pass = encoder.beginRenderPass({
          label,
          colorAttachments,
          depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
        })
        pass.setBindGroup(0, viewBg)
        pass.setBindGroup(1, assetBg)
        pass.setBindGroup(2, objBg, [0])
        pass.setVertexBuffer(0, vbo0)
        pass.setVertexBuffer(1, vbo1)
        pass.setIndexBuffer(ibo, 'uint16')
        for (let i = 0; i < batch.length; i++) {
          pass.setPipeline(batch[i])
          pass.drawIndexed(3, 1)
        }
        pass.end()
      }
      if (velPipes.length > 0) {
        drawBatch('warmup-hero-vel', velPipes, [
          { view: ctx.colorView, loadOp: 'load', storeOp: 'store' },
          { view: ctx.velocityView, loadOp: 'load', storeOp: 'store' },
        ])
      }
      if (colPipes.length > 0) {
        drawBatch('warmup-hero-col', colPipes, [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }])
      }
      return true
    },
    destroy,
  }
}

