// Tier 2 GPU device-loss rebinding and player recovery wiring extracted from `tier2.ts` (#1883).
import type { AvatarController } from '../../../../../engine/page/avatar-api.ts'
import { STREAM } from '../../../../../engine/page/bay.ts'
import type { PlayerHealth } from '../../../../../engine/page/damage-events.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { RacingMixFeature, RacingMixInit } from '../../../../../engine/page/features/racing-mix.ts'
import type { TireRubberFeature, TireRubberInit } from '../../../../../engine/page/features/tire-rubber.ts'
import { M } from '../../../../../engine/page/main/types.ts'
import type { People } from '../../../../../engine/page/people.ts'
import { gameLaunches } from '../../../../../engine/page/pwa-play.ts'
import type { StudioExtension } from '../../../../../engine/page/studio/types.ts'
import { getActiveAppHsm } from '../../../../../engine/runtime/app-hsm.ts'
import type { CombatSpellsController } from './combat-spells.ts'
import type { createLivingWiring } from './living-wiring.ts'
import type { LocalRealmUiController } from './local-ui.ts'
import type { createMapNav } from './map-nav.ts'
import type { MoverBridge } from './physics-bridge.ts'
import type { PersonShadowController } from './person-shadow.ts'
import type { PlayFeaturesController } from './play-features.ts'
import { initRacingBoot, type RacingBootDeps, type RacingBootHandle } from './racing-boot.ts'
import { createRecovery, stageRecoveryGround } from './recovery.ts'
import { type HelpUp, helpUp } from './help-up.ts'
import { type KnockedOut, knockedOut } from './knocked-out.ts'
import { passiveMode } from '../../../../../engine/page/passive.ts'
import type { GameServices, GpuRebindPayload } from './services.ts'
import type { StreetKeptController } from './street-kept.ts'
import type { createToolsAndApi } from './tools-api.ts'

declare global {
}

export interface RetainedFolkProviders {
  from: People['from']
  footGround: People['footGround']
  viewWeapon: People['viewWeapon']
  mounts: People['mounts']
  ownGhost: People['ownGhost']
}

/** Rebinds Tier 2 GPU-backed subsystems onto the replacement WebGPU device after `device.lost` recovery (#1495). */
export async function rebindTier2Gpu(
  next: GpuRebindPayload,
  deps: {
    readonly gpuSvc: GameServices['gpu']
    readonly worldUi: GameServices['worldUi']
    readonly moverBridge: MoverBridge
    readonly bootHuskStreet: (device: GPUDevice, sceneFormat: GPUTextureFormat) => void
    readonly getToolsApi: () => Awaited<ReturnType<typeof createToolsAndApi>> | undefined
    readonly retainedFolk: RetainedFolkProviders
    readonly getPlayFeat: () => PlayFeaturesController | null
    readonly getCombatSpells: () => CombatSpellsController | null
    readonly getStreetKept: () => StreetKeptController | null
    readonly getRacingBoot: () => RacingBootHandle | null
    readonly getAvatarCtrl: () => AvatarController | null
    readonly bindCombatServices: (active: boolean) => void
  },
): Promise<void> {
  const { gpu: nextGpu, device: nextDevice, world: nextWorld, march: nextMarch, farModel: nextFarModel, pipelines: nextPipelines } = next
  const { gpuSvc, worldUi, moverBridge, bootHuskStreet, retainedFolk, bindCombatServices } = deps
  const playFeat = deps.getPlayFeat()
  const combatSpells = deps.getCombatSpells()
  const streetKept = deps.getStreetKept()
  const racingBoot = deps.getRacingBoot()
  const toolsApi = deps.getToolsApi()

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
    for (const provider of retainedFolk.from) nextPipelines.folk.from.push(provider)
    nextPipelines.folk.footGround = retainedFolk.footGround
    nextPipelines.folk.viewWeapon = retainedFolk.viewWeapon
    nextPipelines.folk.mounts = retainedFolk.mounts
    nextPipelines.folk.ownGhost = retainedFolk.ownGhost
  }
  // Rebind walk-in shops to the replacement device.
  if (playFeat?.walkIn && nextPipelines.falling) {
    playFeat.walkIn.rebindGpu({ device: nextDevice, format: nextGpu.sceneFormat, pieces: nextPipelines.falling, changes: nextWorld })
    Object.defineProperty(worldUi, 'walkIn', { get: () => deps.getPlayFeat()?.walkIn ?? null, configurable: true, enumerable: true })
  }
  playFeat?.adBoards?.rebindGpu({ device: nextDevice, format: nextGpu.sceneFormat })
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
  Object.defineProperty(worldUi, 'racing', { get: () => deps.getRacingBoot()?.racing ?? null, configurable: true, enumerable: true })
  if (nextNeighborhood) {
    Object.defineProperty(worldUi, 'neighborhood', { get: () => deps.getStreetKept()?.neighborhood ?? null, configurable: true, enumerable: true })
  }
  if (combatSpells?.grass && gpuSvc.sceneRenderer) gpuSvc.sceneRenderer.grassNeedsRefresh = true
  // Reload optional skinned avatars with a short wait budget so slow network fetches can never hang GPU recovery.
  const avatarCtrl = deps.getAvatarCtrl()
  if (avatarCtrl && nextPipelines.folk) {
    const avatarReload = avatarCtrl.rebindGpu({ device: nextDevice, march: nextMarch, folk: nextPipelines.folk }).catch(() => {})
    await Promise.race([avatarReload, new Promise<void>((r) => setTimeout(r, 2_000))])
  }
}

