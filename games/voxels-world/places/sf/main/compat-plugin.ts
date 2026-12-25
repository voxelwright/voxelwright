// The page's harness global: what checks and scripts read of the running engine (compat-global.ts).
import { FITTINGS_ON, TREE_MESH_ON } from '../../../../../engine/page/bay.ts'
import { hud } from '../../../../../engine/page/hud.ts'
import { input } from '../../../../../engine/page/input.ts'
import { paceExtension, paceProbe, paceReset, paceStatus } from '../../../../../engine/page/pace-probe.ts'
import { getPipelineRegistrySnapshot } from '../../../../../engine/page/pipeline-registry.ts'
import type { EnginePlugin } from '../../../../../engine/runtime/create-engine.ts'
import type { GameServices } from './services.ts'

export function buildCompatHarnessPlugin(): EnginePlugin<GameServices> {
  return {
    id: 'compat-harness',
    order: 60,
    requires: ['place-runtime'],
    boot(ctx) {
      const { env, gpu: gpuSvc, camera: camSvc, compat } = ctx.services
      compat.mount()
      compat.define({
        get runtime() { return ctx.engine },
        get place() { return ctx.place },
        get gpu() { return gpuSvc.gpu },
        get world() { return gpuSvc.world },
        get march() { return gpuSvc.pipelines?.march ?? null },
        get shaders() { return gpuSvc.pipelines?.shaders ?? null },
        get settingsTrace() { return gpuSvc.pipelines?.settingsTrace() ?? null },
        get pipelines() { return gpuSvc.device ? getPipelineRegistrySnapshot(gpuSvc.device) : null },
        pose: camSvc.controller!.pose,
        input: env.controls,
        hud: env.over,
        view: camSvc.controller!.view,
        seen: env.seen,
        off: env.off,
        first: camSvc.controller!.first,
        pace: {
          status: paceStatus,
          reset: paceReset,
          resetWindow: paceProbe.resetStructuralWindow,
          structural: paceProbe.structuralSnapshot,
          hook: () => paceProbe.installStructuralHooks(),
          analyseStructural: paceProbe.analyseStructuralPace,
          extension: paceExtension,
        },
        get scale() { return gpuSvc.graphics!.scale },
        set scale(v: number) { gpuSvc.graphics!.scale = v; env.pacing!.governor.pin(v) },
        renderGraphStats: () => ({
          march: gpuSvc.pipelines?.march.renderGraphStats?.() ?? null,
          overlay: gpuSvc.overlayRenderer?.renderGraphStats?.() ?? gpuSvc.overlayRenderer?.renderGraph?.stats() ?? null,
        }),
        carReflectionsStats: () => gpuSvc.overlayRenderer?.carReflectionsStats?.() ?? null,
        shadeStats: () => gpuSvc.pipelines?.shade?.stats ?? null,
        streetTrees: () => {
          const trees = gpuSvc.pipelines?.streetTrees ?? null
          const view = gpuSvc.pipelines?.streetTreeView ?? null
          const cam = camSvc.controller?.view()
          const aspect = env.canvas.width / Math.max(1, env.canvas.height)
          return {
            enabled: TREE_MESH_ON,
            store: trees?.stats() ?? null,
            view: view
              ? {
                  ...view.stats,
                  triangles: Math.round(view.stats.vertices / 3),
                  inViewTriangles: trees && cam ? view.inViewTriangles(cam, trees, aspect) : 0,
                }
              : null,
            nearCrowns: (maxDistM = 60) => (trees && cam ? trees.nearCrowns(cam.eye[0], cam.eye[2], maxDistM * 10) : []),
          }
        },
        fittings: () => {
          const store = gpuSvc.pipelines?.fittings ?? null
          const view = gpuSvc.pipelines?.fittingsView ?? null
          const cam = camSvc.controller?.view()
          return {
            enabled: FITTINGS_ON,
            store: store?.stats() ?? null,
            view: view ? { ...view.stats } : null,
            nearFittings: (maxDistM = 80) => (store && cam ? store.nearFittings(cam.eye[0], cam.eye[2], maxDistM * 10) : []),
          }
        },
        recoveryCount: () => gpuSvc.deviceLoss?.recoveryCount() ?? 0,
        drawnFrames: () => gpuSvc.frameLoop?.drawnFrames ?? 0,
      })
    },
    teardown(ctx) {
      ctx.services.compat.detach()
    },
  }
}
