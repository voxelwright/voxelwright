// Living vehicles runtime controller: physics bridge, mesh car bridge, mount/dismount, damage/repair, touch UI (#1500).
import { actions, type ActionId } from "../../../engine/page/actions.ts"
import { getActiveSimClock } from "../../../engine/runtime/sim-clock.ts"
import { enteredVehicle, entersBy, offerEnter, type EnterStand, type Footprint } from "../../../engine/page/hud-enter.ts"
import { brandForVehicle } from "../../../engine/page/brands.ts"
import { heroControlsOf, huskControlsOf, resolveHeroControls } from "../../../engine/page/vehicle-damage.ts"
import { HERO_ALL_PARTS } from "../../../engine/page/hero-limits.ts"
import { computeSculptedHiddenMask } from "../../../engine/page/vehicle-damage-map.ts"
import { syncCockpitWindshieldDamage } from "../../../engine/page/vehicle-damage-glass.ts"
import { getSculptedCarManifest } from "../../../engine/page/sculpted-car-manifest.ts"
import { createRadioWaveMarkup } from "../../../engine/page/radio-tuner.ts"
import { huskStreet } from "../../../engine/page/husk-car.ts"
import { standsBy } from "../../../engine/page/eye.ts"
import { DEVICE } from "../../../engine/page/bay.ts"
import { cockpit } from "../../../engine/page/cockpit.ts"
import { VehicleDeformation } from "../../../engine/page/crash-field.ts"
import { newDynamicOccluder } from "../../../engine/page/camera-occluders.ts"
import { createDriveCam, DRIVE_CAM_LABELS, glidesFrom, nextDriveCam, type DriveCamMode } from "../drive-cam.ts"
import { driveTouch } from "../../../engine/page/drive-touch.ts"
import type { Born, Placed, SkinClip, Struck } from "../../../engine/page/told.ts"
import type { GlassPanes } from "../../../engine/page/skin-clip.ts"
import { POLISHED } from "../../../engine/page/spells.ts"
import { kitStats } from "../../../engine/page/look-kit.ts"
import {
  DEFAULT_DRIVE_TUNE, EYE_OUT, FINE_PARTS, FINE_PART_CELLS, FRONTS, SCHEMES, SITTING_EYE,
  controlsOf, createPoliceHornSirenState, factsLine, kindsOf, lookOver, numbers, powertrainOf, schemeCodeOf, schemeShown, turned,
  type Binding, type Controls, type DriveTune, type Fine, type FineKept, type Living, type Making,
  type Scheme, type Thing,
} from "../../../engine/page/living/types.ts"
import { cabinOf } from "../../../engine/page/car-doors.ts"
import { type Air } from "../../../engine/page/living/cabin.ts"
import type { Seat } from "../../../engine/page/link.ts"
import { recordSeats } from "../../../engine/rules/car-seats.ts"
import { createTyres, resetTyres } from "../../../engine/page/living/tyres.ts"
import { createScrape, resetScrape } from "../../../engine/page/living/scrape.ts"
import { ONE_BLOW } from "../../../engine/page/living/blows.ts"
import { withCurb } from "../../../engine/page/living/motor.ts"
import { BRONZE_WHEELS } from "../../../engine/page/living/rims.ts"
import { driveReadout } from "../../../engine/page/living/readout.ts"
import { isSculptedThing, sculptedPoseDamageFields, sculptedPoseMasks, type Broke, type ChunkSkin, type LivingOptions, type LivingShared, type OrigSkin, type Worn } from "./state.ts"
import { createLivingSkin } from "./skin.ts"
import { createLivingDamage } from "./damage.ts"
import { createLivingHeard } from "./heard.ts"
import { createSculptedWrecks } from "./sculpted-wreck.ts"
import { createLivingFrame } from "./frame.ts"
import { createDrivePace } from "./drive-pace.ts"
import { createLivingFlip } from "./flip.ts"
import { createLivingSeats, LAGS } from "./seats.ts"

/** A place can opt one local flyer preset into four-axis flight. */
interface Rotorcraft {
  modelId: string
  exit(thing: Thing, place: NonNullable<Living['placeLocal']>): [number, number, number] | null
  frame(dt: number): void
  forget(): void
}

