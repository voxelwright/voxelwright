// Living vehicles/creatures setup, ground contact shades, 3D wheel vehicle feed,
// ground height queries, and loose body count extracted from `engine/page/main.ts`.
import { ON as BAY_ON, holds } from '../../../../../engine/page/bay.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import { flightPilot } from '../flight/pilot.ts'
import { appendDeckOccluder, appendPieceOccluders } from '../../../../../engine/page/camera-occluders.ts'
import type { Deck } from '../../../../../engine/page/decks.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { DrivingVfxPass } from '../../../../../engine/page/driving-vfx.ts'
import type { FroxelFogPass } from '../../../../../engine/page/froxel-fog.ts'
import type { GpuParticles } from '../../../../../engine/page/gpu-particles.ts'
import type { ShallowWaterWakes } from '../../../../../engine/page/water.ts'
import type { GaragesFeature } from '../features/garages.ts'
import type { PoliceFeature } from '../features/police.ts'
import type { RacingMixFeature } from '../../../../../engine/page/features/racing-mix.ts'
import type { RacingFeature } from '../../../../../engine/page/features/racing.ts'
import type { TireRubberFeature } from '../../../../../engine/page/features/tire-rubber.ts'
import type { thing as thingFn } from '../../../../../engine/page/fine.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import { loadExperimentalDriverCam } from '../../../../../engine/page/hud-shell.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { introPlant as introPlantFn } from '../intro/plant.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Thing, LivingOptions } from '../../../../../engine/page/living.ts'
import type { Marcher } from '../../../../../engine/page/march.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import type {
  Puffs,
  engineOut as engineOutFn,
  engineVent as engineVentFn,
  engineVentRest as engineVentRestFn,
} from '../../../../../engine/page/puffs.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { QuickRadioTuner } from '../../../../../engine/page/radio-tuner.ts'
import type { RefitPiece, refitLook as refitLookFn } from '../../../../../engine/page/refit-look.ts'
import type { ProviderId } from '../../../../../engine/page/sound/radio.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { Stunts, stunts as stuntsFn } from '../../../../../engine/page/stunts.ts'
import type { Things } from '../../../../../engine/page/things.ts'
import type { Born } from '../../../../../engine/page/told.ts'
import type { Tracks } from '../../../../../engine/page/tracks.ts'
import { createCarRadio } from '../../../../../engine/page/sound/car-radio.ts'
import { resolveEngineOut, resolveEngineVent } from '../../../../../engine/page/vent-face.ts'
import type { drawsWheels as drawsWheelsFn, rollsOnCarWheels as rollsOnCarWheelsFn } from '../../../../../engine/page/wheel-carve.ts'
import type { WheelVehicle } from '../../../../../engine/page/wheels.ts'
import { computeShadeWheels, shadeSlopeFromQuat, type Shade } from '../../../../../engine/page/under.ts'
import { fleetKnowledge } from './fleet-car.ts'
import { meshFleet } from '../../../../../engine/page/valet-models.ts'
import { splash } from './water-splash.ts'
import { M, type Core, type Went } from '../../../../../engine/page/main/types.ts'

export type ShadeEntry = Shade

export interface PlayerSirenInfo {
  readonly at: readonly [number, number, number]
  readonly intensity: number
  readonly yelp: boolean
}

