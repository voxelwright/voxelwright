// Client-side social interaction, Smartphone OS, walk-in interiors,
// garages, Auto Stores, DoorSmash delivery, police wanted system, and intro chase extracted from `engine/page/main.ts`.
import { jetpackFeature } from '../features/jetpack.ts'
import type { PlayerHealth } from '../../../../../engine/page/damage-events.ts'
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import type { PlaceManifest } from '../../../../../engine/runtime/place-manifest.ts'
import { placeHasLoop } from '../../../../../engine/runtime/place-loader.ts'
import { hasSupportedIntroScript } from './boot.ts'
import type { CompatHarness } from './compat-global.ts'
import type { IntroServiceHandle } from './services.ts'
import { behind } from './behind-loader.ts'
import { actions } from '../../../../../engine/page/actions.ts'
import { ON as BAY_ON, STREAM, ground, holds, underfoot, unpin } from '../../../../../engine/page/bay.ts'
import { nameRoad } from '../bay.ts'
import type { CombatTools } from '../../../../../engine/page/combat-api.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import { moverEdit, type Edit } from '../../../../../engine/page/edits.ts'
import type { Feature } from '../../../../../engine/page/feature-registry.ts'
import type { AutoStoresFeature } from '../features/auto-stores.ts'
import type { DeliveryFeature } from '../features/delivery.ts'
import type { GaragesFeature } from '../features/garages.ts'
import type { HeistFeature } from '../features/heist.ts'
import type { PoliceFeature } from '../features/police.ts'
import type { AdBoardsFeature, AdBoardsInit } from '../features/ad-boards.ts'
import type { SfPursuitBreakersFeature } from '../features/pursuit-breakers.ts'
import type { RacingFeature } from '../../../../../engine/page/features/racing.ts'
import type { First } from '../../../../../engine/page/first.ts'
import type { Fog } from '../../../../../engine/page/fog.ts'
import type { FreeRoam } from '../free-roam.ts'
import type { beforeDoor } from '../garages.ts'
import type { Hands } from '../../../../../engine/page/hands.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { HuskPaintOverride } from '../../../../../engine/page/husk-materials.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { IntroFeature } from '../features/intro.ts'
import { highwayTest, afterOpening, waitForOpeningCar } from '../intro/opening.ts'
import { save } from '../../../../../engine/page/save.ts'
import { checkpoint, starterCar, type IntroSession } from '../../../../../engine/page/driver.ts'
import { introPlant } from '../intro/plant.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import type { MapSystem, MapSystemOptions } from '../../../../../engine/page/minimap.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { PlacesPayload } from '../../../src/neighborhood.ts'
import { coatOf, hexToPaint, type Respray } from '../../../../../engine/page/paint.ts'
import type { People, Person } from '../../../../../engine/page/people.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { PhoneOS } from '../../../../../engine/page/phone.ts'
import type { Pieces } from '../../../../../engine/page/pieces.ts'
import type { PlayHud } from '../../../../../engine/page/play-hud.ts'
import { isPoliceSeed, type OutcomeOrigin } from '../../../src/police.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { CarKind } from '../../../../../engine/page/save.ts'
import type { SocialCandidate, SocialController } from '../../../../../engine/page/social.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { carColors, type CarChoice, type CarSummon, type Remade } from '../../../../../engine/page/summon.ts'
import { plainSight } from '../../../../../engine/page/plain-sight.ts'
import { standsBy } from '../../../../../engine/page/eye.ts'
import type { Born } from '../../../../../engine/page/told.ts'
import { fleetModels } from '../../../../../engine/page/valet-models.ts'
import type { WalkInManager, WalkInPlacement } from '../../../../../engine/page/walkin-interiors.ts'
import { wasmView } from '../../../../../engine/page/wasm.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import type { World } from '../../../../../engine/page/world.ts'
import { M, headingQuat, type Core } from '../../../../../engine/page/main/types.ts'
import type { Atmosphere } from '../../../../../engine/page/main/atmosphere.ts'

const unitV = (a: readonly number[]): [number, number, number] => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1
  return [a[0] / l, a[1] / l, a[2] / l]
}

/** Minimal FeatureRegistry surface needed to register and start lazy play features. */
export interface PlayFeaturesRegistry {
  registerAndStart<F extends Feature<string, unknown>>(feature: F, init: F extends Feature<string, infer I> ? I : never): F
}

export interface PlayFeaturesDeps {
  readonly query: URLSearchParams
  readonly opening: IntroSession
  readonly device: GPUDevice
  readonly sceneFormat: GPUTextureFormat
  readonly core: Pick<Core, 'memory' | 'town_shop_front' | 'ground_at' | 'top_at' | 'world_kind' | 'feet_at' | 'hero_line' | 'bay_bridge_y' | 'bay_street_faces_local' | 'bay_street_face_count'>
  readonly getInner: () => object
  readonly getMoverWorker: () => Worker | null
  readonly world: Pick<World, 'done' | 'paged' | 'isBoxReady' | 'editCount' | 'submittedEditCount' | 'editsSince' | 'retireWalkIns' | 'hasLiveEdit' | 'recoverWalkIn'>
  readonly mover: { readonly shopWindows: boolean; postMessage(ask: Ask): void }
  readonly getShadow: () => { postMessage(ask: unknown): void } | null
  readonly prepareLanding: (x: number, z: number, radius: number) => Promise<(() => void) | null>
  readonly getHeard: () => number
  readonly put: () => void
  readonly change: (edit: Edit, farToo?: boolean) => void
  readonly touchGrass: (box: Edit['box']) => void
  readonly nearMain: (core: object, x: number, z: number, velocity?: readonly [number, number]) => Promise<boolean>
  readonly over: Hud
  readonly controls: Input
  readonly far: Link | null
  readonly others: Pick<ReturnType<typeof import('../../../../../engine/page/presence.ts').presence>, 'name' | 'everyone'> | null
  readonly me: Me
  readonly stunts: import('../../../../../engine/page/stunts.ts').StuntEngine
  readonly exitOnFoot: () => void
  readonly alive: Living
  readonly pose: Pose
  readonly view: () => View
  readonly remoteActors: ReadonlyMap<string, SocialCandidate>
  readonly first: First | null
  readonly getMapSys: () => MapSystem | null
  readonly ensureMap: () => Promise<boolean>
  readonly getPlayedHud: () => PlayHud | null
  readonly grip: Hands
  readonly march: Marcher
  readonly marine: Fog
  /** The sky and its sun, which an Auto Store's showroom turns to night and back. */
  readonly sky: Pick<Atmosphere, 'hour' | 'shown' | 'grade' | 'setHour' | 'setSunAngles' | 'lightBy'>
  readonly setVehiclePreview: (active: boolean) => void
  readonly resetTaa: () => void
  readonly getHour: () => number | null
  readonly getEars: () => ReturnType<typeof rawHearingFn> | null
  readonly falling: Pieces
  readonly features: PlayFeaturesRegistry
  readonly getStreetLife: () => Street | null
  readonly onStorefrontPlacement: (fit: WalkInPlacement) => void
  readonly getCachedPlaces: () => PlacesPayload | null
  readonly ensurePlacesPayload: () => Promise<PlacesPayload | null>
  readonly prebakeLook: (kinds: Uint16Array, size: readonly [number, number, number], smooth: boolean, surface?: string) => Promise<Born>
  readonly remembering: import('../../../../../engine/page/remember.ts').Remember
  readonly carSummon: CarSummon
  readonly garageChoice: CarChoice
  readonly summonCarNow: () => Promise<Thing | null>
  readonly carKinds: WeakMap<Thing, CarKind>
  readonly carKindOf: (r: Thing) => CarKind
  /** Cars the save never remembers. */
  readonly onLoan: WeakSet<Thing>
  readonly remadeOf: (kind: CarKind, paint: Respray | null) => Remade | null
  readonly carWheels: Wheels
  readonly stageWorkbench: boolean
  readonly folk: Pick<People, 'from' | 'characters' | 'drewClose'>
  readonly avatar: import('../../../../../engine/page/avatar-api.ts').AvatarController
  readonly observeNpcFolk: (src: (v: View, s: number) => readonly Person[], outdoorOnly?: boolean) => (v: View, s: number) => readonly Person[]
  readonly lively: boolean
  readonly garagesWanted: boolean
  readonly deliveryAsked: boolean
  readonly introAsked: boolean
  readonly finishLoading: () => void
  readonly awaitBootGate?: () => Promise<void>
  readonly laid: { readonly w: number; readonly h: number }
  readonly jumpEye: (to: Partial<Pose>) => void
  readonly getFov: () => number
  readonly setFov: (v: number) => void
  readonly setShot: (by: { before?(): void; after(dt: number): void } | null) => void
  readonly getShot: () => { before?(): void; after(dt: number): void } | null
  readonly smoke: Puffs
  readonly debris: Crumbs
  readonly getCombat: () => CombatTools | null
  readonly getTelemetry: () => Pick<Recorder, 'noteUnreplayableEdit' | 'event'> | null
  readonly getPodiumActive: () => boolean
  readonly getRacing: () => Pick<RacingFeature, 'state'> | null
  readonly folkSeen: ReadonlyMap<number, Person>
  readonly shotFolkSeeds: ReadonlySet<number>
  readonly limp: ReadonlyMap<number, unknown>
  readonly getPlayerSiren: () => { at: readonly [number, number, number]; intensity: number; yelp: boolean } | null
  readonly getResetInProgress: () => boolean
  readonly isCarEntryActive?: () => boolean
  readonly recoveryBusy: () => boolean
  readonly playerHealth: PlayerHealth
  readonly onPoliceRelease: (from: OutcomeOrigin) => void
  readonly resetting: Set<() => void>
  readonly cuts?: { at: [number, number, number]; radius: number }[]
  readonly registerRegion?: (spec: NonNullable<Ask['regionRegister']>) => Promise<number>
  readonly registerBreakaway?: (spec: NonNullable<Ask['breakawayRegister']>) => Promise<number>
  /** The pictures on the city's AI billboards: where they draw, and how the city is seen in the frame. */
  readonly signs?: Pick<AdBoardsInit, 'passes' | 'strike' | 'small' | 'reach' | 'cell' | 'day' | 'dull' | 'faced' | 'drawn'>
  readonly afterDissolve: Promise<void>
  readonly firstPicture: Promise<void>
  readonly nearPicture: Promise<void>
  /** Live World getter so walk-in `commitCells`/`laidStill`/`retire` stay bound after `device.lost` recovery (#1495). */
  readonly getWorld?: () => World
  readonly place?: PlaceManifest | null
  readonly compat?: CompatHarness
  readonly onIntroReady?: (intro: IntroServiceHandle | null) => void
}

