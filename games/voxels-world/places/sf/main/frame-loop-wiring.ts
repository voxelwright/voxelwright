// The frame loop (frame-loop.ts) built from the game's services. `createEngine`'s lifecycle hooks drive it: `frame` calls
// `prepareFrame`, `render` calls `renderPrepared`.
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { EngineContext } from '../../../../../engine/runtime/create-engine.ts'
import type { createAtmosphere } from '../../../../../engine/page/main/atmosphere.ts'
import { createFrameLoop, type FrameLoopController } from './frame-loop.ts'
import type { createLocalLights } from './local-lights.ts'
import type { GameServices } from './services.ts'
import type { createShaderProbeOwner } from './shader-probe-owner.ts'
import type { World } from '../../../../../engine/page/world.ts'

export function wireFrameLoop(
  ctx: EngineContext<GameServices>,
  { atmos, localLights, probe, nearLevels }: {
    atmos: ReturnType<typeof createAtmosphere>
    localLights: ReturnType<typeof createLocalLights>
    probe: ReturnType<typeof createShaderProbeOwner>
    nearLevels: World['levels']
  },
): FrameLoopController {
  const { env, gpu: gpuSvc, camera: camSvc, sim, worldUi } = ctx.services
  const shell = gpuSvc.shell!
  const pipelines = gpuSvc.pipelines!
  const camera = camSvc.controller!
  const march = pipelines.march
  const farModel = pipelines.farModel
  const device = gpuSvc.device!
  const gpu = gpuSvc.gpu!
  const graphics = gpuSvc.graphics!
  // Driven by `createEngine`'s lifecycle hooks (`frame` -> `prepareFrame`, `render` -> `renderPrepared`).
  const frameLoop = createFrameLoop({
    query: env.query,
    canvas: env.canvas,
    context: gpuSvc.context!,
    gpu,
    device,
    hsm: ctx.hsm,
    simClock: ctx.clock,
    externalDriver: true,
    onBurstState: (active) => {
      if (active) ctx.engine.stop()
      else if (ctx.engine.state === 'running' && !ctx.hsm.frameSuspended) ctx.engine.start()
    },
    isLost: () => gpuSvc.deviceLoss?.isLost() ?? false,
    getLostWhy: () => gpuSvc.deviceLoss?.why() ?? '',
    getPortalAlpha: shell.getPortalAlpha,
    core: shell.core,
    getInner: shell.getInner,
    world: gpuSvc.world!,
    march,
    farModel,
    nearLevels,
    askNowDefault: shell.askNowDefault,
    getSceneRenderer: () => gpuSvc.sceneRenderer!,
    getOverlayRenderer: () => gpuSvc.overlayRenderer!,
    blit: pipelines.blit,
    getHwUi: () => gpuSvc.hwUi,
    taaGlowSrc: pipelines.taaGlowSrc,
    getTaaPass: () => gpuSvc.pipelines!.taaPass,
    getTaaSharpness: () => graphics.taaSharpness,
    getUpscaleMode: () => graphics.upscaleMode,
    getFroxelFog: () => gpuSvc.pipelines!.froxelFog,
    getShaderProbeGpu: probe.gpu,
    pacing: env.pacing!,
    choice: graphics.choice,
    fixed: graphics.fixed,
    clocked: graphics.clocked,
    hasExplicitTier: shell.hasExplicitTier,
    hasSavedTier: shell.hasSavedTier,
    getActiveTier: () => graphics.activeTier,
    getActiveSpec: () => graphics.activeSpec,
    getUserSetMotionBlur: () => graphics.userSetMotionBlur,
    getScale: () => graphics.scale,
    getFlags: () => env.flags,
    fit: graphics.fit,
    fitOrDrain: graphics.fitOrDrain,
    releaseScreenTargets: graphics.releaseScreenTargets,
    phone: env.phone,
    steer: graphics.steer,
    shedding: graphics.shedding,
    fixedGpuMs: graphics.fixedGpuMs,
    drawnScale: graphics.drawnScale,
    autoDetectCtrl: graphics.autoDetectCtrl,
    isPendingSettingsApply: () => graphics.pendingSettingsApply,
    pose: camera.pose,
    view: camera.view,
    eyeFine: camera.eyeFine,
    project: camera.project,
    walk: camera.walk,
    getSpeed: () => camera.speed,
    controls: env.controls,
    over: env.over,
    first: camera.first,
    joined: shell.joined,
    headlessSession: env.headlessSession,
    podiumActive: env.podiumActive,
    getPodiumActive: () => env.podiumActive,
    podiumHost: env.podiumHost,
    arrivalAsked: camera.arrivalAsked,
    getResting: () => camera.resting,
    setResting: (on) => { camera.resting = on },
    restful: camera.restful,
    leaveLanding: camera.leaveLanding,
    getAhead: () => camera.ahead,
    getShot: () => camera.shot,
    getDriveEnergy: () => camera.driveEnergy,
    getDriveDrift: () => camera.driveDrift,
    getPlayedHud: () => worldUi.playedHud,
    shown: atmos.shown,
    realmLook: atmos.realmLook,
    getGrade: () => atmos.grade,
    easeMood: atmos.easeMood,
    started: env.started,
    seen: env.seen,
    off: env.off,
    engineFrame: env.engineFrame,
    features: env.features,
    tempo: env.tempo,
    carplay: env.carplay,
    roomedBy: localLights.roomedBy,
    rainSheltered: localLights.rainSheltered,
    spoiled: env.spoiled,
    getPlayHooks: () => sim.playHooks,
    getInteriorSys: () => worldUi.interiors,
    getWalkInSys: () => worldUi.walkIn,
    getPhoneOs: () => worldUi.phone,
    getRewind: () => worldUi.rewind,
    getSmoke: () => gpuSvc.pipelines!.smoke,
    getDebris: () => gpuSvc.pipelines!.debris,
    getRoadTracks: () => gpuSvc.pipelines!.roadTracks,
    getCarWheels: () => gpuSvc.pipelines!.carWheels,
    getStaff: () => gpuSvc.pipelines!.staff,
    getEars: () => gpuSvc.pipelines!.ears,
    getStreetLife: () => worldUi.streetLife,
    getNeighborhood: () => worldUi.neighborhood,
    getSocial: () => worldUi.social,
    getPillars: () => worldUi.pillars,
    getMapSys: () => worldUi.mapSys,
    getSettingsOpen: () => Boolean(worldUi.realmControls?.settingsOpen),
    getFeedback: () => worldUi.feedback,
    getTelemetry: () => worldUi.telemetry,
    report: env.report,
    isMainSurveyReady: () => camera.mainSurveyReady,
    isResetInProgress: () => worldUi.resetInProgress,
    getResetWarmFrames: () => worldUi.resetWarmFrames,
    decResetWarmFrames: () => worldUi.decResetWarmFrames(),
    onIdlePrewarmDrained: () => { if (!LOCAL && gpuSvc.pipelines?.loaderDismissed) gpuSvc.pipelines.markShadersReady() },
    getTicking: () => sim.ticking,
    getTickSentAt: () => sim.tickSentAt,
    setTickSentAt: (at) => { sim.tickSentAt = at },
    afterDissolve: pipelines.afterDissolve,
    firstPictured: pipelines.firstPictured,
    nearPictured: pipelines.nearPictured,
    isLoaderDismissed: Boolean(LOCAL && !globalThis.VW_LANDING && !env.stageWorkbench && !env.podiumActive)
      ? () => gpuSvc.pipelines?.loaderDismissed ?? true
      : undefined,
    fullBootFrustum: Boolean(LOCAL && !globalThis.VW_LANDING && !env.stageWorkbench && !env.podiumActive),
  })
  return frameLoop
}
