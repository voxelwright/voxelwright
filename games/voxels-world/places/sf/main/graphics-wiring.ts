// The graphics settings (graphics-settings.ts) made for this device, or moved to the one that replaced a lost one.
import type { EngineContext } from '../../../../../engine/runtime/create-engine.ts'
import { qualitySpecFor } from '../../../../../engine/page/perf-mode.ts'
import { createGraphicsSettings } from './graphics-settings.ts'
import type { GameServices } from './services.ts'

export function wireGraphicsSettings(ctx: EngineContext<GameServices>, mountHwUiIfWanted: (ctx: EngineContext<GameServices>) => void): void {
  const { env, gpu: gpuSvc, worldUi } = ctx.services
  const shell = gpuSvc.shell!
  const march = gpuSvc.pipelines!.march
  const farModel = gpuSvc.pipelines!.farModel
  const device = gpuSvc.device!
  const gpu = gpuSvc.gpu!
  if (!gpuSvc.graphics) {
    gpuSvc.graphics = createGraphicsSettings({
      query: env.query,
      canvas: env.canvas,
      laid: env.laid,
      gpu,
      device,
      march,
      farModel,
      over: env.over,
      pacing: env.pacing!,
      off: env.off,
      phone: env.phone,
      budgetTier: shell.budgetTier,
      hasCompute: gpuSvc.hasCompute,
      stageWorkbench: env.stageWorkbench,
      podiumHost: !!env.podiumHost,
      eagerAll: shell.eagerAll,
      adapterHints: shell.adapterHints,
      bootAuto: shell.bootAuto,
      bootDisplay: shell.bootDisplay,
      bootTier: shell.bootTier,
      bootFeatures: shell.bootFeatures,
      initialAutoTier: shell.autoTier,
      hasExplicitTier: shell.hasExplicitTier,
      hasSavedTier: shell.hasSavedTier,
      savedResPrefs: shell.savedResPrefs,
      savedLegacyGfx: shell.savedLegacyGfx,
      savedUpPrefs: shell.savedUpPrefs,
      initialActiveMaxCanvasPixels: shell.activeMaxCanvasPixels,
      initialUpscaleMode: shell.upscaleMode,
      initialTaaEnabled: shell.taaEnabled,
      initialTaaSharpness: shell.taaSharpness,
      initialUserSetUpscale: shell.userSetUpscale,
      initialUserSetSharpness: shell.userSetSharpness,
      initialUserSetMotionBlur: shell.userSetMotionBlur,
      getFastestMs: () => gpuSvc.frameLoop?.fastestMs ?? (1000 / 60),
      getTelemetry: () => worldUi.telemetry,
      getSettingsOpen: () => Boolean(worldUi.realmControls?.settingsOpen),
      getNearPainted: () => gpuSvc.pipelines!.nearPainted,
      getFirstDrawn: () => gpuSvc.pipelines!.firstDrawn,
      isLost: () => gpuSvc.deviceLoss?.isLost() ?? false,
      setPaused: (v) => { ctx.hsm.setPauseReason('graphics-probe', Boolean(v)); ctx.clock.setPaused(ctx.hsm.simPaused) },
      getWorkCpuMs: () => gpuSvc.frameLoop?.workCpuMs ?? 0,
      getFlags: () => env.flags,
      setFlags: (v) => { env.flags = v },
      getGiOverride: () => gpuSvc.pipelines!.giOverride,
      getRestirOverride: () => gpuSvc.pipelines!.restirOverride,
      getTaaPass: () => gpuSvc.pipelines!.taaPass,
      getTaaFailed: () => gpuSvc.pipelines!.taaFailed,
      ensureTaa: (want) => gpuSvc.pipelines!.ensureTaa(want),
      resetTaa: () => gpuSvc.pipelines!.resetTaa(),
      getDynShadowsEnabled: () => gpuSvc.pipelines!.dynShadowsEnabled,
      setDynShadowsEnabled: (v) => { gpuSvc.pipelines!.dynShadowsEnabled = v },
      getDynShadows: () => gpuSvc.pipelines!.dynShadows,
      getDynShadowsSize: () => gpuSvc.pipelines!.dynShadowsSize,
      ensureDynShadows: (sz) => gpuSvc.pipelines!.ensureDynShadows(sz),
      getVolCloudsEnabled: () => gpuSvc.pipelines!.volCloudsEnabled,
      setVolCloudsEnabled: (v) => { gpuSvc.pipelines!.volCloudsEnabled = v },
      getVolClouds: () => gpuSvc.pipelines!.volClouds,
      ensureVolClouds: () => gpuSvc.pipelines!.ensureVolClouds(),
      getFroxelFogEnabled: () => gpuSvc.pipelines!.froxelFogEnabled,
      setFroxelFogEnabled: (v) => { gpuSvc.pipelines!.froxelFogEnabled = v },
      getFroxelFog: () => gpuSvc.pipelines!.froxelFog,
      ensureFroxelFog: (dims) => gpuSvc.pipelines!.ensureFroxelFog(dims),
      getGiPass: () => gpuSvc.pipelines!.giPass,
      ensureGiPass: () => gpuSvc.pipelines!.ensureGiPass(),
      getRestirPass: () => gpuSvc.pipelines!.restirPass,
      ensureRestirPass: () => gpuSvc.pipelines!.ensureRestirPass(),
      getOpeningPasses: () => gpuSvc.pipelines!.pendingOpenings(),
      getTaaMs: () => gpuSvc.frameLoop?.taaMs ?? 0,
      getLastFroxelFogActive: () => gpuSvc.sceneRenderer?.lastFroxelFogActive ?? false,
      getFroxelFogMs: () => gpuSvc.frameLoop?.froxelFogMs ?? 0,
      getLastDynShadowActive: () => gpuSvc.sceneRenderer?.lastDynShadowActive ?? false,
      getDynShadowsMs: () => gpuSvc.frameLoop?.dynShadowsMs ?? 0,
      getLastVolCloudsActive: () => gpuSvc.sceneRenderer?.lastVolCloudsActive ?? false,
      getVolCloudsMs: () => gpuSvc.frameLoop?.volCloudsMs ?? 0,
      onWakeEggsAudio: () => { worldUi.eggs?.wakeAudio?.() },
      onCharPbrLod: (lod) => { gpuSvc.pipelines?.folk?.characters?.setPbrLod(lod) },
      onReleaseScreenTargets: () => {
        const p = gpuSvc.pipelines
        if (!p) return
        p.march.releaseScreenTargets()
        p.taaPass?.releaseTargets()
        p.blit.releaseScreenTargets()
        p.farModel.releaseScreenTargets()
        p.smoke?.releaseScreenTargets?.()
      },
      onTierApplied: (applied) => {
        // After the settings are on the GPU, so the passes they make are there to be warmed (#1658).
        void applied.then(() => gpuSvc.pipelines?.rewarmPasses())
      },
      onTierChanged: (tier, spec) => {
        mountHwUiIfWanted(ctx)
        gpuSvc.pipelines?.updatePhase6Tier(tier)
        if (env.query.get('surfaceMask') !== '0') gpuSvc.pipelines?.applyHeroSurfaceMask(spec.heroSurface !== 'basic')
        const hr = gpuSvc.pipelines?.heroRenderer
        if (hr?.warmMode && gpuSvc.graphics) {
          const tsrOn = gpuSvc.graphics.upscaleMode === 'tsr'
          void hr.warmMode({
            velocityMode: tsrOn ? 'colourVel' : 'colour',
            aux: !gpuSvc.graphics.activeFeatures.fastShade,
            mirrored: env.podiumActive,
            detailAtlas: gpuSvc.pipelines!.heroSurfaceMaskOn && !env.phone && spec.heroSurface === 'full',
          })
        }
      },
      onUpscaleModeChanged: (mode) => {
        const hr = gpuSvc.pipelines?.heroRenderer
        if (hr?.warmMode && gpuSvc.graphics) {
          const spec = qualitySpecFor(gpuSvc.graphics.activeTier, env.phone)
          void hr.warmMode({
            velocityMode: mode === 'tsr' ? 'colourVel' : 'colour',
            detailAtlas: gpuSvc.pipelines!.heroSurfaceMaskOn && !env.phone && spec.heroSurface === 'full',
          })
        }
      },
    })
  } else {
    gpuSvc.graphics.rebindGpu({ gpu, device, march, farModel, hasCompute: gpuSvc.hasCompute })
  }
}
