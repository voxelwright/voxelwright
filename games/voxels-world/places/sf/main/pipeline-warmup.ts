// Paced shader warmup after Frame 1 (#903, #1594, #1611): the manifest of secondary pipeline slices, the loop that
// runs it behind the loader and in the background, and the status the loader and telemetry read.
import type { Gpu } from '../../../../../engine/probe/gpu.ts'
import { CATENARY_WIRES_ON, FURNITURE_ON, ON as BAY_ON } from '../../../../../engine/page/bay.ts'
import { furnitureView } from '../../../../../engine/page/street-furniture.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import type { GlowPass } from '../../../../../engine/page/glow.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { Marcher } from '../../../../../engine/page/march.ts'
import { qualitySpecFor } from '../../../../../engine/page/perf-mode.ts'
import { headway } from './behind-loader.ts'
import type { ShaderWarmupProvider } from './boot-gate.ts'
import {
  getPipelineRegistrySnapshot,
  type HiddenWarmupResult,
} from '../../../../../engine/page/pipeline-registry.ts'
import type { PipelinesController, PipelinesDeps, ShaderWarmupStatus } from './pipelines.ts'

export interface PacedWarmupOptions {
  readonly delayMs: number
  readonly startIndex?: number
  readonly isStopped?: () => boolean
  readonly yieldFrame?: () => Promise<void>
  readonly waitMs?: (ms: number) => Promise<void>
  readonly onStep?: (index: number, total: number) => void
  /** Skip the inter-slice rAF/delay sleep when a slice returns `undefined` (already warm / no-op, #1796). */
  readonly skipYieldOnUndefined?: boolean
}

