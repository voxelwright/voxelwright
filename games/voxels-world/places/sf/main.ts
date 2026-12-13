// Game composition root (#140, #840, #1506 Wave 3C):
// Inverts control so the game loads a validated `PlaceManifest` (`place.json`), constructs the
// place-agnostic `createEngine<GameServices>(config)` runtime, and registers typed lifecycle plugins
// (`boot`, `fixedUpdate`, `frame`, `render`, `teardown`) via `engine.use(...)`.
import type { GameRuntime } from '../../../../engine/page/app-shell-boot.ts'
import { BUDGET, DEVICE, TOUCH_ONLY } from '../../../../engine/page/bay.ts'
import { setCrashMode, setCrashTier } from '../../../../engine/page/crash-field.ts'
import type { Edit } from '../../../../engine/page/edits.ts'
import { emptyFrame, FeatureRegistry } from '../../../../engine/page/feature-registry.ts'
import { carplayFeature } from '../../../../engine/page/features/carplay.ts'
import { pacingFeature } from '../../../../engine/page/features/pacing.ts'
import { racingMixFeature } from '../../../../engine/page/features/racing-mix.ts'
import { tireRubberFeature } from '../../../../engine/page/features/tire-rubber.ts'
import { embedded, hear } from '../../../../engine/page/host.ts'
import { hud } from '../../../../engine/page/hud.ts'
import { setDefaultSpeedUnit } from '../../../../engine/page/hud-shell.ts'
import { input } from '../../../../engine/page/input.ts'
import { BAY_DAWN_HOUR, highwayTest, startOpening } from './intro/opening.ts'
import { createKeyGate } from '../../../../engine/page/key-gate.ts'
import { loading } from '../../../../engine/page/loading.ts'
import { LOCAL, PUBLIC_RELEASE, realmQuery } from '../../../../engine/page/local.ts'
import { FLAT, HEAT, MIRRORS, SHADOWS } from '../../../../engine/page/march.ts'
import { paceExtension, paceProbe, paceReset, paceStatus } from '../../../../engine/page/pace-probe.ts'
import type { Person } from '../../../../engine/page/people.ts'
import { QUALITY_SPECS } from '../../../../engine/page/perf-mode.ts'
import { getPipelineRegistrySnapshot, initPipelineRegistry, setPipelineRegistryMode } from '../../../../engine/page/pipeline-registry.ts'
import { passes as pluginPasses } from '../../../../engine/page/plugins.ts'
import type { PodiumHost } from '../../../../engine/page/podium.ts'
import { initPwa } from '../../../../engine/page/pwa.ts'
import { save } from '../../../../engine/page/save.ts'
import type { ShaderProbeBreakdown, ShaderProbeGpu } from '../../../../engine/page/shader-probe.ts'
import { STYLE_C } from '../../../../engine/page/style.ts'
import { hwGpuDecision, hwUiSwitch } from '../../../../engine/page/hw-ui/dom.ts'
import { createAppHsm, setActiveAppHsm } from '../../../../engine/runtime/app-hsm.ts'
import { type Engine, type EngineContext, type EnginePlugin } from '../../../../engine/runtime/create-engine.ts'
import { bootVoxelsWorldRuntime } from '../../src/runtime.ts'
import type { PlaceManifest } from '../../../../engine/runtime/place-manifest.ts'
import { createSimClock, setActiveSimClock } from '../../../../engine/runtime/sim-clock.ts'
import { createAtmosphere } from '../../../../engine/page/main/atmosphere.ts'
import { behind } from './main/behind-loader.ts'
import { bootEngineShell, hasSupportedIntroScript } from './main/boot.ts'
import { createCameraAndEntry } from './main/camera.ts'
import { createCompatHarness } from './main/compat-global.ts'
import { attachDeviceLoss, handleBootFailure } from './main/fail-card.ts'
import { createFrameLoop, type FrameLoopController, type SeenTimestamps } from './main/frame-loop.ts'
import { createOverlayRenderer } from './main/frame-overlays.ts'
import { createSceneRenderer, type PendingShaderProbe } from './main/frame-scene.ts'
import { createGraphicsSettings } from './main/graphics-settings.ts'
import { createLocalLights } from './main/local-lights.ts'
import { openPipelines } from './main/pipelines.ts'
import { createGameServices, type GameServices } from './main/services.ts'
import { openGpu, type Gpu } from '../../../../engine/probe/gpu.ts'
import { getTextureCompressor } from '../../../../engine/page/tex-compress.ts'
import { environment, reporter } from '../../../../engine/probe/tell.ts'

// The landing (#708, landing.ts): zahynailo.dev's front page vs realm bundle. Keep `globalThis.VW_LANDING` spelled in full.
declare global {
  var VW_LANDING: boolean | undefined
}

const query = realmQuery()
const canvas = document.querySelector('canvas')!
const laid = { w: canvas.clientWidth, h: canvas.clientHeight }
let activeServices: GameServices | null = null
let activeEngine: Engine<GameServices> | null = null

new ResizeObserver(() => {
  laid.w = canvas.clientWidth
  laid.h = canvas.clientHeight
  activeServices?.camera.onCanvasResize?.(laid.w, laid.h)
}).observe(canvas)