/** Wires player recovery ground-staging, occupancy checks, reset hook, and per-frame health tick. */
export function wireTier2Recovery(deps: {
  readonly stageWorkbench: boolean
  readonly far: MoverBridge['far']
  readonly gpuSvc: GameServices['gpu']
  readonly worldUi: GameServices['worldUi']
  readonly env: GameServices['env']
  readonly camera: NonNullable<GameServices['camera']['controller']>
  readonly alive: ReturnType<typeof createLivingWiring>['alive']
  readonly personShadow: PersonShadowController
  readonly moverBridge: MoverBridge
  readonly mapNav: ReturnType<typeof createMapNav>
  readonly localUi: LocalRealmUiController
  readonly combatSpells: CombatSpellsController
  readonly playerHealth: PlayerHealth
  readonly began: { readonly x: number; readonly z: number }
  readonly getPodiumActive: () => boolean
  readonly racingNow: () => boolean
  readonly policeOutcome: () => boolean
  readonly getStreetKept: () => StreetKeptController | null
  readonly getPlayFeat: () => PlayFeaturesController | null
  readonly jumpEye: (to: Partial<NonNullable<GameServices['camera']['controller']>['pose']>) => void
  readonly jumped: () => void
  readonly waterEntry: ReturnType<typeof createLivingWiring>['waterEntry']
}): {
  readonly prepareLanding: (x: number, z: number, radius: number) => Promise<(() => void) | null>
  readonly recovery: ReturnType<typeof createRecovery> | null
  /** In a shared world: who has nothing left lies there first (knocked-out.ts). */
  readonly knocked: KnockedOut | null
  /** And there anybody may help up whoever does (help-up.ts). */
  readonly hand: HelpUp | null
} {
  const {
    stageWorkbench, far, gpuSvc, worldUi, env, camera, alive, personShadow, moverBridge,
    mapNav, localUi, combatSpells, playerHealth, began, getPodiumActive, racingNow,
    policeOutcome, getStreetKept, getPlayFeat, jumpEye, jumped, waterEntry,
  } = deps
  const shell = gpuSvc.shell!
  const pipelines = gpuSvc.pipelines!
  const frameLoop = gpuSvc.frameLoop!
  const world = gpuSvc.world!
  const { controls, over } = env
  const { pose, first } = camera
  const { core, getInner } = shell
  const { me, others } = personShadow

  // A loaded page tile does not guarantee that the physics worker still
  // has the road. Hold it through a recovery, retry or courier pickup.
  async function prepareLanding(x: number, z: number, radius: number) {
    if (!STREAM) return () => {}
    const workerNow = () => far ? personShadow.shadow : moverBridge.moverWorker
    const worker = workerNow()
    if (!worker) return null
    const release = await stageRecoveryGround(worker, x, z, radius)
    if (!release || worker !== workerNow()) { release?.(); return null }
    getStreetKept()?.streetLife?.warmAt(x, z)
    return release
  }

  let recovery: ReturnType<typeof createRecovery> | null = null, knocked: KnockedOut | null = null, hand: HelpUp | null = null
  if (!stageWorkbench) {
    /** Nothing lies over the street that has the keys. */
    const promptAllowed = () => {
      const gPhase = getPlayFeat()?.garages?.phase ?? 'idle'
      return !frameLoop.isMenuPaused() && !mapNav.mapSys?.open && !over.line.open &&
        !localUi.playedHud?.choosing && !localUi.playedHud?.quickMenuOpen && !getPlayFeat()?.phone?.open &&
        !getPlayFeat()?.autoStores?.open && (gPhase === 'idle' || gPhase === 'leaving')
    }
    recovery = createRecovery({
      core, inner: getInner, controls, me, alive, pose, hud: over,
      home: { x: began.x * M, z: began.z * M },
      map: () => mapNav.mapSys?.data ?? null, ensureMap: mapNav.ensureMap,
      available: () => (!far || far.live) && !getPodiumActive() && !worldUi.resetInProgress && (first?.engaged ?? true) &&
        !mapNav.visiting,
      racing: racingNow,
      localRecovery: !far,
      promptAllowed,
      outcomePending: policeOutcome,
      occupied(x, y, z, radius, ignore) {
        for (const thing of alive.things) {
          if (!thing.alive || thing === ignore) continue
          const at = alive.where(thing)?.at
          if (at && Math.abs(at[1] - y) < thing.size[1] + 20 &&
            Math.hypot(at[0] - x, at[2] - z) < radius + Math.hypot(thing.size[0], thing.size[2]) / 2) return true
        }
        return getStreetKept()?.streetLife?.snapshot(x, z, radius, 'extent').some((c) =>
          !c.living && Math.abs(c.y - y) < 20) ?? false
      },
      prepare: prepareLanding,
      jumpEye,
      onPlayerDeath: () => getPlayFeat()?.police?.onPlayerDeath(),
      onFacilityRecovered: () => { playerHealth.restore(); passiveMode()?.back() },
      onRelocate() {
        jumped()
        pipelines.resetTaa()
        world.noteTeleport()
        worldUi.telemetry?.noteTeleport({ reason: 'teleport' })
      },
      onWaterEntry: waterEntry,
      onMoved: (move) => worldUi.telemetry?.event('recovery_move', { ...move }),
    })
    const controller = recovery
    if (far && others) {
      const named = (by: string) => others.named(by)
      const down = knocked = knockedOut({
        me, controls, live: () => far.live, well: () => playerHealth.health > 0, revive: (to) => playerHealth.revive(to), named, clock: () => far.clock(),
        leave: () => { if (alive.riding) alive.mount(null) },
        hospital: (death) => controller.onDeath(death),
      })
      far.onhelp = (by) => down.help(by)
      hand = helpUp({
        me, far, controls, named, fallen: () => others.fallen(), solid: (x, y, z) => core.world_kind(x, y, z) !== 0,
        looks: () => pose.yaw, health: () => playerHealth.health,
        free: () => promptAllowed() && !alive.riding && !controller.busy && !mapNav.visiting && !getPodiumActive() && !worldUi.resetInProgress,
      })
    }
    localUi.resetting.add(() => { controller.reset(); playerHealth.restore() })
    frameLoop.watchers.add((gap) => {
      const fl = gpuSvc.frameLoop!
      const dt = fl.renderPaused || fl.isMenuPaused() || mapNav.mapSys?.open ? 0 : Math.min(0.1, gap / 1000)
      controller.frame(dt)
      // (On the world's time, whatever menu is open: everyone else sees them lie.)
      knocked?.frame(Math.min(1, gap / 1000))
      hand?.frame(Math.min(1, gap / 1000))
      playerHealth.step(dt * combatSpells.worldPace())
    })
  }
  return { prepareLanding, recovery, knocked, hand }
}

