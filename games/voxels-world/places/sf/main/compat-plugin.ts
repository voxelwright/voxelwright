// The page's harness global: what checks and scripts read of the running engine (compat-global.ts).
import { FITTINGS_ON, TREE_MESH_ON } from '../../../../../engine/page/bay.ts'
import { hud } from '../../../../../engine/page/hud.ts'
import { input } from '../../../../../engine/page/input.ts'
import { paceExtension, paceProbe, paceReset, paceStatus } from '../../../../../engine/page/pace-probe.ts'
import { getPipelineRegistrySnapshot } from '../../../../../engine/page/pipeline-registry.ts'
import type { EnginePlugin } from '../../../../../engine/runtime/create-engine.ts'
import type { GameServices } from './services.ts'

type Pipelines = NonNullable<GameServices['gpu']['pipelines']>
type StreetTrees = NonNullable<Pipelines['streetTrees']>
type Fittings = NonNullable<Pipelines['fittings']>
type GraphStats = ReturnType<NonNullable<Pipelines['march']['renderGraphStats']>> | null

/** The plugin's reports on the page's `engine`: `satisfies` below holds the values to it, and
 *  scripts/typescript/page-globals.ts gives it to the scripts that run in the page. */
export interface PluginSurface {
  readonly renderGraphStats: () => { march: GraphStats; overlay: GraphStats }
  readonly streetTrees: () => {
    enabled: boolean
    store: ReturnType<StreetTrees['stats']> | null
    view: (NonNullable<Pipelines['streetTreeView']>['stats'] & { triangles: number; inViewTriangles: number }) | null
    nearCrowns: (maxDistM?: number) => ReturnType<StreetTrees['nearCrowns']>
  }
  readonly fittings: () => {
    enabled: boolean
    store: ReturnType<Fittings['stats']> | null
    view: NonNullable<Pipelines['fittingsView']>['stats'] | null
    nearFittings: (maxDistM?: number) => ReturnType<Fittings['nearFittings']>
  }
}

export function buildCompatHarnessPlugin(): EnginePlugin<GameServices> {
  return {
    id: 'compat-harness',
    order: 60,
    requires: ['place-runtime'],
    boot(ctx) {
      const { env, gpu: gpuSvc, camera: camSvc, compat } = ctx.services
      const camera = camSvc.controller
      if (!camera) throw new Error('compat-harness needs the camera, which boots before it')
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
        pose: camera.pose,
        input: env.controls,
        hud: env.over,
        view: camera.view,
        seen: env.seen,
        off: env.off,
        first: camera.first,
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
        // Tier 2 defines these again over the same services (local-ui.ts, tools-api.ts). Until then a write must reach them too:
        // on a facade with no setter it made a property that Tier 2 threw away (#3024).
        get fov() { return camera.fov },
        set fov(v: number) { camera.fov = v },
        get rests() { return camera.rests },
        set rests(on: boolean) { camera.rests = on },
        get flags() { return env.flags },
        set flags(v: number) { env.flags = v },
        get hour() { return gpuSvc.atmos?.hour ?? null },
        set hour(h: number | null) { gpuSvc.atmos?.setHour(h) },
        get rain() { return gpuSvc.pipelines?.march.rain ?? 0 },
        set rain(v: number) { if (gpuSvc.pipelines) gpuSvc.pipelines.march.rain = v },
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
      } satisfies Partial<PluginSurface> & Record<string, unknown>)
    },
    teardown(ctx) {
      ctx.services.compat.detach()
    },
  }
}