const phone = DEVICE === 'phone'
setCrashTier(phone)
const HERO_GLASS_MAX = Math.max(0, Number(query.get('heroGlassMax') ?? (phone ? 3 : 6)) || 0)
try { if (query.has('crashMode')) setCrashMode(query.get('crashMode') ?? 'field') } catch (error) { console.warn(String(error)) }

// Single unified App/Input/Pause HSM & monotonic SimClock (#1493), owned at runtime level before any UI or input attaches.
const appHsm = setActiveAppHsm(createAppHsm({ defaultLockTarget: canvas }))
const simClock = setActiveSimClock(createSimClock({ epochSec: Date.now() / 1000 }))
// The window's first key listener, ahead of the controls', so the app shell can keep keys from the game (#1367).
const keys = createKeyGate(window, appHsm)
const controls = input(canvas, { phone: TOUCH_ONLY, useButton: document.querySelector('#boom'), hsm: appHsm })
const over = hud(controls)
const pwa = initPwa({ notice: (text, ms) => over.notice(text, ms), deferSw: true })

const { report, post: send } = reporter('city-4')
const post: typeof send = LOCAL ? async () => false : send
if (query.get('status') === '1') document.body.classList.add('status')

const podiumHost = (globalThis as unknown as { vwPodium?: PodiumHost }).vwPodium
const stageWorkbench = !LOCAL && (query.get('stage') === 'workbench' || !!podiumHost)
const headlessSession = query.get('headless') === '1'
if (stageWorkbench) document.documentElement.classList.add('workbench')
const flying = !LOCAL && !stageWorkbench && (query.get('fly') ?? (location.pathname === '/' ? '1' : '0')) === '1'

let earlyExplored = false
if (embedded) {
  hear((m) => {
    if (m.type === 'explore') {
      if (activeServices?.camera.explores) activeServices.camera.explores()
      else earlyExplored = true
    }
  })
}

async function installUnifiedShell(game: GameRuntime | null, loadGameplay: LoadGameplay) {
  const { installGameShell } = await import('../../../../engine/page/app-shell-boot.ts')
  await installGameShell({ game, keys, query, canvas, boot: () => bootGame(true, loadGameplay) })
}

