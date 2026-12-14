// First-five-minutes warmup (#1610): the batched prewarm that starts with the boot downloads, its idle queue, and
// the hidden offscreen frames run before the loader goes.
import { behind } from './behind-loader.ts'
import { CATENARY_WIRES_ON, FURNITURE_ON, ON as BAY_ON } from '../../../../../engine/page/bay.ts'
import { furniture, furnitureView } from '../../../../../engine/page/street-furniture.ts'
import { glow, postFx } from '../../../../../engine/page/glow.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { MIRRORS, SHADOWS } from '../../../../../engine/page/march.ts'
import { qualitySpecFor } from '../../../../../engine/page/perf-mode.ts'
import { save } from '../../../../../engine/page/save.ts'
import {
  enqueueIdlePrewarm,
  runHiddenWarmupFrames,
  setPipelineRegistryMode,
  startOverlappedPrewarm,
  tierAllows,
  type HiddenWarmupResult,
  type PrewarmBatchResult,
  type PrewarmTask,
} from '../../../../../engine/page/pipeline-registry.ts'
import type { WarmupContext } from './pipeline-warmup.ts'
import type { PipelinesController } from './pipelines.ts'

export function createFirst5mPrewarm(context: WarmupContext, isWebKitUa: boolean) {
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
    bootSpec,
    earlyEye,
    earlyYaw,
    earlyPitch,
    earlyFov,
  } = deps
  const { device } = gpu
  const { groundTrailsWanted, brickSurfaceWanted, windFieldWanted, clothBannersWanted, ambientAirWanted } = context.wanted
  const { ensureFurniture, ensurePlanet, ensureSkyEggs, ensureCatenaryWires, ensureGroundTrails, ensureBrickSurface, ensureWindField, ensureClothBanners, ensureAmbientAir, ensureDrivingVfx, ensureRoosterParticles, ensureShallowWaterWakes, ensureDebrisParticles, ensureGpuSmokeGrid, ensureSkyLut, ensureClusterLights, ensureTaa, ensureDynShadows, ensureGiPass, ensureFroxelFog, ensureVolClouds, ensureRestirPass } = context.ensure
  // Bound once, as soon as the controller exists; nothing here runs before that.
  let ctrl!: PipelinesController

  let overlappedPrewarmPromise: Promise<PrewarmBatchResult> | null = null
  let hiddenWarmupPromise: Promise<HiddenWarmupResult> | null = null
  let tier2OverlaysExpected = false
  let tier2OverlaysWarmPromise: Promise<unknown> | null = null
  let tier2OverlaysResolve: ((p: Promise<unknown>) => void) | null = null
  const tier2OverlaysReady = new Promise<Promise<unknown>>((resolve) => { tier2OverlaysResolve = resolve })

  const markTier2OverlaysExpected = () => {
    tier2OverlaysExpected = true
  }
  const setTier2OverlaysWarm = (p: Promise<unknown>) => {
    tier2OverlaysWarmPromise = p
    tier2OverlaysResolve?.(p)
    tier2OverlaysResolve = null
  }

  /**
   * Executes 2 hidden offscreen warmup frames before loader dismiss covering first-5-minute effects
   * (`boost`, `tracers`, `explosions`, `glass`, `rain`) followed by `device.queue.onSubmittedWorkDone()` (#1610).
   */
  const runHiddenWarmup = (): Promise<HiddenWarmupResult> => {
    if (hiddenWarmupPromise) return hiddenWarmupPromise
    if (stageWorkbench || globalThis.VW_LANDING || query.get('shader_warm') === '0' || isStopped()) {
      hiddenWarmupPromise = Promise.resolve({
        frames: 0,
        coveredEffects: [],
        durationMs: 0,
        workDoneMs: 0,
        skipped: true,
      })
      return hiddenWarmupPromise
    }
    hiddenWarmupPromise = (async () => {
      // Wait for overlapped t=0 first-5m pipeline compilations, bounded as a whole so a slow or failing optional pass never stalls loader dismissal (#1610).
      const activeTier = deps.getActiveTier()
      const activeFeats = deps.getActiveFeatures()
      const wantOptics = hasCompute && !activeFeats.fastShade && tierAllows(activeTier, 'med')
      const waitTier2Overlays = tier2OverlaysWarmPromise
        ? tier2OverlaysWarmPromise
        : tier2OverlaysExpected
          ? tier2OverlaysReady.then((p) => p)
          : Promise.resolve()
      const allWarmups = Promise.allSettled([
        overlappedPrewarmPromise ?? Promise.resolve(),
        waitTier2Overlays,
        blit.warmFirst5m?.({ optics: wantOptics, scope: true }),
        blit.warmFx(),
        ctrl.smoke?.warm?.(),
        ctrl.debris?.warm?.(),
        ctrl.drivingVfx ? Promise.resolve() : ensureDrivingVfx(),
      ])
      let warmupTimeoutId: ReturnType<typeof setTimeout> | null = null
      await Promise.race([
        allWarmups,
        new Promise<void>((resolve) => { warmupTimeoutId = setTimeout(resolve, 8000) }),
      ])
      if (warmupTimeoutId !== null) clearTimeout(warmupTimeoutId)
      if (isStopped()) {
        return { frames: 0, coveredEffects: [], durationMs: 0, workDoneMs: 0, skipped: true }
      }
      const warmView = {
        eye: earlyEye,
        forward: [Math.sin(earlyYaw) * Math.cos(earlyPitch), Math.sin(earlyPitch), -Math.cos(earlyYaw) * Math.cos(earlyPitch)] as const,
        right: [Math.cos(earlyYaw), 0, Math.sin(earlyYaw)] as const,
        up: [0, 1, 0] as const,
        tanHalf: Math.tan((earlyFov * Math.PI) / 360),
      }
      const hiddenSrc = {
        texture: null as unknown as GPUTexture,
        color: null as unknown as GPUTextureView,
        size: [64, 64] as [number, number],
        allocSize: [64, 64] as [number, number],
      }
      const explosionFx = postFx()
      explosionFx.view = warmView
      explosionFx.aspect = 1
      explosionFx.shock = {
        at: [warmView.eye[0] + warmView.forward[0] * 30, warmView.eye[1] + warmView.forward[1] * 30, warmView.eye[2] + warmView.forward[2] * 30],
        radius: 0.2,
        power: 0.35,
      }
      return runHiddenWarmupFrames(device, {
        sceneFormat: gpu.sceneFormat,
        displayFormat: gpu.format,
        width: 64,
        height: 64,
        frames: 2,
        isStopped,
        effects: {
          boost: (ctx) => {
            if (!ctrl.drivingVfx) return false
            const ready = ctrl.drivingVfx.prepare({
              view: warmView,
              target: {
                color: ctx.colorView,
                depth: ctx.depthView,
                size: [ctx.width, ctx.height],
              },
              dt: 0.016,
              worldRate: 1,
              time: 0,
              day: 1,
              rain: 0,
              fog: 0,
              speedKmh: 220,
              exhausts: [{
                pos: [warmView.eye[0] + warmView.forward[0] * 30, warmView.eye[1] + warmView.forward[1] * 30, warmView.eye[2] + warmView.forward[2] * 30],
                dir: [warmView.forward[0], warmView.forward[1], warmView.forward[2]],
                boost: true,
                strength: 0.8,
              }],
            })
            if (!ready) return false
            const pass = ctx.encoder.beginRenderPass({
              label: `warmup-boost-${ctx.frameIndex}`,
              colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
            })
            ctrl.drivingVfx.record(pass, false)
            pass.end()
            return true
          },
          tracers: (ctx) => {
            hiddenSrc.texture = ctx.colorTex
            hiddenSrc.color = ctx.colorView
            // Pass time=0 so auto-exposure never consumes resetEyeNext or perturbs lastEyeTime on hidden frames (#1610).
            blit(
              ctx.encoder,
              hiddenSrc,
              ctx.displayView,
              0,
              0,
              [1, 1],
              0,
              [1, 1, 1],
              0,
              0,
              null,
              ctx.depthView,
              null,
              null,
              1,
              1,
              0,
              0,
              [ctx.width, ctx.height],
            )
            return true
          },
          explosions: (ctx) => {
            hiddenSrc.texture = ctx.colorTex
            hiddenSrc.color = ctx.colorView
            // Exercise glow lastFx (blast shockwave + FX composite) with time=0 so eye adaptation is untouched.
            blit(
              ctx.encoder,
              hiddenSrc,
              ctx.displayView,
              0,
              0,
              [1, 1],
              0,
              [1, 1, 1],
              0,
              0,
              explosionFx,
              ctx.depthView,
              null,
              null,
              1,
              1,
              0,
              0,
            )
            return true
          },
          glass: (ctx) => {
            if (typeof march.renderAuxView !== 'function') return false
            // Exercise march-vis + march-shade mirrors/glass pipelines on the hidden 64x64 target without touching main history.
            march.renderAuxView(
              ctx.encoder,
              { color: ctx.colorView, depth: ctx.depthView, size: [ctx.width, ctx.height], format: gpu.sceneFormat },
              warmView,
              SHADOWS | MIRRORS,
              0,
            )
            return true
          },
          rain: (ctx) => {
            hiddenSrc.texture = ctx.colorTex
            hiddenSrc.color = ctx.colorView
            const sharp = activeFeats.fastShade ? 0 : 0.34
            blit(
              ctx.encoder,
              hiddenSrc,
              ctx.displayView,
              sharp,
              0,
              [1, 1],
              0,
              [1, 1, 1],
              0,
              0,
              null,
              ctx.depthView,
              null,
              null,
              1,
              1,
              0,
              0.7,
            )
            return true
          },
        },
      })
    })()
    return hiddenWarmupPromise
  }

  const startBootPrewarm = () => {
    // Overlapped t=0 batched `Promise.all` prewarm for active-tier `'first5m'` passes (parallel with chunk/car downloads,
    // never prewarming `'studio'`, `'lazy'`, `'idle'`, or higher-tier shaders, #1610).
    if (!stageWorkbench && !globalThis.VW_LANDING && query.get('shader_warm') !== '0') {
      const bootTierNow = deps.getActiveTier()
      const bootFeatsNow = deps.getActiveFeatures()
      const wantGiBoot = bootFeatsNow.gi && !bootFeatsNow.fastShade
      const initUpscaleNow = deps.getUpscaleMode?.() ?? ctrl.upscaleMode
      const first5mTasks: PrewarmTask[] = [
        {
          id: 'march-secondary',
          warmPhase: 'first5m',
          minTier: 'min',
          run: () => { march.warmSecondary(); return march.whenWarm() },
        },
        {
          id: 'far-secondary',
          warmPhase: 'first5m',
          minTier: 'min',
          run: () => farModel.warmSecondary?.(),
        },
        {
          id: 'glow-first5m',
          warmPhase: 'first5m',
          minTier: 'min',
          run: () => Promise.all([
            blit.warmFirst5m?.({ optics: hasCompute && !bootFeatsNow.fastShade && tierAllows(bootTierNow, 'med'), scope: true }),
            blit.warmFx(),
          ]),
        },
        {
          id: 'driving-vfx',
          warmPhase: 'first5m',
          minTier: 'min',
          run: () => ensureDrivingVfx(),
        },
        { id: 'falling', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.falling?.warm?.() },
        { id: 'folk', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.folk?.warm?.() },
        { id: 'car-wheels', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.carWheels?.warm?.() },
        { id: 'under', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.shade?.warm?.() },
        { id: 'road-tracks', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.roadTracks?.warm?.() },
        { id: 'debris', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.debris?.warm?.() },
        { id: 'smoke', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.smoke?.warm?.() },
        { id: 'water', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.water?.warm?.() },
        { id: 'marine', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.marine?.warm?.() },
        { id: 'wand', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.staff?.warm?.() },
      ]
      if (hasCompute) {
        first5mTasks.push(
          { id: 'rooster-particles', warmPhase: 'first5m', minTier: 'min', run: () => ensureRoosterParticles() },
          { id: 'debris-particles', warmPhase: 'first5m', minTier: 'min', run: () => ensureDebrisParticles() },
        )
        if (!phone && !bootFeatsNow.fastShade) {
          first5mTasks.push(
            { id: 'gpu-smoke-grid', warmPhase: 'first5m', minTier: 'med', run: () => ensureGpuSmokeGrid() },
            { id: 'shallow-water-wakes', warmPhase: 'first5m', minTier: 'med', run: () => ensureShallowWaterWakes() },
          )
        }
      }
      if (ctrl.skyLutEnabled && !ctrl.skyLut && hasCompute) {
        first5mTasks.push({ id: 'sky-lut', warmPhase: 'first5m', minTier: 'min', run: () => ensureSkyLut() })
      }
      if (ctrl.clusterLightsEnabled && !march.localLights.clustered && hasCompute) {
        first5mTasks.push({ id: 'cluster-lights', warmPhase: 'first5m', minTier: 'min', run: () => ensureClusterLights() })
      }
      if (initUpscaleNow !== 'off' && !ctrl.taaPass && hasCompute && !bootFeatsNow.fastShade) {
        first5mTasks.push({ id: 'taa', warmPhase: 'first5m', minTier: 'med', run: () => ensureTaa(initUpscaleNow) })
      }
      if (ctrl.dynShadowsEnabled && !ctrl.dynShadows && !bootFeatsNow.fastShade) {
        first5mTasks.push({ id: 'dyn-shadows', warmPhase: 'first5m', minTier: 'med', run: () => ensureDynShadows(bootSpec.dynShadowSize) })
      }
      if (ctrl.volCloudsEnabled && !ctrl.volClouds && hasCompute && !bootFeatsNow.fastShade) {
        first5mTasks.push({ id: 'vol-clouds', warmPhase: 'first5m', minTier: 'med', run: () => ensureVolClouds() })
      }
      if (ctrl.froxelFogEnabled && !ctrl.froxelFog && !phone && !bootFeatsNow.fastShade && hasCompute) {
        first5mTasks.push({ id: 'froxel-fog', warmPhase: 'first5m', minTier: 'med', run: () => ensureFroxelFog(bootSpec.froxelDims) })
      }
      if ((ctrl.giOverride ?? (wantGiBoot && (!phone || bootSpec.gi))) && !ctrl.giPass && hasCompute && giParam !== '0') {
        first5mTasks.push({ id: 'gi', warmPhase: 'first5m', minTier: 'high', run: () => ensureGiPass() })
      }
      if ((ctrl.restirOverride ?? (wantGiBoot && budgetTier !== 'xr' && (!phone || bootSpec.restir))) && !ctrl.restirPass && hasCompute && restirParam !== '0') {
        first5mTasks.push({ id: 'restir', warmPhase: 'first5m', minTier: 'high', run: () => ensureRestirPass() })
      }
      if (BAY_ON && FURNITURE_ON && !furnitureView()) {
        first5mTasks.push({ id: 'furniture', warmPhase: 'first5m', minTier: 'min', run: () => ensureFurniture() })
      }
      if (BAY_ON && CATENARY_WIRES_ON && !ctrl.catenaryWires) {
        first5mTasks.push({ id: 'catenary-wires', warmPhase: 'first5m', minTier: 'min', run: () => ensureCatenaryWires() })
      }
      overlappedPrewarmPromise = startOverlappedPrewarm(device, first5mTasks, {
        activeTier: bootTierNow,
        isStopped,
        maxConcurrency: isWebKitUa || deps.recover ? 2 : undefined,
      })
      if (deps.recover) {
        void overlappedPrewarmPromise.finally(() => {
          if (!isStopped()) setPipelineRegistryMode(device, 'play')
        })
      }

      // Soft background `'idle'` queue (drained at most 1 per 200 ms when CPU frame work < 10 ms in `frame-loop.ts`).
      // Each Track C idle task reuses the exact #1600 `qualitySpecFor` predicate so disabled tiers never allocate it.
      const idleTasks: PrewarmTask[] = [
        { id: 'planet', warmPhase: 'idle', minTier: 'min', run: () => (!ctrl.planet ? ensurePlanet() : undefined) },
        { id: 'sky-eggs', warmPhase: 'idle', minTier: 'min', run: () => (!ctrl.skyEggs ? ensureSkyEggs() : undefined) },
      ]
      if (!phone) {
        idleTasks.push({ id: 'glow-look', warmPhase: 'idle', minTier: 'med', run: () => blit.warmLook() })
      }
      if (windFieldWanted) {
        idleTasks.push({
          id: 'wind-field',
          warmPhase: 'idle',
          minTier: 'med',
          run: () => (!getPodiumActive() && !ctrl.windField && !deps.getActiveFeatures().fastShade && (query.get('wind') === '1' || qualitySpecFor(deps.getActiveTier(), phone).windField) ? ensureWindField() : undefined),
        })
      }
      if (groundTrailsWanted) {
        idleTasks.push({
          id: 'ground-trails',
          warmPhase: 'idle',
          minTier: 'med',
          run: () => (!getPodiumActive() && !ctrl.groundTrails && !deps.getActiveFeatures().fastShade && (query.get('trails') === '1' || qualitySpecFor(deps.getActiveTier(), phone).groundTrails !== 'off') ? ensureGroundTrails() : undefined),
        })
      }
      if (brickSurfaceWanted) {
        idleTasks.push({
          id: 'brick-surface',
          warmPhase: 'idle',
          minTier: 'med',
          run: () => (!getPodiumActive() && !ctrl.brickSurface && !deps.getActiveFeatures().fastShade && (query.get('bricksurf') === '1' || qualitySpecFor(deps.getActiveTier(), phone).brickSurface !== 'off') ? ensureBrickSurface() : undefined),
        })
      }
      if (clothBannersWanted) {
        idleTasks.push({
          id: 'cloth-banners',
          warmPhase: 'idle',
          minTier: 'med',
          run: () => (!getPodiumActive() && !ctrl.clothBanners && !deps.getActiveFeatures().fastShade && (query.get('banners') === '1' || qualitySpecFor(deps.getActiveTier(), phone).windField) ? ensureClothBanners() : undefined),
        })
      }
      if (ambientAirWanted) {
        idleTasks.push({
          id: 'ambient-air',
          warmPhase: 'idle',
          minTier: 'med',
          run: () => (!deps.getActiveFeatures().fastShade && (query.get('ambient_air') === '1' || qualitySpecFor(deps.getActiveTier(), phone).ambientAir) ? (ctrl.ambientAir ? ctrl.ambientAir.warm() : ensureAmbientAir()) : undefined),
        })
      }
      enqueueIdlePrewarm(device, idleTasks, { activeTier: bootTierNow })
    }
  }

  return {
    bind: (controller: PipelinesController) => { ctrl = controller },
    runHiddenWarmup,
    markTier2OverlaysExpected,
    setTier2OverlaysWarm,
    startBootPrewarm,
  }
}
