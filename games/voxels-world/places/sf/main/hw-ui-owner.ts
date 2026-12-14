// The hardware-drawn UI pass (hw-ui/): whether this device and these preferences want it, and its mounting on the
// device there is. A tier that does not want it compiles none of its pipelines. One that does compiles all of them
// behind the loader, as a warm-up provider (#1736): compiled lazily in play they stalled an iPhone's frames.
import { hwGpuDecision, hwUiSwitch } from '../../../../../engine/page/hw-ui/dom.ts'
import { isLoaderDismissed } from '../../../../../engine/page/pipeline-registry.ts'
import type { EngineContext } from '../../../../../engine/runtime/create-engine.ts'
import type { GameServices } from './services.ts'

export function createHwUiOwner() {
  let hwUiMountingDev: GPUDevice | null = null
  let hwUiMediaBound = false
  /** The mount in flight (resolves when it is mounted, or not), for the loader's warm-up to wait on. */
  let mounting: Promise<void> = Promise.resolve()
  let warmProviderBound = false
  let warmAsked!: () => void
  const warmAskedP = new Promise<void>((r) => { warmAsked = r })

  const wantsHwUiNow = (ctx: EngineContext<GameServices>): boolean => {
    const { gpu: gpuSvc } = ctx.services
    let hwUiStore: Storage | null = null
    try { hwUiStore = localStorage } catch { hwUiStore = null }
    if (!hwUiSwitch(location.search, hwUiStore)) return false
    const page = document.documentElement
    const reduced = (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-transparency: reduce)').matches)
      || page?.getAttribute?.('data-vx-solid') === '1'
    const forced = typeof matchMedia === 'function' && matchMedia('(forced-colors: active)').matches
    return hwGpuDecision({
      switchedOn: true,
      webgpu: Boolean(gpuSvc.device && !gpuSvc.deviceLoss?.isLost()),
      reducedTransparency: reduced,
      forcedColors: forced,
      lowGpu: gpuSvc.graphics?.activeTier === 'min',
    }).gpu
  }

  const mountHwUiIfWanted = (ctx: EngineContext<GameServices>, opts?: { deferUntilNear?: boolean }) => {
    const { env, gpu: gpuSvc } = ctx.services
    if (!hwUiMediaBound && typeof matchMedia === 'function') {
      hwUiMediaBound = true
      const retry = () => mountHwUiIfWanted(ctx)
      matchMedia('(prefers-reduced-transparency: reduce)').addEventListener('change', retry)
      matchMedia('(forced-colors: active)').addEventListener('change', retry)
    }
    if (gpuSvc.hwUi || !wantsHwUiNow(ctx)) return
    const curDev = gpuSvc.device!
    if (hwUiMountingDev === curDev) return
    hwUiMountingDev = curDev
    const curFmt = gpuSvc.gpu!.format
    // Behind the loader the warm-up asks for it at once; otherwise it waits for the near picture.
    if (!warmProviderBound && gpuSvc.pipelines?.registerWarmupProvider) {
      warmProviderBound = true
      gpuSvc.pipelines.registerWarmupProvider({
        id: 'hw-ui',
        phases: ['boot'],
        warm: () => { warmAsked(); return mounting },
      })
    }
    const ready = opts?.deferUntilNear && gpuSvc.pipelines?.afterNearPaint
      ? Promise.race([gpuSvc.pipelines.afterNearPaint, warmAskedP])
      : Promise.resolve()
    mounting = ready
      .then(() => {
        if (gpuSvc.device !== curDev || gpuSvc.hwUi || !wantsHwUiNow(ctx)) return null
        return Promise.all([import('../../../../../engine/page/hw-ui/mount.ts'), import('../../../../../engine/page/glow.ts')])
          .then(([{ mountHwUi }, { DISPLAY_TRANSFORM_WGSL }]) => {
            if (gpuSvc.device !== curDev || gpuSvc.hwUi || !wantsHwUiNow(ctx)) return null
            return mountHwUi({
              device: curDev,
              format: curFmt,
              canvas: env.canvas,
              display: DISPLAY_TRANSFORM_WGSL,
              lowGpu: () => gpuSvc.graphics!.activeTier === 'min',
              // All variants behind the loader; in play (a tier raised to med) only those asked for, one at a time.
              prewarm: !isLoaderDismissed(curDev),
            })
          })
      })
      .then(
        (mounted) => {
          if (hwUiMountingDev === curDev) hwUiMountingDev = null
          if (!mounted) return
          if (gpuSvc.device === curDev && !gpuSvc.hwUi) gpuSvc.hwUi = mounted
          else mounted.destroy()
        },
        (e) => {
          if (hwUiMountingDev === curDev) hwUiMountingDev = null
          console.warn('hardware UI pass did not start', e)
        },
      )
  }

  return { mountHwUiIfWanted }
}