export interface LivingWiringDeps {
  readonly query: URLSearchParams
  readonly getInner: () => object
  readonly lay: (edit: Edit) => number
  readonly core: Pick<Core, 'world_kind' | 'world_clear_way' | 'ground_at' | 'top_at' | 'world_under' | 'world_road_top'>
  readonly mover: { postMessage(ask: Ask): void }
  readonly far: Link | null
  readonly controls: Input
  readonly over: Hud
  readonly pose: Pose
  readonly march: Pick<Marcher, 'rain' | 'day'>
  readonly getMe: () => Me
  readonly moving: Map<number, Piece>
  readonly went: WeakMap<Piece, Went>
  readonly wheelsOff: ReadonlyMap<number, number>
  readonly lookFaces: WeakMap<Uint16Array, Map<string, Born>>
  readonly smoothing: Map<Born, Piece[]>
  readonly smoothen: (
    kinds: Uint16Array,
    size: readonly [number, number, number],
    born: Born,
    timeoutMs?: number,
    surface?: Uint32Array,
    onDrop?: () => void,
  ) => void
  readonly refitNow: boolean
  readonly falling: Pick<Pieces, 'add' | 'refit'>
  readonly smoke: Puffs
  readonly debris: Crumbs
  readonly roadTracks: Tracks
  readonly tireRubber: TireRubberFeature
  readonly racingMix: RacingMixFeature
  readonly hue: (kind: number) => ArrayLike<number>
  readonly wake: () => void
  readonly worldPace: () => number
  readonly setDriveLens: (fovAdd: number, rollAdd: number, energy: number, driftBlur: number) => void
  readonly setPlayerSiren: (info: PlayerSirenInfo | null) => void
  readonly openRadioPicker: (tab?: ProviderId) => void
  readonly quickTuner?: QuickRadioTuner | null
  readonly setRadioDriving?: (on: boolean) => void
  readonly isBeforeGarageDoor: (xM: number, zM: number, reach?: number, width?: number) => boolean
  readonly getMade: () => Things
  readonly getStreetLife: () => Street | null
  readonly getPolice: () => PoliceFeature | null
  readonly getGarages: () => GaragesFeature | null
  readonly getRacing: () => RacingFeature | null
  readonly getEars: () => ReturnType<typeof rawHearingFn> | null
  readonly living: (options: LivingOptions & { rotorcraft?: ReturnType<typeof flightPilot> }) => Living
  readonly stunts: typeof stuntsFn
  readonly thing: typeof thingFn
  readonly refitLook: typeof refitLookFn
  readonly drawsWheels: typeof drawsWheelsFn
  readonly rollsOnCarWheels: typeof rollsOnCarWheelsFn
  readonly engineVent: typeof engineVentFn
  readonly engineVentRest: typeof engineVentRestFn
  readonly engineOut: typeof engineOutFn
  readonly introPlant: typeof introPlantFn
  /** Optional physical car-entry hook (#1279): returns true when an animated entry sequence owns mounting `thing`. */
  readonly onEnterThing?: (thing: Thing) => boolean
  readonly onExitThing?: (thing: Thing) => boolean
  /** The same for a passenger, through the door of their own seat (#2447). */
  readonly onEnterSeat?: LivingOptions['onEnterSeat']
  readonly onLostSeat?: LivingOptions['onLostSeat']
  readonly onLeaveSeat?: LivingOptions['onLeaveSeat']
  readonly exitWaits?: (thing: Thing, now: boolean) => 'brake' | 'coast' | false
  readonly exitDropped?: () => void
  /** Suppresses the enter-vehicle prompt while an entry sequence is already underway (#1279). */
  readonly suppressEnter?: () => boolean
  /** Live intro state reader used to silence stunt popups during the opening chase. */
  readonly getIntro?: () => { readonly state?: string; readonly scene?: string | null } | null
  /** Optional lazy V4 driving VFX & rooster-tail emitters (#1567). */
  readonly getDrivingVfx?: () => DrivingVfxPass | null
  readonly ensureDrivingVfx?: () => void
  readonly getRoosterParticles?: () => GpuParticles | null
  readonly ensureRoosterParticles?: () => void
  readonly getShallowWaterWakes?: () => ShallowWaterWakes | null
  readonly ensureShallowWaterWakes?: () => Promise<void> | void
  readonly getDebrisParticles?: () => GpuParticles | null
  readonly ensureDebrisParticles?: () => Promise<void> | void
  readonly getFroxelFog?: () => FroxelFogPass | null
}

export interface LivingWiringController {
  readonly alive: Living
  /** A scripted ride can start before the first walking body exists. */
  exitOnFoot(): void
  readonly stuntHud: Stunts
  readonly shades: () => ShadeEntry[]
  readonly wheelVehicles: () => WheelVehicle[]
  readonly groundUnder: (x: number, y: number, z: number) => number
  readonly loose: () => number
  /** The driven car goes into the Bay at `at` (cells), `strength` 0 to 1 (#2362). */
  readonly waterEntry: (at: readonly [number, number, number], strength: number) => void
}

/**
 * Wires the live `living` vehicle/creature system, stunt HUD, ground contact shadows,
 * 3D wheel vehicle feed, and ground-under / loose-body helpers.
 */
