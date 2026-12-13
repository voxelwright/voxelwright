// The engine's Tier 1 entry & composition root (#140, #840): opens WebGPU + Core Wasm,
// boots the opening world pipelines, camera, atmosphere, graphics settings, and render loop so
// Frame 1 paints before dynamically loading Tier 2 (`./main/tier2.ts`) past `nearPicture` / `afterNearPaint`.
import type { AvbdRubble } from './avbd-rubble.ts'
import { BUDGET, DEVICE, TOUCH_ONLY } from './bay.ts'
import type { Cleave } from './cleave.ts'
import type { CombatTools } from './combat-tools.ts'
import { setCrashMode, setCrashTier } from './crash-field.ts'
import type { Edit } from './edits.ts'
import { emptyFrame, FeatureRegistry } from './feature-registry.ts'
import { carplayFeature } from './features/carplay.ts'
import { pacingFeature } from './features/pacing.ts'
import { racingMixFeature } from './features/racing-mix.ts'
import type { RacingFeature } from './features/racing.ts'
import { tireRubberFeature } from './features/tire-rubber.ts'
import type { FeedbackUi } from './feedback.ts'
import type { Grass } from './grass.ts'
import { embedded, hear } from './host.ts'
import { hud } from './hud.ts'
import { input } from './input.ts'
import type { GameRuntime } from './app-shell-boot.ts'
import { createKeyGate } from './key-gate.ts'
import { createAppHsm, setActiveAppHsm } from './runtime/app-hsm.ts'
import { createSimClock, setActiveSimClock } from './runtime/sim-clock.ts'
import type { InteriorSystem } from './interiors.ts'
import { loading } from './loading.ts'
import { behind } from './main/behind-loader.ts'
import { LOCAL, PUBLIC_RELEASE, realmQuery } from './local.ts'
import { createAtmosphere } from './main/atmosphere.ts'
import { bootEngineShell } from './main/boot.ts'
import { createCameraAndEntry } from './main/camera.ts'
import { attachDeviceLoss, handleBootFailure, type DeviceLossState } from './main/fail-card.ts'
import { createFrameLoop, type FrameLoopController, type SeenTimestamps } from './main/frame-loop.ts'
import { hwUiSwitch } from './hw-ui/dom.ts'
import type { HwUiMount } from './hw-ui/mount.ts'
import { createOverlayRenderer } from './main/frame-overlays.ts'
import { createSceneRenderer, type PendingShaderProbe, type SceneRenderer } from './main/frame-scene.ts'
import { createGraphicsSettings } from './main/graphics-settings.ts'
import { createLocalLights } from './main/local-lights.ts'
import { openPipelines, type SharedAudioOwner } from './main/pipelines.ts'
import type { PlayHooks } from './main/types.ts'
import { FLAT, HEAT, MIRRORS, SHADOWS } from './march.ts'
import type { MapSystem } from './minimap.ts'
import type { Neighborhood } from './neighborhood.ts'
import type { SourceDisplayPass } from './oracle-glb.ts'
import { paceExtension, paceProbe, paceReset, paceStatus } from './pace-probe.ts'
import type { Person } from './people.ts'
import { QUALITY_SPECS } from './perf-mode.ts'
import type { PhoneOS } from './phone.ts'
import type { PillarsLoop } from './pillars-loop.ts'
import type { PlayHud } from './play-hud.ts'
import { passes as pluginPasses } from './plugins.ts'
import type { PodiumHost } from './podium.ts'
import { initPwa } from './pwa.ts'
import type { Recorder } from './recorder.ts'
import type { Rewind } from './rewind.ts'
import { save } from './save.ts'
import { STYLE_C } from './style.ts'
import { BAY_DAWN_HOUR, highwayTest, startOpening } from './intro/opening.ts'
import type { ShaderProbeBreakdown, ShaderProbeGpu } from './shader-probe.ts'
import type { SocialController } from './social.ts'
import type { RadioState } from './sound/radio.ts'
import type { Street } from './street.ts'
import type { WalkInManager } from './walkin-interiors.ts'
import { openGpu, type Gpu } from '../probe/gpu.ts'
import { environment, reporter } from '../probe/tell.ts'

// The landing (#708, landing.ts): zahynailo.dev's front page vs realm bundle. Keep `globalThis.VW_LANDING` spelled in full.
declare global {
  var VW_LANDING: boolean | undefined
}