export interface PlayFeaturesController {
  readonly social: SocialController | null
  readonly phone: PhoneOS | null
  readonly walkIn: WalkInManager | null
  readonly delivery: DeliveryFeature | null
  readonly roam: FreeRoam | null
  readonly garages: GaragesFeature | null
  readonly autoStores: AutoStoresFeature | null
  readonly police: PoliceFeature | null
  readonly pursuitBreakers: SfPursuitBreakersFeature | null
  readonly adBoards: AdBoardsFeature | null
  readonly heist: HeistFeature | null
  readonly ready: Promise<void>
  ensurePlayFeatures(): Promise<void>
  startDelivery(): Promise<void>
  startIntro(): Promise<void>
  mapLayer: NonNullable<MapSystemOptions['layer']>
  layCells(edit: Edit): number
  laidStill(index: number): boolean
  /** Whether a column (cells) is in a room cut into a building: a shop, a garage or the showroom. No grass grows there. */
  inRoom(cx: number, cz: number): boolean
  isBeforeGarageDoor(xM: number, zM: number, reach?: number, width?: number): boolean
}

/** Settled rubble may still be buffered on desktop. Publish it before
 * reading the log, so recovery leaves every newly owned cell alone. */
export function recoverShop({ put, world }: Pick<PlayFeaturesDeps, 'put' | 'world'>,
  edit: Edit, first?: number, covers?: number[], front = false) {
  put()
  return first === undefined && !front ? edit : world.recoverWalkIn(edit, first ?? 0, covers, front)
}

// Keep the live handle. The street query borrows a pointer into the
// current core and a Studio rollback can remove the query altogether.
export function walkInLand(core: PlayFeaturesDeps['core'], bay: boolean) {
  return bay ? core : { ground_at: core.ground_at, top_at: core.top_at, world_kind: core.world_kind }
}

// The page checks a wider box than the worker uses to place the car.
export function streetGround(deps: Pick<PlayFeaturesDeps, 'getInner' | 'prepareLanding'>) {
  const r = 290
  return {
    ready(x: number, z: number) {
      const gx = Math.round(x * M), gz = Math.round(z * M)
      return holds(deps.getInner(), gx - r, gz - r, gx + r, gz + r, 1)
    },
    async warm(x: number, z: number) {
      // The start can be behind the streaming window by the time the
      // driver retries. Hold the page's whole readiness box as well as
      // the worker's landing sites until the new pose comes back.
      const gx = Math.round(x * M), gz = Math.round(z * M)
      const owner = deps.getInner(), pins: object[] = []
      let release: (() => void) | null = null, handedOff = false
      const drop = () => { unpin(pins); release?.() }
      try {
        const missing = await ground(owner, gx - r, gz - r, gx + r, gz + r, 1, 2000, pins, 'staged')
        if (missing || owner !== deps.getInner()) return null
        // Include the alternate starts up to 14 m behind the line.
        release = await deps.prepareLanding(gx, gz, 220)
        if (!release || owner !== deps.getInner()) return null
        handedOff = true
        return drop
      } finally {
        if (!handedOff) drop()
      }
    },
  }
}

// Body ids belong to one mover. During replacement the page still draws
// the old car, but placing it would only move the drawing and save it.
// Keep the save paused until moverLost has retired that car.
export function pickupCompletion(deps: Pick<PlayFeaturesDeps, 'getMoverWorker' | 'remembering' | 'over'>,
  worker: Worker, rollback: () => void, releaseGround: () => void) {
  return (landed: boolean) => {
    const current = deps.getMoverWorker()
    try {
      if (!current) deps.over.notice('Pickup interrupted. Waiting for the street to reload.', 4000)
      else if (!landed && current === worker) rollback()
    } finally {
      releaseGround()
      if (current) deps.remembering.hold('pickup', false)
    }
  }
}

/**
 * Seats the player in the car brought for a pickup. Whoever was on foot gets out on foot (`exitOnFoot`): the body goes
 * first, so the eye is back in its head, and the mount by itself would take them for a free camera (#2061).
 * Returns the undo: the view, and the body if there was one, back where they were.
 */
export function seatForPickup({ me, alive, pose, exitOnFoot }: Pick<PlayFeaturesDeps, 'me' | 'alive' | 'pose' | 'exitOnFoot'>, car: Thing) {
  const stood = me.on
  me.walk(false)
  const { x, y, z, yaw, pitch } = pose
  alive.mount(car)
  if (stood) exitOnFoot()
  return () => {
    Object.assign(pose, { x, y, z, yaw, pitch })
    alive.mount(null, { keepEyePosition: true })
  }
}

/**
 * Wires client-side social interaction, Smartphone OS, walk-in interiors,
 * garages, Auto Stores, DoorSmash delivery, police wanted system, `?delivery=1`, and `?intro=1`.
 */