/** Loads all deferred Tier 2 engine modules in a single parallel batch (#840). */
export function loadTier2DeferredModules() {
  return Promise.all([
    import('../../../../../engine/page/crumbs.ts'), import('../../../../../engine/page/puffs.ts'), import('../../../../../engine/page/water.ts'), import('../../../../../engine/page/under.ts'), import('../../../../../engine/page/tracks.ts'),
    import('../../../../../engine/page/pieces.ts'), import('../../../../../engine/page/fog.ts'), import('../../../../../engine/page/people.ts'), import('../../../../../engine/page/wand.ts'), import('../../../../../engine/page/wheels.ts'),
    import('../../../../../engine/page/ragdoll-live.ts'), import('../../../../../engine/page/ragdoll-bridge.ts'), import('../../../../../engine/page/ray-hit.ts'), import('../../../../../engine/page/vehicle-pedestrian.ts'),
    import('../../../../../engine/page/realms.ts'), import('../../../../../engine/page/living.ts'), import('../../../../../engine/page/stunts.ts'), import('../../../../../engine/page/person.ts'), import('../../../../../engine/page/shots.ts'),
    import('../../../../../engine/page/edits.ts'), import('../../../../../engine/page/moves.ts'), import('../../../../../engine/page/fine.ts'), import('../../../../../engine/page/lent.ts'), import('../../../../../engine/page/presence.ts'),
    import('../../../../../engine/page/worker-recovery.ts'), import('../../../../../engine/page/told.ts'), import('../../../../../engine/page/hands.ts'), import('../../../../../engine/page/held.ts'), import('../../../../../engine/page/making.ts'),
    import('../../../../../engine/page/kept.ts'), import('../../../../../engine/page/signs.ts'), import('../../../../../engine/page/gather.ts'), import('../../../../../engine/page/things.ts'), import('../../../../../engine/page/ask.ts'),
    import('../../../../../engine/page/summon.ts'), import('../../../../../engine/page/valet-models.ts'), import('../../../../../engine/page/arrival.ts'),
    import('../../../../../engine/page/refit-look.ts'), import('../intro/plant.ts'), import('../../../../../engine/page/paint.ts'), import('../../../../../engine/page/remember.ts'),
  ])
}

