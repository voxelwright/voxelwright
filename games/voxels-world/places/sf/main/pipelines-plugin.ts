// The critical pipelines (pipelines.ts) wired to the game's services: opened at boot and again after a lost device.
import { BUDGET } from '../../../../../engine/page/bay.ts'
import { paceProbe } from '../../../../../engine/page/pace-probe.ts'
import { QUALITY_SPECS } from '../../../../../engine/page/perf-mode.ts'
import type { EngineContext, EnginePlugin } from '../../../../../engine/runtime/create-engine.ts'
import { openPipelines } from './pipelines.ts'
import type { GameServices } from './services.ts'

export async function openGpuPipelinesFor(
  ctx: EngineContext<GameServices>,
  opts?: {
    skipSound?: boolean
    recover?: boolean
    upscaleMode?: NonNullable<GameServices['gpu']['shell']>['upscaleMode']
    taaEnabled?: boolean
    existingQuickTuner?: NonNullable<GameServices['gpu']['pipelines']>['quickTuner']
  },
) {
  const { env, gpu: gpuSvc, camera: camSvc, sim, worldUi } = ctx.services
  const shell = gpuSvc.shell!
  const p = await openPipelines({
    gpu: gpuSvc.gpu!,
    world: gpuSvc.world!,
    core: shell.core,
    controls: env.controls,
    over: env.over,
    query: env.query,
    canvas: env.canvas,
    pwa: env.pwa,
    phone: env.phone,
    stageWorkbench: env.stageWorkbench,
    podiumHost: env.podiumHost,
    hasCompute: gpuSvc.hasCompute,
    budgetTier: shell.budgetTier,
    renderMax: shell.renderMax,
    initMax: shell.initMax,
    halfInitMax: shell.halfInitMax,
    envProbeSize: shell.envProbeSize,
    bootSpec: shell.bootSpec,
    bootProfile: shell.bootProfile,
    bootFastShade: shell.bootFastShade,
    bootAutotile: shell.bootAutotile,
    gtaoAlloc: shell.gtaoAlloc,
    giAlloc: shell.giAlloc,
    sparseVisAlloc: shell.sparseVisAlloc,
    splitReflAlloc: shell.splitReflAlloc,
    restirAlloc: shell.restirAlloc,
    taaAsked: shell.taaAsked,
    dynShadowsAsked: shell.dynShadowsAsked,
    skyLutAsked: shell.skyLutAsked,
    volCloudsAsked: shell.volCloudsAsked,
    froxelFogAsked: shell.froxelFogAsked,
    initialUpscaleMode: opts?.upscaleMode ?? shell.upscaleMode,
    initialTaaEnabled: opts?.taaEnabled ?? shell.taaEnabled,
    initialClusterLightsEnabled: shell.clusterLightsEnabled,
    initialDynShadowsEnabled: shell.dynShadowsEnabled,
    initialSkyLutEnabled: shell.skyLutEnabled,
    initialVolCloudsEnabled: shell.volCloudsEnabled,
    initialFroxelFogEnabled: shell.froxelFogEnabled,
    initialGiOverride: shell.giOverride,
    initialRestirOverride: shell.restirOverride,
    eagerAll: opts?.recover ? true : shell.eagerAll,
    eagerTaa: shell.eagerTaa,
    eagerDynShadows: shell.eagerDynShadows,
    eagerSkyLut: shell.eagerSkyLut,
    eagerVolClouds: shell.eagerVolClouds,
    eagerFroxelFog: shell.eagerFroxelFog,
    eagerGi: shell.eagerGi,
    eagerRestir: shell.eagerRestir,
    eagerCluster: shell.eagerCluster,
    eagerGtao: shell.eagerGtao,
    eagerFog: shell.eagerFog,
    eagerSpace: shell.eagerSpace,
    eagerNight: shell.eagerNight,
    giParam: shell.giParam,
    restirParam: shell.restirParam,
    farAsked: shell.farAsked,
    releasedPromise: shell.releasedPromise,
    earlyEye: shell.earlyEye,
    earlyYaw: shell.earlyYaw,
    earlyPitch: shell.earlyPitch,
    earlyFov: shell.earlyFov,
    applyOpeningFrustum: shell.applyOpeningFrustum,
    getPodiumActive: () => env.podiumActive,
    getActiveTier: () => gpuSvc.graphics?.activeTier ?? shell.bootTier,
    getActiveFeatures: () => gpuSvc.graphics?.activeFeatures ?? shell.bootFeatures,
    getActiveSpec: () => gpuSvc.graphics?.activeSpec ?? shell.bootProfile,
    getScale: () => gpuSvc.graphics?.scale ?? 1,
    getLost: () => gpuSvc.deviceLoss?.isLost() ?? false,
    getHour: () => gpuSvc.atmos?.hour ?? 12,
    getFlames: () => sim.flames,
    getBodies: () => sim.bodies,
    getPlayHooks: () => sim.playHooks,
    getStreetLife: () => worldUi.streetLife,
    getPillars: () => worldUi.pillars,
    getFirst: () => camSvc.controller?.first ?? null,
    getSyncRadioTriggers: () => worldUi.syncRadioTriggers,
    setSilenceAudio: (fn) => { gpuSvc.silenceAudio = fn },
    getUpscaleMode: () => gpuSvc.graphics?.upscaleMode ?? opts?.upscaleMode ?? shell.upscaleMode,
    onUpscaleReady: (mode, enabled) => {
      const gfx = gpuSvc.graphics
      if (!gfx) return
      gfx.upscaleMode = mode
      gfx.pendingUpscaleMode = mode
      gfx.taaEnabled = enabled
    },
    onTaaFailed: () => {
      const gfx = gpuSvc.graphics
      if (!gfx) return
      gfx.upscaleMode = 'off'
      gfx.pendingUpscaleMode = 'off'
      gfx.taaEnabled = false
    },
    onResetGi: () => {
      if (gpuSvc.sceneRenderer) {
        gpuSvc.sceneRenderer.giNeedsReset = true
        gpuSvc.sceneRenderer.giForceFullFrames = 2
      }
    },
    onResetRestir: () => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.restirNeedsReset = true },
    onResetVolumetrics: () => {
      if (gpuSvc.sceneRenderer) {
        gpuSvc.sceneRenderer.volCloudsNeedsReset = true
        gpuSvc.sceneRenderer.froxelFogNeedsReset = true
      }
    },
    onResetTaa: () => {
      if (gpuSvc.sceneRenderer) {
        gpuSvc.sceneRenderer.taaNeedsReset = true
        gpuSvc.sceneRenderer.prevOverlayValid = false
      }
    },
    onFroxelFogReset: () => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.froxelFogNeedsReset = true },
    onVolCloudsReset: () => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.volCloudsNeedsReset = true },
    skipSound: opts?.skipSound,
    recover: opts?.recover,
    existingQuickTuner: opts?.existingQuickTuner,
    getLiveMarch: () => gpuSvc.pipelines!.march,
    getLiveWater: () => gpuSvc.pipelines!.water,
    sharedAudio: gpuSvc.sharedAudio,
    place: ctx.place,
  })
  gpuSvc.pipelines = p
  gpuSvc.gpu!.pipelines.onSyncCompile((offender) => {
    if (!offender.allowed) paceProbe.noteSyncCompile(offender.afterReady)
  })
  p.march.detail = Number(env.query.get('detail') ?? (shell.bootFeatures.fastShade ? QUALITY_SPECS.min.marchDetail : BUDGET.marchDetail))
  p.farModel.fineDetail = shell.bootTier === 'high' || shell.bootTier === 'ultra'
  if (!env.query.has('fardetail')) p.farModel.detail = shell.bootFeatures.fastShade ? QUALITY_SPECS.min.farDetail : shell.bootSpec.farDetail
  p.march.maps = env.podiumActive ? false : env.query.get('maps') !== '0'
  return p
}

export function buildRenderPipelinesPlugin(): EnginePlugin<GameServices> {
  return {
    id: 'render-pipelines',
    order: 20,
    requires: ['core-gpu-shell'],
    async boot(ctx) {
      const { env, gpu: gpuSvc } = ctx.services
      const shell = gpuSvc.shell!
      const p = await openGpuPipelinesFor(ctx)
      const pacing = env.features.start('pacing', {
        tier: shell.budgetTier,
        climb: env.query.get('climb') !== '0',
        scaleRange: shell.scaleRangeFor(shell.upscaleMode),
        blur: (strength, maxPx) => gpuSvc.pipelines!.march.setMotionBlur(strength, maxPx),
        reducedMotion: () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches,
      })
      env.pacing = pacing
      if (!shell.userSetMotionBlur && !shell.bootSpec.motionBlur) pacing.setMotionBlur(0, false)
      void p
    },
    teardown(ctx) {
      const { gpu: gpuSvc } = ctx.services
      try { gpuSvc.pipelines?.destroy() } catch { /* ignore */ }
      gpuSvc.pipelines = null
    },
  }
}
