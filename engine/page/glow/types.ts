// What the last pass takes and gives: its source, the portal mask, the draw call and the pass object (#1603: split from glow.ts).
import type { Offscreen } from '../../probe/gpu.ts'
import type { PostFx } from './lens-fx.ts'
import type { GlowLookInput } from '../looks.ts'
import type { CombatOpticsInput, CombatOpticsStats } from '../combat-optics.ts'
import type { DrivingOpticsInput, DrivingOpticsStats } from '../driving-optics.ts'
import type { AtmosphereOpticsInput, AtmosphereOpticsStats } from '../atmosphere-optics.ts'

// Persistent grow-only mipmapped SPD bloom pyramid: caches per-source bind groups in a WeakMap so switching
// between `Offscreen` and TAA's native-res output (or dynamic resolution `steer`) causes zero churn.
export interface Kept {
  alloc: readonly [number, number]
  quarter: readonly [number, number]
  mipCount: number
  pyrTex: GPUTexture
  pyrAllView: GPUTextureView
  pyrMipViews: GPUTextureView[]
  spreadTex: GPUTexture
  spreadView: GPUTextureView
  spdMip0Bg: GPUBindGroup
  spdUpsampleBg: GPUBindGroup
  spdBaseByView: WeakMap<GPUTextureView, GPUBindGroup>
  bindsByTex: WeakMap<GPUTexture, GPUBindGroup[]>
}

// The spells' pass (#226): its own module, pipeline, uniforms, rune atlas and a depth of one pixel for when none is
// given. Built the first time effects are handed in (or by `warmFx`), off the frame; until it is there, and if it
// cannot be built on this device, the plain pass draws and nothing else changes.
export interface FxPass {
  module: GPUShaderModule
  pipeLayout: GPUPipelineLayout
  pipes: (GPURenderPipeline | null)[]
  making: boolean[]
  overlayPipes: (GPURenderPipeline | null)[]
  overlayMaking: boolean[]
  layout: GPUBindGroupLayout
  block: GPUBuffer
  runeTex: GPUTexture
  runes: GPUTextureView
  none: GPUTextureView
  binds: WeakMap<GPUTextureView, GPUBindGroup>
}

// ── Surface-locked Look Themes, Albedo-Preserving Bloom, McGuire Motion Blur & Halo-Free DoF (#601) ──
// Lazily built only when `look` is active or pre-warmed via `warmLook()`: zero extra VRAM or compile cost in plain mode.
export interface LookState {
  lookMod: GPUShaderModule
  lookPipeLayout: GPUPipelineLayout
  lookLayout: GPUBindGroupLayout
  lookPipes: (GPURenderPipeline | null)[]
  lookMaking: boolean[]
  lookUbo: GPUBuffer
  brightAuxLayout: GPUBindGroupLayout
  brightAlbedoPipe: GPURenderPipeline
  brightAuxUbo: GPUBuffer
  motionLayout: GPUBindGroupLayout
  tileMaxPipe: GPUComputePipeline
  neighborMaxPipe: GPUComputePipeline
  motionBlurPipe: GPUComputePipeline
  motionUbo: GPUBuffer
  dofLayout: GPUBindGroupLayout
  dofCocPipe: GPUComputePipeline
  dofGatherPipe: GPUComputePipeline
  dofUbo: GPUBuffer
  dummyVis0Tex: GPUTexture
  dummyVis0: GPUTextureView
  dummyVis1Tex: GPUTexture
  dummyVis1: GPUTextureView
  dummySurfAuxTex: GPUTexture
  dummySurfAux: GPUTextureView
  dummyVelTex: GPUTexture
  dummyVel: GPUTextureView
  dummyDepthTex: GPUTexture
  dummyDepth: GPUTextureView
  dummyColorTex: GPUTexture
  dummyColor: GPUTextureView
  // Grow-only intermediate compute targets (allocated only when motion blur or DoF runs).
  capW: number
  capH: number
  tileW: number
  tileH: number
  tileMaxTex: GPUTexture | null
  tileMaxView: GPUTextureView | null
  neighborMaxTex: GPUTexture | null
  neighborMaxView: GPUTextureView | null
  motionOutTex: GPUTexture | null
  motionOutView: GPUTextureView | null
  dofCocTex: GPUTexture | null
  dofCocView: GPUTextureView | null
  dofOutTex: GPUTexture | null
  dofOutView: GPUTextureView | null
  baBind: GPUBindGroup | null
  baSurfAux: GPUTextureView | null
  baVis1: GPUTextureView | null
  baDepth: GPUTextureView | null
  // Cached motion-blur, DoF, and look-composite bind groups keyed by bound views (#1182).
  mBgTile: GPUBindGroup | null
  mBgNeigh: GPUBindGroup | null
  mBgGather: GPUBindGroup | null
  mVel: GPUTextureView | null
  mDepth: GPUTextureView | null
  mColor: GPUTextureView | null
  mTileOut: GPUTextureView | null
  mNeighOut: GPUTextureView | null
  mOut: GPUTextureView | null
  dBgCoc: GPUBindGroup | null
  dBgGather: GPUBindGroup | null
  dColor: GPUTextureView | null
  dDepth: GPUTextureView | null
  dSurfAux: GPUTextureView | null
  dCocOut: GPUTextureView | null
  dOut: GPUTextureView | null
  lBind: GPUBindGroup | null
  lVis0: GPUTextureView | null
  lVis1: GPUTextureView | null
  lSurfAux: GPUTextureView | null
  lVel: GPUTextureView | null
  lDepth: GPUTextureView | null
}

