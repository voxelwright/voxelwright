// The last pass's shared state (#1603).
import type { Gpu } from '../../probe/gpu.ts'
import type { Kept, FxPass, LookState } from './types.ts'
import type { V3 } from './lens-fx.ts'
import type { CombatOpticsPass } from '../combat-optics.ts'
import type { DrivingOpticsPass } from '../driving-optics.ts'
import type { AtmosphereOpticsPass } from '../atmosphere-optics.ts'

/**
 * What the last pass keeps between frames, shared by glow.ts and the modules in glow/ (#1603). A class with every
 * field declared, so V8 gives each instance one fixed shape and reads stay as cheap as the closure's variables were.
 */
export class GlowState {
  gpu!: Gpu
  opts!: { readonly autoExposure?: boolean } | undefined
  device!: GPUDevice
  layout!: GPUBindGroupLayout
  portalLayout!: GPUBindGroupLayout
  basePipeLayout!: GPUPipelineLayout
  portalPipeLayout!: GPUPipelineLayout
  small!: GPUTextureFormat
  glowMod!: GPUShaderModule
  lastPlain!: GPURenderPipeline
  COMP_VARIANTS!: 8
  lastPipes!: (GPURenderPipeline | null)[]
  lastMaking!: boolean[]
  destroyed!: boolean
  portalBlock!: GPUBuffer
  portalBinds!: WeakMap<GPUTextureView, GPUBindGroup>
  portalScratch!: Float32Array<ArrayBuffer>
  portalMod!: GPUShaderModule | null
  portalModMaking!: boolean
  portalPipes!: (GPURenderPipeline | null)[]
  portalMaking!: boolean[]
  portalMaskPipes!: (GPURenderPipeline | null)[]
  portalMaskMaking!: boolean[]
  sampler!: GPUSampler
  blocks!: GPUBuffer[]
  histBgl!: GPUBindGroupLayout
  bloomSpdBgl!: GPUBindGroupLayout
  histBuildPipe!: GPUComputePipeline
  histReducePipe!: GPUComputePipeline
  bloomSpdPipe!: GPUComputePipeline
  bloomSpdMip0Pipe!: GPUComputePipeline
  bloomUpsamplePipe!: GPUComputePipeline
  histUbo!: GPUBuffer
  histBins!: GPUBuffer
  eye!: GPUBuffer
  histGroups!: WeakMap<GPUTextureView, GPUBindGroup>
  histRaw!: ArrayBuffer
  histU32!: Uint32Array<ArrayBuffer>
  histF32!: Float32Array<ArrayBuffer>
  autoExposureOn!: boolean
  resetEyeNext!: boolean
  lastEyeTime!: number
  /** When the eye last adapted by the wall's clock, seconds: it runs while the world is held. */
  lastEyeWall!: number
  bloomSpdUbo!: GPUBuffer
  bloomSpdRaw!: ArrayBuffer
  bloomSpdF32!: Float32Array<ArrayBuffer>
  bloomSpdU32!: Uint32Array<ArrayBuffer>
  BLOOM_SPD_EXPOSURE_OFFSET!: 28
  spdScratchTexs!: GPUTexture[]
  spdScratchViews!: GPUTextureView[]
  scratch!: Float32Array<ArrayBuffer>
  qActiveScratch!: [number, number]
  motionWorkSizeScratch!: [number, number]
  motionWorkAllocScratch!: [number, number]
  dofWorkSizeScratch!: [number, number]
  dofWorkAllocScratch!: [number, number]
  motionWorkSrc!: { texture: GPUTexture; color: GPUTextureView; size: [number, number]; allocSize: [number, number] }
  dofWorkSrc!: { texture: GPUTexture; color: GPUTextureView; size: [number, number]; allocSize: [number, number] }
  kept!: Kept | null
  emptyDepth!: GPUTexture
  noDepth!: GPUTextureView
  scopeBinds!: WeakMap<GPUBindGroup, WeakMap<GPUTextureView, GPUBindGroup>>
  fxPass!: FxPass | null
  fxBuilding!: Promise<boolean> | null
  fxData!: Float32Array<ArrayBuffer>
  spot!: V3
  lookState!: LookState | null
  lookWarming!: Promise<boolean> | null
  lookScratch!: Float32Array<ArrayBuffer>
  brightAuxScratch!: Float32Array<ArrayBuffer>
  motionScratch!: Float32Array<ArrayBuffer>
  dofScratch!: Float32Array<ArrayBuffer>
  exposureScale!: number
  lastExposure!: number
  combatOpticsPass!: CombatOpticsPass | null
  drivingOpticsPass!: DrivingOpticsPass | null
  atmosphereOpticsPass!: AtmosphereOpticsPass | null
}

