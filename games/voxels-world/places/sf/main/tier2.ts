// Tier 2 post-picture composition root (#840): loaded dynamically after initial world frame / paint
// so gameplay, vehicles, spells, combat, UI panels, streaming residents, telemetry, racing, Studio,
// and portal/flight modules stay completely off the Frame 1 bundle & critical path.
import type { PlayerHealth, PlayerDeath } from '../../../../../engine/page/damage-events.ts'
import type { EngineContext } from '../../../../../engine/runtime/create-engine.ts'
import { behind, STALL_MS } from './behind-loader.ts'
import {
  fleetLod2Info, fleetLod2Ready, huskCandidate, huskCarsParam, huskPackUrls, huskStreet, huskStreetModels, huskVariantFor,
  setHuskStreet, whenFleetLod2Ready,
} from '../../../../../engine/page/husk-car.ts'
import { createHuskResidency, NEED_SUMMONED } from '../../../../../engine/page/husk-residency.ts'
import type { AvatarController, AvatarControllerDeps } from '../../../../../engine/page/avatar-api.ts'
import { SF_PLAYER_SKIN } from '../../../../../engine/page/sf-resident-roster.ts'
import { createWalkBack } from '../../../../../engine/page/ragdoll-bridge.ts'
import { RoadGraphStreamPredictor } from '../../../../../engine/page/road-stream.ts'
import { ON as BAY_ON, STREAM, WORLD, warm } from '../../../../../engine/page/bay.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { RacingMixFeature, RacingMixInit } from '../../../../../engine/page/features/racing-mix.ts'
import type { TireRubberFeature, TireRubberInit } from '../../../../../engine/page/features/tire-rubber.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import { materials, palette, type View } from '../../../../../engine/page/march.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { People, Person } from '../../../../../engine/page/people.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Shock } from '../../../../../engine/page/residents.ts'
import type { StudioExtension } from '../../../../../engine/page/studio/types.ts'
import { directOf, moonFor } from '../../../../../engine/page/main/atmosphere.ts'
import { createBootGate, DEFAULT_HIDDEN_WARMUP_FRAMES, DEFAULT_SPAWN_RADIUS_M, type BootGateController, type ShaderWarmupProvider } from './boot-gate.ts'
import { hasSupportedIntroScript } from './boot.ts'
import { goal as homecomingGoal } from '../../../../../engine/page/homecoming.ts'
import { save } from '../../../../../engine/page/save.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { highwayTest } from '../intro/opening.ts'
import { createCombatAndSpells, type CombatSpellsController } from './combat-spells.ts'
import { createLivingWiring } from './living-wiring.ts'
import { createCarEntryRuntime, type CarEntryRuntime } from './car-entry-runtime.ts'
import { createLocalRealmUi, type LocalRealmUiController } from './local-ui.ts'
import { createMapNav } from './map-nav.ts'
import { createMoverBridge, createPersonShadow } from './physics-bridge.ts'
import { runPacedSlices, secondarySliceDelayMs } from './pipelines.ts'
import { firstUseWarmupProviders } from './first-use-warmup.ts'
import { createPlayFeatures, type PlayFeaturesController } from './play-features.ts'
import { createRecovery, stageRecoveryGround } from './recovery.ts'
import { gameLaunches } from '../../../../../engine/page/pwa-play.ts'
import { getActiveAppHsm } from '../../../../../engine/runtime/app-hsm.ts'
import { initRacingBoot, type RacingBootDeps, type RacingBootHandle } from './racing-boot.ts'
import { bootPortalAndFlight, createRealmsAndMaking } from './realms-making.ts'
import type { GameServices } from './services.ts'
import { createSmoother } from './smoother.ts'
import { createStreetAndKept, type StreetKeptController } from './street-kept.ts'
import { bootWorkbenchAndStudio } from './stage-boot.ts'
import { createTelemetrySystem } from './telemetry.ts'
import { EXPERIMENTAL_NAMES, createToolsAndApi } from './tools-api.ts'
import { paceExtension, paceProbe, paceReset, paceStatus } from '../../../../../engine/page/pace-probe.ts'
import { M } from '../../../../../engine/page/main/types.ts'

declare global {
  var VW_LANDING: boolean | undefined
}

export interface Gameplay {
  PlayerHealth: new (onDeath: (death: PlayerDeath) => void, blocked: () => boolean) => PlayerHealth
  createAvatarController(options: AvatarControllerDeps): AvatarController
  living: import('./living-wiring.ts').LivingWiringDeps['living']
  loadStreet: import('./street-kept.ts').StreetKeptDeps['loadStreet']
  loadCombat: import('./combat-spells.ts').CombatSpellsDeps['loadCombat']
  almanac: import('../../../../../engine/page/sky-api.ts').Almanac
}

