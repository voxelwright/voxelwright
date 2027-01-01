import type { Person } from '../../../engine/page/people.ts'
import { REACH } from '../../../engine/sf-walks.mjs'
import { NAMED as NAMED_MOVES } from '../../../engine/page/moves.ts'
import { SF_SPECIALIST_SKINS } from '../../../engine/page/sf-resident-roster.ts'
import {
  DRIVER_RECOVERY_SECONDS,
  DRIVER_RISE_SECONDS,
  DRIVER_STUMBLE_SECONDS,
  behindDoors,
  driverFooting,
  driverLanding,
  seatTransfer,
} from '../../../engine/page/car-entry.ts'
import type { Car, EjectedDriver, Model, PanicRole, StreetOptions, TrafficDriverCabin } from './types.ts'
import { trafficDriverCabin, trafficDriverSeed } from './geometry.ts'
import { isDriven, isLanding, isThrown, vehicleThingOf } from './vehicles.ts'
import { rotate, turnOf, type StreetModelsRender } from './models-render.ts'

const DRIVE_MOVE = { move: NAMED_MOVES.drive, t: 10 } as const

/** Share the cabin cache between traffic and the seated / ejected driver pose pass. */
export function createDriverPoses(o: StreetOptions, render: StreetModelsRender, shown: Person[]) {
  const driverCabins = new WeakMap<Model, TrafficDriverCabin | null>()
  const driverCabinOf = (m: Model): TrafficDriverCabin | null => {
    let cab = driverCabins.get(m)
    if (cab === undefined) {
      cab = trafficDriverCabin(m)
      driverCabins.set(m, cab)
    }
    return cab
  }

  const emitDriversAndEjected = (
    startN: number,
    eye: readonly number[],
    seconds: number,
    traffic: readonly Car[],
    living: Iterable<Car>,
    ejectedDrivers: readonly EjectedDriver[],
  ): number => {
    let n = startN
    const emitCarDriver = (c: Car) => {
      if (c.occupant === 'ejected' || c.model.kind === 'robotaxi' || !render.hasGroundOk(c)) return
      const thing = vehicleThingOf(c.lifecycle)
      if (thing && thing === o.alive.riding) return
      const cab = driverCabinOf(c.model)
      if (!cab) return
      let wx = c.x, wy = c.y, wz = c.z
      let q: readonly [number, number, number, number]
      const w = !isLanding(c.lifecycle) && thing?.alive ? o.alive.where(thing) : null
      if (w) {
        if (Math.hypot(w.at[0] - eye[0], w.at[2] - eye[2]) > REACH) return
        const com = w.com ?? [c.model.size[0] * 0.5, c.model.size[1] / 3, c.model.size[2] * 0.5]
        q = w.rot
        const off = rotate(q, [cab.seat[0] - com[0], cab.seat[1] - com[1], cab.seat[2] - com[2]])
        wx = w.at[0] + off[0]; wy = w.at[1] + off[1]; wz = w.at[2] + off[2]
      } else {
        if (Math.hypot(c.x - eye[0], c.z - eye[2]) > REACH) return
        q = turnOf(c.model, c.heading, c.pitch, c.roll ?? 0)
        const off = rotate(q, [cab.seat[0] - c.model.size[0] * 0.5, cab.seat[1], cab.seat[2] - c.model.size[2] * 0.5])
        wx = c.x + off[0]; wy = c.y + off[1]; wz = c.z + off[2]
      }
      const p = (shown[n] ??= { at: [0, 0, 0], yaw: 0, seed: 0, sfResident: true }) as { -readonly [K in keyof Person]: Person[K] }
      const at = p.at as [number, number, number]
      at[0] = wx; at[1] = wy; at[2] = wz
      p.yaw = cab.localYaw
      const fr = (p.frame as [number, number, number, number] | undefined) ?? [0, 0, 0, 1]
      fr[0] = q[0]; fr[1] = q[1]; fr[2] = q[2]; fr[3] = q[3]
      p.frame = fr
      p.seed = trafficDriverSeed(c.id)
      p.sfResident = true
      p.sfSpecialist = c.emergency === 'police' ? SF_SPECIALIST_SKINS.patrol : undefined
      p.carEntry = undefined
      p.inCar = true
      p.cabinHeight = cab.cabinHeight
      p.cabinHalfW = cab.cabinHalfW
      p.cabinFloorOffset = cab.cabinFloorOffset
      p.move = DRIVE_MOVE
      p.time = seconds
      p.stride = 0
      p.walking = 0
      p.running = 0
      p.pace = 0
      p.reading = 0
      p.filming = 0
      p.robotaxiId = undefined
      p.name = undefined
      p.says = undefined
      p.umbrella = false
      p.flinch = 0
      p.down = 0
      p.glance = 0
      p.struck = undefined
      const qp = p as { waiting?: boolean; crossing?: boolean; sig?: number; cdx?: number; cdz?: number; lod?: number; archetype?: string; activity?: string; phase?: string; panicRole?: PanicRole; sheltered?: boolean }
      qp.waiting = undefined; qp.crossing = undefined; qp.sig = undefined; qp.cdx = undefined; qp.cdz = undefined
      qp.lod = undefined; qp.archetype = 'driver'; qp.activity = 'driving'; qp.phase = undefined
      qp.panicRole = undefined; qp.sheltered = undefined
      n++
    }
    for (let ti = 0; ti < traffic.length; ti++) emitCarDriver(traffic[ti])
    for (const c of living) {
      const thing = vehicleThingOf(c.lifecycle)
      if (!(isDriven(c.lifecycle) || c.occupant === 'seated') || isThrown(c.lifecycle) || !thing?.alive) continue
      emitCarDriver(c)
    }
    for (let ei = 0; ei < ejectedDrivers.length; ei++) {
      const ed = ejectedDrivers[ei]
      if (Math.hypot(ed.x - eye[0], ed.z - eye[2]) > REACH) continue
      const p = (shown[n] ??= { at: [0, 0, 0], yaw: 0, seed: 0, sfResident: true }) as { -readonly [K in keyof Person]: Person[K] }
      const at = p.at as [number, number, number]
      at[0] = ed.x; at[1] = ed.y; at[2] = ed.z
      const turn = ed.fall ? 1 : Math.min(1, ed.age / 0.56)
      p.yaw = ed.yaw - Math.PI * (1 - turn * turn * (3 - 2 * turn))
      p.frame = undefined
      p.seed = ed.seed
      p.sfResident = true
      p.sfSpecialist = ed.sfSpecialist
      p.carEntry = undefined
      p.inCar = p.inCabin = undefined
      p.cabinHeight = undefined
      p.cabinHalfW = undefined
      p.cabinFloorOffset = undefined
      p.move = undefined
      p.time = seconds
      const reeling = ed.age < (ed.fall ? DRIVER_RECOVERY_SECONDS : DRIVER_STUMBLE_SECONDS)
      p.stride = ed.stride
      p.walking = reeling ? 0 : 1
      p.running = reeling ? 0 : 1
      p.pace = reeling ? 0 : 30
      p.reading = 0
      p.filming = 0
      p.robotaxiId = undefined
      p.name = undefined
      p.says = undefined
      p.umbrella = false
      p.flinch = reeling ? 0.75 : 0.35
      p.down = 0
      p.glance = 0
      p.struck = reeling && !ed.rise && !ed.fall ? { t: ed.age, way: ed.struckWay, catchAt: ed.catchAt } : undefined
      const sinceRelease = ed.rise ? ed.rise.pull.elapsed - DRIVER_RISE_SECONDS : ed.age
      const footing = ed.fall ? driverFooting(at, ed.struckWay, sinceRelease) : undefined
      if (ed.rise) {
        const { seat, rot, cab, doorYaw, pull } = ed.rise
        const tm = pull.elapsed
        const frac = 1 - tm / DRIVER_RISE_SECONDS
        const { frame, seatBlend } = seatTransfer(at, at, seat, rot, ed.fall ? ed.yaw : doorYaw, cab, frac, true)
        p.frame = frac > 0.28 ? frame : undefined
        p.yaw = p.frame ? 0 : ed.fall ? ed.yaw : doorYaw
        p.cabinHeight = cab.cabinHeight
        p.cabinHalfW = cab.cabinHalfW
        p.cabinFloorOffset = cab.cabinFloorOffset
        p.inCabin = behindDoors(cab.enclosed, seatBlend)
        p.carEntry = { phase: 'enter', t: DRIVER_RISE_SECONDS - tm, duration: DRIVER_RISE_SECONDS, seatBlend, grip: pull.grip, steps: footing }
      }
      if (ed.fall && reeling && sinceRelease >= -0.31) {
        const pronePhase = driverLanding(sinceRelease)
        p.struck = { t: sinceRelease, way: ed.struckWay, pronePhase, steps: footing }
        p.down = Math.min(1, Math.max(0, (0.67 - pronePhase) / 0.46))
      }
      const qp = p as { waiting?: boolean; crossing?: boolean; sig?: number; cdx?: number; cdz?: number; lod?: number; archetype?: string; activity?: string; phase?: string; panicRole?: PanicRole; sheltered?: boolean }
      qp.waiting = undefined; qp.crossing = undefined; qp.sig = undefined; qp.cdx = undefined; qp.cdz = undefined
      qp.lod = 1; qp.archetype = 'driver'; qp.activity = reeling ? 'startled' : 'fleeing'; qp.phase = undefined
      qp.panicRole = 'flee'; qp.sheltered = undefined
      n++
    }
    return n
  }

  return { driverCabinOf, emitDriversAndEjected }
}
