// The game's side of the Game <-> Studio app shell (#1367), and when the loading cover goes: the honest boot gate on a
// playable realm, a warmup behind the cover elsewhere.
import type { GameRuntime } from '../../../../../engine/page/app-shell-boot.ts'
import { embedded } from '../../../../../engine/page/host.ts'
import { highwayTest, OPENING_WAIT_S } from '../intro/opening.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { LOCAL, PUBLIC_RELEASE } from '../../../../../engine/page/local.ts'
import { save } from '../../../../../engine/page/save.ts'
import type { EnginePlugin } from '../../../../../engine/runtime/create-engine.ts'
import { behind } from './behind-loader.ts'
import { hasSupportedIntroScript } from './boot.ts'
import type { GameServices } from './services.ts'
import type { LoadGameplay } from './gameplay-loader.ts'

export function buildAppShellPlugin(
  loadGameplay: LoadGameplay,
  installUnifiedShell: (game: GameRuntime | null, loadGameplay: LoadGameplay) => Promise<void>,
): EnginePlugin<GameServices> {
  return {
    id: 'app-shell',
    order: 70,
    requires: ['compat-harness'],
    boot(ctx) {
      const { env, gpu: gpuSvc, camera: camSvc, worldUi } = ctx.services
      const shell = gpuSvc.shell!
      const pipelines = gpuSvc.pipelines!
      const camera = camSvc.controller!

      const runtime: GameRuntime = {
        get device() { return gpuSvc.device! },
        setRunning(running) {
          gpuSvc.shellSuspended = !running
          gpuSvc.frameLoop?.setShellSuspended(gpuSvc.shellSuspended)
          if (running && gpuSvc.sceneRenderer) {
            gpuSvc.sceneRenderer.taaNeedsReset = true
            gpuSvc.sceneRenderer.prevOverlayValid = false
            gpuSvc.sceneRenderer.giNeedsReset = true
          }
        },
        releaseWorldChunks() {
          if (gpuSvc.worldChunksReleased) return true
          gpuSvc.worldChunksReleased = true
          worldUi.streetLife?.reset()
          gpuSvc.world?.releaseForStudio()
          gpuSvc.pipelines?.farModel.releaseHeld()
          return true
        },
        releaseWorldCore() {
          if (gpuSvc.worldCoreReleased) return true
          gpuSvc.worldCoreReleased = true
          try { shell.core.world_forget() } catch { /* ignore if core lost */ }
          return true
        },
        resumeWorldChunks() {
          if (!gpuSvc.worldChunksReleased && !gpuSvc.worldCoreReleased) return
          gpuSvc.worldChunksReleased = false
          gpuSvc.worldCoreReleased = false
          gpuSvc.world?.resumeFromStudio()
          if (gpuSvc.sceneRenderer) {
            gpuSvc.sceneRenderer.taaNeedsReset = true
            gpuSvc.sceneRenderer.prevOverlayValid = false
            gpuSvc.sceneRenderer.giNeedsReset = true
            gpuSvc.sceneRenderer.giForceFullFrames = 2
          }
        },
        getMap: () => worldUi.mapSys,
        getPhone: () => worldUi.phone,
      }
      ctx.services.runtime = runtime

      // The unified Game <-> Studio App Shell (#1367, app-shell.ts).
      if (!env.fromColdStudio && !env.stageWorkbench && !embedded) {
        void installUnifiedShell(runtime, loadGameplay).catch((e) => console.warn('app shell did not start', e))
      }

      if (LOCAL) {
        const honestBoot = Boolean(!globalThis.VW_LANDING && !env.stageWorkbench && !env.podiumActive)
        if (honestBoot) {
          if (camera.introAsked && !highwayTest(env.query) && !shell.joined && hasSupportedIntroScript(ctx.place)) {
            document.documentElement.dataset.bayRun = ''
          }
          // Unlock behind-loader subsystems immediately so `BootGate` (driven from `tier2.ts`) can overlap world tiles,
          // street-life cars, HUD, audio, and shaders while keeping the loading cover opaque until all 4 pillars pass (#1611).
          pipelines.releaseBehindLoader()
          const fallback = setTimeout(() => {
            // A running gate owns its deadlines and failure screen. Dismissing here cancels in-flight shader slices.
            if (gpuSvc.bootGate && !gpuSvc.bootGate.ready) return
            gpuSvc.bootGate?.markDismissed()
            pipelines.finishLoading()
          }, env.phone ? 160_000 : 120_000)
          void pipelines.loaderDone.then(() => clearTimeout(fallback))
          void pipelines.loaderDone.then(() => new Promise((r) => setTimeout(r, 1000))).then(() => env.pwa.registerSw())
        } else {
          void pipelines.nearPicture.then(async () => {
            if (ctx.signal.aborted) return
            if (camera.introAsked && !highwayTest(env.query) && !shell.joined) {
              document.documentElement.dataset.bayRun = ''
              pipelines.releaseBehindLoader()
              void behind('hidden-warmup', pipelines.runHiddenWarmup())
              const fallback = setTimeout(pipelines.finishLoading, OPENING_WAIT_S * 1000)
              void pipelines.loaderDone.then(() => clearTimeout(fallback))
            } else if (camera.arrivalAsked) {
              loading.progress(0.86)
              pipelines.releaseBehindLoader()
              void behind('shaders', pipelines.warmActiveShadersBehindLoader({ maxMs: env.phone ? 30_000 : 20_000 }))
              void behind('hidden-warmup', pipelines.runHiddenWarmup())
            } else {
              await pipelines.warmActiveShadersBehindLoader()
              await pipelines.runHiddenWarmup()
              pipelines.finishLoading()
            }
            void pipelines.loaderDone.then(() => new Promise((r) => setTimeout(r, 1000))).then(() => env.pwa.registerSw())
          })
        }
      } else if (!env.stageWorkbench && !globalThis.VW_LANDING) {
        void pipelines.firstPicture.then(async () => {
          if (ctx.signal.aborted) return
          await pipelines.runHiddenWarmup()
          pipelines.finishLoading()
        })
      }

      if (PUBLIC_RELEASE) {
        void Promise.all([pipelines.afterLoaderGone, camera.first?.entered]).then(() => {
          if (save.state === 'this-visit' && !gpuSvc.deviceLoss?.isLost()) {
            env.over.notice('This browser is blocking saves. Your progress will last for this visit.', 8000)
          }
        })
      }
    },
  }
}