/** Boots Tier 2 deferred imports, physics/mover workers, living things, tools, local UI, racing, Studio, portal, and flight via `EngineContext<GameServices>` (#840, #1506). */
export async function bootTier2(ctx: EngineContext<GameServices>, gameplay: Gameplay): Promise<void> {
  const { PlayerHealth, createAvatarController, living } = gameplay
  const { env, gpu: gpuSvc, camera: camSvc, sim, worldUi, compat } = ctx.services
  await gpuSvc.recoverReadyPromise
  if (ctx.signal.aborted) return
  const bootGen = gpuSvc.gpuGeneration
  const {
    query, canvas, laid, phone, podiumHost, stageWorkbench, flying, controls, over, pwa,
    report, post, pluginDraws, seen, off, spoiled, tempo, folkSeen,
    features, carplay, tireRubber, racingMix, engineFrame,
  } = env
  const pacing = env.pacing!
  const deviceLoss = gpuSvc.deviceLoss!
  const shell = gpuSvc.shell!
  const pipelines = gpuSvc.pipelines!
  const camera = camSvc.controller!
  const atmos = gpuSvc.atmos!
  const localLights = gpuSvc.localLights!
  const graphics = gpuSvc.graphics!
  const frameLoop = gpuSvc.frameLoop!
  const gpu = gpuSvc.gpu!
  const device = gpuSvc.device!
  const world = gpuSvc.world!
  const probePixels = gpuSvc.probePixels!
  const getFlags = () => env.flags
  const setFlags = (v: number) => { env.flags = v }
  const getPodiumActive = () => env.podiumActive
  const setPodiumActive = (active: boolean) => {
    env.podiumActive = active
    if (active && pipelines.heroRenderer?.warmMode) {
      void pipelines.heroRenderer.warmMode({
        velocityMode: 'colour',
        mirrored: true,
        detailAtlas: pipelines.heroSurfaceMaskOn && !phone && graphics.activeSpec.heroSurface === 'full',
      })
    }
  }

  const {
    core, getInner, swapInner, grid, merge, nearMain, applyMainBudget,
    MAIN_BUDGET, MOVER_BUDGET, joined, agreed, farAsked, directLL, budgetTier,
    deferPass, eagerAll, eagerFog,
  } = shell
  const hasCompute = typeof device.createComputePipelineAsync === 'function'
  const { march, blit, farModel, released, nearLevels } = pipelines
  const { pose, street, first, own, scenarioAsked, deliveryAsked, introAsked, garagesWanted, arrivalAsked } = camera

  loading.arrivalEstimate?.(arrivalAsked ? STALL_MS : 0)

  const simClock = ctx.clock
  const folkClock = { now: () => simClock.now() }
  const shocks: Shock[] = []
  const cuts: { at: [number, number, number]; radius: number }[] = []
  const takenOff = new Set<number>()
  const shotFolkSeeds = new Set<number>()
  let playerSiren: { at: readonly [number, number, number]; intensity: number; yelp: boolean } | null = null
  const studioWaiting: StudioExtension[] = []
  const registerStudio = (ext: StudioExtension) => {
    if (worldUi.studio) return worldUi.studio.registerExtension(ext)
    studioWaiting.push(ext)
  }

  let combatSpells: CombatSpellsController | null = null
  let streetKept: StreetKeptController | null = null
  let playFeat: PlayFeaturesController | null = null
  let recovery: ReturnType<typeof createRecovery> | null = null
  let localUi: LocalRealmUiController | null = null
  let racingBoot: RacingBootHandle | null = null
  let avatarCtrl: ReturnType<typeof createAvatarController> | null = null

  const policeOutcome = () => playFeat?.police?.phase === 'busted'
  const recoveryBusy = () => Boolean(recovery?.busy || recovery?.facilityPending)
  const racingNow = () => alive.race.keep || (racingBoot?.racing?.state ?? 'idle') !== 'idle'
  let carEntry: CarEntryRuntime | null = null
  const playerHealth = new PlayerHealth((death) => {
    carEntry?.cancel('player_down')
    // (The weapon wheel goes as it was on a death, and the world's pace with it, #1330.)
    localUi?.playedHud?.choose(false)
    recovery?.onDeath(death)
    playFeat?.interiors?.exit()
  }, () => !recovery || recoveryBusy() || policeOutcome() || racingNow() || getPodiumActive() ||
    worldUi.resetInProgress || !(first?.engaged ?? true) || (far !== null && !far.live))

  const EMPTY_PEOPLE: readonly Person[] = []
  // People walk back to their place on the street after a ragdoll lets go far from it (#1059).
  const walkBack = createWalkBack()
  const observeNpcFolk = (src: (v: View, s: number) => readonly Person[], outdoorOnly = false) => {
    // Reusable scratch output array + per-seed patched Person pool: avoids `list.map(p => ({ ...p }))` every frame
    // once any NPC has been shot (`shotFolkSeeds.size > 0`), returning `list` untouched when nothing in it changes (#1491).
    const out: Person[] = []
    const patched = new Map<number, Person>()
    return (v: View, s: number): readonly Person[] => {
      if (outdoorOnly && playFeat?.interiors?.active) return EMPTY_PEOPLE
      const list = src(v, s)
      playFeat?.social?.observeLocal(list)
      for (let i = 0; i < list.length; i++) {
        const p = list[i]
        if (outdoorOnly) playFeat?.roam?.speak(p)
        if (p.inCar) folkSeen.delete(p.seed)
        else folkSeen.set(p.seed, p)
      }
      const r = pipelines.ragdolls
      const limpSize = combatSpells?.limp.size ?? 0
      if (!r || (!limpSize && !r.activeCount && !shotFolkSeeds.size && !walkBack.active)) {
        if (patched.size) patched.clear()
        return list
      }
      let dirty = false
      for (let i = 0; i < list.length; i++) {
        const p = list[i]
        let next: Person = p
        if (!p.inCar) {
          const ragdollPose = r.poseFor(p.seed)
          const shot = shotFolkSeeds.has(p.seed)
          const walked = walkBack.step(p, ragdollPose, s)
          if (walked !== p) {
            folkSeen.set(p.seed, walked)
            next = walked
          } else if (ragdollPose || (shot && (p.filming || p.says !== undefined))) {
            let w = patched.get(p.seed)
            if (!w) {
              w = { ...p, ragdollPose: undefined, filming: 0, says: undefined }
              patched.set(p.seed, w)
            } else {
              for (const k in w) {
                if (!(k in p) && k !== 'ragdollPose' && k !== 'filming' && k !== 'says') {
                  ;(w as unknown as Record<string, unknown>)[k] = undefined
                }
              }
              Object.assign(w, p)
            }
            w.ragdollPose = ragdollPose
            ;(w as { filming?: number }).filming = 0
            ;(w as { says?: string }).says = undefined
            next = w
          }
        }
        if (next !== p) {
          if (!dirty) {
            dirty = true
            for (let j = 0; j < i; j++) out[j] = list[j]
          }
          out[i] = next
        } else if (dirty) {
          out[i] = p
        }
      }
      if (patched.size > 64) {
        for (const seed of patched.keys()) {
          if (!shotFolkSeeds.has(seed) && !r.poseFor(seed)) patched.delete(seed)
        }
      }
      if (!dirty) return list
      out.length = list.length
      return out
    }
  }
  const lively = !!LOCAL?.street && query.get('street') !== '0'
  const jumped = () => combatSpells?.cleave?.clear()
  const jumpEye = (to: Partial<Pose>) => { combatSpells?.cleave?.clear(); Object.assign(pose, to) }

  // 1. Deferred module imports (overlay GPU passes, physics/living/crafting/arrival helpers).
  const [
    { crumbs }, { engineOut, engineVent, engineVentRest, puffs }, { flowing }, { under }, { tracks },
    { detailImage, pieces }, { fog }, { people, townsfolk }, { wand }, { drawsWheels, rollsOnCarWheels, wheels },
    { RagdollLiveController, raycastFolkBones, resolveShotImpact }, { BONE, RAGDOLL_MODE },
    { traceWorldRay }, { strikePedestrians }, { realms },
    { adoptFineCarLook, car, FINE_CAR_SPEC, fineCar, setFineCarLoader, wornLooks }, { stunts },
    { behindAt, person, jumpSpeedOf }, { shots }, { ball, boxes: boxEdit, clusterBoxes, fineRows, rows, splitWideRemovals, stream },
    { NAMED }, { restedRows, rowsOf, thing }, { lent, sharedLent }, { presence, seedOf }, { rehireDelay },
    { createToldScratch, extrapolatePose, read, readInto }, { hands }, { before: beforeEye, block, inHand: carried },
    { making }, { kept }, { signs }, { gather }, { things }, { asker, later }, { GT_COUPE },
    { carColors, carModels, createCarSummon, defaultCar }, { fleetModels, meshFleet }, { footing },
    { refitLook }, { introPlant }, { coatOf, paintName }, { forgetPlace, introAddress, remember, replayIntro },
  ] = await Promise.all([
    import('../../../../../engine/page/crumbs.ts'), import('../../../../../engine/page/puffs.ts'), import('../../../../../engine/page/water.ts'), import('../../../../../engine/page/under.ts'), import('../../../../../engine/page/tracks.ts'),
    import('../../../../../engine/page/pieces.ts'), import('../../../../../engine/page/fog.ts'), import('../../../../../engine/page/people.ts'), import('../../../../../engine/page/wand.ts'), import('../../../../../engine/page/wheels.ts'),
    import('../../../../../engine/page/ragdoll-live.ts'), import('../../../../../engine/page/ragdoll-bridge.ts'), import('../../../../../engine/page/ray-hit.ts'), import('../../../../../engine/page/vehicle-pedestrian.ts'),
    import('../../../../../engine/page/realms.ts'), import('../../../../../engine/page/living.ts'), import('../../../../../engine/page/stunts.ts'), import('../../../../../engine/page/person.ts'), import('../../../../../engine/page/shots.ts'),
    import('../../../../../engine/page/edits.ts'), import('../../../../../engine/page/moves.ts'), import('../../../../../engine/page/fine.ts'), import('../../../../../engine/page/lent.ts'), import('../../../../../engine/page/presence.ts'),
    import('../../../../../engine/page/worker-recovery.ts'), import('../../../../../engine/page/told.ts'), import('../../../../../engine/page/hands.ts'), import('../../../../../engine/page/held.ts'), import('../../../../../engine/page/making.ts'),
    import('../../../../../engine/page/kept.ts'), import('../../../../../engine/page/signs.ts'), import('../../../../../engine/page/gather.ts'), import('../../../../../engine/page/things.ts'), import('../../../../../engine/page/ask.ts'),
    import('../../../../../engine/page/car-sculpt.ts'), import('../../../../../engine/page/summon.ts'), import('../../../../../engine/page/valet-models.ts'), import('../../../../../engine/page/arrival.ts'),
    import('../../../../../engine/page/refit-look.ts'), import('../intro/plant.ts'), import('../../../../../engine/page/paint.ts'), import('../../../../../engine/page/remember.ts'),
  ])
  if (gpuSvc.gpuGeneration !== bootGen) {
    await gpuSvc.recoverReadyPromise
    return bootTier2(ctx, gameplay)
  }

  // 2. Instantiate deferred overlay GPU passes & push them back onto `pipelines` refs.
  const [debris, smoke, water, shade, roadTracks, falling, marine, folk, staff, carWheels] = await Promise.all([
    pipelines.debris ? Promise.resolve(pipelines.debris) : crumbs(device, gpu.sceneFormat, deferPass),
    pipelines.smoke ? Promise.resolve(pipelines.smoke) : puffs(device, gpu.sceneFormat, undefined, deferPass),
    pipelines.water ? Promise.resolve(pipelines.water) : flowing(device, gpu.sceneFormat, undefined, deferPass),
    pipelines.shade ? Promise.resolve(pipelines.shade) : under(device, gpu.sceneFormat, deferPass),
    pipelines.roadTracks ? Promise.resolve(pipelines.roadTracks) : tracks(device, gpu.sceneFormat, deferPass),
    pipelines.falling ? Promise.resolve(pipelines.falling) : pieces(device, gpu.sceneFormat, march, deferPass),
    pipelines.marine ? Promise.resolve(pipelines.marine) : fog(device, gpu.sceneFormat, march, { defer: !eagerFog }),
    pipelines.folk ? Promise.resolve(pipelines.folk) : people(device, gpu.sceneFormat, march, deferPass),
    pipelines.staff ? Promise.resolve(pipelines.staff) : wand(device, gpu.sceneFormat, march, core, controls, over, deferPass),
    pipelines.carWheels ? Promise.resolve(pipelines.carWheels) : wheels(device, gpu.sceneFormat, march.localLights.buffer, march.tubeLights.buffer, { ...deferPass, world: () => ({ globals: march.globals, sunMap: march.sun.all }) }),
  ])
  if (gpuSvc.gpuGeneration !== bootGen) {
    for (const p of [debris, smoke, water, shade, roadTracks, falling, marine, folk, staff, carWheels]) {
      try { (p as { destroy?: () => void })?.destroy?.() } catch { /* old device already lost */ }
    }
    await gpuSvc.recoverReadyPromise
    return bootTier2(ctx, gameplay)
  }
  Object.assign(pipelines, { debris, smoke, water, shade, roadTracks, falling, marine, folk, staff, carWheels })
  if (!stageWorkbench && !globalThis.VW_LANDING && query.get('shader_warm') !== '0') {
    pipelines.setTier2OverlaysWarm(Promise.allSettled([
      debris.warm?.(),
      smoke.warm?.(),
      water.warm?.(),
      shade.warm?.(),
      roadTracks.warm?.(),
      falling.warm?.(),
      marine.warm?.(),
      folk.warm?.(),
      staff.warm?.(),
      carWheels.warm?.(),
    ]))
  } else {
    pipelines.setTier2OverlaysWarm(Promise.resolve())
  }

  debris.steam = (at, amount) => smoke.steam(at, amount)
  pipelines.bindSmokeSolidSampler(smoke)
  smoke.smokeGain = march.knobs.values.smokeGain
  smoke.flameGain = march.knobs.values.flameGain
  const sunNow: readonly [number, number, number] = [atmos.shown.sun[0], atmos.shown.sun[1], atmos.shown.sun[2]]
  smoke.light(sunNow, atmos.shown.day)
  debris.light(sunNow, atmos.shown.day, atmos.shown.direct)
  water.light(sunNow, atmos.shown.day)
  carWheels.light(sunNow, atmos.shown.day, atmos.shown.direct)

  // Preloaded LOD2/LOD3 polygon fleet + optional HSK1 full-pack streaming (#961, #1612):
  // Every car archetype gets a lightweight (~1.5 MB total) LOD2/LOD3 polygon mesh uploaded at boot so
  // zero voxel cars ever render from frame 0, during HSK1/HMS1 loading, or under phone memory pressure.
  // Any configured HSK1 packs (`?huskCar=`, `?huskCars=`, `HUSK_STREET_MODELS`, or `LOCAL.husk`) stream
  // on top and upgrade seamlessly to LOD0/LOD1 up close.
  const huskVariant = huskVariantFor(query, phone, budgetTier)
  const huskModels = huskStreetModels(query, undefined, LOCAL?.husk, huskVariant)
  const candidate = huskCandidate(location.href)
  if (candidate) {
    const i = huskModels.findIndex(m => m.id === candidate.id)
    if (i >= 0) huskModels.splice(i, 1)
    huskModels.unshift({ id: candidate.id, pack: candidate.name, enabled: true })
  }
  const honestBoot = Boolean(LOCAL && !globalThis.VW_LANDING && !stageWorkbench && !getPodiumActive())
  compat.attach({
    fleetLod2Ready,
    fleetLod2Info,
    whenFleetLod2Ready,
  })
  let resolveHuskWarm!: (ok: boolean) => void
  const huskWarmPromise = new Promise<boolean>((resolve) => { resolveHuskWarm = resolve })
  // Once at boot, and again on the device that replaces a lost one: the street pass and what it holds go with the old one.
  const bootHuskStreet = (device: GPUDevice, sceneFormat: GPUTextureFormat) => {
    const gen = gpuSvc.gpuGeneration
    const stale = () => gpuSvc.gpuGeneration !== gen || ctx.signal.aborted
    // A lazy chunk of its own in the SF bundle: fetched only here.
    void import('../../../../../engine/page/husk-street.ts').then(async (m) => {
      if (stale()) { resolveHuskWarm(false); return }
      const hs = m.createHuskStreet(device, huskModels.map((x) => x.id), { variant: huskVariant })
      // Pre-warm husk render + shadow pipelines asynchronously BEFORE uploading fleet buffers or publishing `hs`
      // so a failed warm or generation change unloads cleanly without leaving stale fleet readiness (#961, #1796).
      try {
        await hs.warm(sceneFormat)
      } catch (warmErr) {
        hs.unload()
        throw warmErr
      }
      if (stale()) {
        hs.unload()
        resolveHuskWarm(false)
        return
      }
      // Preload the tiny LOD2/LOD3 polygon fleet (~1.5 MB GPU, <5 ms upload) so frame 0 renders
      // clean shaded polygon cars and `#1611` can gate loader dismiss on `whenFleetLod2Ready()`.
      const fleetInfo = hs.preloadFleetLod2()
      setHuskStreet(hs)
      resolveHuskWarm(true)
      const loads: Record<string, Awaited<ReturnType<typeof hs.loadModel>>> = {}
      compat.attach({ huskStreet: () => ({ ...hs.stats(), load: loads[huskModels[0]?.id ?? ''] ?? Object.values(loads)[0] ?? null, loads, fleetLod2: fleetInfo }) })
      if (!huskModels.length) return
      // `huskLoad` says when loading began and when every loaded model's last level was ready (the play gate's
      // load-window check, #961). `?huskHold=1` holds the load until `engine.huskGo()`, for a quiet, warm scene.
      // `damaged` is exposed as an enumerable getter so `{ ...engine.huskLoad }` forwards it to `judgeHuskLoad`.
      const stamps: {
        startedAt: number | null
        readyAt: number | null
        error: string | null
        variant: string
        readonly damaged: number
        models: Record<string, { startedAt: number | null; readyAt: number | null; error: string | null; bytes: number; gpuBytes: number; variant: string; url: string }>
      } = {
        startedAt: null, readyAt: null, error: null, variant: huskVariant,
        get damaged() { return hs.stats().damaged },
        models: {},
      }
      compat.attach({ huskLoad: stamps })
      if (query.get('huskHold') === '1') await new Promise<void>((go) => { compat.attach({ huskGo: () => go() }) })
      stamps.startedAt = performance.now()
      // Packs load by need, nearest first, and the far ones make room (husk-residency.ts). The whole fleet would take
      // over a gigabyte. Models named in the URL are always wanted, so a check sees the car it asked for.
      const named = huskCarsParam(query).concat(candidate ? [candidate.id] : [])
      const urls = new Map(huskModels.map((m) => [m.id, candidate?.id === m.id ? [candidate.pack(huskVariant)] : huskPackUrls(m.pack ?? m.id, huskVariant, location.href)] as const))
      const loadStarted = new Map<string, number>()
      const residency = createHuskResidency({
        host: {
          loadModel: (id, from) => { loadStarted.set(id, performance.now()); return hs.loadModel(id, from) },
          demoteToLod2: (id) => { delete loads[id]; delete stamps.models[id]; return hs.demoteToLod2(id) },
          whenModelReady: (id) => hs.whenModelReady(id),
        },
        urls, variant: huskVariant,
        demand(out) {
          const eye = camera.view().eye
          streetKept?.streetLife?.huskNeeds(eye, out)
          livingWiring?.alive.huskNeeds(eye, out)
          for (const id of named) out.set(id, Math.min(out.get(id) ?? Infinity, NEED_SUMMONED))
        },
        onLoaded(id, result) {
          const load = result as Awaited<ReturnType<typeof hs.loadModel>>
          loads[id] = load
          const rec = { startedAt: loadStarted.get(id) ?? performance.now(), readyAt: null as number | null, error: null as string | null, bytes: load.bytes, gpuBytes: load.gpuBytes, variant: load.variant, url: load.url }
          stamps.models[id] = rec
          // A failed upload drops the model and comes to `onFailed`.
          hs.whenModelReady(id).then(() => { rec.readyAt = performance.now() }, () => {})
        },
        onFailed(id, e) {
          if (stale()) return
          const msg = e instanceof Error ? e.message : String(e)
          if (!stamps.error) stamps.error = `${id}: ${msg}`
          console.warn(`huskCar(${id}): ${msg}`)
        },
      })
      compat.attach({ huskResidency: () => ({ resident: [...residency.resident], loading: residency.loading, cap: residency.cap }) })
      for (;;) {
        if (stale()) return
        const loading = residency.tick(performance.now())
        if (loading) await loading
        // The first quiet moment after a load ends the load window the play gate judges.
        else if (stamps.readyAt === null && !stamps.error && residency.resident.length && Object.values(stamps.models).every((m) => m.readyAt !== null)) stamps.readyAt = performance.now()
        await new Promise<void>((r) => setTimeout(r, loading ? 50 : 250))
      }
    }).catch((e) => { resolveHuskWarm(false); console.warn(`huskCar boot failed: ${e instanceof Error ? e.message : String(e)}`) })
  }
  bootHuskStreet(device, gpu.sceneFormat)

  const ragdolls = new RagdollLiveController({ autoStandUpDelayMs: 3000, nowMs: () => simClock.nowMs() })
  pipelines.ragdolls = ragdolls

  let inTheWayFn = (): readonly (readonly [number, number, number])[] => []
  let livingWiring!: ReturnType<typeof createLivingWiring>
  let personShadow!: ReturnType<typeof createPersonShadow>
  let mapNav!: ReturnType<typeof createMapNav>
  let realmsMaking!: ReturnType<typeof createRealmsAndMaking>

  if (!stageWorkbench && query.get('people') !== '0' && !LOCAL?.street && !WORLD?.release) {
    folk.from.push(
      observeNpcFolk(
        townsfolk(core, () => (atmos.worldHour ? atmos.worldHour() : atmos.hour ?? 11), () => march.rain, () => folkClock.now(), shocks, takenOff, () => inTheWayFn()),
        true,
      ),
    )
  }
  if (!eagerAll && !honestBoot) {
    // Pace Tier-2 overlay warmup one pass at a time through `runPacedSlices` instead of dumping 100+ pipelines
    // into simultaneous `Promise.allSettled` bursts, which blocked WebKit's serial Metal queue for seconds (#1573).
    // (In playable SF `honestBoot`, `BootGate` compiles every overlay pass inside Stage 3 behind the loading cover.)
    const overlaySlices: (() => unknown)[] = [
      () => carWheels.warm?.(),
      () => falling.warm?.(),
      () => folk.warm?.(),
      () => shade.warm?.(),
      () => roadTracks.warm?.(),
      () => debris.warm?.(),
      () => smoke.warm?.(),
      () => water.warm?.(),
      () => marine.warm?.(),
      () => staff.warm?.(),
    ]
    void behind('overlay shaders', runPacedSlices(overlaySlices, {
      delayMs: secondarySliceDelayMs(phone),
      isStopped: () => deviceLoss.isLost() || gpuSvc.gpuGeneration !== bootGen,
    }))
  }

  const wake = () => { sim.bodies = Math.max(sim.bodies, 1) }

  // 3. Mover worker + break/blast physics bridge.
  const moverBridge = await createMoverBridge({
    query, stageWorkbench, flying, joined, moverBudget: MOVER_BUDGET, core, getInner, nearMain, world, merge, farModel,
    march, staff, falling, smoke, debris, water, ragdolls, over, pose, view: () => camera.view(), engineFrame,
    deliveryAsked, scenarioAsked, directLL, afterDissolve: pipelines.afterDissolve,
    getDissolved: () => pipelines.dissolved, getAhead: () => camera.ahead, getPodiumActive,
    isLost: () => deviceLoss.isLost(), getResetInProgress: () => worldUi.resetInProgress,
    getTicking: () => sim.ticking, setTicking: (v) => { sim.ticking = v },
    getTickSentAt: () => sim.tickSentAt, setTickSentAt: (v) => { sim.tickSentAt = v },
    getBodies: () => sim.bodies, setBodies: (v) => { sim.bodies = v },
    getFlames: () => sim.flames, setFlames: (v) => { sim.flames = v as Float32Array<ArrayBuffer> },
    getWorldPace: () => combatSpells?.worldPace() ?? 1, getFrameMs: () => frameLoop.frameMs,
    getScale: () => graphics.scale, post, report, spent: frameLoop.spent, spoiled,
    markGiEditPending: () => frameLoop.markGiEditPending(), trackLampEdit: (edit) => localLights.trackLampEdit(edit),
    showLamps: lamps => localLights.placedLamps.splice(0, localLights.placedLamps.length, ...lamps),
    shocks, folkClock, folkSeen, off, colours: palette(), stuff: materials(),
    getAlive: () => livingWiring.alive, getMe: () => personShadow.me,
    getShadow: () => personShadow.shadow, loseShadow: (w, reason) => personShadow.loseShadow(w, reason),
    getCleave: () => combatSpells?.cleave ?? null, getRewind: () => combatSpells?.rewind ?? null,
    getRubble: () => combatSpells?.rubble ?? null, getPillars: () => combatSpells?.pillars ?? null,
    getEars: () => pipelines.ears, getStreetLife: () => streetKept?.streetLife ?? null,
    getPoliceFeat: () => playFeat?.police ?? null, getLocalRagdolls: () => combatSpells?.localRagdolls ?? false,
    getKnockByVehicle: () => combatSpells ? combatSpells.knockByVehicle : () => {},
    getTelemetry: () => worldUi.telemetry, blasted: (at, radius, color, prepared) => combatSpells?.blasted(at, radius, color, prepared),
    isShielded: () => Boolean(worldUi.eggs?.shielded?.()),
    onBlast: (at, radius) => {
      const ride = livingWiring.alive.riding
      const seated = ride && livingWiring.alive.where(ride)
      const feet = personShadow.me.feet
      const bodyAt = seated?.at ?? feet?.at
      if (!bodyAt) return
      const distance = Math.hypot(bodyAt[0] - at[0], bodyAt[1] + (seated ? 0 : 9) - at[1], bodyAt[2] - at[2])
      if (playerHealth.damage({ kind: 'explosion', radius, distance }, { x: bodyAt[0], z: bodyAt[2] })) {
        combatSpells?.onPlayerDamage({ x: at[0], z: at[2] }, 0.8)
      }
    },
    onCollision: (speed, at, inVehicle) => {
      if (playerHealth.damage({ kind: 'collision', speed, inVehicle }, { x: at[0], z: at[2] })) {
        combatSpells?.onPlayerDamage({ x: at[0], z: at[2] }, 0.65)
      }
    },
    onRoadContact: (car, told, physicalOnly) => {
      if (told.ploughed.length) playFeat?.delivery?.ctrl?.northBeach?.contact(car.id, told.ploughed)
      playFeat?.roam?.contact(car, told, physicalOnly)
    },
    onRubbleSettled: (box, fromPagedBmd2) => {
      if (playFeat?.pursuitBreakers) {
        playFeat.pursuitBreakers.onRubbleSettled(box)
      } else if (fromPagedBmd2) {
        const cx = 0.5 * (box[0] + box[3]), cy = box[1], cz = 0.5 * (box[2] + box[5])
        const r = Math.max(18, Math.round(0.5 * Math.hypot(box[3] - box[0], box[5] - box[2])))
        if (playFeat?.police) playFeat.police.onRubbleRoadblock(cx, cy, cz, r)
        else cuts.push({ at: [cx, cy, cz], radius: r })
      }
    },
    onRubbleRejected: (box) => {
      playFeat?.pursuitBreakers?.onRubbleRejected(box)
    },
    onSbvUpdate: (descs, count, posF64) => {
      playFeat?.pursuitBreakers?.observeSbvs(descs, count, posF64)
    },
    onLoosePiecesStep: (born, movingPieces, goneIds) => {
      playFeat?.pursuitBreakers?.observePieces(born, movingPieces, goneIds)
    },
    shots, createToldScratch, extrapolatePose, readInto, rehireDelay, ball, boxEdit, clusterBoxes, rows, splitWideRemovals, strikePedestrians,
  })
  moverBridge.setMoverLost(() => {
    localUi?.moverLost()
    playFeat?.pursuitBreakers?.reset()
    // A transfer interrupted during backoff cannot save the old car.
    // The replacement has now discarded the old bodies and their ids.
    localUi?.remembering.hold('pickup', false)
  })
  const { far, mover, moving, went, streaks, hue, change, put, strike, struck, blast, fell, leaning, clearPutting, blockIfShielded } = moverBridge

  // 4. Async mesh/surface smoother worker pool.
  const smoother = createSmoother({
    lent, sharedLent, refit: (...args) => falling.refit(...args),
    fineCarSpec: FINE_CAR_SPEC, adoptFineCarLook, setFineCarLoader, firstPicture: pipelines.firstPicture,
  })
  const { lookFaces, smoothing, facePool, askSmoother, prebakeLook, smoothen } = smoother

  // Living subscribes to shared records as it starts. Realms feeds the same registry once it starts.
  const made = things()

  // 5. Living entities, stunts, shade ellipses, car wheel telemetry.
  livingWiring = createLivingWiring({
    query, core, mover, far, controls, over, pose, march,
    getMe: () => personShadow.me,
    moving, went, wheelsOff: moverBridge.wheelsOff, lookFaces, smoothing, smoothen,
    refitNow: query.get('refitnow') === '1', falling, smoke, debris, roadTracks, tireRubber, racingMix, hue,
    heroRenderer: () => pipelines.loadHeroRenderer(), wake, worldPace: () => combatSpells?.worldPace() ?? 1,
    setDriveLens: (fovAdd, rollAdd, energy, driftBlur) => camera.setDriveLens(fovAdd, rollAdd, energy, driftBlur),
    setPlayerSiren: (info) => { playerSiren = info }, openRadioPicker: (tab) => pipelines.openRadioPicker(tab),
    quickTuner: pipelines.quickTuner, setRadioDriving: (on) => pipelines.setRadioDriving(on),
    isBeforeGarageDoor: (xM, zM, reach, width) => playFeat?.isBeforeGarageDoor(xM, zM, reach, width) ?? false,
    getMade: () => made, getStreetLife: () => streetKept?.streetLife ?? null,
    getDrivingVfx: () => pipelines.drivingVfx,
    ensureDrivingVfx: () => pipelines.ensureDrivingVfx(),
    getRoosterParticles: () => pipelines.roosterParticles,
    ensureRoosterParticles: () => pipelines.ensureRoosterParticles(),
    getShallowWaterWakes: () => pipelines.shallowWaterWakes,
    ensureShallowWaterWakes: () => pipelines.ensureShallowWaterWakes(),
    getDebrisParticles: () => pipelines.debrisParticles,
    ensureDebrisParticles: () => pipelines.ensureDebrisParticles(),
    getFroxelFog: () => pipelines.froxelFog,
    getPolice: () => playFeat?.police ?? null, getGarages: () => playFeat?.garages ?? null,
    getRacing: () => racingBoot?.racing ?? null, getPillars: () => combatSpells?.pillars ?? null, getEars: () => pipelines.ears,
    getIntro: () => worldUi.intro,
    living, stunts, thing, refitLook, drawsWheels, rollsOnCarWheels, engineVent, engineVentRest, engineOut, introPlant,
    onEnterThing: (t) => carEntry?.startForLiving(t) ?? false,
    onExitThing: (t) => carEntry?.exitLiving(t) ?? false,
    suppressEnter: () => Boolean(carEntry?.active),
  })
  const { alive, stuntHud, shades, wheelVehicles, groundUnder, loose } = livingWiring

  // 6. Player body, shadow core worker, shared presence & settlement.
  personShadow = createPersonShadow({
    query, canvas, far, mover, mainBudget: MAIN_BUDGET, core, getInner, world, folk, takenOff,
    controls, over, pose, march, first, joined, report, isLost: () => deviceLoss.isLost(),
    getResetInProgress: () => worldUi.resetInProgress, wakeBodies: () => { if (!far) wake() },
    getAlive: () => alive, getTelemetry: () => worldUi.telemetry, jumpEye, setFov: (v) => { camera.fov = v },
    onFoot: (event) => {
      pipelines.ears?.environment.feet(event)
      const [x, y, z] = event.at
      const gt = pipelines.groundTrails
      if (gt) {
        const k = core.top_at(Math.floor(x), Math.floor(z))
        gt.stepCharacter({
          actorId: 'player',
          at: event.at,
          yaw: personShadow.me.feet?.yaw ?? pose.yaw,
          kind: k,
          speed: event.speed,
          rain: march.rain,
          landing: event.kind === 'land',
        })
      }
      if (event.kind !== 'land') return
      // The Bay already owns water recovery. The bed under the water is not a fatal landing.
      if (BAY_ON && y < 0 && core.ground_at(Math.round(x), Math.round(z)) < -4) return
      playerHealth.damage({ kind: 'fall', speed: event.speed, jumpSpeed: jumpSpeedOf(personShadow.me.can) }, { x, z })
    },
    setInTheWay: (fn) => { inTheWayFn = fn }, person, behindAt, presence, seedOf, named: NAMED, read, rehireDelay,
  })
  const { others, remoteActors, me, arrival, settle } = personShadow
  inTheWayFn = personShadow.inTheWay
  carEntry = createCarEntryRuntime({
    getMe: () => me,
    getAlive: () => alive,
    getStreetLife: () => streetKept?.streetLife ?? null,
    input: controls,
    pose,
    playerHealth,
    kind: (x, y, z) => core.world_kind(x, y, z),
    clearWay: (hx, hy, hz, ox, oy, oz) => {
      const fn = core.world_clear_way
      return fn ? fn(hx, hy, hz, ox, oy, oz) : -1
    },
    groundUnder,
    onDoorOpenSound: (pt) => {
      const p = pt === 'electric' || pt === 'scooter' ? pt : 'combustion'
      pipelines.ears?.carEvent('door', 0.55, p)
    },
  })

  // 7. World map, minimap, Places API & CarPlay startup.
  mapNav = createMapNav({
    device, gpu, controls, over, march, alive, me, pose, core, getInner, mover,
    getShadow: () => personShadow.shadow, nearMain, jumpEye, first, seen, arrivalAsked, stageWorkbench,
    nearPicture: pipelines.nearPicture, afterDissolve: pipelines.afterDissolve, watchers: frameLoop.watchers, features,
    getRacing: () => racingBoot?.racing ?? null, getPoliceFeat: () => playFeat?.police ?? null,
    playLayer: (ctx2d, map) => playFeat?.mapLayer(ctx2d, map),
    getGaragesFeat: () => playFeat?.garages ?? null, getStoresFeat: () => playFeat?.autoStores ?? null,
    getPaused: () => frameLoop.renderPaused,
    getCleave: () => combatSpells?.cleave ?? null, getResetTeardown: () => localUi?.resetTeardown ?? null,
    getResetGen: () => localUi?.resetGen ?? 0, getResetInProgress: () => worldUi.resetInProgress,
    getTelemetry: () => worldUi.telemetry, getLoaderDismissed: () => pipelines.loaderDismissed,
    getEars: () => pipelines.ears, getHour: () => atmos.hour, getPillars: () => combatSpells?.pillars ?? null,
    getFlags, setFlags,
  })
  Object.defineProperty(worldUi, 'mapSys', { get: () => mapNav.mapSys, configurable: true, enumerable: true })

  let toolsApi!: Awaited<ReturnType<typeof createToolsAndApi>>

  // 8. Realms, wishes, Connect AI, and direct world edit helpers.
  const make = (edit: Edit, at: [number, number, number]) => {
    if (worldUi.resetInProgress) return
    moverBridge.waiting++
    // Register the local edit first so the paged bridge can wait for its
    // room-before-cut result. Shared worlds still wait for the echo.
    if (!far) put()
    const accepted = far ? undefined : change(edit)
    mover.postMessage({ edit: edit.words, after: moverBridge.heard, release: at } satisfies Ask)
    return accepted
  }

  const place = async () => {
    if (worldUi.resetInProgress) return null
    const age = moverBridge.moverAge, v = camera.view(), hit = await march.pick(v)
    if (!hit || worldUi.resetInProgress || moverBridge.moverAge !== age) return null
    const at = v.eye.map((e, a) => Math.round(e + v.forward[a] * (hit.t - 6))) as [number, number, number]
    worldUi.telemetry?.edit({ op: 'place', at, radius: 5, kind: 8 | (30 << 8) })
    make(ball(at[0], at[1], at[2], 5, 8 | (30 << 8)), at)
    return { at, ...hit }
  }

  realmsMaking = createRealmsAndMaking({
    query, core, getInner, world, march, far, joined, over, controls, me, alive, tempo, folkClock,
    damagePlayer: (hit, from) => {
      const hurt = playerHealth.damage(hit, from)
      if (hurt) combatSpells?.onPlayerDamage(from, 0.72)
      return hurt
    },
    recoveryBusy,
    setWorldHour: (fn) => { atmos.worldHour = fn }, pose, view: () => camera.view(), first, others,
    debris, smoke, falling, roadTracks, carWheels, moving, asked: moverBridge.asked, shocks, cuts,
    placedLamps: localLights.placedLamps, spoiled, ownLook: atmos.ownLook, realmLook: atmos.realmLook,
    setHour: (h) => atmos.setHour(h), jumpEye, resetTaa: () => pipelines.resetTaa(), mover,
    force: moverBridge.force, make, put, taken: (edit) => toolsApi.taken(edit), change, struck, settle, blockIfShielded,
    getResetInProgress: () => worldUi.resetInProgress, getMoverAge: () => moverBridge.moverAge,
    getTelemetry: () => worldUi.telemetry, getShadow: () => personShadow.shadow,
    getLying: () => moverBridge.lying, clearLying: () => { moverBridge.lying = [] }, clearPutting,
    getCleave: () => combatSpells?.cleave ?? null, getRewind: () => combatSpells?.rewind ?? null,
    getRubble: () => combatSpells?.rubble ?? null, getGrass: () => combatSpells?.grass ?? null,
    getGroundTrails: () => pipelines.groundTrails,
    getBrickSurface: () => pipelines.brickSurface,
    getWindField: () => pipelines.windField,
    getClothBanners: () => pipelines.clothBanners,
    setGrassNeedsRefresh: (r) => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.grassNeedsRefresh = r },
    setLastBlast: (b) => { if (combatSpells) combatSpells.lastBlast = b },
    getHeard: () => moverBridge.heard, setHeard: (h) => { moverBridge.heard = h },
    incrementWaiting: () => { moverBridge.waiting++ }, setWaiting: (w) => { moverBridge.waiting = w },
    setBodies: (b) => { sim.bodies = b }, setBurning: (b) => { moverBridge.burning = b },
    setRunning: (r) => { moverBridge.running = r }, setFlames: (f) => { sim.flames = f },
    setAdopted: (a) => { moverBridge.adopted = a },
    later, asker, made, making, gather, kept, realms,
  })
  const { gaze, makesHere, makingSeam, wishes, wish, gathering, ghost, began, realm, beginRealm, connecting, ignite } = realmsMaking

  let portalToggle: (() => void) | null = null

  // 9. Small Magic, cleave, rewind, grass, AVBD rubble, firearms, ragdolls & shooter HUD.
  combatSpells = createCombatAndSpells({
    loadCombat: gameplay.loadCombat,
    gpu, world, march, core, over, staff, alive, me, moving, went, smoke, debris, water, ragdolls,
    folkSeen, shotFolkSeeds, shocks, cuts, pose, tempo, query, canvas, controls, phone, far, first,
    stageWorkbench, eagerAll, hasCompute, afterDissolve: pipelines.afterDissolve, firstPicture: pipelines.firstPicture,
    report, off, mover, folkClock, groundUnder, view: () => camera.view(), baseAimForward: () => camera.baseAimForward(), hue,
    getShown: () => atmos.shown, getEars: () => pipelines.ears, getCarPlay: () => carplay.unit,
    getFlames: () => sim.flames, getPortalToggle: () => portalToggle,
    getStreetLife: () => streetKept?.streetLife ?? null, getPoliceFeat: () => playFeat?.police ?? null,
    getRacing: () => racingBoot?.racing ?? null, getInteriorSys: () => playFeat?.interiors ?? null,
    getWalkInSys: () => playFeat?.walkIn ?? null, getPlayedHud: () => localUi?.playedHud ?? null,
    getGroundTrails: () => pipelines.groundTrails,
    getWindField: () => pipelines.windField,
    getCatenaryWires: () => pipelines.catenaryWires,
    getDebrisParticles: () => pipelines.debrisParticles,
    ensureDebrisParticles: () => pipelines.ensureDebrisParticles(),
    getGpuSmokeGrid: () => pipelines.gpuSmokeGrid,
    ensureGpuSmokeGrid: () => pipelines.ensureGpuSmokeGrid(),
    getShallowWaterWakes: () => pipelines.shallowWaterWakes,
    ensureShallowWaterWakes: () => pipelines.ensureShallowWaterWakes(),
    getGpuSdfSculpt: () => pipelines.gpuSdfSculpt,
    ensureGpuSdfSculpt: () => pipelines.ensureGpuSdfSculpt(),
    getCarWheels: () => pipelines.carWheels,
    breachUpperWindow: moverBridge.breachUpperWindow,
    resetUpperWindows: () => moverBridge.upperWindows.reset(),
    isPlayerDead: () => playerHealth.health === 0,
    getRealmUiRef: () => localUi?.realmUiRef ?? null, getTelemetry: () => worldUi.telemetry,
    getTools: () => toolsApi?.tools ?? [], getTool: () => toolsApi?.tool ?? 0, pickTool: (i) => { toolsApi?.pickTool(i) },
    getFlags, getHeard: () => moverBridge.heard, getMoverAge: () => moverBridge.moverAge,
    getVisiting: () => mapNav.visiting, isResetInProgress: () => worldUi.resetInProgress,
    isMenuPaused: () => frameLoop.isMenuPaused(), getPodiumActive, blockIfShielded,
    wakeBodies: wake, addWaiting: () => { moverBridge.waiting++ }, put, change, make, strike, jumpEye,
    resetTaa: () => pipelines.resetTaa(), setGrassNeedsRefresh: (r) => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.grassNeedsRefresh = r },
    getFov: () => camera.fov, getDriveFov: () => camera.driveFov,
    getSpellFov: () => camera.spellFov, setSpellFov: (v) => { camera.spellFov = v },
    setSpellJolt: (v) => { camera.spellJolt = v },
    getShooterZoomBlend: () => camera.shooterZoomBlend, setShooterZoomBlend: (v) => { camera.shooterZoomBlend = v },
    recoilKickRad: camera.recoilKickRad, traceWorldRay, raycastFolkBones,
    resolveShotImpact, rows, BONE, RAGDOLL_MODE,
    ragdollMade: moverBridge.ragdollMade, cleftWaiters: moverBridge.cleftWaiters,
    getHangOwed: () => moverBridge.hangOwed, setHangOwed: (v) => { moverBridge.hangOwed = v },
    getMoverHanging: () => moverBridge.moverHanging, setMoverHanging: (v) => { moverBridge.moverHanging = v },
    hasSkinnedPlayer: () => Boolean(folk.characters?.stats().playerAvatar),
  })
  const bindCombatServices = (active: boolean) => {
    Object.defineProperties(worldUi, {
      rewind: { get: () => (active ? combatSpells?.rewind ?? null : null), configurable: true, enumerable: true },
      combat: { get: () => (active ? combatSpells?.combat ?? null : null), configurable: true, enumerable: true },
      rubble: { get: () => (active ? combatSpells?.rubble ?? null : null), configurable: true, enumerable: true },
      grass: { get: () => (active ? combatSpells?.grass ?? null : null), configurable: true, enumerable: true },
      cleave: { get: () => (active ? combatSpells?.cleave ?? null : null), configurable: true, enumerable: true },
      pillars: { get: () => (active ? combatSpells?.pillars ?? null : null), configurable: true, enumerable: true },
    })
  }
  bindCombatServices(true)
  folk.viewWeapon = () => combatSpells?.firstPersonWeapon ?? null
  let retainedFolkFrom: People['from'] = []
  let retainedFolkFootGround: People['footGround'] = null
  let retainedFolkViewWeapon: People['viewWeapon'] = undefined
  gpuSvc.addLifecycleHook({
    destroy() {
      const safe = (fn?: () => void) => { try { fn?.() } catch { /* old device already lost */ } }
      // Buffer incoming mover edits before GPU recovery snapshots & destroys the old World.
      safe(() => moverBridge.pauseForRecovery())
      // Snapshot CPU gameplay providers attached to live `folk` before the old GPU People renderer is destroyed.
      const curFolk = gpuSvc.pipelines?.folk
      if (curFolk) {
        retainedFolkFrom = [...curFolk.from]
        retainedFolkFootGround = curFolk.footGround ?? null
        retainedFolkViewWeapon = curFolk.viewWeapon
      }
      safe(() => combatSpells?.combat?.destroy())
      safe(() => combatSpells?.rubble?.dispose())
      safe(() => combatSpells?.grass?.dispose())
      safe(() => combatSpells?.rewind?.destroy?.())
      safe(() => combatSpells?.cleave?.destroy?.())
      safe(() => combatSpells?.pillars?.dispose?.())
      safe(() => worldUi.sourceDisplay?.unload?.())
      worldUi.sourceDisplay = null
      worldUi.portalDraw = null
      safe(() => worldUi.neighborhood?.destroy?.())
      safe(() => worldUi.walkIn?.reset?.())
      safe(() => worldUi.interiors?.suspendForGpuLoss?.())
      safe(() => carplay.unit?.destroy?.())
      const hs = huskStreet()
      if (hs) {
        setHuskStreet(null)
        safe(() => hs.unload?.())
      }
      Object.defineProperties(worldUi, {
        neighborhood: { value: null, writable: true, configurable: true, enumerable: true },
        walkIn: { value: null, writable: true, configurable: true, enumerable: true },
        interiors: { value: null, writable: true, configurable: true, enumerable: true },
        racing: { value: null, writable: true, configurable: true, enumerable: true },
      })
      bindCombatServices(false)
    },
    async rebind({ gpu: nextGpu, device: nextDevice, world: nextWorld, march: nextMarch, farModel: nextFarModel, pipelines: nextPipelines }) {
      // Rebind mover bridge so solo terrain edits, edit retirement, far exclusions, surviving pieces, and water target the replacement GPU stack.
      moverBridge.rebindGpu({
        world: nextWorld,
        farModel: nextFarModel,
        march: nextMarch,
        staff: nextPipelines.staff,
        falling: nextPipelines.falling,
        smoke: nextPipelines.smoke,
        debris: nextPipelines.debris,
        water: nextPipelines.water,
        ragdolls: nextPipelines.ragdolls,
      })
      bootHuskStreet(nextDevice, nextGpu.sceneFormat)
      // Rebind tools/wand handlers (`powers`/`oncast`) onto the replacement staff & GPU passes.
      toolsApi?.rebindGpu({
        gpu: nextGpu,
        device: nextDevice,
        world: nextWorld,
        march: nextMarch,
        blit: nextPipelines.blit,
        farModel: nextFarModel,
        marine: nextPipelines.marine,
        falling: nextPipelines.falling,
        folk: nextPipelines.folk,
        staff: nextPipelines.staff,
        debris: nextPipelines.debris,
        smoke: nextPipelines.smoke,
        water: nextPipelines.water,
        carWheels: nextPipelines.carWheels,
      })
      // Reconnect retained pedestrian/player providers onto the recovered People pass.
      if (nextPipelines.folk) {
        for (const provider of retainedFolkFrom) nextPipelines.folk.from.push(provider)
        nextPipelines.folk.footGround = retainedFolkFootGround
        nextPipelines.folk.viewWeapon = retainedFolkViewWeapon
      }
      // Rebind interiors & walk-in shops onto the replacement GPU device and restore their live getters.
      if (playFeat?.interiors && nextPipelines.falling) {
        playFeat.interiors.rebindGpu({ device: nextDevice, format: nextGpu.sceneFormat, pieces: nextPipelines.falling })
        Object.defineProperty(worldUi, 'interiors', { get: () => playFeat?.interiors ?? null, configurable: true, enumerable: true })
      }
      if (playFeat?.walkIn && nextPipelines.falling) {
        playFeat.walkIn.rebindGpu({ device: nextDevice, format: nextGpu.sceneFormat, pieces: nextPipelines.falling, changes: nextWorld })
        Object.defineProperty(worldUi, 'walkIn', { get: () => playFeat?.walkIn ?? null, configurable: true, enumerable: true })
      }
      // Recreate Cleave, Rewind (with onPose/onResumePose/onCue), Grass, AVBD Rubble, CombatTools, Neighborhood, and Racing beacons on the replacement device.
      const [, nextNeighborhood] = await Promise.all([
        combatSpells?.rebindGpu({
          gpu: nextGpu,
          world: nextWorld,
          march: nextMarch,
          staff: nextPipelines.staff,
          smoke: nextPipelines.smoke,
          debris: nextPipelines.debris,
          water: nextPipelines.water,
          ragdolls: nextPipelines.ragdolls,
        }) ?? Promise.resolve(),
        streetKept && nextPipelines.falling
          ? streetKept.recreateNeighborhood({
              device: nextDevice,
              format: nextGpu.sceneFormat,
              pieces: nextPipelines.falling,
              march: nextMarch,
              world: nextWorld,
              folk: nextPipelines.folk,
            })
          : Promise.resolve(null),
        racingBoot?.racing?.rebindGpu?.(() => import('../../../../../engine/page/racing/checkpoints.ts').then(({ checkpointBeacons }) => checkpointBeacons(nextDevice, nextGpu.sceneFormat))) ?? Promise.resolve(),
      ])
      bindCombatServices(true)
      Object.defineProperty(worldUi, 'racing', { get: () => racingBoot?.racing ?? null, configurable: true, enumerable: true })
      if (nextNeighborhood) {
        Object.defineProperty(worldUi, 'neighborhood', { get: () => streetKept?.neighborhood ?? null, configurable: true, enumerable: true })
      }
      if (combatSpells?.grass && gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.grassNeedsRefresh = true
      // Reload optional skinned avatars with a short wait budget so slow network fetches can never hang GPU recovery.
      if (avatarCtrl && nextPipelines.folk) {
        const avatarReload = avatarCtrl.rebindGpu({ device: nextDevice, march: nextMarch, folk: nextPipelines.folk }).catch(() => {})
        await Promise.race([avatarReload, new Promise<void>((r) => setTimeout(r, 2_000))])
      }
    },
  })

  const cs = combatSpells
  // 10. Tools bar, spells, `recore`, fine edits & compatibility harness API.
  toolsApi = await createToolsAndApi({
    query, canvas, gpu, device, core, getInner, swapInner, applyMainBudget, nearMain, world,
    getPodiumActive, getAhead: () => camera.ahead,
    setRecoreState: personShadow.setRecoreState,
    getShadow: () => personShadow.shadow, getShadowAge: () => personShadow.shadowAge,
    getShadowCoreReverted: () => personShadow.shadowCoreReverted,
    budgetTier, hasCompute, march, blit, farModel, marine, falling, folk, folkClock, staff, debris, smoke, water,
    carWheels, streaks, pluginDraws, shades, groundUnder, groundSample: cs.groundSample,
    off, overlayPasses: gpuSvc.overlayRenderer!.overlayPasses, spent: frameLoop.spent, laps: frameLoop.laps,
    pacing, engineGraphics: graphics.engineGraphics,
    getScale: () => graphics.scale, setScale: (v) => { graphics.scale = v }, getFlags, setFlags,
    getHour: () => atmos.hour, setHour: (h) => atmos.setHour(h),
    getFov: () => camera.fov, getDriveFov: () => camera.driveFov,
    getLampPhaseOverride: () => localLights.lampPhaseOverride, setLampPhaseOverride: (m) => localLights.setLampPhases(m),
    applyHeroSurfaceMask: (on) => pipelines.applyHeroSurfaceMask(on),
    getPaused: () => frameLoop.paused, setPaused: (on) => { frameLoop.paused = on },
    isMenuPaused: () => frameLoop.isMenuPaused(),
    getGpuMs: () => frameLoop.gpuMs, getTotalGpuMs: () => frameLoop.totalGpuMs, getGpuPassMs: () => frameLoop.gpuPassMs, getFrameCost: () => frameLoop.frameCost, getDrawnFrames: () => frameLoop.drawnFrames, getDrawnAt: () => frameLoop.drawnAt, getWindowMs: () => frameLoop.windowMs, getCpuMs: () => frameLoop.cpuMs, getFrameMs: () => frameLoop.frameMs,
    getTaaEnabled: () => graphics.taaEnabled, getTaaSharpness: () => graphics.taaSharpness,
    getTaaPass: () => pipelines.taaPass, getTaaMs: () => frameLoop.taaMs,
    getUpscaleMode: () => graphics.upscaleMode,
    setUpscaleMode: (next, keep) => graphics.setUpscaleMode(next, keep),
    setUpscaleSharpness: (v, keep) => graphics.setUpscaleSharpness(v, keep),
    currentUpscalePreset: () => graphics.currentUpscalePreset(),
    setUpscalePreset: (id, keep) => graphics.setUpscalePreset(id, keep),
    resetTaa: () => pipelines.resetTaa(), getGtaoMs: () => frameLoop.gtaoMs,
    getClusterLightsEnabled: () => pipelines.clusterLightsEnabled,
    setClusterLightsEnabled: (v) => { pipelines.clusterLightsEnabled = v },
    ensureClusterLights: () => pipelines.ensureClusterLights(),
    getLastClusterActive: () => gpuSvc.sceneRenderer!.lastClusterActive, getClusterLightsMs: () => frameLoop.clusterLightsMs,
    getDynShadowsEnabled: () => pipelines.dynShadowsEnabled,
    setDynShadowsEnabled: (v) => { pipelines.dynShadowsEnabled = v },
    getDynShadows: () => pipelines.dynShadows, ensureDynShadows: (size) => pipelines.ensureDynShadows(size),
    getLastDynShadowActive: () => gpuSvc.sceneRenderer!.lastDynShadowActive, getDynShadowsMs: () => frameLoop.dynShadowsMs,
    getSkyLutEnabled: () => pipelines.skyLutEnabled, setSkyLutEnabled: (v) => { pipelines.skyLutEnabled = v },
    getSkyLut: () => pipelines.skyLut, ensureSkyLut: () => pipelines.ensureSkyLut(),
    getLastSkyLutActive: () => gpuSvc.sceneRenderer!.lastSkyLutActive,
    getVolCloudsEnabled: () => pipelines.volCloudsEnabled, setVolCloudsEnabled: (v) => { pipelines.volCloudsEnabled = v },
    getVolClouds: () => pipelines.volClouds, ensureVolClouds: () => pipelines.ensureVolClouds(),
    resetVolumetrics: () => pipelines.resetVolumetrics(),
    getLastVolCloudsActive: () => gpuSvc.sceneRenderer!.lastVolCloudsActive,
    setVolCloudsNeedsReset: (v) => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.volCloudsNeedsReset = v }, getVolCloudsMs: () => frameLoop.volCloudsMs,
    getFroxelFogEnabled: () => pipelines.froxelFogEnabled, setFroxelFogEnabled: (v) => { pipelines.froxelFogEnabled = v },
    getFroxelFog: () => pipelines.froxelFog, ensureFroxelFog: (dims) => pipelines.ensureFroxelFog(dims),
    getLastFroxelFogActive: () => gpuSvc.sceneRenderer!.lastFroxelFogActive,
    setFroxelFogNeedsReset: (v) => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.froxelFogNeedsReset = v }, getFroxelFogMs: () => frameLoop.froxelFogMs,
    getGiOverride: () => pipelines.giOverride, setGiOverride: (v) => { pipelines.giOverride = v },
    getActiveFeatures: () => graphics.activeFeatures, getGiPass: () => pipelines.giPass,
    ensureGiPass: () => pipelines.ensureGiPass(), resetGi: () => pipelines.resetGi(),
    getLastGiActive: () => gpuSvc.sceneRenderer!.lastGiActive, getGiMs: () => frameLoop.giMs,
    getGiCascadeMs: () => frameLoop.giCascadeMs, getGiTraceMs: () => frameLoop.giTraceMs, getGiSvgfMs: () => frameLoop.giSvgfMs,
    getRestirOverride: () => pipelines.restirOverride, setRestirOverride: (v) => { pipelines.restirOverride = v },
    getRestirPass: () => pipelines.restirPass, ensureRestirPass: () => pipelines.ensureRestirPass(),
    resetRestir: () => pipelines.resetRestir(), getLastRestirActive: () => gpuSvc.sceneRenderer!.lastRestirActive,
    getPillars: () => cs.pillars, pose, view: () => camera.view(), baseAimForward: () => camera.baseAimForward(),
    controls, own, over, alive, me, stuntHud, gathering, made, wishes, wish, ghost, makesHere, makingSeam,
    far, joined, arrival, others, takenOff, tempo, moving, fell, leaning, loose,
    getLyingCount: () => moverBridge.lying.length, getPuttingCount: () => moverBridge.putting.length,
    getBodies: () => sim.bodies, getBurning: () => moverBridge.burning,
    getRunning: () => moverBridge.running, getWaiting: () => moverBridge.waiting,
    getResetInProgress: () => worldUi.resetInProgress, blockIfShielded, mover, afterDissolve: pipelines.afterDissolve,
    getCombat: () => cs.combat, getCleave: () => cs.cleave, getEars: () => pipelines.ears, getTelemetry: () => worldUi.telemetry,
    setWeaponEquipTool: (t) => { cs.weaponEquipTool = t }, setWeaponHeldFor: (t) => { cs.weaponHeldFor = t },
    setTimeKey: (v) => { cs.timeKey = v },
    blast, ignite, strike, make, put, change, burst: (n) => frameLoop.burst(n),
    registerRegion: moverBridge.registerRegion,
    detachRegion: moverBridge.detachRegion,
    registerBreakaway: moverBridge.registerBreakaway,
    checkBrickStructure: moverBridge.checkBrickStructure,
    shoot: () => cs.shoot(), cut: (at, radius) => cs.cut(at, radius), place,
    wheelVehicles, drawAhead: moverBridge.drawAhead, fallOn: moverBridge.fallOn,
    stepSpells: cs.stepSpells, stepFight: cs.stepFight, drawSpells: cs.drawSpells, combatOptics: cs.combatOptics, cycleThermalOptic: () => cs.shooterApi.cycleThermalMode(), syncWeapon: cs.syncWeapon, worldPace: cs.worldPace,
    shade, car, fineCar, hands, carried, block, beforeEye, thing, restedRows, rowsOf, fineRows, ball, stream,
    compat,
  })
  sim.playHooks = { ...toolsApi.playHooks, carEntry,
    beforeStunts(dt, reset) {
      const interrupted = reset || !!cs.rewind && cs.rewind.state !== 'live'
      playFeat?.roam?.frame(dt, interrupted)
      playFeat?.delivery?.ctrl?.northBeach?.beforeStunts(dt, interrupted)
    },
  }
  compat.attach({
    pace: {
      status: paceStatus,
      reset: paceReset,
      resetWindow: paceProbe.resetStructuralWindow,
      structural: paceProbe.structuralSnapshot,
      hook: () => paceProbe.installStructuralHooks(),
      analyseStructural: paceProbe.analyseStructuralPace,
      extension: paceExtension,
    },
  })

  // 11. Street life, neighborhood, kept library placement & storefront signboards.
  let setDownGen = 0
  streetKept = createStreetAndKept({
    loadStreet: gameplay.loadStreet,
    query, far, core, getInner, device, gpu, canvas, world, march, farModel, pluginDraws, controls, over, pose, began,
    view: () => camera.view(), eyeFine: camera.eyeFine, first, firstEye: camera.firstEye, enter: camera.enter,
    seen, arrivalAsked, stageWorkbench, garagesWanted, localRagdolls: cs.localRagdolls,
    isBeforeGarageDoor: (xM, zM, reach, width) => playFeat?.isBeforeGarageDoor(xM, zM, reach, width) ?? false,
    alive, me, falling, debris, smoke, folk, observeNpcFolk, folkClock, shocks, takenOff, shotFolkSeeds,
    limp: cs.limp, cuts, inTheWay: () => inTheWayFn(), lookFaces, facePool,
    loadHeroRenderer: (mode) => gpuSvc.pipelines!.loadHeroRenderer(mode), askSmoother, prebakeLook, detailImage, wornLooks, fleetModels,
    signs, engineFrame, ensurePlacesPayload: mapNav.ensurePlacesPayload,
    storefrontPlacement: (id) => playFeat?.walkIn?.placementFor(id),
    nearPicture: pipelines.nearPicture, afterNearPaint: pipelines.afterNearPaint, afterDissolve: pipelines.afterDissolve,
    getHour: () => atmos.hour, getSoloSimTime: () => frameLoop.soloSimTime,
    getFov: () => camera.fov, setFov: (v) => { camera.fov = v }, getWay: () => camera.way,
    getHeard: () => moverBridge.heard, getFlags, setPaused: (on) => { frameLoop.paused = on },
    isLanding: () => camera.landing,
    isPodiumActive: getPodiumActive, isResetting: () => Boolean(localUi?.resettingNow),
    getSetDownGen: () => setDownGen, nextSetDownGen: () => ++setDownGen,
    getTelemetry: () => worldUi.telemetry, getEars: () => pipelines.ears,
    getRacing: () => racingBoot?.racing ?? null, getPoliceFeat: () => playFeat?.police ?? null,
    onPlayerCollision: (speed, at, inVehicle) => playerHealth.damage({ kind: 'collision', speed, inVehicle }, { x: at[0], z: at[2] }),
    getHeroVehicleMod: () => pipelines.heroVehicleMod, setHeroVehicleMod: (mod) => { pipelines.heroVehicleMod = mod },
    markGrassNeedsRefresh: () => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.grassNeedsRefresh = true }, put, change, mover,
    onEnterStreet: (target) => carEntry?.startForStreet(target) ?? false,
    suppressEnter: () => Boolean(carEntry?.active),
    place: ctx.place,
    compat,
  })
  Object.defineProperties(worldUi, {
    streetLife: { get: () => streetKept?.streetLife ?? null, configurable: true, enumerable: true },
    neighborhood: { get: () => streetKept?.neighborhood ?? null, configurable: true, enumerable: true },
  })
  worldUi.streetMeshOn = () => streetKept?.streetMeshOn() ?? (query.get('streetMesh') !== '0')

  // 12. Local UI, realm reset, PlayHud, Settings panel, car summon, homecoming & mobile triggers.
  let bootGate: BootGateController | null = null
  let bootGateDone: Promise<unknown> = Promise.resolve()
  let arrivalGoalCells: readonly [number, number, number] | null = null
  if (honestBoot && arrivalAsked) {
    // Prime the arrival landing destination immediately so Stage 1 warms the actual landing neighborhood (e.g. North Beach)
    // from t=0 instead of Ina Coolbrith Park (#1611).
    const g0 = homecomingGoal(save.get('place'), save.get('car'), LOCAL?.id ?? null)
    arrivalGoalCells = [Math.round(g0.x * M), 1800, Math.round(g0.z * M)]
    if (!camera.ahead) camera.ahead = arrivalGoalCells
  }
  // A cancelled arrival or a map fallback may request dismissal before the gate resolves.
  // Starting background warmup then would interrupt the required shader batch.
  let handoffRequested = false
  const finishLoadingWithGate = () => {
    if (honestBoot && !bootGate?.ready) { handoffRequested = true; return }
    bootGate?.markDismissed()
    pipelines.finishLoading()
  }
  localUi = createLocalRealmUi({
    almanac: gameplay.almanac,
    query, canvas, laid, device, core, getInner, world, march, farModel, far, joined, over, controls, own, pwa, pacing,
    graphics: graphics.graphics, engineGraphics: graphics.engineGraphics, windowEffectSetting: graphics.windowEffectSetting,
    getWindowEffect: () => graphics.windowEffect, setWindowEffect: (m, keep) => graphics.setWindowEffect(m, keep),
    onSettingsOpenChanged: (open) => graphics.onSettingsOpenChanged(open), shooterApi: cs.shooterApi,
    recovery: !far && !stageWorkbench ? {
      available: () => recovery?.canRecover() ?? false,
      unstuck: () => recovery?.unstuck() ?? false,
    } : undefined,
    engineSounds: pipelines.ENGINE_SOUNDS, getEngineSound: () => pipelines.engineSound, setEngineSound: (m) => pipelines.setEngineSound(m),
    audio: pipelines.audio,
    soundEnabled: pipelines.soundEnabled, getSoundVoice: () => pipelines.soundVoice, getEars: () => pipelines.ears,
    openRadioPicker: (tab) => pipelines.openRadioPicker(tab), quickTuner: pipelines.quickTuner, podiumHost: !!podiumHost, agreed, grid, nearMain,
    first, firstEye: camera.firstEye, firstStill: camera.firstStill, arrivalAsked,
    boardsWanted: streetKept.boardsWanted, boardsPromise: streetKept.boardsPromise, directLL,
    deliveryAsked, introAsked, scenarioAsked, marksAsked: frameLoop.marksAsked, markRoads: (t) => frameLoop.markRoads(t),
    afterNearPaint: pipelines.afterNearPaint, neighborhoodReady: streetKept.neighborhoodReady,
    finishLoading: finishLoadingWithGate, unveil: camera.unveil, noWayIn: camera.noWayIn, setDeaf: () => camera.hush(),
    pose, began, view: () => camera.view(), jumpEye, jumped, project: camera.project,
    getFov: () => camera.fov, setFov: (v) => { camera.fov = v },
    getScale: () => graphics.scale, setScale: (v) => { graphics.scale = v },
    getRests: () => camera.rests, setRests: (on) => { camera.rests = on }, getResting: () => camera.resting,
    getAhead: () => camera.ahead, setAhead: (at) => { camera.ahead = at },
    getAheadOn: () => moverBridge.aheadOn, setAheadOn: (on) => { moverBridge.aheadOn = on },
    setShot: (by) => { camera.shot = by }, getWay: () => camera.way, setWay: (w) => { camera.way = w },
    getMeant: () => camera.meant, getAskedAct: () => camera.askedAct, setAskedAct: (v) => { camera.askedAct = v },
    watchers: frameLoop.watchers, isLost: () => deviceLoss.isLost(), seen, sunRoom: frameLoop.sunRoom, probePixels,
    resetTaa: () => pipelines.resetTaa(), getHour: () => atmos.hour, setHour: (h) => atmos.setHour(h),
    setSky: (h, sky, ease) => atmos.setSky(h, sky, ease), ownLight: () => atmos.ownLight(), setMood: (m) => atmos.setMood(m),
    realmLook: atmos.realmLook, realm, signs, getSignboards: () => streetKept?.signboards ?? null, getPlacements: () => streetKept?.placements ?? null,
    setPortal: (on) => shell.setPortal(on), getMapSys: () => mapNav.mapSys,
    ensureMapSystem: mapNav.ensureMapSystem, ensureMap: mapNav.ensureMap,
    carplay, ensureCarplay: mapNav.ensureCarplay,
    getPillars: () => cs.pillars, startPillars: cs.startPillars, makesHere, connecting,
    ensureTelemetry: () => telemetrySys.ensureTelemetry(), getTelemetry: () => worldUi.telemetry, getFeedback: () => worldUi.feedback,
    released, me, alive, stuntHud, staff, falling, smoke, debris, roadTracks, carWheels, ragdolls,
    limp: cs.limp, folkSeen, wheelsOff: moverBridge.wheelsOff, ragdollMade: moverBridge.ragdollMade,
    cleftWaiters: moverBridge.cleftWaiters, moving, getLying: () => moverBridge.lying,
    clearLying: () => { moverBridge.lying = [] }, clearPutting, asked: moverBridge.asked, shocks, cuts,
    placedLamps: localLights.placedLamps, shotFolkSeeds, spoiled,
    getCleave: () => cs.cleave, getRewind: () => cs.rewind, getRubble: () => cs.rubble,
    getCombat: () => cs.combat, getMagic: () => toolsApi.magic, getGrass: () => cs.grass,
    getGroundTrails: () => pipelines.groundTrails,
    getBrickSurface: () => pipelines.brickSurface,
    getWindField: () => pipelines.windField,
    getClothBanners: () => pipelines.clothBanners,
    getUpperWindows: () => moverBridge.upperWindows,
    setGrassNeedsRefresh: (v) => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.grassNeedsRefresh = v },
    setLastBlast: (v) => { cs.lastBlast = v },
    setHangOwed: (v) => { moverBridge.hangOwed = v }, setMoverHanging: (v) => { moverBridge.moverHanging = v },
    setAsleepUnsupported: (v) => { moverBridge.asleepUnsupported = v },
    setHeard: (v) => { moverBridge.heard = v }, setWaiting: (v) => { moverBridge.waiting = v },
    setBodies: (v) => { sim.bodies = v }, setBurning: (v) => { moverBridge.burning = v },
    setRunning: (v) => { moverBridge.running = v }, setTicking: (v) => { sim.ticking = v },
    setTickSentAt: (v) => { sim.tickSentAt = v }, setOwed: (v) => { moverBridge.owed = v },
    setFlames: (v) => { sim.flames = v }, spellsReady: cs.spellsReady, getSpellRate: () => cs.spellRate,
    getCatenaryWires: () => pipelines.catenaryWires, ensureCatenaryWires: () => pipelines.ensureCatenaryWires(),
    getCatenaryEnabled: () => pipelines.catenaryEnabled, setCatenaryEnabled: (v) => { pipelines.catenaryEnabled = v },
    getCatenaryShadowsEnabled: () => pipelines.catenaryShadowsEnabled,
    setCatenaryShadowsEnabled: (v) => { pipelines.catenaryShadowsEnabled = v },
    getLastCatenaryActive: () => gpuSvc.overlayRenderer!.lastCatenaryActive,
    getLastCatenaryShadowActive: () => gpuSvc.sceneRenderer!.lastCatenaryShadowActive,
    getTools: () => toolsApi.tools, getTool: () => toolsApi.tool, pickTool: toolsApi.pickTool,
    getExperimentalTools: () => toolsApi.experimentalTools, setExperimentalTools: (v) => { toolsApi.experimentalTools = v },
    experimentalNames: EXPERIMENTAL_NAMES,
    getCombatHitmarkers: () => cs.combatHitmarkers, setCombatHitmarkers: (v) => { cs.combatHitmarkers = v },
    mover, getMoverWorker: () => moverBridge.moverWorker, bumpMoverAge: () => { moverBridge.moverAge++ },
    setMoverPatience: (ms) => { moverBridge.moverPatience = ms },
    getShadow: () => personShadow.shadow, getShadowLossesTotal: () => personShadow.shadowLossesTotal,
    getSmootherLosses: () => smoother.losses, stale: moverBridge.stale,
    getSetDownGen: () => setDownGen, nextSetDownGen: () => ++setDownGen,
    nextFrame: streetKept.nextFrame, setDown: streetKept.setDown,
    getStreetLife: () => streetKept?.streetLife ?? null,
    streetMeshOn: streetKept.streetMeshOn, setStreetMesh: streetKept.setStreetMesh,
    getStreetMeshCars: () => frameLoop.streetMeshCars,
    getHeroRenderer: () => pipelines.heroRenderer, getHeroMeshMod: () => pipelines.heroMeshMod,
    getNeighborhood: () => streetKept?.neighborhood ?? null,
    decodeKept: streetKept.decodeKept, askSmoother, prebakeLook, lookFaces, carKinds: streetKept.carKinds,
    onEntryCtrl: (ctrl) => { mapNav.entryCtrl = ctrl },
    gtCoupe: GT_COUPE, createCarSummon, carModels, carColors, defaultCar, fleetModels, meshFleet,
    remember, forgetPlace, introAddress, replayIntro, coatOf, paintName, footing,
    place: ctx.place,
    weatherAdapter: ctx.weather,
    compat,
    getEggs: () => worldUi.eggs,
    onEggsReady: (eggs) => { worldUi.eggs = eggs },
    onRealmControlsReady: (ui) => { worldUi.realmControls = ui },
    onPlayHudReady: (hud) => { worldUi.playedHud = hud },
    getPhone: () => playFeat?.phone ?? null,
    ensurePlayFeatures: () => playFeat?.ensurePlayFeatures() ?? Promise.resolve(),
    isBootGateReady: honestBoot ? () => bootGate?.ready ?? false : undefined,
    awaitBootGate: honestBoot ? () => bootGateDone.then(() => undefined) : undefined,
    onArrivalGoal: (atCells) => { arrivalGoalCells = atCells },
  })
  Object.defineProperties(worldUi, {
    resetInProgress: { get: () => localUi?.resetInProgress ?? false, configurable: true, enumerable: true },
    resetWarmFrames: { get: () => localUi?.resetWarmFrames ?? 0, set: (v: number) => { if (localUi) localUi.resetWarmFrames = v }, configurable: true, enumerable: true },
    syncRadioTriggers: { get: () => localUi?.syncRadioTriggers ?? null, configurable: true, enumerable: true },
  })
  worldUi.decResetWarmFrames = () => { if (localUi && localUi.resetWarmFrames > 0) localUi.resetWarmFrames-- }

  // A loaded page tile does not guarantee that the physics worker still
  // has the road. Hold it through a recovery, retry or courier pickup.
  async function prepareLanding(x: number, z: number, radius: number) {
    if (!STREAM) return () => {}
    const workerNow = () => far ? personShadow.shadow : moverBridge.moverWorker
    const worker = workerNow()
    if (!worker) return null
    const release = await stageRecoveryGround(worker, x, z, radius)
    if (!release || worker !== workerNow()) { release?.(); return null }
    streetKept?.streetLife?.warmAt(x, z)
    return release
  }
  if (!stageWorkbench) {
    recovery = createRecovery({
      core, inner: getInner, controls, me, alive, pose, hud: over,
      home: { x: began.x * M, z: began.z * M },
      map: () => mapNav.mapSys?.data ?? null, ensureMap: mapNav.ensureMap,
      available: () => (!far || far.live) && !getPodiumActive() && !worldUi.resetInProgress && (first?.engaged ?? true) &&
        !mapNav.visiting && !playFeat?.interiors?.active,
      racing: racingNow,
      localRecovery: !far,
      promptAllowed: () => !frameLoop.isMenuPaused() && !mapNav.mapSys?.open && !over.line.open &&
        !localUi?.playedHud?.choosing && !localUi?.playedHud?.quickMenuOpen && !playFeat?.phone?.open,
      outcomePending: policeOutcome,
      occupied(x, y, z, radius, ignore) {
        for (const thing of alive.things) {
          if (!thing.alive || thing === ignore) continue
          const at = alive.where(thing)?.at
          if (at && Math.abs(at[1] - y) < thing.size[1] + 20 &&
            Math.hypot(at[0] - x, at[2] - z) < radius + Math.hypot(thing.size[0], thing.size[2]) / 2) return true
        }
        return streetKept?.streetLife?.snapshot(x, z, radius, 'extent').some((c) =>
          !c.living && Math.abs(c.y - y) < 20) ?? false
      },
      prepare: prepareLanding,
      jumpEye,
      onPlayerDeath: () => playFeat?.police?.onPlayerDeath(),
      onFacilityRecovered: () => playerHealth.restore(),
      onRelocate() {
        jumped()
        pipelines.resetTaa()
        world.noteTeleport()
        worldUi.telemetry?.noteTeleport({ reason: 'teleport' })
      },
    })
    const controller = recovery
    localUi.resetting.add(() => { controller.reset(); playerHealth.restore() })
    frameLoop.watchers.add((gap) => {
      const fl = gpuSvc.frameLoop!
      const dt = fl.renderPaused || fl.isMenuPaused() || mapNav.mapSys?.open ? 0 : Math.min(0.1, gap / 1000)
      controller.frame(dt)
      playerHealth.step(dt * cs.worldPace())
    })
  }

  const avatar = avatarCtrl = createAvatarController({
    device,
    march,
    folk,
    me,
    hud: over,
    canvas,
    query,
    sfResidents: !stageWorkbench && Boolean(LOCAL?.street || WORLD?.release),
    defaultResidentSkins: LOCAL ? LOCAL.residentSkins === true : Boolean(WORLD?.release),
    afterNearPaint: pipelines.afterNearPaint,
    defaultPlayerAvatar: stageWorkbench ? undefined : LOCAL ? (!far && LOCAL.playerAvatar && save.get('driver')?.avatar) || LOCAL.playerAvatar : WORLD?.release ? SF_PLAYER_SKIN : undefined,
    getCharPbrLod: () => (graphics.activeFeatures.fastShade ? 'low' : graphics.activeSpec.charPbrLod),
    resetTaa: () => gpuSvc.pipelines!.resetTaa(),
  })

  // 13. Social, PhoneOS, Interiors, Walk-ins, Delivery, Garages, Police & Intro Chase.
  playFeat = createPlayFeatures({
    opening: env.opening, exitOnFoot: livingWiring.exitOnFoot,
    stunts: stuntHud.engine, prepareLanding, getMoverWorker: () => moverBridge.moverWorker,
    query, device, sceneFormat: gpu.sceneFormat, core, getInner, world, getWorld: () => gpuSvc.world!, mover,
    getShadow: () => personShadow.shadow, getHeard: () => moverBridge.heard, put, change,
    setGrassNeedsRefresh: (r) => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.grassNeedsRefresh = r }, nearMain, over, controls, far, others,
    me, alive, pose, view: () => camera.view(), remoteActors, first,
    getMapSys: () => mapNav.mapSys, ensureMap: mapNav.ensureMap, getPlayedHud: () => localUi?.playedHud ?? null,
    setVehiclePreview: graphics.setVehiclePreview,
    grip: toolsApi.grip, march, marine, sky: atmos, resetTaa: () => pipelines.resetTaa(),
    getHour: () => atmos.hour, getEars: () => pipelines.ears,
    falling, jumped, features, getStreetLife: () => streetKept?.streetLife ?? null,
    getCachedPlaces: () => mapNav.cachedPlaces, ensurePlacesPayload: mapNav.ensurePlacesPayload, prebakeLook,
    onStorefrontPlacement: (fit) => streetKept?.neighborhood?.entranceFitted(fit),
    remembering: localUi.remembering,
    carSummon: localUi.carSummon, garageChoice: localUi.garageChoice, summonCarNow: localUi.summonCarNow,
    carKinds: streetKept.carKinds, carKindOf: localUi.carKindOf, remadeOf: localUi.remadeOf, carWheels,
    stageWorkbench, folk, avatar, getHeroRenderer: () => gpuSvc.pipelines!.heroRenderer, observeNpcFolk, lively, garagesWanted, deliveryAsked, introAsked,
    finishLoading: finishLoadingWithGate,
    awaitBootGate: honestBoot ? () => bootGateDone.then(() => undefined) : undefined,
    laid, jumpEye,
    getFov: () => camera.fov, setFov: (v) => { camera.fov = v }, setShot: (by) => { camera.shot = by },
    smoke, debris, getCombat: () => cs.combat, getTelemetry: () => worldUi.telemetry,
    getPodiumActive, getRacing: () => racingBoot?.racing ?? null, folkSeen, shotFolkSeeds, limp: cs.limp,
    getPlayerSiren: () => playerSiren, getResetInProgress: () => worldUi.resetInProgress,
    isCarEntryActive: () => Boolean(carEntry?.active),
    recoveryBusy, playerHealth,
    onPoliceRelease: (from) => {
      playFeat?.interiors?.exit()
      recovery?.release('busted', from)
    },
    resetting: localUi.resetting, cuts,
    registerRegion: moverBridge.registerRegion,
    registerBreakaway: moverBridge.registerBreakaway,
    afterDissolve: pipelines.afterDissolve,
    firstPicture: pipelines.firstPicture, nearPicture: pipelines.nearPicture,
    place: ctx.place,
    compat,
    onIntroReady: (intro) => { worldUi.intro = intro },
  })
  Object.defineProperties(worldUi, {
    interiors: { get: () => playFeat?.interiors ?? null, configurable: true, enumerable: true },
    walkIn: { get: () => playFeat?.walkIn ?? null, configurable: true, enumerable: true },
    phone: { get: () => playFeat?.phone ?? null, configurable: true, enumerable: true },
    social: { get: () => playFeat?.social ?? null, configurable: true, enumerable: true },
  })

  // 13b. Boot P0 Honest 'Ready Before Camera Handoff' gate (#1611):
  // Holds the opaque loading cover through World & collision -> Fleet meshes -> Shaders & warmup (+ 2 hidden frames)
  // until all 4 readiness pillars are complete.
  const spawnRadiusParam = Number(query.get('boot_radius_m'))
  const spawnRadiusM = Number.isFinite(spawnRadiusParam) && spawnRadiusParam >= 100
    ? Math.min(600, spawnRadiusParam)
    : phone ? 180 : DEFAULT_SPAWN_RADIUS_M
  const isIntroAct = introAsked && !highwayTest(query) && !joined && garagesWanted && !far && hasSupportedIntroScript(ctx.place)
  const getSpawnCenterCells = (): readonly [number, number, number] => {
    if (camera.ahead) return camera.ahead
    if (arrivalGoalCells) return arrivalGoalCells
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
  bootGate = createBootGate({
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
    awaitFleetLod2: () => whenFleetLod2Ready().then((info) => info ? { archetypes: info.archetypes, gpuBytes: info.gpuBytes } : null),
    awaitHuskWarm: () => huskWarmPromise,
    ensureStreetReady: (x, z) => (streetKept ? streetKept.ensureStreetReady(x, z) : Promise.resolve(true)),
    ensureHeroWarm: streetKept.streetMeshOn() && !stageWorkbench
      ? () => pipelines.loadHeroRenderer('warm').then((hr) => hr.whenWarm ? hr.whenWarm().then(() => true) : true, () => false)
      : undefined,
    ensureKeptCars: LOCAL?.kept?.length && !far
      ? () => (streetKept ? streetKept.ensureKeptReady() : Promise.resolve(true))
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
    // Cold night variants compile serially on some desktop drivers. Only shader preparation can borrow this time.
    shaderTimeoutMs: !phone && (graphics.activeTier === 'ultra' || graphics.activeTier === 'high') ? 360_000 : undefined,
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
        await streetKept?.neighborhoodReady
        await playFeat?.ensurePlayFeatures()
        await playFeat?.walkIn?.warm?.()
      },
    })
  }
  if (honestBoot) {
    // The pipelines a first storefront, car normal map or destruction would compile in play, made behind the loader on every device (#1878).
    for (const provider of firstUseWarmupProviders({ device, format: gpu.sceneFormat, query, off, phone })) {
      bootGate.registerShaderProvider(provider)
    }
  }
  compat.define({
    get bootGate() { return gpuSvc.bootGate?.snapshot() ?? null },
    registerShaderProvider: (provider: ShaderWarmupProvider) =>
      gpuSvc.bootGate ? gpuSvc.bootGate.registerShaderProvider(provider) : pipelines.registerWarmupProvider(provider),
  })
  if (honestBoot) {
    bootGateDone = bootGate.run().then((snap) => {
      if (snap.ready && (handoffRequested || (!arrivalAsked && !isIntroAct)) && !ctx.signal.aborted && !deviceLoss.isLost()) {
        finishLoadingWithGate()
      }
      return snap
    })
  }

  localUi.resetting.add(() => {
    carEntry?.reset()
    stuntHud.reset()
    localUi?.carSummon.clear()
    cs.pillarsResetHook?.()
    worldUi.telemetry?.edit({ op: 'reset' })
  })

  // 14. Flight recorder, feedback UI, `engine.carplay` & `engine.scenarios`.
  const hsm = getActiveAppHsm()
  const telemetrySys = createTelemetrySystem({
    query, report, gpu, controls, over, pose, view: () => camera.view(), march, me, alive, world, folkClock,
    core, getInner, spent: frameLoop.spent, debris, smoke, marine, first,
    afterDissolve: pipelines.afterDissolve, firstPicture: pipelines.firstPicture,
    scenarioAsked, stuntHud, car, fineCar, tempo, streaks, summonCarNow: localUi.summonCarNow,
    carWheels, smoothing, carplay, mover, make, strike, cut: cs.cut, reset: localUi.reset,
    force: moverBridge.force, sparks: moverBridge.sparks, loose, firstStill: camera.firstStill,
    isMenuPaused: frameLoop.isMenuPaused, getFov: () => camera.fov,
    getStreetLife: () => streetKept?.streetLife ?? null, getSocial: () => playFeat?.social ?? null,
    getMapSys: () => mapNav.mapSys, getSettingsOpen: () => Boolean(worldUi.realmControls?.settingsOpen),
    getResetInProgress: () => worldUi.resetInProgress, getHour: () => atmos.hour, getActiveTier: () => graphics.activeTier,
    getPlayHudMode: () => worldUi.playedHud?.mode ?? null,
    getLosses: () => ({
      movers: localUi?.moversLost ?? 0, shadows: personShadow.shadowLossesTotal, smoothers: smoother.losses,
      moverFailure: moverBridge.lastMoverFailure, shadowReason: personShadow.lastShadowReason, smootherReason: smoother.lastReason,
    }),
    getFrameState: () => ({
      frameMs: frameLoop.frameMs, gpuMs: frameLoop.gpuMs, totalGpuMs: frameLoop.totalGpuMs, cpuMs: frameLoop.cpuMs,
      workCpuMs: frameLoop.workCpuMs, presentWaitMs: frameLoop.presentWaitMs, scale: graphics.scale,
      bodies: sim.bodies, burning: moverBridge.burning, resting: camera.resting,
      paused: hsm.simPaused, asleepUnsupported: moverBridge.asleepUnsupported,
    }),
    getGpuPassMs: () => frameLoop.gpuPassMs,
    getDevice: () => gpuSvc.device ?? gpu.device,
    getMoverState: () => ({
      ticking: sim.ticking, tickSentAt: sim.tickSentAt,
      waiting: moverBridge.waiting, wasmBytes: moverBridge.moverWasmBytes,
    }),
    getInvisibleHit: () => moverBridge.invisibleHit,
    ensureBodyCount: (min) => { sim.bodies = Math.max(sim.bodies, min) },
    onTelemetryReady: (recorder, feedback) => { worldUi.telemetry = recorder; worldUi.feedback = feedback },
    compat,
  })
  gpuSvc.addLifecycleHook({
    rebind: (next) => { telemetrySys.rebindDevice(next.device) },
  })
  await playFeat.ready
  await telemetrySys.ready

  const studioWanted =
    !podiumHost
    && query.get('studio') !== '0'
    && (query.get('studio') === '1' || /(?:^|#|&)studio=/.test(location.hash) || (!navigator.webdriver && !!document.querySelector('meta[name="vw-studio"]')))

  function startRacingFeature(id: 'tireRubber', init: TireRubberInit): TireRubberFeature
  function startRacingFeature(id: 'racingMix', init: RacingMixInit): RacingMixFeature
  function startRacingFeature(id: 'tireRubber' | 'racingMix', init: TireRubberInit | RacingMixInit) {
    return 'stamp' in init ? features.start('tireRubber', init) : features.start('racingMix', init)
  }

  // 15. Racing mix, tyre rubber, Race Tuner (F9) & Bay Quick Races (F6), plus `engine.perf`/`rubber`/`features`.
  const racingFeatures: RacingBootDeps['features'] = {
    start: startRacingFeature,
    registerAndStart: (feature, init) => features.registerAndStart(feature, init),
  }
  racingBoot = await initRacingBoot({
    // A Quick Race can move the player after the arrival loader has gone away.
    // Reuse its world and collision checks before starting the countdown.
    async waitForGrid(x, z) {
      if (!STREAM) return
      const stop = performance.now() + (phone ? 30_000 : 20_000)
      if (!await moverBridge.waitMoverCollision(x, z, undefined, stop - performance.now())) throw new Error('Race collision tiles unavailable')
      while (performance.now() < stop) {
        const progress = (gpuSvc.world ?? world).spawnRadiusProgress([x, 0, z], spawnRadiusM * M)
        if (progress.total && progress.done) return
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      throw new Error('Race grid still loading')
    },
    features: racingFeatures, alive, me, march, pacing, controls, over, world, marine, device,
    sceneFormat: gpu.sceneFormat, studioWanted, far, core, pose, mover, getInner,
    getShadow: () => personShadow.shadow, getPillars: () => cs.pillars, getEars: () => pipelines.ears,
    getStreetLife: () => streetKept?.streetLife ?? null, getPoliceFeat: () => playFeat?.police ?? null,
    getHour: () => atmos.hour, setHour: (h) => atmos.setHour(h), make, registerStudio,
  })
  Object.defineProperty(worldUi, 'racing', { get: () => racingBoot?.racing ?? null, configurable: true, enumerable: true })
  const syncPlay = () => pwa.play.update(hsm.engaged && !hsm.topModal && !hsm.simPaused && !hsm.keysShut,
    !!alive.riding && (alive.riding.controls ?? 'drive') === 'drive' || racingNow())
  hsm.subscribe(syncPlay)
  frameLoop.watchers.add(syncPlay)
  if (!globalThis.VW_LANDING) void pipelines.afterLoaderGone.then(() => gameLaunches(link => {
    if (link.kind === 'lobby' || link.kind === 'resume') return // boot handles joining and saved arrivals
    first?.engage()
    if (link.kind === 'garage') {
      void playFeat?.ensurePlayFeatures().then(() => playFeat?.phone?.openApp('garage'))
        .catch(() => over.notice('Garage could not open.'))
    } else if (racingBoot?.ensureRacing) {
      void racingBoot.ensureRacing().then(r => r.openMenu(link.id)).catch(() => over.notice('Quick Race could not open.'))
    } else over.notice('Quick Race is unavailable in this world.')
  }))
  compat.defineProp('raceTuner', { get: () => racingBoot?.raceTuner ?? null, configurable: true, enumerable: true })
  compat.attach({
    avatar,
    features,
    perf: {
      get tier() { return pacing.tier }, get mode() { return pacing.mode }, set mode(m: 'quality' | 'performance') { pacing.setMode(m) },
      get profile() { return pacing.profile }, get rate() { return pacing.rate }, set rate(fps: number) { graphics.graphics.resolution.set({ target: fps }) },
      get lockedFps() { return pacing.lockedFps }, get refreshHz() { return pacing.refreshHz }, get interval() { return pacing.interval },
      get motionBlur() { return pacing.motionBlur }, set motionBlur(strength: number) { pacing.setMotionBlur(strength) },
    },
    rubber: { get stamped() { return tireRubber.stamped } },
  })

  // 16. Workbench / Studio IDE (`!LOCAL && (stageWorkbench || studioWanted)`).
  const applyKnobsToSubsystems = () => {
    const kv = march.knobs.values
    march.tubeLights.setKnobOverrides(kv.tubeIntensity, kv.floorGloss)
    smoke.smokeGain = kv.smokeGain
    smoke.flameGain = kv.flameGain
    blit.setExposureScale(kv.exposure)
  }
  bootWorkbenchAndStudio({
    stageWorkbench, studioWanted, podiumHost, query, canvas, device, core, getInner, world, nearLevels,
    sceneFormat: gpu.sceneFormat, addLifecycleHook: (hook) => gpuSvc.addLifecycleHook(hook),
    nearMain, march, marine, falling, alive, pose, view: () => camera.view(), controls,
    watchers: frameLoop.watchers, graphics: graphics.graphics, firstPicture: pipelines.firstPicture,
    roadTracks, carWheels, smoke, debris, moving, asked: moverBridge.asked, shocks, cuts, shotFolkSeeds,
    spoiled, far, mover, studioWaiting, registerStudio, getPodiumActive, setPodiumActive,
    getStreetLife: () => streetKept?.streetLife ?? null, getNeighborhood: () => streetKept?.neighborhood ?? null,
    getMoverWorker: () => moverBridge.moverWorker, getSkyLut: () => pipelines.skyLut,
    getCleave: () => cs.cleave, getRubble: () => cs.rubble,
    getHour: () => atmos.hour, setHour: (h) => atmos.setHour(h), setSunAngles: (az, el) => atmos.setSunAngles(az, el),
    getFov: () => camera.fov, setFov: (v) => { camera.fov = v },
    getBodies: () => sim.bodies, setBodies: (b) => { sim.bodies = b },
    getBurning: () => moverBridge.burning, setBurning: (b) => { moverBridge.burning = b },
    getLying: () => moverBridge.lying, clearLying: () => { moverBridge.lying = [] }, clearPutting,
    setRunning: (r) => { moverBridge.running = r }, setFlames: (f) => { sim.flames = f },
    setLastBlast: (b) => { cs.lastBlast = b },
    setGrassNeedsRefresh: (r) => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.grassNeedsRefresh = r },
    setWorkbenchLights: (fn) => localLights.setWorkbenchLights(fn),
    setPodiumPicturePending: (p) => { frameLoop.podiumPicturePending = p },
    setSourceDisplay: (pass) => { worldUi.sourceDisplay = pass },
    ensurePodiumRefl: () => pipelines.ensurePodiumRefl(), resetTaa: () => gpuSvc.pipelines?.resetTaa(),
    applyKnobsToSubsystems, probePixels, smoothen, loadHeroRenderer: () => pipelines.loadHeroRenderer(),
    setWeather: (w) => {
      const sky = worldUi.realmControls?.sky as { set?(s: string): void } | undefined
      sky?.set?.(w)
    },
    compat,
    onStudioBooted: (studio) => { worldUi.studio = studio },
  })

  // 17. Portal, realm wheel & scripted benchmark flight (`?fly=1`).
  await bootPortalAndFlight({
    gpu, device, query, canvas, far, realm, world, march, pose, began, eyeFine: camera.eyeFine,
    people, townsfolk, core, folkClock, ownLook: atmos.ownLook, sunOf: atmos.sunOf, directOf, moonFor,
    setPaused: (on) => { frameLoop.paused = on }, me, over, controls, beginRealm,
    getEnterRealm: () => realmsMaking.enterRealm, setEnterRealm: (fn) => { realmsMaking.enterRealm = fn },
    joined, getFlags, setPortalToggle: (fn) => { portalToggle = fn },
    setPortalDraw: (fn) => { worldUi.portalDraw = fn }, setPortalLights: (fn) => localLights.setPortalLights(fn),
    flying, report, post, street, view: () => camera.view(),
    getFrameMs: () => frameLoop.frameMs, getGpuMs: () => frameLoop.gpuMs, getScale: () => graphics.scale,
    watchers: frameLoop.watchers, setSaying: (text) => { frameLoop.saying = text }, blast,
    getWaiting: () => moverBridge.waiting, loose,
    getLyingCount: () => moverBridge.lying.length, getPuttingCount: () => moverBridge.putting.length, fell,
    compat,
  })
}
