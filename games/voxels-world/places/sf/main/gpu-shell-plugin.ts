// The first plugin (#1506): the GPU, the world and what the boot features ask to be drawn, with device-loss wiring.
import { LOCAL } from '../../../../../engine/page/local.ts'
import { FLAT, HEAT, MIRRORS, SHADOWS } from '../../../../../engine/page/march.ts'
import type { EnginePlugin } from '../../../../../engine/runtime/create-engine.ts'
import { highwayTest } from '../intro/opening.ts'
import { bootEngineShell } from './boot.ts'
import { attachDeviceLoss } from './fail-card.ts'
import type { GameServices } from './services.ts'

export function buildCoreGpuShellPlugin(): EnginePlugin<GameServices> {
  return {
    id: 'core-gpu-shell',
    order: 10,
    async boot(ctx) {
      const { env, gpu: gpuSvc, worldUi } = ctx.services
      const gpuRecoverEnabled = env.query.get('gpuRecover') !== '0'
      const shell = await bootEngineShell({
        query: env.query,
        canvas: env.canvas,
        laid: env.laid,
        phone: env.phone,
        stageWorkbench: env.stageWorkbench,
        podiumActive: env.podiumActive,
        podiumHost: env.podiumHost,
        controls: env.controls,
        over: env.over,
        report: env.report,
        place: ctx.place,
        isLost: () => gpuSvc.deviceLoss?.isLost() ?? false,
        // The earliest the page knows which of a car's files this machine draws.
        onBudgetTier: (budgetTier) => {
          if (!LOCAL || env.query.get('intro') !== '1' || highwayTest(env.query) || env.stageWorkbench || env.podiumActive) return
          void import('./opening-cars.ts').then(({ fetchOpeningCars }) => fetchOpeningCars(
            { query: env.query, phone: env.phone, budgetTier, shipped: LOCAL?.sculpted }, ctx.signal,
          )).catch(() => { /* the street asks for them itself */ })
        },
        onGpuReady: (g) => {
          gpuSvc.deviceLoss = attachDeviceLoss({
            gpu: g,
            report: env.report,
            controls: env.controls,
            over: env.over,
            podiumHost: env.podiumHost,
            getTelemetry: () => worldUi.telemetry,
            dismissArrivalCover: () => ctx.services.camera.dismissArrivalCover?.(),
            silenceAudio: () => gpuSvc.silenceAudio?.(),
            onRecover: gpuRecoverEnabled
              ? (info, signal) => (gpuSvc.recoverGpu ? gpuSvc.recoverGpu(info, signal) : Promise.resolve(false))
              : undefined,
            onRecovered: () => { env.over.notice('Graphics recovered.', 2500) },
          })
        },
      })
      gpuSvc.shell = shell
      gpuSvc.gpu = shell.gpu
      gpuSvc.device = shell.device
      gpuSvc.context = shell.context
      gpuSvc.world = shell.world
      gpuSvc.hasCompute = shell.hasCompute
      gpuSvc.gpuGeneration = 0
      if (gpuSvc.deviceLoss?.isLost()) throw new Error('WebGPU device lost during boot')

      env.flags =
        ((shell.bootFeatures.shadows && env.query.get('shadows') !== '0') ? SHADOWS : 0)
        | ((env.query.has('mirrors') ? env.query.get('mirrors') !== '0' : shell.bootFeatures.mirrors) ? MIRRORS : 0)
        | (env.query.get('heat') === '1' ? HEAT : 0)
        | (env.query.get('flat') === '1' ? FLAT : 0)
    },
    teardown(ctx) {
      const { gpu: gpuSvc } = ctx.services
      try { gpuSvc.hwUi?.destroy() } catch { /* ignore */ }
      gpuSvc.hwUi = null
      try { gpuSvc.world?.destroy() } catch { /* ignore */ }
      gpuSvc.world = null
    },
  }
}