/** Minimal Linear HDR source accepted by `glow`: satisfied by both `Offscreen` and TAA's native-res resolved output. */
export type GlowSource = Pick<Offscreen, 'texture' | 'color' | 'size'> & {
  readonly allocSize?: readonly [number, number]
  /** Active render resolution that sizes the bloom pyramid (#704); defaults to `size`. */
  readonly bloomSize?: readonly [number, number]
  /** Grow-only backing bound for the bloom pyramid (#704); defaults to `allocSize ?? size`. */
  readonly bloomAllocSize?: readonly [number, number]
}

/** Per-pixel window portal alpha source (the scene offscreen colour buffer's alpha channel) for premultiplied canvas cutout. */
export interface PortalMask {
  readonly view: GPUTextureView
  readonly uvMax: readonly [number, number]
  readonly uvClamp: readonly [number, number]
}

/** The last pass: draws the picture to the screen. */
export type GlowDraw = (
  encoder: GPUCommandEncoder,
  from: GlowSource,
  to: GPUTextureView,
  rain?: number,
  time?: number,
  grade?: readonly [number, number],
  night?: number,
  tint?: readonly [number, number, number],
  drive?: number,
  drift?: number,
  /** What the spells do to the picture this frame; left out, or with nothing on, the plain pass draws. */
  fx?: PostFx | null,
  /** The picture's depth (a texture that can be read: gpu.ts `depthFor`), for what must know how far off things are; left out, nothing is hidden and the seam is not drawn. */
  depth?: GPUTextureView | null,
  /** Optional window-portal alpha mask for YouTube skyscraper cutout (`alphaMode: 'premultiplied'`). */
  portal?: PortalMask | null,
  /** Optional surface-locked Look Theme, McGuire velocity-tile motion blur, halo-free DoF/anamorphic bokeh, and albedo-preserving bloom (#601). */
  look?: GlowLookInput | null,
  /** Solar daylight fraction before weather and indoor overrides. */
  skyDay?: number,
  /** Simulated seconds per wall-clock second. */
  gameRate?: number,
  /** Low-sun lighting weight, reaching one at the horizon. */
  lowSun?: number,
  /** Optional effective perceptual RCAS sharpening strength in `[0, 1]` folded into final composite (#1182). */
  rcas?: number,
  /** Precompile on equip. While looking through the lens, pass the active depth extent before temporal upscaling. */
  scope?: 'warm' | readonly [number, number],
  /** Optional third-person combat optics (half-res ADS bokeh, heat shimmer, thermal/breach optic, #1566). */
  combatOptics?: CombatOpticsInput | null,
  /** Active depth extent while looking out from under cover in rain. */
  shelteredSize?: readonly [number, number],
  /** Optional high-speed driving & street-racing optics (anamorphic night/wet flares + boost chromatic fringe, #1567). */
  drivingOptics?: DrivingOpticsInput | null,
  /** Optional hot-asphalt heat mirage optics (lazy pre-bloom HDR pass, 0 ms when idle/wet/night/Low, #1568). */
  atmosphereOptics?: AtmosphereOpticsInput | null,
) => void

export interface WarmFirst5mOptions {
  readonly optics?: boolean
  readonly scope?: boolean
  readonly atmosphereOptics?: boolean
}

/** The last pass, plus async pre-warm hooks for first-5m variants (`warmFirst5m`), spells (`warmFx`) and stylised looks/motion-blur/DoF (`warmLook`). */
export type GlowPass = GlowDraw & {
  warmFirst5m?(opts?: WarmFirst5mOptions): Promise<void>
  warmFx(): Promise<boolean>
  warmLook(): Promise<boolean>
  setExposureScale(scale: number): void
  /** Softens and dims the picture from the next draw on, or stops: the world behind a weapon wheel the hardware pass draws (#2414). */
  setVeil(on: boolean): void
  /** Enable or disable 64-bin compute HDR log-luminance histogram auto-exposure live (#1557). */
  setAutoExposure(enabled: boolean): void
  /** Reset temporal eye-adaptation state on the next draw (e.g. camera cuts or teleports). */
  resetAutoExposure(): void
  /** GPU buffer holding 4 floats `[finalExposure, adaptGain, avgLogLum, targetGain]` (`COPY_SRC`). */
  readonly exposureBuffer: GPUBuffer
  /** Active mipmapped SPD bloom pyramid texture (for GPU regression parity tests). */
  bloomPyramidTexture(): GPUTexture | null
  /** Active quarter-res combined SPD bloom spread texture (for GPU energy-conservation tests). */
  bloomSpreadTexture(): GPUTexture | null
  /** The exposure the last draw mapped the picture with (before the GPU histogram multiplier, which it does not read back). */
  exposure(): number
  /** Stats from the lazy Render Graph combat optics pass (`null` until first active combat optics frame, #1566). */
  combatOpticsStats(): CombatOpticsStats | null
  /** Stats from the lazy Render Graph driving optics pass (`null` until first active driving optics frame, #1567). */
  drivingOpticsStats(): DrivingOpticsStats | null
  /** Stats from the lazy Render Graph atmosphere optics pass (`null` until first active mirage frame, #1568). */
  atmosphereOpticsStats(): AtmosphereOpticsStats | null
  /** Destroys screen-sized bloom/motion/DoF/optics targets (recreated lazily on next draw) for orientation re-fit or background trim (#1733). */
  releaseScreenTargets(): void
  destroy(): void
}