function buildCoreGpuShellPlugin(): EnginePlugin<GameServices> {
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

async function openGpuPipelinesFor(
  ctx: EngineContext<GameServices>,
  opts?: {
    skipSound?: boolean
    recover?: boolean
    upscaleMode?: NonNullable<GameServices['gpu']['shell']>['upscaleMode']
    taaEnabled?: boolean
    existingQuickTuner?: NonNullable<GameServices['gpu']['pipelines']>['quickTuner']
  },
) {
  const { env, gpu: gpuSvc, camera: camSvc, sim, worldUi } = ctx.services
  const shell = gpuSvc.shell!
  const p = await openPipelines({
    gpu: gpuSvc.gpu!,
    world: gpuSvc.world!,
    core: shell.core,
    controls: env.controls,
    over: env.over,
    query: env.query,
    canvas: env.canvas,
    pwa: env.pwa,
    phone: env.phone,
    stageWorkbench: env.stageWorkbench,
    podiumHost: env.podiumHost,
    hasCompute: gpuSvc.hasCompute,
    budgetTier: shell.budgetTier,
    renderMax: shell.renderMax,
    initMax: shell.initMax,
    halfInitMax: shell.halfInitMax,
    envProbeSize: shell.envProbeSize,
    bootSpec: shell.bootSpec,
    bootFastShade: shell.bootFastShade,
    bootAutotile: shell.bootAutotile,
    gtaoAlloc: shell.gtaoAlloc,
    giAlloc: shell.giAlloc,
    sparseVisAlloc: shell.sparseVisAlloc,
    splitReflAlloc: shell.splitReflAlloc,
    restirAlloc: shell.restirAlloc,
    taaAsked: shell.taaAsked,
    dynShadowsAsked: shell.dynShadowsAsked,
    skyLutAsked: shell.skyLutAsked,
    volCloudsAsked: shell.volCloudsAsked,
    froxelFogAsked: shell.froxelFogAsked,
    initialUpscaleMode: opts?.upscaleMode ?? shell.upscaleMode,
    initialTaaEnabled: opts?.taaEnabled ?? shell.taaEnabled,
    initialClusterLightsEnabled: shell.clusterLightsEnabled,
    initialDynShadowsEnabled: shell.dynShadowsEnabled,
    initialSkyLutEnabled: shell.skyLutEnabled,
    initialVolCloudsEnabled: shell.volCloudsEnabled,
    initialFroxelFogEnabled: shell.froxelFogEnabled,
    initialGiOverride: shell.giOverride,
    initialRestirOverride: shell.restirOverride,
    eagerAll: opts?.recover ? true : shell.eagerAll,
    eagerTaa: shell.eagerTaa,
    eagerDynShadows: shell.eagerDynShadows,
    eagerSkyLut: shell.eagerSkyLut,
    eagerVolClouds: shell.eagerVolClouds,
    eagerFroxelFog: shell.eagerFroxelFog,
    eagerGi: shell.eagerGi,
    eagerRestir: shell.eagerRestir,
    eagerCluster: shell.eagerCluster,
    eagerGtao: shell.eagerGtao,
    eagerFog: shell.eagerFog,
    eagerSpace: shell.eagerSpace,
    eagerNight: shell.eagerNight,
    giParam: shell.giParam,
    restirParam: shell.restirParam,
    farAsked: shell.farAsked,
    releasedPromise: shell.releasedPromise,
    earlyEye: shell.earlyEye,
    earlyYaw: shell.earlyYaw,
    earlyPitch: shell.earlyPitch,
    earlyFov: shell.earlyFov,
    applyOpeningFrustum: shell.applyOpeningFrustum,
    getPodiumActive: () => env.podiumActive,
    getActiveTier: () => gpuSvc.graphics?.activeTier ?? shell.bootTier,
    getActiveFeatures: () => gpuSvc.graphics?.activeFeatures ?? shell.bootFeatures,
    getScale: () => gpuSvc.graphics?.scale ?? 1,
    getLost: () => gpuSvc.deviceLoss?.isLost() ?? false,
    getHour: () => gpuSvc.atmos?.hour ?? 12,
    getFlames: () => sim.flames,
    getBodies: () => sim.bodies,
    getPlayHooks: () => sim.playHooks,
    getStreetLife: () => worldUi.streetLife,
    getPillars: () => worldUi.pillars,
    getFirst: () => camSvc.controller?.first ?? null,
    getSyncRadioTriggers: () => worldUi.syncRadioTriggers,
    setSilenceAudio: (fn) => { gpuSvc.silenceAudio = fn },
    getUpscaleMode: () => gpuSvc.graphics?.upscaleMode ?? opts?.upscaleMode ?? shell.upscaleMode,
    onUpscaleReady: (mode, enabled) => {
      const gfx = gpuSvc.graphics
      if (!gfx) return
      gfx.upscaleMode = mode
      gfx.pendingUpscaleMode = mode
      gfx.taaEnabled = enabled
    },
    onTaaFailed: () => {
      const gfx = gpuSvc.graphics
      if (!gfx) return
      gfx.upscaleMode = 'off'
      gfx.pendingUpscaleMode = 'off'
      gfx.taaEnabled = false
    },
    onResetGi: () => {
      if (gpuSvc.sceneRenderer) {
        gpuSvc.sceneRenderer.giNeedsReset = true
        gpuSvc.sceneRenderer.giForceFullFrames = 2
      }
    },
    onResetRestir: () => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.restirNeedsReset = true },
    onResetVolumetrics: () => {
      if (gpuSvc.sceneRenderer) {
        gpuSvc.sceneRenderer.volCloudsNeedsReset = true
        gpuSvc.sceneRenderer.froxelFogNeedsReset = true
      }
    },
    onResetTaa: () => {
      if (gpuSvc.sceneRenderer) {
        gpuSvc.sceneRenderer.taaNeedsReset = true
        gpuSvc.sceneRenderer.prevOverlayValid = false
      }
    },
    onFroxelFogReset: () => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.froxelFogNeedsReset = true },
    onVolCloudsReset: () => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.volCloudsNeedsReset = true },
    skipSound: opts?.skipSound,
    recover: opts?.recover,
    existingQuickTuner: opts?.existingQuickTuner,
    getLiveMarch: () => gpuSvc.pipelines!.march,
    getLiveWater: () => gpuSvc.pipelines!.water,
    sharedAudio: gpuSvc.sharedAudio,
    place: ctx.place,
  })
  gpuSvc.pipelines = p
  gpuSvc.gpu!.pipelines.onSyncCompile((offender) => {
    if (!offender.allowed) paceProbe.noteSyncCompile(offender.afterReady)
  })
  p.march.detail = Number(env.query.get('detail') ?? (shell.bootFeatures.fastShade ? QUALITY_SPECS.min.marchDetail : BUDGET.marchDetail))
  p.farModel.fineDetail = shell.bootTier === 'high' || shell.bootTier === 'ultra'
  if (!env.query.has('fardetail')) p.farModel.detail = shell.bootFeatures.fastShade ? QUALITY_SPECS.min.farDetail : shell.bootSpec.farDetail
  p.march.maps = env.podiumActive ? false : env.query.get('maps') !== '0'
  return p
}

function buildRenderPipelinesPlugin(): EnginePlugin<GameServices> {
  return {
    id: 'render-pipelines',
    order: 20,
    requires: ['core-gpu-shell'],
    async boot(ctx) {
      const { env, gpu: gpuSvc } = ctx.services
      const shell = gpuSvc.shell!
      const p = await openGpuPipelinesFor(ctx)
      const pacing = env.features.start('pacing', {
        tier: shell.budgetTier,
        scaleRange: shell.scaleRangeFor(shell.upscaleMode),
        blur: (strength, maxPx) => gpuSvc.pipelines!.march.setMotionBlur(strength, maxPx),
        reducedMotion: () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches,
      })
      env.pacing = pacing
      if (!shell.userSetMotionBlur && !shell.bootSpec.motionBlur) pacing.setMotionBlur(0, false)
      void p
    },
    teardown(ctx) {
      const { gpu: gpuSvc } = ctx.services
      try { gpuSvc.pipelines?.destroy() } catch { /* ignore */ }
      gpuSvc.pipelines = null
    },
  }
}

