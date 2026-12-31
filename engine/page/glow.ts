// The last pass (#163, #165): Linear HDR bloom (Karis-averaged luminance extraction into persistent
// quarter/sixteenth float targets) + calibrated GT7 SDR mapping + lens vignette, grade, tint, and rain.
// Backing bloom targets grow-only so dynamic resolution (`steer`) causes zero GPU texture reallocations.
//
// The spells' own finishing (#226, after Small Magic's page.js, MIT): what the Cleave, a blast, a singularity and
// stopped time do to the whole picture (`PostFx`). It is a second shader module and pipeline, used only in a frame
// some effect is on: with none, or with no `fx` given, the plain pass below draws exactly as it always has.
import { type GlowLookInput, LOOK_UNIFORM_FLOATS, MOTION_UNIFORM_FLOATS, DOF_UNIFORM_FLOATS } from './looks.ts'
import type { CombatOpticsInput } from './combat-optics.ts'
import type { DrivingOpticsInput } from './driving-optics.ts'
import type { AtmosphereOpticsInput } from './atmosphere-optics.ts'
import { type Gpu, withShader, DEPTH } from '../probe/gpu.ts'
import type { GlowPass, GlowSource, PortalMask, WarmFirst5mOptions } from './glow/types.ts'
import { GlowState } from './glow/state.ts'
import { codeOf } from './glow/tonemap.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'
import { draw, warmFirst5m, setExposureScale, releaseScreenTargets, destroy } from './glow/composite.ts'
import { compositeConstants } from './glow/binds.ts'
import { createExposureAndBloom, DAY_EXPOSURE } from './glow/exposure.ts'
import { FX_VEC4S, type PostFx, warmFx } from './glow/lens-fx.ts'
import { warmLook } from './glow/looks.ts'
export { HIST_EXPOSURE_WGSL } from './glow/exposure.ts'
export { BLOOM_SPD_WGSL } from './glow/bloom.ts'
export { DISPLAY_TRANSFORM_WGSL } from './glow/tonemap.ts'
export type { GlowSource, PortalMask, GlowPass } from './glow/types.ts'
export { postFx, fxLive, fxNeedsFullPass, BLAST_INK_COOLDOWN, BLAST_INK_MAX_DIST, blastCanInk, createInkGate, runeAtlas } from './glow/lens-fx.ts'
export type { PostFx, BlastFlashState } from './glow/lens-fx.ts'
export type { DofSettings, GlowLookInput, HeroChassisMask, LookBuffers, LookThemeId, LookThemeSpec } from './looks.ts'
export type { CombatOpticsInput, CombatOpticsStats } from './combat-optics.ts'
export type { DrivingOpticsInput, DrivingOpticsStats } from './driving-optics.ts'
export type { AtmosphereOpticsInput, AtmosphereOpticsStats } from './atmosphere-optics.ts'