export function createLivingWiring(deps: LivingWiringDeps): LivingWiringController {
  const {
    query,
    core,
    mover,
    far,
    controls,
    over,
    pose,
    march,
    getMe,
    moving,
    wheelsOff,
    lookFaces,
    smoothing,
    smoothen,
    refitNow,
    falling,
    smoke,
    debris,
    roadTracks,
    tireRubber,
    racingMix,
    hue,
    wake,
    worldPace,
    setDriveLens,
    setPlayerSiren,
    openRadioPicker,
    isBeforeGarageDoor,
    getMade,
    getStreetLife,
    getPolice,
    getGarages,
    getRacing,
    getEars,
    living,
    stunts,
    thing,
    refitLook,
    drawsWheels, rollsOnCarWheels,
    introPlant,
    onEnterThing,
    suppressEnter,
    getDrivingVfx,
    ensureDrivingVfx,
    getRoosterParticles,
    ensureRoosterParticles,
    getShallowWaterWakes,
    ensureShallowWaterWakes,
    getDebrisParticles,
    ensureDebrisParticles,
    getFroxelFog,
  } = deps

  /** Whether the person was on foot when they got on what they ride: they are set down on foot again. */
  let walkAfterRide = false
  const takenStreetCars = new WeakSet<Thing>()

  /** The top of what is under a place, looked for down from `y` (cells): a kerb, a roof, a bridge as well as the ground. */
  const groundUnder = (x: number, y: number, z: number): number => {
    const ix = Math.floor(x), iz = Math.floor(z), iy = Math.floor(y)
    if (core.world_under) {
      const hit = core.world_under(ix, iy, iz, 40)
      if (hit !== -2147483648) return core.world_road_top?.(x, z, hit) ?? hit
      return core.ground_at(Math.round(x), Math.round(z))
    }
    for (let at = iy, end = at - 40; at > end; at--) if (core.world_kind(ix, at, iz)) return at + 1
    return core.ground_at(Math.round(x), Math.round(z))
  }

  const carRadio = far ? createCarRadio(far, () => getEars()?.radio) : null
  const camDeckScratch: Deck[] = []
  const alive: Living = living({
    rotorcraft: BAY_ON && !far && core.world_under ? flightPilot({
      world_kind: core.world_kind,
      world_under: core.world_under,
      loaded: (x0, z0, x1, z1) => holds(deps.getInner(), x0, z0, x1, z1, 1),
    }, deps.lay, making => alive.spawn(making), pose) : undefined,
    body: () => { const f = getMe().feet; return f ? [f.at[0], f.at[1] + 10, f.at[2]] : null },
    person: (id) => id !== 0 && id === getMe().id,
    onEnter: onEnterThing,
    onExit: (thing) => walkAfterRide && Boolean(deps.onExitThing?.(thing)),
    onEnterSeat: deps.onEnterSeat,
    onLostSeat: deps.onLostSeat,
    onLeaveSeat: (thing, seat) => walkAfterRide && Boolean(deps.onLeaveSeat?.(thing, seat)),
    exitWaits: (thing, now) => walkAfterRide && (deps.exitWaits?.(thing, now) ?? false),
    exitDropped: () => deps.exitDropped?.(),
    suppressEnter,
    kind: (x, y, z) => core.world_kind(x, y, z),
    clearWay: (hx, hy, hz, ox, oy, oz) => {
      const fn = core.world_clear_way
      return fn ? fn(hx, hy, hz, ox, oy, oz) : -1
    },
    cameraOccluders: (x, y, z, reach, out, start, ignoreId) => {
      let n = start
      const street = getStreetLife()
      if (street) {
        const count = street.decks(x, z, reach, camDeckScratch)
        for (let i = 0; i < count; i++) {
          const d = camDeckScratch[i]
          if (Math.abs(d.at[1] - y) > reach + 60) continue
          n = appendDeckOccluder(d, out, n)
        }
      }
      const meId = getMe().id
      const liveThings = alive.things
      for (const [id, piece] of moving) {
        if (id === ignoreId || id === meId || piece.ghost) continue
        let isLiving = false
        for (let i = 0; i < liveThings.length; i++) {
          if (liveThings[i].id === id) { isLiving = true; break }
        }
        if (isLiving) continue
        const s = piece.born.size, scale = piece.cell || 1
        const rad = Math.hypot(s[0], s[1], s[2]) * 0.5 * scale
        const dx = piece.pos[0] - x, dy = piece.pos[1] - y, dz = piece.pos[2] - z
        const bound = reach + rad
        if (dx * dx + dy * dy + dz * dz > bound * bound) continue
        n = appendPieceOccluders(piece, out, n)
      }
      return n
    },
    send: (ask) => { if (!far) mover.postMessage(ask) },
    wake,
    piece: (id) => moving.get(id),
    reported: piece => deps.went.get(piece),
    look: (kinds, size, opts) => {
      if (opts?.meshOnly) {
        const piece = falling.add({
          id: 0, cells: 0, low: [0, 0, 0], size: [size[0], size[1], size[2]], com: [0, 0, 0],
          faces: new Uint32Array(0),
        })
        piece.meshDrawn = true
        return piece
      }
      const key = size.join()
      let by = lookFaces.get(kinds); if (!by) lookFaces.set(kinds, by = new Map())
      let born = by.get(key)
      if (!born) {
        // When wheel-well carving creates a new array from a street car's uncarved cells, reuse the pre-built smooth
        // Born immediately (avoiding a 20-100ms main-thread `thing()` stall on crash/wake) and refit once the worker finishes.
        const pre = opts?.fallback ? lookFaces.get(opts.fallback)?.get(key) : undefined
        if (pre) {
          born = { ...pre, com: [...pre.com], low: [...pre.low] }
          by.set(key, born)
          if (opts?.smooth !== false) smoothen(kinds, size, born, 15_000, opts?.surface)
        } else {
          born = thing(kinds, size)
          by.set(key, born)
          if (!born.smooth && opts?.smooth !== false) smoothen(kinds, size, born, 15_000, opts?.surface)
        }
      }
      const piece = falling.add({ ...born, com: [...born.com], low: [...born.low] })
      if (opts?.smooth !== false) piece.skin = kinds
      smoothing.get(born)?.push(piece)
      return piece
    },
    // A damaged look's faces come from the smoother; the piece keeps its own until then (refit-look.ts, #704).
    refitLook: (piece, kinds, size, surface) => {
      refitLook(piece, kinds, size, surface, {
        cached: (k, sz) => lookFaces.get(k)?.get(sz.join()),
        refit: (p, faces, smooth) => falling.refit(p as Piece, faces, smooth),
        thing,
        smoothen: (k, sz, born, surf, onDrop) => { smoothen(k, sz, born, 15_000, surf, onDrop); const waiting = smoothing.get(born); return waiting ? { waiting: waiting as RefitPiece[] } : null },
        now: refitNow,
      })
    },
    input: controls, hud: over, pose,
    ground: (x, z) => core.ground_at(Math.round(x * M), Math.round(z * M)) / M,
    world: far, made: getMade, fleetOf: far ? fleetKnowledge(meshFleet) : undefined,
    ridden: (on, eye, keepHeld) => {
      if (on) {
        const me = getMe()
        walkAfterRide = me.on
        if (walkAfterRide) me.walk(false, false, undefined, keepHeld)
        const r = alive.riding
        const stolen = r ? getStreetLife()?.carOf(r) : null
        if (r && stolen && !takenStreetCars.has(r)) {
          takenStreetCars.add(r)
          const w = alive.where(r)
          if (w) getPolice()?.reportCrime('carjack', [w.at[0], w.at[1], w.at[2]], { policeWitness: stolen.emergency === 'police' })
        }
      } else if (walkAfterRide) {
        walkAfterRide = false
        getMe().walk(true, false, eye, keepHeld)
      }
    },
    dropped: (id) => moving.delete(id),
    // Off by default; enabled via Settings -> Controls -> Experimental (`vw.experimentalDriverCam.v1`) or `?seat=1` (`?seat=0` forces off).
    seat: query.get('seat') === '0' ? false : query.get('seat') === '1' ? true : loadExperimentalDriverCam(),
    lens: (fovAdd, rollAdd, energy, driftBlur = 0) => setDriveLens(fovAdd, rollAdd, energy, driftBlur),
    rate: worldPace,
    fx: {
      smoke: (at, vel, intensity, colour) => smoke.tireSmoke(at, vel, intensity, colour),
      exhaust: (at, dir, pop, boost) => {
        smoke.exhaust(at, dir, pop, boost)
        if (pop || boost) {
          const dvfx = getDrivingVfx?.()
          if (!dvfx) ensureDrivingVfx?.()
          else if (pop) dvfx.triggerBackfire(at, dir, 1.0)
        }
      },
      roosterTail: (at, carVel, rightAxis, speedKmh, rainWet) => {
        const rp = getRoosterParticles?.()
        if (!rp) { ensureRoosterParticles?.() }
        else { rp.emitRoosterTail(at, carVel, rightAxis, speedKmh, rainWet, Math.max(0, 1 - march.day)) }
        // #1568: Emit interactive shallow-water tire puddle splash wave & mist energy on wet roads (Desktop/High only; pipelines gates phone/min/off).
        if (rainWet > 0.05) {
          const sw = getShallowWaterWakes?.()
          if (sw) {
            sw.addTirePuddleSplash(at[0], at[1], at[2], carVel[0], carVel[2], rainWet)
          } else {
            const ax = at[0], ay = at[1], az = at[2], vx = carVel[0], vz = carVel[2]
            const p = ensureShallowWaterWakes?.()
            if (p) void p.then(() => { getShallowWaterWakes?.()?.addTirePuddleSplash(ax, ay, az, vx, vz, rainWet) })
          }
        }
      },
      driftWake: (at, vel, intensity) => {
        getFroxelFog?.()?.pushDriftSmokeWake(at, vel, 22, intensity)
      },
      track: (wheel, at, strength, colour) => roadTracks.mark(wheel, [at[0], groundUnder(at[0], at[1] + 6, at[2]), at[2]], strength, colour),
      lift: (wheel) => roadTracks.lift(wheel),
      rubber: (wheel, at, slip) => tireRubber.lay(wheel, [at[0], groundUnder(at[0], at[1] + 6, at[2]), at[2]], slip),
      rubberLift: (wheel) => tireRubber.lift(wheel),
      sparks: (at, strength) => { debris.spark(at, Math.round(8 + strength * 14), { speed: 65 + strength * 55, lasts: 0.45 + strength * 0.2, size: 0.16 + strength * 0.05 }); smoke.glint(at, 4.5 + strength * 5.5) },
      // A hard crash (#37, #62): road dust, tight wreck cluster of painted body chips, dark bumper trim pieces, and glinting glass shards near the impact.
      crash: (at, strength, kind, glass, panel) => {
        racingMix.crash(strength)
        getRacing()?.crash(strength)
        const c = hue(kind)
        smoke.crash(at, strength)
        if (panel) debris.dust(at, kind, Math.round(6 + strength * 6), [c[0], c[1], c[2]], panel)
        else debris.burst(at, 1.1, Math.round(2 + strength * 2), [c[0] * 0.92, c[1] * 0.92, c[2] * 0.92], 0.26, 15, 0.08 + strength * 0.06, true)
        debris.burst(at, 1.1, Math.round(1 + strength * 2), [0.06, 0.06, 0.07], 0.30, 15, 0.07 + strength * 0.05, true)
        if (glass) debris.burst([at[0], at[1] + 0.8, at[2]], 1.0, Math.round(2 + strength * 3), [0.48, 0.55, 0.60], 0.20, 14, 0.09 + strength * 0.06, true)
      },
      shatterGlass: (at, strength) => {
        debris.burst(at, 1.4, Math.round(14 + strength * 18), [0.16, 0.21, 0.24], 0.11, 2.2, 0.48 + strength * 0.25, true)
        const dp = getDebrisParticles?.()
        const gx = at[0], gy = at[1], gz = at[2]
        const cnt = Math.round(32 + strength * 48)
        if (dp) {
          dp.emitShardBurst({ center: [gx, gy, gz], radius: 5, count: cnt, material: 'glass', speed: 44 }, 0)
        } else {
          const p = ensureDebrisParticles?.()
          if (p) void p.then(() => { getDebrisParticles?.()?.emitShardBurst({ center: [gx, gy, gz], radius: 5, count: cnt, material: 'glass', speed: 44 }, 0) })
        }
      },
      engine: (at, level, dt, source, outDir) => {
        if (!Number.isFinite(at[0]) || !Number.isFinite(at[1]) || !Number.isFinite(at[2]) || !Number.isFinite(level) || level < 0.25 || !(dt > 0)) return
        // (A car coming into a garage, and held in its bay while it is mended, lets off no steam: none hangs over the
        // mechanic at its nose, nor drifts after it through the door.)
        const garagesFeat = getGarages()
        if (garagesFeat && (['arriving', 'repair'].includes(garagesFeat.phase) || isBeforeGarageDoor(at[0] / M, at[2] / M, 20, 14))) return
        if (!source) {
          smoke.engine(at, level, dt, outDir)
          return
        }
        const resolved = resolveEngineVent(source, at, source.texOffset ?? [0, 0, 0])
        if (!resolved) return
        const hero = source.hero
        const thermal = hero ? {
          field: hero.skin.heat,
          mirror: hero.lod1?.heat,
          rest: resolved.rest,
          bodyLength: Math.max(hero.skin.heat.restSize[0], hero.skin.heat.restSize[2]),
        } : undefined
        smoke.engine(resolved.world, level, dt, resolveEngineOut(source), thermal, source)
      },
      rain: () => march.rain,
      day: () => march.day,
      surface: (x, z) => core.top_at(x, z) & 15,
    },
    audio: {
      drive: (v) => getEars()?.drive(v),
      event: (kind, force, powertrain) => getEars()?.carEvent(kind, force, powertrain),
      horn: (on, powertrain) => getEars()?.horn(on, powertrain),
      siren: (info) => {
        setPlayerSiren(info)
        const ears = getEars()
        ears?.policeSiren(info, 'player')
      },
      radio: (action, car) => {
        const ears = getEars()
        if (action === 'cycle') ears?.radio.cycle(1)
        else if (action === 'next') void ears?.radio.nextTrack()
        else if (action === 'prev') void ears?.radio.prevTrack()
        else if (action === 'open') openRadioPicker()
        else {
          const entering = action === 'enter'
          deps.setRadioDriving?.(entering)
          ears?.radio.setDriving(entering, car)
        }
      },
      sharedRadio: carRadio ? (car, dt) => { if (car) carRadio.frame(car.id, car.driving, car.others, dt); else carRadio.stop() } : undefined,
      radioKey: deps.quickTuner ? (code, e) => deps.quickTuner!.handleKeyDown(code, e) : undefined,
      bindRadioButton: deps.quickTuner
        ? (el) => deps.quickTuner!.bindOctagon(el, { compact: true }).dispose
        : undefined,
    },
  })

  // Keep scoring off through the move from Bay 2 to North Beach, which can look like a jump.
  const stuntHud = stunts({
    alive,
    hud: over,
    sound: () => getEars()?.voice ?? null,
    quiet: () => {
      const intro = deps.getIntro?.(), s = intro?.state
      return !introPlant('stunts') && (s === 'pursuit' || s === 'chase' || !!intro?.scene)
    },
  })

  const shadesScratch: ShadeEntry[] = []
  /** Where under each living vehicle, drawn street/parked car & destroyed vehicle chunk the ground is darkened (under.ts): footprint contact shadow + 4-tire contact lobes + blast scorch stain under charred wrecks (#584). */
  const shades = (): ShadeEntry[] => {
    const out = shadesScratch
    out.length = 0
    for (const t of alive.things) {
      const w = alive.where(t)
      if (!w) continue
      const top = groundUnder(w.at[0], w.at[1], w.at[2]), q = w.rot
      const detachedMask = wheelsOff.get(t.id) ?? t.state?.detachedWheels ?? 0
      const wheels = drawsWheels(t) && t.motor?.feet?.length
        ? computeShadeWheels({
            size: t.size,
            front: t.motor.front,
            feet: t.motor.feet,
            profile: t.wheelProfile,
            detachedMask,
            pos: w.at,
            rot: q,
            groundUnder,
          })
        : undefined
      out.push({
        at: w.at,
        yaw: Math.atan2(-2 * (q[0] * q[2] - q[1] * q[3]), 1 - 2 * (q[1] * q[1] + q[2] * q[2])),
        half: [t.size[0] / 2, t.size[2] / 2] as const,
        high: t.size[1],
        lift: Math.max(0, w.at[1] - t.size[1] / 2 - top),
        cacheKey: t.id,
        slope: shadeSlopeFromQuat(q),
        ...(wheels && wheels.length ? { wheels } : {}),
      })
    }
    const streetLife = getStreetLife()
    if (streetLife?.meshShades) {
      const streetList = streetLife.meshShades()
      for (let i = 0; i < streetList.length; i++) out.push(streetList[i])
    }
    for (const ch of alive.chunks()) {
      const p = ch.piece
      if (!p?.pos) continue
      const q = p.rot
      const cell = p.cell > 0 ? p.cell : 1 / Math.max(1, ch.per)
      const hx = (ch.size[0] * cell) * 0.5, hy = (ch.size[1] * cell) * 0.5, hz = (ch.size[2] * cell) * 0.5
      // World-space OBB center = p.pos + rot * ((boxOff + boxCenter - born.com) * cell).
      const ox = ch.boxOff?.[0] ?? 0, oy = ch.boxOff?.[1] ?? 0, oz = ch.boxOff?.[2] ?? 0
      const lx = (ox + ch.size[0] * 0.5 - p.born.com[0]) * cell
      const ly = (oy + ch.size[1] * 0.5 - p.born.com[1]) * cell
      const lz = (oz + ch.size[2] * 0.5 - p.born.com[2]) * cell
      const [qx, qy, qz, qw] = q
      const r00 = 1 - 2 * (qy * qy + qz * qz), r01 = 2 * (qx * qy - qz * qw), r02 = 2 * (qx * qz + qy * qw)
      const r10 = 2 * (qx * qy + qz * qw), r11 = 1 - 2 * (qx * qx + qz * qz), r12 = 2 * (qy * qz - qx * qw)
      const r20 = 2 * (qx * qz - qy * qw), r21 = 2 * (qy * qz + qx * qw), r22 = 1 - 2 * (qx * qx + qy * qy)
      const cx = p.pos[0] + r00 * lx + r01 * ly + r02 * lz
      const cy = p.pos[1] + r10 * lx + r11 * ly + r12 * lz
      const cz = p.pos[2] + r20 * lx + r21 * ly + r22 * lz
      const halfY = Math.abs(r10) * hx + Math.abs(r11) * hy + Math.abs(r12) * hz
      const top = groundUnder(cx, cy + 4, cz)
      const lift = Math.max(0, cy - halfY - top)
      const yaw = Math.atan2(-r20, r00)
      const isHulk = ch.cutKind === 4
      const flatHalfX = Math.max(2.5, Math.abs(r00) * hx + Math.abs(r01) * hy + Math.abs(r02) * hz)
      const flatHalfZ = Math.max(2.5, Math.abs(r20) * hx + Math.abs(r21) * hy + Math.abs(r22) * hz)
      if (isHulk) {
        // Deep radial soot & blast-scorch stain beneath an exploded charred wreck hulk (#584).
        out.push({ at: [cx, cy, cz], yaw, half: [hx * 1.42, hz * 1.42] as const, high: halfY * 2, lift, scorch: 0.92 })
        out.push({ at: [cx, cy, cz], yaw, half: [hx, hz] as const, high: halfY * 2, lift })
      } else if (ch.cutKind === 2) {
        out.push({ at: [cx, cy, cz], yaw, half: [hx, hz] as const, high: halfY * 2, lift })
      } else {
        // Detached breakaway panel (hood, door, bumper): grounded contact shadow directly beneath the world-axis OBB footprint.
        out.push({ at: [cx, cy, cz], yaw: 0, half: [flatHalfX * 0.96, flatHalfZ * 0.96] as const, high: Math.max(2, halfY * 2), lift })
      }
    }
    return out
  }

  /** Active drivable wheeled vehicles fed to the 3D wheel pass (wheels.ts). */
  const wheelVehicles = (): WheelVehicle[] => {
    const out: WheelVehicle[] = []
    const drive = alive.wheelDrive
    for (const t of alive.things) {
      if (!t.alive || t.lookHeld || !drawsWheels(t)) continue
      const piece = moving.get(t.id)
      if (!piece) continue
      const active = drive && drive.id === t.id ? drive : null
      const st = !active && t.state ? t.state : null
      const stBrake = st && ((st.go < -0.1 && st.speed > 8) || (st.go > 0.1 && st.speed < -8)) ? Math.min(1, Math.abs(st.go)) : 0
      const deform = alive.damage(t)
      const look0 = deform && deform.impactCount > 0 ? (t.fine?.[0] ?? t.kept?.[0] ?? t.hero?.restBox ?? t.coarseMesh) : undefined
      const tirePressure = t.tireState?.pressure ?? t.durableDamage?.tire_pressure
      const tireShredded = ((t.tireState?.shredded ?? t.durableDamage?.tire_shredded ?? 0) | 0) & 0x0f
      out.push({
        id: t.id, pos: piece.pos, rot: piece.rot, size: t.size, low: t.low, ridden: t === alive.riding,
        bornLow: piece.born.low, bornCom: piece.born.com,
        front: t.motor.front, steerLimit: t.motor.steer, topSpeed: t.motor.top, detachedWheels: wheelsOff.get(t.id) ?? t.state?.detachedWheels ?? 0,
        ...(tirePressure ? { tirePressure } : {}),
        ...(tireShredded ? { tireShredded } : {}),
        feet: t.motor.feet, look: t.motor.wheels, hasFine: !!(t.fine?.length || t.kept?.length || t.hero || t.coarseMesh), profile: t.wheelProfile,
        ...(look0 && deform ? { deform, fineLow: look0.low, finePer: look0.per } : {}),
        ...(active ? { steerInput: active.steer, throttle: active.throttle, brake: active.brake, handbrake: active.handbrake, fwdSpeed: active.fwdSpeed, latSpeed: active.latSpeed, slip: active.slip, drifting: active.drifting, burnout: active.burnout, pinned: active.pinned, decel: active.decel, rims: active.rims, press: active.press, down: active.down } : st ? { steerInput: st.turn, throttle: st.go, brake: stBrake, handbrake: st.rise > 0.1, fwdSpeed: st.speed } : {}),
      })
    }
    // Charred wreck hulks (`cutKind === 4`) keep fire-scorched blackened wheels seated cleanly in their wheel wells (#584).
    const burntLook = {
      rim: [0.045, 0.044, 0.046] as [number, number, number],
      caliper: [0.038, 0.036, 0.036] as [number, number, number],
      cap: [0.032, 0.032, 0.034] as [number, number, number],
    }
    for (const ch of alive.chunks()) {
      if (ch.cutKind !== 4 || !ch.hulkWheels) continue
      const hw = ch.hulkWheels
      if (!rollsOnCarWheels(hw.motor, 'drive')) continue
      const piece = moving.get(ch.id)
      if (!piece) continue
      out.push({
        id: ch.id,
        pos: piece.pos,
        rot: piece.rot,
        size: hw.size,
        low: hw.low,
        bornLow: hw.bornLow,
        bornCom: piece.born.com,
        front: hw.motor.front,
        steerLimit: hw.motor.steer,
        topSpeed: hw.motor.top,
        detachedWheels: 0,
        feet: hw.motor.feet,
        look: { ...(hw.motor.wheels ?? {}), ...burntLook },
        hasFine: true,
        profile: hw.wheelProfile,
        wrecked: true,
        steerInput: 0,
        fwdSpeed: 0,
      })
    }
    const streetLife = getStreetLife()
    // Sleeping street cars drawn as their mesh have their wheels drawn as a living car's are (#584).
    for (const w of streetLife ? streetLife.meshWheels() : []) out.push(w)
    return out
  }

  /** How many bodies are on their way down: every body but the living, which are bodies for as long as they live. */
  const loose = (): number => moving.size - alive.things.reduce((n, t) => n + (moving.has(t.id) ? 1 : 0), 0)

  return {
    alive,
    exitOnFoot() { if (alive.riding) walkAfterRide = true },
    stuntHud,
    shades,
    wheelVehicles,
    groundUnder,
    loose,
    waterEntry: (at, strength) => splash({ debris, smoke, wakes: getShallowWaterWakes?.(), environment: getEars()?.environment }, at, strength),
  }
}
