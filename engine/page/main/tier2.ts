// Tier 2 post-picture composition root (#840): loaded dynamically after initial world frame / paint
// so gameplay, vehicles, spells, combat, UI panels, streaming residents, telemetry, racing, Studio,
// and portal/flight modules stay completely off the Frame 1 bundle & critical path.
import { PlayerHealth } from '../player-health.ts'
import { getActiveSimClock } from '../runtime/sim-clock.ts'
import { behind } from './behind-loader.ts'
import { huskPackUrls, huskStreet, huskStreetModels, huskVariantFor, setHuskStreet } from '../husk-car.ts'
import { createAvatarController } from '../avatar-ctrl.ts'
import { SF_PLAYER_SKIN } from '../sf-resident-roster.ts'
import { createWalkBack } from '../ragdoll-bridge.ts'
import type { Report } from '../../probe/tell.ts'
import type { AvbdRubble } from '../avbd-rubble.ts'
import { ON as BAY_ON, STREAM, WORLD } from '../bay.ts'
import type { Cleave } from '../cleave.ts'
import type { CombatTools } from '../combat-tools.ts'
import type { Edit } from '../edits.ts'
import type { CarPlayFeature, carplayFeature } from '../features/carplay.ts'
import type { PacingFeature, pacingFeature } from '../features/pacing.ts'
import type { RacingMixFeature, racingMixFeature, RacingMixInit } from '../features/racing-mix.ts'
import type { RacingFeature } from '../features/racing.ts'
import type { TireRubberFeature, tireRubberFeature, TireRubberInit } from '../features/tire-rubber.ts'
import type { EngineFrame, FeatureRegistry } from '../feature-registry.ts'
import type { FeedbackUi } from '../feedback.ts'
import type { Grass } from '../grass.ts'
import type { Hud } from '../hud.ts'
import type { Input } from '../input.ts'
import type { InteriorSystem } from '../interiors.ts'
import { LOCAL } from '../local.ts'
import { materials, palette, type View } from '../march.ts'
import type { MapSystem } from '../minimap.ts'
import type { Ask } from '../mover.ts'
import type { Neighborhood } from '../neighborhood.ts'
import type { SourceDisplayPass } from '../oracle-glb.ts'
import type { People, Person } from '../people.ts'
import type { PhoneOS } from '../phone.ts'
import type { PillarsLoop } from '../pillars-loop.ts'
import type { PlayHud } from '../play-hud.ts'
import type { Passes } from '../plugins.ts'
import type { PodiumHost } from '../podium.ts'
import type { Pose } from '../realms.ts'
import type { Recorder } from '../recorder.ts'
import type { Shock } from '../residents.ts'
import type { Rewind } from '../rewind.ts'
import type { ShaderProbeBreakdown } from '../shader-probe.ts'
import type { SocialController } from '../social.ts'
import type { RadioState } from '../sound/radio.ts'
import type { Street } from '../street.ts'
import type { StudioExtension } from '../studio/types.ts'
import type { WalkInManager } from '../walkin-interiors.ts'
import { directOf, moonFor, type Atmosphere } from './atmosphere.ts'
import type { BootShell } from './boot.ts'
import type { CameraAndEntryController } from './camera.ts'
import { createCombatAndSpells, type CombatSpellsController } from './combat-spells.ts'
import type { DeviceLossState } from './fail-card.ts'
import type { FrameLoopController, SeenTimestamps } from './frame-loop.ts'
import type { OverlayRenderer } from './frame-overlays.ts'
import type { SceneRenderer } from './frame-scene.ts'
import type { GraphicsSettingsController } from './graphics-settings.ts'
import { createLivingWiring } from './living-wiring.ts'
import { createCarEntryRuntime, type CarEntryRuntime } from './car-entry-runtime.ts'
import type { LocalLightsController } from './local-lights.ts'
import { createLocalRealmUi, type LocalRealmUiController, type PwaController } from './local-ui.ts'
import { createMapNav } from './map-nav.ts'
import { createMoverBridge, createPersonShadow } from './physics-bridge.ts'
import type { PipelinesController } from './pipelines.ts'
import { createPlayFeatures, type PlayFeaturesController } from './play-features.ts'
import { createRecovery, stageRecoveryGround } from './recovery.ts'
import { initRacingBoot, type RacingBootDeps, type RacingBootHandle } from './racing-boot.ts'
import { bootPortalAndFlight, createRealmsAndMaking, type PortalDrawFn } from './realms-making.ts'
import { createSmoother } from './smoother.ts'
import { createStreetAndKept, type StreetKeptController } from './street-kept.ts'
import { bootWorkbenchAndStudio } from './stage-boot.ts'
import { createTelemetrySystem } from './telemetry.ts'
import { EXPERIMENTAL_NAMES, createToolsAndApi } from './tools-api.ts'
import { paceExtension, paceProbe, paceReset, paceStatus } from '../pace-probe.ts'
import { M, type PlayHooks } from './types.ts'

declare global {
  var VW_LANDING: boolean | undefined
}

export interface Tier2Slots {
  playHooks: PlayHooks | null
  portalDraw: PortalDrawFn | null
  telemetry: Recorder | null
  feedback: FeedbackUi | null
  ticking: boolean
  tickSentAt: number
  bodies: number
  flames: Float32Array<ArrayBuffer>
  getInteriorSys: () => InteriorSystem | null
  getWalkInSys: () => WalkInManager | null
  getPhoneOs: () => PhoneOS | null
  getRewind: () => Rewind | null
  getCombat: () => CombatTools | null
  getRubble: () => AvbdRubble | null
  getGrass: () => Grass | null
  getCleave: () => Cleave | null
  getPillars: () => PillarsLoop | null
  getStreetLife: () => Street | null
  getNeighborhood: () => Neighborhood | null
  getSocial: () => SocialController | null
  getMapSys: () => MapSystem | null
  getRacing: () => RacingFeature | null
  isResetInProgress: () => boolean
  getResetWarmFrames: () => number
  decResetWarmFrames: () => void
  isSettingsOpen: () => boolean
  getPlayedHud: () => PlayHud | null
  getSyncRadioTriggers: () => ((st: RadioState) => void) | null
  getStreetMeshOn: () => boolean
  sourceDisplay: SourceDisplayPass | null
  /** Releases Tier 2 GPU-bound passes on `device.lost` so the recovered device never submits dead resources (#1495). */
  destroyTier2Gpu?: () => void
  /** Rebuilds Tier 2 GPU effects and reconnects retained gameplay providers onto the recovered device (#1495). */
  rebindTier2Gpu?: (next: {
    readonly gpu: BootShell['gpu']
    readonly device: GPUDevice
    readonly world: BootShell['world']
    readonly march: PipelinesController['march']
    readonly farModel: PipelinesController['farModel']
    readonly pipelines: PipelinesController
  }) => Promise<void>
  /** Re-attaches Render Graph & recovery telemetry onto `globalThis.engine` after Tier 2 replaces it (#1495). */
  syncEngineGlobals?: () => void
}