/** Minimum inter-slice delay (ms) between secondary pipeline warmup slices: >= 50 ms on phone/WebKit, >= 32 ms elsewhere. */
export function secondarySliceDelayMs(phone: boolean, ua = typeof navigator !== 'undefined' ? navigator.userAgent ?? '' : ''): number {
  const isWebKit = phone || (/AppleWebKit/i.test(ua) && !/(?:Chrome|Chromium|Edg|OPR|Firefox)\//i.test(ua))
  return isWebKit ? 50 : 32
}

/**
 * Runs secondary warmup slices sequentially, awaiting each slice's async pipeline creation and
 * yielding at least one rAF + `delayMs` between slices so Metal presentation is never starved.
 */
export async function runPacedSlices(
  slices: readonly (() => unknown)[],
  opts: PacedWarmupOptions,
): Promise<void> {
  const yieldFrame = opts.yieldFrame ?? (() => (
    typeof requestAnimationFrame === 'function'
      ? new Promise<void>((r) => requestAnimationFrame(() => r()))
      : Promise.resolve()
  ))
  const waitMs = opts.waitMs ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const start = Math.max(0, opts.startIndex ?? 0)
  for (let i = start; i < slices.length; i++) {
    if (opts.isStopped?.()) return
    let work: unknown
    try {
      work = slices[i]()
      if (work !== undefined) await work
    } catch (e) {
      console.warn('secondary warmup slice failed:', e)
    }
    opts.onStep?.(i, slices.length)
    const shouldYield = !opts.skipYieldOnUndefined || work !== undefined
    if (shouldYield && i + 1 < slices.length && !opts.isStopped?.()) {
      await yieldFrame()
      if (opts.delayMs > 0) await waitMs(opts.delayMs)
    }
  }
}

interface GpuPipelinesTelemetry {
  declareWarmSet?(total: number): void
  markWarmStep?(count?: number): void
  markReady?(ready?: boolean): void
  setPostBootQueue?(on: boolean): void
  readonly syncAfterReady?: number
  readonly peakInFlightPostBoot?: number
  readonly latePipelineCompiles?: number
}

/** What both warmup stages read from the pipelines that were opened at Frame 1. */
export interface WarmupContext {
  readonly deps: PipelinesDeps
  readonly march: Marcher
  readonly blit: GlowPass
  readonly farModel: Far
  readonly isStopped: () => boolean
  /** Which optional passes this device and query want at all. */
  readonly wanted: Readonly<Record<'groundTrailsWanted' | 'brickSurfaceWanted' | 'windFieldWanted' | 'clothBannersWanted' | 'ambientAirWanted', boolean>>
  /** The lazy loaders of the secondary passes. */
  readonly ensure: Pick<PipelinesController, 'ensureFurniture' | 'ensurePlanet' | 'ensureSkyEggs' | 'ensureCatenaryWires' | 'ensureGroundTrails' | 'ensureBrickSurface' | 'ensureWindField' | 'ensureClothBanners' | 'ensureAmbientAir' | 'ensureDrivingVfx' | 'ensureRoosterParticles' | 'ensureShallowWaterWakes' | 'ensureDebrisParticles' | 'ensureGpuSmokeGrid' | 'ensureSkyLut' | 'ensureClusterLights' | 'ensureTaa' | 'ensureDynShadows' | 'ensureGiPass' | 'ensureFroxelFog' | 'ensureVolClouds' | 'ensureRestirPass'>
}

export function createSecondaryWarmup(context: WarmupContext, runHiddenWarmup: () => Promise<HiddenWarmupResult>) {
  const { deps, march, blit, farModel, isStopped } = context
  const {
    gpu,
    query,
    phone,
    stageWorkbench,
    hasCompute,
    budgetTier,
    giParam,
    restirParam,
    getPodiumActive,
  } = deps
  const { device } = gpu
  const { groundTrailsWanted, brickSurfaceWanted, windFieldWanted, clothBannersWanted, ambientAirWanted } = context.wanted
  const { ensureFurniture, ensurePlanet, ensureSkyEggs, ensureCatenaryWires, ensureGroundTrails, ensureBrickSurface, ensureWindField, ensureClothBanners, ensureAmbientAir, ensureDrivingVfx, ensureRoosterParticles, ensureShallowWaterWakes, ensureDebrisParticles, ensureGpuSmokeGrid, ensureSkyLut, ensureClusterLights, ensureTaa, ensureDynShadows, ensureGiPass, ensureFroxelFog, ensureVolClouds, ensureRestirPass } = context.ensure
  // Bound once, as soon as the controller exists; nothing here runs before that.
  let ctrl!: PipelinesController

  // Warm all deferred non-Frame-1 GPU pipelines for the active preset + time-of-day sequentially across paced slices.
  // `warmActiveShadersBehindLoader()` runs gently behind the SF `'shaders'` loader stage (1 slice per rAF,
  // handing off remaining slices seamlessly to `startSecondaryWarmup()` on Skip or `maxMs` timeout).
  const gpuPipelines = (): GpuPipelinesTelemetry | undefined =>
    (gpu as Gpu & { pipelines?: GpuPipelinesTelemetry }).pipelines

  const externalWarmProviders = new Map<string, ShaderWarmupProvider>()
  let secondarySlices: readonly (() => unknown)[] | null = null
  let slicesIncludeFirst5m = false
  const overlaySlicesAdded = new Set<string>()
  let nextSliceIndex = 0
  let compiledSlices = 0
  let shaderPhase: ShaderWarmupStatus['phase'] = 'boot'
  let shadersReady = false
  let shadersSkipped = false
  let warmStartedAt = 0
  let warmFinishedAt = 0
  let loaderWarmActive = false
  let loaderWarmStopped = false
  let loaderWarmPromise: Promise<void> | null = null
  let loaderLoopPromise: Promise<void> | null = null
  let backgroundWarmStarted = false

  const shaders: ShaderWarmupStatus = {
    get ready() { return shadersReady },
    get skipped() { return shadersSkipped },
    get phase() { return shaderPhase },
    get compiled() { return compiledSlices },
    get total() { return secondarySlices?.length ?? 0 },
    get durationMs() {
      if (warmStartedAt === 0) return 0
      const end = shadersReady ? warmFinishedAt : performance.now()
      return Math.max(0, Math.round(end - warmStartedAt))
    },
    get syncAfterReady() { return gpuPipelines()?.syncAfterReady ?? 0 },
    get peakInFlightPostBoot() { return gpuPipelines()?.peakInFlightPostBoot ?? 0 },
    get latePipelineCompiles() {
      let extra = 0
      for (const p of externalWarmProviders.values()) {
        if (typeof p.latePipelineCompiles === 'number' && Number.isFinite(p.latePipelineCompiles)) extra += Math.max(0, p.latePipelineCompiles)
      }
      return getPipelineRegistrySnapshot(device).latePipelineCompiles + extra
    },
    get warmupFrames() { return getPipelineRegistrySnapshot(device).warmupFrames },
    get warmupCoveredEffects() { return getPipelineRegistrySnapshot(device).warmupCoveredEffects },
  }

  /** Builds the ordered secondary pipeline manifest once for the active preset + current time-of-day. */
  const buildSecondarySlices = (includeFirst5m = slicesIncludeFirst5m): readonly (() => unknown)[] => {
    if (secondarySlices && (!includeFirst5m || slicesIncludeFirst5m)) return secondarySlices
    if (secondarySlices && includeFirst5m && !slicesIncludeFirst5m) {
      // Append `'first5m'` gameplay & Tier-2 overlay passes not already in `secondarySlices` (#1611).
      const extra: (() => unknown)[] = []
      const pushOverlay = (key: string, fn: () => unknown) => {
        if (overlaySlicesAdded.has(key)) return
        overlaySlicesAdded.add(key)
        extra.push(fn)
      }
      pushOverlay('carWheels', () => ctrl.carWheels?.warm?.())
      pushOverlay('falling', () => ctrl.falling?.warm?.())
      pushOverlay('folk', () => ctrl.folk?.warm?.())
      pushOverlay('shade', () => ctrl.shade?.warm?.())
      pushOverlay('roadTracks', () => ctrl.roadTracks?.warm?.())
      pushOverlay('debris', () => ctrl.debris?.warm?.())
      pushOverlay('smoke', () => ctrl.smoke?.warm?.())
      pushOverlay('water', () => ctrl.water?.warm?.())
      pushOverlay('marine', () => ctrl.marine?.warm?.())
      pushOverlay('staff', () => ctrl.staff?.warm?.())
      if (!stageWorkbench) {
        extra.push(() => (!ctrl.drivingVfx ? ensureDrivingVfx() : undefined))
        if (hasCompute && !phone) {
          extra.push(() => (!ctrl.roosterParticles ? ensureRoosterParticles() : undefined))
          extra.push(() => (!ctrl.debrisParticles ? ensureDebrisParticles() : undefined))
          extra.push(() => (!ctrl.shallowWaterWakes ? ensureShallowWaterWakes() : undefined))
          extra.push(() => (!ctrl.gpuSmokeGrid ? ensureGpuSmokeGrid() : undefined))
        }
      }
      slicesIncludeFirst5m = true
      secondarySlices = [...secondarySlices, ...extra]
      gpuPipelines()?.declareWarmSet?.(secondarySlices.length)
      return secondarySlices
    }
    const marchStepsRaw = typeof march.warmSecondarySteps === 'function'
      ? march.warmSecondarySteps()
      : []
    const marchSteps: readonly (() => unknown)[] = marchStepsRaw.length > 0
      ? marchStepsRaw
      : [async () => { march.warmSecondary(); await march.whenWarm() }]
    // Keep every WebGPU pipeline module in its own paced slice (1 module per rAF + delayMs) so WebKit's serial
    // Metal queue never stacks 5–15 shader compilations back-to-back into a multi-second freeze (#903).
    // Await paged compute pipelines and clustered lights ahead of `march-shade` night warmup (#1796).
    const slices: (() => unknown)[] = []
    if (deps.world.paged) {
      slices.push(() => deps.world.paged?.whenWarm?.())
    }
    if (ctrl.clusterLightsEnabled && !march.localLights.clustered && hasCompute) {
      slices.push(() => (ctrl.clusterLightsEnabled && !march.localLights.clustered ? ensureClusterLights() : undefined))
    }
    slices.push(...marchSteps)
    if (typeof farModel.warmSecondary === 'function') {
      slices.push(() => { farModel.warmSecondary?.() })
    }
    if (ctrl.skyLutEnabled && !ctrl.skyLut && hasCompute) {
      slices.push(() => (ctrl.skyLutEnabled && !ctrl.skyLut ? ensureSkyLut() : undefined))
    }
    const initialUpscale = deps.getUpscaleMode?.() ?? ctrl.upscaleMode
    if (initialUpscale !== 'off' && !ctrl.taaPass && hasCompute) {
      slices.push(() => {
        const upscaleModeNow = deps.getUpscaleMode?.() ?? ctrl.upscaleMode
        return upscaleModeNow !== 'off' && !ctrl.taaPass && hasCompute ? ensureTaa(upscaleModeNow) : undefined
      })
    }
    if (ctrl.dynShadowsEnabled && !ctrl.dynShadows) {
      slices.push(() => (ctrl.dynShadowsEnabled && !ctrl.dynShadows ? ensureDynShadows() : undefined))
    }
    if (includeFirst5m && ctrl.clusterLightsEnabled && hasCompute) {
      slices.push(() => (march.localLights.clustered ? march.warmClusterShade?.() : undefined))
    }
    if (ctrl.volCloudsEnabled && !ctrl.volClouds && hasCompute) {
      slices.push(() => (ctrl.volCloudsEnabled && !ctrl.volClouds ? ensureVolClouds() : undefined))
    }
    if (ctrl.froxelFogEnabled && !ctrl.froxelFog && !phone && !globalThis.VW_LANDING && hasCompute) {
      slices.push(() => (ctrl.froxelFogEnabled && !ctrl.froxelFog && !phone && !globalThis.VW_LANDING
        ? ensureFroxelFog()
        : undefined))
    }
    const activeFeatures = deps.getActiveFeatures()
    const activeSpecNow = qualitySpecFor(deps.getActiveTier(), phone)
    const wantGiNow = activeFeatures.gi && !activeFeatures.fastShade && (!phone || activeSpecNow.gi)
    if ((ctrl.giOverride ?? wantGiNow) && !ctrl.giPass && hasCompute && giParam !== '0') {
      slices.push(() => {
        const feats = deps.getActiveFeatures()
        const sp = qualitySpecFor(deps.getActiveTier(), phone)
        const giNow = feats.gi && !feats.fastShade && (!phone || sp.gi)
        return (ctrl.giOverride ?? giNow) && !ctrl.giPass && hasCompute && giParam !== '0' ? ensureGiPass() : undefined
      })
    }
    if ((ctrl.restirOverride ?? (wantGiNow && (!phone || activeSpecNow.restir) && budgetTier !== 'xr')) && !ctrl.restirPass && hasCompute && restirParam !== '0') {
      slices.push(() => {
        const feats = deps.getActiveFeatures()
        const sp = qualitySpecFor(deps.getActiveTier(), phone)
        const giNow = feats.gi && !feats.fastShade && (!phone || sp.gi)
        const restirNow = giNow && (phone ? sp.restir : (feats.gi === sp.gi ? sp.restir : true))
        return (ctrl.restirOverride ?? (restirNow && budgetTier !== 'xr')) && !ctrl.restirPass && hasCompute && restirParam !== '0' ? ensureRestirPass() : undefined
      })
    }
    const pushInitialOverlay = (key: string, present: boolean, fn: () => unknown) => {
      if (!includeFirst5m && !present) return
      overlaySlicesAdded.add(key)
      slices.push(fn)
    }
    pushInitialOverlay('falling', Boolean(ctrl.falling?.warm), () => ctrl.falling?.warm?.())
    pushInitialOverlay('folk', Boolean(ctrl.folk?.warm), () => ctrl.folk?.warm?.())
    pushInitialOverlay('carWheels', Boolean(ctrl.carWheels?.warm), () => ctrl.carWheels?.warm?.())
    pushInitialOverlay('shade', Boolean(ctrl.shade?.warm), () => ctrl.shade?.warm?.())
    pushInitialOverlay('roadTracks', Boolean(ctrl.roadTracks?.warm), () => ctrl.roadTracks?.warm?.())
    pushInitialOverlay('debris', Boolean(ctrl.debris?.warm), () => ctrl.debris?.warm?.())
    pushInitialOverlay('smoke', Boolean(ctrl.smoke?.warm), () => ctrl.smoke?.warm?.())
    pushInitialOverlay('water', Boolean(ctrl.water?.warm), () => ctrl.water?.warm?.())
    pushInitialOverlay('marine', Boolean(ctrl.marine?.warm), () => ctrl.marine?.warm?.())
    pushInitialOverlay('staff', Boolean(ctrl.staff?.warm), () => ctrl.staff?.warm?.())
    if (BAY_ON && FURNITURE_ON && !furnitureView()) slices.unshift(() => ensureFurniture())
    // Route all Track C lazy pipeline builds through individual paced slices (`runPacedSlices`) rather than
    // unpaced Frame-1 fires so WebKit's serial Metal compile queue never jams at boot (#1594).
    // Always push a stable slice list (gating runtime state inside each callback) so resuming from `nextSliceIndex`
    // across loader/background warmup can never shift indices or skip a slice.
    if (!stageWorkbench) {
      if (windFieldWanted) {
        slices.push(() => (!getPodiumActive() && !ctrl.windField && !deps.getActiveFeatures().fastShade && (query.get('wind') === '1' || qualitySpecFor(deps.getActiveTier(), phone).windField) ? ensureWindField() : undefined))
      }
      if (groundTrailsWanted) {
        slices.push(() => (!getPodiumActive() && !ctrl.groundTrails && !deps.getActiveFeatures().fastShade && (query.get('trails') === '1' || qualitySpecFor(deps.getActiveTier(), phone).groundTrails !== 'off') ? ensureGroundTrails() : undefined))
      }
      if (brickSurfaceWanted) {
        slices.push(() => (!getPodiumActive() && !ctrl.brickSurface && !deps.getActiveFeatures().fastShade && (query.get('bricksurf') === '1' || qualitySpecFor(deps.getActiveTier(), phone).brickSurface !== 'off') ? ensureBrickSurface() : undefined))
      }
      if (clothBannersWanted) {
        slices.push(() => (!getPodiumActive() && !ctrl.clothBanners && !deps.getActiveFeatures().fastShade && (query.get('banners') === '1' || qualitySpecFor(deps.getActiveTier(), phone).windField) ? ensureClothBanners() : undefined))
      }
      if (includeFirst5m) {
        slices.push(() => (!ctrl.drivingVfx ? ensureDrivingVfx() : undefined))
        // Keep phone VRAM lean: skip eager compute particle/fluid buffers on phones (#1611, performance/SKILL.md).
        if (hasCompute && !phone) {
          slices.push(() => (!ctrl.roosterParticles ? ensureRoosterParticles() : undefined))
          slices.push(() => (!ctrl.debrisParticles ? ensureDebrisParticles() : undefined))
          slices.push(() => (!ctrl.shallowWaterWakes ? ensureShallowWaterWakes() : undefined))
          slices.push(() => (!ctrl.gpuSmokeGrid ? ensureGpuSmokeGrid() : undefined))
        }
      }
    }
    if (ambientAirWanted) {
      slices.push(() => {
        if (deps.getActiveFeatures().fastShade) return undefined
        if (query.get('ambient_air') !== '1' && !qualitySpecFor(deps.getActiveTier(), phone).ambientAir) return undefined
        return ctrl.ambientAir ? ctrl.ambientAir.warm() : ensureAmbientAir()
      })
    }
    if (BAY_ON && CATENARY_WIRES_ON && !ctrl.catenaryWires) {
      slices.push(() => (BAY_ON && CATENARY_WIRES_ON && !ctrl.catenaryWires ? ensureCatenaryWires() : undefined))
    }
    if (!ctrl.planet) slices.push(() => ensurePlanet())
    if (!ctrl.skyEggs) slices.push(() => ensureSkyEggs())
    slices.push(() => blit.warmFx())
    if (!phone) slices.push(() => blit.warmLook())
    slicesIncludeFirst5m = includeFirst5m
    secondarySlices = slices
    gpuPipelines()?.declareWarmSet?.(slices.length)
    return secondarySlices
  }

  const markShadersReady = (deferMarkReady = false) => {
    if (shadersReady) return
    shadersReady = true
    shaderPhase = 'ready'
    warmFinishedAt = performance.now()
    if (!deferMarkReady) gpuPipelines()?.markReady?.(true)
  }

  const markShadersReadyFinal = () => {
    const slices = secondarySlices
    if (slices !== null && nextSliceIndex >= slices.length) {
      if (!shadersReady) {
        shadersReady = true
        shaderPhase = 'ready'
        warmFinishedAt = performance.now()
      }
    } else if (!isStopped() && !loaderWarmActive) {
      // Warmup did not complete before seal (e.g. early fallback dismiss or skip): keep background warmup running
      // and do not falsely claim `shadersReady = true` (#1611).
      startSecondaryWarmup()
    }
    gpuPipelines()?.markReady?.(true)
  }

  const registerWarmupProvider = (provider: ShaderWarmupProvider): (() => void) => {
    externalWarmProviders.set(provider.id, provider)
    return () => { externalWarmProviders.delete(provider.id) }
  }

  const startSecondaryWarmup = () => {
    if (backgroundWarmStarted || loaderWarmActive || isStopped()) return
    backgroundWarmStarted = true
    const slices = buildSecondarySlices()
    const total = slices.length
    if (nextSliceIndex >= total) {
      markShadersReady()
      return
    }
    shaderPhase = 'background'
    if (warmStartedAt === 0) warmStartedAt = performance.now()
    const prevLoop = loaderLoopPromise
    void (async () => {
      if (prevLoop) {
        await prevLoop
        if (isStopped()) return
        if (nextSliceIndex >= total) {
          markShadersReady()
          return
        }
        const yieldFrame = typeof requestAnimationFrame === 'function'
          ? new Promise<void>((r) => requestAnimationFrame(() => r()))
          : Promise.resolve()
        await yieldFrame
        const gap = secondarySliceDelayMs(phone)
        if (gap > 0) await new Promise<void>((r) => setTimeout(r, gap))
      }
      if (isStopped()) return
      await runPacedSlices(slices, {
        startIndex: nextSliceIndex,
        delayMs: secondarySliceDelayMs(phone),
        isStopped,
        onStep: (idx) => {
          nextSliceIndex = idx + 1
          compiledSlices = Math.min(total, compiledSlices + 1)
          gpuPipelines()?.markWarmStep?.(1)
        },
      })
      if (!isStopped() && nextSliceIndex >= total) {
        markShadersReady()
      }
    })()
  }

  const warmActiveShadersBehindLoader = (opts?: { readonly maxMs?: number; readonly deferMarkReady?: boolean; readonly includeFirst5m?: boolean }): Promise<void> => {
    if (loaderWarmPromise) return loaderWarmPromise
    if (!LOCAL || globalThis.VW_LANDING || stageWorkbench || isStopped() || backgroundWarmStarted || shadersReady || shadersSkipped) {
      return Promise.resolve()
    }
    if (ctrl.loaderDismissed) {
      // Cover already dismissed early (e.g. fallback timer or arrival hold cap): hand off immediately to background warmup (#1611).
      if (opts?.includeFirst5m) buildSecondarySlices(true)
      startSecondaryWarmup()
      return Promise.resolve()
    }
    if (query.get('shader_warm') === '0') {
      shadersSkipped = true
      return Promise.resolve()
    }
    const paramMsRaw = query.get('shader_warm_ms')
    const paramMs = paramMsRaw !== null ? Number(paramMsRaw) : NaN
    const maxMs = opts?.maxMs !== undefined && Number.isFinite(opts.maxMs)
      ? Math.max(0, opts.maxMs)
      : Number.isFinite(paramMs)
        ? Math.max(0, paramMs)
        : (phone ? 6500 : 4500)
    if (maxMs <= 0) {
      shadersSkipped = true
      return Promise.resolve()
    }

    const slices = buildSecondarySlices(Boolean(opts?.includeFirst5m))
    const total = slices.length
    const deferMarkReady = Boolean(opts?.deferMarkReady)
    if (nextSliceIndex >= total) {
      return (!loaderWarmStopped && !shadersSkipped && !ctrl.loaderDismissed ? runHiddenWarmup() : Promise.resolve()).then(() => {
        if (!deps.getLost()) markShadersReady(deferMarkReady)
      })
    }

    loaderWarmActive = true
    loaderWarmStopped = false
    shaderPhase = 'loader'
    if (warmStartedAt === 0) warmStartedAt = performance.now()
    loading.shaderProgress?.(compiledSlices, total)

    let settle!: () => void
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const doneNow = (handoff: boolean) => {
      if (settled) return
      settled = true
      if (timer !== null) { clearTimeout(timer); timer = null }
      loaderWarmActive = false
      loaderWarmStopped = true
      if (handoff && nextSliceIndex < total && !deps.getLost()) {
        startSecondaryWarmup()
      }
      settle()
    }

    loaderWarmPromise = new Promise<void>((resolve) => { settle = resolve })

    loading.onSkipShaders?.(() => {
      shadersSkipped = true
      if (settled) return
      doneNow(true)
      // (Held for the arrival/boot-gate, the loader goes when the gate/map finishes: Skip only stops waiting for shaders.)
      if (!ctrl.heldForArrival && !deferMarkReady) ctrl.finishLoading()
    })

    // One slice can wait for a whole batch of async driver compiles. Count completions, never submissions.
    const deadline = performance.now() + maxMs
    // A single cold night variant took 54 s on integrated graphics. Allow another normal boot stage for contention.
    const stallMs = 90_000
    const progress = () => compiledSlices + getPipelineRegistrySnapshot(device).totalCompiled
    const advancing = headway(false, stallMs)
    advancing(progress(), performance.now())
    const checkProgress = () => {
      const now = performance.now()
      const remaining = deadline - now
      if (remaining <= 0 || !advancing(progress(), now)) doneNow(true)
      else timer = setTimeout(checkProgress, Math.min(remaining, 1000))
    }
    timer = maxMs <= stallMs ? setTimeout(() => doneNow(true), maxMs) : setTimeout(checkProgress, 1000)

    loaderLoopPromise = runPacedSlices(slices, {
      startIndex: nextSliceIndex,
      delayMs: phone ? 8 : 0,
      skipYieldOnUndefined: true,
      isStopped: () => deps.getLost() || loaderWarmStopped || shadersSkipped || ctrl.loaderDismissed || performance.now() >= deadline,
      onStep: (idx) => {
        nextSliceIndex = idx + 1
        compiledSlices = Math.min(total, compiledSlices + 1)
        gpuPipelines()?.markWarmStep?.(1)
        if (!loaderWarmStopped && !shadersSkipped && !ctrl.loaderDismissed) {
          loading.shaderProgress?.(compiledSlices, total)
        }
      },
    }).then(async () => {
      // Run any external `'boot'` / `'first5m'` providers registered on `pipelines` (#1610, #1611).
      if (!deps.getLost() && !loaderWarmStopped && !shadersSkipped && !ctrl.loaderDismissed && performance.now() < deadline) {
        for (const provider of externalWarmProviders.values()) {
          const phases = provider.phases ?? ['boot', 'first5m']
          if (!phases.includes('boot') && !phases.includes('first5m')) continue
          try { await provider.warm() } catch (e) { console.warn(`shader warmup provider "${provider.id}" failed:`, e) }
        }
      }
      if (nextSliceIndex >= total && !deps.getLost()) {
        if (!loaderWarmStopped && !shadersSkipped && !ctrl.loaderDismissed) {
          await runHiddenWarmup()
        }
        markShadersReady(deferMarkReady)
        // (Held for the arrival/boot-gate, the loader says "Ready" only once hidden warmup frames & handoff complete.)
        if (!loaderWarmStopped && !shadersSkipped && !ctrl.loaderDismissed && !ctrl.heldForArrival && !deferMarkReady) {
          loading.step('shaders')
        }
        doneNow(false)
      } else {
        doneNow(true)
      }
    })

    return loaderWarmPromise
  }

  /** The cover may go before behind-loader warmup ran (fallback timer, arrival hold cap): hand off to the background (#1611). */
  const afterLoaderDismissed = () => {
    if (LOCAL && !globalThis.VW_LANDING && !stageWorkbench && !getPodiumActive() && !shadersReady && !loaderWarmActive && !backgroundWarmStarted && !isStopped()) {
      buildSecondarySlices(true)
      startSecondaryWarmup()
    }
  }

  return {
    bind: (controller: PipelinesController) => { ctrl = controller },
    shaders,
    markShadersReady,
    markShadersReadyFinal,
    registerWarmupProvider,
    startSecondaryWarmup,
    warmActiveShadersBehindLoader,
    afterLoaderDismissed,
  }
}
