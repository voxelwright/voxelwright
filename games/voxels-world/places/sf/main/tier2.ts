// Tier 2 post-picture composition root (#840): loaded dynamically after initial world frame / paint
// so gameplay, vehicles, spells, combat, UI panels, streaming residents, telemetry, racing, Studio,
// and portal/flight modules stay completely off the Frame 1 bundle & critical path.
import { touchGrass } from '../../../../../engine/page/grass-touched.ts'
import type { PlayerHealth, PlayerDeath } from '../../../../../engine/page/damage-events.ts'
import type { EngineContext } from '../../../../../engine/runtime/create-engine.ts'
import { behind, STALL_MS } from './behind-loader.ts'
import { huskStreet, huskStreetModels, huskVariantFor, setHuskStreet } from '../../../../../engine/page/husk-car.ts'
import type { AvatarController, AvatarControllerDeps } from '../../../../../engine/page/avatar-api.ts'
import { mySkin } from '../../../../../engine/page/player-look.ts'
import { createWalkBack } from '../../../../../engine/page/ragdoll-bridge.ts'
import { ON as BAY_ON, WORLD } from '../../../../../engine/page/bay.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import { materials, palette, type View } from '../../../../../engine/page/march.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { Person } from '../../../../../engine/page/people.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Shock } from '../../../../../engine/page/residents.ts'
import type { StudioExtension } from '../../../../../engine/page/studio/types.ts'
import { directOf, moonFor } from '../../../../../engine/page/main/atmosphere.ts'
import type { BootGateController } from './boot-gate.ts'
import { goal as homecomingGoal, startAsked } from '../../../../../engine/page/homecoming.ts'
import { save } from '../../../../../engine/page/save.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { carDoorsTold } from '../../../../../engine/page/car-told.ts'
import { friendsFire } from './friends-fire.ts'
import { createCombatAndSpells, type CombatSpellsController } from './combat-spells.ts'
import { createLivingWiring } from './living-wiring.ts'
import { createCarEntryRuntime, type CarEntryRuntime } from './car-entry-runtime.ts'
import { createLocalRealmUi, type LocalRealmUiController } from './local-ui.ts'
import { createMapNav } from './map-nav.ts'
import { createMapPeople } from './map-people.ts'
import { createMoverBridge, createPersonShadow } from './physics-bridge.ts'
import { runPacedSlices, secondarySliceDelayMs } from './pipelines.ts'
import { createPlayFeatures, type PlayFeaturesController } from './play-features.ts'
import type { createRecovery } from './recovery.ts'
import type { KnockedOut } from './knocked-out.ts'
import { getActiveAppHsm } from '../../../../../engine/runtime/app-hsm.ts'
import type { RacingBootHandle } from './racing-boot.ts'
import { bootPortalAndFlight, createRealmsAndMaking } from './realms-making.ts'
import type { GameServices } from './services.ts'
import { createSmoother } from './smoother.ts'
import { createStreetAndKept, type StreetKeptController } from './street-kept.ts'
import { bootWorkbenchAndStudio } from './stage-boot.ts'
import { createTelemetrySystem } from './telemetry.ts'
import { warmStreetVelocity } from '../../../../../engine/page/perf-mode.ts'
import { gettingUp } from './folk-rise.ts'
import { wireTier2BootGate } from './tier2-boot-gate.ts'
import { bootTier2HuskStreet, isHuskBootCovered } from './tier2-husk-residency.ts'
import { loadTier2DeferredModules, rebindTier2Gpu, wireTier2RacingAndShell, wireTier2Recovery, type RetainedFolkProviders } from './tier2-recovery.ts'
import { createToolsAndApi } from './tools-api.ts'
import { outOfHand } from './local-strike.ts'
import { jetpackFound, liftOf } from '../jetpack-kept.ts'
import { bindNoclipCommand } from '../noclip.ts'
import { jetpackFeature } from '../features/jetpack.ts'
import { isReducedMotion } from '../../../../../engine/page/hud-shell.ts'
import { EXPERIMENTAL_TOOLS } from '../../../../../engine/page/weapon-roster.ts'
import { paceExtension, paceProbe, paceReset, paceStatus } from '../../../../../engine/page/pace-probe.ts'
import { FINE, M } from '../../../../../engine/page/main/types.ts'
import { sharedSky } from '../../../../../engine/page/shared-sky.ts'
import { worldMarks } from '../../../../../engine/page/world-marks.ts'
import { cellDrawnAt } from '../../../../../engine/page/world.ts'
import { sparedPassenger, wirePassive } from './passive-mode.ts'

