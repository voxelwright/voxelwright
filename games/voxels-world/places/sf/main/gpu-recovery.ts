// In-place `device.lost` recovery without a page reload (#1495): every GPU owner is torn down, a new device is asked for,
// and the world, pipelines and renderers are built again on it, keeping the edits, the hour and the settings.
import { initPipelineRegistry, setPipelineRegistryMode } from '../../../../../engine/page/pipeline-registry.ts'
import type { EngineContext } from '../../../../../engine/runtime/create-engine.ts'
import type { FrameLoopController } from './frame-loop.ts'
import type { GameServices } from './services.ts'
import { openGpu, type Gpu } from '../../../../../engine/probe/gpu.ts'
import { getTextureCompressor } from '../../../../../engine/page/tex-compress.ts'
import { moveWorldMarks } from '../../../../../engine/page/world-marks.ts'
import type { createShaderProbeOwner } from './shader-probe-owner.ts'
import { openGpuPipelinesFor } from './pipelines-plugin.ts'

export interface GpuRecoveryContext {
  readonly ctx: EngineContext<GameServices>
  readonly probe: ReturnType<typeof createShaderProbeOwner>
  readonly buildGpuRenderStack: (ctx: EngineContext<GameServices>, opts?: { hour?: number | null }) => void
  readonly mountHwUiIfWanted: (ctx: EngineContext<GameServices>) => void
}