export function living(o: LivingOptions & { rotorcraft?: Rotorcraft }): Living {
  const rotor = o.world ? undefined : o.rotorcraft
  const aircraft = (thing: Making | null) => !!rotor && thing?.controls === 'fly' && thing.modelId === rotor.modelId
  const M = 10
  /** An eye this near a car (metres) when its driver gets in was already looking at it, and hands over to the drive camera. */
  const EYE_AT_CAR = 12
  /** Cells a car is put down from where it was beyond which nobody sees it go: 10 m. (The flip and a nudge out of a wall are nearer.) */
  const PUT_FAR = 100
  const things: Thing[] = [], waiting: { making: Making; done: (thing: Thing) => void }[] = [], struck: Struck[] = []
  // The eye that rides: how much of the way back it is (0 to 1), and what it is kept out of.
  const stands = standsBy(o.kind, o.clearWay)
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  // Cinematic driving camera suite (drive-cam.ts), 6-speed gearbox, drift & audio/FX telemetry state.
  const tune: DriveTune = { ...DEFAULT_DRIVE_TUNE }
  const race: { hold: boolean; boost: boolean | null; keep: boolean } = { hold: false, boost: null, keep: false }
  /** The car the core was last told to keep (`race.keep`), 0 for none. */
  const EMPTY_GLASS = new Int16Array(0)
  const EMPTY_FINE_CELLS = new Uint16Array(0)
  const glassCache = new WeakMap<Uint16Array, Int16Array>()
  const filledCache = new WeakMap<Uint16Array, number>()
  const facesCache = new WeakMap<Uint16Array, number>()
  const stripped = new WeakMap<Uint16Array, Uint16Array>()
  const carvedSurfaces = new WeakMap<Uint16Array, Map<string | Uint32Array, Uint32Array<ArrayBuffer> | null>>()
  const dents = new VehicleDeformation()
  const looks = new Map<Thing, Worn[]>()
  const origBorns = new Map<number, [number, number, number]>()
  const origSkins = new Map<number, OrigSkin>()
  const heroStatus = new WeakMap<Thing, { status: "loading" | "ready" | "failed"; error?: string }>()
  const chunkSkins = new Map<number, ChunkSkin>()
  const smolderingWrecks = new Map<number, { age: number; maxAge: number; hoodFromCom: [number, number, number] }>()
  const carvedBodies = new Map<number, Born["low"]>()
  const lampsOf = new WeakMap<Thing, [number, number, number, number] | undefined>()
  const pendingSelfClips = new Map<number, SkinClip[]>()
  const PENDING_IMPACTS = 64
  const pendingDents = new Map<Thing, { at: readonly [number, number, number]; normal?: readonly [number, number, number]; speed: number; push: number; pose?: Placed }[]>()
  const arrivalsWorn: LivingShared["arrivalsWorn"] = []
  const panes = new WeakMap<Int16Array, { steps: Generator<void, GlassPanes | null, void> | null; found: GlassPanes | null }>()
  const windowsOwed: (Broke & { thing: Thing })[] = []
  const fetched = new Map<string, Promise<Uint16Array | null>>()
  const upright = matchMedia("(orientation: portrait)")
  const head = [0, 0]
  const hoped = new Map<string, (thing: Thing) => void>()

  let rose = { frame: -99, up: 0 }
  const raised = (up: number): number => {
    const had = ls.frameCount - rose.frame <= ONE_BLOW ? rose : { frame: ls.frameCount, up: 0 }
    rose = { frame: had.frame, up: Math.max(had.up, up) }
    return rose.up - had.up
  }

  const ls: LivingShared = {
    o, M, things, waiting, struck,
    riding: null, seatName: 'driver', schemeNow: null, company: undefined as unknown as LivingShared["company"], moveOver: () => {}, left: null, leftStill: 0, leftBrakeIn: 0, advanced: 0, near: null, room: 1, was: null, stands, reducedMotion,
    roadPulse: 0, seatRoll: 0, boostFovPunch: 0, boostEnergyPunch: 0,
    tune, race, keptId: 0, gripTold: null, gripToldK: 1, slidesOld: null, breaksOld: null, balanceOld: null,
    cam: undefined as unknown as LivingShared["cam"],
    awaitingDrivePose: false, prevAt: null, velSm: [0, 0, 0], prevFwd: 0,
    prevAtScratch: [0, 0, 0], AXES_3: ["go", "turn", "rise"] as const, GEAR_RATIOS: [0, 0.21, 0.36, 0.52, 0.69, 0.85, 1.06] as const,
    brokeSetScratch: new Set<number>(), selfSkinClipsScratch: new Map(), preTickSkinsScratch: new Map(),
    air: { up: false, fall: 0 }, tyres: createTyres(), crashes: [], raised, scrape: createScrape(), unheard: 0,
    gear: 1, rpm: 0.16, shiftCool: 0, shiftCut: 0, loadSmooth: 0.1, popCool: 0, handbrakeCool: 0,
    wasThrottle: 0, wasDrifting: false, wasHandbraking: false, hornOn: false, sirenAudioOn: false,
    smokeAcc: 0, wasBoosting: false, wasLaunching: false,
    policeHornSiren: createPoliceHornSirenState(),
    lightMode: "auto",
    lampState: [0, 0, 0, 0],
    telemetryNow: null, wheelDriveNow: null, drivingVisualsNow: null,
    dvCenter: [0, 0, 0], dvRight: [1, 0, 0], dvUp: [0, 1, 0], dvFwd: [0, 0, -1], dvHalf: [10, 7, 22],
    dvWheels: [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]],
    dvAero: [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]], dvExhaustTips: [], dvExhaustDir: [0, 0, 1],
    dvScratch: undefined as unknown as LivingShared["dvScratch"],
    saidGo: NaN, saidTurn: NaN, saidRise: NaN, saidBoost: -1, since: 0, facing: 0, once: undefined,
    reached: null, leave: null,
    outline: { x: 0, y: 0, z: 0, fx: 1, fz: 0, halfLong: 0, halfWide: 0 },
    coarse: undefined as unknown as MediaQueryList,
    held: { rise: 0, horn: false, flip: false },
    touch: undefined as unknown as LivingShared["touch"],
    buttons: undefined as unknown as HTMLElement,
    cabin: undefined as unknown as LivingShared["cabin"],
    drivePanel: undefined as unknown as HTMLElement,
    dhCam: undefined as unknown as LivingShared["dhCam"],
    dhNote: undefined as unknown as LivingShared["dhNote"],
    updateDriveHud: () => {},
    lastNote: "", camToastTimer: undefined, clearEntryNotice: () => {}, swallowClickUntil: 0,
    seat: null, repairBtn: null, flipBtn: null, disposeRadioBtn: null, beside: null,
    where: () => null,
    EMPTY_GLASS, EMPTY_FINE_CELLS, glassCache, filledCache, facesCache, stripped, carvedSurfaces,
    dents, looks, origBorns, origSkins, heroGeneration: 0,
    heroStatus, chunkSkins, smolderingWrecks, wrecks: undefined as unknown as LivingShared["wrecks"], lampClock: 0, rimSparkAcc: 0,
    carvedBodies, lampsOf, pendingSelfClips, PENDING_IMPACTS, pendingDents, arrivalsWorn,
    panes, windowsOwed, frameCount: 0, windowBrokeAt: -1, fetched,
    seatEnabled: Boolean(o.seat), inside: false, upright, head, outside: "close",
    refreshCard: null, lastWindowAt: 0, hoped, dismountSuppressed: false, fovLeft: 0, leaving: null, leavingAir: 0, keepHeld: false,
    syncKeep: () => {}, tellGrip: () => {}, syncGrip: () => {}, confirmEntry: () => {},
    showCamToast: () => {}, resetDriveState: () => {}, isDamaged: () => false,
    syncRepairBtn: () => {}, showButtons: () => {}, enterThing: () => {}, reach: () => {},
    rotVecQuat: () => {}, placeOfInto: () => false, placeOf: () => null,
    strippedTyres: () => EMPTY_FINE_CELLS, filledOf: () => 0, facesOf: () => 0, glassOf: () => EMPTY_GLASS,
    dentId: () => 0, rootId: () => "", subRootId: () => "", subPieceId: () => "",
    lod1RootId: () => "", lod1PieceId: () => "", isCarved: () => false,
    fineShiftOf: () => [0, 0, 0], pruneEmptySurfaceCorners: (s) => s,
    decodeOrigSurface: () => undefined, ensureWornSurface: () => undefined,
    releaseHero: () => {}, attachHero: () => {}, loadHero: () => {}, maybePruneOrigSkin: () => {},
    remeshPiece: () => {}, remeshWorn: () => {}, computeLampMask: () => [1, 1, 1, 1],
    shiftCutParams: (_k, p) => [...p], cloneDeform: () => undefined,
    makeHulkDeform: () => { throw new Error("uninitialized") },
    repairLook: () => false, repairByHand: () => {}, chassisOf: () => undefined,
    repairCar: () => false, wearHero: () => {}, cutSignature: () => "",
    applySelfSkinClip: () => false, applyLocalImpact: () => {}, reconcileDamage: () => {},
    popcount8: () => 0, canClipCarved: () => false, wear: () => {}, unwear: () => {},
    cut: () => {}, partAt: () => [0, 0, 0], crashWheels: () => [],
    paneJob: () => ({ steps: null, found: null }), panesNow: () => null, tendPanes: () => {},
    replayDents: () => 0, breakWindow: () => {}, breakOwedWindow: () => {},
    applyDent: () => {}, sendBulletGlass: () => {}, applyBulletGlass: () => null, dent: () => {}, panelHeatAt: () => undefined,
    setLamps: () => {}, headlightLevel: () => 1, cycleLights: () => {},
    follow: () => {}, fetchKinds: async () => null, keep: async () => null,
    offered: () => false, eyeOf: () => [0, 0, 0], view: () => {}, nextView: () => {},
    tell: () => {}, tellPaced: () => {}, tellWrecked: () => {}, rows: () => [], offAt: () => [0, 0, 0],
    mount: () => {}, setSeat: () => {},
    huskCars: (_id, out) => out, huskNeeds: () => {}, forget: () => {}, heard: () => {}, hit: () => {},
    lights: () => {}, frame: () => false,
  }

  const syncKeep = () => {
    const id = race.keep && !o.world && ls.riding?.alive && (ls.riding.controls ?? 'drive') === 'drive' ? ls.riding.id : 0
    if (id === ls.keptId) return
    if (ls.keptId) o.send({ keep: { id: ls.keptId, on: false } })
    if (id) o.send({ keep: { id, on: true } })
    ls.keptId = id
    syncRepairBtn()
  }
  /** The car whose motor was last told a tuned grip, and by how much (1: as built). */
  const tellGrip = (thing: Thing, k: number) => { if (!o.world && thing.alive) o.send({ motor: { id: thing.id, numbers: numbers({ ...thing.motor, grip: thing.motor.grip * k }) } }) }
  /** Keeps the tuned grip, way of sliding, way with fences and balance on the car being driven, and gives a car that is left its own back. */
  const syncGrip = () => {
    const car = ls.riding && (ls.riding.controls ?? 'drive') === 'drive' ? ls.riding : null
    const old = car && tune.slideHold < 0.5 ? car : null
    if (old !== ls.slidesOld && !o.world) {
      if (ls.slidesOld?.alive) o.send({ slides: { id: ls.slidesOld.id, on: true } })
      if (old) o.send({ slides: { id: old.id, on: false } })
      ls.slidesOld = old
    }
    const stopped = car && tune.breakThrough < 0.5 ? car : null
    if (stopped !== ls.breaksOld && !o.world) {
      if (ls.breaksOld?.alive) o.send({ breaks: { id: ls.breaksOld.id, on: true } })
      if (stopped) o.send({ breaks: { id: stopped.id, on: false } })
      ls.breaksOld = stopped
    }
    const even = car && tune.weightBalance < 0.5 && car.motor.mass?.front !== undefined ? car : null
    if (even !== ls.balanceOld && !o.world) {
      if (ls.balanceOld?.alive) o.send({ weigh: { id: ls.balanceOld.id, mass: ls.balanceOld.motor.mass! } })
      if (even) { const { front: _, ...mass } = even.motor.mass!; o.send({ weigh: { id: even.id, mass } }) }
      ls.balanceOld = even
    }
    const k = car ? tune.tireGrip : 1
    if (car === ls.gripTold && k === ls.gripToldK) return
    if (ls.gripTold && ls.gripTold !== car && ls.gripToldK !== 1) tellGrip(ls.gripTold, 1)
    if (car && (k !== 1 || (ls.gripTold === car && ls.gripToldK !== 1))) tellGrip(car, k)
    ls.gripTold = car; ls.gripToldK = k
  }
  const cam = createDriveCam({
    tune,
    pose: o.pose, ground: o.ground, stands,
    occluders(x, y, z, reach, out) {
      let n = 0
      const ride = ls.riding
      for (let i = 0; i < things.length; i++) {
        const t = things[i]
        if (!t.alive || t === ride) continue
        const [sx, sy, sz] = t.size
        if (sx * sz < 60 || sy < 4) continue
        const body = o.piece(t.id)
        if (!body) continue
        const dx = body.pos[0] - x, dy = body.pos[1] - y, dz = body.pos[2] - z
        const bound = reach + Math.hypot(sx, sy, sz) * 0.5
        if (dx * dx + dy * dy + dz * dz > bound * bound) continue
        const dst = out[n] ?? (out[n] = newDynamicOccluder())
        if (!ls.placeOfInto(t, sx * 0.5, sy * 0.5, sz * 0.5, dst.at)) continue
        dst.rot[0] = body.rot[0]; dst.rot[1] = body.rot[1]; dst.rot[2] = body.rot[2]; dst.rot[3] = body.rot[3]
        dst.half[0] = sx * 0.5; dst.half[1] = sy * 0.5; dst.half[2] = sz * 0.5
        n++
      }
      return o.cameraOccluders ? o.cameraOccluders(x, y, z, reach, out, n, ride?.id ?? 0) : n
    },
    lens: o.lens ? (fovAdd, rollAdd, energy, driftBlur = 0) => o.lens!(fovAdd + ls.boostFovPunch, ls.inside ? ls.seatRoll : rollAdd, Math.min(1, energy + ls.boostEnergyPunch), driftBlur) : undefined,
  })
  const prevAtScratch: [number, number, number] = [0, 0, 0]
  const AXES_3 = ['go', 'turn', 'rise'] as const
  const GEAR_RATIOS = [0, 0.21, 0.36, 0.52, 0.69, 0.85, 1.06] as const
  const brokeSetScratch = new Set<number>()
  const selfSkinClipsScratch = new Map<number, SkinClip>()
  const preTickSkinsScratch = new Map<number, { kinds: Uint16Array; surface?: Uint32Array }>()
  const air: Air = { up: false, fall: 0 }
  const policeHornSiren = createPoliceHornSirenState()
  const lampState: [number, number, number, number] = [0, 0, 0, 0]
  const dvCenter: [number, number, number] = [0, 0, 0]
  const dvRight: [number, number, number] = [1, 0, 0]
  const dvUp: [number, number, number] = [0, 1, 0]
  const dvFwd: [number, number, number] = [0, 0, -1]
  const dvHalf: [number, number, number] = [10, 7, 22]
  const dvWheels: [number, number, number, number][] = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]
  const dvAero: [number, number, number][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]]
  const dvExhaustTips: [number, number, number][] = []
  const dvExhaustDir: [number, number, number] = [0, 0, 1]
  const dvScratch = {
    center: dvCenter, right: dvRight, up: dvUp, forward: dvFwd, halfExtents: dvHalf,
    wheels: dvWheels, aeroAnchors: dvAero, exhaustTips: dvExhaustTips, exhaustDir: dvExhaustDir,
    kmh: 0, slip: 0, drifting: false, boosting: false, boostEnergy: 0, rainWet: 0,
  }
  // What was last said to the thing ridden and when, where the thing faced, and what is asked once (a roll, a jump, getting off).
  /** A thing's outline from above, written over for each thing looked at in a frame. */
  const outline: Footprint = { x: 0, y: 0, z: 0, fx: 1, fz: 0, halfLong: 0, halfWide: 0 }
  // A phone has no keys: the steering-wheel key gets on (hud-enter.ts), the left thumb's stick drives, and what a scheme's other
  // keys do is a column of keys while riding (held ones for up and down, touched ones for what is done once). They
  // are the kit's keys where the kit is (play-hud.ts) and are shown only by touch (index.html). While anyone rides
  // the page says so (`html.riding`): the keys of one on foot step aside meanwhile (realm-ui.ts).
  const coarse = matchMedia('(pointer: coarse)')
  // (A car's own keys, its steering, pedals, drift and boost, are drive-touch.ts's; these are a hovering thing's and the horn.)
  const held = { rise: 0, horn: false, flip: false }
  let yawLeft = false, yawRight = false, yaw = 0, suspended = false, blurred = false
  /** Sets a thing still at a place, turned so (`Living.place`); the flip-back roll (flip.ts) calls it each frame. */
  const placeThing: Living['place'] = (thing, at, rot) => {
    if (o.world) return
    if (thing === ls.riding) resetDriveMotion(true)
    if (thing === ls.left) ls.left = null
    const piece = o.piece(thing.id), far = !!piece && Math.hypot(piece.pos[0] - at[0], piece.pos[2] - at[2]) > PUT_FAR
    if (piece) {
      piece.pos = [at[0], at[1], at[2]]
      piece.rot = [rot[0], rot[1], rot[2], rot[3]]
    }
    // Put down far off, the car is cut to, and so is the view behind it. Left to swing round from the way it looked before,
    // the eye showed the side of the car for most of a second, at speed, after a retry that faced another way (#1972).
    if (far && thing === ls.riding && (thing.controls ?? 'drive') === 'drive') {
      const front = where(thing)!.front
      ls.facing = Math.atan2(front[0], -front[2])
      cam.sync(ls.facing, 0, true)
    }
    thing.toldAt = undefined // It is awake from here on: what was last told is of the old place.
    o.send({ place: { id: thing.id, at: [at[0], at[1], at[2]], rot: [rot[0], rot[1], rot[2], rot[3]] } })
    o.wake()
  }
  const flip = createLivingFlip(ls, placeThing)
  const touch = driveTouch({ input: o.input })
  const buttons = o.hud.panel('living')
  const cabin = cockpit(o.hud)
  // The tachometer (by touch the compact speed read-out), camera-mode toast and DRIFT indicator shown while driving a car.
  const drivePanel = o.hud.panel('drive-hud')
  const { cam: dhCam, note: dhNote, update: updateDriveHud } = driveReadout(drivePanel)
  const confirmEntry = (thing: Thing, changed: boolean) => {
    enteredVehicle()
    if (changed && (thing.controls ?? 'drive') === 'drive' && thing.name) {
      ls.clearEntryNotice = o.hud.notice(thing.name, 2000, brandForVehicle(thing)?.iconUrl)
    }
  }
  const showCamToast = () => {
    clearTimeout(ls.camToastTimer)
    dhCam.textContent = `CAM · ${cam.label}`
    dhCam.hidden = false
    ls.camToastTimer = setTimeout(() => { dhCam.hidden = true }, 1500)
  }
  // A placement stops the car. Old velocity in the new heading would
  // register a phantom drift and could spill a fresh order.
  const resetDriveMotion = (placing = false) => {
    if (ls.leaving !== null) { ls.leaving = null; o.exitDropped?.() }
    ls.awaitingDrivePose = placing
    ls.prevAt = null; ls.velSm = [0, 0, 0]; ls.prevFwd = 0; air.up = false; air.fall = 0
    resetTyres(ls.tyres)
    ls.crashes = []
    rose = { frame: -99, up: 0 }
    if (placing) cam.settle()
    resetScrape(ls.scrape)
    ls.telemetryNow = null
    ls.wheelDriveNow = null
  }
  const resetDriveState = () => {
    cam.reset()
    ls.boostFovPunch = 0; ls.boostEnergyPunch = 0
    clearTimeout(ls.camToastTimer)
    dhCam.hidden = true
    resetDriveMotion()
    ls.gear = 1; ls.rpm = 0.16; ls.shiftCool = 0; ls.shiftCut = 0; ls.loadSmooth = 0.1; ls.popCool = 0; ls.handbrakeCool = 0; ls.wasThrottle = 0; ls.wasDrifting = false; ls.wasHandbraking = false; ls.smokeAcc = 0; ls.wasBoosting = false; ls.wasLaunching = false
    ls.lightMode = 'auto'; lampState[0] = lampState[1] = lampState[2] = lampState[3] = 0
    ls.drivingVisualsNow = null
    if (ls.hornOn) { ls.hornOn = false; o.audio?.horn(false) }
    if (ls.sirenAudioOn) { ls.sirenAudioOn = false; o.audio?.siren?.(null) }
    Object.assign(policeHornSiren, createPoliceHornSirenState())
    held.rise = 0; held.horn = false
    touch.release()
    ls.lastNote = ''; dhNote.hidden = true
    cabin.reset()
    o.lens?.(0, 0, 0, 0)
    o.audio?.drive(null)
    o.input.rumble?.(null)
    o.fx?.lift()
    updateDriveHud(0, 0, 0.15, false, 1, false, 0)
  }
  // Tapping Exit removes the button on pointerdown before the browser's synthetic click arrives;
  // swallow that stray click so it never hits a 3D billboard or canvas behind the button on touch.
  addEventListener('click', (e) => {
    if (performance.now() < ls.swallowClickUntil) {
      e.preventDefault()
      e.stopImmediatePropagation()
      ls.swallowClickUntil = 0
    }
  }, true)
  const button = (act: string, words: string, press: () => void, release?: () => void) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button', textContent: words })
    b.dataset.act = act
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation() })
    if (release) {
      const pointers = new Set<number>()
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        try { b.setPointerCapture(e.pointerId) } catch {}
        pointers.add(e.pointerId)
        b.setAttribute('aria-pressed', 'true')
        press()
      })
      const up = (e: PointerEvent) => {
        if (!pointers.delete(e.pointerId)) return
        if (pointers.size === 0) { b.setAttribute('aria-pressed', 'false'); release() }
      }
      for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) b.addEventListener(ev, up)
    } else {
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault()
        e.stopPropagation()
        ls.swallowClickUntil = performance.now() + 400
        press()
      })
    }
    return b
  }
  const isDamaged = (thing: Thing | null) => {
    if (!thing) return false
    if (pendingDents.has(thing) || thing.detachedPanels || thing.shatteredGlass) return true
    const worn = looks.get(thing)
    if (thing.state?.needsRepair) return true
    for (let i = 0; i < (worn?.length ?? 1); i++) {
      const d = dents.get(ls.dentId(thing, i))
      if (d && (d.shatteredPanes || d.impactCount > 0 || d.scuff > 0.05 || d.hoodDamage > 0.05 || d.glassCrack.some((c) => c > 0.05))) return true
    }
    return false
  }
  const syncRepairBtn = () => {
    if (!ls.repairBtn) return
    ls.repairBtn.hidden = race.keep || !isDamaged(ls.riding)
  }
  const showButtons = (scheme: Scheme | null) => {
    held.rise = 0; held.horn = false; held.flip = false
    yawLeft = yawRight = false
    document.documentElement.classList.toggle('riding', !!scheme)
    document.documentElement.classList.toggle('driving', scheme?.name === 'drive')
    const passenger = !!scheme && ls.seatName !== 'driver'
    // (The speedometer and the pedals are the driver's: index.html hides the one, and the other is not shown below.)
    document.documentElement.classList.toggle('passenger', passenger)
    ls.schemeNow = scheme
    if (scheme?.name !== 'drive') touch.show(false)
    if (!scheme) { buttons.replaceChildren(); ls.seat = null; ls.repairBtn = null; ls.flipBtn = null; return }
    if (scheme.name === 'drive') {
      // By touch the car's own keys are the scheme's (drive-touch.ts: steering under one thumb, pedals and drift under
      // the other, boost under whichever is not holding Gas); along the top right, quiet icon-only keys (Horn, Radio, Cam, Exit, and Repair when damaged).
      ls.seat = null
      const util = Object.assign(document.createElement('div'), { className: 'drive-util' })
      const hornBtn = button('horn', 'Horn', () => { held.horn = true }, () => { held.horn = false })
      hornBtn.setAttribute('aria-label', 'Honk horn')
      if (!passenger) util.append(hornBtn)
      if (o.audio?.radio && !passenger) {
        ls.disposeRadioBtn?.()
        ls.disposeRadioBtn = null
        if (o.audio.bindRadioButton) {
          const radioBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button' })
          radioBtn.dataset.act = 'radio'
          radioBtn.dataset.radioWaveform = '1'
          radioBtn.innerHTML = createRadioWaveMarkup()
          radioBtn.setAttribute('aria-haspopup', 'region')
          radioBtn.setAttribute('aria-label', 'Toggle Radio or hold for Quick Tuner')
          ls.disposeRadioBtn = o.audio.bindRadioButton(radioBtn)
          util.append(radioBtn)
        } else {
          const radioBtn = button('radio', 'Radio', () => { o.audio?.radio?.('open') })
          radioBtn.setAttribute('aria-haspopup', 'dialog')
          radioBtn.setAttribute('aria-label', 'Open car radio and playlists')
          util.append(radioBtn)
        }
      }
      const camBtn = button('cam', 'Cam', nextView)
      camBtn.setAttribute('aria-label', offered() ? 'Next camera view, the seat among them' : 'Next camera view')
      util.append(camBtn)
      const leaveBtn = button('leave', 'Get off', () => { ls.once = 'leave' })
      leaveBtn.setAttribute('aria-label', 'Exit vehicle')
      util.append(leaveBtn)
      if (passenger) {
        ls.flipBtn = null; ls.repairBtn = null
        touch.show(false)
        if (ls.riding && ls.company.wheelFree(ls.riding)) {
          const wheelBtn = button('wheel', 'Drive', () => { if (ls.riding) void ls.company.board(ls.riding, 'driver') })
          wheelBtn.setAttribute('aria-label', 'Take the wheel')
          util.append(wheelBtn)
        }
        buttons.replaceChildren(util)
        return
      }
      ls.flipBtn = button('flip', 'Flip back', () => { held.flip = true }, () => { held.flip = false })
      ls.flipBtn.setAttribute('aria-label', 'Hold to flip the car back onto its wheels')
      ls.flipBtn.hidden = !flip.offered
      util.append(ls.flipBtn)
      ls.repairBtn = button('repair', 'Repair', () => ls.repairByHand())
      ls.repairBtn.dataset.vxKind = 'danger'
      ls.repairBtn.setAttribute('aria-label', 'Repair vehicle')
      syncRepairBtn()
      util.append(ls.repairBtn)

      buttons.replaceChildren(util, ...touch.show(true))
      return
    }
    ls.repairBtn = null; ls.flipBtn = null
    // Non-driving riding schemes (hover, fly, ride): compact column at bottom-right.
    const rises = !passenger && scheme.lines.some((l) => l.rise)
      ? [button('down', 'Down', () => { held.rise = -1 }, () => { held.rise = 0 }), button('up', 'Up', () => { held.rise = 1 }, () => { held.rise = 0 })]
      : []
    const onces = passenger ? [] : scheme.lines.filter((l) => l.once && l.once !== 'leave').map((l) => button(l.once!, l.does[0].toUpperCase() + l.does.slice(1), () => { ls.once = l.once }))
    const leaves = scheme.lines.filter((l) => l.once === 'leave').map((l) => button('leave', 'Get off', () => { ls.once = l.once }))
    ls.seat = button('seat', 'Seat', () => view(!ls.inside))
    ls.seat.setAttribute('aria-label', 'Look from the seat')
    ls.seat.setAttribute('aria-pressed', String(ls.inside))
    ls.seat.hidden = !offered()
    const pedals = !passenger && aircraft(ls.riding) ? [
      button('yaw-left', 'Yaw left', () => { yawLeft = true }, () => { yawLeft = false }),
      button('yaw-right', 'Yaw right', () => { yawRight = true }, () => { yawRight = false }),
    ] : []
    buttons.replaceChildren(...rises, ...pedals, ...onces, ls.seat, ...leaves)
  }
  // Beside a thing, F gets on it: a mode that is there only while one can be got into, and takes that one key. What
  // says so on screen (the thumb key by touch, the line at a desk) is hud-enter.ts's.
  const enterThing = (thing: Thing) => {
    if (ls.riding || !thing.alive) return
    if (o.onEnter?.(thing)) { reach(null); return }
    mount(thing, { byPlayer: true })
  }
  let reachedWords: string | null = null
  const reach = (thing: Thing | null, stand?: EnterStand) => {
    if (thing && !ls.beside) ls.beside = o.input.push({ name: 'beside', keepHeld: true, key: (code, e) => { if (!actions.matches('vehicle', code) || !ls.near || ls.riding || !entersBy('beside')) return false; if (!e?.repeat) ls.company.press(ls.near); return true } })
    else if (!thing && ls.beside) { ls.beside(); ls.beside = null }
    // With someone at the wheel already the offer is a seat beside them, and says whose car it is.
    const words = thing && ls.company.words(thing)
    if (thing === ls.reached && words === reachedWords) return
    ls.reached = thing
    reachedWords = words
    offerEnter('beside', thing && {
      verb: words ? 'ride' : SCHEMES[thing.controls ?? 'drive'].verb, name: thing.name, enter: () => (words ? ls.company.asPassenger(thing) : ls.company.wheel(thing)),
      ...(words ? { words } : o.world && thing.ref && ls.company.seats(thing).length > 1 ? { hold: () => ls.company.asPassenger(thing) } : {}),
    }, stand)
  }
  const where: Living['where'] = (thing, source) => {
    const piece = o.piece(thing.id)
    if (!piece) return null
    const motion = source === 'solver' ? o.reported?.(piece) : undefined
    if (source === 'solver' && (!motion || (thing === ls.riding && ls.awaitingDrivePose))) return null
    const rot = motion?.toRot ?? piece.rot
    const f = turned(rot, FRONTS[thing.motor.front]), flat = Math.hypot(f[0], f[2]) || 1
    return { at: motion?.toPos ?? piece.pos, rot, front: [f[0] / flat, 0, f[2] / flat], com: piece.born?.com, size: piece.born?.size }
  }
  /** Zero-GC quaternion vector rotation into `out`. */
  const rotVecQuat = (q: readonly number[], vx: number, vy: number, vz: number, out: [number, number, number]): void => {
    const tx = 2 * (q[1] * vz - q[2] * vy)
    const ty = 2 * (q[2] * vx - q[0] * vz)
    const tz = 2 * (q[0] * vy - q[1] * vx)
    out[0] = vx + q[3] * tx + (q[1] * tz - q[2] * ty)
    out[1] = vy + q[3] * ty + (q[2] * tx - q[0] * tz)
    out[2] = vz + q[3] * tz + (q[0] * ty - q[1] * tx)
  }
  /** Zero-GC variant of `placeOf`: writes world-cell coordinates into `out` and returns whether the body exists. */
  const placeOfInto = (thing: Thing, px: number, py: number, pz: number, out: [number, number, number] | [number, number, number, number]): boolean => {
    const body = o.piece(thing.id)
    if (!body) return false
    const b = body.born, q = body.rot
    const vx = px - (b.low[0] - thing.low[0]) - b.com[0]
    const vy = py - (b.low[1] - thing.low[1]) - b.com[1]
    const vz = pz - (b.low[2] - thing.low[2]) - b.com[2]
    const tx = 2 * (q[1] * vz - q[2] * vy)
    const ty = 2 * (q[2] * vx - q[0] * vz)
    const tz = 2 * (q[0] * vy - q[1] * vx)
    out[0] = body.pos[0] + vx + q[3] * tx + (q[1] * tz - q[2] * ty)
    out[1] = body.pos[1] + vy + q[3] * ty + (q[2] * tx - q[0] * tz)
    out[2] = body.pos[2] + vz + q[3] * tz + (q[0] * ty - q[1] * tx)
    return true
  }
  /** Where a place in a thing's own cells (from its low corner) is in the world now (cells), or null. */
  const placeOf = (thing: Thing, p: readonly number[]): [number, number, number] | null => {
    const body = o.piece(thing.id)
    if (!body) return null
    // The body's own cells start at its low corner when it was made, which is the thing's own low corner unless the core left out empty rows.
    const b = body.born, v = turned(body.rot, [p[0] - (b.low[0] - thing.low[0]) - b.com[0], p[1] - (b.low[1] - thing.low[1]) - b.com[1], p[2] - (b.low[2] - thing.low[2]) - b.com[2]])
    return [body.pos[0] + v[0], body.pos[1] + v[1], body.pos[2] + v[2]]
  }
  ls.cam = cam
  ls.prevAtScratch = prevAtScratch
  ls.AXES_3 = AXES_3
  ls.GEAR_RATIOS = GEAR_RATIOS
  ls.brokeSetScratch = brokeSetScratch
  ls.selfSkinClipsScratch = selfSkinClipsScratch
  ls.preTickSkinsScratch = preTickSkinsScratch
  ls.air = air
  ls.policeHornSiren = policeHornSiren
  ls.lampState = lampState
  ls.dvCenter = dvCenter; ls.dvRight = dvRight; ls.dvUp = dvUp; ls.dvFwd = dvFwd; ls.dvHalf = dvHalf
  ls.dvWheels = dvWheels; ls.dvAero = dvAero; ls.dvExhaustTips = dvExhaustTips; ls.dvExhaustDir = dvExhaustDir; ls.dvScratch = dvScratch
  ls.outline = outline; ls.coarse = coarse; ls.held = held; ls.touch = touch
  ls.buttons = buttons; ls.cabin = cabin; ls.drivePanel = drivePanel
  ls.dhCam = dhCam; ls.dhNote = dhNote; ls.updateDriveHud = updateDriveHud
  ls.syncKeep = syncKeep; ls.tellGrip = tellGrip; ls.syncGrip = syncGrip
  ls.confirmEntry = confirmEntry; ls.showCamToast = showCamToast; ls.resetDriveState = resetDriveState
  ls.isDamaged = isDamaged; ls.syncRepairBtn = syncRepairBtn; ls.showButtons = showButtons
  ls.enterThing = enterThing; ls.reach = reach; ls.where = where; ls.rotVecQuat = rotVecQuat
  ls.placeOfInto = placeOfInto; ls.placeOf = placeOf

  Object.assign(ls, createLivingSkin(ls))
  Object.assign(ls, createLivingDamage(ls))

  const setLamps = (thing: Thing | null, lamps?: [number, number, number, number]) => {
    if (!thing) return
    lampsOf.set(thing, lamps)
    const body = o.piece(thing.id)
    if (body) body.lamps = lamps
    for (const w of looks.get(thing) ?? []) w.piece.lamps = lamps
  }
  const headlightLevel = (dark: number) => ls.lightMode === 'high' ? 1.8 : ls.lightMode === 'low' ? 1 : ls.lightMode === 'off' ? 0 : dark > 0.12 ? 1 : 0
  const cycleLights = () => {
    const dark = o.fx ? Math.max(0, Math.min(1, 1 - o.fx.day() * 1.15)) : 0
    if (ls.lightMode === 'auto') ls.lightMode = dark > 0.12 ? 'high' : 'low'
    else if (ls.lightMode === 'low') ls.lightMode = 'high'
    else if (ls.lightMode === 'high') ls.lightMode = 'off'
    else ls.lightMode = 'low'
  }
  const follow = () => {
    // A cut thing is drawn as its own piece, made again on each of its births (main.ts, after `heard`; for a page that
    // joins, before the thing is): it is given the lamps the thing has, or theirs off, never left to be lit as any
    // lamp is (#332).
    for (const thing of things) {
      if (!ls.isCarved(thing) || looks.has(thing)) continue
      const body = o.piece(thing.id)
      const want = lampsOf.has(thing) ? lampsOf.get(thing) : (thing.controls ?? 'drive') === 'drive' ? [0, 0, 0, thing.motor.front + 1] as [number, number, number, number] : undefined
      if (body) {
        if (body.lamps !== want) body.lamps = want
        body.deform = dents.get(ls.dentId(thing, 0))
      }
    }
    const ex = o.pose.x * M, ey = o.pose.y * M, ez = o.pose.z * M
    const LIVING_FINE_OUT_SQ = 620 * 620
    const LIVING_FINE_IN_SQ = 580 * 580
    for (const [thing, worn] of looks) {
      const body = o.piece(thing.id)
      const distSq = body ? (body.pos[0] - ex) ** 2 + (body.pos[1] - ey) ** 2 + (body.pos[2] - ez) ** 2 : 0
      const hasHeroOrHusk = Boolean(worn[0]?.piece.hero || worn[0]?.coarseHero || worn[0]?.coarseHusk || thing.husk)
      // Non-hero living vehicles (e.g. sculpted 2.5 cm coupes or legacy voxel sedans) fall back to their lightweight
      // 10 cm coarse body beyond 60 m (58 m / 62 m hysteresis) so distant cars never submit 40k–290k fine faces (#957).
      const wasFineHidden = Boolean(worn[0] && worn[0].piece.cell === 0)
      const farFine = Boolean(body && body.born.faces.length > 0 && thing !== ls.riding && !hasHeroOrHusk && !thing.lookHeld && distSq > (wasFineHidden ? LIVING_FINE_IN_SQ : LIVING_FINE_OUT_SQ))
      // Coarse-only hero cars keep their 10 cm body visible while the HMS1 mesh loads or if loading fails,
      // except while the street is still holding and drawing the parked mesh (`thing.lookHeld`) or while an
      // HSK1 street mesh is actively hiding it (`coarseHusk`, #1141).
      const coarseWaiting = Boolean(worn[0]?.coarseHero && !worn[0].coarseHusk && !worn[0].piece.hero && !thing.lookHeld)
      if (body) body.cell = coarseWaiting || farFine ? 1 : (worn[0]?.coarseHusk ? 1 : 0)
      const farInterior = body && thing !== ls.riding && distSq > 120 * 120
      const driveable = (thing.controls ?? 'drive') === 'drive'
      const isParked = driveable ? (thing === ls.riding ? false : (thing.parked ?? true)) : undefined
      const strobesOn = driveable ? (thing === ls.riding ? (Boolean(worn[0]?.piece.hero?.liveryOn) && policeHornSiren.sirenOn) : (thing.strobes ?? false)) : undefined
      for (let i = 0; i < worn.length; i++) {
        const w = worn[i]
        if (driveable) { w.piece.parked = isParked; w.piece.strobes = strobesOn; w.piece.doorFL = thing.doorFL }
        if (thing.lookHeld || farFine || (i > 0 && w.per > 4 && farInterior)) { w.piece.cell = 0; continue }
        const at = body && placeOf(thing, w.low)
        if (at && body) { w.piece.pos = at; w.piece.rot = body.rot; w.piece.cell = 1 / w.per } else w.piece.cell = 0
      }
    }
    ls.wrecks.follow()
    for (const [id, chunk] of chunkSkins) {
      const body = o.piece(id)
      if (!body) {
        if (chunk.seenOnce || ++chunk.waitTicks > 4) {
          chunk.piece.destroy()
          chunk.cabinPiece?.destroy()
          chunkSkins.delete(id)
          smolderingWrecks.delete(id)
          ls.maybePruneOrigSkin(chunk.parentId)
        }
        continue
      }
      chunk.seenOnce = true
      body.cell = chunk.coarseHero && !chunk.piece.hero ? 1 : 0
      const v = turned(body.rot, [
        chunk.fineOriginInOrig[0] - chunk.off[0] - body.born.com[0],
        chunk.fineOriginInOrig[1] - chunk.off[1] - body.born.com[1],
        chunk.fineOriginInOrig[2] - chunk.off[2] - body.born.com[2],
      ])
      chunk.piece.pos = [body.pos[0] + v[0], body.pos[1] + v[1], body.pos[2] + v[2]]
      chunk.piece.rot = body.rot
      chunk.piece.cell = 1 / chunk.per
      if (chunk.cabinPiece && chunk.cabinPer && chunk.cabinOriginInOrig) {
        const farCab = ((body.pos[0] - ex) ** 2 + (body.pos[1] - ey) ** 2 + (body.pos[2] - ez) ** 2) > 120 * 120
        if (farCab) {
          chunk.cabinPiece.cell = 0
        } else {
          const vc = turned(body.rot, [
            chunk.cabinOriginInOrig[0] - chunk.off[0] - body.born.com[0],
            chunk.cabinOriginInOrig[1] - chunk.off[1] - body.born.com[1],
            chunk.cabinOriginInOrig[2] - chunk.off[2] - body.born.com[2],
          ])
          chunk.cabinPiece.pos = [body.pos[0] + vc[0], body.pos[1] + vc[1], body.pos[2] + vc[2]]
          chunk.cabinPiece.rot = body.rot
          chunk.cabinPiece.cell = 1 / chunk.cabinPer
        }
      }
    }
  }
  // In a shared world the cells of a look are the world's to keep and every page's to fetch, once each.
  const fetchKinds = (f: FineKept) => {
    // One that could not be had (the network, a busy server) is not kept as none: the next thing that wears it asks again.
    if (!fetched.has(f.kept)) fetched.set(f.kept, o.world!.fetch(`${o.world!.base}/fine/${f.kept}`).then((r) => (r.ok ? r.arrayBuffer() : null)).then((b) => (b && b.byteLength === f.size[0] * f.size[1] * f.size[2] * 2 ? new Uint16Array(b) : null), () => null).then((kinds) => { if (!kinds) fetched.delete(f.kept); return kinds }))
    return fetched.get(f.kept)!
  }
  /** Sends a part's cells to the world to keep; what its record then says of it, or null. */
  const keep = async (f: Fine): Promise<FineKept | null> => {
    const kinds = kindsOf(f)
    if (!kinds || !o.world) return null
    const r = await o.world.fetch(`${o.world.base}/fine`, { method: 'POST', body: kinds.slice() }).catch(() => null)
    const kept = r?.ok ? ((await r.json()) as { kept?: string }).kept : undefined
    if (!kept) return null
    fetched.set(kept, Promise.resolve(kinds))
    return { size: f.size, per: f.per, low: f.low, kept }
  }
  // The eye in the seat (V while riding): at the driver's eye, turning and leaning with the thing; the head still turns.
  // Offered only when `seatEnabled` is true (Experimental Settings toggle or `?seat=1`), and never on an upright
  // screen, whose tall lens put the dashboard over 60% of the picture. Where it is not offered there is no Seat key,
  // Cam goes round the other views, V does nothing, and an eye in the seat when disabled or turned upright goes back behind.
  // (A passenger's has no wheel or dials to be got right, and looking about from it is what a passenger does: it is always theirs.)
  const offered = () => (ls.seatEnabled || (!!ls.riding && ls.seatName !== 'driver')) && !upright.matches
  upright.addEventListener('change', () => {
    if (ls.seat) ls.seat.hidden = !offered()
    if (!offered() && ls.inside) { view(false, undefined, true); ls.refreshCard?.() }
  })
  /** Where the driver's eye is in a thing's own cells: its `eye`, else its first seat with a sitting person's eye over it, else over its middle. */
  const eyeOf = (thing: Thing): [number, number, number] => {
    const e = thing.eye ?? (thing.seats?.[0] ? [thing.seats[0][0], thing.seats[0][1] + SITTING_EYE, thing.seats[0][2]] : [thing.size[0] / 2, thing.size[1] + SITTING_EYE / 2, thing.size[2] / 2])
    // Held to the thing's own box and a little over it (a rider on a roof rack, not a kilometre off): a record's `eye` is anyone's to write.
    const held = (v: number, most: number) => Math.max(-EYE_OUT, Math.min(most + EYE_OUT, v))
    return [held(e[0], thing.size[0]), held(e[1], thing.size[1] + SITTING_EYE), held(e[2], thing.size[2])]
  }
  // A car's seat is one of the driving camera's views (#74): in it the camera says 'seat', and out of it the view
  // it was in before (`outside`), unless C says which view comes next.
  /** Says the ridden thing's keys on its card again (set as it is mounted). */
  actions.onChange(() => ls.refreshCard?.())
  let lastWindowAt = -Infinity
  const view = (on: boolean, next?: DriveCamMode, silent = false) => {
    if (on && !offered()) return
    if (on === ls.inside) return
    ls.inside = on && !!ls.riding
    ls.seat?.setAttribute('aria-pressed', String(ls.inside))
    const isDrive = !!ls.riding && (ls.riding.controls ?? 'drive') === 'drive'
    if (!silent && isDrive && ls.riding) {
      const now = getActiveSimClock().nowMs()
      const pt = powertrainOf(ls.riding)
      if (pt !== 'scooter' && now - lastWindowAt >= 800) {
        lastWindowAt = now
        o.audio?.event('window', 0.62, pt)
      }
    }
    if (ls.inside && ls.riding) {
      if (isDrive && cam.mode !== 'seat') { ls.outside = cam.mode; cam.setMode('seat') }
      cabin.reset(); head[0] = 0; head[1] = -0.08; o.lens?.(0, 0, 0)
    } else {
      // Behind again: looking the way the head was turned.
      cabin.reset()
      o.pose.tilt = undefined
      if (isDrive) cam.sync(ls.facing, head[0], true)
      o.pose.yaw = ls.facing + head[0]
      o.pose.pitch = isDrive ? -0.072 : -0.22
      ls.room = 0
      // (After the pose is set: cinema blends in from where the eye was, the seat.)
      if (cam.mode === 'seat') cam.setMode(next ?? ls.outside)
    }
  }
  /** C, the touch kit's Cam and a pad's next camera while driving: the next view of the driving camera, in or out of the seat. */
  const nextView = () => {
    let next = nextDriveCam(cam.mode)
    if (next === 'seat' && !offered()) next = nextDriveCam(next)
    if (next === 'seat') view(true)
    else if (ls.inside) view(false, next)
    else cam.setMode(next)
    showCamToast()
    ls.refreshCard?.()
  }
  const fly = (thing: Thing, collective: number, forward: number, lateral: number, yaw: number) => {
    o.send({ driveRotorcraft: { id: thing.id, collective, forward, lateral, yaw } })
    o.wake()
  }
  const suspend = () => {
    ls.once = undefined
    if (!suspended && ls.riding && aircraft(ls.riding) && ls.seatName === 'driver') {
      suspended = true
      held.rise = yaw = 0
      yawLeft = yawRight = false
      buttons.replaceChildren()
      fly(ls.riding, 0, 0, 0, 0)
    }
  }
  if (rotor) {
    addEventListener('blur', () => { blurred = true; if (aircraft(ls.riding)) suspend() })
    addEventListener('focus', () => { blurred = false })
  }
  const pilotFrame = (dt: number) => {
    rotor?.frame(dt)
    if (!aircraft(ls.riding) || ls.seatName !== 'driver') return
    if (blurred || o.input.movementBlocked || !o.input.live('mounted')) { suspend(); return }
    if (suspended) showButtons(ls.schemeNow)
    const next = Number(yawRight || o.input.held('KeyL')) - Number(yawLeft || o.input.held('KeyJ'))
    // The fly scheme already samples cyclic and collective. Include pedal changes and
    // yaw-only keepalives in the same frame.ts dispatch, even with all three at rest.
    if (suspended || next !== yaw || (next && ls.since + dt > 0.25)) ls.saidTurn = NaN
    suspended = false
    yaw = next
  }
  const tell = (thing: Thing, go: number, turn: number, rise: number, once?: 'roll' | 'jump', boost?: boolean, wetness?: number) => {
    if (o.world) { if (thing.ref) o.world.drive(thing.ref, go, turn, rise, once, boost, wetness); return }
    if (aircraft(thing)) return
    o.send({ drive: { id: thing.id, go, turn, rise, roll: once === 'roll', jump: once === 'jump', ...(boost !== undefined ? { boost } : {}), ...(wetness !== undefined ? { wetness } : {}) } })
    o.wake()
  }
  const pace = createDrivePace()
  const tellPaced: LivingShared['tellPaced'] = (thing, go, turn, rise, once, boost) => {
    if (!o.world || !thing.ref) return
    const told = pace.step(performance.now(), thing.id, go, turn, rise, boost, once)
    if (!told) return
    void Promise.resolve(o.world.drive(thing.ref, go, turn, rise, told.once, boost)).then((status) => pace.answered(performance.now(), told.n, status))
  }
  // In a shared world a thing lives when the world says which body it is: what it is comes from its record.
  const tellWrecked = (thing: Thing) => {
    o.hud.notice(thing.name ? `Your ${thing.name} is wrecked` : 'Vehicle wrecked', 4000)
  }
  if (o.world) {
    /** Rebuilds the 10 cm coarse `Int32Array` cell grid from a shared record's rows for coarse-only `wearHero` (#1141, #1151). */
    const coarseGrid = (rec: { cells: Int32Array; box: readonly number[] }, size: readonly [number, number, number]): Int32Array => {
      const [w, h, d] = size
      const out = new Int32Array(w * h * d)
      const [x0, y0, z0] = rec.box
      for (let i = 0; i + 4 < rec.cells.length; i += 5) {
        const cy = rec.cells[i + 2] - y0, cz = rec.cells[i + 3] - z0, k = rec.cells[i + 4] & 0xffff
        if (cy < 0 || cy >= h || cz < 0 || cz >= d || !k) continue
        const a = Math.max(0, rec.cells[i] - x0), b = Math.min(w, rec.cells[i + 1] - x0)
        if (a < b) out.fill(k, (cy * d + cz) * w + a, (cy * d + cz) * w + b)
      }
      return out
    }
    o.made?.().on((what, rec) => {
      if (what !== 'changed') return
      const thing = things.find((t) => t.ref === rec.id)
      if (!thing) return
      const ctrl = controlsOf(rec.controls)
      if (ctrl?.damage) ls.reconcileDamage(thing, ctrl.damage)
      // Mended whole by the world: its record tells of no damage any more.
      else if (ctrl && thing.durableDamage) ls.repairLook(thing)
    })
    o.world.onlostride = (ref) => ls.company.lost(ref)
    o.world.onwreck = (wreck) => ls.wrecks.tell(wreck)
    o.world.onliving = ({ thing: ref, body }) => {
      const was = things.findIndex((t) => t.ref === ref)
      if (was >= 0) {
        const old = things[was]
        old.alive = false
        things.splice(was, 1)
        if (!body) ls.wrecks.expect(old)
        ls.unwear(old)
        if (ls.riding === old) {
          mount(null)
          if (!body) tellWrecked(old)
        }
      }
      const record = o.made?.().all.get(ref), controls = controlsOf(record?.controls)
      if (!body || !record || !controls) return
      const b = record.box, size: [number, number, number] = [b[3] - b[0], b[4] - b[1], b[5] - b[2]]
      const hero = controls.hero ? resolveHeroControls(controls.hero) : undefined
      const thing: Thing = {
        id: body, ref, alive: true, name: record.name, cells: new Int32Array(0), size, low: [b[0], b[1], b[2]],
        motor: controls.rims ? { ...controls.motor, wheels: BRONZE_WHEELS } : controls.motor, controls: controls.scheme, seats: controls.seats, eye: controls.eye, bare: controls.bare,
        kept: controls.fine,
        ...(hero ? { hero, ...(hero.wheels ? { ownWheels: hero.wheels } : {}) } : {}),
        ...(controls.husk ? { husk: controls.husk, modelId: controls.husk.id } : {}),
        ...(controls.powertrain ? { powertrain: controls.powertrain } : {}),
        ...(controls.plate === null ? { plate: null } : {}),
        ...(controls.damage ? { durableDamage: controls.damage } : {}),
        facts: factsLine(record.facts) || undefined,
        seat: controls.seats?.[0] && controls.size ? [controls.seats[0][0] - controls.size[0] / 2, controls.seats[0][1] - controls.size[1] / 2, controls.seats[0][2] - controls.size[2] / 2] : undefined,
      }
      things.push(thing)
      const hasSkin = Boolean(isSculptedThing(thing) || (o.look && (thing.hero || (thing.kept?.length && ls.canClipCarved(thing)))))
      if (ls.isCarved(thing) && !hasSkin) ls.cut(thing)
      const kept = thing.kept
      if (thing.hero && o.look) {
        // Hero mesh vehicles mount directly via coarse-only `wearHero` (zero 2.5 cm dense voxel allocation or fetch, #1141, #1151).
        const f0 = kept?.[0]
        const per = thing.hero.restBox?.per ?? f0?.per ?? thing.hero.finePer ?? 4
        const low: [number, number, number] = thing.hero.restBox
          ? [...thing.hero.restBox.low]
          : f0 ? [...f0.low]
          : thing.hero.fineLow ? [thing.hero.fineLow[0], thing.hero.fineLow[1], thing.hero.fineLow[2]]
          : [0, 0, 0]
        const fineSize: [number, number, number] = thing.hero.restBox
          ? [...thing.hero.restBox.size]
          : f0 ? [...f0.size]
          : [size[0] * per, size[1] * per, size[2] * per]
        if (fineSize[0] * fineSize[1] * fineSize[2] <= FINE_PART_CELLS) {
          thing.cells = coarseGrid(record, size)
          thing.hero = { ...thing.hero, restBox: { size: fineSize, per, low } }
          ls.wearHero(thing)
        } else {
          thing.kept = undefined
          if (thing.durableDamage) ls.reconcileDamage(thing, thing.durableDamage)
        }
      } else if (thing.husk && !kept?.length && o.look && o.fleetOf) {
        // A car the valet brought (#2447): its mesh is this page's own, and so is what the record leaves out of it.
        // One this page has no mesh of is drawn by its body's own cells, as it is until then.
        thing.cells = coarseGrid(record, size)
        void o.fleetOf(thing.husk.id).catch(() => null).then((known) => {
          if (!thing.alive || !things.includes(thing)) return
          if (known) { Object.assign(thing, known); ls.wearHero(thing) } else if (thing.durableDamage) ls.reconcileDamage(thing, thing.durableDamage)
        })
      } else if (kept?.length && o.look) {
        void Promise.all(kept.map(fetchKinds)).then((all) => {
          // Keep slot 0 strictly as the exterior part: if the exterior fetch fails, never promote a secondary part to index 0 (#1151).
          if (!all[0]) {
            thing.kept = undefined
            if (thing.durableDamage) ls.reconcileDamage(thing, thing.durableDamage)
            return
          }
          const parts = kept.flatMap((f, i) => { const kinds = all[i]; return kinds ? [{ kinds, size: f.size, per: f.per, low: f.low }] : [] })
          ls.wear(thing, parts)
        })
      } else if (thing.durableDamage) {
        ls.reconcileDamage(thing, thing.durableDamage)
      }
      hoped.get(ref)?.(thing)
      hoped.delete(ref)
    }
  }
  /** A thing's cells as rows of the world (x0, x1, y, z, kind), for an ask. */
  const rows = (m: Making) => {
    const out: number[] = []
    for (let y = 0; y < m.size[1]; y++) for (let z = 0; z < m.size[2]; z++) for (let x = 0; x < m.size[0]; x++) {
      const kind = m.cells[x + m.size[0] * (z + m.size[2] * y)]
      if (!kind) continue
      let x1 = x + 1
      while (x1 < m.size[0] && m.cells[x1 + m.size[0] * (z + m.size[2] * y)] === kind) x1++
      out.push(m.low[0] + x, m.low[0] + x1, m.low[1] + y, m.low[2] + z, kind)
      x = x1 - 1
    }
    return out
  }
  /**
   * Where whoever gets off a thing stands, as the eye (metres): beside its right side and then its left, past half its
   * width across its front (#333), at their own height over the road it stands on, whatever the driving camera was
   * doing; on top of it if both sides are walled.
   */
  const offAt = (thing: Thing, at: { at: readonly number[]; front: readonly number[] }, seat: Seat = 'driver'): [number, number, number] => {
    // A passenger is set down at their own door: beside their seat, on its side of the car first, and near enough to get in again without a step (ENTER_REACH).
    const by = seat === 'driver' ? null : ls.company.from(thing, seat), along = by ? (by[0] * FRONTS[thing.motor.front][0] + by[2] * FRONTS[thing.motor.front][2]) / M : 0
    const across = ((thing.motor.front & 3) < 2 ? thing.size[2] : thing.size[0]) / M / 2 + (by ? 0.7 : 1.2)
    const standing = (x: number, z: number) => {
      const g = o.ground(x, z)
      return g > at.at[1] / M + 3.0 ? at.at[1] / M + 1.0 : Math.max(g + 1.7, at.at[1] / M + 1.0)
    }
    for (const side of by && ls.company.side(seat) < 0 ? [-1, 1] : [1, -1]) {
      const x = at.at[0] / M - at.front[2] * across * side + at.front[0] * along, z = at.at[2] / M + at.front[0] * across * side + at.front[2] * along, y = standing(x, z)
      // Clear from the eye down to the knees (a body is 1.4 m tall, its eye 1.65 m over its feet).
      let clear = true
      for (let dy = 0; dy <= 1.2 && clear; dy += 0.3) clear = !stands(x * M, (y - dy) * M, z * M)
      if (clear) return [x, y, z]
    }
    return [at.at[0] / M, (at.at[1] + thing.size[1]) / M + 1.7, at.at[2] / M]
  }
  const mount: Living['mount'] = (thing, opts) => {
    const suppress = Boolean(opts?.suppressDismount && !thing)
    // Where the eye is now: taking the body up (`ridden`) puts it back in that body's head.
    const eyeWas = { x: o.pose.x, y: o.pose.y, z: o.pose.z, yaw: o.pose.yaw, pitch: o.pose.pitch }
    // (Only an eye behind the car glides on from there: from the bonnet or the seat, the way to behind the body goes through it.
    // Asked now: `view` below leaves the seat.)
    const leftFrom = ls.riding && (ls.riding.controls ?? 'drive') === 'drive' && !glidesFrom(cam.mode) ? undefined : eyeWas
    const pilot = ls.riding && aircraft(ls.riding) ? ls.riding : null
    const stepping = pilot?.alive && !thing && !suppress && !opts?.keepEyePosition
    const step = stepping ? rotor!.exit(pilot, placeOf) : null
    if (stepping && !step) {
      o.hud.notice('Land with room to step out beside the skids.', 2500)
      return
    }
    if (pilot && ls.seatName === 'driver' && (pilot !== thing || (opts?.seat && opts.seat !== 'driver'))) {
      fly(pilot, 0, 0, 0, 0)
    }
    yaw = 0
    suspended = false
    if (!suppress && ls.riding && ls.riding !== thing) {
      // Set down beside it, a little above the ground.
      if (!pilot && ls.seatName === 'driver') tell(ls.riding, 0, 0, 0)
      const at = where(ls.riding)
      if (at && !opts?.keepEyePosition) { const off = step ?? offAt(ls.riding, at, ls.seatName); o.pose.x = off[0]; o.pose.y = off[1]; o.pose.z = off[2] }
    }
    const was = ls.riding
    if (was && was !== thing) {
      if ((was.controls ?? 'drive') === 'drive') { was.parked = true; was.strobes = false }
      setLamps(was, (was.controls ?? 'drive') === 'drive' ? [0, 0, 0, was.motor.front + 1] : undefined)
    }
    view(false, undefined, true)
    ls.riding = thing?.alive ? thing : null
    const satWas = ls.seatName
    ls.seatName = ls.riding ? (was === ls.riding ? opts?.seat ?? satWas : opts?.seat ?? 'driver') : 'driver'
    if (ls.riding) ls.company.sat(ls.riding)
    if (was !== ls.riding) {
      ls.left = !ls.riding && !o.world && satWas === 'driver' && was && (was.controls ?? 'drive') === 'drive' ? was : null
      ls.leftStill = 0
      ls.leftBrakeIn = 0
      ls.roadPulse = 0
      o.input.rumble?.(null)
      ls.clearEntryNotice?.(); ls.clearEntryNotice = undefined
      if (DEVICE === 'phone' && ls.riding) {
        const wantSubs = (ls.riding.hero?.subMeshes ?? []).filter((sub) => sub.slot !== 'rim').length
        if (wantSubs > 0) {
          const orig = origSkins.get(ls.riding.id)
          if (orig && (!orig.hero || orig.hero.subs.length < wantSubs)) ls.loadHero(ls.riding, orig)
        }
      }
    }
    if (ls.riding && (ls.riding.controls ?? 'drive') === 'drive') {
      ls.riding.parked = false
      ls.riding.strobes = false
    }
    ls.saidGo = NaN; ls.saidTurn = NaN; ls.saidRise = NaN; ls.saidBoost = -1
    pace.forget()
    const fovWas = was && !ls.riding && ls.telemetryNow ? cam.fovAdd + ls.boostFovPunch : 0
    resetDriveState()
    // Thrown out of a car at speed, the view comes in from its wide lens over a fifth of a second: at once, it was a cut (#1924).
    ls.fovLeft = fovWas
    if (fovWas) o.lens?.(fovWas, 0, 0, 0)
    // The world is told who rides what, and a body on foot is taken up or set down.
    if (was !== ls.riding || (ls.dismountSuppressed && !suppress)) {
      if (was?.ref) o.world?.ride(was.ref, false)
      // In a shared world the world says whether there is a seat (#410: two pages rode one kart). Got on at once as ever, and
      // set down again, told why, if the world says no: someone else has it, or it is gone, or the world has stopped.
      // (Alone, with no world to ask, nothing is asked and nothing is undone.)
      if (ls.riding?.ref && o.world && opts?.granted) confirmEntry(ls.riding, was !== ls.riding)
      else if (ls.riding?.ref && o.world) {
        const asked = ls.riding
        void Promise.resolve(o.world.ride(ls.riding.ref, true, ls.seatName)).then((said) => {
          const refused = said !== 'ok' && said !== 'unheard'
          // Counted only on the world's yes: an answer never heard leaves the ride standing, and the line to be shown again.
          if (said === 'ok' && opts?.byPlayer) confirmEntry(asked, ls.riding === asked && was !== asked)
          if (!refused || ls.riding !== asked) return
          mount(null)
          const name = asked.name || 'that'
          o.hud.notice(said === 'far' ? LAGS : said === 'fast' ? `You could not get into the ${name}. Try again when it stands still.` : said === 'full' ? `Someone else is driving the ${name}. Find another, or wait for them to get out.` : said === 'gone' ? `The ${name} is not there any more.` : 'The world has stopped for a moment. Try again soon.', 5000)
        })
      } else if (ls.riding && opts?.byPlayer) confirmEntry(ls.riding, was !== ls.riding)
      // Off: the seat's keys go first, and then the person is on their feet again (#367).
      if (!ls.riding) {
        ls.keepHeld = opts?.keepHeld ?? false
        ls.leave?.(); ls.leave = null
        ls.keepHeld = false
        if (!suppress && was && (was.controls ?? 'drive') === 'drive') {
          const pt = powertrainOf(was)
          o.audio?.sharedRadio?.(null, 0)
          o.audio?.radio?.('exit')
          if (pt === 'combustion' && satWas === 'driver') o.audio?.event('stop', 0.78, pt)
          o.audio?.event('exit', 0.65, pt)
        }
      } else if (was && (was.controls ?? 'drive') === 'drive' && (ls.riding.controls ?? 'drive') !== 'drive') {
        o.audio?.radio?.('exit')
      }
      if (suppress) {
        ls.dismountSuppressed = true
      } else if (ls.dismountSuppressed) {
        ls.dismountSuppressed = false
        if (!ls.riding) o.ridden?.(false, leftFrom, opts?.keepHeld)
      } else if (!was !== !ls.riding) {
        o.ridden?.(!!ls.riding, leftFrom, opts?.keepHeld)
      }
    }
    const at = ls.riding && where(ls.riding)
    const scheme = ls.riding && SCHEMES[ls.riding.controls ?? 'drive']
    const isDrive = scheme?.name === 'drive'
    const pilotCard = aircraft(ls.riding)
    if (ls.riding && at) {
      // The eye goes behind it, looking the way it faces and a little down (low & heroic for cars).
      ls.facing = Math.atan2(at.front[0], -at.front[2])
      if (isDrive) cam.sync(ls.facing, 0, true)
      o.pose.yaw = ls.facing
      o.pose.pitch = isDrive ? -0.072 : -0.22
      // Getting in by the door comes after the frame's own drive camera has run, and the frame is drawn from here: an eye
      // already at the car stays where it is and glides from there (#1924: one frame was drawn from the old body's head).
      if (isDrive && !was && Math.hypot(eyeWas.x - at.at[0] / M, eyeWas.y - at.at[1] / M, eyeWas.z - at.at[2] / M) < EYE_AT_CAR) {
        Object.assign(o.pose, eyeWas)
        cam.handOver(eyeWas)
      }
      if (isDrive && was !== ls.riding) {
        const mounted = ls.riding
        const pt = powertrainOf(mounted)
        if (pt !== 'scooter') o.audio?.radio?.('enter', { carId: mounted.id, ambient: !!mounted.ambient })
        o.audio?.event('door', 0.72, pt)
        if (ls.seatName === 'driver') setTimeout(() => { if (ls.riding === mounted) o.audio?.event('start', 0.85, pt) }, pt === 'scooter' ? 40 : 140)
        if (pt !== 'scooter') setTimeout(() => { if (ls.riding === mounted) o.audio?.event('seatbelt', 0.68, pt) }, 340)
      }
    }
    // The card says the keys: by touch the keys are there to be touched instead (on a phone it lay under Credits and Back).
    ls.refreshCard = () => {
      const g = (id: ActionId) => actions.glyph(id, 'keyboard')
      const seatRow: readonly (readonly [string, string])[] = offered() ? [[g('cameraView'), ls.inside ? `back to ${DRIVE_CAM_LABELS[ls.outside]}` : 'look from the seat']] : []
      if (ls.riding && scheme && ls.seatName !== 'driver') {
        o.hud.card(coarse.matches ? null : { title: ls.riding.name, note: ls.riding.facts, rows: [...(isDrive ? [[g('cameraDrive'), `camera · ${cam.label}`] as const] : []), ...seatRow, [g('lookBack'), 'look back'], ...(ls.company.wheelFree(ls.riding) ? [[g('vehicleAction'), 'take the wheel'] as const] : []), [g('vehicle'), 'get out']] })
        return
      }
      const extraRows: readonly (readonly [string, string])[] = isDrive ? [[g('sprint'), 'boost'], [g('cameraDrive'), `camera · ${cam.label}`], ...seatRow, [g('lookBack'), 'look back'], [g('headlights'), 'lights'], [g('horn'), 'horn'], [g('radio'), 'radio'], [g('vehicleAction'), 'repair']] : pilotCard ? [['J L', 'yaw left and right'], ...seatRow] : seatRow
      o.hud.card(ls.riding && scheme && !coarse.matches ? { title: ls.riding.name, note: ls.riding.facts, rows: [...scheme.lines.filter((l) => l.once !== 'leave').map((line) => [schemeShown(line), pilotCard && line.turn ? 'slide left and right' : line.does] as const), ...extraRows, ...scheme.lines.filter((l) => l.once === 'leave').map((line) => [schemeShown(line), line.does] as const)] } : null)
    }
    ls.refreshCard()
    // Riding is a mode of its own: the keys and the look are the thing's, and the keys that are pressed once are taken here.
    ls.keepHeld = !!ls.riding && (opts?.keepHeld ?? false)
    ls.leave?.()
    reach(null)
    ls.leave = scheme ? o.input.push({ name: 'mounted', solid: true, get keepHeld() { return ls.keepHeld }, key: (code, e) => { if (ls.seatName !== 'driver' && ls.company.key(code, !!e?.repeat)) return true; if (actions.matches('cameraView', code)) { if (!offered()) return true; view(!ls.inside); if (isDrive) { showCamToast(); ls.refreshCard?.() } return true } if (isDrive && actions.matches('cameraDrive', code)) { nextView(); return true } if (isDrive && actions.matches('headlights', code)) { if (!e?.repeat) cycleLights(); return true } if (isDrive && (actions.matches('radio', code) || actions.matches('radioNextTrack', code) || actions.matches('radioPrevTrack', code))) { if (o.audio?.radioKey?.(code, e)) return true; if (!e?.repeat) { if (actions.matches('radio', code)) o.audio?.radio?.('open'); else if (actions.matches('radioNextTrack', code)) o.audio?.radio?.('next'); else o.audio?.radio?.('prev') } return true } if (isDrive && flip.offered && actions.matches('vehicle', code)) return true; if (isDrive && actions.matches('vehicleAction', code)) { if (!e?.repeat) ls.repairByHand(); return true } if (isDrive && (actions.matches('lookBack', code) || actions.matches('horn', code))) return true; if (e?.repeat && actions.matches('vehicle', code)) return true; const line = scheme.lines.find((l) => l.once && (l.once === 'leave' ? actions.matches('vehicle', code) : l.once === 'roll' ? actions.matches('radio', code) : l.once === 'jump' ? actions.matches('jump', code) : schemeCodeOf(l.keys[0]) === code)); if (line) ls.once = line.once; return !!line } }) : null
    ls.keepHeld = false
    ls.once = undefined
    showButtons(scheme || null)
  }

  /** The world has given another seat of the car they sit in: over to it, without getting out. */
  const moveOver = (seat: Seat) => {
    const thing = ls.riding
    if (!thing || ls.seatName === seat) return
    if (ls.seatName === 'driver') {
      if (aircraft(thing)) fly(thing, 0, 0, 0, 0)
      else tell(thing, 0, 0, 0)
    }
    ls.seatName = seat
    ls.saidGo = NaN; ls.saidTurn = NaN; ls.saidRise = NaN; ls.saidBoost = -1
    ls.once = undefined
    pace.forget()
    if (ls.hornOn) { ls.hornOn = false; o.audio?.horn(false, powertrainOf(thing)) }
    // (The driver's own eye may not be offered where a passenger's is.)
    if (!offered() && ls.inside) view(false, undefined, true)
    if (seat === 'driver' && (thing.controls ?? 'drive') === 'drive') o.audio?.event('seatbelt', 0.68, powertrainOf(thing))
    ls.company.sat(thing)
    showButtons(ls.schemeNow)
    ls.refreshCard?.()
  }

  const setSeat = (enabled: boolean) => {
    const next = Boolean(enabled)
    if (next === ls.seatEnabled) return
    ls.seatEnabled = next
    if (ls.seat) ls.seat.hidden = !offered()
    const camBtn = buttons.querySelector<HTMLButtonElement>('.drive-util [data-act="cam"]')
    camBtn?.setAttribute('aria-label', offered() ? 'Next camera view, the seat among them' : 'Next camera view')
    if (!offered() && ls.inside) view(false, undefined, true)
    else if (!offered() && cam.mode === 'seat') cam.setMode(ls.outside)
    ls.refreshCard?.()
  }

  ls.setLamps = setLamps; ls.headlightLevel = headlightLevel; ls.cycleLights = cycleLights
  ls.follow = follow; ls.fetchKinds = fetchKinds; ls.keep = keep
  ls.offered = offered; ls.eyeOf = eyeOf; ls.view = view; ls.nextView = nextView
  ls.tell = (thing, go, turn, rise, once, boost, wetness) => {
    if (!aircraft(thing)) return tell(thing, go, turn, rise, once, boost, wetness)
    if (thing === ls.riding && ls.seatName === 'driver' && !suspended) fly(thing, rise, go, turn, yaw)
  }
  ls.tellPaced = tellPaced; ls.tellWrecked = tellWrecked; ls.rows = rows; ls.offAt = offAt
  ls.mount = mount; ls.setSeat = setSeat; ls.moveOver = moveOver
  ls.company = createLivingSeats(ls)

  ls.wrecks = createSculptedWrecks(ls)
  const heardApi = createLivingHeard(ls)
  const frameApi = createLivingFrame(ls)
  Object.assign(ls, heardApi, frameApi)

  return {
    things, struck, where, placeLocal: placeOf, mount, view, setSeat,
    get seatEnabled() { return ls.seatEnabled },
    carved: ls.isCarved,
    corners: (thing) => {
      const all: [number, number, number][] = []
      for (let i = 0; i < 8; i++) { const p = placeOf(thing, [i & 1 ? thing.size[0] : 0, i & 2 ? thing.size[1] : 0, i & 4 ? thing.size[2] : 0]); if (!p) return null; all.push(p) }
      return all
    },
    get riding() { return ls.riding },
    get seat() { return ls.riding ? ls.seatName : null },
    get driving() { return ls.riding && ls.seatName === 'driver' ? ls.riding : null },
    seats: (thing) => ls.company.seats(thing), company: (thing) => ls.company.company(thing), board: (thing, seat) => ls.company.board(thing, seat),
    get left() { return ls.left },
    get inside() { return ls.inside && !!ls.riding },
    tune,
    race,
    get telemetry() { return ls.telemetryNow },
    get driveCam() { return ls.telemetryNow ? cam : null },
    get drivingVisuals() { return ls.drivingVisualsNow },
    get cockpit() { return cabin.state },
    syncCockpitWindshield(view, aspect) {
      if (!ls.inside || !ls.riding || !ls.riding.alive || !isSculptedThing(ls.riding)) {
        syncCockpitWindshieldDamage(cabin, { inside: false })
        return
      }
      const riding = ls.riding
      const at = where(riding)
      const deform = dents.get(ls.dentId(riding, 0))
      const w0 = looks.get(riding)?.[0]
      const modelId = riding.husk?.id ?? riding.modelId
      const manifest = modelId ? getSculptedCarManifest(modelId) : null
      const paneGeometry = modelId ? (huskStreet()?.paneGeometryFor?.(modelId) ?? null) : null
      const boxBottom = at ? placeOf(riding, [riding.size[0] * 0.5, 0, riding.size[2] * 0.5]) : null
      syncCockpitWindshieldDamage(cabin, {
        inside: true,
        damage: {
          glassCrack: deform?.glassCrack ?? riding.durableDamage?.glassCrack ?? null,
          shatteredGlass: ((riding.shatteredGlass ?? 0) | (w0?.shatteredGlass ?? 0)) & 0x0f,
          detachedPanels: ((riding.detachedPanels ?? 0) | (riding.durableDamage?.detached_panels ?? 0)) & 0x3f,
          partMask: riding.partMask ?? w0?.heroPartMask,
          wrecked: Boolean(riding.state?.wrecked || riding.durableDamage?.wrecked),
        },
        view,
        aspect,
        pose: at
          ? {
              at: boxBottom ?? at.at,
              rot: at.rot,
              size: riding.size,
              manifest,
              paneGeometry,
              originMode: boxBottom ? 'bottom-center' : 'center',
            }
          : null,
        paneGeometry,
      })
    },
    get wheelDrive() { return ls.wheelDriveNow },
    touch,
    pieces: (thing) => {
      const list = looks.get(thing) ?? []
      const w0 = list[0]
      const body = o.piece(thing.id)
      const deform = ls.dents.get(ls.dentId(thing, 0))
      if (body && !w0 && deform && !body.deform) body.deform = deform
      const isStructCarved = carvedBodies.has(thing.id)
      const orig = isStructCarved ? origSkins.get(thing.id) : undefined
      const isSculpted = isSculptedThing(thing)
      let partMask: number | undefined = w0?.heroPartMask
      let shatteredGlass = w0?.shatteredGlass ?? 0
      if (isSculpted) {
        const masks = sculptedPoseMasks(thing, w0, deform, body?.deform)
        partMask = masks.partMask
        shatteredGlass = masks.shatteredGlass
      } else if (thing.detachedPanels) {
        const hidden = computeSculptedHiddenMask({
          partMask: w0?.heroPartMask ?? HERO_ALL_PARTS,
          detachedPanels: thing.detachedPanels,
          shatteredGlass: (thing.shatteredGlass ?? 0) | shatteredGlass,
        })
        partMask = hidden.partMask
        shatteredGlass = hidden.shatteredGlass
      }
      return {
        body,
        worn: list.map((w) => w.piece),
        ...(partMask !== undefined ? { partMask } : {}),
        ...(shatteredGlass ? { shatteredGlass } : {}),
        ...(w0?.heroPlanes?.length ? { planes: w0.heroPlanes } : {}),
        // Export coarseLive only for structural carves (not window-only shatters, which hide panes via v3 ranges on Early-Z solid).
        ...(isStructCarved && w0?.coarseLive ? {
          coarseLive: {
            ...w0.coarseLive,
            revision: w0.coarseLiveRev ?? (w0.piece.hero?.live?.revision ?? 1),
            ...(orig ? { pristine: orig.kinds, pristineSize: orig.coarseSize } : {}),
          },
        } : {}),
        ...(isStructCarved ? { carved: true } : {}),
        ...(isSculpted ? sculptedPoseDamageFields(thing, w0) : {}),
      }
    },
    look: (thing) => ({ body: o.piece(thing.id)?.cell ?? null, parts: (looks.get(thing) ?? []).map((w) => { const p = w.piece; return { pos: [...p.pos] as [number, number, number], rot: [...p.rot] as [number, number, number, number], cell: p.cell, size: w.size, low: w.low, per: w.per, cracks: p.cracks ? p.cracks.map((c) => (c ? ([...c] as [number, number, number]) : null)) : null } }) }),
    get rider() {
      const at = ls.riding && where(ls.riding)
      if (!ls.riding || !at) return null
      // On the seat where the body is now (its middle of mass is where the core found it, not the box's middle, #333).
      const hs = huskStreet()
      const model = ls.riding.modelId ?? ls.riding.husk?.id, room = cabinOf(ls.riding)
      const cabin = (model && room && hs?.driverCabinFor?.(model, ls.riding.size, room)) || ls.riding.cabin
      const passenger = ls.seatName !== 'driver', by = passenger ? ls.company.from(ls.riding, ls.seatName) : [0, 0, 0]
      const wheelSeat: readonly [number, number, number] = cabin
        ? cabin.seat
        : ls.company.seats(ls.riding).length > 1 ? ls.company.seats(ls.riding)[0].at : ls.riding.seats?.[0] ?? [ls.riding.size[0] / 2, Math.max(0, ls.riding.size[1] / 2 - 3), ls.riding.size[2] / 2]
      // (Where the car's own mesh has that seat, which is where the way in through its door ends.)
      const place = ls.seatName !== 'driver' && model ? hs?.seatPlacesFor?.(model, ls.riding.size)?.[ls.seatName] : undefined
      const localSeat: readonly [number, number, number] = place ?? [wheelSeat[0] + by[0], wheelSeat[1] + by[1], wheelSeat[2] + by[2]]
      const placed = placeOf(ls.riding, localSeat)
      const seat0 = ls.riding.seat ?? [0, -3, 0], fallbackOff = placed ? null : turned(at.rot, [seat0[0] + by[0], seat0[1] + by[1], seat0[2] + by[2]])
      const worldAt: [number, number, number] = placed ?? [at.at[0] + fallbackOff![0], at.at[1] + fallbackOff![1], at.at[2] + fallbackOff![2]]
      let steeringGrip: { readonly left: [number, number, number]; readonly right: [number, number, number] } | undefined
      if (model && !passenger && hs?.steeringGripLocalFor) {
        const localGrips = hs.steeringGripLocalFor(model, ls.riding.size, ls.wheelDriveNow?.steer ?? 0)
        if (localGrips) {
          const left = placeOf(ls.riding, localGrips.left)
          const right = placeOf(ls.riding, localGrips.right)
          if (left && right) steeringGrip = { left, right }
        }
      }
      const lf = FRONTS[ls.riding.motor.front] ?? FRONTS[0]
      return {
        at: worldAt,
        yaw: Math.atan2(at.front[0], -at.front[2]),
        localYaw: Math.atan2(lf[0], -lf[2]),
        frame: [...at.rot] as [number, number, number, number],
        enclosed: cabin?.enclosed ?? false,
        ...(passenger ? { passenger } : {}),
        ...(cabin?.enclosed ? { cabinHeight: +(cabin.ceilY - cabin.floorY).toFixed(2), cabinHalfW: cabin.halfW, cabinFloorOffset: +(cabin.floorY - localSeat[1]).toFixed(2) } : {}),
        ...(steeringGrip ? { steeringGrip } : {}),
      }
    },
    get near() { return ls.near },
    spawn: (asked) => new Promise((done) => {
      // A car record is packed without what the car weighs, and an older one without its traits (#2017).
      const motor = withCurb(asked.motor, asked.modelId ?? asked.husk?.id), making = motor === asked.motor ? asked : { ...asked, motor }
      // Every seat its model has is in the record, for the world to say who sits where: a rear pair too, behind two front seats, where the model has rear doors. (Eight at most: a bus has more.)
      const model = making.modelId ?? making.husk?.id, seated = o.world ? recordSeats({ scheme: making.controls ?? 'drive', seats: making.seats, size: making.size, motor: making.motor }, !!(model && getSculptedCarManifest(model)?.rig?.doorNodes?.rl)) : undefined
      if (o.world && making.spots) {
        // The valet of a shared world brings it (#2447, rules/valet.ts): it answers where it stands, or why it does not come.
        const { world } = o, ref = `valet-${Math.random().toString(36).slice(2, 10).padEnd(8, '0')}`, husk = making.husk ? huskControlsOf(making.husk) : null
        const none = (refused: string) => { clearTimeout(timeout); if (hoped.delete(ref)) done({ ...making, id: 0, alive: false, refused }) }
        const timeout = setTimeout(none, 10_000, 'Valet took too long. Try again.')
        hoped.set(ref, (thing) => { clearTimeout(timeout); done(thing) })
        const controls: Controls = {
          scheme: 'drive', motor: { ...making.motor, wheels: undefined },
          ...(seated ? { seats: seated, size: making.size } : {}),
          ...(making.eye ? { eye: making.eye } : {}), ...(making.bare ? { bare: { ...making.bare, seats: making.bare.seats.slice(0, 8) } } : {}),
          ...(husk ? { husk } : {}), ...(making.powertrain ? { powertrain: making.powertrain } : {}),
          ...(making.motor.wheels === BRONZE_WHEELS ? { rims: 'bronze' } : {}),
        }
        void world.valet({ id: ref, name: making.name, size: making.size, cells: rows({ ...making, low: [0, 0, 0] }), controls, spots: making.spots.map((s) => [s.x, s.y, s.z, +s.heading.toFixed(4)]) })
          .then((why) => { if (why) none(why) })
        return
      }
      if (o.world) {
        // In a shared world it is made as any thing is, its record and its cells together, and its controls with them: the world brings it to life.
        const ref = `${making.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24) || 'thing'}-${Math.random().toString(36).slice(2, 8)}`, r = rows(making)
        hoped.set(ref, done)
        const timeout = setTimeout(() => { none() }, 10_000)
        const none = () => { if (!hoped.delete(ref)) return; clearTimeout(timeout); done({ ...making, id: 0, alive: false }) }
        // Its look's cells are kept by the world first, and its record says where they are: a car's are megabytes, its record a few hundred bytes.
        const world = o.world
        const fineReady: Promise<readonly Fine[]> = making.fine
          ? Promise.resolve(making.fine)
          : making.finePending
            ? Promise.race([
              making.finePending.catch(() => []),
              new Promise<Fine[]>((r) => setTimeout(() => r([]), 8_000)),
            ])
            : Promise.resolve([])
        let firstFine: Fine | undefined
        void fineReady.then((fineList) => {
          firstFine = fineList[0]
          // Skip uploading the interior voxel skin when the hero car carries a modular `cockpit` sub-mesh (#929, #1151).
          const hasCockpitSub = Boolean(making.hero?.subMeshes?.some((sub) => sub.slot === 'cockpit'))
          const uploadList = hasCockpitSub ? fineList.filter((f, i) => !(i > 0 && f.per > 4)) : fineList
          return Promise.all(uploadList.map((f) => keep(f).catch(() => null)))
        }).then((kept) => {
          if (!hoped.has(ref)) return
          const fine = kept.filter((f): f is FineKept => f !== null)
          const heroInput = making.hero
            ? {
              ...making.hero,
              ...(!making.hero.restBox && firstFine ? { restBox: { size: [...firstFine.size] as [number, number, number], per: firstFine.per, low: [...firstFine.low] as [number, number, number] } } : {}),
              ...(making.hero.finePer === undefined && firstFine ? { finePer: firstFine.per } : {}),
              ...(making.hero.fineLow === undefined && firstFine ? { fineLow: firstFine.low } : {}),
            }
            : undefined
          const hero = heroInput ? heroControlsOf(heroInput) ?? undefined : undefined
          const husk = making.husk ? huskControlsOf(making.husk) ?? undefined : undefined
          const controls: Controls = {
            scheme: making.controls ?? 'drive',
            motor: making.motor,
            ...(seated ? { seats: seated, size: making.size } : {}),
            ...(making.eye ? { eye: making.eye } : {}),
            ...(making.bare ? { bare: making.bare } : {}),
            ...(fine.length ? { fine } : {}),
            ...(hero ? { hero } : {}),
            ...(husk ? { husk } : {}),
            ...(making.powertrain ? { powertrain: making.powertrain } : {}),
            ...(making.plate === null ? { plate: null } : {}),
          }
          void world.ask({ edit: [1, r.length / 5, ...r], release: [making.low[0] - 2, making.low[1] + 1, making.low[2]], thing: { id: ref, name: making.name, wish: '', at: [making.low[0] + (making.size[0] >> 1), making.low[1], making.low[2] + (making.size[2] >> 1)], size: making.size, facing: 'east', controls } }).then((taken) => { if (!taken) none() }, () => none())
        }, () => none())
        return
      }
      waiting.push({ making, done })
      o.send({ spawn: { cells: making.cells, size: making.size, low: making.low, take: making.take, motor: numbers(making.motor), ...(aircraft(making) ? { rotorcraft: true } : {}), ...(making.motor.mass ? { mass: making.motor.mass } : {}) } })
    }),
    drive: tell,
    blasted(thing, at, radius) { if (o.world) return; o.send({ blasted: { id: thing.id, at: [at[0], at[1], at[2]], radius } }); o.wake() },
    kick(thing, speed) { if (o.world) return; o.send({ kick: { id: thing.id, speed: [speed[0], speed[1], speed[2]] } }); o.wake() },
    pilot(thing, line, offset, speed, follow) {
      if (o.world || !thing.alive) return false
      if (thing === ls.left) ls.left = null
      o.send({ pilot: { id: thing.id, ...(line ? { line } : {}), offset, speed: Math.max(0, speed), ...(follow !== undefined ? { follow: follow ? { lead: follow.lead.id, gap: follow.gap } : null } : {}) } })
      o.wake()
      return true
    },
    unpilot(thing) { if (o.world) return; o.send({ pilot: { id: thing.id, offset: 0, speed: -1 } }); o.wake() },
    driverDoor: (thing) => {
      if (thing.husk) return huskStreet()?.driverDoorFor?.(thing.husk.id, thing.size)
      return undefined
    },
    heroStatus: (thing) => {
      // Restored vehicles can carry a secondary HSK1 reference beside a
      // mounted hero. Only a coarse-only Factory car waits on the street pack.
      if (thing.husk && thing.coarseMesh && !thing.hero) {
        const hs = huskStreet(), error = hs?.packError?.(thing.husk.id)
        if (error) return { status: 'failed', error }
        if (hs && hs.knowsModel && !hs.knowsModel(thing.husk.id)) return { status: 'failed', error: 'pack not configured' }
        return { status: hs?.hasFullPackReady?.(thing.husk.id, true) ? 'ready' : 'loading' }
      }
      return heroStatus.get(thing) ?? { status: thing.hero ? 'waiting for fine skin' : 'legacy' }
    },
    arrivals: { worn: arrivalsWorn, kits: kitStats, get occupancy() { return null } },
    vanish(thing, opts) {
      if (o.world || !things.includes(thing)) return
      if (ls.riding === thing) mount(null, aircraft(thing) ? { ...opts, keepEyePosition: true } : opts)
      if (ls.left === thing) ls.left = null
      o.send({ vanish: thing.id })
      thing.alive = false
      things.splice(things.indexOf(thing), 1)
      ls.unwear(thing)
      thing.fine = undefined
      thing.finePending = undefined
      if (ls.near === thing) { ls.near = null; reach(null) }
      o.piece(thing.id)?.destroy()
      o.dropped?.(thing.id)
      smolderingWrecks.delete(thing.id)
      ls.maybePruneOrigSkin(thing.id)
    },
    place: placeThing,
    ...heardApi,
    ...frameApi,
    forget() {
      if (aircraft(ls.riding)) mount(null, { keepEyePosition: true })
      rotor?.forget()
      flip.reset()
      heardApi.forget()
    },
    frame(dt) {
      if (rotor) pilotFrame(dt)
      flip.frame(dt)
      // A refused exit still owns the view this frame.
      return frameApi.frame(dt) || aircraft(ls.riding)
    },
  }
}

/** Cell kind from material and optional palette index (same bit layout as core/src/kinds.rs). */
const kind = (material: number, colour = 0) => material | (colour << 8)
