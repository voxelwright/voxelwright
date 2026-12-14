// The camera, the arrival and the controls that enter the world (camera.ts), wired to the pipelines.
import type { EnginePlugin } from '../../../../../engine/runtime/create-engine.ts'
import { createCameraAndEntry } from './camera.ts'
import type { GameServices } from './services.ts'

export function buildCameraEntryPlugin(exploredEarly: () => boolean): EnginePlugin<GameServices> {
  return {
    id: 'camera-entry',
    order: 30,
    requires: ['render-pipelines'],
    async boot(ctx) {
      const { env, gpu: gpuSvc, camera: camSvc, worldUi } = ctx.services
      const shell = gpuSvc.shell!
      const pipelines = gpuSvc.pipelines!
      camSvc.explored = exploredEarly()
      camSvc.controller = await createCameraAndEntry({
        query: env.query,
        canvas: env.canvas,
        laid: env.laid,
        controls: env.controls,
        core: shell.core,
        getInner: shell.getInner,
        nearMain: shell.nearMain,
        world: gpuSvc.world!,
        march: pipelines.march,
        farModel: pipelines.farModel,
        getWorld: () => gpuSvc.world!,
        getMarch: () => gpuSvc.pipelines!.march,
        getFarModel: () => gpuSvc.pipelines!.farModel,
        getStreetLife: () => worldUi.streetLife,
        getNeighborhood: () => worldUi.neighborhood,
        seen: env.seen,
        podiumHost: !!env.podiumHost,
        podiumActive: env.podiumActive,
        getPodiumActive: () => env.podiumActive,
        stageWorkbench: env.stageWorkbench,
        startX: shell.startX,
        startZ: shell.startZ,
        upright: shell.upright,
        directLL: shell.directLL,
        arrive: shell.arrive,
        earlyAt: shell.earlyAt,
        earlyLook: shell.earlyLook,
        earlyFov: shell.earlyFov,
        applyOpeningFrustum: shell.applyOpeningFrustum,
        underfootPromise: shell.underfootPromise,
        afterDissolve: pipelines.afterDissolve,
        afterNearPaint: pipelines.afterNearPaint,
        joined: !!shell.joined,
        chosen: Boolean(shell.ticket?.lobby && !shell.askedYes),
        soundEnabled: pipelines.soundEnabled,
        startSound: pipelines.startSound,
        openRadioPicker: () => gpuSvc.pipelines!.openRadioPicker(),
        handleQuickRadioKey: (code, e) => gpuSvc.pipelines?.quickTuner?.handleKeyDown(code, e) ?? false,
        getEars: () => gpuSvc.pipelines?.ears ?? null,
        isExplored: () => camSvc.explored,
        setExplores: (fn) => { camSvc.explores = fn },
        setDismissArrivalCover: (fn) => { camSvc.dismissArrivalCover = fn },
      })
    },
  }
}
