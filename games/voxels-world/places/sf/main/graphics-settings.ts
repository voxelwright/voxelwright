// Dynamic resolution governor helpers, render-target sizing, quality tiers, upscaler switching, auto-detect runtime wiring, and Settings/console graphics APIs (#255, #704, #811).
import { offscreen, type Gpu, type Offscreen } from '../../../../../engine/probe/gpu.ts'
import { RESIZE_SETTLE_MS, growScaleFor, planTargetFit } from '../../../../../engine/page/target-fit.ts'
import { shouldDefaultTo30Fps, type AdapterHints, type DisplayHints, type GpuRates, type MemoryTier, type StorageLike } from '../../../../../engine/page/auto-detect.ts'
import { createAutoDetectController, type ApplyTierOutcome, type AutoDetectController, type BootAutoDetectResult } from '../../../../../engine/page/auto-detect-runtime.ts'
import { BUDGET, DEVICE, capCanvasSize } from '../../../../../engine/page/bay.ts'
import { podiumInsets } from '../../../../../engine/page/podium-frame.ts'
import type { DynamicShadows } from '../../../../../engine/page/dynamic-shadows.ts'
import type { WindowEffect } from '../../../../../engine/page/eggs-pictures.ts'
import { isEnvProbeSize, type EnvProbeSize } from '../../../../../engine/page/env-probe.ts'
import type { PacingFeature } from '../../../../../engine/page/features/pacing.ts'
import type { FroxelFogPass } from '../../../../../engine/page/froxel-fog.ts'
import type { VoxelGIPass } from '../../../../../engine/page/gi.ts'
import { probeGpuCapacity } from '../../../../../engine/page/gpu-probe.ts'
import { profileStepMask, createGraphicsSetup, type GraphicsSetupChoice } from '../../../../../engine/page/graphics-setup.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import { MIRRORS, SHADOWS, bounded, type Marcher } from '../../../../../engine/page/march.ts'
import {
  environmentEffects,
  QUALITY_TIERS,
  parseSetup,
  qualityProfileFor,
  type QualityProfile,
  type BudgetTier,
  type CarReflectionQuality,
  type CharPbrLod,
  type FpsLimit,
  type GraphicsSetup,
  type QualityFeatures,
  type QualitySpec,
  type QualityTier,
  type ResolutionPrefs,
} from '../../../../../engine/page/perf-mode.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import { setPipelineRegistryTier } from '../../../../../engine/page/pipeline-registry.ts'
import { QUALITY_STEPS, type PinReason, type QualityStep } from '../../../../../engine/page/res-governor.ts'
import type { RestirDIPass } from '../../../../../engine/page/restir.ts'
import { save } from '../../../../../engine/page/save.ts'
import {
  UPSCALE_MODES,
  UPSCALE_PRESETS,
  type UpscaleMode,
  type UpscalePreset,
  type UpscalePresetSpec,
} from '../../../../../engine/page/taa-config.ts'
import type { TaaPass } from '../../../../../engine/page/taa.ts'
import type { VolumetricClouds } from '../../../../../engine/page/volumetric-clouds.ts'
import { CRISP_DESKTOP_MIN_SCALE, CRISP_PHONE_MIN_SCALE, canvasBudgetFor, legacyFeaturesOf, legacyPresetOf, probeSizeFor, scaleRangeFor } from './boot.ts'

export const RATES = [30, 60, 0] as const
export const WINDOW_EFFECTS: readonly WindowEffect[] = ['ambilight', 'equalizer', 'off']

export { legacyFeaturesOf, legacyPresetOf, probeSizeFor, scaleRangeFor }

export type AutoDetectApi = (() => QualityTier) & {
  run(): Promise<QualityTier>
  readonly testing: boolean
  readonly tier: QualityTier
  readonly rates: GpuRates
  readonly memoryTier: MemoryTier
  readonly probed: boolean
  /** The session's settler (#941): tiers stepped down, eligible play counted and how long the tier has looked exhausted (ms), whether locked to 30, and the tier the player chose where it was lowered. */
  readonly settler: { readonly downshifts: number; readonly locked30: boolean; readonly activeMs: number; readonly floorMs: number; readonly cpuBoundMs: number; readonly exhaustedMs: number; readonly chosen: QualityTier | null; readonly loweredRate: number | null }
}

export interface ResolveGraphicsInput {
  scale?: number
  auto?: boolean
  target?: number
  setup?: GraphicsSetup
  autoDetect?: boolean
  features?: Partial<QualityFeatures>
  limit?: FpsLimit
}

export interface GraphicsResolutionSnapshot {
  pinned: boolean
  pinnedReason: PinReason | null
  floor: number
  /** Applied shader settings and last draw evidence, distinct from the requested preset. */
  effective: {
    tier: QualityTier
    fastShade: boolean
    sparseVis: boolean
    marchDetail: number
    farDetail: number | null
    dynamicShadowsActive: boolean
    froxelFogActive: boolean
    volumetricCloudsActive: boolean
    sharpness: number
    steps: QualityStep[]
    gtaoRan: boolean | null
    giRan: boolean | null
    restirRan: boolean | null
    reflectionsRan: boolean | null
    carReflections: CarReflectionQuality
    shade: Marcher['shadeDrawn'] | null
  }
  scale: number
  auto: boolean
  setup: GraphicsSetup
  autoDetected: boolean
  /** The tier the player chose, where this session lowered it (#941); else null. */
  chosen: QualityTier | null
  /** Session-only locked frame rate once `min` is exhausted (#941); else null. */
  loweredRate: number | null
  detected: QualityTier
  base: QualityTier
  features: QualityFeatures
  limit: FpsLimit
  target: number
  fixed: boolean
  lockedFps: number
  refreshHz: number
}

export interface GraphicsApi {
  readonly presets: readonly QualityTier[]
  get(): QualityTier
  set(preset: string): void
  readonly applying: boolean
  onApplying(fn: (applying: boolean) => void): () => void
  readonly autoDetect: AutoDetectApi
  readonly resolution: {
    get(): GraphicsResolutionSnapshot
    set(to: ResolveGraphicsInput, keep?: boolean): void
  }
  readonly motionBlur: {
    get(): number
    set(strength: number): void
  }
  readonly upscaler: {
    readonly modes: readonly UpscaleMode[]
    readonly presets: readonly UpscalePresetSpec[]
    get(): { mode: UpscaleMode; preset: UpscalePreset | 'custom'; sharpness: number; available: boolean }
    setMode(mode: UpscaleMode): void
    setPreset(preset: UpscalePreset): void
    setSharpness(sharpness: number): void
  }
}

export interface EngineGraphicsApi {
  readonly presets: readonly QualityTier[]
  preset: string
  readonly autoDetect: AutoDetectApi
  readonly autoDetected: boolean
  get features(): QualityFeatures
  set features(patch: Partial<QualityFeatures>)
  get resolution(): GraphicsResolutionSnapshot
  set resolution(to: ResolveGraphicsInput)
  /** Effective environmental settings before per-frame visibility and weather checks. */
  readonly effects: ReturnType<typeof environmentEffects>
  readonly screenMs: number
  readonly pinned: boolean
}

export interface WindowEffectSetting {
  readonly modes: readonly WindowEffect[]
  get(): WindowEffect
  set(mode: WindowEffect): void
}

