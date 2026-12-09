// Living vehicles/creatures setup, ground contact shades, 3D wheel vehicle feed,
// ground height queries, and loose body count extracted from `engine/page/main.ts`.
import type { Crumbs } from '../crumbs.ts'
import type { GaragesFeature } from '../features/garages.ts'
import type { PoliceFeature } from '../features/police.ts'
import type { RacingMixFeature } from '../features/racing-mix.ts'
import type { RacingFeature } from '../features/racing.ts'
import type { TireRubberFeature } from '../features/tire-rubber.ts'
import type { thing as thingFn } from '../fine.ts'
import type { HeroRenderer } from '../hero-mesh.ts'
import type { Hud } from '../hud.ts'
import type { Input } from '../input.ts'
import type { introPlant as introPlantFn } from '../intro/plant.ts'
import type { Link } from '../link.ts'
import type { Living, Thing, living as livingFn } from '../living.ts'
import type { Marcher } from '../march.ts'
import type { Ask } from '../mover.ts'
import type { Me } from '../person.ts'
import type { Piece, Pieces } from '../pieces.ts'
import type { PillarsLoop } from '../pillars-loop.ts'
import type {
  Puffs,
  engineOut as engineOutFn,
  engineVent as engineVentFn,
  engineVentRest as engineVentRestFn,
} from '../puffs.ts'
import type { Pose } from '../realms.ts'
import type { RefitPiece, refitLook as refitLookFn } from '../refit-look.ts'
import type { ProviderId } from '../sound/radio.ts'
import type { hearing as rawHearingFn } from '../sound/world.ts'
import type { Street } from '../street.ts'
import type { Stunts, stunts as stuntsFn } from '../stunts.ts'
import type { Things } from '../things.ts'
import type { Born } from '../told.ts'
import type { Tracks } from '../tracks.ts'
import type { rollsOnCarWheels as rollsOnCarWheelsFn } from '../wheel-carve.ts'
import type { WheelVehicle } from '../wheels.ts'
import { M, type Core } from './types.ts'

export interface ShadeEntry {
  at: readonly [number, number, number]
  yaw: number
  half: readonly [number, number]
  high: number
  lift: number
  scorch?: number
}

export interface PlayerSirenInfo {
  readonly at: readonly [number, number, number]
  readonly intensity: number
  readonly yelp: boolean
}

export interface LivingWiringDeps {
  readonly query: URLSearchParams
  readonly core: Pick<Core, 'world_kind' | 'ground_at' | 'top_at' | 'world_under'>
  readonly mover: { postMessage(ask: Ask): void }
  readonly far: Link | null
  readonly controls: Input
  readonly over: Hud
  readonly pose: Pose
  readonly march: Pick<Marcher, 'rain' | 'day'>
  readonly getMe: () => Me
  readonly moving: Map<number, Piece>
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
  /** A look's outside air, made off the page's thread (streetfaces.ts, #958). */
  readonly outsideAir: (kinds: Uint16Array, size: readonly [number, number, number]) => Promise<Uint8Array>
  /** A look's faces made by the smoother and kept in `lookFaces` (smoother.ts `prebakeLook`). */
  readonly prebakeLook: (kinds: Uint16Array, size: readonly [number, number, number], smooth: boolean) => Promise<Born>
  readonly refitNow: boolean
  readonly falling: Pick<Pieces, 'add' | 'refit'>
  readonly smoke: Puffs
  readonly debris: Crumbs
  readonly roadTracks: Tracks
  readonly tireRubber: TireRubberFeature
  readonly racingMix: RacingMixFeature
  readonly hue: (kind: number) => ArrayLike<number>
  readonly heroRenderer: () => Promise<HeroRenderer>
  readonly wake: () => void
  readonly worldPace: () => number
  readonly setDriveLens: (fovAdd: number, rollAdd: number, energy: number, driftBlur: number) => void
  readonly setPlayerSiren: (info: PlayerSirenInfo | null) => void
  readonly openRadioPicker: (tab?: ProviderId) => void
  readonly isBeforeGarageDoor: (xM: number, zM: number, reach?: number, width?: number) => boolean
  readonly getMade: () => Things
  readonly getStreetLife: () => Street | null
  readonly getPolice: () => PoliceFeature | null
  readonly getGarages: () => GaragesFeature | null
  readonly getRacing: () => RacingFeature | null
  readonly getPillars: () => PillarsLoop | null
  readonly getEars: () => ReturnType<typeof rawHearingFn> | null
  readonly living: typeof livingFn
  readonly stunts: typeof stuntsFn
  readonly thing: typeof thingFn
  readonly refitLook: typeof refitLookFn
  readonly rollsOnCarWheels: typeof rollsOnCarWheelsFn
  readonly engineVent: typeof engineVentFn
  readonly engineVentRest: typeof engineVentRestFn
  readonly engineOut: typeof engineOutFn
  readonly introPlant: typeof introPlantFn
}