function buildCameraEntryPlugin(): EnginePlugin<GameServices> {
  return {
    id: 'camera-entry',
    order: 30,
    requires: ['render-pipelines'],
    async boot(ctx) {
      const { env, gpu: gpuSvc, camera: camSvc, worldUi } = ctx.services
      const shell = gpuSvc.shell!
      const pipelines = gpuSvc.pipelines!
      camSvc.explored = earlyExplored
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

function buildRenderStackPlugin(): EnginePlugin<GameServices> {
  let shaderProbeGpu: ShaderProbeGpu | null = null
  let pendingShaderProbe: PendingShaderProbe | null = null
  let shaderProbeLoading: Promise<ShaderProbeGpu> | null = null
  let recoveringGpu = false

  let hwUiMountingDev: GPUDevice | null = null
  let hwUiMediaBound = false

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
    const ready = opts?.deferUntilNear && gpuSvc.pipelines?.afterNearPaint
      ? gpuSvc.pipelines.afterNearPaint
      : Promise.resolve()
    void ready
      .then(() => {
        if (gpuSvc.device !== curDev || gpuSvc.hwUi || !wantsHwUiNow(ctx)) return null
        return Promise.all([import('../../../../engine/page/hw-ui/mount.ts'), import('../../../../engine/page/glow.ts')])
          .then(([{ mountHwUi }, { DISPLAY_TRANSFORM_WGSL }]) => {
            if (gpuSvc.device !== curDev || gpuSvc.hwUi || !wantsHwUiNow(ctx)) return null
            return mountHwUi({
              device: curDev,
              format: curFmt,
              canvas: env.canvas,
              display: DISPLAY_TRANSFORM_WGSL,
              lowGpu: () => gpuSvc.graphics!.activeTier === 'min',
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

  const buildGpuRenderStack = (ctx: EngineContext<GameServices>, opts?: { hour?: number | null }) => {
    const { env, gpu: gpuSvc, camera: camSvc, sim, worldUi } = ctx.services
    const shell = gpuSvc.shell!
    const pipelines = gpuSvc.pipelines!
    const camera = camSvc.controller!
    const march = pipelines.march
    const farModel = pipelines.farModel
    const device = gpuSvc.device!
    const gpu = gpuSvc.gpu!

    const atmos = createAtmosphere({
      march,
      core: shell.core,
      query: env.query,
      resetTaa: () => gpuSvc.pipelines!.resetTaa(),
      stageWorkbench: env.stageWorkbench,
      getSmoke: () => gpuSvc.pipelines!.smoke,
      getDebris: () => gpuSvc.pipelines!.debris,
      getWater: () => gpuSvc.pipelines!.water,
      getCarWheels: () => gpuSvc.pipelines!.carWheels,
      getGrass: () => worldUi.grass,
      getRubble: () => worldUi.rubble,
    })
    if (opts?.hour !== undefined) atmos.setHour(opts.hour)
    gpuSvc.atmos = atmos

    const localLights = createLocalLights({
      core: shell.core,
      pose: camera.pose,
      march,
      off: env.off,
      started: env.started,
      features: env.features,
      getPlayHooks: () => sim.playHooks,
      getActiveFeatures: () => gpuSvc.graphics!.activeFeatures,
      getInteriorSys: () => worldUi.interiors,
      getPodiumActive: () => env.podiumActive,
      getStreetLife: () => worldUi.streetLife,
      getFalling: () => gpuSvc.pipelines!.falling,
      getSmoke: () => gpuSvc.pipelines!.smoke,
      getCombat: () => worldUi.combat,
      getPillars: () => worldUi.pillars,
      getClusterLightsEnabled: () => gpuSvc.pipelines!.clusterLightsEnabled,
    })
    gpuSvc.localLights = localLights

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
        ensureFroxelFog: () => gpuSvc.pipelines!.ensureFroxelFog(),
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
        onTierChanged: (_tier, spec) => {
          mountHwUiIfWanted(ctx)
          if (env.query.get('surfaceMask') !== '0') gpuSvc.pipelines?.applyHeroSurfaceMask(spec.heroSurface !== 'basic')
          const hr = gpuSvc.pipelines?.heroRenderer
          if (hr?.warmMode && gpuSvc.graphics) {
            const taaOn = gpuSvc.graphics.taaEnabled || gpuSvc.graphics.upscaleMode !== 'off'
            void hr.warmMode({
              velocityMode: taaOn ? 'colourVel' : 'colour',
              aux: !gpuSvc.graphics.activeFeatures.fastShade,
              mirrored: env.podiumActive,
              detailAtlas: gpuSvc.pipelines!.heroSurfaceMaskOn && !env.phone && spec.heroSurface === 'full',
            })
          }
        },
      })
    } else {
      gpuSvc.graphics.rebindGpu({ gpu, device, march, farModel, hasCompute: gpuSvc.hasCompute })
    }
    camSvc.onCanvasResize = () => { gpuSvc.graphics?.onViewportChanged() }

    const graphics = gpuSvc.graphics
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
      nearLevels: pipelines.nearLevels,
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
      getShaderProbeGpu: () => shaderProbeGpu,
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
    gpuSvc.frameLoop = frameLoop

    gpuSvc.overlayRenderer = createOverlayRenderer({
      device,
      sceneFormat: gpu.sceneFormat,
      canvas: env.canvas,
      phone: env.phone,
      query: env.query,
      heroGlassMax: env.heroGlassMax,
      off: env.off,
      march,
      farModel,
      billowsAsked: env.query.get('billows') !== '0',
      podiumHost: !!env.podiumHost,
      pluginDraws: env.pluginDraws,
      getHeroRenderer: () => gpuSvc.pipelines!.heroRenderer,
      getHeroVehicleMod: () => gpuSvc.pipelines!.heroVehicleMod,
      getSourceDisplay: () => worldUi.sourceDisplay,
      getStreetMeshOn: () => worldUi.streetMeshOn(),
      getFalling: () => gpuSvc.pipelines!.falling,
      getCarWheels: () => gpuSvc.pipelines!.carWheels,
      getShade: () => gpuSvc.pipelines!.shade,
      getRoadTracks: () => gpuSvc.pipelines!.roadTracks,
      getFolk: () => gpuSvc.pipelines!.folk,
      getDebris: () => gpuSvc.pipelines!.debris,
      getSmoke: () => gpuSvc.pipelines!.smoke,
      getAmbientAir: () => gpuSvc.pipelines!.ambientAir,
      getDrivingVfx: () => gpuSvc.pipelines!.drivingVfx,
      ensureDrivingVfx: () => gpuSvc.pipelines!.ensureDrivingVfx(),
      getRacingRibbon: () => gpuSvc.pipelines!.racingRibbon,
      ensureRacingRibbon: () => gpuSvc.pipelines!.ensureRacingRibbon(),
      getRoosterParticles: () => gpuSvc.pipelines!.roosterParticles,
      getShallowWaterWakes: () => gpuSvc.pipelines!.shallowWaterWakes,
      ensureShallowWaterWakes: () => gpuSvc.pipelines!.ensureShallowWaterWakes(),
      getDebrisParticles: () => gpuSvc.pipelines!.debrisParticles,
      getGpuSmokeGrid: () => gpuSvc.pipelines!.gpuSmokeGrid,
      getGpuSdfSculpt: () => gpuSvc.pipelines!.gpuSdfSculpt,
      getVolClouds: () => gpuSvc.pipelines!.volClouds,
      getWorld: () => gpuSvc.world,
      groundAtM: (xM, zM) => { const g = shell.core.ground_at(Math.round(xM * 10), Math.round(zM * 10)); return g > -25 ? g / 10 : null },
      getCombat: () => worldUi.combat,
      getStaff: () => gpuSvc.pipelines!.staff,
      getPodiumRefl: () => gpuSvc.pipelines!.podiumRefl,
      getSkyLut: () => gpuSvc.pipelines!.skyLut,
      getFroxelFog: () => gpuSvc.pipelines!.froxelFog,
      getCatenaryWires: () => gpuSvc.pipelines!.catenaryWires,
      getWindField: () => gpuSvc.pipelines?.windField ?? null,
      getClothBanners: () => gpuSvc.pipelines?.clothBanners ?? null,
      getNeighborhood: () => worldUi.neighborhood,
      getWalkInSys: () => worldUi.walkIn,
      getInteriorSys: () => worldUi.interiors,
      getCarplayUnit: () => env.carplay.unit,
      getRacing: () => worldUi.racing,
      getPlayHooks: () => sim.playHooks,
      getShaderProbeGpu: () => shaderProbeGpu,
      getTaaPass: () => gpuSvc.pipelines!.taaPass,
      getClock: () => gpuSvc.frameLoop!.clock,
      getEagerAll: () => shell.eagerAll,
      getSeenFirst: () => env.seen.first,
      getFroxelFogNeedsReset: () => gpuSvc.sceneRenderer!.froxelFogNeedsReset,
      setFroxelFogNeedsReset: (v) => { gpuSvc.sceneRenderer!.froxelFogNeedsReset = v },
      shedding: graphics.shedding,
    })

    const introDawnHour = ctx.place?.intro?.startHour ?? BAY_DAWN_HOUR
    const bayDawn = camera.introAsked && !highwayTest(env.query) && !shell.joined && STYLE_C
    gpuSvc.sceneRenderer = createSceneRenderer({
      query: env.query,
      bayDawn: () => bayDawn && Math.abs((atmos.hour ?? 0) - introDawnHour) < 0.001,
      gpu,
      canvas: env.canvas,
      world: gpuSvc.world!,
      march,
      farModel,
      pose: camera.pose,
      shown: atmos.shown,
      seen: env.seen,
      off: env.off,
      started: env.started,
      phone: env.phone,
      eagerAll: shell.eagerAll,
      spaceY: 6_000,
      clock: frameLoop.clock,
      overlayPasses: gpuSvc.overlayRenderer.overlayPasses,
      folkSeen: env.folkSeen,
      carplay: env.carplay,
      shedding: graphics.shedding,
      updateLocalLights: localLights.updateLocalLights,
      ensurePlanet: pipelines.ensurePlanet,
      ensureFroxelFog: pipelines.ensureFroxelFog,
      ensureVolCloudsSize: pipelines.ensureVolCloudsSize,
      resetTaa: pipelines.resetTaa,
      getPendingShaderProbe: () => pendingShaderProbe,
      clearPendingShaderProbe: () => { pendingShaderProbe = null },
      getLost: () => gpuSvc.deviceLoss?.isLost() ?? false,
      getActiveFeatures: () => graphics.activeFeatures,
      getActiveSpec: () => graphics.activeSpec,
      getBudgetTier: () => shell.budgetTier,
      getUpscaleMode: () => graphics.upscaleMode,
      getTaaEnabled: () => graphics.taaEnabled,
      getTaaPass: () => gpuSvc.pipelines!.taaPass,
      getClusterLightsEnabled: () => gpuSvc.pipelines!.clusterLightsEnabled,
      getDynShadowsEnabled: () => gpuSvc.pipelines!.dynShadowsEnabled,
      getDynShadows: () => gpuSvc.pipelines!.dynShadows,
      getSkyLutEnabled: () => gpuSvc.pipelines!.skyLutEnabled,
      getSkyLut: () => gpuSvc.pipelines!.skyLut,
      getVolCloudsEnabled: () => gpuSvc.pipelines!.volCloudsEnabled,
      getVolClouds: () => gpuSvc.pipelines!.volClouds,
      getVolCloudsMax: () => gpuSvc.pipelines!.volCloudsMax,
      getFroxelFogEnabled: () => gpuSvc.pipelines!.froxelFogEnabled,
      getFroxelFog: () => gpuSvc.pipelines!.froxelFog,
      getGiOverride: () => gpuSvc.pipelines!.giOverride,
      getGiPass: () => gpuSvc.pipelines!.giPass,
      getRestirOverride: () => gpuSvc.pipelines!.restirOverride,
      getRestirPass: () => gpuSvc.pipelines!.restirPass,
      getCatenaryWires: () => gpuSvc.pipelines!.catenaryWires,
      getCatenaryEnabled: () => gpuSvc.pipelines!.catenaryEnabled,
      getCatenaryShadowsEnabled: () => gpuSvc.pipelines!.catenaryShadowsEnabled,
      getLampPhaseOverride: () => localLights.lampPhaseOverride,
      getFlames: () => sim.flames,
      getPlanet: () => gpuSvc.pipelines!.planet,
      getSkyEggs: () => gpuSvc.pipelines!.skyEggs,
      getMarine: () => gpuSvc.pipelines!.marine,
      getWater: () => gpuSvc.pipelines!.water,
      getRubble: () => worldUi.rubble,
      getGrass: () => worldUi.grass,
      getGroundTrails: () => gpuSvc.pipelines?.groundTrails ?? null,
      ensureGroundTrails: () => { if (gpuSvc.pipelines?.shaders.ready) void gpuSvc.pipelines.ensureGroundTrails() },
      getBrickSurface: () => gpuSvc.pipelines?.brickSurface ?? null,
      ensureBrickSurface: () => { if (gpuSvc.pipelines?.shaders.ready) void gpuSvc.pipelines.ensureBrickSurface() },
      getWindField: () => gpuSvc.pipelines?.windField ?? null,
      ensureWindField: () => { if (gpuSvc.pipelines?.shaders.ready) void gpuSvc.pipelines.ensureWindField() },
      getClothBanners: () => gpuSvc.pipelines?.clothBanners ?? null,
      ensureClothBanners: () => { if (gpuSvc.pipelines?.shaders.ready) void gpuSvc.pipelines.ensureClothBanners() },
      getShallowWaterWakes: () => gpuSvc.pipelines?.shallowWaterWakes ?? null,
      ensureShallowWaterWakes: () => (gpuSvc.pipelines?.shaders.ready ? gpuSvc.pipelines.ensureShallowWaterWakes() : undefined),
      getFolk: () => gpuSvc.pipelines!.folk,
      getFalling: () => gpuSvc.pipelines!.falling,
      getHeroRenderer: () => gpuSvc.pipelines!.heroRenderer,
      getShaderProbeGpu: () => shaderProbeGpu,
      getPortalDraw: () => worldUi.portalDraw,
      getPillars: () => worldUi.pillars,
      getPlayHooks: () => sim.playHooks,
    })
  }

  return {
    id: 'render-stack',
    order: 40,
    requires: ['camera-entry'],
    boot(ctx) {
      const { env, gpu: gpuSvc, camera: camSvc, compat } = ctx.services
      const shell = gpuSvc.shell!

      gpuSvc.probePixels = (uvs: readonly (readonly [number, number])[]) =>
        new Promise<ShaderProbeBreakdown[]>((resolveProbe, rejectProbe) => {
          if (gpuSvc.deviceLoss?.isLost()) { rejectProbe(new Error('WebGPU device lost')); return }
          const gen = gpuSvc.gpuGeneration
          const curDev = gpuSvc.device!
          const enqueue = () => {
            if (gen !== gpuSvc.gpuGeneration || gpuSvc.deviceLoss?.isLost()) {
              rejectProbe(new Error('WebGPU device lost'))
              return
            }
            if (pendingShaderProbe) pendingShaderProbe.reject(new Error('superseded by newer shader probe'))
            pendingShaderProbe = { uvs, resolve: resolveProbe, reject: rejectProbe }
          }
          if (shaderProbeGpu) { enqueue(); return }
          shaderProbeLoading ??= import('../../../../engine/page/shader-probe.ts').then(({ createShaderProbeGpu }) => {
            if (gen !== gpuSvc.gpuGeneration) throw new Error('WebGPU device lost')
            const created = createShaderProbeGpu(curDev)
            if (gen !== gpuSvc.gpuGeneration) {
              created.destroy()
              throw new Error('WebGPU device lost')
            }
            shaderProbeGpu = created
            return created
          })
          void shaderProbeLoading.then(enqueue, rejectProbe)
        })

      buildGpuRenderStack(ctx)
      mountHwUiIfWanted(ctx, { deferUntilNear: !env.stageWorkbench })
      gpuSvc.frameLoop!.start()

      // Unified GPU teardown + in-place `device.lost` recovery without page reload (#1495).
      gpuSvc.recoverGpu = async (_info, signal): Promise<boolean> => {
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

          // 1. Unified destroy() across every active GPU render pass, RenderGraph, target, and World.
          gpuSvc.gpuGeneration++
          const safe = (fn?: () => void) => { try { fn?.() } catch { /* old device already lost */ } }
          safe(() => gpuSvc.frameLoop?.destroy())
          safe(() => gpuSvc.overlayRenderer?.destroy?.())
          for (const hook of gpuSvc.lifecycleHooks) safe(() => hook.destroy?.())
          const savedEdits = gpuSvc.world!.activeEdits()
          safe(() => shaderProbeGpu?.destroy())
          shaderProbeGpu = null
          shaderProbeLoading = null
          if (pendingShaderProbe) {
            pendingShaderProbe.reject(new Error('WebGPU device lost'))
            pendingShaderProbe = null
          }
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
          nextWorld.restsWhenWhole = !!globalThis.VW_LANDING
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
          if (env.stageWorkbench || globalThis.VW_LANDING || env.query.get('shader_warm') === '0') {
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
    },
    fixedUpdate(ctx, step) {
      for (const fn of ctx.services.gpu.fixedStepHooks) fn(step)
    },
    frame(ctx, info) {
      ctx.services.gpu.frameLoop?.prepareFrame(info.wallNowMs)
    },
    render(ctx) {
      ctx.services.gpu.frameLoop?.renderPrepared()
    },
    teardown(ctx) {
      const { gpu: gpuSvc } = ctx.services
      try { gpuSvc.frameLoop?.destroy() } catch { /* ignore */ }
      try { gpuSvc.overlayRenderer?.destroy?.() } catch { /* ignore */ }
      try { gpuSvc.graphics?.destroy() } catch { /* ignore */ }
      try { shaderProbeGpu?.destroy() } catch { /* ignore */ }
      shaderProbeGpu = null
      shaderProbeLoading = null
      if (pendingShaderProbe) {
        pendingShaderProbe.reject(new Error('Engine torn down'))
        pendingShaderProbe = null
      }
      gpuSvc.frameLoop = null
      gpuSvc.overlayRenderer = null
      gpuSvc.sceneRenderer = null
    },
  }
}

function buildPlaceRuntimePlugin(): EnginePlugin<GameServices> {
  return {
    id: 'place-runtime',
    order: 50,
    requires: ['render-stack'],
    boot(ctx) {
      if (ctx.place) {
        setDefaultSpeedUnit(ctx.place.speedUnit)
      }
    },
  }
}

function buildCompatHarnessPlugin(): EnginePlugin<GameServices> {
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
        recoveryCount: () => gpuSvc.deviceLoss?.recoveryCount() ?? 0,
        drawnFrames: () => gpuSvc.frameLoop?.drawnFrames ?? 0,
      })
    },
    teardown(ctx) {
      ctx.services.compat.detach()
    },
  }
}

function buildAppShellPlugin(loadGameplay: LoadGameplay): EnginePlugin<GameServices> {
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
              const fallback = setTimeout(pipelines.finishLoading, 30_000)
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

function buildTier2WorldPlugin(loadGameplay: LoadGameplay): EnginePlugin<GameServices> {
  return {
    id: 'tier2-world',
    order: 80,
    requires: ['app-shell'],
    boot(ctx) {
      const { env, gpu: gpuSvc, camera: camSvc } = ctx.services
      const shell = gpuSvc.shell!
      const pipelines = gpuSvc.pipelines!
      const camera = camSvc.controller!

      // Tier 2 post-picture split (#840): keep landing/workbench deferred past `nearPicture`, but launch Tier 2
      // immediately for playable SF so the Boot P0 gate (#1611) overlaps fleet/UI/collision/shader readiness behind the cover.
      const honestBoot = Boolean(LOCAL && !globalThis.VW_LANDING && !env.stageWorkbench && !env.podiumActive)
      const deferTier2 = !honestBoot && Boolean(
        LOCAL && !shell.eagerAll && !camera.deliveryAsked && !camera.introAsked && !camera.scenarioAsked
        && env.query.get('boards') !== 'edit' && !shell.joined && !env.query.has('realm') && !env.query.has('shared'),
      )
      if (!deferTier2 && !env.stageWorkbench && !globalThis.VW_LANDING) {
        pipelines.markTier2OverlaysExpected()
      }
      void (async () => {
        if (deferTier2) await (camera.arrivalAsked ? pipelines.nearPicture : pipelines.afterNearPaint)
        if (ctx.signal.aborted) { pipelines.setTier2OverlaysWarm(Promise.resolve()); return }
        const [{ bootTier2 }, gameplay] = await Promise.all([import('./main/tier2.ts'), loadGameplay()])
        if (ctx.signal.aborted) { pipelines.setTier2OverlaysWarm(Promise.resolve()); return }
        await bootTier2(ctx, gameplay)
      })().catch((e: unknown) => {
        pipelines.setTier2OverlaysWarm(Promise.resolve())
        if (!gpuSvc.deviceLoss?.isLost() && !ctx.signal.aborted) {
          return handleBootFailure(e, { over: env.over, report: env.report, post: env.post, podiumHost: env.podiumHost })
        }
      })
    },
    teardown(ctx) {
      for (const hook of ctx.services.gpu.lifecycleHooks) {
        try { hook.destroy?.() } catch { /* ignore */ }
      }
      ctx.services.gpu.lifecycleHooks.clear()
    },
  }
}

function pageServices(place: PlaceManifest | null, fromColdStudio: boolean) {
  if (
    LOCAL &&
    !globalThis.VW_LANDING &&
    !fromColdStudio &&
    !embedded &&
    hasSupportedIntroScript(place) &&
    startOpening(query, save.get('intro'), !!save.get('visit'), PUBLIC_RELEASE)
  ) {
    query.set('intro', '1')
  }

  const FEATURE_ORDER = ['pacing', 'delivery', 'intro', 'garages', 'autoStores', 'police', 'carplay', 'tireRubber', 'racing', 'racingMix', 'raceTuner'] as const
  const BOOT_FEATURES = [pacingFeature, carplayFeature, tireRubberFeature, racingMixFeature] as const
  const engineFrame = emptyFrame()
  const features: FeatureRegistry<typeof BOOT_FEATURES> = new FeatureRegistry(
    BOOT_FEATURES,
    { frame: engineFrame, get perf() { return features.get('pacing') } },
    FEATURE_ORDER,
  )
  const tempo = {
    get rate() { return simClock.getRate('tempo') },
    set rate(v: number) { simClock.setRate('tempo', v) },
  }
  const seen: SeenTimestamps = { first: 0, near: 0, whole: 0 }
  const compat = createCompatHarness()
  const services = createGameServices({
    env: {
      query,
      canvas,
      laid,
      phone,
      heroGlassMax: HERO_GLASS_MAX,
      keys,
      controls,
      over,
      pwa,
      report,
      post,
      stageWorkbench,
      headlessSession,
      flying,
      podiumHost,
      podiumActive: stageWorkbench && query.get('env') !== 'city',
      fromColdStudio,
      started: performance.now(),
      off: new Set<string>(),
      spoiled: [] as Pick<Edit, 'box'>[],
      folkSeen: new Map<number, Person>(),
      seen,
      pluginDraws: pluginPasses(),
      engineFrame,
      features,
      pacing: null,
      carplay: features.get('carplay'),
      tireRubber: features.get('tireRubber'),
      racingMix: features.get('racingMix'),
      tempo,
      flags: 0,
    },
    compat,
    initialStreetMeshOn: query.get('streetMesh') !== '0',
  })
  activeServices = services

  return services
}

async function bootGame(fromColdStudio: boolean, loadGameplay: LoadGameplay): Promise<GameRuntime> {
  report.env = environment()
  const engine = await bootVoxelsWorldRuntime<GameServices>(
    { query, document, localRealmId: LOCAL?.id ?? null, baseUrl: location.href },
    (place) => {
      const services = pageServices(place, fromColdStudio)
      return {
        hsm: appHsm,
        clock: simClock,
        services,
        registerActiveGlobals: true,
        onError: (err) => {
          if (!services.gpu.deviceLoss?.isLost()) {
            void handleBootFailure(err, { over, report, post, podiumHost })
          }
        },
      }
    },
    (engine) => {
      activeEngine = engine

      engine
        .use(buildCoreGpuShellPlugin())
        .use(buildRenderPipelinesPlugin())
        .use(buildCameraEntryPlugin())
        .use(buildRenderStackPlugin())
        .use(buildPlaceRuntimePlugin())
        .use(buildCompatHarnessPlugin())
        .use(buildAppShellPlugin(loadGameplay))
        .use(buildTier2WorldPlugin(loadGameplay))
    },
  )
  engine.start()
  return engine.services.runtime!
}

const COLD_STUDIO_PATH = /^\/studio(?:\/(?:podium|audio|finish|ui-kit))?\/?$/

async function main(loadGameplay: LoadGameplay) {
  if (!PUBLIC_RELEASE && query.get('brickmap') === '1') {
    const { runBrickmapSpike } = await import('../../../../engine/page/brickmap-spike.ts')
    await runBrickmapSpike({ canvas, query })
    return
  }
  let store: Storage | null = null
  try { store = localStorage } catch { store = null }
  const shellOff = new URLSearchParams(location.search).get('appshell') === '0' || store?.getItem('vw.appShell') === '0'
  // Cold Studio boot (#1367): skip booting the Place world completely until the player starts the game.
  if (!stageWorkbench && !embedded && !shellOff && COLD_STUDIO_PATH.test(location.pathname)) {
    document.documentElement.setAttribute('data-vx-studio-active', '1')
    canvas.style.visibility = 'hidden'
    await installUnifiedShell(null, loadGameplay)
    return
  }
  await bootGame(false, loadGameplay)
}

type LoadGameplay = () => Promise<import('./main/tier2.ts').Gameplay>

/** The host supplies its gameplay modules. Keep them off the first-frame path, including on cold Studio boot. */
export function startGame(load: LoadGameplay) {
  main(load).catch((e: unknown) => {
    if (!activeServices?.gpu.deviceLoss?.isLost()) return handleBootFailure(e, { over, report, post, podiumHost })
  })
}

export { activeEngine }