export interface GraphicsSettingsDeps {
  readonly query: URLSearchParams
  readonly canvas: HTMLCanvasElement
  readonly laid: { readonly w: number; readonly h: number }
  readonly gpu: Gpu
  readonly device: GPUDevice
  readonly march: Pick<
    Marcher,
    'whenWarm' | 'fastShade' | 'autotile' | 'gtao' | 'detail' | 'taaMeta' | 'sparseVis' | 'splitRefl' | 'envProbeStats' | 'setEnvProbeSize'
  > & Partial<Pick<Marcher, 'gtaoRan' | 'giRan' | 'restirRan' | 'reflRan' | 'shadeDrawn' | 'brickSurface' | 'groundTrails' | 'foliageShade' | 'foliageWarp' | 'upperWindow' | 'layeredAsphalt' | 'applyQualityFlags'>>
  readonly farModel?: { detail: number; fineDetail?: boolean }
  readonly over: Pick<Hud, 'notice'>
  readonly pacing: PacingFeature
  readonly off: ReadonlySet<string>
  readonly phone: boolean
  readonly budgetTier: BudgetTier
  readonly hasCompute: boolean
  readonly stageWorkbench: boolean
  readonly podiumHost: boolean
  readonly eagerAll: boolean
  readonly adapterHints: AdapterHints
  readonly bootAuto: Pick<BootAutoDetectResult, 'memoryTier' | 'fingerprint' | 'rates' | 'probed'>
  readonly bootDisplay: DisplayHints
  readonly bootTier: QualityTier
  readonly bootFeatures: QualityFeatures
  readonly initialAutoTier: QualityTier
  readonly hasExplicitTier: boolean
  readonly hasSavedTier: boolean
  readonly savedResPrefs: ResolutionPrefs | null
  readonly savedLegacyGfx: string | null
  readonly savedUpPrefs: { mode?: unknown; sharpness?: unknown; preset?: unknown } | null
  readonly initialActiveMaxCanvasPixels: number
  readonly initialUpscaleMode: UpscaleMode
  readonly initialTaaEnabled: boolean
  readonly initialTaaSharpness: number
  readonly initialUserSetUpscale: boolean
  readonly initialUserSetSharpness: boolean
  readonly initialUserSetMotionBlur: boolean
  readonly initialFastestMs?: number
  readonly getFastestMs?: () => number
  readonly storage?: StorageLike
  readonly getTelemetry: () => Pick<Recorder, 'event'> | null
  readonly getSettingsOpen: () => boolean
  readonly getNearPainted: () => boolean
  readonly getFirstDrawn: () => boolean
  readonly isLost: () => boolean
  readonly setPaused: (paused: boolean) => void
  readonly getWorkCpuMs: () => number
  readonly getFlags: () => number
  readonly setFlags: (flags: number) => void
  readonly getGiOverride: () => boolean | null
  readonly getRestirOverride: () => boolean | null
  readonly getTaaPass: () => TaaPass | null
  readonly getTaaFailed: () => boolean
  readonly ensureTaa: (want: UpscaleMode) => void
  readonly resetTaa: () => void
  readonly getDynShadowsEnabled: () => boolean
  readonly setDynShadowsEnabled: (enabled: boolean) => void
  readonly getDynShadows: () => DynamicShadows | null
  readonly getDynShadowsSize: () => number
  readonly ensureDynShadows: (size?: number) => void
  readonly getVolCloudsEnabled: () => boolean
  readonly setVolCloudsEnabled: (enabled: boolean) => void
  readonly getVolClouds: () => VolumetricClouds | null
  readonly ensureVolClouds: () => void
  readonly getFroxelFogEnabled: () => boolean
  readonly setFroxelFogEnabled: (enabled: boolean) => void
  readonly getFroxelFog: () => FroxelFogPass | null
  readonly ensureFroxelFog: (dims?: readonly [number, number, number]) => void
  readonly getGiPass: () => VoxelGIPass | null
  readonly ensureGiPass: () => void
  readonly getRestirPass: () => RestirDIPass | null
  readonly ensureRestirPass: () => void
  readonly releaseDisabledPasses?: (active: { dynShadows: boolean; volClouds: boolean; froxelFog: boolean; gi: boolean; restir: boolean }) => void
  readonly getOpeningPasses: () => readonly (Promise<unknown> | null)[]
  readonly getTaaMs: () => number
  readonly getLastFroxelFogActive: () => boolean
  readonly getFroxelFogMs: () => number
  readonly getLastDynShadowActive: () => boolean
  readonly getDynShadowsMs: () => number
  readonly getLastVolCloudsActive: () => boolean
  readonly getVolCloudsMs: () => number
  readonly onWakeEggsAudio?: () => void
  /** Called whenever the active graphics quality tier settles or changes (e.g. to lazy-mount `hw-ui` when leaving `min`, #1573). */
  readonly onTierChanged?: (tier: QualityTier, spec: QualitySpec) => void
  /** Sets each pass the applied settings added once (#1658). `covered` answers whether the notice is still up. */
  readonly warmNewPasses?: (covered: () => boolean) => Promise<unknown>
  readonly onUpscaleModeChanged?: (mode: UpscaleMode) => void
  /** Propagates Track C character PBR LOD tier (`'low' | 'med' | 'high'`) to `characters.ts` (#1600). */
  readonly onCharPbrLod?: (lod: CharPbrLod) => void
  /** Releases downstream screen-sized targets (march, TAA, glow, far) before an orientation re-fit or background hide (#1733). */
  readonly onReleaseScreenTargets?: () => void
}

export interface GraphicsSettingsController {
  scale: number
  readonly activeTier: QualityTier
  readonly activeFeatures: QualityFeatures
  readonly activeSpec: QualityProfile
  readonly activeMaxCanvasPixels: number
  readonly autoTier: QualityTier
  upscaleMode: UpscaleMode
  pendingUpscaleMode: UpscaleMode
  taaEnabled: boolean
  taaSharpness: number
  userSetUpscale: boolean
  userSetSharpness: boolean
  userSetMotionBlur: boolean
  readonly windowEffect: WindowEffect
  readonly target: Offscreen | null
  readonly fixed: boolean
  readonly clocked: boolean
  readonly drawnScale: { renderScale: number; shed: number }
  fastestMs: number
  readonly choice: GraphicsSetupChoice
  readonly settingsApplying: boolean
  readonly pendingSettingsApply: boolean
  readonly autoDetectCtrl: AutoDetectController
  readonly autoDetectApi: AutoDetectApi
  readonly graphics: GraphicsApi
  readonly engineGraphics: EngineGraphicsApi
  readonly windowEffectSetting: WindowEffectSetting
  fixedGpuMs(): number
  steer(budget: number, gap: number, calm?: boolean, heldMs?: number, arriving?: boolean, workMs?: number): void
  shedding(step: QualityStep): boolean
  setVehiclePreview(active: boolean): void
  fit(): Offscreen
  /** Fits or reallocates screen targets; on phone orientation flips, destroys old targets and returns `null` for ~1 frame while the GPU queue drains (#1733). */
  fitOrDrain(allowDrain: boolean): Offscreen | null
  /** Releases the offscreen HDR target and all downstream screen-sized targets (recreated lazily on next frame, #1733). */
  releaseScreenTargets(): void
  setWindowEffect(mode: WindowEffect, keep?: boolean): void
  steered(): boolean
  keepResolution(): void
  keepUpscaler(): void
  setUpscaleMode(next: UpscaleMode, keep?: boolean): void
  setUpscaleSharpness(v: number, keep?: boolean): void
  currentUpscalePreset(): UpscalePreset | 'custom'
  setUpscalePreset(id: UpscalePreset, keep?: boolean): void
  applyTier(tier: QualityTier, features: QualityFeatures, keep?: boolean): void
  resolve(to: ResolveGraphicsInput, keep?: boolean): void
  keptGraphics(): void
  currentDisplayHints(): DisplayHints
  onSettingsOpenChanged(open: boolean): void
  onViewportChanged(): void
  /** Rebinds GPU handles and re-applies active quality/upscale/window-effect state after `device.lost` recovery (#1495). */
  rebindGpu(next: {
    readonly gpu: Gpu
    readonly device: GPUDevice
    readonly march: GraphicsSettingsDeps['march']
    readonly farModel?: { detail: number; fineDetail?: boolean }
    readonly hasCompute: boolean
  }): void
  /** Destroys the offscreen scene target and clears pending UI timers for device teardown/recovery. */
  destroy(): void
}