/** Boots racing features, PWA play/launch sync, and `compat` perf/rubber/avatar surface (#840, #1883). */
export async function wireTier2RacingAndShell(deps: {
  readonly marine: RacingBootDeps['marine']
  readonly env: GameServices['env']
  readonly gpuSvc: GameServices['gpu']
  readonly worldUi: GameServices['worldUi']
  readonly compat: GameServices['compat']
  readonly camera: NonNullable<GameServices['camera']['controller']>
  readonly alive: ReturnType<typeof createLivingWiring>['alive']
  readonly personShadow: PersonShadowController
  readonly moverBridge: MoverBridge
  readonly combatSpells: CombatSpellsController
  readonly avatar: AvatarController
  readonly spawnRadiusM: number
  readonly studioWanted: boolean
  readonly racingNow: () => boolean
  readonly make: (edit: Edit, at: [number, number, number]) => unknown
  readonly registerStudio: (ext: StudioExtension) => void
  readonly getStreetKept: () => StreetKeptController | null
  readonly getPlayFeat: () => PlayFeaturesController | null
  readonly setRacingBoot: (handle: RacingBootHandle) => void
}): Promise<RacingBootHandle> {
  const {
    marine, env, gpuSvc, worldUi, compat, camera, alive, personShadow, moverBridge,
    combatSpells, avatar, spawnRadiusM, studioWanted, racingNow, make, registerStudio,
    getStreetKept, getPlayFeat, setRacingBoot,
  } = deps
  const { phone, controls, over, pwa, features, tireRubber } = env
  const pacing = env.pacing!
  const shell = gpuSvc.shell!
  const pipelines = gpuSvc.pipelines!
  const atmos = gpuSvc.atmos!
  const graphics = gpuSvc.graphics!
  const frameLoop = gpuSvc.frameLoop!
  const gpu = gpuSvc.gpu!
  const device = gpuSvc.device!
  const world = gpuSvc.world!
  const { core, getInner } = shell
  const { march } = pipelines
  const { pose, first } = camera
  const { far, mover } = moverBridge
  const { me } = personShadow
  const hsm = getActiveAppHsm()

  function startRacingFeature(id: 'tireRubber', init: TireRubberInit): TireRubberFeature
  function startRacingFeature(id: 'racingMix', init: RacingMixInit): RacingMixFeature
  function startRacingFeature(id: 'tireRubber' | 'racingMix', init: TireRubberInit | RacingMixInit) {
    return 'stamp' in init ? features.start('tireRubber', init) : features.start('racingMix', init)
  }

  const racingFeatures: RacingBootDeps['features'] = {
    start: startRacingFeature,
    registerAndStart: (feature, init) => features.registerAndStart(feature, init),
  }
  const racingBoot = await initRacingBoot({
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
    getShadow: () => personShadow.shadow, getPillars: () => combatSpells.pillars, getEars: () => pipelines.ears,
    getStreetLife: () => getStreetKept()?.streetLife ?? null, getPoliceFeat: () => getPlayFeat()?.police ?? null,
    getHour: () => atmos.hour, setHour: (h) => atmos.setHour(h), make, registerStudio,
  })
  setRacingBoot(racingBoot)
  Object.defineProperty(worldUi, 'racing', { get: () => racingBoot.racing ?? null, configurable: true, enumerable: true })
  const syncPlay = () => pwa.play.update(hsm.engaged && !hsm.topModal && !hsm.simPaused && !hsm.keysShut,
    !!alive.riding && (alive.riding.controls ?? 'drive') === 'drive' || racingNow())
  hsm.subscribe(syncPlay)
  frameLoop.watchers.add(syncPlay)
  void pipelines.afterLoaderGone.then(() => gameLaunches(link => {
    if (link.kind === 'lobby' || link.kind === 'resume') return // boot handles joining and saved arrivals
    first?.engage()
    if (link.kind === 'garage') {
      void getPlayFeat()?.ensurePlayFeatures().then(() => getPlayFeat()?.phone?.openApp('garage'))
        .catch(() => over.notice('Garage could not open.'))
    } else if (racingBoot.ensureRacing) {
      void racingBoot.ensureRacing().then(r => r.openMenu(link.id)).catch(() => over.notice('Quick Race could not open.'))
    } else over.notice('Quick Race is unavailable in this world.')
  }))
  compat.defineProp('raceTuner', { get: () => racingBoot.raceTuner ?? null, configurable: true, enumerable: true })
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
  return racingBoot
}