export function createPlayFeatures(deps: PlayFeaturesDeps): PlayFeaturesController {
  const {
    query, device, sceneFormat, core, world, mover, put, change, nearMain,
    over, controls, far, others, me, alive, pose, view, remoteActors, first,
    grip, march, marine, falling, features, ensurePlacesPayload,
    prebakeLook, carSummon, garageChoice, summonCarNow, carKinds, carKindOf,
    remadeOf, carWheels, stageWorkbench, folk, observeNpcFolk, lively,
    garagesWanted, deliveryAsked, introAsked, laid, jumpEye, smoke, debris,
    folkSeen, shotFolkSeeds, limp, resetting, afterDissolve, firstPicture,
    nearPicture,
  } = deps

  let social: SocialController | null = null
  let phoneOs: PhoneOS | null = null
  let installValet: () => void
  const placeManifest = deps.place ?? null
  const canStartIntro = garagesWanted && !far && introAsked && hasSupportedIntroScript(placeManifest)
  const onboarding = canStartIntro && !highwayTest(query)
  let walkInSys: WalkInManager | null = null
  let walkInPushWrapped = false
  let delivery: DeliveryFeature | null = null
  let roam: FreeRoam | null = null
  let intro: IntroFeature | null = null
  // Mack's clear call lasts through the drop-off. The free-roam wanted
  // system must not start a second chase on the way to the shutter.
  const inIntro = () => !!intro?.scene || intro?.state === 'waiting' || intro?.state === 'pursuit' || intro?.state === 'chase'
  let garagesFeat: GaragesFeature | null = null
  let policeFeat: PoliceFeature | null = null
  let pursuitBreakersFeat: SfPursuitBreakersFeature | null = null
  let adBoardsFeat: AdBoardsFeature | null = null
  let storesFeat: AutoStoresFeature | null = null
  let heistFeat: HeistFeature | null = null
  let garagesOpen: string[] = []
  let beforeDoorFn: typeof beforeDoor | null = null
  let playFeaturesPromise: Promise<void> | null = null

  const isBeforeGarageDoor = (xM: number, zM: number, reach?: number, width?: number) =>
    Boolean(garagesOpen.length && beforeDoorFn && beforeDoorFn(garagesOpen, xM, zM, reach, width))

  const activeWorld = () => deps.getWorld ? deps.getWorld() : world
  /** Cells put in the world for a room (the walk-ins, the garages' bays): kept in this page's edits, told to the solver; which edit it is, and whether it still is. */
  const commitCells = (edit: Edit) => {
    deps.getTelemetry()?.noteUnreplayableEdit('lay')
    change(edit, false)
    mover.postMessage(moverEdit(edit, deps.getHeard()) satisfies Ask)
    deps.touchGrass(edit.box)
    return activeWorld().submittedEditCount
  }
  const layCells = (edit: Edit) => {
    put()
    return commitCells(edit)
  }
  const laidStill = (seq: number) => activeWorld().hasLiveEdit(seq)

  // The world round a place for the page's core and the physics' (the mover's and its shadow's), as a car put there needs.
  const reach = async (x: number, z: number) => {
    const gx = Math.round(x), gz = Math.round(z)
    mover.postMessage({ bay: [gx, gz] } as never)
    deps.getShadow()?.postMessage({ bay: [gx, gz] } as never)
    const inner = deps.getInner()
    if (STREAM) await Promise.all([underfoot(inner, gx, gz), nearMain(inner, gx, gz)])
  }

  const garagesAllowed = garagesWanted && (deliveryAsked || introAsked || placeHasLoop(placeManifest, 'garages'))
  const policeAllowed =
    !far && BAY_ON && lively && query.get('police') !== '0' &&
    (!placeManifest || (placeManifest.activityProfile.policePresence > 0 && placeHasLoop(placeManifest, 'police-pursuit')))
  const storesAllowed =
    !far && BAY_ON && !stageWorkbench && query.get('stores') !== '0' &&
    placeHasLoop(placeManifest, 'auto-stores')

  // The Marconi heist (#2359) needs its store, Mack's bay to end in, and the police.
  const heistAllowed = storesAllowed && garagesAllowed && policeAllowed && query.get('heist') !== '0'

  const soloStreet = BAY_ON && !far && !stageWorkbench
  const ensurePlayFeatures = (): Promise<void> => (playFeaturesPromise ??= Promise.all([
    import('../../../../../engine/page/social.ts'),
    import('../../../../../engine/page/phone.ts'),
    import('../../../../../engine/page/interior-blueprint.ts'),
    import('../../../../../engine/page/walkin-interiors.ts'),
    import('../garage.ts'),
    import('../features/delivery.ts'),
    soloStreet && placeHasLoop(placeManifest, 'street-dares') ? Promise.all([import('../free-roam.ts'), import('../free-roam-ui.ts'), import('../../../../../engine/page/street-records.ts')]) : Promise.resolve(null),
    import('../north-beach-course.ts'),
    import('../delivery.ts'),
    garagesAllowed ? import('../garages.ts') : Promise.resolve(null),
    garagesAllowed && !far ? import('../features/garages.ts') : Promise.resolve(null),
    policeAllowed ? import('../features/police.ts') : Promise.resolve(null),
    storesAllowed ? import('../features/auto-stores.ts') : Promise.resolve(null),
    soloStreet && !far ? import('../features/pursuit-breakers.ts') : Promise.resolve(null),
    // (The city plays on without its billboards.)
    soloStreet && deps.signs && query.get('ads') !== '0' ? import('../features/ad-boards.ts').catch((e: unknown) => { console.warn('the AI billboards did not load:', e); return null }) : Promise.resolve(null),
    // (Without its code there is no heist; the phone, the garages and the rest still start.)
    heistAllowed ? Promise.all([import('../features/heist.ts'), import('../../../../../engine/page/money.ts')]).catch((e: unknown) => { console.warn('the Marconi heist did not load:', e); return null }) : Promise.resolve(null),
    BAY_ON && !stageWorkbench ? import('../features/saved-seat.ts').then(async m => ({ feature: m.savedSeatFeature, at: await m.savedSeatAt() })) : Promise.resolve(null),
    BAY_ON && !stageWorkbench ? import('../features/jetpack-find.ts').then(async m => ({ feature: m.jetpackFindFeature, place: await m.jetpackCaseAt((sort, u, which) => core.hero_line(sort, u, which)) })).catch((e: unknown) => { console.warn('the jetpack\'s case did not load:', e); return null }) : Promise.resolve(null),
  ]).then(([{ createSocial }, { createPhone }, { storefrontBlueprint }, { createWalkInManager }, { createGarageApp }, { deliveryFeature }, streetPlay, { PIZZA, START, pickupSettled }, { rawShopToMeta }, garagesMod, garagesFeatMod, policeFeatMod, storesMod, pursuitBreakersMod, adBoardsMod, heistMods, savedSeat, jetpackFind]) => {
    if (garagesMod) {
      beforeDoorFn = garagesMod.beforeDoor
      garagesOpen = garagesMod.openGarages()
    }
    social = createSocial({
      hud: over,
      input: controls,
      world: far ? { base: far.base, me: far.me, name: () => others?.name ?? 'player', fetch: far.fetch } : null,
      observer: () => {
        const f = me.feet
        const v = view()
        return f ? { at: f.at, forward: v.forward, yaw: f.yaw } : { at: [pose.x * M, pose.y * M, pose.z * M], forward: v.forward, yaw: pose.yaw }
      },
      candidates: () => [...remoteActors.values()],
      disabled: () => Boolean((first && !first.engaged) || alive.riding || me.carEntryPose || deps.isCarEntryActive?.() || over.line.open || deps.getMapSys()?.open || deps.getPlayedHud()?.choosing),
      suppressKey: (code) =>
        (actions.matches('grab', code) && Boolean(grip.holding || grip.reach)) ||
        (actions.matches('vehicle', code) && Boolean(alive.near)) ||
        grip.offered.some((o) => Boolean(o.code) && (actions.dynamicCodeOf(`offer:${o.rule}/${o.id}`) || o.code) === code),
      avoidBoxes: () => deps.getPlayedHud()?.parts() ?? null,
      weather: () => march.rain > 0.25 ? 'rain' : marine.strength > 0.35 ? 'fog' : march.day < 0.25 ? 'night' : 'clear',
      isAway: (who) => {
        if (!who.remote) return who.seed !== undefined && (limp.has(who.seed) || shotFolkSeeds.has(who.seed))
        const them = others?.everyone().find((p) => p.by === who.id)
        return !them || them.riding !== undefined || them.doing.down
      },
      close: {
        eye: view,
        drawn: (who) => who.remote ? folk.drewClose(who.seed ?? NaN, who.id) : who.seed !== undefined && folk.drewClose(who.seed),
        clear: plainSight(standsBy((x, y, z) => core.world_kind(x, y, z)), (x, z, reach, out) => me.decks?.(x, z, reach, out) ?? 0),
      },
      district: () => document.getElementById('where')?.firstElementChild?.textContent?.trim() ?? '',
      onLaugh: (at) => deps.getEars()?.environment.laugh([at[0], at[1] + 15, at[2]]),
      canTalk: () => Boolean(far && over.line.onsubmit),
      openTalk: () => { if (far && over.line.onsubmit) over.line.show() },
    })
    phoneOs = createPhone({
      hud: over,
      input: controls,
      hour: () => deps.getHour() ?? 12,
      engaged: () => first?.engaged ?? true,
      driving: () => Boolean(alive.riding && (alive.riding.controls ?? 'drive') === 'drive'),
      blocked: () => Boolean(document.documentElement.classList.contains('mack-scene') ||
        storesFeat?.open || (garagesFeat && garagesFeat.phase !== 'idle' && garagesFeat.phase !== 'leaving') ||
        (intro?.scene && garagesFeat && garagesFeat.phase !== 'idle') || deps.getMapSys()?.open ||
        deps.getPlayedHud()?.choosing || deps.getPlayedHud()?.quickMenuOpen || over.line.open || document.documentElement.classList.contains('drawer')),
      sound: () => deps.getEars()?.voice ?? null,
      telemetry: () => alive.telemetry ? { kmh: alive.telemetry.kmh, slip: alive.telemetry.slip, drifting: alive.telemetry.drifting } : null,
      car: () => (alive.riding ? deps.getPlayedHud()?.body() ?? null : null),
      weather: () => march.rain > 0.25 ? 'rain' : marine.strength > 0.35 ? 'fog' : march.day < 0.25 ? 'night' : 'clear',
      onOpenChange: (isOpen, driving) => {
        me.phoneReading = isOpen && me.on && !driving
      },
    })
    walkInSys = !far ? createWalkInManager({
      shopWindows: mover.shopWindows,
      changes: activeWorld(),
      retire: seqs => activeWorld().retireWalkIns(seqs),
      device,
      format: sceneFormat,
      pieces: falling,
      hud: over,
      input: controls,
      land: walkInLand(core, BAY_ON),
      terrainReady: (p) => holds(deps.getInner(), Math.floor(p.x * M) - 260, Math.floor(p.z * M) - 260, Math.ceil(p.x * M) + 260, Math.ceil(p.z * M) + 260, 1),
      shellReady: (box) => {
        const w = activeWorld()
        return !w.paged || w.isBoxReady(0, box)
      },
      lay: (edit, first, covers, front) => {
        const shell = recoverShop(deps, edit, first, covers, front)
        // Only a front is ever let go again (`retire`). A room is in no group, so it stays as it does without the switch.
        return shell && commitCells({ ...shell, walkInShell: true, ...(front ? {} : { walkInGroup: 0 }) })
      },
      shellRetained: laidStill,
      cut: layCells,
      onPlacement: deps.onStorefrontPlacement,
      blueprintFor: storefrontBlueprint,
      onSfx: (k) => { void import('../../../../../engine/page/delivery-sound.ts').then((m) => m.playDeliverySfx(deps.getEars()?.voice, k)) },
    }) : null
    // Once: a failed init is retried from the top, and each retry would otherwise wrap the last wrapper.
    if (walkInSys && !walkInPushWrapped) {
      walkInPushWrapped = true
      const prevPushOut = me.footPushOut
      const walkInPush: [number, number, number] = [0, 0, 0]
      me.footPushOut = (x, y, z, radius, out) => {
        const base = prevPushOut?.(x, y, z, radius, out) ?? null
        const indoor = walkInSys!.pushOutFoot(x + (base?.[0] ?? 0), y, z + (base?.[2] ?? 0), radius, walkInPush)
        if (!indoor) return base
        out[0] = (base?.[0] ?? 0) + indoor[0]
        out[1] = 0
        out[2] = (base?.[2] ?? 0) + indoor[2]
        return out
      }
    }
    const startGround = streetGround(deps)
    const streetWorld = {
      lay: layCells,
      retained: laidStill,
      ready: startGround.ready,
      radioVolume: () => {
        const station = deps.getEars()?.radio.state
        return station?.playing && station.provider === 'fm' ? station.volume : 0
      },
      bulletin(headline: string, location: string) {
        const radio = deps.getEars()?.radio
        if (!radio) return ''
        const station = radio.state.station.name
        radio.receiveBulletin({
          eventId: 'street-' + performance.now(), origin: station, district: location, hops: 0,
          headline, cue: headline,
        })
        return station
      },
      busy(continuing = false) {
        if (inIntro() || garagesFeat?.delivery === 'going') return 'Finish the garage delivery first.'
        if (policeFeat?.phase === 'busted' || (!continuing && policeFeat?.stars)) return 'Lose the police first.'
        const racing = deps.getRacing()
        if (racing && racing.state !== 'idle') return 'Finish the race first.'
        if (heistFeat?.on) return 'Finish with the gold Marconi first.'
        if (garagesFeat && garagesFeat.phase !== 'idle') return 'Leave the garage first.'
        if (walkInSys?.inside || deps.getPodiumActive() || deps.recoveryBusy() || deps.getResetInProgress()) return 'Head back to the street first.'
        return ''
      },
    }
    const del = features.registerAndStart(deliveryFeature, {
      clock: getActiveSimClock(),
      closedBecause: () => heistFeat?.on || heistFeat?.job?.stage === 'steal' ? 'Finish the Marconi job first, or call it off in Messages.' : '',
      northBeach: soloStreet ? {
        ...streetWorld,
        engine: deps.stunts,
        roamBusy: () => !!roam?.visible,
        async prepare(live, signal) {
          const original = alive.riding, worker = deps.getMoverWorker()
          if (!worker) return null
          const gx = Math.round(START.x * M), gz = Math.round(START.z * M)
          const [places] = await Promise.all([ensurePlacesPayload(), deps.ensureMap(), reach(gx, gz)])
          const shop = places?.shops.find(s => s.c === 'pizza' && Math.hypot(s.x - PIZZA.x, s.z - PIZZA.z) < 2)
          if (!places || !shop || !live() || original !== alive.riding || worker !== deps.getMoverWorker()) return null
          // A camera update may evict a destination on a phone between
          // loading the map and placing the vehicle. Keep the pickup patch
          // pinned until the mover has acknowledged it. Water means no road.
          const tileOwner = deps.getInner(), pins: object[] = []
          let release: (() => void) | null = null, releaseOrigin: (() => void) | null = null
          let handedOff = false
          const releaseGround = () => {
            release?.()
            releaseOrigin?.()
            unpin(pins)
          }
          try {
            const missing = await ground(tileOwner, gx - 50, gz - 50, gx + 51, gz + 51, 1, 8000, pins)
            if (missing || !live() || worker !== deps.getMoverWorker() || tileOwner !== deps.getInner() || original !== alive.riding) return null
            const y = core.feet_at(gx, gz)
            if (!(y > 0)) return null
            release = await deps.prepareLanding(gx, gz, 50)
            if (!release || !live() || worker !== deps.getMoverWorker() || tileOwner !== deps.getInner() || original !== alive.riding) return null
            const driving = original?.alive && !original.state?.wrecked && (original.controls ?? 'drive') === 'drive' ? original : null
            const here = driving && alive.where(driving)?.at
            const shopMeta = rawShopToMeta(shop, places)
            // Never spawn a second body on top of a car already at Grant.
            // 65 cells (6.5 m) covers the longest car. Check the same
            // 18-cell height tolerance as the physics placement check.
            if (driving && here && Math.hypot(here[0] - gx, here[2] - gz) < 65) {
              if (Math.abs(here[1] - y) > 18 || !driving.state) return null
              return { car: driving, shop: shopMeta }
            }
            // Test the landing with a spare body. The driver's own vehicle
            // stays where it is, with its original condition, until acceptance.
            const { model, color, respray, rims } = garageChoice
            const kind = driving ? carKindOf(driving) : null
            const ask = (kind && remadeOf(kind, null)) ?? { model, color, rims, ...(respray ? { respray: coatOf(respray) } : {}) }
            const staged = await carSummon.remake(ask, { x: gx, y, z: gz, yaw: START.yaw }, null, undefined, true)
            if (!staged) return null
            const valid = () => live() && worker === deps.getMoverWorker() && tileOwner === deps.getInner() && original === alive.riding &&
              staged.alive && !staged.state?.wrecked && (!driving || (driving.alive && !driving.state?.wrecked))
            if (!valid()) { alive.vanish(staged); return null }
            let unseat = () => {}
            deps.remembering.hold('pickup', true)
            const undo = () => {
              deps.remembering.hold('pickup', false)
              if (tileOwner !== deps.getInner() || !staged.alive) return
              if (alive.riding === staged) {
                if (original?.alive) {
                  alive.mount(null, { suppressDismount: true })
                  alive.mount(original)
                } else unseat()
              }
              alive.vanish(staged)
            }
            signal.addEventListener('abort', undo, { once: true })
            const settled = pickupSettled(staged.state, gx, y, gz)
            alive.place(staged, [gx, y + 8, gz], headingQuat(staged.motor.front, START.yaw - Math.PI / 2))
            const end = performance.now() + 8000
            while (performance.now() < end) {
              await new Promise(requestAnimationFrame)
              if (!valid()) return null
              const landing = alive.where(staged, 'solver')
              if (!landing || !settled(staged.state, landing.at, alive.asleep(staged))) continue
              if (!driving) {
                carKinds.set(staged, { from: 'summon', model, color, respray, rims })
                unseat = seatForPickup(deps, staged)
                // This is the already settled car. No second placement.
                return { car: staged, shop: shopMeta, accept() {
                  signal.removeEventListener('abort', undo)
                  carSummon.adopt(staged)
                  deps.remembering.hold('pickup', false)
                } }
              }
              // The camera will leave the old neighbourhood. Pin a return
              // patch too, then snapshot the driver right before the move.
              const source = alive.where(driving, 'solver') ?? alive.where(driving)
              if (!source) return null
              const x = Math.round(source.at[0]), z = Math.round(source.at[2])
              releaseOrigin = await deps.prepareLanding(x, z, 120)
              if (!releaseOrigin || !valid()) return null
              const from = alive.where(driving, 'solver') ?? alive.where(driving)
              if (!from || Math.hypot(from.at[0] - x, from.at[2] - z) > 70) return null
              const at = [...from.at] as const, rot = [...from.rot] as const
              handedOff = true
              signal.addEventListener('abort', releaseGround, { once: true })
              return {
                car: driving, shop: shopMeta, pickupAt: landing.at,
                accept() {
                  signal.removeEventListener('abort', undo)
                  alive.vanish(staged)
                  alive.place(driving, landing.at, headingQuat(driving.motor.front, START.yaw - Math.PI / 2))
                  signal.removeEventListener('abort', releaseGround)
                  return pickupCompletion(deps, worker, () => {
                    // Never overwrite a reset, a recovery or a change of driver.
                    if (driving === alive.riding && driving.alive && !driving.state?.wrecked &&
                      tileOwner === deps.getInner() && !deps.getResetInProgress() && !deps.recoveryBusy()) {
                      alive.place(driving, at, rot)
                    }
                  }, releaseGround)
                },
              }
            }
            return null
          } finally { if (!handedOff) releaseGround() }
        },
      } : undefined,
      townFront: BAY_ON ? undefined : (x, z, shop) => {
        const ptr = core.town_shop_front(Math.round(x * M), Math.round(z * M), shop)
        if (!ptr) return null
        const [cx, cz, nz, width, depth, floorYCells] = wasmView(Int32Array, core.memory, ptr, 6)
        return { x: cx / M, z: cz / M, nx: 0, nz, widthM: width / M, lot: { depthM: depth / M, floorYCells } }
      },
      land: core,
      alive,
      hud: over,
      pieces: falling,
      phone: phoneOs,
      walkIn: walkInSys ?? undefined,
      map: () => deps.getMapSys(),
      street: () => deps.getStreetLife(),
      places: () => deps.getCachedPlaces(),
      input: controls,
      player: () => {
        const r = alive.rider, f = me.feet
        return {
          x: r ? r.at[0] / M : f ? f.at[0] / M : pose.x,
          y: r ? r.at[1] / M : f ? f.at[1] / M : pose.y,
          z: r ? r.at[2] / M : f ? f.at[2] / M : pose.z,
          yaw: r ? r.yaw : f ? f.yaw : pose.yaw,
          driving: !!alive.riding,
          onFoot: me.on && !alive.riding,
        }
      },
      engaged: () => first?.engaged ?? true,
      sound: () => deps.getEars()?.voice ?? null,
      hour: () => deps.getHour() ?? 12,
      onVehiclePrebake: (kinds, size) => { void prebakeLook(kinds, size, true).catch(() => {}) },
      vehicleModelOf: (thing) => {
        const k = carKindOf(thing)
        return k.from === 'other' ? null : k.model
      },
      summonScooter: async () => {
        const thing = await carSummon.summon({ model: 'scooter', color: 'Red' })
        if (thing) carKinds.set(thing, { from: 'summon', model: 'scooter', color: 'Red' })
        return thing
      },
    })
    delivery = del
    const phone = phoneOs
    installValet = () => {
      if (phone.apps.some(app => app.id === 'garage')) return
      phone.registerApp(createGarageApp(garageChoice, summonCarNow, () => alive.riding ? 'Summon on foot' : null, undefined, del.ctrl?.northBeach?.history, carSummon))
    }
    if (!onboarding || checkpoint(save)?.stage === 'handoff') installValet()
    const deliveryCtrl = del.ctrl!
    if (streetPlay) {
      const [{ freeRoam, clearStart }, { roamHud }, { streetNameAt }] = streetPlay
      const street = deps.getStreetLife
      roam = freeRoam({
        ...streetWorld, alive, land: core, stunts: deps.stunts,
        available: ejected => (first?.engaged ?? true) && (ejected || controls.live('mounted')) && !phoneOs?.open &&
          !deliveryCtrl.shift.active && !deliveryCtrl.activeOrders.length && !deliveryCtrl.northBeach?.active && !streetWorld.busy(true),
        wanted: () => !!policeFeat?.stars,
        warm: startGround.warm,
        lineUp(spot, car) {
          const pos = clearStart(spot, car, alive, street(), core)
          if (pos) alive.place(car, pos, headingQuat(car.motor.front, Math.atan2(spot.az, spot.ax)))
          return pos
        },
        refill: (id, share) => mover.postMessage({ refill: { id, share } }),
        collapse(x, y, z, ax, az) {
          for (const t of [-22, 0, 22]) {
            debris.burst([x - az * t, y + 32, z + ax * t], 6, 28, [0.72, 0.38, 0.13], 1.4, 2.8, 0.38, 'splinter')
          }
          return policeFeat?.breakPursuit(x, y, z, ax, az) ?? 0
        },
        people: () => street()?.people ?? [],
        canSpeak: p => !limp.has(p.seed) && !shotFolkSeeds.has(p.seed) && !isPoliceSeed(p.seed),
        street: () => {
          const p = alive.rider?.at
          return p ? streetNameAt(deps.getMapSys()?.data, p[0], p[2]) : ''
        },
        radio: (words, place) => deliveryCtrl.northBeach?.report(words, place) ?? false,
      }, roamHud(over, controls, () => roam?.retry(), () => roam?.cancel()))
    }
    phoneOs.registerApp(del.phoneApp())
    if (!stageWorkbench && query.get('people') !== '0') folk.from.push(observeNpcFolk(deliveryCtrl.folk))
    if (garagesFeatMod && garagesMod && !far && garagesOpen.length) {
      const previewOrig = new WeakMap<object, { tint: readonly [number, number, number, number] | undefined; paintMaterialId: number | undefined }>()
      const previewHuskOrig = new WeakMap<Thing, { paint: HuskPaintOverride | null | undefined; hadRespray: boolean; baseCoat: number | undefined }>()
      const g = features.registerAndStart(garagesFeatMod.garagesFeature, {
        input: controls,
        land: walkInLand(core, BAY_ON),
        open: garagesOpen,
        driverNote: () => deliveryCtrl.northBeach?.mechanic(deliveryCtrl.upgradesFor(deliveryCtrl.activeVehicleId).fragileShock) ?? '',
        places: ensurePlacesPayload,
        ready: (x, z) => holds(deps.getInner(), Math.floor(x * M) - 260, Math.floor(z * M) - 260, Math.ceil(x * M) + 260, Math.ceil(z * M) + 260, 1),
        lay: layCells,
        retained: laidStill,
        // (The stolen car is handed over at Mack's, not worked on: features/heist.ts.)
        riding: () => intro?.state === 'chase' || (garagesFeat?.phase === 'idle' && heistFeat?.mine(alive.riding)) ? null : alive.driving,
        where: (t, source) => (t.alive ? alive.where(t, source) : null),
        speed: () => (alive.telemetry?.kmh ?? 0) / 3.6,
        hold: (on) => { alive.race.hold = on; if (on && alive.riding) carWheels.cool(alive.riding.id) },
        repair: (t) => alive.repair(t),
        remake: async (t, at, paint) => {
          const kind = carKindOf(t), ask = remadeOf(kind, paint)
          const thing = ask ? await carSummon.remake(ask, at, t) : null
          if (!thing) return null
          carKinds.set(thing, kind.from === 'other' ? kind : { ...kind, respray: paint ?? undefined })
          heistFeat?.swapped(t, thing, paint)
          alive.mount(thing)
          return thing
        },
        paint: (t) => { const k = carKindOf(t); return k.from === 'other' ? null : k.respray ?? null },
        preview: (t, paint) => {
          if (t.husk) {
            if (!previewHuskOrig.has(t)) {
              const k = carKindOf(t)
              const baseCoat = k.from === 'street'
                ? k.coat
                : k.from === 'summon' && Object.hasOwn(carColors, k.color)
                  ? (12 | (carColors[k.color as keyof typeof carColors] << 8))
                  : undefined
              previewHuskOrig.set(t, { paint: t.husk.paint, hadRespray: k.from !== 'other' && !!k.respray, baseCoat })
            }
            const orig = previewHuskOrig.get(t)!
            t.husk = { ...t.husk, paint: garagesMod.previewHuskPaint(orig.paint, t.husk.id, paint, orig.hadRespray, orig.baseCoat) }
          }
          const hero = alive.pieces(t).worn[0]?.hero as { tint?: readonly [number, number, number, number]; paintMaterialId?: number } | undefined
          if (!hero) return
          if (!previewOrig.has(hero)) previewOrig.set(hero, { tint: hero.tint, paintMaterialId: hero.paintMaterialId })
          const orig = previewOrig.get(hero)!
          if (!paint) {
            hero.tint = orig.tint
            hero.paintMaterialId = orig.paintMaterialId
            return
          }
          if (paint.colour) {
            const [r, g, b] = hexToPaint(paint.colour)
            hero.tint = [Math.min(r, 0.999), g, b, 1]
          } else if (paint.finish !== null && orig.tint === undefined) {
            hero.tint = [0.80, 0.81, 0.82, 1]
          } else {
            hero.tint = orig.tint
          }
          hero.paintMaterialId = paint.finish !== null ? paint.finish : orig.paintMaterialId
        },
        done: (car) => { deps.getTelemetry()?.event('garage'); heistFeat?.worked(car); policeFeat?.onGarageRespray() },
        phase: (phase) => deps.getTelemetry()?.event('garage_phase', { phase }),
        shot: (by) => { deps.setShot(by) },
        eye: () => ({ at: [pose.x * M, pose.y * M, pose.z * M], yaw: pose.yaw, pitch: pose.pitch }),
        tall: () => laid.h > laid.w,
        aspect: () => laid.w / laid.h,
        setEye: (at, yaw, pitch) => jumpEye({ x: at[0] / M, y: at[1] / M, z: at[2] / M, yaw, pitch }),
        fov: () => deps.getFov(),
        setFov: (v) => { deps.setFov(v) },
        sound: (patch, at, force = 0.7) => deps.getEars()?.voice.play(patch, { at: [at[0], at[1], at[2]], force, size: 1, reach: 40, travels: false }),
        sparks: (at) => smoke.emitMoltenSparks([at[0], at[1], at[2]], 3, [0, 0.6, 0], [1, 0.92, 0.76]),
        mist: (at, colour) => smoke.paint([at[0], at[1], at[2]], [0, 0, 0], colour, true),
        jet: (at, toward, colour) => smoke.paint([at[0], at[1], at[2]], [toward[0], toward[1], toward[2]], colour),
        ensureMap: deps.ensureMap,
        route: (x, z, name) => !!deps.getMapSys()?.setDestination(x, z, name, { isGarage: true, manualArrival: true }),
        unroute: () => deps.getMapSys()?.clearDestination(),
        openMap: () => deps.getMapSys()?.toggle(true),
      })
      garagesFeat = g
      resetting.add(() => g.reset())
      if (!stageWorkbench && query.get('people') !== '0') folk.from.push(observeNpcFolk((_view, seconds) => g.folk(seconds)))
    }
    if (storesMod) {
      const s = features.registerAndStart(storesMod.autoStoresFeature, {
        input: controls,
        player: () => {
          if (first && !first.engaged) return null
          const r = alive.riding
          if (r) {
            const w = r.alive && (r.controls ?? 'drive') === 'drive' ? alive.where(r) : null
            return w ? { x: w.at[0] / M, z: w.at[2] / M, speed: (alive.telemetry?.kmh ?? 0) / 3.6, driving: true } : null
          }
          const f = me.on ? me.feet : null
          return f ? { x: f.at[0] / M, z: f.at[2] / M, speed: me.moveSpeed / M, driving: false } : null
        },
        // A showroom holds the player still, so it stays shut while anything is after them or already has the screen.
        closedBecause: () => {
          const racing = deps.getRacing()
          if (policeFeat && policeFeat.stars > 0) return 'The Auto Store won’t open its doors with the police after you.'
          if (racing && racing.state !== 'idle') return 'The Auto Store opens after the race.'
          if (inIntro()) return 'Finish the garage delivery first.'
          if (deliveryCtrl.northBeach?.active) return 'Finish the pizza delivery first.'
          if (heistFeat?.on) return 'Not while you’re in the owner’s car.'
          if (garagesFeat && garagesFeat.phase !== 'idle') return 'The Auto Store opens once the garage is done.'
          if (phoneOs?.open || walkInSys?.inside || deps.getPodiumActive() || deps.recoveryBusy() || deps.getResetInProgress()) return 'The Auto Store is closed for a moment.'
          return null
        },
        riding: () => alive.driving,
        hold: (on) => { alive.race.hold = on; if (on && alive.riding) carWheels.cool(alive.riding.id) },
        cars: carSummon,
        there: (car) => car.alive,
        remove: (car) => { if (car.alive) alive.vanish(car) },
        drive: (car, kind) => {
          carKinds.set(car, kind)
          // (Mounting stops the walking itself and remembers to start it again on getting out: living-wiring.ts.)
          alive.mount(car)
          deps.getTelemetry()?.event('auto_store_drive')
        },
        notice: (text) => over.notice(text, 4000),
        light: storesMod.showroomLight({ march, fog: marine, sky: deps.sky, resetTaa: deps.resetTaa }),
        shot: (by) => { deps.setShot(by) },
        eye: () => ({ at: [pose.x * M, pose.y * M, pose.z * M], yaw: pose.yaw, pitch: pose.pitch }),
        setEye: (at, yaw, pitch) => jumpEye({ x: at[0] / M, y: at[1] / M, z: at[2] / M, yaw, pitch }),
        fov: () => deps.getFov(),
        setFov: (v) => { deps.setFov(v) },
        tall: () => laid.h > laid.w,
      })
      storesFeat = s
      resetting.add(() => s.reset())
    }
    if (policeFeatMod && !far && BAY_ON && lively) {
      const p = features.registerAndStart(policeFeatMod.policeFeature, {
        mount: over.panel('police'),
        street: () => deps.getStreetLife(),
        groundAt: (x, z) => core.ground_at(Math.round(x), Math.round(z)),
        hasLos: (from, to) => {
          const losCore = core as typeof core & { world_los?: (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => number }
          if (losCore.world_los) {
            return losCore.world_los(from[0], from[1], from[2], to[0], to[1], to[2]) !== 0
          }
          const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2]
          const dist = Math.hypot(dx, dy, dz)
          if (dist < 2) return true
          const reach = dist - 2
          const ux = dx / dist, uy = dy / dist, uz = dz / dist
          const stride = 5
          for (let t = stride; t < reach + stride; t += stride) {
            const sampleT = t > reach ? reach : t
            if (core.world_kind(Math.floor(from[0] + ux * sampleT), Math.floor(from[1] + uy * sampleT), Math.floor(from[2] + uz * sampleT)) !== 0) {
              return false
            }
            if (sampleT >= reach) break
          }
          return true
        },
        player: () => {
          const r = alive.riding, f = me.feet
          if (r && r.alive) {
            const w = alive.where(r)
            const k = carKindOf(r)
            const paintTag = k.from === 'other' ? '' : (k.respray?.colour ?? '')
            if (w) {
              return {
                x: w.at[0], y: w.at[1], z: w.at[2],
                yaw: Math.atan2(w.front[0], -w.front[2]),
                speed: ((alive.telemetry?.kmh ?? 0) / 3.6) * M,
                driving: true,
                vehicleKey: `${r.id}:${paintTag}`,
                // Keep officers from shooting or busting a player held still inside a garage bay mid-respray (#2061).
                indoors: Boolean(garagesFeat && garagesFeat.phase !== 'idle' && garagesFeat.phase !== 'leaving'),
              }
            }
          }
          const indoors = Boolean(f && walkInSys?.containsCellXZ(Math.round(f.at[0]), Math.round(f.at[2])))
          if (f) {
            return {
              x: f.at[0], y: f.at[1], z: f.at[2],
              yaw: f.yaw, speed: me.moveSpeed, driving: false, vehicleKey: null, indoors,
            }
          }
          return {
            x: pose.x * M, y: pose.y * M, z: pose.z * M,
            yaw: pose.yaw, speed: 0, driving: false, vehicleKey: null, indoors,
          }
        },
        suspended: () => {
          const racing = deps.getRacing()
          return Boolean(
            far ||
            deps.getPodiumActive() ||
            storesFeat?.open ||
            (first && !first.engaged) ||
            (racing && racing.state !== 'idle') ||
            inIntro()
          )
        },
        body: deps.playerHealth,
        recovering: deps.recoveryBusy,
        civiliansNear: (at, radius) => {
          let count = 0
          for (const person of folkSeen.values()) {
            if (person.own || isPoliceSeed(person.seed) || shotFolkSeeds.has(person.seed) || limp.has(person.seed)) continue
            if (Math.hypot(person.at[0] - at[0], person.at[2] - at[2]) <= radius) count++
          }
          const st = deps.getStreetLife()
          if (count === 0 && st) {
            for (const c of st.snapshot(at[0], at[2], radius)) {
              if (c.kind === 'traffic' && c.emergency !== 'police') { count++; break }
            }
          }
          return count
        },
        onOfficerShot: (shot) => {
          smoke.glint(shot.from, 3.0)
          deps.getCombat()?.addTracer(shot.from, shot.to, { speed: shot.role === 'patrol' ? 5800 : 7600 })
          const weaponId = shot.role === 'patrol' ? 'sixSeven' : 'ak47'
          const ears = deps.getEars()
          ears?.combat.gunshot(weaponId, { at: shot.from, force: 0.72, crack: true, shell: false })
          if (shot.hitPlayer) {
            if (shot.inVehicle && alive.riding?.alive) {
              const dir = unitV([shot.to[0] - shot.from[0], shot.to[1] - shot.from[1], shot.to[2] - shot.from[2]])
              alive.hit(alive.riding, [shot.to[0], shot.to[1], shot.to[2]], [-dir[0], 0.1, -dir[2]], 22, 950)
              debris.spark(shot.to, 6, { dir: [-dir[0], 0.25, -dir[2]], speed: 55, spread: 0.7, lasts: 0.25, size: 0.12 })
              ears?.combat.bulletImpact('metal', { at: shot.to, dist: 15, caliber: 1 })
            } else {
              ears?.combat.bulletImpact('flesh', { at: shot.to, dist: 5, caliber: 1 })
              ears?.combat.bulletCrack({ at: shot.to, force: 0.75 })
            }
          } else {
            const dir = unitV([shot.to[0] - shot.from[0], shot.to[1] - shot.from[1], shot.to[2] - shot.from[2]])
            debris.spark(shot.to, 5, { dir: [-dir[0], 0.4, -dir[2]], speed: 45, spread: 0.65, lasts: 0.24, size: 0.1 })
            ears?.combat.bulletCrack({ at: shot.to, force: 0.55 })
          }
        },
        onSiren: (info) => {
          deps.getEars()?.policeSiren(info, 'police')
        },
        isOfficerIncapacitated: (seed) => {
          if (limp.has(seed)) return true
          const fp = folkSeen.get(seed)
          return Boolean(fp?.ragdollPose || fp?.gettingUp || (fp?.down ?? 0) > 0.1)
        },
        onRelease: deps.onPoliceRelease,
        routeTo: (xM, zM, name) => deps.ensureMap().then((ok) => !!ok && !!deps.getMapSys()?.setDestination(xM, zM, name)),
        onRubbleRoadblock: (at, radiusCells) => {
          deps.cuts?.push({ at: [at[0], at[1], at[2]], radius: radiusCells })
        },
        notice: (text, ms) => over.notice(text, ms),
      })
      policeFeat = p
      phoneOs.registerApp(p.phoneApp())
      resetting.add(() => p.reset())
      if (!stageWorkbench && query.get('people') !== '0') folk.from.push(observeNpcFolk(() => p.folk(), true))
    }
    if (savedSeat?.at) features.registerAndStart(savedSeat.feature, { at: savedSeat.at, me, busy: () => Boolean(alive.riding || me.carEntryPose || phoneOs?.open || inIntro()), holster: () => deps.getPlayedHud()?.holster() })
    if (jetpackFind?.place) {
      const working = () => deliveryCtrl.shift.active || !!deliveryCtrl.activeOrders.length || !!deliveryCtrl.northBeach?.active || !!policeFeat?.stars || !!heistFeat?.on || (deps.getRacing()?.state ?? 'idle') !== 'idle'
      features.registerAndStart(jetpackFind.feature, {
        place: jetpackFind.place, me, wear: () => jetpackFeature.wear(), hud: over, input: controls, smoke,
        busy: () => Boolean(alive.riding || me.carEntryPose || phoneOs?.open || inIntro() || deps.getResetInProgress()), working,
        click: () => { deps.getEars()?.carEvent('trunk', 0.6); setTimeout(() => deps.getEars()?.carEvent('seatbelt', 0.9), 380) },
        write: (text, open) => phoneOs?.notify({ appId: 'messages', title: 'Mack', body: text, accent: '#e0b040', sound: 'chat', durationMs: 11_000, onClick: open }),
        route: (to) => void deps.ensureMap().then((ok) => { if (ok && !deps.getMapSys()?.destination) deps.getMapSys()?.setDestination(to.x, to.z, to.name, { manualArrival: true }) }),
        told: (what, minutes) => deps.getTelemetry()?.event('jetpack', { what, minutes }),
      })
      jetpackFeature.beside = () => jetpackFind.feature.mounts()
    }
    if (pursuitBreakersMod && !far && BAY_ON && lively && !stageWorkbench && deps.registerRegion && deps.registerBreakaway) {
      const registerRegion = deps.registerRegion
      const registerBreakaway = deps.registerBreakaway
      const pb = features.registerAndStart(pursuitBreakersMod.sfPursuitBreakersFeature, {
        ready: startGround.ready,
        roadYAt: (x, z) => core.feet_at(x, z),
        lay: layCells,
        retained: laidStill,
        registerRegion,
        registerBreakaway,
        playerPosM: () => {
          const r = alive.riding
          if (r && r.alive) {
            const w = alive.where(r)
            if (w) return [w.at[0] / M, w.at[2] / M] as const
          }
          const f = me.feet
          if (f) return [f.at[0] / M, f.at[2] / M] as const
          return [pose.x, pose.z] as const
        },
        suspended: () => {
          const racing = deps.getRacing()
          return Boolean(
            far ||
            deps.getPodiumActive() ||
            deps.getResetInProgress() ||
            (first && !first.engaged) ||
            (racing && racing.state !== 'idle') ||
            inIntro(),
          )
        },
        street: () => deps.getStreetLife(),
        onPoliceImpact: (carId, at, kind) => {
          policeFeat?.onPursuitBreakerImpact(carId, at, kind)
        },
        onRubbleRoadblock: (at, radiusCells, trapId) => {
          if (policeFeat) {
            policeFeat.onRubbleRoadblock(at[0], at[1], at[2], radiusCells, trapId)
          } else {
            deps.cuts?.push({ at: [at[0], at[1], at[2]], radius: radiusCells })
          }
        },
        onRoadblockLifted: (at, radiusCells, trapId) => {
          policeFeat?.liftRoadblock(trapId)
          // The street looks at the road there again, and finds it open.
          deps.cuts?.push({ at: [at[0], at[1], at[2]], radius: radiusCells })
        },
        onTrapTriggered: (placement, at) => {
          debris.burst(at, 22, 36, [0.72, 0.42, 0.16], 1.2, 3.0, 0.45, 'splinter')
          const ride = alive.riding
          if (ride && ride.alive) {
            mover.postMessage({ refill: { id: ride.id, share: 0.3 } } satisfies Ask)
            deps.stunts.smash(placement.title, 350)
          }
          window.dispatchEvent(new CustomEvent('voxelwright:pursuit-breaker-smash', { detail: { id: placement.id, kind: placement.kind, corridor: placement.corridor } }))
        },
      })
      pursuitBreakersFeat = pb
      resetting.add(() => pb.reset())
    }
    if (adBoardsMod && deps.signs) {
      const ab = features.registerAndStart(adBoardsMod.adBoardsFeature, {
        ...deps.signs, device, format: sceneFormat,
        lay: layCells,
        retained: laidStill,
        kind: (x, y, z) => core.world_kind(x, y, z),
        done: () => activeWorld().editCount,
        editsSince: (from) => activeWorld().editsSince(from),
        media: document.body.hasAttribute('data-egg-media') ? new URL('eggs/', document.baseURI).href : null,
        suspended: () => deps.getPodiumActive() || deps.getResetInProgress(),
        notice: (text, ms) => over.notice(text, ms),
        told: (what, id) => deps.getTelemetry()?.event('ad-board', { what, id }),
      })
      adBoardsFeat = ab
      resetting.add(() => ab.reset())
    }
    if (heistMods && garagesFeat && policeFeat && phoneOs) {
      const [{ heistFeature }, { wallet }] = heistMods
      const g = garagesFeat, police = policeFeat
      const delivering = () => deliveryCtrl.shift.active || !!deliveryCtrl.activeOrders.length || !!deliveryCtrl.northBeach?.active
      let routed: { x: number; z: number; name: string } | null = null
      const h = features.registerAndStart(heistFeature, {
        land: walkInLand(core, BAY_ON),
        places: ensurePlacesPayload,
        ready: startGround.ready,
        reach,
        lay: layCells,
        retained: laidStill,
        cars: carSummon,
        alive,
        kind: (car, kind) => { carKinds.set(car, kind) },
        loan: (car) => { deps.onLoan.add(car) },
        phone: phoneOs,
        // (Flying, the player has no feet: they are where the eye is.)
        player: () => (first && !first.engaged) || inIntro() || deps.getResetInProgress() ? null : (alive.riding ? alive.rider?.at : me.feet?.at) ?? [pose.x * M, pose.y * M, pose.z * M],
        busy: () => {
          const why = streetWorld.busy()
          return why || (delivering() ? 'Finish your delivery first.' : storesFeat?.open ? 'Leave the store first.' : '')
        },
        shift: delivering,
        open: () => !inIntro() && !deps.getResetInProgress(),
        police: () => ({ stars: police.stars, busted: police.phase === 'busted', report: (at) => { police.reportCrime('carjack', at) } }),
        dead: () => deps.playerHealth.health <= 0,
        raced: () => { const racing = deps.getRacing(); return !!racing && racing.state !== 'idle' },
        inWork: () => g.phase !== 'idle' && g.phase !== 'leaving',
        bay: (id) => g.bays.find((b) => b.site.id === id) ?? null,
        goal: (to) => g.goal(to),
        hold: (on) => { alive.race.hold = on; if (on && alive.riding) carWheels.cool(alive.riding.id) },
        route: (to) => {
          // A route the player has set since is theirs: only the job's own is taken off the map.
          const was = routed
          routed = to
          if (!to) {
            const map = deps.getMapSys(), now = map?.destination
            if (was && now && now.x === was.x && now.z === was.z) map!.clearDestination()
          } else void deps.ensureMap().then((ok) => {
            if (ok && routed === to) deps.getMapSys()?.setDestination(to.x, to.z, to.name, { isGarage: to.garage, manualArrival: true })
          })
        },
        credit: (dollars) => { wallet.credit(dollars) },
        notice: (text, ms) => over.notice(text, ms),
        smash: (from, toward) => {
          for (const at of from) debris.burst([at[0] + toward[0] * 2, at[1], at[2] + toward[1] * 2], 5, 9, [0.72, 0.84, 0.86], 0.5, 2.4, 0.9, true)
          const mid = from[from.length >> 1]
          if (mid) deps.getEars()?.crackle(mid, 1.6, 'glass')
        },
        ring: () => deps.getEars()?.environment.ring() ?? false,
        alarm: (at) => deps.getEars()?.environment.alarm(at),
        told: (what) => deps.getTelemetry()?.event('heist', { what }),
      })
      heistFeat = h
      resetting.add(() => h.reset())
    }
  }).catch((e: unknown) => { playFeaturesPromise = null; console.warn('play features init failed:', e) }))

  deps.compat?.define({
    get phone() { return phoneOs },
    ensurePlayFeatures,
    get delivery() { return delivery?.ctrl ?? null },
    get walkIn() { return walkInSys },
    get garages() { return garagesFeat },
    get autoStores() { return storesFeat },
    get police() { return policeFeat },
    get pursuitBreakers() { return pursuitBreakersFeat },
    get adBoards() { return adBoardsFeat },
    get heist() { return heistFeat },
    carSummon,
  })

  let ready: Promise<void>
  if (!LOCAL || deliveryAsked || introAsked) {
    ready = ensurePlayFeatures()
  } else {
    void behind('play features', afterDissolve.then(() => ensurePlayFeatures()))
    ready = Promise.resolve()
  }

  /**
   * `?delivery=1` (#711): the K3 on South Van Ness, dented from the chase, the player at the wheel and the goal set,
   * which is what the intro (#712) hands over as the chase is escaped (it calls `garages.deliver()`).
   */
  const startDelivery = async () => {
    await ensurePlayFeatures()
    if (!garagesFeat) return
    const { DELIVERY_START } = await import('../garages.ts')
    const gx = Math.round(DELIVERY_START.x * M), gz = Math.round(DELIVERY_START.z * M)
    me.walk(false)
    await reach(gx, gz)
    deps.getStreetLife()?.warmAt(gx, gz)
    const thing = await carSummon.remake({ model: 'suv' }, { x: gx, y: core.ground_at(gx, gz), z: gz, yaw: DELIVERY_START.yaw })
    if (!thing) { over.notice('The K3 could not be brought out. Reload to try again.', 6000); return }
    carKinds.set(thing, { from: 'street', model: 'suv', paint: -1, name: fleetModels.suv })
    alive.mount(thing)
    // The chase left its mark: the tail rammed, the nose and a flank pushed in, hard enough to see from behind the
    // wheel and in the bay (a hit from 120 cells a second is a crash's full strength, living.ts `hit`).
    const w = alive.where(thing)
    if (w) {
      const [fx, , fz] = w.front, rx = -fz, rz = fx
      alive.hit(thing, [w.at[0] - fx * 22 + rx * 6, w.at[1] + 1, w.at[2] - fz * 22 + rz * 6], [-fx, 0.1, -fz], 130, 16000)
      alive.hit(thing, [w.at[0] + fx * 21 - rx * 6, w.at[1] + 2, w.at[2] + fz * 21 - rz * 6], [fx, 0.1, fz], 120, 15000)
      alive.hit(thing, [w.at[0] + rx * 9 - fx * 6, w.at[1] + 2, w.at[2] + rz * 9 - fz * 6], [rx, 0.05, rz], 110, 14000)
    }
    garagesFeat.deliver()
  }
  if (garagesWanted && !far && deliveryAsked) void firstPicture.then(startDelivery)

  // Act 0 starts the player in the Toro. Only the long highway check uses the pilot.
  const startIntro = async () => {
    await ensurePlayFeatures()
    if (!garagesFeat || !phoneOs) return
    const [{ introFeature }, { HANDOVER_M, START_M }, { OPENING_M, TORO }, { openingHud }, { mackStory }, { pageDirector }, { introCover }] = await Promise.all([
      import('../features/intro.ts'), import('../intro/chase.ts'), import('../intro/act-zero.ts'), import('../intro/run-ui.ts'), import('../intro/mack.ts'), import('../intro/director-page.ts'), import('../intro/cut.ts'),
    ])
    const act = !highwayTest(query)
    if (act) {
      // Resumes can reach the picker before shader warmup. Dismissing the loader then
      // would cancel the remaining pipelines and advance dialogue behind the cover.
      if (checkpoint(save)) await deps.awaitBootGate?.()
      if (!deps.opening.current()) return
      void deps.ensureMap()
    }
    me.walk(false)
    const solid = (x: number, y: number, z: number) => { const k = core.world_kind(x, y, z) & 15; return k !== 0 && k !== 5 }
    const losCore = core as typeof core & { world_los?: (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => number }
    const los = losCore.world_los
      ? (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => losCore.world_los!(ax, ay, az, bx, by, bz) !== 0
      : undefined
    // (The drive check's plant of the old phone layout: the minimap at its desk size over the speed.)
    if (introPlant('hud')) document.documentElement.style.setProperty('--mm-w', '244px')
    // The cold open's camera and the slow motion at the big moments (intro/director.ts).
    const director = act ? pageDirector({
      pose, car: () => (alive.riding?.alive ? alive.where(alive.riding) : null),
      fov: () => deps.getFov(), setFov: (v) => { deps.setFov(v) }, shot: () => deps.getShot(), setShot: (by) => { deps.setShot(by) },
    }, query) : null
    const finish = (scene: string) => {
      director?.destroy()
      const point = checkpoint(save)
      const releaseDriver = () => {
        deps.remembering.hold('intro', false)
        deps.remembering.tick()
      }
      const result = deps.opening.finish(scene, () => {
        delivery?.ctrl?.northBeach?.welcome()
        releaseDriver()
      })
      if (!result) return
      delete document.documentElement.dataset.bayRun
      const href = afterOpening(location.href)
      if (scene !== 'done') {
        const issued = save.get('driver')
        if (result === 'kept' || !issued || !point || !('driver' in point)) {
          const next = new URL(href)
          if (result !== 'kept') next.searchParams.set('intro', '0')
          location.replace(next.href)
          return
        }
        // Replacing this document would discard the only copy of the ID and keys.
        // Mack has already released the camera, controls and bay. Keep the live ride.
        Object.assign(garageChoice, starterCar(issued.starter, issued.starter === point.driver.starter ? point.respray : undefined))
        phoneOs?.unregisterApp('messages')
        installValet()
        intro?.destroy?.()
        intro = null
        deps.onIntroReady?.(null)
        deps.compat?.attach({ intro })
        releaseDriver()
        over.notice('Valet ready for this visit. Progress couldn’t be saved.', 4500)
      }
      history.replaceState(history.state, '', href)
    }
    if (act) {
      // The pieces downtown the player can use, and the one on trial (#1972). Here, and not in the chase: the load needs the solver.
      const [{ introStage }, { setPieces }, { coreTrial }] = await Promise.all([import('../intro/stage.ts'), import('../intro/set-pieces.ts'), import('../intro/trial.ts')])
      const { registerRegion, registerBreakaway } = deps
      introStage.add(setPieces(registerRegion && registerBreakaway ? { registerRegion, registerBreakaway } : null))
      if (coreTrial()) introStage.add((await import('../intro/core-print.ts')).corePrint())
    }
    intro = features.registerAndStart(introFeature, {
      opening: act ? {
        finish,
        mack: mackStory(deps, garagesFeat, phoneOs, reach, installValet, finish),
        hud: openingHud(over, () => controls.device === 'pad' || controls.device === 'touch' ? controls.device : 'keyboard', () => deps.getEars()?.voice ?? null, () => intro?.skip()),
        reveal: () => {
          const lift = () => { deps.finishLoading(); director?.reveal() }
          if (deps.awaitBootGate) void deps.awaitBootGate().then(lift)
          else lift()
        },
        // While the open runs, the chase's pilot drives; the car is put back as the cover lifts.
        ...{ holding: () => director?.holding() ?? false, covered: () => director?.covered() ?? false },
        boosted: () => !!alive.telemetry?.boosting,
        inCar: (car) => alive.riding === car,
        delivered: () => garagesFeat?.delivery === 'done',
        cancelDelivery: () => garagesFeat?.cancelDelivery(),
        cover: introCover(() => controls.push({ name: 'intro-cut', solid: true, still: true, neutralMovement: true })),
      } : undefined,
      road: nameRoad,
      ...(query.get('police') ? { police: query.get('police')! } : {}),
      from: act ? OPENING_M : Number(query.get('from') ?? START_M),
      handover: act ? OPENING_M : Number(query.get('handover') ?? HANDOVER_M),
      street: () => deps.getStreetLife(),
      ready: (x, z) => holds(deps.getInner(), Math.floor(x) - 260, Math.floor(z) - 260, Math.ceil(x) + 260, Math.ceil(z) + 260, 1),
      roadTop: (x, z, layer) => {
        const deck = layer >= 1 ? core.bay_bridge_y?.(x, z, layer) ?? -1e9 : -1e9
        const guess = deck > -1e8 ? deck : core.ground_at(x, z)
        for (let y = guess + 25; y >= guess - 40; y--) if (solid(x, y, z)) return y + 1
        return guess
      },
      solid,
      ...(los ? { los } : {}),
      reach,
      makeK3: async (at) => {
        const gx = Math.round(at.x), gz = Math.round(at.z)
        await reach(gx, gz)
        if (act) {
          const { model, respray } = TORO
          const thing = await carSummon.remake({ model, respray: coatOf(respray), bareMounts: true }, { x: gx, y: at.y, z: gz, yaw: at.yaw })
          if (!thing) return null
          // Show the finished car in the very first moving frame (both HMS1 hero and HSK1 Factory packs, #1645).
          if (thing.hero || thing.husk) await waitForOpeningCar(alive, thing)
          if (!thing.alive) return null
          carKinds.set(thing, { from: 'street', model, paint: -1, name: fleetModels[model], respray })
          alive.mount(thing)
          // Nobody has walked yet, so nobody would be there to get out: F left the view hanging over the road.
          deps.exitOnFoot()
          return thing
        }
        // Black: the darkest grey on its paint (decodeKept takes the colour from the coat's high byte).
        const coat = 15 << 8
        const thing = await carSummon.remake({ model: 'suv', coat }, { x: gx, y: at.y, z: gz, yaw: at.yaw })
        if (!thing) return null
        if (thing.hero || thing.husk) await waitForOpeningCar(alive, thing)
        if (!thing.alive) return null
        carKinds.set(thing, { from: 'street', model: 'suv', paint: -1, name: fleetModels.suv, coat })
        alive.mount(thing)
        deps.exitOnFoot()
        return thing
      },
      alive: {
        pilot: (t, line, offset, speed, follow) => alive.pilot(t, line, offset, speed, follow),
        unpilot: (t) => alive.unpilot(t),
        where: (t) => (t.alive ? alive.where(t) : null),
        place: (t, at, heading) => alive.place(t, at, headingQuat(t.motor.front, heading)),
        kick: (t, speed) => alive.kick(t, speed),
        refit: (t, wear) => alive.refit(t, wear),
        race: alive.race,
      },
      lay: layCells,
      deliver: car => garagesFeat?.deliver(car),
      notice: (text, ms) => over.notice(text, ms),
    })
    deps.onIntroReady?.(intro)
    deps.compat?.attach({ intro })
  }
  // Start the intro sequence right away behind the held loader (its `opening.reveal` awaits `BootGate` before dismissing).
  if (canStartIntro) {
    if (deps.awaitBootGate) void startIntro()
    else void nearPicture.then(() => { void startIntro() })
  }
  if (!far) {
    const onSoloPhoneKey = (e: KeyboardEvent) => {
      if (deps.getResetInProgress()) return true
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return false
      if (first && !first.engaged) return false
      if (phoneOs) phoneOs.toggle()
      else void ensurePlayFeatures().then(() => phoneOs?.toggle())
      return true
    }
    let unbindSoloPhone: (() => void) | null = null
    const syncSoloPhoneKey = () => {
      const want = actions.codeOf('portal') === 'KeyP' && actions.codeOf('phone') !== 'KeyP'
      if (want && !unbindSoloPhone) {
        unbindSoloPhone = controls.always('KeyP', onSoloPhoneKey) ?? null
      } else if (!want && unbindSoloPhone) {
        unbindSoloPhone()
        unbindSoloPhone = null
      }
    }
    syncSoloPhoneKey()
    actions.onChange(syncSoloPhoneKey)
  }
  resetting.add(() => {
    roam?.reset()
    delivery?.ctrl?.northBeach?.reset()
    walkInSys?.reset()
  })

  return {
    get social() { return social },
    get phone() { return phoneOs },
    get walkIn() { return walkInSys },
    get delivery() { return delivery },
    get roam() { return roam },
    get garages() { return garagesFeat },
    get autoStores() { return storesFeat },
    get police() { return policeFeat },
    get pursuitBreakers() { return pursuitBreakersFeat },
    get adBoards() { return adBoardsFeat },
    get heist() { return heistFeat },
    ready,
    ensurePlayFeatures,
    startDelivery,
    startIntro,
    mapLayer(ctx, map) { intro?.mapLayer(ctx, map); delivery?.ctrl?.northBeach?.mapLayer(ctx, map); roam?.mapLayer(ctx, map) },
    layCells,
    laidStill,
    inRoom: (cx, cz) => !!walkInSys?.containsCellXZ(cx, cz) || !!garagesFeat?.inRoom(cx, cz) || !!heistFeat?.inRoom(cx, cz),
    isBeforeGarageDoor,
  }
}