/** Coordinates dynamic resolution, render-target allocation, quality tiers, upscaler state, persistence, and Settings/auto-detect APIs. */
export function createGraphicsSettings(deps: GraphicsSettingsDeps): GraphicsSettingsController {
  const {
    query, canvas, laid, over, pacing, off, phone,
    budgetTier, stageWorkbench, podiumHost, eagerAll,
    adapterHints, bootAuto, bootDisplay, bootTier, bootFeatures,
    hasExplicitTier, hasSavedTier, savedResPrefs, savedLegacyGfx, savedUpPrefs,
    getTelemetry, getSettingsOpen, getNearPainted, getFirstDrawn, isLost, setPaused,
    getWorkCpuMs, getFlags, setFlags, getGiOverride, getRestirOverride,
    getTaaPass, getTaaFailed, ensureTaa, resetTaa,
    getDynShadowsEnabled, setDynShadowsEnabled, getDynShadows, getDynShadowsSize, ensureDynShadows,
    getVolCloudsEnabled, setVolCloudsEnabled, getVolClouds, ensureVolClouds,
    getFroxelFogEnabled, setFroxelFogEnabled, getFroxelFog, ensureFroxelFog,
    getGiPass, ensureGiPass, getRestirPass, ensureRestirPass, releaseDisabledPasses, getOpeningPasses,
    getTaaMs, getLastFroxelFogActive, getFroxelFogMs, getLastDynShadowActive, getDynShadowsMs,
    getLastVolCloudsActive, getVolCloudsMs,
  } = deps
  let { gpu, device, march, farModel, hasCompute } = deps
  const storage = deps.storage ?? save.prefs

  const detailPinned = query.has('detail')
  const farDetailPinned = query.has('fardetail')
  const profileFor = (tier: QualityTier, features: QualityFeatures) => qualityProfileFor(tier, features, {
    phone, xr: budgetTier === 'xr', hasCompute, stageWorkbench, query,
    // GI's override is not baked in: consumers apply `getGiOverride() ?? profile.gi`, so ReSTIR's default stays the tier's own
    // when GI is turned off and on again (#1664).
    restirOverride: getRestirOverride(),
  })
  const probeSizeAsked = Number(query.get('probeSize'))
  const upscalePinned = query.has('taa')
  const sharpPinned = query.has('taa_sharp')

  // ── Drawing / Scale governor ─────────────────────────────────────────────
  // How many pixels are marched for each pixel shown, each way. Unless the address fixes it (`?scale=`, which pins the
  // governor) or the Settings pin it, pacing's dynamic resolution governor (res-governor.ts, #704) sets it each frame:
  // fewer pixels when a view is dear, so the frame rate holds, and all of them when it is cheap.
  const fixed = query.has('scale')
  let scale = bounded(query.get('scale'), phone ? CRISP_PHONE_MIN_SCALE : CRISP_DESKTOP_MIN_SCALE, 0.25, 1.5)
  // `?scale=` pins the governor for the visit; otherwise the page opens at the governor's scale.
  if (fixed) pacing.governor.pin(scale, 'query-scale')
  else scale = pacing.governor.scale

  // A phone's GPU clock is not to be believed: the iPhone's read 0.01 to 10 ms for the same work from one second to the next.
  // Without it the governor steers on late intervals alone; touchscreen laptops/desktops stay clocked.
  const clocked = gpu.canTime && DEVICE !== 'phone'
  /** What the pace probe records of the frame's resolution (one object, rewritten: the recorder allocates nothing). */
  const drawnScale = { renderScale: 1, shed: 0 }

  let activeTier: QualityTier = bootTier
  let activeSpec = profileFor(bootTier, bootFeatures)
  let applied = activeSpec
  let activeFeatures: QualityFeatures = { ...bootFeatures, fastShade: activeSpec.fastShade }
  let previewTsr = false
  let activeMaxCanvasPixels = deps.initialActiveMaxCanvasPixels
  let autoTier: QualityTier = deps.initialAutoTier
  let upscaleMode: UpscaleMode = deps.initialUpscaleMode
  let pendingUpscaleMode: UpscaleMode = upscaleMode
  /** Active upscaler preset ceiling while Dynamic Resolution is ON (`null` = full dynamic range `'auto'`, #1598). */
  let upscalePreset: UpscalePreset | null = null
  let taaEnabled = deps.initialTaaEnabled
  let taaSharpness = deps.initialTaaSharpness
  let userSetUpscale = deps.initialUserSetUpscale
  let userSetSharpness = deps.initialUserSetSharpness
  let userSetMotionBlur = deps.initialUserSetMotionBlur
  let fastestMs = deps.initialFastestMs ?? (1000 / 60)

  const upscalePresetScale = (id: UpscalePreset | null): number | null => {
    if (!id || id === 'auto') return null
    return UPSCALE_PRESETS.find((p) => p.id === id)?.scale ?? null
  }
  const rangeFor = (mode: UpscaleMode, profile = activeSpec) => {
    const mask = profileStepMask(profile, mode !== 'off' && hasCompute && !sharpPinned && taaSharpness > 0,
      !detailPinned || (!!farModel && !farDetailPinned))
    return scaleRangeFor(mode, profile.tier, profile.fastShade, phone, upscalePresetScale(upscalePreset), mask)
  }
  const shedByGovernor = (step: QualityStep) => {
    const i = QUALITY_STEPS.indexOf(step)
    const { shed, range } = pacing.governor
    return shed > i && (range.stepMask === undefined || !!(range.stepMask & (1 << i)))
  }
  const shedding = (step: QualityStep) => {
    if (off.has('shedAll') || off.has(step) || shedByGovernor(step)) return true
    if (step === 'restirOff') return activeSpec.fastShade || !(getRestirOverride() ?? activeSpec.restir)
    if (step === 'giOff' || step === 'giHalfRate' || step === 'giFarLean') return activeSpec.fastShade || !(getGiOverride() ?? activeSpec.gi)
    if (step === 'fogHalfRate') return !activeSpec.froxelFog
    return activeSpec.fastShade && (step === 'sunTilesHalfShare' || step === 'lightsBudget')
  }
  // GTAO is a shade pipeline override. Turning it off would compile a new variant and
  // revive the expensive openness trace. Both controls below are uniform-only.
  const effectiveSharpness = () => !sharpPinned && shedding('rcasOff') ? 0 : taaSharpness
  let coarse = false
  const syncDetail = (force = false) => {
    const next = shedding('coarseDetail')
    if (!force && next === coarse) return
    coarse = next
    const detail = coarse ? applied.coarseDetail : applied
    if (!detailPinned) march.detail = detail.marchDetail
    if (farModel && !farDetailPinned) farModel.detail = detail.farDetail
  }
  const effective = (): GraphicsResolutionSnapshot['effective'] => ({
    tier: applied.tier, fastShade: march.fastShade, sparseVis: march.sparseVis, marchDetail: march.detail,
    farDetail: farModel?.detail ?? null, dynamicShadowsActive: getLastDynShadowActive(),
    froxelFogActive: getLastFroxelFogActive(), volumetricCloudsActive: getLastVolCloudsActive(),
    sharpness: taaEnabled ? effectiveSharpness() : 0, steps: QUALITY_STEPS.filter(shedByGovernor),
    gtaoRan: march.gtaoRan ?? null, giRan: march.giRan ?? null, restirRan: march.restirRan ?? null,
    reflectionsRan: march.reflRan ?? null, carReflections: applied.carReflections, shade: march.shadeDrawn ?? null,
  })
  let reported: QualityProfile | null = null
  let reportedReason: PinReason | null = null
  let reportedShed = 0
  /** The output-size passes the clock timed (TAA, froxel fog, dynamic shadows, clouds), ms: the part of the GPU's cost a scale does not change. */
  const fixedGpuMs = () =>
    (taaEnabled && getTaaPass() ? getTaaMs() : 0)
    + (getLastFroxelFogActive() ? getFroxelFogMs() * (shedding('fogHalfRate') ? 0.5 : 1) : 0)
    + (getLastDynShadowActive() ? getDynShadowsMs() : 0)
    + (getLastVolCloudsActive() ? getVolCloudsMs() : 0)

  const governorFrameInput = { budgetMs: 0, intervalMs: 0, workCpuMs: 0, calm: false, heldMs: 0, workMs: 0, arriving: false, refreshMs: 0, slowestMs: 0, asked: false }
  const steer = (budget: number, gap: number, calm = false, heldMs = 0, arriving = false, workMs = heldMs) => {
    const governor = pacing.governor, prevShed = governor.shed, was = scale
    governorFrameInput.budgetMs = budget
    governorFrameInput.intervalMs = gap
    governorFrameInput.workCpuMs = getWorkCpuMs()
    governorFrameInput.calm = calm
    governorFrameInput.heldMs = heldMs
    governorFrameInput.workMs = workMs
    governorFrameInput.arriving = arriving
    governorFrameInput.refreshMs = pacing.refreshKnown ? pacing.refreshMs : 0
    governorFrameInput.slowestMs = pacing.slowestMs
    governorFrameInput.asked = pacing.limited
    const changed = governor.frame(governorFrameInput)
    pacing.feed.frame(governorFrameInput, governor.scale, governor.shed, governor.lockMs)
    scale = governor.scale
    syncDetail()
    if (reported !== applied || reportedReason !== governor.pinnedReason || governor.shed !== reportedShed) {
      const telemetry = getTelemetry()
      if (telemetry) {
        reported = applied
        reportedReason = governor.pinnedReason
        reportedShed = governor.shed
        telemetry.event('graphics_effective', {
          ...effective(), role: governor.role, pinned: governor.pinned, pinnedReason: reportedReason, floor: governor.floor, scale,
        })
      }
    }
    if (changed && (Math.abs(scale - was) >= 0.045 || governor.shed !== prevShed)) {
      getTelemetry()?.event('scale_changed', { scale: Math.round(scale * 100) / 100, auto: true, shed: governor.shed })
    }
  }

  let target: Offscreen | null = null
  // What the targets are allocated for: the tier's largest render scale, so that the governor's steps never reallocate.
  // `?targetcap=0.5` allocates them for less (an experiment, #957: does a pass pay for the pixels it is allocated or
  // the pixels it draws?); a scale over it grows them, as ever.
  const allocScale = query.has('targetcap') ? bounded(query.get('targetcap'), BUDGET.maxRenderScale, 0.25, 1.5) : BUDGET.maxRenderScale
  let fitWas = false
  let lastFitLaidW = -1
  let lastFitLaidH = -1
  let lastFitDpr = -1
  let lastFitMaxPx = -1
  /** When the canvas last changed size (#1733): the targets grow only once it has held one size for `RESIZE_SETTLE_MS`. */
  let laidChangedAt = -Infinity
  let lastFitShelfOpen = false
  let fitW = 1
  let fitH = 1
  let drainOnResume = false
  let drainingTargets = false
  let drainGen = 0
  const fitSize: [number, number] = [1, 1]
  const fitGrow: [number, number] = [1, 1]
  const fitCap: [number, number] = [1, 1]
  const fitInit: [number, number] = [1, 1]

  const releaseScreenTargets = (): void => {
    if (!target) return
    target?.destroy()
    target = null
    deps.onReleaseScreenTargets?.()
  }

  const clearDrain = (): void => {
    drainGen++
    drainingTargets = false
  }
  const startTargetDrain = (): void => {
    const q = device.queue
    if (!q || typeof q.onSubmittedWorkDone !== 'function') return
    clearDrain()
    const gen = drainGen
    drainingTargets = true
    const finish = () => {
      if (gen !== drainGen) return
      drainingTargets = false
    }
    const afterQueue = () => {
      if (gen !== drainGen) return
      // Wait one animation frame after GPU work completes so WebKit/Metal's compositor turns a frame and
      // reclaims the previous orientation's destroyed IOSurfaces before allocating the rotated targets (#2641).
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(finish)
      else finish()
    }
    // Keep allocation blocked until submitted GPU work actually completes (or device-loss recovery calls `clearDrain`),
    // so a stalled GPU never holds both orientations' targets simultaneously (#1733).
    void q.onSubmittedWorkDone().then(afterQueue, afterQueue)
  }

  const fitOrDrain = (allowDrain: boolean): Offscreen | null => {
    if (drainOnResume) {
      // Issue the fence on the live queue, never across a WebKit suspension.
      drainOnResume = false
      if (allowDrain) startTargetDrain()
    }
    if (allowDrain && drainingTargets) return null
    // (At most two device pixels a CSS pixel, #81: a phone's three draws 2.25 times the pixels for little to see.
    // On `min` / `igpu`, `activeMaxCanvasPixels` caps the backing store so the display compositor upscales for free, #811.)
    const dpr = Math.min(devicePixelRatio || 1, 2)
    const maxPx = Math.min(BUDGET.maxCanvasPixels, previewTsr && !phone ? Math.max(activeMaxCanvasPixels, 1280 * 720) : activeMaxCanvasPixels)
    if (laid.w !== lastFitLaidW || laid.h !== lastFitLaidH || dpr !== lastFitDpr || maxPx !== lastFitMaxPx) {
      const capped = capCanvasSize(laid.w * dpr, laid.h * dpr, maxPx)
      fitW = capped[0]
      fitH = capped[1]
      // (A turned phone, or its address bar: told to the crash box once a burst of sizes, with the GPU ledger beside it, #1733.)
      if (lastFitLaidW >= 0) {
        const t = performance.now()
        if (t - laidChangedAt >= RESIZE_SETTLE_MS) getTelemetry()?.event('resize', { w: laid.w, h: laid.h, dpr, px: [fitW, fitH] })
        // (The podium's shelf opening or closing is one jump, not a burst: held, the old picture would show stretched.)
        const shelfOpen = podiumInsets.clear > 0
        laidChangedAt = shelfOpen === lastFitShelfOpen ? t : -Infinity
        lastFitShelfOpen = shelfOpen
      }
      lastFitLaidW = laid.w
      lastFitLaidH = laid.h
      lastFitDpr = dpr
      lastFitMaxPx = maxPx
    }
    // After a background trim there is no old target to stretch. A changed
    // viewport must settle before we rebuild, just as it does on rotation.
    if (allowDrain && phone && !target && performance.now() - laidChangedAt < RESIZE_SETTLE_MS) return null
    // (While the canvas is still changing size, its backing store keeps the last settled size and the browser stretches
    // it: the swapchain and what follows the canvas (TAA history, interpolation) are made once a turn, #1733.)
    const holding = target !== null && canvas.width > 1 && performance.now() - laidChangedAt < RESIZE_SETTLE_MS
    const w = holding ? canvas.width : fitW, h = holding ? canvas.height : fitH
    fitSize[0] = Math.max(1, Math.round(w * scale))
    fitSize[1] = Math.max(1, Math.round(h * scale))
    // (`engine.off` `targetFit`: the targets allocated at the size drawn, to cost the allocation in one page. They are
    // made anew when it is switched and whenever the scale then moves: a measurement, not a way to run.)
    const fitted = off.has('targetFit')
    if (target && (fitted !== fitWas || (fitted && (target.allocSize[0] !== fitSize[0] || target.allocSize[1] !== fitSize[1])))) { target.destroy(); target = null }
    fitWas = fitted
    // Allocate for the highest scale reachable now (pinned scale when manual, else governor ceiling bounded by allocScale),
    // both at boot and on resize (#1733), so a pinned 0.67 phone never over-allocates 1.0x render targets.
    const growScale = fitted ? scale : growScaleFor({ pinned: fixed || pacing.governor.pinned, scale, governorMax: pacing.governor.range.max, allocScale })
    fitCap[0] = Math.max(fitSize[0], Math.round(w * growScale))
    fitCap[1] = Math.max(fitSize[1], Math.round(h * growScale))
    if (!target) {
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      fitInit[0] = fitCap[0]
      fitInit[1] = fitCap[1]
      target = offscreen(gpu, fitInit, gpu.sceneFormat)
      target.resize(fitSize)
    } else {
      const plan = planTargetFit({ draw: fitSize, alloc: target.allocSize, cap: fitCap, maxPixels: phone ? maxPx : undefined, sinceResizeMs: fitted ? Infinity : performance.now() - laidChangedAt })
      if (plan.grow) {
        fitGrow[0] = plan.grow[0]
        fitGrow[1] = plan.grow[1]
        // (Written to the crash box before the textures are made: if they are what the phone cannot hold, it says so.)
        getTelemetry()?.event('targets_grown', { from: [target.allocSize[0], target.allocSize[1]], to: [fitGrow[0], fitGrow[1]], ...(plan.refit ? { refit: true } : {}) })
        if (plan.refit) {
          // Orientation / aspect flip: destroy old targets before allocating exact new-orientation targets so we never
          // bloat into a maxW x maxH union square, and drain the GPU queue on phone so old & new VRAM don't overlap (#1733).
          releaseScreenTargets()
          // Resizing clears the canvas. Leave the last frame up until the next allocation.
          if (allowDrain && phone && typeof device.queue?.onSubmittedWorkDone === 'function') {
            startTargetDrain()
            return null
          }
          if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
          target = offscreen(gpu, fitGrow, gpu.sceneFormat)
        } else {
          if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
          target.resize(fitGrow)
        }
      } else {
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
        if (plan.settling) {
          fitSize[0] = plan.draw[0]
          fitSize[1] = plan.draw[1]
        }
      }
      target.resize(fitSize)
    }
    return target
  }

  const fit = (): Offscreen => fitOrDrain(false)!

  // ── Graphics / Settings / Auto-detect ────────────────────────────────────
  let windowEffect: WindowEffect = 'ambilight'
  const setWindowEffect = (mode: WindowEffect, keep = true) => {
    if (!WINDOW_EFFECTS.includes(mode)) return
    windowEffect = mode
    if (keep) try { storage.setItem?.('village.windowEffect', mode) } catch { /* this visit only */ }
    deps.onWakeEggsAudio?.()
  }

  const steered = () => !fixed && !pacing.governor.pinned
  const syncCanvasBudget = () => {
    activeMaxCanvasPixels = canvasBudgetFor(activeSpec, budgetTier, steered(), bootAuto, bootDisplay, adapterHints)
  }
  // Save the player's Screen choice independently of the live governor. A quality change during
  // a showroom, ?scale= or external override must never turn a temporary pin into a saved scale.
  let resolution = { auto: savedResPrefs?.auto ?? true, scale: savedResPrefs?.scale }
  const keepResolution = () => {
    try { storage.setItem?.('village.resolution', JSON.stringify({ ...choice.kept(), ...resolution })) } catch { /* this visit only */ }
  }
  const keepUpscaler = () => {
    // The mode is kept only where the player set it: a tier lowered for the session (#941) may run without the upscaler,
    // and a Sharpness edit then must not save that as theirs (boot reads a kept mode as the player's choice).
    try {
      storage.setItem?.('village.upscaler', JSON.stringify({
        ...(userSetUpscale ? { mode: upscaleMode } : {}),
        ...(upscalePreset && steered() ? { preset: upscalePreset } : {}),
        sharpness: taaSharpness,
      }))
    } catch { /* this visit only */ }
  }

  let settingsApplying = false
  let pendingSettingsApply = false
  let settingsApplyGen = 0
  let lastApply: Promise<ApplyTierOutcome> | null = null
  let settingsNoticeClear: (() => void) | void = undefined
  const applyingListeners = new Set<(busy: boolean) => void>()

  const setSettingsApplying = (busy: boolean) => {
    if (settingsApplying === busy) return
    settingsApplying = busy
    if (!busy) {
      settingsNoticeClear?.()
      settingsNoticeClear = undefined
    } else if (!getSettingsOpen()) {
      settingsNoticeClear?.()
      settingsNoticeClear = over.notice('Applying graphics settings, please wait…', 15_000)
    }
    for (const fn of applyingListeners) {
      try { fn(busy) } catch { /* ignore listener errors */ }
    }
  }

  const onSettingsOpenChanged = (open: boolean) => {
    if (!open && settingsApplying && !settingsNoticeClear) {
      settingsNoticeClear = over.notice('Applying graphics settings, please wait…', 15_000)
    } else if (open && settingsNoticeClear) {
      settingsNoticeClear()
      settingsNoticeClear = undefined
    }
  }

  const waitForPaint = () => new Promise<void>((resolvePaint) => {
    let done = false
    const finish = () => { if (done) return; done = true; resolvePaint() }
    const timer = setTimeout(finish, 80)
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => setTimeout(() => { clearTimeout(timer); finish() }, 0))
    }
  })

  const finishSettingsApply = async (
    gen: number,
    startedAt: number,
    extra: readonly (Promise<unknown> | null)[] = [],
    awaitOpeningPasses = true,
  ): Promise<ApplyTierOutcome> => {
    let failed = false
    const deadline = startedAt + 15_000
    const withTimeout = <T>(p: Promise<T>, capMs = Infinity): Promise<T | 'timeout'> => {
      const left = Math.min(capMs, Math.max(0, deadline - performance.now()))
      if (!left) return Promise.resolve('timeout')
      let timer: ReturnType<typeof setTimeout> | undefined
      return Promise.race([
        p.finally(() => { if (timer !== undefined) clearTimeout(timer) }),
        new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), left) }),
      ])
    }
    if (isLost()) {
      if (gen === settingsApplyGen) setSettingsApplying(false)
      return 'failed'
    }
    const pending: Promise<unknown>[] = [
      march.whenWarm(),
      ...extra.filter((p): p is Promise<unknown> => p !== null),
    ]
    // Only wait on secondary pass openings when the target tier actually enables them (#1272):
    // switching down to `min` disables volClouds/dynShadows/froxelFog/GI/ReSTIR/TSR, so waiting on
    // abandoned heavy-tier pass compiles from the previous preset caused `min` to time out on WebKit.
    if (awaitOpeningPasses) {
      for (const p of getOpeningPasses()) {
        if (p) pending.push(p)
      }
    }
    if (pending.length) {
      const settled = await withTimeout(Promise.allSettled(pending))
      if (settled === 'timeout' || settled.some((r) => r.status === 'rejected')) failed = true
    }
    if (gen !== settingsApplyGen) return 'superseded'
    if (isLost()) {
      setSettingsApplying(false)
      return 'failed'
    }
    // Under the notice, within the same deadline, so play does not pay the new passes' first use.
    if (deps.warmNewPasses) {
      let covered = true
      await withTimeout(deps.warmNewPasses(() => covered && gen === settingsApplyGen))
      covered = false
      if (gen !== settingsApplyGen) return 'superseded'
    }
    // Let one rendered frame submit with the newly warmed pipelines and wait briefly for the GPU queue to drain.
    const painted = await withTimeout(waitForPaint())
    if (painted === 'timeout') failed = true
    if (gen !== settingsApplyGen) return 'superseded'
    if (!isLost() && typeof device.queue.onSubmittedWorkDone === 'function') {
      const drained = await withTimeout(device.queue.onSubmittedWorkDone().then(() => 'ok' as const, () => 'err' as const), 4_000)
      if (drained === 'err' || isLost()) failed = true
    }
    if (gen !== settingsApplyGen) return 'superseded'
    const minWait = 220 - (performance.now() - startedAt)
    if (minWait > 0) await new Promise<void>((r) => setTimeout(r, minWait))
    if (gen !== settingsApplyGen) return 'superseded'
    setSettingsApplying(false)
    return failed ? 'failed' : 'ok'
  }

  const setUpscaleMode = (next: UpscaleMode, keep = true) => {
    if (!(UPSCALE_MODES as readonly string[]).includes(next)) return
    if (keep) { userSetUpscale = true; previewTsr = false }
    const taaPass = getTaaPass()
    if (next !== 'off' && !taaPass && hasCompute) {
      upscaleMode = next
      pendingUpscaleMode = next
      taaEnabled = false
      pacing.governor.setRange(rangeFor(next))
      const painted = LOCAL && !stageWorkbench ? getNearPainted() : getFirstDrawn()
      const canWarmTaa = painted || eagerAll
      const canDeferTaa = painted && !bootingGraphics
      if (canWarmTaa) {
        if (canDeferTaa) {
          const gen = ++settingsApplyGen
          const startedAt = performance.now()
          pendingSettingsApply = true
          setSettingsApplying(true)
          lastApply = waitForPaint().then(async (): Promise<ApplyTierOutcome> => {
            if (gen !== settingsApplyGen) return 'superseded'
            pendingSettingsApply = false
            ensureTaa(next)
            return await finishSettingsApply(gen, startedAt)
          })
        } else {
          ensureTaa(next)
        }
      }
      if (keep) keepUpscaler()
      return
    }
    const actual: UpscaleMode = next !== 'off' && !taaPass ? 'off' : next
    const prev = upscaleMode
    upscaleMode = actual
    pendingUpscaleMode = actual
    taaEnabled = actual !== 'off' && !!taaPass
    if (prev !== actual) {
      resetTaa()
      deps.onUpscaleModeChanged?.(actual)
      pacing.governor.setRange(rangeFor(actual))
      if (steered()) scale = pacing.governor.scale
      getTelemetry()?.event('upscaler_changed', { from: prev, to: actual })
    }
    if (keep) keepUpscaler()
  }

  const setUpscaleSharpness = (v: number, keep = true) => {
    if (keep) userSetSharpness = true
    const clamped = Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 100) / 100
    taaSharpness = clamped
    pacing.governor.setRange(rangeFor(upscaleMode))
    if (keep) keepUpscaler()
  }

  const currentUpscalePreset = (): UpscalePreset | 'custom' => {
    if (steered()) return upscalePreset ?? 'auto'
    for (const p of UPSCALE_PRESETS) {
      if (p.scale !== null && Math.abs(scale - p.scale) < 0.015) return p.id
    }
    return 'custom'
  }

  const setUpscalePreset = (id: UpscalePreset, keep = true) => {
    const spec = UPSCALE_PRESETS.find((p) => p.id === id)
    if (!spec) return
    if (spec.auto) {
      if (!steered()) return
      upscalePreset = null
      pacing.governor.setRange(rangeFor(upscaleMode))
      resolve({ auto: true }, keep)
      if (keep) keepUpscaler()
      return
    }
    if (spec.scale === null) return
    // Strictly honor Dynamic Resolution OFF (#1598): only when Dynamic Resolution is already ON does an upscaler
    // preset act as a governor ceiling/target instead of pinning the governor off.
    if (!steered()) {
      upscalePreset = null
      resolve({ auto: false, scale: spec.scale }, keep)
      if (keep) keepUpscaler()
      return
    }
    const prevScale = scale
    const prevPreset = upscalePreset
    upscalePreset = id
    pacing.governor.setRange(rangeFor(upscaleMode))
    scale = pacing.governor.scale
    if (scale !== prevScale || upscalePreset !== prevPreset) {
      getTelemetry()?.event('scale_changed', { scale: Math.round(scale * 100) / 100, auto: true, target: pacing.rate, preset: id, manual: true })
    }
    if (keep) {
      keepUpscaler()
      keepResolution()
    }
  }

  let bootingGraphics = false
  let pendingBootTier: { tier: QualityTier; features: QualityFeatures } | null = null

  const applyTier = (tier: QualityTier, features: QualityFeatures, keep = true) => {
    if (bootingGraphics) {
      activeTier = tier
      activeFeatures = features
      // The warmup and lazy passes read `activeSpec` for GI and ReSTIR (#1664): keep it the answer for the tier they will be told.
      activeSpec = profileFor(tier, features)
      pendingBootTier = { tier, features }
      return
    }
    const prev = activeTier
    const tierProfile = profileFor(tier, features)
    activeTier = tier
    activeFeatures = { ...features, fastShade: tierProfile.fastShade }
    activeSpec = tierProfile
    setPipelineRegistryTier(gpu.device, tier)
    const painted = LOCAL && !stageWorkbench ? getNearPainted() : getFirstDrawn()
    const canWarmNow = painted || eagerAll
    syncCanvasBudget()
    setFlags((getFlags() & ~(SHADOWS | MIRRORS)) | (tierProfile.shadows ? SHADOWS : 0) | (tierProfile.mirrors ? MIRRORS : 0))
    const { effects, dynShadows: nextDynShadowsEnabled, volClouds: nextVolCloudsEnabled,
      froxelFog: nextFroxelFogEnabled, gi: nextGi, restir: nextRestir } = tierProfile
    setDynShadowsEnabled(nextDynShadowsEnabled)
    setVolCloudsEnabled(nextVolCloudsEnabled)
    setFroxelFogEnabled(nextFroxelFogEnabled)
    if (!sharpPinned && !userSetSharpness) taaSharpness = tierProfile.taaSharp ? 0.34 : 0
    const nextRange = rangeFor(upscaleMode, tierProfile)
    pacing.governor.setRange(nextRange, prev !== tier)
    // setRange enforces crisp floors only while driving. Manual scales survive every tier.
    if (steered()) scale = pacing.governor.scale
    deps.onCharPbrLod?.(tierProfile.charPbrLod)
    if (prev !== tier) {
      getTelemetry()?.event('graphics_changed', { from: prev, to: tier })
      deps.onTierChanged?.(tier, tierProfile)
    }
    if (keep) try { storage.setItem?.('village.graphics', tier) } catch { /* this visit only */ }

    const { fastShade: nextFastShade, autotile: nextAutotile, gtao: nextGtao,
      sparseVis: nextSparseVis, splitRefl: nextSplitRefl, upperWindow: nextUpperWindow } = tierProfile
    const nextBrickSurface = effects.brickSurface !== 'off'
    const nextGroundTrails = effects.groundTrails !== 'off'
    const nextWind = effects.windField
    const nextWarp = effects.foliageWarp
    const nextLayeredAsphalt = effects.roadSurface !== 'basic'
    const froxelFog = getFroxelFog()
    const volClouds = getVolClouds()
    const dynShadows = getDynShadows()
    const giPass = getGiPass()
    const restirPass = getRestirPass()
    const targetProbeSize = probeSizeFor(tier, phone, budgetTier)

    const needsGpuWork = painted && (
      nextFastShade !== march.fastShade
      || nextAutotile !== march.autotile
      || nextGtao !== march.gtao
      || nextSparseVis !== march.sparseVis
      || nextSplitRefl !== march.splitRefl
      || (march.brickSurface !== undefined && nextBrickSurface !== march.brickSurface)
      || (march.groundTrails !== undefined && nextGroundTrails !== march.groundTrails)
      || (march.foliageShade !== undefined && nextWind !== march.foliageShade)
      || (march.foliageWarp !== undefined && nextWarp !== march.foliageWarp)
      || (march.upperWindow !== undefined && nextUpperWindow !== march.upperWindow)
      || (march.layeredAsphalt !== undefined && nextLayeredAsphalt !== march.layeredAsphalt)
      || (nextDynShadowsEnabled && (!dynShadows || getDynShadowsSize() !== tierProfile.dynShadowSize))
      || (nextVolCloudsEnabled && !volClouds)
      || (nextFroxelFogEnabled && !phone && (!froxelFog || froxelFog.dims[0] !== tierProfile.froxelDims[0] || froxelFog.dims[1] !== tierProfile.froxelDims[1] || froxelFog.dims[2] !== tierProfile.froxelDims[2]))
      || (nextGi && !giPass)
      || (nextRestir && !restirPass)
      || (!isEnvProbeSize(probeSizeAsked) && march.envProbeStats?.size !== targetProbeSize)
    )

    const needsOpeningPasses = Boolean(
      nextDynShadowsEnabled
      || nextVolCloudsEnabled
      || (nextFroxelFogEnabled && !phone)
      || nextGi
      || nextRestir || effects.ambientAir || (phone && (nextWind || nextGroundTrails || nextBrickSurface)),
    )

    const applyGpu = (): Promise<unknown> | null => {
      // Update all render flags atomically before warming so tier switches (e.g. high -> min) never
      // compile throwaway intermediate permutations and warm both day + clustered-night up front (#1272, #1600, #1796).
      if (typeof march.applyQualityFlags === 'function') {
        march.applyQualityFlags({
          qualityTier: tier,
          gtao: nextGtao,
          autotile: nextAutotile,
          taaMeta: tierProfile.taaMeta,
          sparseVis: nextSparseVis,
          splitRefl: nextSplitRefl,
          gi: nextGi,
          restir: nextRestir,
          mirrors: tierProfile.mirrors,
          ...(march.brickSurface !== undefined ? { brickSurface: nextBrickSurface } : {}),
          ...(march.groundTrails !== undefined ? { groundTrails: nextGroundTrails } : {}),
          ...(march.foliageShade !== undefined ? { foliageShade: nextWind } : {}),
          ...(march.foliageWarp !== undefined ? { foliageWarp: nextWarp } : {}),
          ...(march.upperWindow !== undefined ? { upperWindow: nextUpperWindow } : {}),
          ...(march.layeredAsphalt !== undefined ? { layeredAsphalt: nextLayeredAsphalt } : {}),
          fastShade: nextFastShade,
        })
      } else {
        march.gtao = nextGtao
        march.autotile = nextAutotile
        march.taaMeta = tierProfile.taaMeta
        march.sparseVis = nextSparseVis
        march.splitRefl = nextSplitRefl
        if (march.brickSurface !== undefined) march.brickSurface = nextBrickSurface
        if (march.groundTrails !== undefined) march.groundTrails = nextGroundTrails
        if (march.foliageShade !== undefined) march.foliageShade = nextWind
        if (march.foliageWarp !== undefined) march.foliageWarp = nextWarp
        if (march.upperWindow !== undefined) march.upperWindow = nextUpperWindow
        if (march.layeredAsphalt !== undefined) march.layeredAsphalt = nextLayeredAsphalt
        march.fastShade = nextFastShade
      }
      applied = tierProfile
      syncDetail(true)
      if (farModel) farModel.fineDetail = tier === 'high' || tier === 'ultra'
      if (getDynShadowsEnabled() && canWarmNow) ensureDynShadows(tierProfile.dynShadowSize)
      if (getVolCloudsEnabled() && !getVolClouds() && canWarmNow) ensureVolClouds()
      if (getFroxelFogEnabled() && !phone && canWarmNow) ensureFroxelFog(tierProfile.froxelDims)
      if (nextGi && !getGiPass() && canWarmNow) ensureGiPass()
      if (nextRestir && !getRestirPass() && canWarmNow) ensureRestirPass()
      releaseDisabledPasses?.({
        dynShadows: getDynShadowsEnabled(),
        volClouds: getVolCloudsEnabled(),
        froxelFog: getFroxelFogEnabled() && !phone,
        gi: nextGi,
        restir: nextRestir,
      })
      return !isEnvProbeSize(probeSizeAsked) ? march.setEnvProbeSize(targetProbeSize) : null
    }

    if (needsGpuWork) {
      const selection = activeSpec
      // Show the notice and yield one paint before mutating shader/pass state so the browser renders it
      // immediately even if driver shader compilation stalls the thread.
      const gen = ++settingsApplyGen
      const startedAt = performance.now()
      pendingSettingsApply = true
      setSettingsApplying(true)
      lastApply = waitForPaint().then(async (): Promise<ApplyTierOutcome> => {
        if (gen !== settingsApplyGen) return 'superseded'
        pendingSettingsApply = false
        // A return to the already-applied tier needs no GPU work and skips
        // this queue. It still owns the settings when this paint arrives.
        if (activeSpec !== selection) {
          setSettingsApplying(false)
          return 'superseded'
        }
        try {
          const envResize = applyGpu()
          return await finishSettingsApply(gen, startedAt, [envResize], needsOpeningPasses)
        } catch (err) {
          if (gen === settingsApplyGen) setSettingsApplying(false)
          getTelemetry()?.event('graphics_apply_failed', { tier, error: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120) })
          return 'failed'
        }
      })
    } else {
      try {
        const envResize = applyGpu()
        if (envResize) {
          lastApply = Promise.resolve(envResize).then(() => 'ok' as const, () => 'failed' as const)
        } else if (!pendingSettingsApply) {
          lastApply = null
        }
      } catch (err) {
        getTelemetry()?.event('graphics_apply_failed', { tier, error: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120) })
        lastApply = Promise.resolve('failed')
      }
    }
  }

  let autoDetectCtrlRef: AutoDetectController | null = null
  const choice = createGraphicsSetup({
    pacing,
    detect: () => autoTier,
    defaultRate: () =>
      shouldDefaultTo30Fps(autoDetectCtrlRef ? autoDetectCtrlRef.rates : bootAuto.rates, bootDisplay, bootAuto.memoryTier, autoTier, adapterHints)
        ? 30
        : 60,
    applyTier: (tier, features, keep) => applyTier(tier, features, keep),
    changed: (setup, meta) => getTelemetry()?.event('graphics_preset', { setup, ...(meta?.autoDetect !== undefined ? { autoDetect: meta.autoDetect } : {}) }),
  }, () => keepResolution(), bootTier)

  /** Graphics preset and Screen controls: `setup` picks the tier/custom, `autoDetect` re-runs hardware detection, `features` updates Custom graphics toggles, `limit` sets FPS limit, `auto`/`scale` control dynamic/manual resolution. */
  const resolve = (to: ResolveGraphicsInput, keep = true, reason?: PinReason) => {
    const prevScale = scale, prevAuto = steered(), prevRate = pacing.rate
    if (to.autoDetect) choice.autoDetect(keep)
    if (to.setup !== undefined && parseSetup(to.setup)) choice.choose(to.setup, keep)
    if (to.features !== undefined) choice.setFeatures(to.features, keep)
    if (to.target !== undefined && (RATES as readonly number[]).includes(to.target)) choice.setEngineerRate(to.target as 0 | 30 | 60)
    if (to.limit !== undefined) choice.setLimit(to.limit, keep)
    let presetCleared = false
    if (!fixed) {
      if (to.auto === true) {
        if (upscalePreset !== null) {
          upscalePreset = null
          presetCleared = true
        }
        pacing.governor.setRange(rangeFor(upscaleMode))
        pacing.governor.unpin()
        scale = pacing.governor.scale
        if (keep) resolution = { auto: true, scale: undefined }
      } else if (to.auto === false || to.scale !== undefined) {
        if (upscalePreset !== null) {
          upscalePreset = null
          presetCleared = true
        }
        const manual = to.scale !== undefined && Number.isFinite(to.scale) ? to.scale : scale
        scale = Math.round(Math.max(0.3, Math.min(1, manual)) * 100) / 100
        pacing.governor.pin(scale, reason ?? (to.scale === undefined ? 'dynamic-off' : 'manual-scale'))
        if (keep) resolution = { auto: false, scale }
        syncDetail()
      }
    }
    if (steered() !== prevAuto) syncCanvasBudget()
    if (scale !== prevScale || steered() !== prevAuto || pacing.rate !== prevRate) {
      getTelemetry()?.event('scale_changed', { scale: Math.round(scale * 100) / 100, auto: steered(), target: pacing.rate, manual: true })
    }
    if (keep) {
      keepResolution()
      if (presetCleared) keepUpscaler()
    }
  }

  // (Taken up again only where the Sky panel is, which can change it: the realm's page, below.)
  const keptGraphics = () => {
    try {
      const keptFx = storage.getItem('village.windowEffect')
      if (keptFx && (WINDOW_EFFECTS as readonly string[]).includes(keptFx)) setWindowEffect(keptFx as WindowEffect, false)
      const prefs = savedResPrefs
      if (savedUpPrefs && typeof savedUpPrefs === 'object') {
        if (!upscalePinned && typeof savedUpPrefs.mode === 'string' && (UPSCALE_MODES as readonly string[]).includes(savedUpPrefs.mode)) {
          setUpscaleMode(savedUpPrefs.mode as UpscaleMode, false)
        }
        if (!sharpPinned && typeof savedUpPrefs.sharpness === 'number' && Number.isFinite(savedUpPrefs.sharpness)) {
          setUpscaleSharpness(savedUpPrefs.sharpness, false)
        }
      }
      if (prefs && (prefs.auto !== undefined || prefs.scale !== undefined)) {
        const next: { scale?: number; auto?: boolean } = {}
        if (prefs.auto !== undefined) next.auto = prefs.auto
        if (prefs.scale !== undefined) next.scale = prefs.scale
        resolve(next, false, prefs.scale === undefined ? 'dynamic-off' : 'saved-scale')
      }
      if (savedUpPrefs && typeof savedUpPrefs === 'object' && steered() && typeof savedUpPrefs.preset === 'string') {
        const savedPreset = UPSCALE_PRESETS.find((p) => p.id === savedUpPrefs.preset && !p.auto)
        if (savedPreset) setUpscalePreset(savedPreset.id, false)
      }
      const migratedPrefs = prefs?.setup === 'custom' && !prefs.features && savedLegacyGfx
        ? { ...prefs, features: legacyFeaturesOf(savedLegacyGfx) }
        : prefs
      choice.load(migratedPrefs)
    } catch { /* storage may be unavailable */ }
  }

  // Apply the landing defaults and saved choices before the first frame is queued, coalescing `keptGraphics()`
  // and `choice.address(query)` so `?quality=high` never bounces `high -> min -> high` on boot.
  bootingGraphics = true
  // Hosted Car Podium pins TSR Quality at 0.67 with the governor off so showroom lighting never sheds mid-inspection.
  if (podiumHost) resolve({ auto: false, scale: 0.67 }, false, 'podium')
  if (LOCAL || podiumHost) keptGraphics()
  // (`?quality=min|med|high|ultra` overrides for this visit; `?mode=quality|performance` and `?fps=max` remain for benchmarks.)
  choice.address(query)
  bootingGraphics = false
  if (pendingBootTier) {
    const { tier, features } = pendingBootTier
    pendingBootTier = null
    applyTier(tier, features, false)
  } else {
    // A standalone visit may skip saved preferences and have no addressed tier.
    // Its initial range must still respect disabled upscaling and pinned detail.
    pacing.governor.setRange(rangeFor(upscaleMode))
    scale = pacing.governor.scale
  }

  const currentDisplayHints = (): DisplayHints => ({
    cssWidth: laid.w || innerWidth || 1280,
    cssHeight: laid.h || innerHeight || 720,
    dpr: Math.min(devicePixelRatio || 1, 2),
    refreshHz: pacing.refreshKnown ? pacing.refreshHz : 60,
    xr: budgetTier === 'xr',
    budgetMaxCanvasPixels: BUDGET.maxCanvasPixels,
    budgetMaxRenderScale: BUDGET.maxRenderScale,
  })

  const makeAutoDetectCtrl = (): AutoDetectController => createAutoDetectController({
    gpu,
    adapterHints,
    memoryTier: bootAuto.memoryTier,
    fingerprint: bootAuto.fingerprint,
    initialRates: bootAuto.rates,
    initialDisplay: bootDisplay,
    storage,
    probe: probeGpuCapacity,
    getDisplay: currentDisplayHints,
    isAutoDetected: () => choice.autoDetected && choice.setup !== 'custom' && !hasExplicitTier && !hasSavedTier && !fixed && !query.has('quality'),
    isHidden: () => document.hidden,
    isLost,
    setPaused,
    applyAutoTier: (tier, reason) => {
      // Hard rule (#1273): only explicit manual Settings Auto-detect may switch quality tiers live.
      // Any automatic mid-gameplay trigger (`settler`, `resize`, `refresh`) must never recompile shaders or reallocate targets.
      if (reason !== 'manual-probe') return
      autoTier = tier
      if (choice.setup === 'custom') return
      if (!choice.autoDetected) return
      if (!pendingSettingsApply) lastApply = null
      choice.autoDetect(true)
      return lastApply ?? undefined
    },
    applyLock30: () => { choice.lowerRate(30) },
    getSessionRate: () => choice.loweredRate,
    notify: (msg) => over.notice(msg, 4500),
    telemetry: (event, data) => getTelemetry()?.event(event, data),
  })
  let autoDetectCtrl: AutoDetectController = makeAutoDetectCtrl()
  autoDetectCtrlRef = autoDetectCtrl

  const autoDetectApi = (() => choice.autoDetect()) as AutoDetectApi
  autoDetectApi.run = () => {
    if (!choice.autoDetected) choice.autoDetect(true)
    return autoDetectCtrl.runManualAutoDetect()
  }
  Object.defineProperties(autoDetectApi, {
    testing: { enumerable: true, get: () => autoDetectCtrl.testing },
    tier: { enumerable: true, get: () => autoTier },
    rates: { enumerable: true, get: () => autoDetectCtrl.rates },
    memoryTier: { enumerable: true, get: () => bootAuto.memoryTier },
    probed: { enumerable: true, get: () => bootAuto.probed },
    settler: {
      enumerable: true,
      get: () => {
        const st = autoDetectCtrl.settler
        return { downshifts: st.downshifts, locked30: st.locked30, activeMs: Math.round(st.activeMs), floorMs: Math.round(st.floorMs), cpuBoundMs: Math.round(st.cpuBoundMs), exhaustedMs: Math.round(st.exhaustedMs), chosen: choice.chosen, loweredRate: choice.loweredRate }
      },
    },
  })

  const graphics: GraphicsApi = {
    presets: QUALITY_TIERS,
    get: () => activeTier,
    set: (p: string) => {
      if (p === 'custom') { choice.choose('custom'); return }
      const q = legacyPresetOf(p)
      if (q) choice.choose(q)
    },
    get applying() { return settingsApplying },
    onApplying: (fn: (applying: boolean) => void) => { applyingListeners.add(fn); return () => { applyingListeners.delete(fn) } },
    autoDetect: autoDetectApi,
    resolution: {
      get: () => ({
        scale,
        auto: steered(),
        pinned: pacing.governor.pinned,
        pinnedReason: pacing.governor.pinnedReason,
        floor: pacing.governor.floor,
        effective: effective(),
        setup: choice.setup,
        autoDetected: choice.autoDetected,
        chosen: choice.chosen,
        loweredRate: choice.loweredRate,
        detected: autoTier,
        base: choice.base,
        features: choice.features,
        limit: choice.limit,
        target: pacing.rate,
        fixed,
        lockedFps: pacing.climbedFps || pacing.lockedFps,
        refreshHz: pacing.refreshHz,
      }),
      set: resolve,
    },
    motionBlur: { get: () => pacing.motionBlur, set: (strength: number) => { userSetMotionBlur = true; pacing.setMotionBlur(strength) } },
    upscaler: {
      modes: UPSCALE_MODES,
      presets: UPSCALE_PRESETS,
      get: () => ({ mode: upscaleMode, preset: currentUpscalePreset(), sharpness: taaSharpness, available: !!getTaaPass() || (hasCompute && !getTaaFailed()) }),
      setMode: (m: UpscaleMode) => { userSetUpscale = true; setUpscaleMode(m) },
      setPreset: (p: UpscalePreset) => { setUpscalePreset(p) },
      setSharpness: (s: number) => { userSetSharpness = true; setUpscaleSharpness(s) },
    },
  }

  // Public console & test surface for graphics presets, auto-detection, features, and resolution (#704).
  const engineGraphics: EngineGraphicsApi = {
    get presets() { return graphics.presets },
    get preset() { return activeTier },
    set preset(p: string) { graphics.set(p) },
    autoDetect: graphics.autoDetect,
    get autoDetected() { return choice.autoDetected },
    get features(): QualityFeatures { return choice.features },
    set features(patch: Partial<QualityFeatures>) { choice.setFeatures(patch) },
    /** The resolution and preset: { scale, auto, setup, autoDetect, features, limit, target, fixed }; set with any of scale, auto, setup, autoDetect, features, limit and target, as the panel does. */
    get resolution(): GraphicsResolutionSnapshot { return graphics.resolution.get() },
    set resolution(to: ResolveGraphicsInput) { resolve(to) },
    get effects() { return { ...applied.effects } },
    /** The screen's own frame, ms, as a target of 0 aims at. */
    get screenMs() { return deps.getFastestMs ? deps.getFastestMs() : fastestMs },
    /** Whether the scale is pinned (manual resolution, the address, a check), not the GPU's to steer. */
    get pinned() { return fixed || pacing.governor.pinned },
  }

  const windowEffectSetting: WindowEffectSetting = {
    modes: WINDOW_EFFECTS,
    get: () => windowEffect,
    set: (m: WindowEffect) => setWindowEffect(m),
  }

  return {
    get scale() { return scale },
    set scale(v: number) { scale = v },
    get activeTier() { return activeTier },
    get activeFeatures() { return activeFeatures },
    get activeSpec() { return activeSpec },
    get activeMaxCanvasPixels() { return activeMaxCanvasPixels },
    get autoTier() { return autoTier },
    get upscaleMode() { return upscaleMode },
    set upscaleMode(m: UpscaleMode) {
      upscaleMode = m
      if (m === 'off') previewTsr = false // Also called when lazy TAA initialization fails.
    },
    get pendingUpscaleMode() { return pendingUpscaleMode },
    set pendingUpscaleMode(m: UpscaleMode) { pendingUpscaleMode = m },
    get taaEnabled() { return taaEnabled },
    set taaEnabled(v: boolean) { taaEnabled = v },
    get taaSharpness() { return effectiveSharpness() },
    set taaSharpness(v: number) { taaSharpness = v },
    get userSetUpscale() { return userSetUpscale },
    set userSetUpscale(v: boolean) { userSetUpscale = v },
    get userSetSharpness() { return userSetSharpness },
    set userSetSharpness(v: boolean) { userSetSharpness = v },
    get userSetMotionBlur() { return userSetMotionBlur },
    set userSetMotionBlur(v: boolean) { userSetMotionBlur = v },
    get windowEffect() { return windowEffect },
    get target() { return target },
    fixed,
    clocked,
    drawnScale,
    get fastestMs() { return fastestMs },
    set fastestMs(v: number) { fastestMs = v },
    choice,
    get settingsApplying() { return settingsApplying },
    get pendingSettingsApply() { return pendingSettingsApply },
    get autoDetectCtrl() { return autoDetectCtrl },
    autoDetectApi,
    graphics,
    engineGraphics,
    windowEffectSetting,
    fixedGpuMs,
    steer,
    shedding,
    // Temporally resolve the stationary preview. Keep the phone canvas budget and allow 720p on desktop.
    // Never persist a temporary mode or override a player's explicit choice.
    setVehiclePreview(active) {
      if (active) {
        if (!activeFeatures.fastShade || !hasCompute || getTaaFailed() || upscalePinned ||
          userSetUpscale || savedUpPrefs?.mode != null || upscaleMode !== 'off') return
        previewTsr = true
        upscaleMode = pendingUpscaleMode = 'tsr'
        taaEnabled = !!getTaaPass()
        if (!taaEnabled) ensureTaa('tsr')
      } else if (previewTsr) {
        previewTsr = false
        if (!userSetUpscale) setUpscaleMode('off', false)
      }
    },
    fit,
    fitOrDrain,
    releaseScreenTargets() {
      // A second hide may interrupt a rotation fence with no target left.
      if (!target && !drainingTargets) return
      clearDrain()
      releaseScreenTargets()
      drainOnResume = phone
    },
    setWindowEffect,
    steered,
    keepResolution,
    keepUpscaler,
    setUpscaleMode,
    setUpscaleSharpness,
    currentUpscalePreset,
    setUpscalePreset,
    applyTier,
    resolve,
    keptGraphics,
    currentDisplayHints,
    onSettingsOpenChanged,
    onViewportChanged: () => { autoDetectCtrl.onViewportChanged(currentDisplayHints()) },
    rebindGpu(next) {
      drainOnResume = false
      clearDrain()
      target?.destroy()
      target = null
      gpu = next.gpu
      device = next.device
      march = next.march
      farModel = next.farModel
      hasCompute = next.hasCompute
      autoDetectCtrl = makeAutoDetectCtrl()
      autoDetectCtrlRef = autoDetectCtrl
      applyTier(activeTier, activeFeatures, false)
      setWindowEffect(windowEffect, false)
    },
    destroy() {
      clearDrain()
      settingsNoticeClear?.()
      settingsNoticeClear = undefined
      applyingListeners.clear()
      target?.destroy()
      target = null
    },
  }
}