export interface Tier1State {
  readonly query: URLSearchParams
  readonly canvas: HTMLCanvasElement
  readonly laid: { readonly w: number; readonly h: number }
  readonly phone: boolean
  readonly podiumHost: PodiumHost | undefined
  readonly stageWorkbench: boolean
  readonly headlessSession: boolean
  readonly flying: boolean
  readonly controls: Input
  readonly over: Hud
  readonly pwa: PwaController
  readonly report: Report
  readonly post: (stage: string) => Promise<boolean>
  readonly deviceLoss: DeviceLossState
  readonly shell: BootShell
  readonly pipelines: PipelinesController
  readonly camera: CameraAndEntryController
  readonly atmos: Atmosphere
  readonly localLights: LocalLightsController
  readonly graphics: GraphicsSettingsController
  readonly scene: SceneRenderer
  readonly overlays: OverlayRenderer
  readonly frameLoop: FrameLoopController
  readonly gpu: BootShell['gpu']
  readonly device: GPUDevice
  readonly world: BootShell['world']
  readonly getGpuGeneration: () => number
  readonly waitForGpuReady: () => Promise<void>
  readonly pluginDraws: Passes
  readonly seen: SeenTimestamps
  readonly off: Set<string>
  readonly spoiled: Pick<Edit, 'box'>[]
  readonly tempo: { rate: number }
  readonly started: number
  readonly getFlags: () => number
  readonly setFlags: (v: number) => void
  readonly folkSeen: Map<number, Person>
  readonly features: FeatureRegistry<readonly [typeof pacingFeature, typeof carplayFeature, typeof tireRubberFeature, typeof racingMixFeature]>
  readonly pacing: PacingFeature
  readonly carplay: CarPlayFeature
  readonly tireRubber: TireRubberFeature
  readonly racingMix: RacingMixFeature
  readonly engineFrame: EngineFrame
  readonly probePixels: (uvs: readonly (readonly [number, number])[]) => Promise<ShaderProbeBreakdown[]>
  readonly getPodiumActive: () => boolean
  readonly setPodiumActive: (active: boolean) => void
  readonly slots: Tier2Slots
}

