// Boot P0 Honest 'Ready Before Camera Handoff' gate wiring extracted from `tier2.ts` (#1611, #1883).
import type { AvatarController } from '../../../../../engine/page/avatar-api.ts'
import { STREAM, warm } from '../../../../../engine/page/bay.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import { M } from '../../../../../engine/page/main/types.ts'
import type { People } from '../../../../../engine/page/people.ts'
import { isWebKit } from '../../../../../engine/page/pipeline-registry.ts'
import { RoadGraphStreamPredictor } from '../../../../../engine/page/road-stream.ts'
import type { EngineContext } from '../../../../../engine/runtime/create-engine.ts'
import { collectPeopleFromProviders, INITIAL_PRELOAD_SLOW_LINK_MAX_MS } from '../../../../../kits/characters/initial-preload.ts'
import { highwayTest } from '../intro/opening.ts'
import { createBootGate, DEFAULT_HIDDEN_WARMUP_FRAMES, DEFAULT_SPAWN_RADIUS_M, type BootGateController, type ShaderWarmupProvider } from './boot-gate.ts'
import { hasSupportedIntroScript } from './boot.ts'
import { firstUseWarmupProviders } from './first-use-warmup.ts'
import type { LocalRealmUiController } from './local-ui.ts'
import type { createMapNav } from './map-nav.ts'
import type { MoverBridge } from './physics-bridge.ts'
import type { PlayFeaturesController } from './play-features.ts'
import type { GameServices } from './services.ts'
import type { StreetKeptController } from './street-kept.ts'

export interface Tier2BootGateDeps {
  readonly ctx: EngineContext<GameServices>
  readonly bootGen: number
  readonly honestBoot: boolean
  readonly phone: boolean
  readonly stageWorkbench: boolean
  readonly query: URLSearchParams
  readonly off: ReadonlySet<string>
  readonly introAsked: boolean
  readonly arrivalAsked: boolean
  readonly garagesWanted: boolean
  readonly far: MoverBridge['far']
  readonly joined: GameServices['gpu']['shell'] extends infer S ? S extends { readonly joined: infer J } ? J : never : never
  readonly getArrivalGoalCells: () => readonly [number, number, number] | null
  readonly getHandoffRequested: () => boolean
  readonly finishLoadingWithGate: () => void
  readonly huskWarmPromise: Promise<boolean>
  readonly moverBridge: MoverBridge
  readonly mapNav: ReturnType<typeof createMapNav>
  readonly streetKept: StreetKeptController
  readonly localUi: LocalRealmUiController | null
  readonly playFeat: PlayFeaturesController | null
  readonly avatar: AvatarController
  readonly folk: People
  readonly getSoloSimTime: () => number
}

export interface Tier2BootGateHandle {
  readonly bootGate: BootGateController
  readonly spawnRadiusM: number
  readonly done: Promise<unknown>
}