export interface LivingWiringController {
  readonly alive: Living
  readonly stuntHud: Stunts
  readonly shades: () => ShadeEntry[]
  readonly wheelVehicles: () => WheelVehicle[]
  readonly groundUnder: (x: number, y: number, z: number) => number
  readonly loose: () => number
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
    outsideAir,
    prebakeLook,
    refitNow,
    falling,
    smoke,
    debris,
    roadTracks,
    tireRubber,
    racingMix,
    hue,
    heroRenderer,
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
    getPillars,
    getEars,
    living,
    stunts,
    thing,
    refitLook,
    rollsOnCarWheels,
    engineVent,
    engineVentRest,
    engineOut,
    introPlant,
  } = deps

  /** Whether the person was on foot when they got on what they ride: they are set down on foot again. */
  let wasAfoot = false
  const takenStreetCars = new WeakSet<Thing>()

  /** The top of what is under a place, looked for down from `y` (cells): a kerb, a roof, a bridge as well as the ground. */
  const groundUnder = (x: number, y: number, z: number): number => {
    const ix = Math.floor(x), iz = Math.floor(z), iy = Math.floor(y)
    if (core.world_under) {
      const hit = core.world_under(ix, iy, iz, 40)
      if (hit !== -2147483648) return hit
      return core.ground_at(Math.round(x), Math.round(z))
    }
    for (let at = iy, end = at - 40; at > end; at--) if (core.world_kind(ix, at, iz)) return at + 1
    return core.ground_at(Math.round(x), Math.round(z))
  }

  // Looks whose faces the smoother made ahead (`lookAhead`): made smooth as `thing`'s are, once, when first worn.
  const madeAhead = new WeakSet<Born>()
  const alive = living({
    heroRenderer,
    body: () => { const f = getMe().feet; return f ? [f.at[0], f.at[1] + 10, f.at[2]] : null },
    person: (id) => id !== 0 && id === getMe().id,
    kind: (x, y, z) => core.world_kind(x, y, z),
    send: (ask) => { if (!far) mover.postMessage(ask) },
    wake,
    piece: (id) => moving.get(id),
    look: (kinds, size, opts) => {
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
      } else if (madeAhead.delete(born) && !born.smooth && opts?.smooth !== false) smoothen(kinds, size, born, 15_000, opts?.surface)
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
    outsideAir,
    lookAhead: (kinds, size, fallback) => {
      const key = size.join()
      if (lookFaces.get(kinds)?.get(key) || (fallback && lookFaces.get(fallback)?.get(key))) return null
      return prebakeLook(kinds, size, false).then((born) => { if (!born.smooth) madeAhead.add(born) })
    },
    // A look that arrives is made a slice a frame (#958): 2 ms of each, and a slice that cannot be cut (a part's look,
    // about 2 to 4 ms on a ROG Ally) starts a frame's share, so a frame gives it at most about 5 ms.
    arrivalMs: 2,
    input: controls, hud: over, pose,
    ground: (x, z) => core.ground_at(Math.round(x * M), Math.round(z * M)) / M,
    world: far, made: getMade,
    ridden: (on) => {
      if (on) {
        const me = getMe()
        wasAfoot = me.on
        if (wasAfoot) me.walk(false)
        const r = alive.riding
        const stolen = r ? getStreetLife()?.carOf(r) : null
        if (r && stolen && !takenStreetCars.has(r)) {
          takenStreetCars.add(r)
          const w = alive.where(r)
          if (w) getPolice()?.reportCrime('carjack', [w.at[0], w.at[1], w.at[2]], { policeWitness: stolen.emergency === 'police' })
        }
      } else if (wasAfoot) {
        wasAfoot = false
        getMe().walk(true)
      }
    },
    dropped: (id) => moving.delete(id),
    // (The seat view is off unless asked for, #255: see living.ts `seat`.)
    seat: query.get('seat') !== '0',
    lens: (fovAdd, rollAdd, energy, driftBlur = 0) => setDriveLens(fovAdd, rollAdd, energy, driftBlur),
    rate: worldPace,
    fx: {
      smoke: (at, vel, intensity, colour) => smoke.tireSmoke(at, vel, intensity, colour),
      exhaust: (at, dir, pop, boost) => smoke.exhaust(at, dir, pop, boost),
      track: (wheel, at, strength, colour) => roadTracks.mark(wheel, [at[0], groundUnder(at[0], at[1] + 6, at[2]), at[2]], strength, colour),
      lift: (wheel) => roadTracks.lift(wheel),
      rubber: (wheel, at, slip) => tireRubber.lay(wheel, [at[0], groundUnder(at[0], at[1] + 6, at[2]), at[2]], slip),
      rubberLift: (wheel) => tireRubber.lift(wheel),
      sparks: (at, strength) => { debris.spark(at, Math.round(8 + strength * 14), { speed: 65 + strength * 55, lasts: 0.45 + strength * 0.2, size: 0.16 + strength * 0.05 }); smoke.glint(at, 4.5 + strength * 5.5); getPillars()?.onVehicleSkid([at[0] - 2, at[1], at[2] - 2], [at[0] + 2, at[1], at[2] + 2], [0, 1, 0], Math.min(1, 0.35 + strength * 0.5)) },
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
      },
      engine: (at, level, dt, source) => {
        // (A car coming into a garage, and held in its bay while it is mended, lets off no steam: none hangs over the
        // mechanic at its nose, nor drifts after it through the door.)
        const garagesFeat = getGarages()
        if (garagesFeat && (['arriving', 'repair'].includes(garagesFeat.phase) || isBeforeGarageDoor(at[0] / M, at[2] / M, 20, 14))) return
        const hero = source?.hero
        const thermal = source && hero ? { field: hero.skin.heat, mirror: hero.lod1?.heat, rest: engineVentRest(source, at, source.texOffset ?? [0, 0, 0]),
          bodyLength: Math.max(hero.original.size[0], hero.original.size[2]) } : undefined
        // A burned-out hulk burns from its engine bay (the bonnet point over it), not from the nose face a crash vents through.
        if (source) smoke.engine((source.charred ?? 0) >= 0.9 ? at : engineVent(source, at), level, dt, engineOut(source), thermal)
        else smoke.engine(at, level, dt)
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
        if (info) ears?.policeSiren(info)
        else ears?.policeSiren(null)
      },
      radio: (action, car) => {
        const ears = getEars()
        if (action === 'cycle') ears?.radio.cycle(1)
        else if (action === 'next') void ears?.radio.nextTrack()
        else if (action === 'prev') void ears?.radio.prevTrack()
        else if (action === 'open') openRadioPicker()
        else ears?.radio.setDriving(action === 'enter', car)
      },
    },
  })

  // No stunts while the intro's chase (#712) is on: it is set up after this (startIntro), so it is read when asked.
  const stuntHud = stunts({
    alive,
    hud: over,
    sound: () => getEars()?.voice ?? null,
    quiet: () => {
      const s = (globalThis as unknown as { engine?: { intro?: { state?: string } } }).engine?.intro?.state
      return !introPlant('stunts') && (s === 'pursuit' || s === 'chase')
    },
  })

  /** Where under each living thing & destroyed vehicle chunk the ground is darkened (under.ts): footprint contact shadow + blast scorch stain under charred wrecks (#584). */
  const shades = (): ShadeEntry[] => {
    const out: ShadeEntry[] = []
    for (const t of alive.things) {
      const w = alive.where(t)
      if (!w) continue
      const top = groundUnder(w.at[0], w.at[1], w.at[2]), q = w.rot
      out.push({ at: w.at, yaw: Math.atan2(-2 * (q[0] * q[2] - q[1] * q[3]), 1 - 2 * (q[1] * q[1] + q[2] * q[2])), half: [t.size[0] / 2, t.size[2] / 2] as const, high: t.size[1], lift: Math.max(0, w.at[1] - t.size[1] / 2 - top) })
    }
    for (const ch of alive.chunks()) {
      const p = ch.piece
      if (!p?.pos) continue
      const q = p.rot
      const cell = p.cell > 0 ? p.cell : 1 / Math.max(1, ch.per)
      const hx = (ch.size[0] * cell) * 0.5, hy = (ch.size[1] * cell) * 0.5, hz = (ch.size[2] * cell) * 0.5
      // World-space OBB center = p.pos + rot * ((boxCenter - born.com) * cell).
      const lx = (ch.size[0] * 0.5 - p.born.com[0]) * cell
      const ly = (ch.size[1] * 0.5 - p.born.com[1]) * cell
      const lz = (ch.size[2] * 0.5 - p.born.com[2]) * cell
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
      if (!t.alive || t.lookHeld || !rollsOnCarWheels(t.motor, t.controls)) continue
      const piece = moving.get(t.id)
      if (!piece) continue
      const active = drive && drive.id === t.id ? drive : null
      const st = !active && t.state ? t.state : null
      const stBrake = st && ((st.go < -0.1 && st.speed > 8) || (st.go > 0.1 && st.speed < -8)) ? Math.min(1, Math.abs(st.go)) : 0
      const deform = alive.damage(t)
      const look0 = deform && deform.dentCount > 0 ? (t.fine?.[0] ?? t.kept?.[0]) : undefined
      out.push({
        id: t.id, pos: piece.pos, rot: piece.rot, size: t.size, low: t.low, ridden: t === alive.riding,
        bornLow: piece.born.low, bornCom: piece.born.com,
        front: t.motor.front, steerLimit: t.motor.steer, topSpeed: t.motor.top, detachedWheels: wheelsOff.get(t.id) ?? 0,
        feet: t.motor.feet, look: t.motor.wheels, hasFine: !!(t.fine?.length || t.kept?.length), profile: t.wheelProfile,
        ...(look0 && deform ? { deform, fineLow: look0.low, finePer: look0.per } : {}),
        ...(active ? { steerInput: active.steer, throttle: active.throttle, brake: active.brake, handbrake: active.handbrake, fwdSpeed: active.fwdSpeed, latSpeed: active.latSpeed, slip: active.slip, drifting: active.drifting, burnout: active.burnout, pinned: active.pinned, decel: active.decel } : st ? { steerInput: st.turn, throttle: st.go, brake: stBrake, handbrake: st.rise > 0.1, fwdSpeed: st.speed } : {}),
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
    stuntHud,
    shades,
    wheelVehicles,
    groundUnder,
    loose,
  }
}