/** Boots Tier 2 deferred imports, physics/mover workers, living things, tools, local UI, racing, Studio, portal, and flight. */
export async function bootTier2(tier1: Tier1State): Promise<void> {
  await tier1.waitForGpuReady()
  const bootGen = tier1.getGpuGeneration()
  const {
    query, canvas, laid, phone, podiumHost, stageWorkbench, flying, controls, over, pwa,
    report, post, deviceLoss, shell, pipelines, camera, atmos, localLights, graphics,
    frameLoop, gpu, device, world, pluginDraws, seen, off, spoiled, tempo, getFlags, setFlags, folkSeen,
    features, pacing, carplay, tireRubber, racingMix, engineFrame, probePixels,
    getPodiumActive, setPodiumActive, slots,
  } = tier1

  const {
    core, getInner, swapInner, grid, merge, nearMain, applyMainBudget,
    MAIN_BUDGET, MOVER_BUDGET, joined, agreed, farAsked, directLL, budgetTier,
    deferPass, eagerAll, eagerFog,
  } = shell
  const hasCompute = typeof device.createComputePipelineAsync === 'function'
  const { march, blit, farModel, released, nearLevels } = pipelines
  const { pose, street, first, own, scenarioAsked, deliveryAsked, introAsked, garagesWanted, arrivalAsked } = camera

  const simClock = getActiveSimClock()
  const folkClock = { now: () => simClock.now() }
  const shocks: Shock[] = []
  const cuts: { at: [number, number, number]; radius: number }[] = []
  const takenOff = new Set<number>()
  const shotFolkSeeds = new Set<number>()
  let playerSiren: { at: readonly [number, number, number]; intensity: number; yelp: boolean } | null = null
  const studioWaiting: StudioExtension[] = []
  const registerStudio = (ext: StudioExtension) => {
    const studio = (globalThis as unknown as { engine?: { studio?: { registerExtension(e: StudioExtension): () => void } } }).engine?.studio
    if (studio) return studio.registerExtension(ext)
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
    slots.isResetInProgress() || !(first?.engaged ?? true) || (far !== null && !far.live))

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
    { detailImage, pieces }, { fog }, { people, townsfolk }, { wand }, { rollsOnCarWheels, wheels },
    { RagdollLiveController, raycastFolkBones, resolveShotImpact }, { BONE, RAGDOLL_MODE },
    { traceWorldRay }, { strikePedestrians }, { realms },
    { adoptFineCarLook, car, FINE_CAR_SPEC, fineCar, living, setFineCarLoader, wornLooks }, { stunts },
    { behindAt, person, jumpSpeedOf }, { shots }, { ball, boxes: boxEdit, clusterBoxes, fineRows, rows, splitWideRemovals, stream },
    { NAMED }, { restedRows, rowsOf, thing }, { lent, sharedLent }, { presence, seedOf }, { rehireDelay },
    { createToldScratch, extrapolatePose, read, readInto }, { hands }, { before: beforeEye, block, inHand: carried },
    { making }, { kept }, { signs }, { gather }, { things }, { asker, later }, { GT_COUPE },
    { carColors, carModels, createCarSummon, defaultCar }, { fleetModels, meshFleet }, { footing },
    { refitLook }, { introPlant }, { coatOf, paintName }, { forgetPlace, introAddress, remember, replayIntro },
  ] = await Promise.all([
    import('../crumbs.ts'), import('../puffs.ts'), import('../water.ts'), import('../under.ts'), import('../tracks.ts'),
    import('../pieces.ts'), import('../fog.ts'), import('../people.ts'), import('../wand.ts'), import('../wheels.ts'),
    import('../ragdoll-live.ts'), import('../ragdoll-bridge.ts'), import('../ray-hit.ts'), import('../vehicle-pedestrian.ts'),
    import('../realms.ts'), import('../living.ts'), import('../stunts.ts'), import('../person.ts'), import('../shots.ts'),
    import('../edits.ts'), import('../moves.ts'), import('../fine.ts'), import('../lent.ts'), import('../presence.ts'),
    import('../worker-recovery.ts'), import('../told.ts'), import('../hands.ts'), import('../held.ts'), import('../making.ts'),
    import('../kept.ts'), import('../signs.ts'), import('../gather.ts'), import('../things.ts'), import('../ask.ts'),
    import('../car-sculpt.ts'), import('../summon.ts'), import('../valet-models.ts'), import('../arrival.ts'),
    import('../refit-look.ts'), import('../intro/plant.ts'), import('../paint.ts'), import('../remember.ts'),
  ])
  if (tier1.getGpuGeneration() !== bootGen) {
    await tier1.waitForGpuReady()
    return bootTier2(tier1)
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
  if (tier1.getGpuGeneration() !== bootGen) {
    for (const p of [debris, smoke, water, shade, roadTracks, falling, marine, folk, staff, carWheels]) {
      try { (p as { destroy?: () => void })?.destroy?.() } catch { /* old device already lost */ }
    }
    await tier1.waitForGpuReady()
    return bootTier2(tier1)
  }
  Object.assign(pipelines, { debris, smoke, water, shade, roadTracks, falling, marine, folk, staff, carWheels })

  debris.steam = (at, amount) => smoke.steam(at, amount)
  pipelines.bindSmokeSolidSampler(smoke)
  smoke.smokeGain = march.knobs.values.smokeGain
  smoke.flameGain = march.knobs.values.flameGain
  const sunNow: readonly [number, number, number] = [atmos.shown.sun[0], atmos.shown.sun[1], atmos.shown.sun[2]]
  smoke.light(sunNow, atmos.shown.day)
  debris.light(sunNow, atmos.shown.day, atmos.shown.direct)
  water.light(sunNow, atmos.shown.day)
  carWheels.light(sunNow, atmos.shown.day, atmos.shown.direct)

  // Generated cars drawn as their HSK1 meshes on the street (#961): `?huskCar=<name>`, `?huskCars=a,b,c`,
  // `HUSK_STREET_MODELS`, or `LOCAL.husk` (packs shipped by `sf/build.mjs --husk` / `--husk-dir`) loads
  // `husk/<name>.bin` (or `husk/<name>.phone.bin` on phone/constrained tiers, <= 30 MB) and draws street cars of each
  // model as its instanced mesh. Off when no models are active: nothing is imported, fetched or made until then.
  const huskVariant = huskVariantFor(query, phone, budgetTier)
  const huskModels = huskStreetModels(query, undefined, LOCAL?.husk, huskVariant)
  if (huskModels.length) {
    // A lazy chunk of its own in the SF bundle: fetched only here.
    void import('../husk-street.ts').then(async (m) => {
      const hs = m.createHuskStreet(device, huskModels.map((x) => x.id), { variant: huskVariant })
      // Pre-warm husk render pipelines one per turn during Tier-2 boot (before `?huskHold=1` / gameplay) so
      // neither boot nor the first visible mesh car stalls synchronously mid-frame (#961).
      await hs.warm(gpu.sceneFormat)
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
      const engine = globalThis as unknown as { engine: Record<string, unknown> }
      engine.engine.huskLoad = stamps
      if (query.get('huskHold') === '1') await new Promise<void>((go) => { engine.engine.huskGo = () => go() })
      stamps.startedAt = performance.now()
      const loads: Record<string, Awaited<ReturnType<typeof hs.loadModel>>> = {}
      const readyWaiters: Promise<void>[] = []
      let loadedCount = 0
      // Yield one animation frame between model container loads (with a 50 ms timeout fallback for backgrounded tabs).
      const nextTurn = () => new Promise<void>((r) => {
        let done = false
        const go = () => { if (!done) { done = true; r() } }
        requestAnimationFrame(go)
        setTimeout(go, 50)
      })
      for (let i = 0; i < huskModels.length; i++) {
        const cfg = huskModels[i]
        if (i > 0) await nextTurn()
        const packName = cfg.pack ?? cfg.id
        const urls = huskPackUrls(packName, huskVariant, location.href)
        const mStarted = performance.now()
        try {
          const load = await hs.loadModel(cfg.id, urls)
          loads[cfg.id] = load
          const rec = { startedAt: mStarted, readyAt: null as number | null, error: null as string | null, bytes: load.bytes, gpuBytes: load.gpuBytes, variant: load.variant, url: load.url }
          stamps.models[cfg.id] = rec
          loadedCount++
          if (loadedCount === 1) {
            setHuskStreet(hs)
            Object.assign(engine.engine, { huskStreet: () => ({ ...hs.stats(), load: loads[huskModels[0].id] ?? Object.values(loads)[0] ?? null, loads }) })
          }
          readyWaiters.push(hs.whenModelReady(cfg.id).then(
            () => { rec.readyAt = performance.now() },
            (e) => {
              const msg = e instanceof Error ? e.message : String(e)
              rec.error = msg
              if (!stamps.error) stamps.error = `${cfg.id}: ${msg}`
              console.warn(`huskCar(${cfg.id}) upload: ${msg}`)
            },
          ))
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          if (!stamps.error) stamps.error = `${cfg.id}: ${msg}`
          console.warn(`huskCar(${cfg.id}): ${msg}`)
        }
      }
      if (!loadedCount) return
      await Promise.all(readyWaiters)
      try {
        await hs.whenReady()
        if (!stamps.error) stamps.readyAt = performance.now()
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (!stamps.error) stamps.error = msg
        console.warn(`huskCar upload failed: ${msg}`)
      }
    }).catch((e) => { console.warn(`huskCar boot failed: ${e instanceof Error ? e.message : String(e)}`) })
  }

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
  if (!eagerAll) {
    // (Held for by the arrival's loader too, main/behind-loader.ts: these overlays' pipelines are made here, after the
    // preset's shaders were warmed, #1063.)
    const all = (ws: (Promise<void> | undefined)[]) => Promise.allSettled(ws).then(() => {})
    void behind('overlay shaders', new Promise<void>((done) => setTimeout(() => {
      if (deviceLoss.isLost()) { done(); return }
      const first = all([falling.warm?.(), folk.warm?.(), carWheels.warm?.(), shade.warm?.(), roadTracks.warm?.()])
      setTimeout(() => {
        if (deviceLoss.isLost()) { done(); return }
        void Promise.all([first, all([debris.warm?.(), smoke.warm?.(), water.warm?.(), marine.warm?.(), staff.warm?.()])]).then(() => done())
      }, 0)
    }, 0)))
  }

  const wake = () => { slots.bodies = Math.max(slots.bodies, 1) }

  // 3. Mover worker + break/blast physics bridge.
  const moverBridge = await createMoverBridge({
    query, stageWorkbench, flying, joined, moverBudget: MOVER_BUDGET, core, getInner, nearMain, world, merge, farModel,
    march, staff, falling, smoke, debris, water, ragdolls, over, pose, view: () => camera.view(), engineFrame,
    deliveryAsked, scenarioAsked, directLL, afterDissolve: pipelines.afterDissolve,
    getDissolved: () => pipelines.dissolved, getAhead: () => camera.ahead, getPodiumActive,
    isLost: () => deviceLoss.isLost(), getResetInProgress: () => slots.isResetInProgress(),
    getTicking: () => slots.ticking, setTicking: (v) => { slots.ticking = v },
    getTickSentAt: () => slots.tickSentAt, setTickSentAt: (v) => { slots.tickSentAt = v },
    getBodies: () => slots.bodies, setBodies: (v) => { slots.bodies = v },
    getFlames: () => slots.flames, setFlames: (v) => { slots.flames = v as Float32Array<ArrayBuffer> },
    getWorldPace: () => combatSpells?.worldPace() ?? 1, getFrameMs: () => frameLoop.frameMs,
    getScale: () => graphics.scale, post, report, spent: frameLoop.spent, spoiled,
    markGiEditPending: () => frameLoop.markGiEditPending(), trackLampEdit: (edit) => localLights.trackLampEdit(edit),
    shocks, folkClock, folkSeen, off, colours: palette(), stuff: materials(),
    getAlive: () => livingWiring.alive, getMe: () => personShadow.me,
    getShadow: () => personShadow.shadow, loseShadow: (w, reason) => personShadow.loseShadow(w, reason),
    getCleave: () => combatSpells?.cleave ?? null, getRewind: () => combatSpells?.rewind ?? null,
    getRubble: () => combatSpells?.rubble ?? null, getPillars: () => combatSpells?.pillars ?? null,
    getEars: () => pipelines.ears, getStreetLife: () => streetKept?.streetLife ?? null,
    getPoliceFeat: () => playFeat?.police ?? null, getLocalRagdolls: () => combatSpells?.localRagdolls ?? false,
    getKnockByVehicle: () => combatSpells ? combatSpells.knockByVehicle : () => {},
    getTelemetry: () => slots.telemetry, blasted: (at, radius, color) => combatSpells?.blasted(at, radius, color),
    onBlast: (at, radius) => {
      const ride = livingWiring.alive.riding
      const seated = ride && livingWiring.alive.where(ride)
      const feet = personShadow.me.feet
      const bodyAt = seated?.at ?? feet?.at
      if (!bodyAt) return
      const distance = Math.hypot(bodyAt[0] - at[0], bodyAt[1] + (seated ? 0 : 9) - at[1], bodyAt[2] - at[2])
      playerHealth.damage({ kind: 'explosion', radius, distance }, { x: bodyAt[0], z: bodyAt[2] })
    },
    onCollision: (speed, at, inVehicle) => playerHealth.damage({ kind: 'collision', speed, inVehicle }, { x: at[0], z: at[2] }),
    shots, createToldScratch, extrapolatePose, readInto, rehireDelay, ball, boxEdit, clusterBoxes, rows, splitWideRemovals, strikePedestrians,
  })
  moverBridge.setMoverLost(() => localUi?.moverLost())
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
    moving, wheelsOff: moverBridge.wheelsOff, lookFaces, smoothing, smoothen,
    refitNow: query.get('refitnow') === '1', falling, smoke, debris, roadTracks, tireRubber, racingMix, hue,
    heroRenderer: () => pipelines.loadHeroRenderer(), wake, worldPace: () => combatSpells?.worldPace() ?? 1,
    setDriveLens: (fovAdd, rollAdd, energy, driftBlur) => camera.setDriveLens(fovAdd, rollAdd, energy, driftBlur),
    setPlayerSiren: (info) => { playerSiren = info }, openRadioPicker: (tab) => pipelines.openRadioPicker(tab),
    quickTuner: pipelines.quickTuner, setRadioDriving: (on) => pipelines.setRadioDriving(on),
    isBeforeGarageDoor: (xM, zM, reach, width) => playFeat?.isBeforeGarageDoor(xM, zM, reach, width) ?? false,
    getMade: () => made, getStreetLife: () => streetKept?.streetLife ?? null,
    getPolice: () => playFeat?.police ?? null, getGarages: () => playFeat?.garages ?? null,
    getRacing: () => racingBoot?.racing ?? null, getPillars: () => combatSpells?.pillars ?? null, getEars: () => pipelines.ears,
    living, stunts, thing, refitLook, rollsOnCarWheels, engineVent, engineVentRest, engineOut, introPlant,
    onEnterThing: (t) => carEntry?.startForLiving(t) ?? false,
    onExitThing: (t) => carEntry?.exitLiving(t) ?? false,
    suppressEnter: () => Boolean(carEntry?.active),
  })
  const { alive, stuntHud, shades, wheelVehicles, groundUnder, loose } = livingWiring

  // 6. Player body, shadow core worker, shared presence & settlement.
  personShadow = createPersonShadow({
    query, canvas, far, mover, mainBudget: MAIN_BUDGET, core, getInner, world, folk, takenOff,
    controls, over, pose, march, first, joined, report, isLost: () => deviceLoss.isLost(),
    getResetInProgress: () => slots.isResetInProgress(), wakeBodies: () => { if (!far) wake() },
    getAlive: () => alive, getTelemetry: () => slots.telemetry, jumpEye, setFov: (v) => { camera.fov = v },
    onFoot: (event) => {
      pipelines.ears?.environment.feet(event)
      if (event.kind !== 'land') return
      const [x, y, z] = event.at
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
    playLayer: (ctx, map) => playFeat?.mapLayer(ctx, map),
    getGaragesFeat: () => playFeat?.garages ?? null, getStoresFeat: () => playFeat?.autoStores ?? null,
    getPaused: () => frameLoop.renderPaused,
    getCleave: () => combatSpells?.cleave ?? null, getResetTeardown: () => localUi?.resetTeardown ?? null,
    getResetGen: () => localUi?.resetGen ?? 0, getResetInProgress: () => slots.isResetInProgress(),
    getTelemetry: () => slots.telemetry, getLoaderDismissed: () => pipelines.loaderDismissed,
    getEars: () => pipelines.ears, getHour: () => atmos.hour, getPillars: () => combatSpells?.pillars ?? null,
    getFlags, setFlags,
  })
  slots.getMapSys = () => mapNav.mapSys

  let toolsApi!: Awaited<ReturnType<typeof createToolsAndApi>>

  // 8. Realms, wishes, Connect AI, and direct world edit helpers.
  const make = (edit: Edit, at: [number, number, number]) => {
    if (slots.isResetInProgress()) return
    moverBridge.waiting++
    mover.postMessage({ edit: edit.words, after: moverBridge.heard, release: at } satisfies Ask)
    if (far) return
    put()
    change(edit)
  }

  const place = async () => {
    if (slots.isResetInProgress()) return null
    const age = moverBridge.moverAge, v = camera.view(), hit = await march.pick(v)
    if (!hit || slots.isResetInProgress() || moverBridge.moverAge !== age) return null
    const at = v.eye.map((e, a) => Math.round(e + v.forward[a] * (hit.t - 6))) as [number, number, number]
    slots.telemetry?.edit({ op: 'place', at, radius: 5, kind: 8 | (30 << 8) })
    make(ball(at[0], at[1], at[2], 5, 8 | (30 << 8)), at)
    return { at, ...hit }
  }

  realmsMaking = createRealmsAndMaking({
    query, core, getInner, world, march, far, joined, over, controls, me, alive, tempo, folkClock,
    damagePlayer: (hit, from) => playerHealth.damage(hit, from),
    recoveryBusy,
    setWorldHour: (fn) => { atmos.worldHour = fn }, pose, view: () => camera.view(), first, others,
    debris, smoke, falling, roadTracks, carWheels, moving, asked: moverBridge.asked, shocks, cuts,
    placedLamps: localLights.placedLamps, spoiled, ownLook: atmos.ownLook, realmLook: atmos.realmLook,
    setHour: (h) => atmos.setHour(h), jumpEye, resetTaa: () => pipelines.resetTaa(), mover,
    force: moverBridge.force, make, put, taken: (edit) => toolsApi.taken(edit), change, struck, settle, blockIfShielded,
    getResetInProgress: () => slots.isResetInProgress(), getMoverAge: () => moverBridge.moverAge,
    getTelemetry: () => slots.telemetry, getShadow: () => personShadow.shadow,
    getLying: () => moverBridge.lying, clearLying: () => { moverBridge.lying = [] }, clearPutting,
    getCleave: () => combatSpells?.cleave ?? null, getRewind: () => combatSpells?.rewind ?? null,
    getRubble: () => combatSpells?.rubble ?? null, getGrass: () => combatSpells?.grass ?? null,
    setGrassNeedsRefresh: (r) => { tier1.scene.grassNeedsRefresh = r },
    setLastBlast: (b) => { if (combatSpells) combatSpells.lastBlast = b },
    getHeard: () => moverBridge.heard, setHeard: (h) => { moverBridge.heard = h },
    incrementWaiting: () => { moverBridge.waiting++ }, setWaiting: (w) => { moverBridge.waiting = w },
    setBodies: (b) => { slots.bodies = b }, setBurning: (b) => { moverBridge.burning = b },
    setRunning: (r) => { moverBridge.running = r }, setFlames: (f) => { slots.flames = f },
    setAdopted: (a) => { moverBridge.adopted = a },
    later, asker, made, making, gather, kept, realms,
  })
  const { gaze, makesHere, makingSeam, wishes, wish, gathering, ghost, began, realm, beginRealm, connecting, ignite } = realmsMaking

  let portalToggle: (() => void) | null = null

  // 9. Small Magic, cleave, rewind, grass, AVBD rubble, firearms, ragdolls & shooter HUD.
  combatSpells = createCombatAndSpells({
    gpu, world, march, core, over, staff, alive, me, moving, went, smoke, debris, water, ragdolls,
    folkSeen, shotFolkSeeds, shocks, cuts, pose, tempo, query, canvas, controls, phone, far, first,
    stageWorkbench, eagerAll, hasCompute, afterDissolve: pipelines.afterDissolve, firstPicture: pipelines.firstPicture,
    report, off, mover, folkClock, groundUnder, view: () => camera.view(), baseAimForward: () => camera.baseAimForward(), hue,
    getShown: () => atmos.shown, getEars: () => pipelines.ears, getCarPlay: () => carplay.unit,
    getFlames: () => slots.flames, getPortalToggle: () => portalToggle,
    getStreetLife: () => streetKept?.streetLife ?? null, getPoliceFeat: () => playFeat?.police ?? null,
    getRacing: () => racingBoot?.racing ?? null, getInteriorSys: () => playFeat?.interiors ?? null,
    getWalkInSys: () => playFeat?.walkIn ?? null, getPlayedHud: () => localUi?.playedHud ?? null,
    isPlayerDead: () => playerHealth.health === 0,
    getRealmUiRef: () => localUi?.realmUiRef ?? null, getTelemetry: () => slots.telemetry,
    getTools: () => toolsApi?.tools ?? [], getTool: () => toolsApi?.tool ?? 0, pickTool: (i) => { toolsApi?.pickTool(i) },
    getFlags, getHeard: () => moverBridge.heard, getMoverAge: () => moverBridge.moverAge,
    getVisiting: () => mapNav.visiting, isResetInProgress: () => slots.isResetInProgress(),
    isMenuPaused: () => frameLoop.isMenuPaused(), getPodiumActive, blockIfShielded,
    wakeBodies: wake, addWaiting: () => { moverBridge.waiting++ }, put, change, make, strike, jumpEye,
    resetTaa: () => pipelines.resetTaa(), setGrassNeedsRefresh: (r) => { tier1.scene.grassNeedsRefresh = r },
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
  slots.getRewind = () => combatSpells?.rewind ?? null
  slots.getCombat = () => combatSpells?.combat ?? null
  folk.viewWeapon = () => combatSpells?.firstPersonWeapon ?? null
  slots.getRubble = () => combatSpells?.rubble ?? null
  slots.getGrass = () => combatSpells?.grass ?? null
  slots.getCleave = () => combatSpells?.cleave ?? null
  slots.getPillars = () => combatSpells?.pillars ?? null
  let retainedFolkFrom: People['from'] = []
  let retainedFolkFootGround: People['footGround'] = null
  let retainedFolkViewWeapon: People['viewWeapon'] = undefined
  slots.destroyTier2Gpu = () => {
    const safe = (fn?: () => void) => { try { fn?.() } catch { /* old device already lost */ } }
    // Buffer incoming mover edits before main.ts snapshots & destroys the old World.
    safe(() => moverBridge.pauseForRecovery())
    // Snapshot CPU gameplay providers attached to live `folk` before the old GPU People renderer is destroyed.
    const curFolk = tier1.pipelines.folk
    if (curFolk) {
      retainedFolkFrom = [...curFolk.from]
      retainedFolkFootGround = curFolk.footGround ?? null
      retainedFolkViewWeapon = curFolk.viewWeapon
    }
    safe(() => combatSpells?.combat?.destroy())
    safe(() => combatSpells?.rubble?.dispose())
    safe(() => combatSpells?.grass?.dispose())
    safe(() => combatSpells?.rewind?.destroy?.())
    safe(() => slots.sourceDisplay?.unload?.())
    slots.sourceDisplay = null
    slots.portalDraw = null
    safe(() => slots.getNeighborhood()?.destroy?.())
    safe(() => slots.getWalkInSys()?.reset?.())
    safe(() => slots.getInteriorSys()?.suspendForGpuLoss?.())
    safe(() => carplay.unit?.destroy?.())
    const hs = huskStreet()
    if (hs) {
      setHuskStreet(null)
      safe(() => hs.unload?.())
    }
    slots.getNeighborhood = () => null
    slots.getWalkInSys = () => null
    slots.getInteriorSys = () => null
    slots.getRacing = () => null
    slots.getRewind = () => null
    slots.getCombat = () => null
    slots.getRubble = () => null
    slots.getGrass = () => null
    slots.getCleave = () => null
    slots.getPillars = () => null
  }
  slots.rebindTier2Gpu = async ({ gpu: nextGpu, device: nextDevice, world: nextWorld, march: nextMarch, farModel: nextFarModel, pipelines: nextPipelines }) => {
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
    // Rebind interiors & walk-in shops onto the replacement GPU device and restore their getters.
    if (playFeat?.interiors && nextPipelines.falling) {
      playFeat.interiors.rebindGpu({ device: nextDevice, format: nextGpu.sceneFormat, pieces: nextPipelines.falling })
      slots.getInteriorSys = () => playFeat?.interiors ?? null
    }
    if (playFeat?.walkIn && nextPipelines.falling) {
      playFeat.walkIn.rebindGpu({ device: nextDevice, format: nextGpu.sceneFormat, pieces: nextPipelines.falling, changes: nextWorld })
      slots.getWalkInSys = () => playFeat?.walkIn ?? null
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
      racingBoot?.racing?.rebindGpu?.(() => import('../racing/checkpoints.ts').then(({ checkpointBeacons }) => checkpointBeacons(nextDevice, nextGpu.sceneFormat))) ?? Promise.resolve(),
    ])
    slots.getCombat = () => combatSpells?.combat ?? null
    slots.getCleave = () => combatSpells?.cleave ?? null
    slots.getGrass = () => combatSpells?.grass ?? null
    slots.getRubble = () => combatSpells?.rubble ?? null
    slots.getRewind = () => combatSpells?.rewind ?? null
    slots.getPillars = () => combatSpells?.pillars ?? null
    slots.getRacing = () => racingBoot?.racing ?? null
    if (nextNeighborhood) slots.getNeighborhood = () => streetKept?.neighborhood ?? null
    if (combatSpells?.grass) tier1.scene.grassNeedsRefresh = true
    // Reload optional skinned avatars with a short wait budget so slow network fetches can never hang GPU recovery.
    if (avatarCtrl && nextPipelines.folk) {
      const avatarReload = avatarCtrl.rebindGpu({ device: nextDevice, march: nextMarch, folk: nextPipelines.folk }).catch(() => {})
      await Promise.race([avatarReload, new Promise<void>((r) => setTimeout(r, 2_000))])
    }
  }

  const cs = combatSpells
  // 10. Tools bar, spells, `recore`, fine edits & base `globalThis.engine` API.
  toolsApi = await createToolsAndApi({
    query, canvas, gpu, device, core, getInner, swapInner, applyMainBudget, nearMain, world,
    getPodiumActive, getAhead: () => camera.ahead,
    setRecoreState: personShadow.setRecoreState,
    getShadow: () => personShadow.shadow, getShadowAge: () => personShadow.shadowAge,
    getShadowCoreReverted: () => personShadow.shadowCoreReverted,
    budgetTier, hasCompute, march, blit, farModel, marine, falling, folk, folkClock, staff, debris, smoke, water,
    carWheels, streaks, pluginDraws, shades, groundUnder, groundSample: cs.groundSample,
    off, overlayPasses: tier1.overlays.overlayPasses, spent: frameLoop.spent, laps: frameLoop.laps,
    pacing, engineGraphics: graphics.engineGraphics,
    getScale: () => graphics.scale, setScale: (v) => { graphics.scale = v }, getFlags, setFlags,
    getHour: () => atmos.hour, setHour: (h) => atmos.setHour(h),
    getFov: () => camera.fov, getDriveFov: () => camera.driveFov,
    getLampPhaseOverride: () => localLights.lampPhaseOverride, setLampPhaseOverride: (m) => localLights.setLampPhases(m),
    applyHeroSurfaceMask: (on) => pipelines.applyHeroSurfaceMask(on),
    getPaused: () => frameLoop.paused, setPaused: (on) => { frameLoop.paused = on },
    isMenuPaused: () => frameLoop.isMenuPaused(),
    getGpuMs: () => frameLoop.gpuMs, getFrameCost: () => frameLoop.frameCost, getDrawnFrames: () => frameLoop.drawnFrames, getDrawnAt: () => frameLoop.drawnAt, getWindowMs: () => frameLoop.windowMs, getCpuMs: () => frameLoop.cpuMs, getFrameMs: () => frameLoop.frameMs,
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
    getLastClusterActive: () => tier1.scene.lastClusterActive, getClusterLightsMs: () => frameLoop.clusterLightsMs,
    getDynShadowsEnabled: () => pipelines.dynShadowsEnabled,
    setDynShadowsEnabled: (v) => { pipelines.dynShadowsEnabled = v },
    getDynShadows: () => pipelines.dynShadows, ensureDynShadows: (size) => pipelines.ensureDynShadows(size),
    getLastDynShadowActive: () => tier1.scene.lastDynShadowActive, getDynShadowsMs: () => frameLoop.dynShadowsMs,
    getSkyLutEnabled: () => pipelines.skyLutEnabled, setSkyLutEnabled: (v) => { pipelines.skyLutEnabled = v },
    getSkyLut: () => pipelines.skyLut, ensureSkyLut: () => pipelines.ensureSkyLut(),
    getLastSkyLutActive: () => tier1.scene.lastSkyLutActive,
    getVolCloudsEnabled: () => pipelines.volCloudsEnabled, setVolCloudsEnabled: (v) => { pipelines.volCloudsEnabled = v },
    getVolClouds: () => pipelines.volClouds, ensureVolClouds: () => pipelines.ensureVolClouds(),
    resetVolumetrics: () => pipelines.resetVolumetrics(),
    getLastVolCloudsActive: () => tier1.scene.lastVolCloudsActive,
    setVolCloudsNeedsReset: (v) => { tier1.scene.volCloudsNeedsReset = v }, getVolCloudsMs: () => frameLoop.volCloudsMs,
    getFroxelFogEnabled: () => pipelines.froxelFogEnabled, setFroxelFogEnabled: (v) => { pipelines.froxelFogEnabled = v },
    getFroxelFog: () => pipelines.froxelFog, ensureFroxelFog: (dims) => pipelines.ensureFroxelFog(dims),
    getLastFroxelFogActive: () => tier1.scene.lastFroxelFogActive,
    setFroxelFogNeedsReset: (v) => { tier1.scene.froxelFogNeedsReset = v }, getFroxelFogMs: () => frameLoop.froxelFogMs,
    getGiOverride: () => pipelines.giOverride, setGiOverride: (v) => { pipelines.giOverride = v },
    getActiveFeatures: () => graphics.activeFeatures, getGiPass: () => pipelines.giPass,
    ensureGiPass: () => pipelines.ensureGiPass(), resetGi: () => pipelines.resetGi(),
    getLastGiActive: () => tier1.scene.lastGiActive, getGiMs: () => frameLoop.giMs,
    getGiCascadeMs: () => frameLoop.giCascadeMs, getGiTraceMs: () => frameLoop.giTraceMs, getGiSvgfMs: () => frameLoop.giSvgfMs,
    getRestirOverride: () => pipelines.restirOverride, setRestirOverride: (v) => { pipelines.restirOverride = v },
    getRestirPass: () => pipelines.restirPass, ensureRestirPass: () => pipelines.ensureRestirPass(),
    resetRestir: () => pipelines.resetRestir(), getLastRestirActive: () => tier1.scene.lastRestirActive,
    getPillars: () => cs.pillars, pose, view: () => camera.view(), baseAimForward: () => camera.baseAimForward(),
    controls, own, over, alive, me, stuntHud, gathering, made, wishes, wish, ghost, makesHere, makingSeam,
    far, joined, arrival, others, takenOff, tempo, moving, fell, leaning, loose,
    getLyingCount: () => moverBridge.lying.length, getPuttingCount: () => moverBridge.putting.length,
    getBodies: () => slots.bodies, getBurning: () => moverBridge.burning,
    getRunning: () => moverBridge.running, getWaiting: () => moverBridge.waiting,
    getResetInProgress: () => slots.isResetInProgress(), blockIfShielded, mover, afterDissolve: pipelines.afterDissolve,
    getCombat: () => cs.combat, getCleave: () => cs.cleave, getEars: () => pipelines.ears, getTelemetry: () => slots.telemetry,
    setWeaponEquipTool: (t) => { cs.weaponEquipTool = t }, setWeaponHeldFor: (t) => { cs.weaponHeldFor = t },
    setTimeKey: (v) => { cs.timeKey = v },
    blast, ignite, strike, make, put, change, burst: (n) => frameLoop.burst(n),
    shoot: () => cs.shoot(), cut: (at, radius) => cs.cut(at, radius), place,
    wheelVehicles, drawAhead: moverBridge.drawAhead, fallOn: moverBridge.fallOn,
    stepSpells: cs.stepSpells, stepFight: cs.stepFight, drawSpells: cs.drawSpells, syncWeapon: cs.syncWeapon, worldPace: cs.worldPace,
    shade, car, fineCar, hands, carried, block, beforeEye, thing, restedRows, rowsOf, fineRows, ball, stream,
  })
  slots.playHooks = { ...toolsApi.playHooks, carEntry,
    beforeStunts: (dt, reset) => playFeat?.delivery?.ctrl?.northBeach?.beforeStunts(dt, reset || !!cs.rewind && cs.rewind.state !== 'live'),
  }
  Object.assign((globalThis as { engine?: Record<string, unknown> }).engine ?? {}, {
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
  })
  slots.syncEngineGlobals?.()

  // 11. Street life, neighborhood, kept library placement & storefront signboards.
  let setDownGen = 0
  streetKept = createStreetAndKept({
    query, far, core, getInner, device, gpu, canvas, world, march, farModel, pluginDraws, controls, over, pose, began,
    view: () => camera.view(), eyeFine: camera.eyeFine, first, firstEye: camera.firstEye, enter: camera.enter,
    seen, arrivalAsked, stageWorkbench, garagesWanted, localRagdolls: cs.localRagdolls,
    isBeforeGarageDoor: (xM, zM, reach, width) => playFeat?.isBeforeGarageDoor(xM, zM, reach, width) ?? false,
    alive, me, falling, debris, smoke, folk, observeNpcFolk, folkClock, shocks, takenOff, shotFolkSeeds,
    limp: cs.limp, cuts, inTheWay: () => inTheWayFn(), lookFaces, facePool,
    loadHeroRenderer: (mode) => tier1.pipelines.loadHeroRenderer(mode), askSmoother, prebakeLook, detailImage, wornLooks, fleetModels,
    signs, engineFrame, ensurePlacesPayload: mapNav.ensurePlacesPayload,
    storefrontPlacement: (id) => playFeat?.walkIn?.placementFor(id),
    nearPicture: pipelines.nearPicture, afterNearPaint: pipelines.afterNearPaint, afterDissolve: pipelines.afterDissolve,
    getHour: () => atmos.hour, getSoloSimTime: () => frameLoop.soloSimTime,
    getFov: () => camera.fov, setFov: (v) => { camera.fov = v }, getWay: () => camera.way,
    getHeard: () => moverBridge.heard, getFlags, setPaused: (on) => { frameLoop.paused = on },
    isLanding: () => camera.landing,
    isPodiumActive: getPodiumActive, isResetting: () => Boolean(localUi?.resettingNow),
    getSetDownGen: () => setDownGen, nextSetDownGen: () => ++setDownGen,
    getTelemetry: () => slots.telemetry, getEars: () => pipelines.ears,
    getRacing: () => racingBoot?.racing ?? null, getPoliceFeat: () => playFeat?.police ?? null,
    onPlayerCollision: (speed, at, inVehicle) => playerHealth.damage({ kind: 'collision', speed, inVehicle }, { x: at[0], z: at[2] }),
    getHeroVehicleMod: () => pipelines.heroVehicleMod, setHeroVehicleMod: (mod) => { pipelines.heroVehicleMod = mod },
    markGrassNeedsRefresh: () => { tier1.scene.grassNeedsRefresh = true }, put, change, mover,
    onEnterStreet: (target) => carEntry?.startForStreet(target) ?? false,
    suppressEnter: () => Boolean(carEntry?.active),
  })
  slots.getStreetLife = () => streetKept?.streetLife ?? null
  slots.getNeighborhood = () => streetKept?.neighborhood ?? null
  slots.getStreetMeshOn = () => streetKept?.streetMeshOn() ?? (query.get('streetMesh') !== '0')

  // 12. Local UI, realm reset, PlayHud, Settings panel, car summon, homecoming & mobile triggers.
  localUi = createLocalRealmUi({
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
    finishLoading: () => pipelines.finishLoading(), unveil: camera.unveil, noWayIn: camera.noWayIn, setDeaf: () => camera.hush(),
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
    ensureTelemetry: () => telemetrySys.ensureTelemetry(), getTelemetry: () => slots.telemetry, getFeedback: () => slots.feedback,
    released, me, alive, stuntHud, staff, falling, smoke, debris, roadTracks, carWheels, ragdolls,
    limp: cs.limp, folkSeen, wheelsOff: moverBridge.wheelsOff, ragdollMade: moverBridge.ragdollMade,
    cleftWaiters: moverBridge.cleftWaiters, moving, getLying: () => moverBridge.lying,
    clearLying: () => { moverBridge.lying = [] }, clearPutting, asked: moverBridge.asked, shocks, cuts,
    placedLamps: localLights.placedLamps, shotFolkSeeds, spoiled,
    getCleave: () => cs.cleave, getRewind: () => cs.rewind, getRubble: () => cs.rubble,
    getCombat: () => cs.combat, getMagic: () => toolsApi.magic, getGrass: () => cs.grass,
    setGrassNeedsRefresh: (v) => { tier1.scene.grassNeedsRefresh = v },
    setLastBlast: (v) => { cs.lastBlast = v },
    setHangOwed: (v) => { moverBridge.hangOwed = v }, setMoverHanging: (v) => { moverBridge.moverHanging = v },
    setAsleepUnsupported: (v) => { moverBridge.asleepUnsupported = v },
    setHeard: (v) => { moverBridge.heard = v }, setWaiting: (v) => { moverBridge.waiting = v },
    setBodies: (v) => { slots.bodies = v }, setBurning: (v) => { moverBridge.burning = v },
    setRunning: (v) => { moverBridge.running = v }, setTicking: (v) => { slots.ticking = v },
    setTickSentAt: (v) => { slots.tickSentAt = v }, setOwed: (v) => { moverBridge.owed = v },
    setFlames: (v) => { slots.flames = v }, spellsReady: cs.spellsReady, getSpellRate: () => cs.spellRate,
    getCatenaryWires: () => pipelines.catenaryWires, ensureCatenaryWires: () => pipelines.ensureCatenaryWires(),
    getCatenaryEnabled: () => pipelines.catenaryEnabled, setCatenaryEnabled: (v) => { pipelines.catenaryEnabled = v },
    getCatenaryShadowsEnabled: () => pipelines.catenaryShadowsEnabled,
    setCatenaryShadowsEnabled: (v) => { pipelines.catenaryShadowsEnabled = v },
    getLastCatenaryActive: () => tier1.overlays.lastCatenaryActive,
    getLastCatenaryShadowActive: () => tier1.scene.lastCatenaryShadowActive,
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
  })
  slots.isResetInProgress = () => localUi?.resetInProgress ?? false
  slots.getResetWarmFrames = () => localUi?.resetWarmFrames ?? 0
  slots.decResetWarmFrames = () => { if (localUi && localUi.resetWarmFrames > 0) localUi.resetWarmFrames-- }
  slots.isSettingsOpen = () => localUi?.realmUiRef?.settingsOpen ?? false
  slots.getPlayedHud = () => localUi?.playedHud ?? null
  slots.getSyncRadioTriggers = () => localUi?.syncRadioTriggers ?? null

  if (!stageWorkbench) {
    recovery = createRecovery({
      core, inner: getInner, controls, me, alive, pose, hud: over,
      home: { x: began.x * M, z: began.z * M },
      map: () => mapNav.mapSys?.data ?? null, ensureMap: mapNav.ensureMap,
      available: () => (!far || far.live) && !getPodiumActive() && !slots.isResetInProgress() && (first?.engaged ?? true) &&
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
      async prepare(x, z, radius) {
        if (!STREAM) return () => {}
        const workerNow = () => far ? personShadow.shadow : moverBridge.moverWorker
        const worker = workerNow()
        if (!worker) return null
        const release = await stageRecoveryGround(worker, x, z, radius)
        if (!release || worker !== workerNow()) { release?.(); return null }
        streetKept?.streetLife?.warmAt(x, z)
        return release
      },
      jumpEye,
      onPlayerDeath: () => playFeat?.police?.onPlayerDeath(),
      onFacilityRecovered: () => playerHealth.restore(),
      onRelocate() {
        jumped()
        pipelines.resetTaa()
        slots.telemetry?.noteTeleport({ reason: 'teleport' })
      },
    })
    const controller = recovery
    localUi.resetting.add(() => { controller.reset(); playerHealth.restore() })
    frameLoop.watchers.add((gap) => {
      const fl = tier1.frameLoop
      const dt = fl.renderPaused || fl.isMenuPaused() || mapNav.mapSys?.open ? 0 : Math.min(0.1, gap / 1000)
      controller.frame(dt)
      playerHealth.step(dt * cs.worldPace())
    })
  }

  // 13. Social, PhoneOS, Interiors, Walk-ins, Delivery, Garages, Police & Intro Chase.
  playFeat = createPlayFeatures({
    stunts: stuntHud.engine,
    query, device, sceneFormat: gpu.sceneFormat, core, getInner, world, getWorld: () => tier1.world, mover,
    getShadow: () => personShadow.shadow, getHeard: () => moverBridge.heard, put, change,
    setGrassNeedsRefresh: (r) => { tier1.scene.grassNeedsRefresh = r }, nearMain, over, controls, far, others,
    me, alive, pose, view: () => camera.view(), remoteActors, first,
    getMapSys: () => mapNav.mapSys, ensureMap: mapNav.ensureMap, getPlayedHud: () => localUi?.playedHud ?? null,
    grip: toolsApi.grip, march, marine, sky: atmos, resetTaa: () => pipelines.resetTaa(),
    getHour: () => atmos.hour, getEars: () => pipelines.ears,
    falling, jumped, features, getStreetLife: () => streetKept?.streetLife ?? null,
    getCachedPlaces: () => mapNav.cachedPlaces, ensurePlacesPayload: mapNav.ensurePlacesPayload, prebakeLook,
    onStorefrontPlacement: (fit) => streetKept?.neighborhood?.entranceFitted(fit),
    remembering: localUi.remembering,
    carSummon: localUi.carSummon, garageChoice: localUi.garageChoice, summonCarNow: localUi.summonCarNow,
    carKinds: streetKept.carKinds, carKindOf: localUi.carKindOf, remadeOf: localUi.remadeOf, carWheels,
    stageWorkbench, folk, observeNpcFolk, lively, garagesWanted, deliveryAsked, introAsked, finishLoading: pipelines.finishLoading, laid, jumpEye,
    getFov: () => camera.fov, setFov: (v) => { camera.fov = v }, setShot: (by) => { camera.shot = by },
    smoke, debris, getCombat: () => cs.combat, getTelemetry: () => slots.telemetry,
    getPodiumActive, getRacing: () => racingBoot?.racing ?? null, folkSeen, shotFolkSeeds, limp: cs.limp,
    getPlayerSiren: () => playerSiren, getResetInProgress: () => slots.isResetInProgress(),
    isCarEntryActive: () => Boolean(carEntry?.active),
    recoveryBusy, playerHealth,
    onPoliceRelease: (from) => {
      playFeat?.interiors?.exit()
      recovery?.release('busted', from)
    },
    resetting: localUi.resetting, afterDissolve: pipelines.afterDissolve,
    firstPicture: pipelines.firstPicture, nearPicture: pipelines.nearPicture,
  })
  slots.getInteriorSys = () => playFeat?.interiors ?? null
  slots.getWalkInSys = () => playFeat?.walkIn ?? null
  slots.getPhoneOs = () => playFeat?.phone ?? null
  slots.getSocial = () => playFeat?.social ?? null

  localUi.resetting.add(() => {
    carEntry?.reset()
    stuntHud.reset()
    localUi?.carSummon.clear()
    cs.pillarsResetHook?.()
    slots.telemetry?.edit({ op: 'reset' })
  })

  // 14. Flight recorder, feedback UI, `engine.carplay` & `engine.scenarios`.
  const telemetrySys = createTelemetrySystem({
    query, report, gpu, controls, over, pose, view: () => camera.view(), march, me, alive, world, folkClock,
    core, getInner, spent: frameLoop.spent, debris, smoke, marine, first,
    afterDissolve: pipelines.afterDissolve, firstPicture: pipelines.firstPicture,
    scenarioAsked, stuntHud, car, fineCar, tempo, streaks, summonCarNow: localUi.summonCarNow,
    carWheels, smoothing, carplay, mover, make, strike, cut: cs.cut, reset: localUi.reset,
    force: moverBridge.force, sparks: moverBridge.sparks, loose, firstStill: camera.firstStill,
    isMenuPaused: frameLoop.isMenuPaused, getFov: () => camera.fov,
    getStreetLife: () => streetKept?.streetLife ?? null, getSocial: () => playFeat?.social ?? null,
    getMapSys: () => mapNav.mapSys, getSettingsOpen: () => slots.isSettingsOpen(),
    getResetInProgress: () => slots.isResetInProgress(), getHour: () => atmos.hour, getActiveTier: () => graphics.activeTier,
    getLosses: () => ({
      movers: localUi?.moversLost ?? 0, shadows: personShadow.shadowLossesTotal, smoothers: smoother.losses,
      moverFailure: moverBridge.lastMoverFailure, shadowReason: personShadow.lastShadowReason, smootherReason: smoother.lastReason,
    }),
    getFrameState: () => ({
      frameMs: frameLoop.frameMs, gpuMs: frameLoop.gpuMs, cpuMs: frameLoop.cpuMs,
      workCpuMs: frameLoop.workCpuMs, presentWaitMs: frameLoop.presentWaitMs, scale: graphics.scale,
      bodies: slots.bodies, burning: moverBridge.burning, resting: camera.resting,
      paused: frameLoop.paused, asleepUnsupported: moverBridge.asleepUnsupported,
    }),
    getMoverState: () => ({
      ticking: slots.ticking, tickSentAt: slots.tickSentAt,
      waiting: moverBridge.waiting, wasmBytes: moverBridge.moverWasmBytes,
    }),
    ensureBodyCount: (min) => { slots.bodies = Math.max(slots.bodies, min) },
    onTelemetryReady: (recorder, feedback) => { slots.telemetry = recorder; slots.feedback = feedback },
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
    features: racingFeatures, alive, me, march, pacing, controls, over, world, marine, device,
    sceneFormat: gpu.sceneFormat, studioWanted, far, core, pose, mover, getInner,
    getShadow: () => personShadow.shadow, getPillars: () => cs.pillars, getEars: () => pipelines.ears,
    getStreetLife: () => streetKept?.streetLife ?? null, getPoliceFeat: () => playFeat?.police ?? null,
    getHour: () => atmos.hour, setHour: (h) => atmos.setHour(h), make, registerStudio,
  })
  slots.getRacing = () => racingBoot?.racing ?? null
  Object.defineProperty((globalThis as unknown as { engine: object }).engine, 'raceTuner', { get: () => racingBoot?.raceTuner ?? null, configurable: true, enumerable: true })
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
    defaultPlayerAvatar: stageWorkbench ? undefined : LOCAL ? LOCAL.playerAvatar : WORLD?.release ? SF_PLAYER_SKIN : undefined,
    resetTaa: () => tier1.pipelines.resetTaa(),
  })
  Object.assign((globalThis as unknown as { engine: object }).engine, {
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
    nearMain, march, marine, falling, alive, pose, view: () => camera.view(), controls,
    watchers: frameLoop.watchers, graphics: graphics.graphics, firstPicture: pipelines.firstPicture,
    roadTracks, carWheels, smoke, debris, moving, asked: moverBridge.asked, shocks, cuts, shotFolkSeeds,
    spoiled, far, mover, studioWaiting, registerStudio, getPodiumActive, setPodiumActive,
    getStreetLife: () => streetKept?.streetLife ?? null, getNeighborhood: () => streetKept?.neighborhood ?? null,
    getMoverWorker: () => moverBridge.moverWorker, getSkyLut: () => pipelines.skyLut,
    getCleave: () => cs.cleave, getRubble: () => cs.rubble,
    getHour: () => atmos.hour, setHour: (h) => atmos.setHour(h), setSunAngles: (az, el) => atmos.setSunAngles(az, el),
    getFov: () => camera.fov, setFov: (v) => { camera.fov = v },
    getBodies: () => slots.bodies, setBodies: (b) => { slots.bodies = b },
    getBurning: () => moverBridge.burning, setBurning: (b) => { moverBridge.burning = b },
    getLying: () => moverBridge.lying, clearLying: () => { moverBridge.lying = [] }, clearPutting,
    setRunning: (r) => { moverBridge.running = r }, setFlames: (f) => { slots.flames = f },
    setLastBlast: (b) => { cs.lastBlast = b },
    setGrassNeedsRefresh: (r) => { tier1.scene.grassNeedsRefresh = r },
    setWorkbenchLights: (fn) => localLights.setWorkbenchLights(fn),
    setPodiumPicturePending: (p) => { frameLoop.podiumPicturePending = p },
    setSourceDisplay: (pass) => { slots.sourceDisplay = pass },
    ensurePodiumRefl: () => pipelines.ensurePodiumRefl(), resetTaa: () => pipelines.resetTaa(),
    applyKnobsToSubsystems, probePixels, smoothen, loadHeroRenderer: () => pipelines.loadHeroRenderer(),
  })

  // 17. Portal, realm wheel & scripted benchmark flight (`?fly=1`).
  await bootPortalAndFlight({
    gpu, device, query, canvas, far, realm, world, march, pose, began, eyeFine: camera.eyeFine,
    people, townsfolk, core, folkClock, ownLook: atmos.ownLook, sunOf: atmos.sunOf, directOf, moonFor,
    setPaused: (on) => { frameLoop.paused = on }, me, over, controls, beginRealm,
    getEnterRealm: () => realmsMaking.enterRealm, setEnterRealm: (fn) => { realmsMaking.enterRealm = fn },
    joined, getFlags, setPortalToggle: (fn) => { portalToggle = fn },
    setPortalDraw: (fn) => { slots.portalDraw = fn }, setPortalLights: (fn) => localLights.setPortalLights(fn),
    flying, report, post, street, view: () => camera.view(),
    getFrameMs: () => frameLoop.frameMs, getGpuMs: () => frameLoop.gpuMs, getScale: () => graphics.scale,
    watchers: frameLoop.watchers, setSaying: (text) => { frameLoop.saying = text }, blast,
    getWaiting: () => moverBridge.waiting, loose,
    getLyingCount: () => moverBridge.lying.length, getPuttingCount: () => moverBridge.putting.length, fell,
  })
}