export function createGpuRecovery({ ctx, probe, buildGpuRenderStack, mountHwUiIfWanted }: GpuRecoveryContext) {
  const { env, gpu: gpuSvc, camera: camSvc } = ctx.services
  const shell = gpuSvc.shell!
  let recoveringGpu = false
  // Unified GPU teardown + in-place `device.lost` recovery without page reload (#1495).
  return async (_info: unknown, signal?: AbortSignal): Promise<boolean> => {
    if (recoveringGpu) return false
    recoveringGpu = true
    let resolveReady!: () => void
    gpuSvc.recoverReadyPromise = new Promise<void>((r) => { resolveReady = r })
    let stagedGpu: Gpu | null = null
    let stagedWorld: GameServices['gpu']['world'] = null
    let stagedPipelines: GameServices['gpu']['pipelines'] = null
    let stagedFrameLoop: FrameLoopController | null = null
    let stagedOverlay: GameServices['gpu']['overlayRenderer'] = null
    const cleanupStaged = () => {
      const safe = (fn?: () => void) => { try { fn?.() } catch { /* ignore */ } }
      safe(() => stagedFrameLoop?.destroy())
      safe(() => stagedOverlay?.destroy?.())
      safe(() => stagedPipelines?.destroy())
      safe(() => stagedWorld?.destroy())
      safe(() => stagedGpu?.device.destroy())
      stagedFrameLoop = null
      stagedOverlay = null
      stagedPipelines = null
      stagedWorld = null
      stagedGpu = null
    }
    try {
      const prevHour = gpuSvc.atmos!.hour
      const prevUpscaleMode = gpuSvc.graphics!.upscaleMode
      const prevTaaEnabled = gpuSvc.graphics!.taaEnabled
      const savedWatchers = [...gpuSvc.frameLoop!.watchers]
      const savedFarExcl = gpuSvc.pipelines!.farModel.snapshotExclusions?.() ?? null
      const keptQuickTuner = gpuSvc.pipelines!.quickTuner
      const camera = camSvc.controller!
      const lostMarch = gpuSvc.pipelines!.march

      // 1. Unified destroy() across every active GPU render pass, RenderGraph, target, and World.
      gpuSvc.gpuGeneration++
      const safe = (fn?: () => void) => { try { fn?.() } catch { /* old device already lost */ } }
      safe(() => gpuSvc.frameLoop?.destroy())
      safe(() => gpuSvc.overlayRenderer?.destroy?.())
      for (const hook of gpuSvc.lifecycleHooks) safe(() => hook.destroy?.())
      const savedEdits = gpuSvc.world!.activeEdits()
      probe.drop('WebGPU device lost')
      safe(() => gpuSvc.hwUi?.destroy())
      gpuSvc.hwUi = null
      safe(() => gpuSvc.pipelines?.destroy())
      safe(() => gpuSvc.graphics?.destroy())
      safe(() => gpuSvc.world?.destroy())
      if (gpuSvc.device) safe(() => getTextureCompressor(gpuSvc.device!).destroy())

      // 2. Request a fresh WebGPU adapter/device.
      let nextGpu: Gpu | null = null
      const delays = [0, 150, 400, 800]
      for (let attempt = 0; attempt < delays.length; attempt++) {
        if (delays[attempt] > 0) await new Promise<void>((r) => setTimeout(r, delays[attempt]))
        if (gpuSvc.deviceLoss?.isUnloading()) return false
        try {
          nextGpu = await openGpu()
          break
        } catch {
          nextGpu = null
        }
      }
      if (!nextGpu) return false
      stagedGpu = nextGpu
      const nextCtx = env.canvas.getContext('webgpu')
      if (!nextCtx) { cleanupStaged(); return false }
      nextCtx.configure({
        device: nextGpu.device,
        format: nextGpu.format,
        alphaMode: shell.getPortalAlpha() ? 'premultiplied' : 'opaque',
      })

      // 3. Swap active GPU handles and rebuild World + Pipelines + Renderers in-place.
      initPipelineRegistry(nextGpu.device, {
        activeTier: gpuSvc.graphics?.activeTier ?? shell.bootTier,
        mode: 'recovery',
      })
      gpuSvc.gpu = nextGpu
      gpuSvc.device = nextGpu.device
      gpuSvc.context = nextCtx
      shell.setGpu(nextGpu)
      gpuSvc.hasCompute = typeof nextGpu.device.createComputePipelineAsync === 'function'
      const nextWorld = shell.createWorld(nextGpu.device, env.podiumActive)
      gpuSvc.world = nextWorld
      stagedWorld = nextWorld
      nextWorld.onPoolBuffer = () => gpuSvc.pipelines!.march.rebind()
      if (savedEdits.length > 0) nextWorld.swap(savedEdits)

      stagedPipelines = await openGpuPipelinesFor(ctx, {
        skipSound: true,
        recover: true,
        upscaleMode: prevUpscaleMode,
        taaEnabled: prevTaaEnabled,
        existingQuickTuner: keptQuickTuner,
      })
      if (savedFarExcl) stagedPipelines.farModel.restoreExclusions?.(savedFarExcl)
      stagedPipelines.firstPictured()
      stagedPipelines.nearPictured()
      gpuSvc.bootGate?.markDismissed()
      stagedPipelines.finishLoading()
      if (env.stageWorkbench || env.query.get('shader_warm') === '0') {
        setPipelineRegistryMode(nextGpu.device, 'play')
      }
      if (!camera.landing) stagedPipelines.farModel.left()

      if (gpuSvc.worldChunksReleased) {
        nextWorld.releaseForStudio()
        stagedPipelines.farModel.releaseHeld()
      } else {
        const v = camera.view()
        nextWorld.update(v.eyeFine ?? v.eye)
      }
      buildGpuRenderStack(ctx, { hour: prevHour })
      stagedFrameLoop = gpuSvc.frameLoop
      stagedOverlay = gpuSvc.overlayRenderer
      for (const fn of savedWatchers) gpuSvc.frameLoop!.watchers.add(fn)
      if (gpuSvc.shellSuspended) gpuSvc.frameLoop!.setShellSuspended(true)

      const rebindPayload = {
        gpu: nextGpu,
        device: nextGpu.device,
        world: nextWorld,
        march: stagedPipelines.march,
        farModel: stagedPipelines.farModel,
        pipelines: stagedPipelines,
      }
      // (The tyres, the mover and the world's reset hold the marcher they booted with.)
      moveWorldMarks(lostMarch, stagedPipelines.march)
      for (const hook of gpuSvc.lifecycleHooks) {
        await hook.rebind?.(rebindPayload)
      }
      if (signal?.aborted) {
        cleanupStaged()
        return false
      }
      gpuSvc.deviceLoss?.rebind(nextGpu)
      if (signal?.aborted || gpuSvc.deviceLoss?.hasNestedLoss() || gpuSvc.deviceLoss?.isUnloading()) {
        cleanupStaged()
        return false
      }
      // Accepted: replacement GPU stack is live (`compat-harness` live getters read `gpuSvc` directly).
      stagedGpu = null; stagedWorld = null; stagedPipelines = null; stagedFrameLoop = null; stagedOverlay = null
      mountHwUiIfWanted(ctx)
      ctx.hsm.setPauseReason('lost', false)
      ctx.clock.setPaused(ctx.hsm.simPaused)
      gpuSvc.pipelines!.startSecondaryWarmup()
      gpuSvc.frameLoop!.start()
      return true
    } catch (err) {
      cleanupStaged()
      console.warn('GPU device recovery failed:', err)
      return false
    } finally {
      recoveringGpu = false
      resolveReady()
    }
  }
}
