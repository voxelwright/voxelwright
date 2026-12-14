// Game composition root (#140, #840, #1506 Wave 3C):
// Inverts control so the game loads a validated `PlaceManifest` (`place.json`), constructs the
// place-agnostic `createEngine<GameServices>(config)` runtime, and registers typed lifecycle plugins
// (`boot`, `fixedUpdate`, `frame`, `render`, `teardown`) via `engine.use(...)`.
import type { GameRuntime } from '../../../../engine/page/app-shell-boot.ts'
import { DEVICE, TOUCH_ONLY } from '../../../../engine/page/bay.ts'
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
import { afterOpening, BAY_DAWN_HOUR, bindOpening, highwayTest, startOpening } from './intro/opening.ts'
import { createKeyGate } from '../../../../engine/page/key-gate.ts'
import { LOCAL, PUBLIC_RELEASE, realmQuery } from '../../../../engine/page/local.ts'
import type { Person } from '../../../../engine/page/people.ts'
import { passes as pluginPasses } from '../../../../engine/page/plugins.ts'
import type { PodiumHost } from '../../../../engine/page/podium.ts'
import { initPwa } from '../../../../engine/page/pwa.ts'
import { save } from '../../../../engine/page/save.ts'
import { STYLE_C } from '../../../../engine/page/style.ts'
import { createAppHsm, setActiveAppHsm } from '../../../../engine/runtime/app-hsm.ts'
import type { Engine, EngineContext, EnginePlugin } from '../../../../engine/runtime/create-engine.ts'
import { bootVoxelsWorldRuntime } from '../../src/runtime.ts'
import type { PlaceManifest } from '../../../../engine/runtime/place-manifest.ts'
import { createSimClock, setActiveSimClock } from '../../../../engine/runtime/sim-clock.ts'
import { createAtmosphere } from '../../../../engine/page/main/atmosphere.ts'
import { hasSupportedIntroScript } from './main/boot.ts'
import { createCompatHarness } from './main/compat-global.ts'
import { handleBootFailure } from './main/fail-card.ts'
import type { SeenTimestamps } from './main/frame-loop.ts'
import { createSceneRenderer } from './main/frame-scene.ts'
import { createLocalLights } from './main/local-lights.ts'
import { createGameServices, type GameServices } from './main/services.ts'
import { environment, reporter } from '../../../../engine/probe/tell.ts'
import { buildCoreGpuShellPlugin } from './main/gpu-shell-plugin.ts'
import { buildRenderPipelinesPlugin } from './main/pipelines-plugin.ts'
import { buildCameraEntryPlugin } from './main/camera-plugin.ts'
import { buildCompatHarnessPlugin } from './main/compat-plugin.ts'
import { buildAppShellPlugin } from './main/app-shell-plugin.ts'
import { createHwUiOwner } from './main/hw-ui-owner.ts'
import { createShaderProbeOwner } from './main/shader-probe-owner.ts'
import { wireGraphicsSettings } from './main/graphics-wiring.ts'
import { wireFrameLoop } from './main/frame-loop-wiring.ts'
import { wireOverlayRenderer } from './main/overlay-wiring.ts'
import { createGpuRecovery } from './main/gpu-recovery.ts'
import type { LoadGameplay } from './main/gameplay-loader.ts'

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

function buildRenderStackPlugin(): EnginePlugin<GameServices> {
  const probe = createShaderProbeOwner()
  const { mountHwUiIfWanted } = createHwUiOwner()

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

    wireGraphicsSettings(ctx, mountHwUiIfWanted)
    camSvc.onCanvasResize = () => { gpuSvc.graphics?.onViewportChanged() }

    const graphics = gpuSvc.graphics!
    const frameLoop = wireFrameLoop(ctx, { atmos, localLights, probe, nearLevels: pipelines.nearLevels })
    gpuSvc.frameLoop = frameLoop
    gpuSvc.overlayRenderer = wireOverlayRenderer(ctx, probe)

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
      getPendingShaderProbe: probe.pending,
      clearPendingShaderProbe: probe.clearPending,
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
      getShaderProbeGpu: probe.gpu,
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
      const { env, gpu: gpuSvc } = ctx.services

      gpuSvc.probePixels = (uvs) => probe.probePixels(gpuSvc, uvs)

      buildGpuRenderStack(ctx)
      mountHwUiIfWanted(ctx, { deferUntilNear: !env.stageWorkbench })
      gpuSvc.frameLoop!.start()

      gpuSvc.recoverGpu = createGpuRecovery({ ctx, probe, buildGpuRenderStack, mountHwUiIfWanted })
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
      probe.drop('Engine torn down')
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
  const solo = LOCAL && !fromColdStudio && !embedded
  const playOpening = !globalThis.VW_LANDING && (solo || query.get('intro') === '1') && hasSupportedIntroScript(place)
    && startOpening(query, save.get('intro'), !!save.get('visit'), PUBLIC_RELEASE)
  if (playOpening) query.set('intro', '1')
  else if (query.get('intro') === '1') query.delete('intro')
  const opening = bindOpening(save, playOpening && !highwayTest(query), () => location.replace(afterOpening(location.href)))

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
      opening,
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
        .use(buildCameraEntryPlugin(() => earlyExplored))
        .use(buildRenderStackPlugin())
        .use(buildPlaceRuntimePlugin())
        .use(buildCompatHarnessPlugin())
        .use(buildAppShellPlugin(loadGameplay, installUnifiedShell))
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

/** The host supplies its gameplay modules. Keep them off the first-frame path, including on cold Studio boot. */
export function startGame(load: LoadGameplay) {
  main(load).catch((e: unknown) => {
    if (!activeServices?.gpu.deviceLoss?.isLost()) return handleBootFailure(e, { over, report, post, podiumHost })
  })
}

export { activeEngine }