const query = realmQuery()
const canvas = document.querySelector('canvas')!
const laid = { w: canvas.clientWidth, h: canvas.clientHeight }
let onCanvasResize: ((w: number, h: number) => void) | null = null
new ResizeObserver(() => {
  laid.w = canvas.clientWidth
  laid.h = canvas.clientHeight
  onCanvasResize?.(laid.w, laid.h)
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
let podiumActive = stageWorkbench && query.get('env') !== 'city'
const headlessSession = query.get('headless') === '1'
if (stageWorkbench) document.documentElement.classList.add('workbench')
const flying = !LOCAL && !stageWorkbench && (query.get('fly') ?? (location.pathname === '/' ? '1' : '0')) === '1'
let deviceLoss: DeviceLossState | null = null

let explores: (() => void) | null = null
let explored = false
if (embedded) hear((m) => { if (m.type === 'explore') { if (explores) explores(); else explored = true } })

async function installUnifiedShell(game: GameRuntime | null) {
  const { installGameShell } = await import('./app-shell-boot.ts')
  await installGameShell({ game, keys, query, canvas, boot: () => bootGame(true) })
}

async function bootGame(fromColdStudio = false): Promise<GameRuntime> {
  report.env = environment()
  if (LOCAL && !globalThis.VW_LANDING && !fromColdStudio && !embedded && startOpening(query, save.get('intro'), !!save.get('visit'), PUBLIC_RELEASE)) {
    query.set('intro', '1')
  }

  // Late-bound Tier 2 simulation slots read by Tier 1 systems before and after Tier 2 boots.
  const streetMeshFlag = query.get('streetMesh') !== '0'
  const slots = {
    playHooks: null as PlayHooks | null,
    portalDraw: null as Parameters<typeof createSceneRenderer>[0]['getPortalDraw'] extends () => infer R ? R : never,
    telemetry: null as Recorder | null,
    feedback: null as FeedbackUi | null,
    ticking: false,
    tickSentAt: 0,
    bodies: 0,
    flames: new Float32Array(0) as Float32Array<ArrayBuffer>,
    getInteriorSys: () => null as InteriorSystem | null,
    getWalkInSys: () => null as WalkInManager | null,
    getPhoneOs: () => null as PhoneOS | null,
    getRewind: () => null as Rewind | null,
    getCombat: () => null as CombatTools | null,
    getRubble: () => null as AvbdRubble | null,
    getGrass: () => null as Grass | null,
    getCleave: () => null as Cleave | null,
    getPillars: () => null as PillarsLoop | null,
    getStreetLife: () => null as Street | null,
    getNeighborhood: () => null as Neighborhood | null,
    getSocial: () => null as SocialController | null,
    getMapSys: () => null as MapSystem | null,
    getRacing: () => null as RacingFeature | null,
    isResetInProgress: () => false,
    getResetWarmFrames: () => 0,
    decResetWarmFrames: () => {},
    isSettingsOpen: () => false,
    getPlayedHud: () => null as PlayHud | null,
    getSyncRadioTriggers: () => null as ((st: RadioState) => void) | null,
    getStreetMeshOn: () => streetMeshFlag,
    sourceDisplay: null as SourceDisplayPass | null,
    destroyTier2Gpu: undefined as (() => void) | undefined,
    rebindTier2Gpu: undefined as ((next: { readonly gpu: Gpu; readonly device: GPUDevice; readonly world: typeof world; readonly march: typeof pipelines.march; readonly farModel: typeof pipelines.farModel; readonly pipelines: typeof pipelines }) => Promise<void>) | undefined,
    syncEngineGlobals: undefined as (() => void) | undefined,
  }

  let dismissArrivalCover: (() => void) | null = null
  let silenceAudioFn: (() => void) | null = null
  const gpuRecoverEnabled = query.get('gpuRecover') !== '0'
  let recoverGpuFn: ((info: { reason: string; message: string }, signal?: AbortSignal) => Promise<boolean>) | null = null

  // 1. Open WebGPU + WASM core, resolve lobby door join, allocate opening World & config.
  const shell = await bootEngineShell({
    query, canvas, laid, phone, stageWorkbench, podiumActive, podiumHost, controls, over, report,
    isLost: () => deviceLoss?.isLost() ?? false,
    onGpuReady: (g) => {
      deviceLoss = attachDeviceLoss({
        gpu: g, report, controls, over, podiumHost,
        getTelemetry: () => slots.telemetry,
        dismissArrivalCover: () => dismissArrivalCover?.(),
        silenceAudio: () => silenceAudioFn?.(),
        onRecover: gpuRecoverEnabled ? (info, signal) => (recoverGpuFn ? recoverGpuFn(info, signal) : Promise.resolve(false)) : undefined,
        onRecovered: () => { over.notice('Graphics recovered.', 2500) },
      })
    },
  })

  const {
    core, getInner, nearMain, budgetTier,
    earlyAt, earlyLook, earlyFov, earlyYaw, earlyPitch, earlyEye, applyOpeningFrustum,
    underfootPromise, releasedPromise, upright, directLL, arrive, startX, startZ,
    farAsked, askNowDefault,
  } = shell
  let gpu: Gpu = shell.gpu
  let device: GPUDevice = shell.device
  let context: GPUCanvasContext = shell.context
  let world = shell.world
  let hasCompute = shell.hasCompute
  let gpuGeneration = 0
  if (deviceLoss?.isLost()) throw new Error('WebGPU device lost during boot')

  let flags =
    ((shell.bootFeatures.shadows && query.get('shadows') !== '0') ? SHADOWS : 0)
    | ((query.has('mirrors') ? query.get('mirrors') !== '0' : shell.bootFeatures.mirrors) ? MIRRORS : 0)
    | (query.get('heat') === '1' ? HEAT : 0)
    | (query.get('flat') === '1' ? FLAT : 0)

  const started = performance.now()
  const off = new Set<string>()
  const spoiled: Pick<Edit, 'box'>[] = []
  const tempo = {
    get rate() { return simClock.getRate('tempo') },
    set rate(v: number) { simClock.setRate('tempo', v) },
  }
  const folkSeen = new Map<number, Person>()
  const seen: SeenTimestamps = { first: 0, near: 0, whole: 0 }
  const pluginDraws = pluginPasses()

  const FEATURE_ORDER = ['pacing', 'delivery', 'intro', 'garages', 'autoStores', 'police', 'carplay', 'tireRubber', 'racing', 'racingMix', 'raceTuner'] as const
  const BOOT_FEATURES = [pacingFeature, carplayFeature, tireRubberFeature, racingMixFeature] as const
  const engineFrame = emptyFrame()
  const features: FeatureRegistry<typeof BOOT_FEATURES> = new FeatureRegistry(
    BOOT_FEATURES,
    { frame: engineFrame, get perf() { return features.get('pacing') } },
    FEATURE_ORDER,
  )
  const carplay = features.get('carplay')
  const tireRubber = features.get('tireRubber')
  const racingMix = features.get('racingMix')

  let frameLoop!: FrameLoopController
  let sceneRenderer!: SceneRenderer
  let graphics!: ReturnType<typeof createGraphicsSettings>
  let atmos!: ReturnType<typeof createAtmosphere>
  let localLights!: ReturnType<typeof createLocalLights>
  let overlayRenderer!: ReturnType<typeof createOverlayRenderer>
  let pipelines!: Awaited<ReturnType<typeof openPipelines>>
  let march!: typeof pipelines.march
  let blit!: typeof pipelines.blit
  let farModel!: typeof pipelines.farModel
  let nearLevels!: typeof pipelines.nearLevels
  const sharedAudio: SharedAudioOwner = { ears: null, soundVoice: null, soundPromise: null, silenceAudioFn: null }

  const openGpuPipelines = async (opts?: {
    skipSound?: boolean
    recover?: boolean
    upscaleMode?: typeof shell.upscaleMode
    taaEnabled?: boolean
    existingQuickTuner?: typeof pipelines.quickTuner
  }) => {
    const p = await openPipelines({
      gpu, world, core, controls, over, query, canvas, pwa, phone, stageWorkbench, podiumHost, hasCompute, budgetTier,
      renderMax: shell.renderMax, initMax: shell.initMax, halfInitMax: shell.halfInitMax, envProbeSize: shell.envProbeSize,
      bootSpec: shell.bootSpec, bootFastShade: shell.bootFastShade, bootAutotile: shell.bootAutotile,
      gtaoAlloc: shell.gtaoAlloc, giAlloc: shell.giAlloc, sparseVisAlloc: shell.sparseVisAlloc,
      splitReflAlloc: shell.splitReflAlloc, restirAlloc: shell.restirAlloc, taaAsked: shell.taaAsked,
      dynShadowsAsked: shell.dynShadowsAsked, skyLutAsked: shell.skyLutAsked,
      volCloudsAsked: shell.volCloudsAsked, froxelFogAsked: shell.froxelFogAsked,
      initialUpscaleMode: opts?.upscaleMode ?? shell.upscaleMode, initialTaaEnabled: opts?.taaEnabled ?? shell.taaEnabled,
      initialClusterLightsEnabled: shell.clusterLightsEnabled, initialDynShadowsEnabled: shell.dynShadowsEnabled,
      initialSkyLutEnabled: shell.skyLutEnabled, initialVolCloudsEnabled: shell.volCloudsEnabled,
      initialFroxelFogEnabled: shell.froxelFogEnabled,
      initialGiOverride: shell.giOverride, initialRestirOverride: shell.restirOverride,
      eagerAll: opts?.recover ? true : shell.eagerAll, eagerTaa: shell.eagerTaa, eagerDynShadows: shell.eagerDynShadows,
      eagerSkyLut: shell.eagerSkyLut, eagerVolClouds: shell.eagerVolClouds, eagerFroxelFog: shell.eagerFroxelFog,
      eagerGi: shell.eagerGi, eagerRestir: shell.eagerRestir, eagerCluster: shell.eagerCluster,
      eagerGtao: shell.eagerGtao, eagerFog: shell.eagerFog, eagerSpace: shell.eagerSpace, eagerNight: shell.eagerNight,
      giParam: shell.giParam, restirParam: shell.restirParam, farAsked, releasedPromise,
      earlyEye, earlyYaw, earlyPitch, earlyFov, applyOpeningFrustum,
      getPodiumActive: () => podiumActive, getActiveTier: () => graphics.activeTier,
      getActiveFeatures: () => graphics.activeFeatures, getScale: () => graphics.scale,
      getLost: () => deviceLoss?.isLost() ?? false, getHour: () => atmos.hour,
      getFlames: () => slots.flames, getBodies: () => slots.bodies,
      getPlayHooks: () => slots.playHooks, getStreetLife: () => slots.getStreetLife(), getPillars: () => slots.getPillars(),
      getFirst: () => camera?.first ?? null, getSyncRadioTriggers: () => slots.getSyncRadioTriggers(),
      setSilenceAudio: (fn) => { silenceAudioFn = fn },
      getUpscaleMode: () => graphics.upscaleMode,
      onUpscaleReady: (mode, enabled) => { graphics.upscaleMode = mode; graphics.pendingUpscaleMode = mode; graphics.taaEnabled = enabled },
      onTaaFailed: () => { graphics.upscaleMode = 'off'; graphics.pendingUpscaleMode = 'off'; graphics.taaEnabled = false },
      onResetGi: () => { if (sceneRenderer) { sceneRenderer.giNeedsReset = true; sceneRenderer.giForceFullFrames = 2 } },
      onResetRestir: () => { if (sceneRenderer) sceneRenderer.restirNeedsReset = true },
      onResetVolumetrics: () => { if (sceneRenderer) { sceneRenderer.volCloudsNeedsReset = true; sceneRenderer.froxelFogNeedsReset = true } },
      onResetTaa: () => { if (sceneRenderer) { sceneRenderer.taaNeedsReset = true; sceneRenderer.prevOverlayValid = false } },
      onFroxelFogReset: () => { if (sceneRenderer) sceneRenderer.froxelFogNeedsReset = true },
      onVolCloudsReset: () => { if (sceneRenderer) sceneRenderer.volCloudsNeedsReset = true },
      skipSound: opts?.skipSound,
      existingQuickTuner: opts?.existingQuickTuner,
      getLiveMarch: () => march,
      getLiveWater: () => pipelines.water,
      sharedAudio,
    })
    pipelines = p
    march = p.march
    blit = p.blit
    farModel = p.farModel
    nearLevels = p.nearLevels
    gpu.pipelines.onSyncCompile((offender) => {
      if (!offender.allowed) paceProbe.noteSyncCompile(offender.afterReady)
    })
    // The tracker counts; it does not queue. Queuing post-boot compiles one at a time (`setPostBootQueue`) held back the
    // spells' own pipelines: effects-clock found no rewind after `engine.spells` (#946). Kept on feature/942-async-pipelines.
    march.detail = Number(query.get('detail') ?? (shell.bootFeatures.fastShade ? QUALITY_SPECS.min.marchDetail : BUDGET.marchDetail))
    if (!query.has('fardetail')) farModel.detail = shell.bootFeatures.fastShade ? QUALITY_SPECS.min.farDetail : shell.bootSpec.farDetail
    march.maps = podiumActive ? false : query.get('maps') !== '0'
    return p
  }

  // 2. Open Frame 1 GPU passes (`march`, `blit`, `farModel`, eager passes) & sound pipeline.
  await openGpuPipelines()

  const pacing = features.start('pacing', {
    tier: budgetTier,
    scaleRange: shell.scaleRangeFor(shell.upscaleMode),
    blur: (strength, maxPx) => march.setMotionBlur(strength, maxPx),
    reducedMotion: () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches,
  })
  if (!shell.userSetMotionBlur && !shell.bootSpec.motionBlur) pacing.setMotionBlur(0, false)

  // 3. Camera pose, opening survey wait, landing cover, view projection & navigation.
  const camera = await createCameraAndEntry({
    query, canvas, laid, controls, core, getInner, nearMain, world, march, farModel,
    getWorld: () => world, getMarch: () => march, getFarModel: () => farModel,
    getStreetLife: () => slots.getStreetLife(), getNeighborhood: () => slots.getNeighborhood(),
    seen, podiumHost: !!podiumHost, podiumActive, getPodiumActive: () => podiumActive, stageWorkbench,
    startX, startZ, upright, directLL, arrive, earlyAt, earlyLook, earlyFov, applyOpeningFrustum,
    underfootPromise, afterDissolve: pipelines.afterDissolve, afterNearPaint: pipelines.afterNearPaint,
    joined: !!shell.joined, chosen: Boolean(shell.ticket?.lobby && !shell.askedYes),
    soundEnabled: pipelines.soundEnabled, startSound: pipelines.startSound,
    openRadioPicker: () => pipelines.openRadioPicker(),
    handleQuickRadioKey: (code, e) => pipelines.quickTuner?.handleKeyDown(code, e) ?? false,
    getEars: () => pipelines.ears,
    isExplored: () => explored, setExplores: (fn) => { explores = fn },
    setDismissArrivalCover: (fn) => { dismissArrivalCover = fn },
  })

  // 4. Shader pixel probe helper shared with Tier 1 passes & Tier 2 workbench/API.
  let shaderProbeGpu: ShaderProbeGpu | null = null
  let pendingShaderProbe: PendingShaderProbe | null = null
  let shaderProbeLoading: Promise<ShaderProbeGpu> | null = null
  const probePixels = (uvs: readonly (readonly [number, number])[]) =>
    new Promise<ShaderProbeBreakdown[]>((resolveProbe, rejectProbe) => {
      if (deviceLoss?.isLost()) { rejectProbe(new Error('WebGPU device lost')); return }
      const gen = gpuGeneration
      const curDev = device
      const enqueue = () => {
        if (gen !== gpuGeneration || deviceLoss?.isLost()) {
          rejectProbe(new Error('WebGPU device lost'))
          return
        }
        if (pendingShaderProbe) pendingShaderProbe.reject(new Error('superseded by newer shader probe'))
        pendingShaderProbe = { uvs, resolve: resolveProbe, reject: rejectProbe }
      }
      if (shaderProbeGpu) { enqueue(); return }
      shaderProbeLoading ??= import('./shader-probe.ts').then(({ createShaderProbeGpu }) => {
        if (gen !== gpuGeneration) throw new Error('WebGPU device lost')
        const created = createShaderProbeGpu(curDev)
        if (gen !== gpuGeneration) {
          created.destroy()
          throw new Error('WebGPU device lost')
        }
        shaderProbeGpu = created
        return created
      })
      void shaderProbeLoading.then(enqueue, rejectProbe)
    })

  // The hardware UI pass (#1360), with the same Lite preference as Studio.
  let hwUi: HwUiMount | null = null
  let hwUiStore: Storage | null = null
  try { hwUiStore = localStorage } catch { hwUiStore = null }
  const mountHwUiIfWanted = () => {
    if (!hwUiSwitch(location.search, hwUiStore)) return
    const curDev = device
    const curFmt = gpu.format
    void Promise.all([import('./hw-ui/mount.ts'), import('./glow.ts')])
      .then(([{ mountHwUi }, { DISPLAY_TRANSFORM_WGSL }]) => mountHwUi({
        device: curDev, format: curFmt, canvas, display: DISPLAY_TRANSFORM_WGSL, lowGpu: () => graphics.activeTier === 'min',
      }))
      .then((mounted) => { if (device === curDev) hwUi = mounted; else mounted?.destroy() }, (e) => console.warn('hardware UI pass did not start', e))
  }

  // 5–7. Sun/moon atmosphere, local lights, dynamic resolution governor, scene/overlay renderers & main rAF loop.
  const buildGpuRenderStack = (opts?: { hour?: number | null }) => {
    atmos = createAtmosphere({
      march, core, query, resetTaa: () => pipelines.resetTaa(), stageWorkbench,
      getSmoke: () => pipelines.smoke, getDebris: () => pipelines.debris, getWater: () => pipelines.water,
      getCarWheels: () => pipelines.carWheels, getGrass: () => slots.getGrass(), getRubble: () => slots.getRubble(),
    })
    if (opts?.hour !== undefined) atmos.setHour(opts.hour)

    localLights = createLocalLights({
      core, pose: camera.pose, march, off, started, features,
      getPlayHooks: () => slots.playHooks, getActiveFeatures: () => graphics.activeFeatures,
      getInteriorSys: () => slots.getInteriorSys(), getPodiumActive: () => podiumActive,
      getStreetLife: () => slots.getStreetLife(), getFalling: () => pipelines.falling,
      getSmoke: () => pipelines.smoke, getPillars: () => slots.getPillars(),
      getClusterLightsEnabled: () => pipelines.clusterLightsEnabled,
    })

    if (!graphics) {
      graphics = createGraphicsSettings({
        query, canvas, laid, gpu, device, march, farModel, over, pacing, off, phone, budgetTier, hasCompute, stageWorkbench,
        podiumHost: !!podiumHost, eagerAll: shell.eagerAll, adapterHints: shell.adapterHints,
        bootAuto: shell.bootAuto, bootDisplay: shell.bootDisplay, bootTier: shell.bootTier, bootFeatures: shell.bootFeatures,
        initialAutoTier: shell.autoTier, hasExplicitTier: shell.hasExplicitTier, hasSavedTier: shell.hasSavedTier,
        savedResPrefs: shell.savedResPrefs, savedLegacyGfx: shell.savedLegacyGfx, savedUpPrefs: shell.savedUpPrefs,
        initialActiveMaxCanvasPixels: shell.activeMaxCanvasPixels, initialUpscaleMode: shell.upscaleMode,
        initialTaaEnabled: shell.taaEnabled, initialTaaSharpness: shell.taaSharpness,
        initialUserSetUpscale: shell.userSetUpscale, initialUserSetSharpness: shell.userSetSharpness,
        initialUserSetMotionBlur: shell.userSetMotionBlur,
        getFastestMs: () => frameLoop?.fastestMs ?? (1000 / 60),
        getTelemetry: () => slots.telemetry, getSettingsOpen: () => slots.isSettingsOpen(),
        getNearPainted: () => pipelines.nearPainted, getFirstDrawn: () => pipelines.firstDrawn,
        isLost: () => deviceLoss?.isLost() ?? false, setPaused: (v) => { appHsm.setPauseReason('graphics-probe', Boolean(v)); simClock.setPaused(appHsm.simPaused) },
        getWorkCpuMs: () => frameLoop?.workCpuMs ?? 0, getFlags: () => flags, setFlags: (v) => { flags = v },
        getGiOverride: () => pipelines.giOverride, getRestirOverride: () => pipelines.restirOverride,
        getTaaPass: () => pipelines.taaPass, getTaaFailed: () => pipelines.taaFailed,
        ensureTaa: (want) => pipelines.ensureTaa(want), resetTaa: () => pipelines.resetTaa(),
        getDynShadowsEnabled: () => pipelines.dynShadowsEnabled, setDynShadowsEnabled: (v) => { pipelines.dynShadowsEnabled = v },
        getDynShadows: () => pipelines.dynShadows, getDynShadowsSize: () => pipelines.dynShadowsSize,
        ensureDynShadows: (sz) => pipelines.ensureDynShadows(sz),
        getVolCloudsEnabled: () => pipelines.volCloudsEnabled, setVolCloudsEnabled: (v) => { pipelines.volCloudsEnabled = v },
        getVolClouds: () => pipelines.volClouds, ensureVolClouds: () => pipelines.ensureVolClouds(),
        getFroxelFogEnabled: () => pipelines.froxelFogEnabled, setFroxelFogEnabled: (v) => { pipelines.froxelFogEnabled = v },
        getFroxelFog: () => pipelines.froxelFog, ensureFroxelFog: () => pipelines.ensureFroxelFog(),
        getGiPass: () => pipelines.giPass, ensureGiPass: () => pipelines.ensureGiPass(),
        getRestirPass: () => pipelines.restirPass, ensureRestirPass: () => pipelines.ensureRestirPass(),
        getOpeningPasses: () => pipelines.pendingOpenings(),
        getTaaMs: () => frameLoop?.taaMs ?? 0,
        getLastFroxelFogActive: () => sceneRenderer?.lastFroxelFogActive ?? false, getFroxelFogMs: () => frameLoop?.froxelFogMs ?? 0,
        getLastDynShadowActive: () => sceneRenderer?.lastDynShadowActive ?? false, getDynShadowsMs: () => frameLoop?.dynShadowsMs ?? 0,
        getLastVolCloudsActive: () => sceneRenderer?.lastVolCloudsActive ?? false, getVolCloudsMs: () => frameLoop?.volCloudsMs ?? 0,
      })
    } else {
      graphics.rebindGpu({ gpu, device, march, farModel, hasCompute })
    }
    onCanvasResize = () => { graphics.onViewportChanged() }

    // Create `frameLoop` first so `sceneRenderer` receives the live GPU timestamp `clock`.
    frameLoop = createFrameLoop({
      query, canvas, context, gpu, device, hsm: appHsm, simClock,
      isLost: () => deviceLoss?.isLost() ?? false, getLostWhy: () => deviceLoss?.why() ?? '',
      getPortalAlpha: shell.getPortalAlpha, core, getInner, world, march, farModel, nearLevels, askNowDefault,
      getSceneRenderer: () => sceneRenderer, getOverlayRenderer: () => overlayRenderer,
      blit, getHwUi: () => hwUi, taaGlowSrc: pipelines.taaGlowSrc, getTaaPass: () => pipelines.taaPass,
      getTaaSharpness: () => graphics.taaSharpness, getUpscaleMode: () => graphics.upscaleMode,
      getFroxelFog: () => pipelines.froxelFog, getShaderProbeGpu: () => shaderProbeGpu,
      pacing, choice: graphics.choice, fixed: graphics.fixed, clocked: graphics.clocked,
      hasExplicitTier: shell.hasExplicitTier, hasSavedTier: shell.hasSavedTier,
      getActiveTier: () => graphics.activeTier, getScale: () => graphics.scale, getFlags: () => flags,
      fit: graphics.fit, steer: graphics.steer, shedding: graphics.shedding, fixedGpuMs: graphics.fixedGpuMs,
      drawnScale: graphics.drawnScale, autoDetectCtrl: graphics.autoDetectCtrl,
      isPendingSettingsApply: () => graphics.pendingSettingsApply,
      pose: camera.pose, view: camera.view, eyeFine: camera.eyeFine, project: camera.project, walk: camera.walk,
      getSpeed: () => camera.speed, controls, over, first: camera.first, joined: shell.joined, headlessSession,
      podiumActive, getPodiumActive: () => podiumActive, podiumHost, arrivalAsked: camera.arrivalAsked,
      getResting: () => camera.resting, setResting: (on) => { camera.resting = on },
      restful: camera.restful, leaveLanding: camera.leaveLanding,
      getAhead: () => camera.ahead, getShot: () => camera.shot,
      getDriveEnergy: () => camera.driveEnergy, getDriveDrift: () => camera.driveDrift,
      getPlayedHud: () => slots.getPlayedHud(), shown: atmos.shown, realmLook: atmos.realmLook,
      getGrade: () => atmos.grade, easeMood: atmos.easeMood, started, seen, off,
      engineFrame, features, tempo, carplay, roomedBy: localLights.roomedBy, spoiled,
      getPlayHooks: () => slots.playHooks, getInteriorSys: () => slots.getInteriorSys(),
      getWalkInSys: () => slots.getWalkInSys(), getPhoneOs: () => slots.getPhoneOs(),
      getRewind: () => slots.getRewind(), getSmoke: () => pipelines.smoke, getDebris: () => pipelines.debris,
      getRoadTracks: () => pipelines.roadTracks, getCarWheels: () => pipelines.carWheels,
      getStaff: () => pipelines.staff, getEars: () => pipelines.ears,
      getStreetLife: () => slots.getStreetLife(), getNeighborhood: () => slots.getNeighborhood(),
      getSocial: () => slots.getSocial(), getPillars: () => slots.getPillars(),
      getMapSys: () => slots.getMapSys(), getSettingsOpen: () => slots.isSettingsOpen(), getTelemetry: () => slots.telemetry,
      report, isMainSurveyReady: () => camera.mainSurveyReady,
      isResetInProgress: () => slots.isResetInProgress(),
      getResetWarmFrames: () => slots.getResetWarmFrames(), decResetWarmFrames: () => slots.decResetWarmFrames(),
      getTicking: () => slots.ticking, getTickSentAt: () => slots.tickSentAt, setTickSentAt: (at) => { slots.tickSentAt = at },
      afterDissolve: pipelines.afterDissolve, firstPictured: pipelines.firstPictured, nearPictured: pipelines.nearPictured,
    })

    overlayRenderer = createOverlayRenderer({
      device, sceneFormat: gpu.sceneFormat, canvas, phone, query, heroGlassMax: HERO_GLASS_MAX, off, march, farModel,
      billowsAsked: query.get('billows') !== '0', podiumHost: !!podiumHost, pluginDraws,
      getHeroRenderer: () => pipelines.heroRenderer, getHeroVehicleMod: () => pipelines.heroVehicleMod,
      getSourceDisplay: () => slots.sourceDisplay,
      getStreetMeshOn: () => slots.getStreetMeshOn(), getFalling: () => pipelines.falling,
      getCarWheels: () => pipelines.carWheels, getShade: () => pipelines.shade, getRoadTracks: () => pipelines.roadTracks,
      getFolk: () => pipelines.folk, getDebris: () => pipelines.debris, getSmoke: () => pipelines.smoke,
      getCombat: () => slots.getCombat(), getStaff: () => pipelines.staff, getPodiumRefl: () => pipelines.podiumRefl,
      getSkyLut: () => pipelines.skyLut, getFroxelFog: () => pipelines.froxelFog, getCatenaryWires: () => pipelines.catenaryWires,
      getNeighborhood: () => slots.getNeighborhood(), getWalkInSys: () => slots.getWalkInSys(),
      getInteriorSys: () => slots.getInteriorSys(), getCarplayUnit: () => carplay.unit,
      getRacing: () => slots.getRacing(), getPlayHooks: () => slots.playHooks,
      getShaderProbeGpu: () => shaderProbeGpu, getTaaPass: () => pipelines.taaPass,
      getClock: () => frameLoop.clock, getEagerAll: () => shell.eagerAll, getSeenFirst: () => seen.first,
      getFroxelFogNeedsReset: () => sceneRenderer.froxelFogNeedsReset,
      setFroxelFogNeedsReset: (v) => { sceneRenderer.froxelFogNeedsReset = v },
      shedding: graphics.shedding,
    })

    const bayDawn = camera.introAsked && !highwayTest(query) && !shell.joined && STYLE_C
    sceneRenderer = createSceneRenderer({
      bayDawn: () => bayDawn && Math.abs((atmos.hour ?? 0) - BAY_DAWN_HOUR) < 0.001,
      gpu, canvas, march, farModel, pose: camera.pose, shown: atmos.shown, seen, off, started, phone,
      eagerAll: shell.eagerAll, spaceY: 6_000, clock: frameLoop.clock, overlayPasses: overlayRenderer.overlayPasses, folkSeen, carplay,
      shedding: graphics.shedding, updateLocalLights: localLights.updateLocalLights,
      ensurePlanet: pipelines.ensurePlanet, ensureFroxelFog: pipelines.ensureFroxelFog,
      ensureVolCloudsSize: pipelines.ensureVolCloudsSize, resetTaa: pipelines.resetTaa,
      getPendingShaderProbe: () => pendingShaderProbe, clearPendingShaderProbe: () => { pendingShaderProbe = null },
      getLost: () => deviceLoss?.isLost() ?? false, getActiveFeatures: () => graphics.activeFeatures,
      getBudgetTier: () => budgetTier, getUpscaleMode: () => graphics.upscaleMode,
      getTaaEnabled: () => graphics.taaEnabled, getTaaPass: () => pipelines.taaPass,
      getClusterLightsEnabled: () => pipelines.clusterLightsEnabled,
      getDynShadowsEnabled: () => pipelines.dynShadowsEnabled, getDynShadows: () => pipelines.dynShadows,
      getSkyLutEnabled: () => pipelines.skyLutEnabled, getSkyLut: () => pipelines.skyLut,
      getVolCloudsEnabled: () => pipelines.volCloudsEnabled, getVolClouds: () => pipelines.volClouds,
      getVolCloudsMax: () => pipelines.volCloudsMax,
      getFroxelFogEnabled: () => pipelines.froxelFogEnabled, getFroxelFog: () => pipelines.froxelFog,
      getGiOverride: () => pipelines.giOverride, getGiPass: () => pipelines.giPass,
      getRestirOverride: () => pipelines.restirOverride, getRestirPass: () => pipelines.restirPass,
      getCatenaryWires: () => pipelines.catenaryWires, getCatenaryEnabled: () => pipelines.catenaryEnabled,
      getCatenaryShadowsEnabled: () => pipelines.catenaryShadowsEnabled,
      getLampPhaseOverride: () => localLights.lampPhaseOverride, getFlames: () => slots.flames,
      getPlanet: () => pipelines.planet, getSkyEggs: () => pipelines.skyEggs,
      getMarine: () => pipelines.marine, getWater: () => pipelines.water,
      getRubble: () => slots.getRubble(), getGrass: () => slots.getGrass(),
      getFolk: () => pipelines.folk, getFalling: () => pipelines.falling,
      getHeroRenderer: () => pipelines.heroRenderer, getShaderProbeGpu: () => shaderProbeGpu,
      getPortalDraw: () => slots.portalDraw, getPillars: () => slots.getPillars(), getPlayHooks: () => slots.playHooks,
    })
  }

  buildGpuRenderStack()
  mountHwUiIfWanted()
  frameLoop.start()

  const syncEngineGlobals = () => {
    const g = (globalThis as { engine?: Record<string, unknown> }).engine
    if (!g) return
    g.gpu = gpu
    g.world = world
    g.march = march
    g.shaders = pipelines.shaders
    g.renderGraphStats = () => ({
      march: march.renderGraphStats?.() ?? null,
      overlay: overlayRenderer?.renderGraphStats?.() ?? overlayRenderer?.renderGraph?.stats() ?? null,
    })
    g.recoveryCount = () => deviceLoss?.recoveryCount() ?? 0
    g.drawnFrames = () => frameLoop?.drawnFrames ?? 0
  }
  slots.syncEngineGlobals = syncEngineGlobals

  // Unified GPU teardown + in-place `device.lost` recovery without page reload (#1495).
  let worldChunksReleased = false
  let worldCoreReleased = false
  let shellSuspended = false
  let recoveringGpu = false
  let recoverReadyPromise: Promise<void> = Promise.resolve()
  const recoverGpu = async (_info: { reason: string; message: string }, signal?: AbortSignal): Promise<boolean> => {
    if (recoveringGpu) return false
    recoveringGpu = true
    let resolveReady!: () => void
    recoverReadyPromise = new Promise<void>((r) => { resolveReady = r })
    let stagedGpu: Gpu | null = null
    let stagedWorld: typeof world | null = null
    let stagedPipelines: typeof pipelines | null = null
    let stagedFrameLoop: FrameLoopController | null = null
    let stagedOverlay: typeof overlayRenderer | null = null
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
      const prevHour = atmos.hour
      const prevUpscaleMode = graphics.upscaleMode
      const prevTaaEnabled = graphics.taaEnabled
      const savedWatchers = [...frameLoop.watchers]
      const savedFarExcl = farModel.snapshotExclusions?.() ?? null
      const keptQuickTuner = pipelines.quickTuner

      // 1. Unified destroy() across every active GPU render pass, RenderGraph, target, and World.
      // Pause mover-bridge edit delivery FIRST so any in-flight mover replies are buffered instead of lost.
      gpuGeneration++
      const safe = (fn?: () => void) => { try { fn?.() } catch { /* old device already lost */ } }
      safe(() => frameLoop.destroy())
      safe(() => overlayRenderer.destroy?.())
      safe(() => slots.destroyTier2Gpu?.())
      const savedEdits = world.activeEdits()
      safe(() => shaderProbeGpu?.destroy())
      shaderProbeGpu = null
      shaderProbeLoading = null
      if (pendingShaderProbe) {
        pendingShaderProbe.reject(new Error('WebGPU device lost'))
        pendingShaderProbe = null
      }
      safe(() => hwUi?.destroy())
      hwUi = null
      safe(() => pipelines.destroy())
      safe(() => graphics.destroy())
      safe(() => world.destroy())

      // 2. Request a fresh WebGPU adapter/device (retry briefly in case the GPU process is still restarting).
      let nextGpu: Gpu | null = null
      const delays = [0, 150, 400, 800]
      for (let attempt = 0; attempt < delays.length; attempt++) {
        if (delays[attempt] > 0) await new Promise<void>((r) => setTimeout(r, delays[attempt]))
        if (deviceLoss?.isUnloading()) return false
        try {
          nextGpu = await openGpu()
          break
        } catch {
          nextGpu = null
        }
      }
      if (!nextGpu) return false
      stagedGpu = nextGpu
      const nextCtx = canvas.getContext('webgpu')
      if (!nextCtx) { cleanupStaged(); return false }
      nextCtx.configure({
        device: nextGpu.device,
        format: nextGpu.format,
        alphaMode: shell.getPortalAlpha() ? 'premultiplied' : 'opaque',
      })

      // 3. Swap active GPU handles and rebuild World + Pipelines + Renderers in-place.
      gpu = nextGpu
      device = nextGpu.device
      context = nextCtx
      shell.setGpu(nextGpu)
      hasCompute = typeof device.createComputePipelineAsync === 'function'
      world = shell.createWorld(device, podiumActive)
      stagedWorld = world
      world.restsWhenWhole = !!globalThis.VW_LANDING
      world.onPoolBuffer = () => march.rebind()
      if (savedEdits.length > 0) world.swap(savedEdits)

      stagedPipelines = await openGpuPipelines({
        skipSound: true,
        recover: true,
        upscaleMode: prevUpscaleMode,
        taaEnabled: prevTaaEnabled,
        existingQuickTuner: keptQuickTuner,
      })
      if (savedFarExcl) farModel.restoreExclusions?.(savedFarExcl)
      pipelines.firstPictured()
      pipelines.nearPictured()
      pipelines.finishLoading()
      if (!camera.landing) farModel.left()

      // Seed sectors around the preserved camera pose (unless App Shell released world chunks for Studio).
      if (worldChunksReleased) {
        world.releaseForStudio()
        farModel.releaseHeld()
      } else {
        const v = camera.view()
        world.update(v.eyeFine ?? v.eye)
      }
      buildGpuRenderStack({ hour: prevHour })
      stagedFrameLoop = frameLoop
      stagedOverlay = overlayRenderer
      for (const fn of savedWatchers) frameLoop.watchers.add(fn)
      if (shellSuspended) frameLoop.setShellSuspended(true)

      await slots.rebindTier2Gpu?.({ gpu, device, world, march, farModel, pipelines })
      if (signal?.aborted) {
        cleanupStaged()
        return false
      }
      deviceLoss?.rebind(gpu)
      if (signal?.aborted || deviceLoss?.hasNestedLoss() || deviceLoss?.isUnloading()) {
        cleanupStaged()
        return false
      }
      // Accepted: replacement GPU stack is live.
      stagedGpu = null; stagedWorld = null; stagedPipelines = null; stagedFrameLoop = null; stagedOverlay = null
      mountHwUiIfWanted()
      appHsm.setPauseReason('lost', false)
      simClock.setPaused(appHsm.simPaused)
      syncEngineGlobals()
      pipelines.startSecondaryWarmup()
      frameLoop.start()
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
  recoverGpuFn = recoverGpu

  const runtime: GameRuntime = {
    get device() { return device },
    setRunning(running) {
      shellSuspended = !running
      frameLoop.setShellSuspended(shellSuspended)
      if (running) {
        sceneRenderer.taaNeedsReset = true
        sceneRenderer.prevOverlayValid = false
        sceneRenderer.giNeedsReset = true
      }
    },
    releaseWorldChunks() {
      if (worldChunksReleased) return true
      worldChunksReleased = true
      slots.getStreetLife()?.reset()
      world.releaseForStudio()
      farModel.releaseHeld()
      return true
    },
    releaseWorldCore() {
      if (worldCoreReleased) return true
      worldCoreReleased = true
      try { core.world_forget() } catch { /* ignore if core lost */ }
      return true
    },
    resumeWorldChunks() {
      if (!worldChunksReleased && !worldCoreReleased) return
      worldChunksReleased = false
      worldCoreReleased = false
      world.resumeFromStudio()
      sceneRenderer.taaNeedsReset = true
      sceneRenderer.prevOverlayValid = false
      sceneRenderer.giNeedsReset = true
      sceneRenderer.giForceFullFrames = 2
    },
    getMap: () => slots.getMapSys(),
    getPhone: () => slots.getPhoneOs(),
  }

  // The unified Game ↔ Studio App Shell (#1367, app-shell.ts): active by default (disable with `?appshell=0` or
  // `vw.appShell=0`). When booting straight into the game, adopt `'game'` and connect the Escape Settings Console's
  // Studio (`S`) keycap & Finish badge (`setSettingsNavigator`). Leaving for `/studio` suspends `frameLoop`
  // independently of Graphics Auto-detect, pauses SF audio beds, and releases SF world GPU/Wasm/worker memory.
  if (!fromColdStudio && !stageWorkbench && !embedded) {
    void installUnifiedShell(runtime).catch((e) => console.warn('app shell did not start', e))
  }

  if (LOCAL) {
    Object.assign(globalThis, {
      engine: {
        world, pose: camera.pose, gpu, input: controls, hud: over, march, view: camera.view,
        seen, off, first: camera.first,
        shaders: pipelines.shaders,
        pace: {
          status: paceStatus,
          reset: paceReset,
          resetWindow: paceProbe.resetStructuralWindow,
          structural: paceProbe.structuralSnapshot,
          hook: () => paceProbe.installStructuralHooks(),
          analyseStructural: paceProbe.analyseStructuralPace,
          extension: paceExtension,
        },
        get scale() { return graphics.scale },
        set scale(v: number) { graphics.scale = v; pacing.governor.pin(v) },
      },
    })
    syncEngineGlobals()
    void pipelines.nearPicture.then(async () => {
      if (camera.introAsked && !highwayTest(query) && !shell.joined) {
        // Stream the car and the pursuers behind the loader. The first
        // mounted frame releases it, with a fallback for a failed load.
        document.documentElement.dataset.bayRun = ''
        pipelines.releaseBehindLoader()
        const fallback = setTimeout(pipelines.finishLoading, 30_000)
        void pipelines.loaderDone.then(() => clearTimeout(fallback))
      } else if (camera.arrivalAsked) {
        // The arrival holds the loader until the game is playable (entry.ts `runArrival`): everything that waits for
        // the dissolve starts now, behind it, and every pipeline of this preset is compiled before the map is shown.
        loading.progress(0.86)
        pipelines.releaseBehindLoader()
        void behind('shaders', pipelines.warmActiveShadersBehindLoader({ maxMs: phone ? 30_000 : 20_000 }))
      } else {
        await pipelines.warmActiveShadersBehindLoader()
        pipelines.finishLoading()
      }
      // (After the loader is gone even when the arrival holds it: the offline cache is not needed to play.)
      void pipelines.loaderDone.then(() => new Promise((r) => setTimeout(r, 1000))).then(() => pwa.registerSw())
    })
  }

  if (PUBLIC_RELEASE) void Promise.all([pipelines.afterLoaderGone, camera.first?.entered]).then(() => {
    if (save.state === 'this-visit' && !deviceLoss?.isLost()) over.notice('This browser is blocking saves. Your progress will last for this visit.', 8000)
  })

  // Tier 2 post-picture split (#840): defer non-Frame-1 bundles past `nearPicture` / `afterNearPaint`.
  const deferTier2 = Boolean(
    LOCAL && !shell.eagerAll && !camera.deliveryAsked && !camera.introAsked && !camera.scenarioAsked
    && query.get('boards') !== 'edit' && !shell.joined && !query.has('realm') && !query.has('shared'),
  )
  void (async () => {
    if (deferTier2) await (camera.arrivalAsked ? pipelines.nearPicture : pipelines.afterNearPaint)
    const { bootTier2 } = await import('./main/tier2.ts')
    await bootTier2({
      query, canvas, laid, phone, podiumHost, stageWorkbench, headlessSession, flying, controls, over, pwa,
      report, post, deviceLoss: deviceLoss!, shell,
      get pipelines() { return pipelines },
      camera,
      get atmos() { return atmos },
      get localLights() { return localLights },
      graphics,
      get scene() { return sceneRenderer },
      get overlays() { return overlayRenderer },
      get frameLoop() { return frameLoop },
      get gpu() { return gpu },
      get device() { return device },
      get world() { return world },
      getGpuGeneration: () => gpuGeneration,
      waitForGpuReady: () => recoverReadyPromise,
      pluginDraws, seen, off, spoiled, tempo, started,
      getFlags: () => flags, setFlags: (v) => { flags = v },
      folkSeen, features, pacing, carplay, tireRubber, racingMix, engineFrame, probePixels,
      getPodiumActive: () => podiumActive, setPodiumActive: (active) => { podiumActive = active },
      slots,
    })
  })().catch((e: unknown) => {
    if (!deviceLoss?.isLost()) return handleBootFailure(e, { over, report, post, podiumHost })
  })

  return runtime
}

const COLD_STUDIO_PATH = /^\/studio(?:\/(?:podium|audio|finish|ui-kit))?\/?$/

async function main() {
  if (!PUBLIC_RELEASE && query.get('brickmap') === '1') { const { runBrickmapSpike } = await import('./brickmap-spike.ts'); await runBrickmapSpike({ canvas, query }); return }
  let store: Storage | null = null
  try { store = localStorage } catch { store = null }
  const shellOff = new URLSearchParams(location.search).get('appshell') === '0' || store?.getItem('vw.appShell') === '0'
  // Cold Studio boot (#1367): skip booting the SF world completely until the player starts the game.
  if (!stageWorkbench && !embedded && !shellOff && COLD_STUDIO_PATH.test(location.pathname)) {
    document.documentElement.setAttribute('data-vx-studio-active', '1')
    canvas.style.visibility = 'hidden'
    await installUnifiedShell(null)
    return
  }
  await bootGame(false)
}

main().catch((e: unknown) => {
  if (!deviceLoss?.isLost()) return handleBootFailure(e, { over, report, post, podiumHost })
})
