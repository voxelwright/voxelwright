// The shader probe's GPU half (engine/page/shader-probe.ts), loaded at the first ask and dropped with its device, and
// the one ask waiting for the next frame.
import { loading } from '../../../../../engine/page/loading.ts'
import type { ShaderProbeBreakdown, ShaderProbeGpu } from '../../../../../engine/page/shader-probe.ts'
import type { PendingShaderProbe } from './frame-scene.ts'
import type { GameServices } from './services.ts'

export function createShaderProbeOwner() {
  let probeGpu: ShaderProbeGpu | null = null
  let pending: PendingShaderProbe | null = null
  let loading: Promise<ShaderProbeGpu> | null = null

  const probePixels = (gpuSvc: GameServices['gpu'], uvs: readonly (readonly [number, number])[]) =>
      new Promise<ShaderProbeBreakdown[]>((resolveProbe, rejectProbe) => {
        if (gpuSvc.deviceLoss?.isLost()) { rejectProbe(new Error('WebGPU device lost')); return }
        const gen = gpuSvc.gpuGeneration
        const curDev = gpuSvc.device!
        const enqueue = () => {
          if (gen !== gpuSvc.gpuGeneration || gpuSvc.deviceLoss?.isLost()) {
            rejectProbe(new Error('WebGPU device lost'))
            return
          }
          if (pending) pending.reject(new Error('superseded by newer shader probe'))
          pending = { uvs, resolve: resolveProbe, reject: rejectProbe }
        }
        if (probeGpu) { enqueue(); return }
        loading ??= import('../../../../../engine/page/shader-probe.ts').then(({ createShaderProbeGpu }) => {
          if (gen !== gpuSvc.gpuGeneration) throw new Error('WebGPU device lost')
          const created = createShaderProbeGpu(curDev)
          if (gen !== gpuSvc.gpuGeneration) {
            created.destroy()
            throw new Error('WebGPU device lost')
          }
          probeGpu = created
          return created
        })
        void loading.then(enqueue, rejectProbe)
      })

  return {
    probePixels,
    gpu: () => probeGpu,
    pending: () => pending,
    clearPending: () => { pending = null },
    /** The device is going: what was made on it is dropped and whoever waits is told why. */
    drop(why: string) {
      try { probeGpu?.destroy() } catch { /* device already lost */ }
      probeGpu = null
      loading = null
      if (pending) {
        pending.reject(new Error(why))
        pending = null
      }
    },
  }
}