/** Draws Linear HDR `from` to swapchain `to` with shared-memory SPD Karis bloom, 64-bin compute HDR histogram auto-exposure, SDR tone mapping, and optional rain. */
export async function glow(gpu: Gpu, opts?: { readonly autoExposure?: boolean }): Promise<GlowPass> {
  const gs = new GlowState()
  gs.gpu = gpu
  gs.opts = opts
  const __glow0 = gs.gpu
  gs.device = __glow0.device
  gs.layout = gs.device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  })
  gs.portalLayout = gs.device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  gs.basePipeLayout = gs.device.createPipelineLayout({ bindGroupLayouts: [gs.layout] })
  gs.portalPipeLayout = gs.device.createPipelineLayout({ bindGroupLayouts: [gs.layout, gs.portalLayout] })
  gs.small = 'rgba16float'
  const __glow1 = await withShader(gs.device, 'glow', codeOf(gs.gpu.canF16), async (module) => {
    const make = (entryPoint: string, format: GPUTextureFormat, constants?: Record<string, number>) =>
      createRenderPipelineAsync(gs.device, {
        label: `glow ${entryPoint}${constants?.RCAS ? ' rcas' : ''}${constants?.RAIN ? ' rain' : ''}`,
        layout: gs.basePipeLayout,
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint, ...(constants ? { constants } : {}), targets: [{ format }] },
      }, { warmPhase: 'boot' })
    const [lastPlain, lastRcas] = await Promise.all([
      make('last', gs.gpu.format, compositeConstants(gs, 0)),
      make('last', gs.gpu.format, compositeConstants(gs, 1)),
    ])
    return { glowMod: module, lastPlain, lastRcas }
  })
  gs.glowMod = __glow1.glowMod
  gs.lastPlain = __glow1.lastPlain
  const lastRcas = __glow1.lastRcas
  gs.COMP_VARIANTS = 8
  gs.lastPipes = [gs.lastPlain, lastRcas, null, null, null, null, null, null]
  gs.lastMaking = Array.from({ length: gs.COMP_VARIANTS }, () => false)
  gs.destroyed = false
  gs.portalBlock = gs.device.createBuffer({ label: 'glow portal', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  gs.portalBinds = new WeakMap<GPUTextureView, GPUBindGroup>()
  gs.portalScratch = new Float32Array(4)
  // Portal pipelines compile lazily via createRenderPipelineAsync on first use so boot pays zero extra modules.
  gs.portalMod = null
  gs.portalModMaking = false
  gs.portalPipes = Array.from({ length: gs.COMP_VARIANTS }, () => null)
  gs.portalMaking = Array.from({ length: gs.COMP_VARIANTS }, () => false)
  gs.portalMaskPipes = [null, null]
  gs.portalMaskMaking = [false, false]
  await createExposureAndBloom(gs)

  gs.kept = null
  gs.emptyDepth = gs.device.createTexture({ label: 'no depth', size: [1, 1], format: DEPTH, usage: GPUTextureUsage.TEXTURE_BINDING })
  gs.noDepth = gs.emptyDepth.createView()
  gs.scopeBinds = new WeakMap<GPUBindGroup, WeakMap<GPUTextureView, GPUBindGroup>>()


  gs.fxPass = null
  gs.fxBuilding = null
  gs.fxData = new Float32Array(FX_VEC4S * 4)
  gs.spot = [0, 0, 0]



  gs.lookState = null
  gs.lookWarming = null
  gs.lookScratch = new Float32Array(LOOK_UNIFORM_FLOATS)
  gs.brightAuxScratch = new Float32Array(4)
  gs.motionScratch = new Float32Array(MOTION_UNIFORM_FLOATS)
  gs.dofScratch = new Float32Array(DOF_UNIFORM_FLOATS)








  gs.exposureScale = 1.0
  gs.veiled = false
  gs.lastExposure = DAY_EXPOSURE
  gs.combatOpticsPass = null
  gs.drivingOpticsPass = null
  gs.atmosphereOpticsPass = null




  return Object.assign(((encoder: GPUCommandEncoder, from: GlowSource, to: GPUTextureView, rain?: number, time?: number, grade?: readonly [number, number], night?: number, tint?: readonly [number, number, number], drive?: number, drift?: number, fx?: PostFx | null, depth?: GPUTextureView | null, portal?: PortalMask | null, look?: GlowLookInput | null, skyDay?: number, gameRate?: number, lowSun?: number, rcas?: number, scope?: readonly [number, number] | "warm", combatOptics?: CombatOpticsInput | null, shelteredSize?: readonly [number, number], drivingOptics?: DrivingOpticsInput | null, atmosphereOptics?: AtmosphereOpticsInput | null) => draw(gs, encoder, from, to, rain, time, grade, night, tint, drive, drift, fx, depth, portal, look, skyDay, gameRate, lowSun, rcas, scope, combatOptics, shelteredSize, drivingOptics, atmosphereOptics)), {
    warmFirst5m: ((opts?: WarmFirst5mOptions) => warmFirst5m(gs, opts)),
    warmFx: (() => warmFx(gs)),
    warmLook: (() => warmLook(gs)),
    setExposureScale: ((scale: number) => setExposureScale(gs, scale)),
    setVeil: (on: boolean) => { gs.veiled = on },
    setAutoExposure: (enabled: boolean) => {
      if (enabled && !gs.autoExposureOn) { gs.resetEyeNext = true; gs.lastEyeTime = -1 }
      gs.autoExposureOn = enabled
    },
    resetAutoExposure: () => { gs.resetEyeNext = true; gs.lastEyeTime = -1 },
    exposureBuffer: gs.eye,
    bloomPyramidTexture: () => gs.kept?.pyrTex ?? null,
    bloomSpreadTexture: () => gs.kept?.spreadTex ?? null,
    exposure: () => gs.lastExposure,
    combatOpticsStats: () => gs.combatOpticsPass?.stats() ?? null,
    drivingOpticsStats: () => gs.drivingOpticsPass?.stats() ?? null,
    atmosphereOpticsStats: () => gs.atmosphereOpticsPass?.stats() ?? null,
    releaseScreenTargets: (() => releaseScreenTargets(gs)),
    destroy: (() => destroy(gs)),
  })
}