export function wireTier2BootGate(deps: Tier2BootGateDeps): Tier2BootGateHandle {
  const {
    ctx, bootGen, honestBoot, phone, stageWorkbench, query, off, introAsked, arrivalAsked,
    garagesWanted, far, joined, getArrivalGoalCells, getHandoffRequested, finishLoadingWithGate,
    huskWarmPromise, moverBridge, mapNav, streetKept, localUi, playFeat, avatar, folk, getSoloSimTime,
  } = deps
  const { gpu: gpuSvc, camera: camSvc, compat } = ctx.services
  const deviceLoss = gpuSvc.deviceLoss!
  const shell = gpuSvc.shell!
  const pipelines = gpuSvc.pipelines!
  const camera = camSvc.controller!
  const graphics = gpuSvc.graphics!
  const gpu = gpuSvc.gpu!
  const device = gpuSvc.device!
  const world = gpuSvc.world!
  const { pose } = camera
  const { getInner, nearMain } = shell

  const spawnRadiusParam = Number(query.get('boot_radius_m'))
  const spawnRadiusM = Number.isFinite(spawnRadiusParam) && spawnRadiusParam >= 100
    ? Math.min(600, spawnRadiusParam)
    : phone ? 180 : DEFAULT_SPAWN_RADIUS_M
  const isIntroAct = introAsked && !highwayTest(query) && !joined && garagesWanted && !far && hasSupportedIntroScript(ctx.place)
  const getSpawnCenterCells = (): readonly [number, number, number] => {
    if (camera.ahead) return camera.ahead
    const arrivalGoal = getArrivalGoalCells()
    if (arrivalGoal) return arrivalGoal
    return [Math.round(pose.x * M), Math.round(pose.y * M), Math.round(pose.z * M)]
  }
  const getRunwayCorridor = () => {
    if (!introAsked || !shell.introRunwayDir) return null
    const center = getSpawnCenterCells()
    const [dx, dz] = shell.introRunwayDir
    const runwayCells = 300 * M
    return {
      to: [center[0] + dx * runwayCells, center[2] + dz * runwayCells] as const,
      halfWidthCells: 60 * M,
    }
  }
  const getRunwayVelocity = (): readonly [number, number] | undefined => {
    if (!introAsked || !shell.introRunwayDir) return undefined
    const [dx, dz] = shell.introRunwayDir
    return [dx * 300, dz * 300]
  }
  const bootGate = createBootGate({
    enabled: honestBoot,
    spawnRadiusM,
    hiddenWarmupFrames: DEFAULT_HIDDEN_WARMUP_FRAMES,
    getSpawnCenterCells,
    getRunwayCorridor,
    getRunwayVelocity,
    checkWorldSectors: (center, radiusCells, corridor) => {
      const liveWorld = gpuSvc.world ?? world
      return liveWorld.spawnRadiusProgress(center, radiusCells, undefined, corridor)
    },
    isSurveyReady: () => camera.mainSurveyReady,
    ensureMainTiles: async (x, z, vel) => {
      if (!STREAM) return true
      const nearby = nearMain(getInner(), Math.round(x), Math.round(z), vel)
      if (!vel) return nearby
      const hint = new RoadGraphStreamPredictor().predict(mapNav.mapSys?.data ?? null, {
        x: x / M, z: z / M, vx: vel[0] / M, vz: vel[1] / M, lookX: vel[0] / 300, lookZ: vel[1] / 300,
        steer: 0, brake: 0, handbrake: false, yawRate: 0,
      })
      const [ok] = await Promise.all([nearby, warm(x, z, 1100, vel, hint)])
      return ok
    },
    ensureFurniture: () => pipelines.ensureFurniture().then(() => true, () => false),
    ensureMoverCollision: (x, z, vel) => moverBridge.waitMoverCollision(x, z, vel, phone ? 30_000 : 20_000),
    awaitHuskWarm: () => huskWarmPromise,
    ensureStreetReady: (x, z) => streetKept.ensureStreetReady(x, z),
    ensureKeptCars: LOCAL?.kept?.length && !far
      ? () => streetKept.ensureKeptReady()
      : undefined,
    ensureCharactersReady: !stageWorkbench && avatar.ensureInitialReady
      ? () => avatar.ensureInitialReady!({
          timeoutMs: phone ? 30_000 : 20_000,
          collectNearbyPeople: () => {
            const baseView = camera.view()
            const center = getSpawnCenterCells()
            const spawnView = camera.ahead
              ? { ...baseView, eye: [center[0], center[1], center[2]] as const }
              : baseView
            return {
              people: collectPeopleFromProviders(folk.from, spawnView, getSoloSimTime()),
              eye: spawnView.eye,
              forward: spawnView.forward,
            }
          },
        })
      : undefined,
    awaitUiReady: () => localUi ? localUi.uiReady : Promise.resolve({ realmUi: false, playHud: false }),
    soundEnabled: pipelines.soundEnabled,
    awaitAudioReady: () => pipelines.startSound().then((h) => Boolean(h), () => false),
    warmBootAndFirst5mShaders: (opts) => pipelines.warmActiveShadersBehindLoader({ ...opts, includeFirst5m: true }),
    getShaderStatus: () => pipelines.shaders,
    runHiddenWarmupFrames: (count) => (gpuSvc.frameLoop ? gpuSvc.frameLoop.runHiddenWarmupFrames(count) : Promise.resolve(0)),
    waitGpuWorkDone: () => (gpuSvc.device?.queue.onSubmittedWorkDone?.().then(() => undefined, () => undefined) ?? Promise.resolve()),
    markPipelinesReadyFinal: () => pipelines.markShadersReadyFinal(),
    loader: {
      step: (s) => loading.step(s, s === 'shaders' ? (arrivalAsked ? 'Opening the city map' : 'Opening the street view') : undefined),
      stageProgress: (...args) => loading.stageProgress?.(...args),
    },
    isStopped: () => deviceLoss.isLost() || gpuSvc.gpuGeneration !== bootGen || ctx.signal.aborted,
    stageTimeoutMs: phone ? 45_000 : 30_000,
    // A cold 25 Mbps load can transfer 170 MB alongside the initial survey and required tiles.
    worldTimeoutMs: STREAM ? 90_000 : undefined,
    // Healthy 1.6–4 Mbps links extend progress-aware character preload up to 120 s while true stalls stay bounded at 20–30 s (#3286).
    charactersTimeoutMs: INITIAL_PRELOAD_SLOW_LINK_MAX_MS + 15_000,
    // The boot march is made before this gate starts, so the city can be drawn: a slow driver finishes behind play.
    canDrawWithoutShaders: () => true,
    // Safari compiles a pipeline at its first draw and freezes for it, so a Mac waits longer for its variants behind the loader.
    shaderTimeoutMs: isWebKit() && !phone ? 90_000 : undefined,
  })
  gpuSvc.bootGate = bootGate
  if (honestBoot && !phone) {
    // Warm neighborhood + walk-in storefront sign pipelines during Stage 3 via the modular ShaderWarmupProvider hook (#1611, #1610).
    // Desktop only: it also builds the neighbourhood's sign pass and the play features, which a phone makes after the loader to keep
    // its boot memory lean. The sign pipelines themselves are compiled for phones too, by `first-use-storefront-signs` below (#1878).
    bootGate.registerShaderProvider({
      id: 'tier2-storefront-signs',
      phases: ['first5m'],
      async warm() {
        await streetKept.neighborhoodReady
        await playFeat?.ensurePlayFeatures()
        await playFeat?.walkIn?.warm?.()
      },
    })
  }
  if (honestBoot) {
    // The pipelines a first storefront, car normal map or destruction would compile in play, made behind the loader on every device (#1878).
    for (const provider of firstUseWarmupProviders({
      device,
      format: gpu.sceneFormat,
      query,
      off,
      phone,
      gi: Boolean(shell.hasCompute && shell.giParam !== '0' && (pipelines.giOverride ?? graphics.activeSpec.gi)),
    })) {
      bootGate.registerShaderProvider(provider)
    }
  }
  compat.define({
    get bootGate() { return gpuSvc.bootGate?.snapshot() ?? null },
    registerShaderProvider: (provider: ShaderWarmupProvider) =>
      gpuSvc.bootGate ? gpuSvc.bootGate.registerShaderProvider(provider) : pipelines.registerWarmupProvider(provider),
  })
  const done: Promise<unknown> = honestBoot
    ? bootGate.run().then((snap) => {
        if (snap.ready && (getHandoffRequested() || (!arrivalAsked && !isIntroAct)) && !ctx.signal.aborted && !deviceLoss.isLost()) {
          finishLoadingWithGate()
        }
        return snap
      })
    : Promise.resolve()
  return { bootGate, spawnRadiusM, done }
}