declare global {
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
    if (active) void gpuSvc.pipelines?.falling?.warmReflection()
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
  let knocked: KnockedOut | null = null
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
    // (Among others they lie there first: knocked-out.ts.)
    if (knocked) knocked.begin(death); else recovery?.onDeath(death)
  }, () => !recovery || recoveryBusy() || policeOutcome() || racingNow() || getPodiumActive() ||
    worldUi.resetInProgress || !(first?.engaged ?? true) || (far !== null && !far.live))

  // People walk back to their place on the street after a ragdoll lets go far from it (#1059).
  const walkBack = createWalkBack()
  const observeNpcFolk = (src: (v: View, s: number) => readonly Person[], outdoorOnly = false) => {
    // Reusable scratch output array + per-seed patched Person pool: avoids `list.map(p => ({ ...p }))` every frame
    // once any NPC has been shot (`shotFolkSeeds.size > 0`), returning `list` untouched when nothing in it changes (#1491).
    const out: Person[] = []
    const patched = new Map<number, Person>()
    return (v: View, s: number): readonly Person[] => {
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
          const tumble = combatSpells?.folkRise.drawn(p.seed)
          const ragdollPose = tumble ? undefined : r.poseFor(p.seed)
          const shot = shotFolkSeeds.has(p.seed)
          const walked = walkBack.step(p, tumble ? { feetPos: [...('limbs' in tumble ? tumble.feetPos : tumble.at)] } : ragdollPose, s)
          if (tumble) {
            next = gettingUp(p, tumble)
            folkSeen.set(p.seed, next)
          } else if (walked !== p) {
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
    { car, fineCar, wornLooks }, { stunts },
    { behindAt, person, jumpSpeedOf }, { shots }, { ball, boxes: boxEdit, clusterBoxes, fineRows, rows, splitWideRemovals, stream },
    { NAMED }, { restedRows, rowsOf, thing }, { lent, sharedLent }, { presence, seedOf }, { rehireDelay },
    { createToldScratch, extrapolatePose, read, readInto }, { hands }, { before: beforeEye, block, inHand: carried },
    { making }, { kept }, { signs }, { gather }, { things }, { asker, later },
    { carColors, carModels, createCarSummon, defaultCar, lookOf, summonKey }, { fleetModels, meshFleet }, { footing },
    { refitLook }, { introPlant }, { coatOf, paintName }, { forgetPlace, introAddress, remember, replayIntro },
  ] = await loadTier2DeferredModules()
  if (gpuSvc.gpuGeneration !== bootGen) {
    await gpuSvc.recoverReadyPromise
    return bootTier2(ctx, gameplay)
  }

  // 2. Instantiate deferred overlay GPU passes & push them back onto `pipelines` refs.
  const phoneMin = () => phone && graphics.activeTier === 'min'
  const warmVelocity = () => warmStreetVelocity(phoneMin(), introAsked, graphics.upscaleMode)
  const [debris, smoke, water, shade, roadTracks, falling, marine, folk, staff, carWheels] = await Promise.all([
    pipelines.debris ? Promise.resolve(pipelines.debris) : crumbs(device, gpu.sceneFormat, { ...deferPass, localLights: march.localLights.buffer }),
    pipelines.smoke ? Promise.resolve(pipelines.smoke) : puffs(device, gpu.sceneFormat, undefined, deferPass),
    pipelines.water ? Promise.resolve(pipelines.water) : flowing(device, gpu.sceneFormat, undefined, deferPass),
    pipelines.shade ? Promise.resolve(pipelines.shade) : under(device, gpu.sceneFormat, { ...deferPass, world: () => ({ globals: march.globals, sunMap: march.sun.all }) }),
    pipelines.roadTracks ? Promise.resolve(pipelines.roadTracks) : tracks(device, gpu.sceneFormat, deferPass),
    pipelines.falling ? Promise.resolve(pipelines.falling) : pieces(device, gpu.sceneFormat, march, {
      ...deferPass, warmVelocity: warmVelocity(),
      warmReflection: !phoneMin() || getPodiumActive(),
    }),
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
  if (!stageWorkbench && query.get('shader_warm') !== '0') {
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

  // Sculpted street cars (#2161, #2239) stream by need on the shared mesh car pass (husk-street.ts).
  const huskVariant = huskVariantFor(query, phone, budgetTier)
  const huskModels = huskStreetModels(query, undefined, LOCAL?.sculpted)
  const honestBoot = Boolean(LOCAL && !stageWorkbench && !getPodiumActive())
  let arrivalGoalCells: readonly [number, number, number] | null = null
  if (honestBoot && arrivalAsked) {
    // Prime the arrival landing destination immediately so Stage 1 and HSK1 residency warm the actual
    // landing neighborhood (e.g. North Beach) from t=0 instead of Ina Coolbrith Park (#1611, #1645).
    const g0 = homecomingGoal(save.get('place'), save.get('car'), LOCAL?.id ?? null, undefined, startAsked(query))
    arrivalGoalCells = [Math.round(g0.x * M), 1800, Math.round(g0.z * M)]
    if (!camera.ahead) camera.ahead = arrivalGoalCells
  }
  const getPriorityHuskModels = (): readonly string[] => {
    const covered = isHuskBootCovered()
    const hasLiveHusk = Boolean(livingWiring?.alive.things.some((t) => t.alive && t.husk))
    if (!covered && hasLiveHusk) return []
    const out: string[] = []
    if (introAsked) {
      out.push(query.get('route') === '101' ? 'suv' : 'toro_furia_60')
      const introRec = save.get('intro')
      if (introRec?.state === 'unseen' && introRec.bay && 'driver' in introRec.bay && introRec.bay.driver?.starter) {
        out.push(introRec.bay.driver.starter)
      }
    } else if (covered || !hasLiveHusk) {
      const savedCar = save.get('car'), start = arrivalAsked ? startAsked(query) : null
      if (start) out.push(start.car.kind.model)
      else if (savedCar && savedCar.realm === (LOCAL?.id ?? null) && savedCar.car.from !== 'other') {
        out.push(savedCar.car.model)
      }
    }
    return out
  }
  let resolveHuskWarm!: (ok: boolean) => void
  const huskWarmPromise = new Promise<boolean>((resolve) => { resolveHuskWarm = resolve })
  // Once at boot, and again on the device that replaces a lost one: the street pass and what it holds go with the old one.
  const bootHuskStreet = (dev: GPUDevice, sceneFormat: GPUTextureFormat) => {
    const gen = gpuSvc.gpuGeneration
    bootTier2HuskStreet({
      device: dev, sceneFormat, huskModels, shippedSculpted: LOCAL?.sculpted, huskVariant, query, compat,
      phoneMin,
      warmShadows: !phone || pipelines.dynShadowsEnabled,
      stale: () => gpuSvc.gpuGeneration !== gen || ctx.signal.aborted,
      setHuskStreet, resolveHuskWarm,
      getEye: () => camera.ahead ?? camera.view().eye,
      getPriorityModels: getPriorityHuskModels,
      isCovered: isHuskBootCovered,
      collectDemand(eye, out) {
        streetKept?.streetLife?.huskNeeds(eye, out)
        livingWiring?.alive.huskNeeds(eye, out)
      },
    })
  }
  bootHuskStreet(device, gpu.sceneFormat)

  const ragdolls = new RagdollLiveController({ nowMs: () => simClock.nowMs() })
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

  const wake = () => moverBridge.wake()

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
    getStreetTrees: () => pipelines.streetTrees,
    getPoliceFeat: () => playFeat?.police ?? null, getLocalRagdolls: () => combatSpells?.localRagdolls ?? false,
    getThrown: () => ragdolls.middles(),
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
    onCollision: (speed, at, inVehicle, driven) => {
      if (sparedPassenger(driven)) return
      // Thrown out of a car, what hits them is felt by the ragdoll (car-bailout.ts), not by the body waiting under it nor,
      // in the answer that brings both, by the seat they have just left: the empty car's crash was theirs a second time.
      const hit = () => {
        if (playerHealth.damage({ kind: 'collision', speed, inVehicle }, { x: at[0], z: at[2] })) combatSpells?.onPlayerDamage({ x: at[0], z: at[2] }, 0.65)
      }
      if (carEntry) carEntry.crashed(hit)
      else hit()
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
    onLoosePiecesStep: (born, movingPieces, goneIds, bySbv) => {
      if (!bySbv) playFeat?.pursuitBreakers?.observePieces(born, movingPieces, goneIds)
      playFeat?.adBoards?.observePieces(born, movingPieces)
    },
    shots, createToldScratch, extrapolatePose, readInto, rehireDelay, ball, boxEdit, clusterBoxes, rows, splitWideRemovals, strikePedestrians,
  })
  moverBridge.setMoverLost(() => {
    localUi?.moverLost()
    playFeat?.pursuitBreakers?.reset()
    playFeat?.adBoards?.observePieces([], new Map())
    // A transfer interrupted during backoff cannot save the old car.
    // The replacement has now discarded the old bodies and their ids.
    localUi?.remembering.hold('pickup', false)
  })
  const { far, mover, moving, went, streaks, hue, change, put, strike, struck, blast, fell, leaning, clearPutting, blockIfShielded } = moverBridge
  // A shared city's hour and weather, before anything else of a frame (shared-sky.ts). (Its middle is where people meet, realm.json.)
  if (far) {
    const skyStep = sharedSky({ far, march, atmos, middle: 516_150 })
    skyStep()
    frameLoop.watchers.add(skyStep)
  }

  // 4. Async mesh/surface smoother worker pool.
  const smoother = createSmoother({
    lent, sharedLent, refit: (...args) => falling.refit(...args),
  })
  const { lookFaces, smoothing, facePool, askSmoother, prebakeLook, smoothen } = smoother

  // Living subscribes to shared records as it starts. Realms feeds the same registry once it starts.
  const made = things()

  // 5. Living entities, stunts, shade ellipses, car wheel telemetry.
  livingWiring = createLivingWiring({
    getInner, lay: (edit) => playFeat?.layCells(edit) ?? 0,
    query, core, mover, far, controls, over, pose, march,
    getMe: () => personShadow.me,
    moving, went, wheelsOff: moverBridge.wheelsOff, lookFaces, smoothing, smoothen,
    refitNow: query.get('refitnow') === '1', falling, smoke, debris, roadTracks, tireRubber, racingMix, hue,
    wake, worldPace: () => combatSpells?.worldPace() ?? 1,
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
    getRacing: () => racingBoot?.racing ?? null, getEars: () => pipelines.ears,
    getIntro: () => worldUi.intro,
    living, stunts, thing, refitLook, drawsWheels, rollsOnCarWheels, engineVent, engineVentRest, engineOut, introPlant,
    onEnterThing: (t) => carEntry?.startForLiving(t) ?? false,
    onExitThing: (t) => carEntry?.exitLiving(t) ?? false,
    onEnterSeat: (t, seat) => seat !== 'driver' && (carEntry?.takeSeat(t, seat,
      () => { alive.mount(t, { byPlayer: true, seat, granted: true }); return 'mounted' },
      // (The world has kept the seat for them since they asked.)
      () => { if (t.ref) void far?.ride(t.ref, false) }) ?? false),
    onLostSeat: (ref) => carEntry?.lostSeat(ref) ?? false,
    onLeaveSeat: (t, seat) => seat !== 'driver' && (carEntry?.leaveSeat(t, seat, () => alive.mount(null, { keepEyePosition: true, keepHeld: true })) ?? false),
    exitWaits: (t, now) => carEntry?.exitWaits(t, now) ?? false,
    exitDropped: () => carEntry?.exitDropped(),
    suppressEnter: () => Boolean(carEntry?.active),
  })
  const { alive, stuntHud, shades, wheelVehicles, groundUnder, loose } = livingWiring

  // 6. Player body, shadow core worker, shared presence & settlement.
  personShadow = createPersonShadow({
    query, canvas, far, mover, mainBudget: MAIN_BUDGET, core, getInner, world, folk, takenOff,
    controls, over, pose, march, first, joined, report, isLost: () => deviceLoss.isLost(),
    getResetInProgress: () => worldUi.resetInProgress, wakeBodies: () => { if (!far) wake() }, dead: () => playerHealth.health === 0,
    getAlive: () => alive, getTelemetry: () => worldUi.telemetry, jumpEye, setFov: (v) => { camera.fov = v },
    arms: () => combatSpells?.arms() ?? null, carWay: () => carEntry?.told, carLands: () => carEntry?.landsAt, settling: () => carEntry?.settling ?? null,
    tripping: () => { const at = mapNav?.entryCtrl?.state; return at === 'going' || at === 'leaving' },
    onFoot: (event) => {
      pipelines.ears?.environment.feet(event)
      // (A hand or a shoe on a wall leaves no track, and is no fall.)
      if (event.kind !== 'step' && event.kind !== 'land') return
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
      playerHealth.damage({ kind: 'fall', speed: event.speed, jumpSpeed: jumpSpeedOf(personShadow.me.can), rolls: event.rolls }, { x, z })
    },
    setInTheWay: (fn) => { inTheWayFn = fn }, person, behindAt, presence, seedOf, named: NAMED, read, rehireDelay,
  })
  const { others, remoteActors, me, arrival, settle } = personShadow
  // (The generated town has no bridge to find a jetpack on: there the eye flies free, as it always has.)
  me.lift = BAY_ON ? liftOf(query) : 'free'
  bindNoclipCommand({
    hud: over,
    me,
    alive,
    baseLift: () => (BAY_ON ? (query.get('jetpack') === '1' || jetpackFound() ? 'jet' : null) : 'free'),
    disabled: () => worldUi.resetInProgress,
    watch: (fn) => frameLoop.watchers.add(fn),
  })
  features.registerAndStart(jetpackFeature, {
    me, setFlightLens: camera.setFlightLens, still: isReducedMotion, ears: () => pipelines.ears,
    // (Asked for each time: a lost GPU makes them anew.)
    smoke: { steam: (at, n) => pipelines.smoke?.steam(at, n), dust: (at, r, n, colour) => pipelines.smoke?.dust(at, r, n, colour) },
    spray: () => { if (!pipelines.roosterParticles && !phone) pipelines.ensureRoosterParticles(); return pipelines.roosterParticles }, day: () => march.day,
    wakes: () => { if (!pipelines.shallowWaterWakes && !phone) pipelines.ensureShallowWaterWakes(); return pipelines.shallowWaterWakes },
    ground: (x, z) => { const g = core.ground_at(Math.round(x), Math.round(z)); return BAY_ON && g < -4 ? null : g },
    // (As a jump from a car hurts: by the blow, and never to death. The fall after it may, and the parachute is for that.)
    hurt: (speed, at) => { if (playerHealth.damage({ kind: 'bailout', speed, had: 0 }, at)) combatSpells?.onPlayerDamage(at, 0.65) },
  })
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
    bailout: {
      ragdolls: () => pipelines.ragdolls,
      throwOut: far ? null : (bail) => combatSpells?.throwOut(bail) ?? Promise.resolve(0),
      limbs: () => combatSpells?.limbs ?? null,
      middleOf: (thing) => alive.where(thing)?.at ?? null,
      hurt: (hit, at) => { if (playerHealth.damage(hit, at)) combatSpells?.onPlayerDamage(at, 0.65) },
    },
  })

  // 7. World map, minimap, Places API & CarPlay startup.
  mapNav = createMapNav({
    device, gpu, controls, over, march, alive, me, pose, core, getInner, mover,
    getShadow: () => personShadow.shadow, nearMain, jumpEye, first, seen, arrivalAsked, stageWorkbench,
    nearPicture: pipelines.nearPicture, afterDissolve: pipelines.afterDissolve, watchers: frameLoop.watchers, features,
    getRacing: () => racingBoot?.racing ?? null, getPoliceFeat: () => playFeat?.police ?? null,
    playLayer: (ctx2d, map) => playFeat?.mapLayer(ctx2d, map),
    getGaragesFeat: () => playFeat?.garages ?? null, getStoresFeat: () => playFeat?.autoStores ?? null, getAdBoardsFeat: () => playFeat?.adBoards ?? null,
    getPaused: () => frameLoop.renderPaused,
    getCleave: () => combatSpells?.cleave ?? null, getResetTeardown: () => localUi?.resetTeardown ?? null,
    getResetGen: () => localUi?.resetGen ?? 0, getResetInProgress: () => worldUi.resetInProgress,
    getTelemetry: () => worldUi.telemetry, getLoaderDismissed: () => pipelines.loaderDismissed,
    getEars: () => pipelines.ears, getHour: () => atmos.hour, getPillars: () => combatSpells?.pillars ?? null,
    getFlags, setFlags,
    people: createMapPeople({
      everyone: () => others?.everyone() ?? null, alive, me, pose,
      keptCar: () => localUi?.carSummon.car ?? null,
      busy: () => playerHealth.health <= 0 ? 'Get back on your feet first' : playFeat?.police?.active ? 'Not while the police are after you' : racingNow() ? 'Not during a race' : null,
    }),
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
    getRacing: () => racingBoot?.racing ?? null,
    inRoom: (cx, cz) => playFeat?.inRoom(cx, cz) ?? false, getPlayedHud: () => localUi?.playedHud ?? null,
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
    isPlayerDead: () => playerHealth.health === 0, aimed: others ? () => others.aimed() : undefined,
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
    drawnBody: (seed) => folk.characters?.drawnBody(seed) ?? null,
  })
  if (others) others.cars = carDoorsTold((ref) => { const car = alive.things.find((t) => t.ref === ref && t.alive); return car && carEntry ? carEntry.targetOf(car) : null }, (x, z, refY) => groundUnder(x, refY + 10, z))
  if (far && others) wirePassive({ far, others, folk, alive, say: (line) => over.notice(line, 5000) })
  if (others) others.ondeed = friendsFire({ smoke: () => gpuSvc.pipelines?.smoke ?? smoke, combat: () => combatSpells?.combat ?? null, ears: () => pipelines.ears, trace: (from, way, reach, seed) => combatSpells?.traceFrom(from, way, reach, seed) ?? null })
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
  folk.mounts = () => jetpackFeature.mounts(folk.ownGhost?.())
  const retainedFolk: RetainedFolkProviders = { from: [], footGround: null, viewWeapon: undefined, mounts: undefined, ownGhost: undefined, noVoxelFigures: undefined }
  gpuSvc.addLifecycleHook({
    destroy() {
      const safe = (fn?: () => void) => { try { fn?.() } catch { /* old device already lost */ } }
      // Buffer incoming mover edits before GPU recovery snapshots & destroys the old World.
      safe(() => moverBridge.pauseForRecovery())
      // Snapshot CPU gameplay providers attached to live `folk` before the old GPU People renderer is destroyed.
      const curFolk = gpuSvc.pipelines?.folk
      if (curFolk) {
        retainedFolk.from = [...curFolk.from]
        retainedFolk.footGround = curFolk.footGround ?? null
        retainedFolk.viewWeapon = curFolk.viewWeapon
        retainedFolk.mounts = curFolk.mounts
        retainedFolk.ownGhost = curFolk.ownGhost
        retainedFolk.noVoxelFigures = curFolk.noVoxelFigures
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
      safe(() => carplay.unit?.destroy?.())
      const hs = huskStreet()
      if (hs) {
        setHuskStreet(null)
        safe(() => hs.unload?.())
      }
      Object.defineProperties(worldUi, {
        neighborhood: { value: null, writable: true, configurable: true, enumerable: true },
        walkIn: { value: null, writable: true, configurable: true, enumerable: true },
        racing: { value: null, writable: true, configurable: true, enumerable: true },
      })
      bindCombatServices(false)
    },
    rebind: (next) => rebindTier2Gpu(next, {
      gpuSvc,
      worldUi,
      moverBridge,
      bootHuskStreet,
      getToolsApi: () => toolsApi,
      retainedFolk,
      getPlayFeat: () => playFeat,
      getCombatSpells: () => combatSpells,
      getStreetKept: () => streetKept,
      getRacingBoot: () => racingBoot,
      getAvatarCtrl: () => avatarCtrl,
      bindCombatServices,
    }),
  })

  const cs = combatSpells
  // 10. Tools bar, spells, `recore`, fine edits & compatibility harness API.
  toolsApi = await createToolsAndApi({
    query, canvas, gpu, device, core, getInner, swapInner, applyMainBudget, nearMain, world,
    watch: (each) => frameLoop.watchers.add(each),
    getPodiumActive, getAhead: () => camera.ahead,
    setRecoreState: personShadow.setRecoreState,
    getShadow: () => personShadow.shadow, getShadowAge: () => personShadow.shadowAge,
    getShadowCoreReverted: () => personShadow.shadowCoreReverted,
    budgetTier, hasCompute, march, blit, farModel, marine, falling, folk, folkClock, clocks: { started: env.started, sim: simClock, get solving() { return sim.ticking || moverBridge.waiting > 0 } }, staff, debris, smoke, water,
    carWheels, streaks, pluginDraws, shades, groundUnder, groundSample: cs.groundSample,
    off, overlayPasses: gpuSvc.overlayRenderer!.overlayPasses, spent: frameLoop.spent, laps: frameLoop.laps,
    pacing, engineGraphics: graphics.engineGraphics,
    getScale: () => graphics.scale, setScale: (v) => { graphics.scale = v }, getFlags, setFlags,
    getHour: () => atmos.hour, setHour: (h) => atmos.setHour(h),
    getFov: () => camera.fov, getDriveFov: () => camera.driveFov,
    getLampPhaseOverride: () => localLights.lampPhaseOverride, setLampPhaseOverride: (m) => localLights.setLampPhases(m),
    getPaused: () => frameLoop.paused, setPaused: (on) => { frameLoop.paused = on },
    isMenuPaused: () => frameLoop.isMenuPaused(),
    outOfHand: outOfHand({ health: () => playerHealth.health, police: () => playFeat?.police, recovering: recoveryBusy, visiting: () => mapNav.visiting }),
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
    getLyingCount: () => moverBridge.lying.length, getLying: () => moverBridge.lying, getPuttingCount: () => moverBridge.putting.length,
    getBodies: () => sim.bodies, getBurning: () => moverBridge.burning,
    getRunning: () => moverBridge.running, getWaiting: () => moverBridge.waiting,
    getResetInProgress: () => worldUi.resetInProgress, blockIfShielded, mover,
    getMoverWorker: () => moverBridge.moverWorker,
    getTileWorker: () => gpuSvc.pipelines?.tileWorker ?? null,
    getFittings: () => gpuSvc.pipelines?.fittings ?? null,
    getNeighborhood: () => worldUi.neighborhood,
    refreshLandmarkLamps: () => atmos.refreshLandmarkLamps(),
    afterDissolve: pipelines.afterDissolve,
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
  compat.attach({ carEntry })
  sim.playHooks = { ...toolsApi.playHooks, carEntry,
    moverWorker: () => moverBridge.moverWorker,
    moverAge: () => moverBridge.moverAge,
    sayDelivered: () => localUi?.carSummon.sync(),
    beforeStunts(dt, reset) {
      carEntry?.settle(dt)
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
    limp: cs.limp, lyingAt: cs.folkRise.lying, cuts, inTheWay: () => inTheWayFn(), lookFaces, facePool,
    askSmoother, prebakeLook, detailImage, wornLooks, fleetModels,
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

  // 12. Local UI, realm reset, PlayHud, Settings panel, car summon, homecoming & mobile triggers.
  let bootGate: BootGateController | null = null
  let bootGateDone: Promise<unknown> = Promise.resolve()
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
    realmLook: atmos.realmLook, realm, signs, getSignboards: () => streetKept?.signboards ?? null,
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
    experimentalNames: EXPERIMENTAL_TOOLS,
    getCombatHitmarkers: () => cs.combatHitmarkers, setCombatHitmarkers: (v) => { cs.combatHitmarkers = v },
    mover, getMoverWorker: () => moverBridge.moverWorker, bumpMoverAge: () => { moverBridge.moverAge++ },
    setMoverPatience: (ms) => { moverBridge.moverPatience = ms },
    getShadow: () => personShadow.shadow, getShadowLossesTotal: () => personShadow.shadowLossesTotal,
    getSmootherLosses: () => smoother.losses, stale: moverBridge.stale,
    getSetDownGen: () => setDownGen, nextSetDownGen: () => ++setDownGen,
    nextFrame: streetKept.nextFrame, setDown: streetKept.setDown,
    getStreetLife: () => streetKept?.streetLife ?? null,
    getNeighborhood: () => streetKept?.neighborhood ?? null,
    decodeKept: streetKept.decodeKept, askSmoother, prebakeLook, lookFaces, carKinds: streetKept.carKinds,
    onEntryCtrl: (ctrl) => { mapNav.entryCtrl = ctrl },
    onTrips: (make) => { mapNav.makeTrips = make },
    createCarSummon, summonKey, carModels, carColors, defaultCar, fleetModels, meshFleet,
    carEye: () => lookOf(camera.view(), canvas.width / Math.max(1, canvas.height)),
    remember, forgetPlace, introAddress, replayIntro, coatOf, paintName, footing,
    place: ctx.place,
    weatherAdapter: ctx.weather,
    compat,
    getEggs: () => worldUi.eggs,
    onEggsReady: (eggs) => { worldUi.eggs = eggs },
    onRealmControlsReady: (ui) => { worldUi.realmControls = ui },
    onPlayHudReady: (hud) => { worldUi.playedHud = hud },
    getPhone: () => playFeat?.phone ?? null,
    getEmotes: () => folk.characters?.emotes ?? [],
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

  const recoveryWiring = wireTier2Recovery({
    stageWorkbench, far, gpuSvc, worldUi, env, camera, alive, personShadow, moverBridge,
    mapNav, localUi, combatSpells: cs, playerHealth, began, getPodiumActive, racingNow,
    policeOutcome, getStreetKept: () => streetKept, getPlayFeat: () => playFeat, jumpEye, jumped, waterEntry: livingWiring.waterEntry,
  })
  const prepareLanding = recoveryWiring.prepareLanding
  recovery = recoveryWiring.recovery
  knocked = recoveryWiring.knocked
  // What the player has left, for the checks and the console.
  compat.defineProp('hurt', { get: () => ({ health: playerHealth.health, out: knocked?.out ?? false, left: knocked?.left ?? 0 }), configurable: true, enumerable: true })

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
    noVoxelFigures: !stageWorkbench && Boolean(LOCAL || WORLD?.release),
    afterNearPaint: Promise.race([pipelines.afterNearPaint, pipelines.loaderDone]),
    defaultPlayerAvatar: stageWorkbench ? undefined : (LOCAL ? LOCAL.playerAvatar : WORLD?.release) ? mySkin() : undefined,
    getCharPbrLod: () => (graphics.activeFeatures.fastShade ? 'low' : graphics.activeSpec.charPbrLod),
    resetTaa: () => gpuSvc.pipelines!.resetTaa(),
  })

  // 13. Social, PhoneOS, Walk-ins, Delivery, Garages, Police & Intro Chase.
  playFeat = createPlayFeatures({
    opening: env.opening, exitOnFoot: livingWiring.exitOnFoot,
    stunts: stuntHud.engine, prepareLanding, getMoverWorker: () => moverBridge.moverWorker,
    query, device, sceneFormat: gpu.sceneFormat, core, getInner, world, getWorld: () => gpuSvc.world!, mover,
    getShadow: () => personShadow.shadow, getHeard: () => moverBridge.heard, put, change,
    touchGrass: (box) => { if (gpuSvc.sceneRenderer) touchGrass(gpuSvc.sceneRenderer, box) }, nearMain, over, controls, far, others,
    me, alive, pose, view: () => camera.view(), remoteActors, first,
    getMapSys: () => mapNav.mapSys, ensureMap: mapNav.ensureMap, getPlayedHud: () => localUi?.playedHud ?? null,
    setVehiclePreview: graphics.setVehiclePreview,
    grip: toolsApi.grip, march, marine, sky: atmos, resetTaa: () => pipelines.resetTaa(),
    getHour: () => atmos.hour, getEars: () => pipelines.ears,
    falling, features, getStreetLife: () => streetKept?.streetLife ?? null,
    getCachedPlaces: () => mapNav.cachedPlaces, ensurePlacesPayload: mapNav.ensurePlacesPayload, prebakeLook,
    onStorefrontPlacement: (fit) => streetKept?.neighborhood?.entranceFitted(fit),
    remembering: localUi.remembering,
    carSummon: localUi.carSummon, garageChoice: localUi.garageChoice, summonCarNow: localUi.summonCarNow,
    carKinds: streetKept.carKinds, carKindOf: localUi.carKindOf, onLoan: localUi.onLoan, remadeOf: localUi.remadeOf, carWheels,
    stageWorkbench, folk, avatar, observeNpcFolk, lively, garagesWanted, deliveryAsked, introAsked,
    finishLoading: finishLoadingWithGate,
    awaitBootGate: honestBoot ? () => bootGateDone.then(() => undefined) : undefined,
    laid, jumpEye,
    getFov: () => camera.fov, setFov: (v) => { camera.fov = v }, getShot: () => camera.shot, setShot: (by) => { camera.shot = by },
    smoke, debris, getCombat: () => cs.combat, getTelemetry: () => worldUi.telemetry,
    getPodiumActive, getRacing: () => racingBoot?.racing ?? null, folkSeen, shotFolkSeeds, limp: cs.limp,
    getPlayerSiren: () => playerSiren, getResetInProgress: () => worldUi.resetInProgress,
    isCarEntryActive: () => Boolean(carEntry?.active),
    recoveryBusy, playerHealth,
    onPoliceRelease: (from) => {
      recovery?.release('busted', from)
    },
    resetting: localUi.resetting, cuts,
    registerRegion: moverBridge.registerRegion,
    registerBreakaway: moverBridge.registerBreakaway,
    // (Read as they are now: a lost GPU's world, march and far model are replaced.)
    signs: {
      passes: pluginDraws, small: phone,
      strike: (at, radius) => strike(at, radius, false),
      reach: () => gpuSvc.pipelines!.farModel.reach * M,
      cell: (x, y, z) => cellDrawnAt(gpuSvc.world!.levels, camera.eyeFine([x, y, z])) / FINE,
      day: () => gpuSvc.pipelines!.march.day,
      dull: () => gpuSvc.pipelines!.march.dull,
      faced: () => gpuSvc.pipelines!.farModel.depth,
      drawn: (id) => gpuSvc.pipelines!.march.dynamicSbv?.poseOf(id) ?? null,
    },
    afterDissolve: pipelines.afterDissolve,
    firstPicture: pipelines.firstPicture, nearPicture: pipelines.nearPicture,
    place: ctx.place,
    compat,
    onIntroReady: (intro) => { worldUi.intro = intro },
  })
  Object.defineProperties(worldUi, {
    walkIn: { get: () => playFeat?.walkIn ?? null, configurable: true, enumerable: true },
    phone: { get: () => playFeat?.phone ?? null, configurable: true, enumerable: true },
    social: { get: () => playFeat?.social ?? null, configurable: true, enumerable: true },
  })

  // 13b. Boot P0 Honest 'Ready Before Camera Handoff' gate (#1611):
  const bootGateHandle = wireTier2BootGate({
    ctx, bootGen, honestBoot, phone, stageWorkbench, query, off, introAsked, arrivalAsked,
    garagesWanted, far, joined, getArrivalGoalCells: () => arrivalGoalCells,
    getHandoffRequested: () => handoffRequested, finishLoadingWithGate, huskWarmPromise,
    moverBridge, mapNav, streetKept, localUi, playFeat,
  })
  bootGate = bootGateHandle.bootGate
  const spawnRadiusM = bootGateHandle.spawnRadiusM
  bootGateDone = bootGateHandle.done

  localUi.resetting.add(() => {
    carEntry?.reset()
    stuntHud.reset()
    localUi?.carSummon.clear()
    worldMarks(march).clear()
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
    wake,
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

  // 15. Racing mix, tyre rubber, Race Tuner (F9) & Bay Quick Races (F6), plus `engine.perf`/`rubber`/`features`.
  await wireTier2RacingAndShell({
    marine, env, gpuSvc, worldUi, compat, camera, alive, personShadow, moverBridge,
    combatSpells: cs, avatar, spawnRadiusM, studioWanted, racingNow, make, registerStudio,
    getStreetKept: () => streetKept, getPlayFeat: () => playFeat,
    setRacingBoot: (handle) => { racingBoot = handle },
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
    getBodies: () => sim.bodies, setBodies: (b) => { sim.bodies = b }, wake,
    getBurning: () => moverBridge.burning, setBurning: (b) => { moverBridge.burning = b },
    getLying: () => moverBridge.lying, clearLying: () => { moverBridge.lying = [] }, clearPutting,
    setRunning: (r) => { moverBridge.running = r }, setFlames: (f) => { sim.flames = f },
    setLastBlast: (b) => { cs.lastBlast = b },
    setGrassNeedsRefresh: (r) => { if (gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.grassNeedsRefresh = r },
    setWorkbenchLights: (fn) => localLights.setWorkbenchLights(fn),
    setPodiumPicturePending: (p) => { frameLoop.podiumPicturePending = p },
    setSourceDisplay: (pass) => { worldUi.sourceDisplay = pass },
    ensurePodiumRefl: () => pipelines.ensurePodiumRefl(), resetTaa: () => gpuSvc.pipelines?.resetTaa(),
    applyKnobsToSubsystems, probePixels, smoothen,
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
