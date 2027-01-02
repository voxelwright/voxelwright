// Reactive driving, crash wakes, driver ejection, vehicle entry offers, foot push-out, and car raycast/hits.
import { actions } from '../../../engine/page/actions.ts'
import type { View } from '../../../engine/page/march.ts'
import type { Thing } from '../../../engine/page/living.ts'
import type { CarEntryTarget, CarEntryTargetPose, DriverPull } from '../../../engine/page/car-entry.ts'
import { DRIVER_RECOVERY_SECONDS, DRIVER_RISE_SECONDS, DRIVER_STUMBLE_SECONDS, driverSlide, stumbleDistance } from '../../../engine/page/car-entry.ts'
import { answerBarred, barEnter, enterBearing, enterRank, entersBy, enterSide, enterStanding, footStopped, offerEnter, standEnter, TOO_FAST, type Bearing } from '../../../engine/page/hud-enter.ts'
import { swingDoor, waysIn } from '../../../engine/page/car-doors.ts'
import { bandOf, outOfBand } from '../../../engine/page/decks.ts'
import { outlineOf } from './drawn-cars.ts'
import { huskStreet } from '../../../engine/page/husk-car.ts'
import { blowForce } from '../../../engine/page/living/blows.ts'
import { intersectRayObb, MAT, obbFromBottomCenter, type StreetCarHit } from '../../../engine/page/ray-hit.ts'
import { parkedGlassAt, streetShotLander } from './street-shot.ts'
import { chance } from '../../../engine/page/residents.ts'
import { SF_SPECIALIST_SKINS } from '../../../engine/page/sf-resident-roster.ts'
import type { Struck } from '../../../engine/page/told.ts'
import {
  CRASH_SCAN,
  GRID,
  HORN_CAR_REACH,
  MAX_CRASH_LIVING,
  NEAR_MISS_COOL,
  NEAR_MISS_MAX_GAP,
  NEAR_MISS_MIN_KMH,
  ROLLS,
  SKY,
  carName,
  cellKeyOf,
  speedInPlaceUnit,
  speedKmhFromCells,
  type Car,
  type EjectedDriver,
  type Road,
  type Street,
  type VehicleHoldableLifecycle,
  type Waking,
} from './types.ts'
import {
  isDriven,
  isEntryHeld,
  isEvicted,
  isLanding,
  isThrown,
  isWaking,
  unwrapLifecycle,
  vehicleCrashedAtOf,
  vehicleThingOf,
} from './vehicles.ts'
import { followed, trafficDriverSeed } from './geometry.ts'
import { rotate, turnOf } from './models-render.ts'
import { pedCarBoxPen } from './ped-system.ts'
import { type Mover, type TrafficShared } from './traffic-state.ts'

// One cell either side of contact, allowing for the rounded street boxes.
/** Less than this of the ridden car's speed (cells a second) is a touch, and the crash may still come. */
const MET_FROM = 20

const CONTACT_BAND = 1

/** What somebody on foot steps up by themselves (cells): what of a car is no higher is stood on, and stops nobody. */
const FOOT_STEP = 4
/** Turns a rectangle in a model's own axes into one along its way and across it, to the right: by which way its front is. */
function sidesOf(front: number, rect: [number, number, number, number]): void {
  const [x0, x1, z0, z1] = rect
  if (front === 1) { rect[0] = -x1; rect[1] = -x0; rect[2] = -z1; rect[3] = -z0 }
  else if (front === 2) { rect[0] = -z1; rect[1] = -z0; rect[2] = x0; rect[3] = x1 }
  else if (front !== 0) { rect[0] = z0; rect[1] = z1; rect[2] = -x1; rect[3] = -x0 }
}

export function createTrafficReactive(tc: TrafficShared) {
  const {
    roads,
    roadsFrom,
    roadsTo,
    slots,
    takenSlots,
    lines,
    tramLines,
    busPieces,
    busRoutes,
    roadGrid,
    slotGrid,
    squares,
    blockedRoads,
    markSlotTaken,
    roadsAroundSlot,
    roadsNearPoint,
    junctionOf,
    busyJunction,
    laneOff,
    lanePoint,
    inLane,
    carInTrack,
    feetAt,
    changedNear,
    tunnelSurfaceAt,
    bridgeSurfaceAt,
    specialSurfaceAt,
    hasLoadedGround,
  } = tc.world
  const {
    ready,
    patrolCar,
    serviceById,
    robotaxiModels,
    serviceOf,
    lods,
    wakeParts,
    carvedProfiles,
    fineKept,
    fineKeptSync,
    askedAhead,
    preFallbackKeys,
    KITS_ON,
    isHuskModel,
    ownWheelsOf,
    huskWheelsOf,
    paletteOf,
    bodyPaletteOf,
    wakesCoarseHero,
    bornOf,
    fineCells,
    trimIdleFineKept,
    settle,
    show,
    hide,
    carLampState,
  } = tc.models
  const probe = () => {
    const simTime = tc.simTimeNow()
    // Time-slice due road blast probes (at most 1 look per frame) so 50-rocket barrages never stall rAF (#2855).
    let ran = 0
    for (let n = tc.looks.length - 1; n >= 0 && ran < 1; n--) {
      const s = tc.looks[n]
      if (simTime < s.when) continue
      tc.looks.splice(n, 1)
      ran++
      const reach = Math.max(s.radius * 3 + 90, 180)
      const seen = new Set<Road>()
      for (let gx = Math.floor((s.at[0] - reach) / GRID); gx <= Math.floor((s.at[0] + reach) / GRID); gx++) {
        for (let gz = Math.floor((s.at[2] - reach) / GRID); gz <= Math.floor((s.at[2] + reach) / GRID); gz++) {
          for (const r of roadGrid.get(cellKeyOf(gx, gz)) ?? []) seen.add(r)
        }
      }
      const alreadyHasCrater = tc.craters.some((h) => Math.hypot(h.x - s.at[0], h.z - s.at[2]) < 24)
      let bad = 0, sx = 0, sz = 0
      for (const r of seen) {
        if (r.blocked && alreadyHasCrater) continue
        let broken = false
        for (let lane = 0; lane < r.lanes && !(broken && alreadyHasCrater); lane++) for (let d = 0; d <= r.len; d += 8) {
          lanePoint(r, lane, d, tc.P)
          if (Math.hypot(tc.P.x - s.at[0], tc.P.z - s.at[2]) > reach) continue
          for (const side of [0, -9, 9]) {
            const px = tc.P.x - tc.P.tz * side, pz = tc.P.z + tc.P.tx * side
            const x = Math.round(px), z = Math.round(pz)
            const g = tc.o.land.ground_at(x, z)
            const f = tc.o.land.feet_at(x, z)
            const by = bridgeSurfaceAt(r, px, pz)
            const baseY = by > -1_000_000 ? by : (g > -25 ? g : f)
            const hole = !tc.o.land.world_kind(x, f - 1, z) && (!tc.o.land.world_kind(x, f - 2, z) || !tc.o.land.world_kind(x, f - 3, z))
            const heap = tc.isSolidBuildingMat(tc.o.land.world_kind(x, Math.floor(baseY + 8), z) & 15)
              || (tc.o.land.world_kind(x, Math.floor(baseY + 4), z) !== 0 && tc.o.land.world_kind(x, Math.floor(baseY + 7), z) !== 0)
              || (tc.o.land.world_kind(x, Math.floor(baseY + 2), z) !== 0 && tc.o.land.world_kind(x, Math.floor(baseY + 4), z) !== 0)
              || (by <= -1_000_000 && g > -25 && f - g > 8)
            if (hole || heap) {
              broken = true; bad++; sx += px; sz += pz
              if (alreadyHasCrater) break
            }
          }
          if (broken && alreadyHasCrater) break
        }
        if (broken) {
          const wasBlocked = r.blocked
          r.blocked = true
          blockedRoads.add(r.key)
          if (!wasBlocked && tc.streetMacro) {
            for (let ti = 0; ti < tc.traffic.length; ti++) {
              const car = tc.traffic[ti]
              if (car.macro && (car.road === r || car.next === r)) tc.streetMacro.detoured(car.macro)
            }
          }
        }
      }
      if (bad) {
        const cx = sx / bad, cz = sz / bad
        if (!tc.craters.some((h) => Math.hypot(h.x - cx, h.z - cz) < 24)) tc.craters.push({ x: cx, z: cz, r: s.radius + 10 })
      }
      if ((s.retries ?? 0) > 0) {
        const nextWhen = simTime + 1.5
        const merged = tc.looks.find((l) => Math.hypot(l.at[0] - s.at[0], l.at[2] - s.at[2]) < 48 && Math.abs(l.when - nextWhen) < 0.75)
        if (merged) {
          merged.radius = Math.max(merged.radius, s.radius)
          merged.retries = Math.max(merged.retries ?? 0, s.retries! - 1)
        } else {
          tc.looks.push({ at: s.at, radius: s.radius, when: nextWhen, retries: s.retries! - 1 })
        }
      }
      for (const c of tc.parked.values()) if (!vehicleThingOf(c.lifecycle) && Math.hypot(c.x - s.at[0], c.z - s.at[2]) < reach + c.model.long) { settle(c, true); tc.syncVehicle(c) }
    }
  }

  /** Whether a blast moves a car: the core's own rule for what lives (bodies/living `blow_away`). One it would not move is not made into a body for it. */
  const blastReaches = (c: Car, s: { at: readonly [number, number, number]; radius: number }) => {
    const [w, h, d] = c.model.size
    return Math.hypot(c.x - s.at[0], c.y + h / 2 - s.at[1], c.z - s.at[2]) < s.radius * 3 + Math.hypot(w, h, d) / 2
  }

  const shaken = (view: View) => {
    const simTime = tc.simTimeNow()
    if (tc.o.cuts) {
      if (tc.o.cuts.length < tc.cutsHeard) tc.cutsHeard = 0
      for (; tc.cutsHeard < tc.o.cuts.length; tc.cutsHeard++) {
        // Probe immediately on newly settled rubble/cuts so approaching cruisers reroute on the same tick (#1774).
        // Coalesce overlapping cuts within 4.8 m so rocket barrages do not queue redundant road scans (#2855).
        const cut = tc.o.cuts[tc.cutsHeard]
        const merged = tc.looks.find((l) => Math.hypot(l.at[0] - cut.at[0], l.at[2] - cut.at[2]) < 48 && Math.abs(l.when - simTime) < 0.75)
        if (merged) {
          merged.radius = Math.max(merged.radius, cut.radius)
          merged.when = Math.min(merged.when, simTime)
          merged.retries = Math.max(merged.retries ?? 0, 4)
        } else {
          tc.looks.push({ at: cut.at, radius: cut.radius, when: simTime, retries: 4 })
        }
      }
    }
    if (tc.o.shocks.length < tc.heard) tc.heard = 0
    for (; tc.heard < tc.o.shocks.length; tc.heard++) {
      const s = tc.o.shocks[tc.heard], reach = s.radius * 3 + 40
      if (s.kind === 'gunshot') {
        const alertReach = Math.max(220, Math.min(520, s.radius * 10 + 180))
        for (const c of tc.traffic) if (Math.hypot(c.x - s.at[0], c.z - s.at[2]) < alertReach) c.shaken = Math.max(c.shaken ?? -Infinity, simTime - 1.5)
        continue
      }
      const inside = (c: Car) => Math.hypot(c.x - s.at[0], c.z - s.at[2]) < s.radius + c.model.long / 2 && Math.abs(c.y - s.at[1]) < s.radius + 20
      for (const c of [...tc.traffic, ...tc.parked.values()]) {
        if (!vehicleThingOf(c.lifecycle) && !c.model.motor && inside(c)) {
          if (c.kind === 'traffic') { const idx = tc.traffic.indexOf(c); if (idx >= 0) tc.traffic.splice(idx, 1); tc.letGo(c) }
          tc.releaseParkedSlot(c, true)
          tc.freeVehicle(c)
        }
      }
      const candidates = [...tc.parked.values(), ...tc.traffic]
        .filter((c) => !vehicleThingOf(c.lifecycle) && !!c.model.motor && blastReaches(c, s))
        .sort((a, b) => Math.hypot(a.x - s.at[0], a.z - s.at[2]) - Math.hypot(b.x - s.at[0], b.z - s.at[2]))
      const near = candidates.filter((c, i) => i < 3 || inside(c))
      for (const c of near) {
        const dx = c.x - s.at[0], dz = c.z - s.at[2], d = Math.hypot(dx, dz) || 1, k = 1 - d / reach
        if (c.kind === 'traffic') { const idx = tc.traffic.indexOf(c); if (idx >= 0) tc.traffic.splice(idx, 1); tc.letGo(c); c.kind = 'parked' }
        tc.releaseParkedSlot(c, true)
        tc.pending.set(c, { inside: false, push: [(dx / d) * 160 * k, 60 + 80 * k, (dz / d) * 160 * k], blast: { at: s.at, radius: s.radius, t: s.t } })
      }
      for (const c of tc.traffic) if (Math.hypot(c.x - s.at[0], c.z - s.at[2]) < 800) c.shaken = simTime
      tc.looks.push({ at: s.at, radius: s.radius, when: simTime + 1.5, retries: 4 })
    }
    void view
  }

  // ── Ejected NPC drivers & CarEntryTarget (#1279) ──
  const ejectDriver = (car: Car, worldAt: readonly [number, number, number], outDir: readonly [number, number, number], sample: CarEntryTargetPose, pull: DriverPull): boolean => {
    if (car.occupant === 'ejected' || car.model.kind === 'robotaxi' || car.model.kind === 'cable' || car.model.kind === 'tram') return false
    tc.vehicles.setOccupant(car, 'ejected')
    const thing = vehicleThingOf(car.lifecycle)
    if (thing) {
      tc.o.alive.unpilot?.(thing)
      if (isDriven(car.lifecycle)) {
        const inner = unwrapLifecycle(car.lifecycle)
        if (inner.kind === 'driven') {
          const next: VehicleHoldableLifecycle = { kind: 'living_idle', thing }
          tc.vehicles.transition(car, isEntryHeld(car.lifecycle) ? { kind: 'entry_hold', prev: next } : next)
        } else if (inner.kind === 'landing') {
          const next: VehicleHoldableLifecycle = {
            kind: 'landing',
            thing,
            forDrive: false,
            thrown: inner.thrown,
            crashedAt: inner.crashedAt,
            heldSince: inner.heldSince,
            then: inner.then,
            toDrive: inner.toDrive,
          }
          tc.vehicles.transition(car, isEntryHeld(car.lifecycle) ? { kind: 'entry_hold', prev: next } : next)
        }
      }
    }
    const seed = trafficDriverSeed(car.id)
    for (let i = tc.ejectedDrivers.length - 1; i >= 0; i--) if (tc.ejectedDrivers[i].seed === seed) tc.ejectedDrivers.splice(i, 1)
    const ol = Math.hypot(outDir[0], outDir[2]) || 1
    const ox = outDir[0] / ol, oz = outDir[2] / ol
    const g = feetAt(worldAt[0], worldAt[2])
    const y = Number.isFinite(g) && Math.abs(g - worldAt[1]) <= 25 ? g : worldAt[1]
    const cab = tc.hooks.driverCabinOf(car.model)
    let fall = Boolean(cab?.enclosed)
    for (let alongDist = -4; fall && alongDist <= 14; alongDist++) {
      for (const side of [-3, 0, 3]) {
        const x = worldAt[0] + ox * alongDist - oz * side, z = worldAt[2] + oz * alongDist + ox * side
        const ground = feetAt(x, z)
        if (!Number.isFinite(ground) || Math.abs(ground - y) > 0.75 ||
            tc.o.land.world_kind(Math.round(x), Math.round(y + 2), Math.round(z))) { fall = false; break }
      }
    }
    const pedCarBoxes = tc.hooks.getPedCarBoxes()
    for (const box of pedCarBoxes) {
      if (!fall) break
      for (let d = -3; d <= 10; d += 3) {
        if (pedCarBoxPen(box, worldAt[0] + d * ox, y, worldAt[2] + d * oz, 3.5) > 0) { fall = false; break }
      }
    }
    let catchAt: EjectedDriver['catchAt']
    if (!fall) {
      const x = worldAt[0] + 0.9 * ox + 0.25 * oz, z = worldAt[2] + 0.9 * oz - 0.25 * ox
      const ground = feetAt(x, z)
      catchAt = [x, Math.abs(ground - y) <= 1.5 ? ground : y, z]
    }
    pull.driverSeed = seed
    tc.ejectedDrivers.push({
      fall,
      rise: cab?.enclosed ? { seat: sample.placeLocal(cab.seat), rot: [...sample.rot], cab, doorYaw: Math.atan2(-ox, oz), pull } : undefined,
      seed,
      sfSpecialist: car.emergency === 'police' ? SF_SPECIALIST_SKINS.patrol : undefined,
      x: worldAt[0], y, z: worldAt[2],
      yaw: Math.atan2(ox, -oz),
      age: 0,
      maxAge: 24,
      fleeDirX: ox, fleeDirZ: oz,
      struckWay: [ox, 0, oz],
      catchAt,
      stride: 0,
    })
    return true
  }

  const stepEjectedDrivers = (dt: number) => {
    if (!(dt > 0) || !tc.ejectedDrivers.length) return
    for (let i = tc.ejectedDrivers.length - 1; i >= 0; i--) {
      const ed = tc.ejectedDrivers[i]
      let elapsed = dt
      if (ed.rise) {
        const pull = ed.rise.pull
        if (pull.held) continue
        if (pull.elapsed < DRIVER_RISE_SECONDS) pull.elapsed += dt
        if (pull.elapsed < DRIVER_RISE_SECONDS) continue
        elapsed = pull.elapsed - DRIVER_RISE_SECONDS
        ed.rise = undefined
      }
      ed.age += elapsed
      if (ed.age >= ed.maxAge) { tc.ejectedDrivers.splice(i, 1); continue }
      const recovery = ed.fall ? DRIVER_RECOVERY_SECONDS : DRIVER_STUMBLE_SECONDS
      const reeling = ed.age < recovery
      const travel = ed.fall ? driverSlide : stumbleDistance
      const step = travel(ed.age) - travel(ed.age - elapsed) + 30 * Math.max(0, Math.min(elapsed, ed.age - recovery))
      if (step <= 0) continue
      let dx = reeling ? ed.struckWay[0] : ed.fleeDirX
      let dz = reeling ? ed.struckWay[2] : ed.fleeDirZ
      const probeDist = reeling ? 3.5 : 6.0
      if (tc.o.land.world_kind(Math.round(ed.x + dx * probeDist), Math.round(ed.y + 8), Math.round(ed.z + dz * probeDist))) {
        const c = Math.cos(Math.PI / 3), s = Math.sin(Math.PI / 3)
        const r1x = dx * c - dz * s, r1z = dx * s + dz * c
        const r2x = dx * c + dz * s, r2z = -dx * s + dz * c
        if (!tc.o.land.world_kind(Math.round(ed.x + r1x * probeDist), Math.round(ed.y + 8), Math.round(ed.z + r1z * probeDist))) {
          dx = r1x; dz = r1z
        } else if (!tc.o.land.world_kind(Math.round(ed.x + r2x * probeDist), Math.round(ed.y + 8), Math.round(ed.z + r2z * probeDist))) {
          dx = r2x; dz = r2z
        } else {
          dx = -dx; dz = -dz
        }
        if (!reeling) { ed.fleeDirX = dx; ed.fleeDirZ = dz }
      }
      const nx = ed.x + dx * step
      const nz = ed.z + dz * step
      if (!tc.o.land.world_kind(Math.round(nx), Math.round(ed.y + 8), Math.round(nz))) {
        ed.x = nx; ed.z = nz
        const g = feetAt(nx, nz)
        if (Number.isFinite(g) && Math.abs(g - ed.y) <= 18) ed.y = g
        if (!reeling) ed.stride += step / 20
      }
      if (!reeling) ed.yaw = Math.atan2(dx, -dz)
    }
  }

  const makeEntryTarget = (car: Car, source: 'parked' | 'depot' | 'traffic'): CarEntryTarget => {
    const cab = tc.hooks.driverCabinOf(car.model)
    const m = car.model
    const front = m.motor?.front ?? m.front
    const hadOccupant = car.occupant !== 'ejected' && m.kind !== 'robotaxi' && m.kind !== 'cable' && m.kind !== 'tram' && (source === 'traffic' || isDriven(car.lifecycle) || car.occupant === 'seated')
    const measured = cab ? { seat: cab.seat, enclosed: cab.enclosed, floorY: cab.seat[1], ceilY: cab.seat[1] + cab.cabinHeight, halfW: cab.cabinHalfW } : undefined
    const ensureAwake = () => {
      const th = vehicleThingOf(car.lifecycle)
      if (isEvicted(car.lifecycle) || th?.alive || isWaking(car.lifecycle) || tc.pending.has(car)) return
      const ti = tc.traffic.indexOf(car), di = tc.depotCars.indexOf(car)
      if (ti >= 0) tc.traffic.splice(ti, 1)
      if (di >= 0) tc.depotCars.splice(di, 1)
      tc.letGo(car)
      car.kind = 'parked'
      if (hadOccupant && car.occupant !== 'ejected' && !isDriven(car.lifecycle)) {
        const next: VehicleHoldableLifecycle = { kind: 'waking', inside: true, forDrive: true }
        tc.vehicles.transition(car, isEntryHeld(car.lifecycle) ? { kind: 'entry_hold', prev: next } : next)
        // Wake directly via pending so wake() handles the spawn cleanly
        const revert: VehicleHoldableLifecycle = { kind: 'driving', queued: true, blockedByObstruction: false, resolvingBlock: false }
        tc.vehicles.transition(car, isEntryHeld(car.lifecycle) ? { kind: 'entry_hold', prev: revert } : revert)
        tc.vehicles.setOccupant(car, 'seated')
      }
      tc.pending.set(car, { inside: true })
    }
    return {
      id: `street:${car.id}`,
      get owner() { return vehicleThingOf(car.lifecycle) ?? car },
      spec: {
        size: m.size,
        front,
        seats: m.seats,
        door: huskStreet()?.driverDoorFor?.(m.id, m.size) ?? (vehicleThingOf(car.lifecycle) && tc.o.alive.driverDoor?.(vehicleThingOf(car.lifecycle)!)) ?? undefined,
        kind: m.kind,
        ...waysIn(m.id, m.size, measured),
        // (A driver is drawn in the measured cabin, and is taken hold of there.)
        ...(measured && hadOccupant ? { cabin: measured } : {}),
      },
      powertrain: m.kind === 'robotaxi' ? 'electric' : undefined,
      sample() {
        if (isEvicted(car.lifecycle)) return null
        const th = vehicleThingOf(car.lifecycle)
        if (!isLanding(car.lifecycle) && th?.alive) {
          const w = tc.o.alive.where(th)
          if (!w) return null
          const center = tc.o.alive.placeLocal?.(th, [m.size[0] * 0.5, m.size[1] * 0.5, m.size[2] * 0.5]) ?? w.at
          const speed = th.state?.horizontalSpeed ?? Math.abs(th.state?.speed ?? 0)
          return {
            alive: true, center, rot: w.rot, speed,
            placeLocal(local) {
              const p = tc.o.alive.placeLocal?.(th, local)
              if (p) return p
              const com = w.com ?? [m.size[0] * 0.5, m.size[1] / 3, m.size[2] * 0.5]
              const off = rotate(w.rot, [local[0] - com[0], local[1] - com[1], local[2] - com[2]])
              return [w.at[0] + off[0], w.at[1] + off[1], w.at[2] + off[2]]
            },
          }
        }
        const active = tc.traffic.includes(car) || tc.depotCars.includes(car) || tc.pending.has(car) || tc.living.has(car)
          || (car.slot !== undefined && tc.parked.get(car.slot) === car)
        if (!active) return null
        const q = turnOf(m, car.heading, car.pitch, car.roll ?? 0)
        const midOff = rotate(q, [0, m.size[1] * 0.5, 0])
        return {
          alive: true,
          center: [car.x + midOff[0], car.y + midOff[1], car.z + midOff[2]],
          rot: q,
          speed: Math.abs(car.v),
          placeLocal(local) {
            const off = rotate(q, [local[0] - m.size[0] * 0.5, local[1], local[2] - m.size[2] * 0.5])
            return [car.x + off[0], car.y + off[1], car.z + off[2]]
          },
        }
      },
      hasOccupant() {
        return car.occupant !== 'ejected' && m.kind !== 'robotaxi' && m.kind !== 'cable' && m.kind !== 'tram' && (isDriven(car.lifecycle) || car.occupant === 'seated')
      },
      setHold(hold) {
        // The door can finish closing after the player takes the wheel. Releasing
        // the hold must preserve the result of ejection or mount (#3213).
        tc.wrapEntryHold(car, hold)
      },
      setDoorAngle(rad, door) {
        swingDoor(car, door, rad)
        const th = vehicleThingOf(car.lifecycle)
        if (th) swingDoor(th, door, rad)
      },
      ejectOccupant(worldAt, outDir, sample, pull) {
        return ejectDriver(car, worldAt, outDir, sample, pull)
      },
      ensureAwake,
      completeMount() {
        if (isEvicted(car.lifecycle)) return 'failed'
        const th = vehicleThingOf(car.lifecycle)
        if (th?.alive && !isLanding(car.lifecycle)) {
          tc.wrapEntryHold(car, false)
          car.doorFL = 0
          th.doorFL = 0
          tc.vehicles.setOccupant(car, 'none')
          if (isDriven(car.lifecycle)) {
            tc.vehicles.transition(car, { kind: 'living_idle', thing: th })
          }
          tc.o.alive.unpilot?.(th)
          tc.o.alive.mount(th, { byPlayer: true, keepHeld: true })
          return 'mounted'
        }
        if (isWaking(car.lifecycle) || tc.pending.has(car) || isLanding(car.lifecycle)) return 'waiting'
        ensureAwake()
        return 'waiting'
      },
    }
  }

  // ── Enter-vehicle offer prompt (spatially queried via allVehicleGrid) ──
  const dropOffer = () => { if (!tc.cue) return; tc.cue = null; tc.beside?.(); tc.beside = null; offerEnter('take', null) }
  // The key pressed beside a car that nobody can get into is answered with why (#3331), for as long as there is one.
  let barred: Car | null = null, barredSide: Bearing = 'ahead', unbar: (() => void) | null = null
  const bar = (c: Car | null, why = '', side: Bearing = 'ahead') => {
    barred = c; barredSide = side
    barEnter(c && why, side)
    if (!c) { unbar?.(); unbar = null }
    else unbar ??= tc.o.input.push({ name: 'no-way-in', under: true, key: (code, e) => !e?.repeat && actions.matches('vehicle', code) && answerBarred() })
  }
  const dropCue = () => { dropOffer(); bar(null) }
  const outlined = (c: Car) => {
    tc.outline.x = c.x; tc.outline.y = c.y; tc.outline.z = c.z; tc.outline.fx = Math.cos(c.heading); tc.outline.fz = Math.sin(c.heading)
    tc.outline.halfLong = c.model.long / 2; tc.outline.halfWide = c.model.wide / 2
    return tc.outline
  }
  const gapTo = (c: Car, feet: readonly number[], look: readonly number[]) => enterRank(feet, look[0], look[2], outlined(c))
  const offer = (feet: readonly number[] | null, look: readonly number[]) => {
    const wheelOpen = typeof document !== 'undefined' && document.documentElement.classList.contains('choosing')
    if (tc.o.suppressEnter?.()) { dropCue(); return }
    let best: Car | null = null, bestSource: 'none' | 'parked' | 'depot' | 'traffic' = 'none'
    // (A living car is offered by kits/vehicles/living: of the two, the one they mean.)
    let far = tc.o.alive.near ? enterStanding('beside') ?? -Infinity : Infinity
    // Of those that cannot be taken, one they face before one they do not.
    let no: Car | null = null, noWhy = '', noSide: Bearing = 'ahead', noFar = Infinity
    if (tc.hooks.isEnabled() && feet && !tc.o.alive.riding && !wheelOpen) {
      tc.ensureAllVehicleGrid()
      const nSlots = tc.allVehicleGrid.queryRadius(feet[0], feet[2], 90, tc.vehSlotScratch)
      for (let k = 0; k < nSlots; k++) {
        const c = tc.vehicles.records[tc.vehSlotScratch[k]]
        if (!c) continue
        const inner = unwrapLifecycle(c.lifecycle)
        // One that drives past, and a bus, a trolleybus, a streetcar or a cable car, cannot be taken.
        const why = inner.kind === 'evicted' || inner.kind === 'showcase' || vehicleThingOf(c.lifecycle) ? '' : !c.model.motor ? `The ${c.model.name} can’t be driven.` : inner.kind !== 'parked' && inner.kind !== 'waking' && Math.abs(c.v) >= 25 ? TOO_FAST : ''
        if (why) {
          const d = gapTo(c, feet, look)
          if (d !== null) {
            const side = enterBearing(feet, look[0], look[2], tc.outline, c === barred ? barredSide : undefined), rank = side === 'ahead' ? d : d + 1000
            if (rank < noFar) { noFar = rank; no = c; noWhy = why; noSide = side }
          }
        }
        if (!c.model.motor) continue
        if (inner.kind === 'parked') {
          if (vehicleThingOf(c.lifecycle)) continue
          const d = gapTo(c, feet, look)
          if (d !== null && d < far) { far = d; best = c; bestSource = 'parked' }
        } else if (inner.kind === 'depot') {
          if (Math.abs(c.v) >= 25) continue
          const d = gapTo(c, feet, look)
          if (d !== null && d < far) { far = d; best = c; bestSource = 'depot' }
        } else if (inner.kind === 'driving' || inner.kind === 'uturn' || inner.kind === 'robotaxi_stuck' || inner.kind === 'retiring') {
          if (Math.abs(c.v) >= 25) continue
          const d = gapTo(c, feet, look)
          if (d !== null && d < far) { far = d; best = c; bestSource = 'traffic' }
        }
      }
    }
    bar(no, noWhy, noSide)
    if (tc.cue && tc.cue !== best) dropOffer()
    if (!best || !feet) return
    const bearing = enterBearing(feet, look[0], look[2], outlined(best), tc.cue ? enterSide('take') : undefined)
    const stopped = footStopped()
    if (tc.cue) { standEnter('take', far, bearing, stopped); return }
    const car = best, source = bestSource
    const sit = (thing: Thing) => {
      // Direct entry skips completeMount, including its handoff from the NPC.
      tc.vehicles.setOccupant(car, 'none')
      tc.o.alive.mount(thing, { byPlayer: true })
    }
    const takeIt = () => {
      if (tc.o.onEnter && source !== 'none' && tc.o.onEnter(makeEntryTarget(car, source))) {
        dropOffer()
        return
      }
      if (source === 'parked') {
        const th = vehicleThingOf(car.lifecycle)
        if (th?.alive) sit(th)
        else if (isWaking(car.lifecycle)) {
          const inner = unwrapLifecycle(car.lifecycle)
          if (inner.kind === 'waking') inner.then = sit
        } else tc.pending.set(car, { inside: true, then: sit })
        dropOffer()
        return
      }
      const ti = tc.traffic.indexOf(car), di = tc.depotCars.indexOf(car)
      if (ti < 0 && di < 0) return
      if (ti >= 0) tc.traffic.splice(ti, 1)
      if (di >= 0) tc.depotCars.splice(di, 1)
      tc.letGo(car)
      car.kind = 'parked'
      tc.pending.set(car, { inside: true, then: sit })
      dropOffer()
    }
    tc.cue = car
    offerEnter('take', { verb: source === 'parked' ? 'drive' : 'take', name: carName(car.model, car.paint), enter: takeIt }, { rank: far, bearing, stopped })
    tc.beside = tc.o.input.push({ name: 'take', under: true, key: (code, e) => { if (!actions.matches('vehicle', code) || !entersBy('take')) return false; if (!e?.repeat) takeIt(); return true } })
  }

  // ── Reactive driving: crash waking, horn reactions & near-miss detection ──
  const activeCrashLiving = () => {
    let n = 0
    for (const c of tc.living) if (vehicleCrashedAtOf(c.lifecycle) !== undefined) n++
    for (const c of tc.pending.keys()) if (vehicleCrashedAtOf(c.lifecycle) !== undefined) n++
    return n
  }
  const makeCrashRoom = (rx: number, rz: number, riding: Thing | null, spare: Thing | null, now: number) => {
    while (activeCrashLiving() >= MAX_CRASH_LIVING) {
      let victim: Car | null = null, worst = -Infinity
      for (const c of tc.living) {
        const crashedAt = vehicleCrashedAtOf(c.lifecycle)
        const th = vehicleThingOf(c.lifecycle)
        if (crashedAt === undefined || !th || th === riding || th === spare) continue
        const w = tc.o.alive.where(th)
        const d = w ? Math.hypot(w.at[0] - rx, w.at[2] - rz) : 9999
        const still = !c.going || Number.isNaN(c.going.x) ? 0 : Math.hypot(c.going.vx, c.going.vz) < 5 ? 1000 : 0
        const score = still + d * 0.05 + (now - crashedAt)
        if (score > worst) { worst = score; victim = c }
      }
      if (victim) { tc.sleep(victim); tc.sentAwayStat++; continue }
      let pendVictim: Car | null = null, oldest = Infinity
      for (const c of tc.pending.keys()) {
        const crashedAt = vehicleCrashedAtOf(c.lifecycle)
        if (crashedAt !== undefined && crashedAt < oldest) { oldest = crashedAt; pendVictim = c }
      }
      if (pendVictim) { tc.pending.delete(pendVictim); tc.freeVehicle(pendVictim); tc.sentAwayStat++; continue }
      return false
    }
    return true
  }

  const reaches = (m: Mover, c: Car, cfx: number, cfz: number, cHalfL: number, cHalfW: number, ahead: number) => {
    tc.TOUCH.gap = tc.obbOverlap(m.x, m.z, m.fx, m.fz, m.halfL, m.halfW, c.x, c.z, cfx, cfz, cHalfL, cHalfW)
    tc.TOUCH.touches = tc.TOUCH.gap <= CONTACT_BAND
    tc.TOUCH.nx = tc.OBB.nx; tc.TOUCH.nz = tc.OBB.nz
    if (tc.TOUCH.touches) return
    const vx = m.vx - cfx * c.v, vz = m.vz - cfz * c.v, far = Math.hypot(vx, vz) * ahead
    if (far <= CONTACT_BAND || vx * tc.OBB.nx + vz * tc.OBB.nz <= 0) return
    const steps = Math.min(8, Math.ceil(far / 10))
    for (let k = 1; k <= steps; k++) {
      const t = (ahead * k) / steps
      if (tc.obbOverlap(m.x + vx * t, m.z + vz * t, m.fx, m.fz, m.halfL, m.halfW, c.x, c.z, cfx, cfz, cHalfL, cHalfW) <= CONTACT_BAND) { tc.TOUCH.touches = true; tc.TOUCH.nx = tc.OBB.nx; tc.TOUCH.nz = tc.OBB.nz; return }
    }
  }
  /** Where the two are seen to meet. */
  const between = (m: Mover, c: Car): [number, number, number] => [(m.x + c.x) * 0.5, Math.max(m.y + m.thing.size[1] * 0.5, c.y + c.model.size[1] * 0.4), (m.z + c.z) * 0.5]
  const shove = (m: Mover, x: number, y: number, z: number) => {
    tc.o.alive.kick(m.thing, [x, y, z])
    m.vx += x; m.vz += z
    const g = m.ridden ? tc.rideMotion : m.car?.going
    if (g) { g.vx = m.vx; g.vz = m.vz }
  }

  // The ridden car is about to meet one that wakes for it. How hard, and whether at all, the solver says when they touch
  // (#2017), and until then nothing is heard or paid. With the tuner's `crashFeel` at 0 it is all told ahead, by how fast they close.
  const felt = () => (tc.o.alive.tune?.crashFeel ?? 1) >= 0.5
  const awaited: { car: Car; by: number; ridden: boolean; since: number; met: boolean }[] = []
  /** Two cars met: who is near takes fright, and traffic round it holds back. */
  const frighten = (at: [number, number, number], radius: number, now: number) => {
    tc.crashCountStat++
    tc.crashShocks.push({ at, radius, t: tc.o.clock() })
    if (tc.crashShocks.length > 16) tc.crashShocks.shift()
    for (const tCar of tc.traffic) if (Math.hypot(tCar.x - at[0], tCar.z - at[2]) < 260) tCar.shaken = now - 2.5
  }
  let heardTo: Struck | undefined
  const tellMet = (now: number) => {
    const list = tc.o.alive.struck ?? [], from = heardTo ? list.lastIndexOf(heardTo) + 1 : 0
    heardTo = list[list.length - 1]
    for (let k = awaited.length - 1; k >= 0; k--) {
      const { car: c, by, ridden, since, met } = awaited[k]
      const id = vehicleThingOf(c.lifecycle)?.id
      let hit: Struck | undefined, took = MET_FROM
      for (let i = from; !met && i < list.length; i++) {
        const s = list[i], lost = s.a === by && s.b === id ? s.took[0] : s.b === by && s.a === id ? s.took[1] : 0
        if (lost > took) { hit = s; took = lost }
      }
      if (hit) frighten([...hit.at], 14 + blowForce(took) * 24, now)
      // (With nobody in it any more, it is not the player's crash.)
      if (hit && ridden && tc.o.alive.riding?.id === by) tc.o.onCrash?.({ at: [...hit.at], speed: took, force: blowForce(took), car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: true, ridden: true, thingId: by, answered: true })
      if (hit || Math.abs(now - since) > 3 || isEvicted(c.lifecycle)) awaited.splice(k, 1)
    }
  }

  const reactiveDrive = (dt: number, solverPending = false) => {
    if (dt <= 0) return
    const now = tc.simTimeNow()
    tellMet(now)
    for (let i = tc.hornQueue.length - 1; i >= 0; i--) {
      if (now < tc.hornQueue[i].when) continue
      const h = tc.hornQueue.splice(i, 1)[0]
      tc.hornResponsesStat++
      tc.o.onHorn?.({ at: h.at, pitch: h.pitch, annoyed: h.annoyed })
    }
    tc.movers.length = 0
    const riding = tc.o.alive.riding, rw = riding && (tc.o.alive.where(riding, 'solver') ?? tc.o.alive.where(riding))
    if (!riding && tc.prevRideId) { tc.prevRideId = 0; tc.rideMotion = undefined; tc.hornWas = false }
    let speedKmh = 0, speedCellsForDisplay = 0, vDirX = 1, vDirZ = 0
    if (riding && rw) {
      const rx = rw.at[0], ry = rw.at[1], rz = rw.at[2]
      const rfx = rw.front[0], rfz = rw.front[2]
      const stateSp = riding.state?.speed ?? 0
      if (riding.id !== tc.prevRideId || !tc.rideMotion) {
        tc.prevRideId = riding.id
        tc.rideMotion = { x: rx, z: rz, vx: rfx * stateSp, vz: rfz * stateSp, dt: 0 }
      } else {
        followed(tc.rideMotion, rx, rz, dt, riding.state?.horizontalSpeed)
      }
      const { vx: rvx, vz: rvz } = tc.rideMotion
      const speedCells = Math.max(Math.hypot(rvx, rvz), Math.abs(stateSp))
      speedCellsForDisplay = speedCells
      speedKmh = Math.max(speedKmhFromCells(speedCells, tc.placeConfig.cellSizeM), tc.o.alive.telemetry?.kmh ?? 0)
      const vLen = Math.hypot(rvx, rvz)
      vDirX = vLen > 8 ? rvx / vLen : rfx; vDirZ = vLen > 8 ? rvz / vLen : rfz
      const isDrive = (riding.controls ?? 'drive') === 'drive'
      tc.movers.push({ thing: riding, car: null, ridden: true, x: rx, y: ry - riding.size[1] * 0.5, z: rz, fx: rfx, fz: rfz, halfL: (riding.motor.front < 2 ? riding.size[0] : riding.size[2]) * 0.5, halfW: (riding.motor.front < 2 ? riding.size[2] : riding.size[0]) * 0.5, vx: rvx, vz: rvz })

      if (isDrive) {
        const honking = actions.held(tc.o.input, 'horn')
        if (honking && (!tc.hornWas || now - tc.lastHornPulse >= 1.15)) {
          tc.lastHornPulse = now
          tc.hornPulse = { x: rx, y: ry - riding.size[1] * 0.5, z: rz, fx: rfx, fz: rfz, t: now }
          let responder: Car | null = null, bestScore = Infinity
          const nTr = tc.trafficGrid.queryRadius(rx, rz, HORN_CAR_REACH + 20, tc.trIdxScratch)
          for (let k = 0; k < nTr; k++) {
            const c = tc.vehicles.records[tc.trIdxScratch[k]]
            if (!c || c.kind !== 'traffic' || isEvicted(c.lifecycle) || vehicleThingOf(c.lifecycle) || isWaking(c.lifecycle)) continue
            const dx = c.x - rx, dz = c.z - rz
            if (Math.abs(dx) > HORN_CAR_REACH || Math.abs(dz) > HORN_CAR_REACH) continue
            const d = Math.hypot(dx, dz)
            if (d > HORN_CAR_REACH || Math.abs(c.y - (ry - riding.size[1] * 0.5)) > 35) continue
            const ahead = dx * rfx + dz * rfz, across = Math.abs(dx * (-rfz) + dz * rfx)
            if (ahead > -10 && ahead < 240 && across < 50 && c.v < 22) c.honked = now
            if (d < 185 && now - (c.honkedBack ?? -99) > 8.0) {
              const score = d - (c.v < 12 ? 35 : 0) - (ahead > 0 && across < 45 ? 25 : 0)
              if (score < bestScore) { bestScore = score; responder = c }
            }
          }
          if (responder && now - tc.lastTrafficHorn >= 3.2) {
            tc.lastTrafficHorn = now
            responder.honkedBack = now
            const heavy = responder.model.kind === 'bus' || responder.model.kind === 'trolley' || responder.model.kind === 'truck'
            const pitch = heavy ? 235 + chance(responder.seed, 41) * 65 : 345 + chance(responder.seed, 41) * 145
            const annoyed = responder.v < 12 || (responder.held ?? 0) > 2
            tc.hornQueue.push({ at: [responder.x, responder.y + 8, responder.z], pitch, annoyed, when: now + 0.22 + chance(responder.seed, 42) * 0.26 })
          }
        }
        tc.hornWas = honking
      }
    }

    // Horn input is live even when the worker is behind. Contact response
    // must wait for the in-flight step before queuing another impulse.
    if (solverPending) return
    for (const c of tc.living) {
      const th = vehicleThingOf(c.lifecycle)
      if (!th || th === riding || !(isThrown(c.lifecycle) || isDriven(c.lifecycle))) continue
      const w = tc.o.alive.where(th, 'solver') ?? tc.o.alive.where(th)
      if (!w || w.at[1] - c.y > SKY / 2) continue
      const g = c.going ??= { x: w.at[0], z: w.at[2], vx: 0, vz: 0, dt: 0 }
      followed(g, w.at[0], w.at[2], dt, th.state?.horizontalSpeed)
      if (Math.hypot(g.vx, g.vz) < 3) continue
      tc.movers.push({ thing: th, car: c, ridden: false, x: w.at[0], y: w.at[1] - c.model.size[1] * 0.5, z: w.at[2], fx: w.front[0], fz: w.front[2], halfL: c.model.long * 0.5, halfW: c.model.wide * 0.5, vx: g.vx, vz: g.vz })
    }
    if (!tc.movers.length) return

    const nearMissEligible = speedKmh > NEAR_MISS_MIN_KMH
    const tryNearMiss = (m: Mover, id: number, cx: number, cy: number, cz: number, cfx: number, cfz: number, cHalfL: number, cHalfW: number, gap: number) => {
      if (!nearMissEligible || gap <= 1.0 || gap > NEAR_MISS_MAX_GAP) return
      if (now - (tc.nearMissAt.get(id) ?? -99) < NEAR_MISS_COOL) return
      const dx = cx - m.x, dz = cz - m.z
      const alongDist = dx * vDirX + dz * vDirZ
      const cAlongHalf = cHalfL * Math.abs(cfx * vDirX + cfz * vDirZ) + cHalfW * Math.abs(-cfz * vDirX + cfx * vDirZ)
      if (alongDist > m.halfL + cAlongHalf * 0.45 || alongDist < -(m.halfL + cAlongHalf + 10)) return
      tc.nearMissAt.set(id, now)
      if (tc.nearMissAt.size > 128) for (const [k, atT] of tc.nearMissAt) if (now - atT > 10) tc.nearMissAt.delete(k)
      tc.nearMissCountStat++
      const top = m.y + m.thing.size[1] * 0.5
      const effectiveCells = Math.max(speedCellsForDisplay, speedKmh / (tc.placeConfig.cellSizeM * 3.6))
      tc.nearMissCb?.({
        speedKmh: Math.round(speedKmh * 10) / 10,
        speedDisplay: Math.round(speedInPlaceUnit(effectiveCells, tc.placeConfig) * 10) / 10,
        speedUnit: tc.placeConfig.speedUnit,
        clearance: Math.round((gap / 10) * 100) / 100,
        at: [(m.x + cx) * 0.5, Math.max(top, cy + 8), (m.z + cz) * 0.5],
      })
    }

    const checkCar = (m: Mover, c: Car) => {
      if (isEvicted(c.lifecycle) || m.car === c || vehicleThingOf(c.lifecycle)) return
      const speed = Math.hypot(m.vx, m.vz), scan = CRASH_SCAN + speed * tc.wakeLag
      const dx = c.x - m.x, dz = c.z - m.z
      if (Math.abs(dx) > scan || Math.abs(dz) > scan) return
      if (Math.abs(c.y - m.y) > 35) return
      const dist = Math.hypot(dx, dz)
      if (dist > scan) return
      const cfx = Math.cos(c.heading), cfz = Math.sin(c.heading)
      const cHalfL = c.model.long * 0.5, cHalfW = c.model.wide * 0.5
      if (isWaking(c.lifecycle) || tc.pending.has(c)) {
        const gap = tc.obbOverlap(m.x, m.z, m.fx, m.fz, m.halfL, m.halfW, c.x, c.z, cfx, cfz, cHalfL, cHalfW)
        // Only a stalled spawn can still be pending past the contact band.
        // Stop further travel into its frozen footprint without bouncing out.
        // Once placed, even a body whose pose has yet to arrive belongs to the solver.
        if (gap < -CONTACT_BAND) {
          const { nx, nz } = tc.OBB
          const into = m.vx * nx + m.vz * nz
          if (into > 0) shove(m, -nx * into, 0, -nz * into)
          // It stopped this one, and the solver knows nothing of that: this is the crash, once for each that runs into it.
          const known = awaited.find((a) => a.car === c && a.by === m.thing.id)
          if (into > MET_FROM && felt() && !known?.met) {
            if (known) known.met = true
            else awaited.push({ car: c, by: m.thing.id, ridden: m.ridden, since: now, met: true })
            const at = between(m, c)
            frighten([...at], 14 + blowForce(into) * 24, now)
            if (!m.ridden) return
            tc.o.alive.hit(m.thing, at, [nx, 0, nz], into, into * 120, [-nx * into, 0, -nz * into])
            tc.o.onCrash?.({ at, speed: into, force: blowForce(into), car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: true, ridden: true, thingId: m.thing.id })
            tc.o.onPlayerCollision?.(into, [m.x, m.y, m.z], true)
          }
        }
        return
      }
      if (c.model.motor && !wakesCoarseHero(c.model) && dist < scan - 10) {
        const ext = lods(c.model)
        if (ext.length) bornOf(c.model, c.paint, ext[ext.length - 1].i, true)
      }
      const frame = dt * 1.5, far = tc.wakeLag * Math.max(0, Math.min(1, (speed - 60) / 120))
      reaches(m, c, cfx, cfz, cHalfL, cHalfW, c.model.motor ? Math.max(frame, far) : frame)
      const gap = tc.TOUCH.gap
      if (!tc.TOUCH.touches) { if (m.ridden && now - (c.hitAt ?? -99) > 3.0) tryNearMiss(m, c.id, c.x, c.y, c.z, cfx, cfz, cHalfL, cHalfW, gap); return }
      const nx = tc.TOUCH.nx, nz = tc.TOUCH.nz
      const cvx = cfx * c.v, cvz = cfz * c.v
      const relVx = m.vx - cvx, relVz = m.vz - cvz
      const relSpeed = Math.hypot(relVx, relVz)
      const closing = relVx * nx + relVz * nz
      const routeBound = !c.model.motor || (tc.racing && c.racer !== undefined)
      const cooling = now - (c.hitAt ?? -99) <= 0.45
      if (routeBound && (cooling || (closing <= 0 && gap < 0))) {
        // Don't queue corrections repeatedly against the same worker pose.
        const motion = m.ridden ? tc.rideMotion : m.car?.going
        if (motion?.dt) return
        // Steering can rotate the nose into the bus even as the centre moves
        // away. Restore up to one cell of clearance over two 30 Hz frames.
        const clearance = Math.min(CONTACT_BAND, Math.max(0, CONTACT_BAND - gap))
        const stop = closing + clearance * 15
        if (stop > 0) shove(m, -nx * stop, 0, -nz * stop)
        return
      }
      if (closing <= 0) return
      const hitAt = between(m, c)
      const force = Math.min(1, Math.max(0.18, relSpeed / 150))
      // A slowly rolling wreck only needs to wake its neighbour at contact.
      if (c.model.motor && !m.ridden && closing < ROLLS && gap > CONTACT_BAND) return
      if (!routeBound) {
        const by = tc.movers[0].ridden ? tc.movers[0] : m
        makeCrashRoom(by.x, by.z, riding, m.thing, now)
        if (c.kind === 'traffic') { const idx = tc.traffic.indexOf(c); if (idx >= 0) tc.traffic.splice(idx, 1); tc.letGo(c); c.kind = 'parked' }
        const di = tc.depotCars.indexOf(c)
        if (di >= 0) { tc.depotCars.splice(di, 1); c.kind = 'parked' }
        tc.releaseParkedSlot(c, true)
        // Hand off the incoming velocity. The two hulls exchange momentum and
        // take damage together in the fixed step, even if the wake is late.
        c.hitAt = now
        const how: Waking = { inside: false, push: [cvx, 0, cvz], asked: performance.now() / 1000, crashedAt: now }
        tc.pending.set(c, how)
        void tc.wake(c, how)
        if (felt()) {
          for (let k = awaited.length - 1; k >= 0; k--) if (awaited[k].car === c) awaited.splice(k, 1)
          awaited.push({ car: c, by: m.thing.id, ridden: m.ridden, since: now, met: false })
          return
        }
        frighten(hitAt, 14 + force * 24, now)
        if (m.ridden || closing > 30) tc.o.onCrash?.({ at: hitAt, speed: relSpeed, force, car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: true, ridden: m.ridden, thingId: m.thing.id })
        if (m.ridden) tc.o.onPlayerCollision?.(closing, [m.x, m.y, m.z], true)
      } else {
        c.hitAt = now
        // Route-bound vehicles never become solver bodies. Only velocity into
        // their face can rebound. A fast scrape must not convert travel along it
        // into a sideways or upward launch.
        const bounce = closing * (m.ridden ? 1.25 : 1.15)
        shove(m, -nx * bounce, 0, -nz * bounce)
        if (m.ridden || closing > 30) {
          tc.o.alive.hit(m.thing, hitAt, [nx, 0, nz], closing, closing * 120, [-nx * bounce, 0, -nz * bounce])
          tc.crashShocks.push({ at: hitAt, radius: 14 + force * 20, t: tc.o.clock() })
          if (tc.crashShocks.length > 16) tc.crashShocks.shift()
          // (A bus brushed at speed is no crash at that speed: it is as hard as what the car was thrown back by.)
          tc.o.onCrash?.({ at: hitAt, ...(felt() ? { speed: bounce, force: blowForce(bounce) } : { speed: relSpeed, force }), car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: false, ridden: m.ridden, thingId: m.thing.id })
          if (m.ridden) tc.o.onPlayerCollision?.(closing, [m.x, m.y, m.z], true)
        }
      }
    }

    tc.ensureAllVehicleGrid()
    for (const m of tc.movers) {
      const mScan = CRASH_SCAN + Math.hypot(m.vx, m.vz) * tc.wakeLag
      const nSlots = tc.allVehicleGrid.queryRadius(m.x, m.z, mScan + 40, tc.vehSlotScratch)
      for (let k = 0; k < nSlots; k++) {
        const c = tc.vehicles.records[tc.vehSlotScratch[k]]
        if (!c || c.lifecycle.kind === 'showcase') continue
        if (Math.abs(c.x - m.x) <= mScan && Math.abs(c.z - m.z) <= mScan) checkCar(m, c)
      }
    }

    const rider = tc.movers[0]?.ridden ? tc.movers[0] : null
    if (rider && nearMissEligible) {
      for (const c of tc.living) {
        const th = vehicleThingOf(c.lifecycle)
        if (!th || th === riding) continue
        const cw = tc.o.alive.where(th)
        if (!cw || Math.abs(cw.at[0] - rider.x) > CRASH_SCAN || Math.abs(cw.at[2] - rider.z) > CRASH_SCAN || Math.abs(cw.at[1] - c.model.size[1] * 0.5 - rider.y) > 35) continue
        const gap = tc.obbOverlap(rider.x, rider.z, rider.fx, rider.fz, rider.halfL, rider.halfW, cw.at[0], cw.at[2], cw.front[0], cw.front[2], c.model.long * 0.5, c.model.wide * 0.5)
        tryNearMiss(rider, c.id, cw.at[0], cw.at[1], cw.at[2], cw.front[0], cw.front[2], c.model.long * 0.5, c.model.wide * 0.5, gap)
      }
    }
  }

  // ── Square eviction hook (called from world-graph.ts) ──
  const footBand: [number, number, number, number] = [0, 0, 0, 0], footOut: [number, number] = [0, 0]
  const pushOutFoot: Street['pushOutFoot'] = (x, y, z, radius = 3.0, out) => {
    if (!tc.hooks.isEnabled() || radius <= 0) return null
    let px = x, pz = z, hitSpeed = 0
    const pushCar = (c: Car) => {
      if (isEvicted(c.lifecycle)) return
      const th = vehicleThingOf(c.lifecycle)
      if (th && th.alive) {
        if (!isLanding(c.lifecycle)) return
        const w = tc.o.alive.where(th)
        if (w && w.at[1] - c.y <= SKY / 2) return
      }
      const maxHalf = Math.max(c.model.long, c.model.wide) * 0.5 + radius + 2
      if (y >= c.y + c.model.size[1] + maxHalf || y + 17 + maxHalf <= c.y) return
      const dx = px - c.x, dz = pz - c.z
      if (Math.abs(dx) > maxHalf || Math.abs(dz) > maxHalf) return
      const hx = Math.cos(c.heading), hz = Math.sin(c.heading)
      const rx = -hz, rz = hx
      // How high the feet are over the road the car stands on, there: up a street its nose is higher than its middle.
      const along = dx * hx + dz * hz, over = y - c.y - along * Math.tan(c.pitch)
      // What of it stands between what they step up and the top of their head.
      const band = bandOf(outlineOf(c.model), over + FOOT_STEP, over + 17, footBand)
      if (!band) return
      sidesOf(c.model.front, band)
      if (!outOfBand(band, along, dx * rx + dz * rz, radius, footOut)) return
      const [outX, outZ] = footOut
      px += outX * hx + outZ * rx
      pz += outX * hz + outZ * rz
      hitSpeed = Math.max(hitSpeed, c.v * outX / (Math.hypot(outX, outZ) || 1))
    }
    tc.ensureAllVehicleGrid()
    const nSlots = tc.allVehicleGrid.queryRadius(x, z, radius + 90, tc.vehSlotScratch)
    for (let k = 0; k < nSlots; k++) {
      const c = tc.vehicles.records[tc.vehSlotScratch[k]]
      if (c && c.lifecycle.kind !== 'showcase') pushCar(c)
    }
    if (hitSpeed > 0) tc.o.onPlayerCollision?.(hitSpeed, [x, y, z], false)
    const sepX = px - x, sepZ = pz - z
    if (sepX === 0 && sepZ === 0) return null
    if (out) { out[0] = sepX; out[1] = 0; out[2] = sepZ; return out }
    return [sepX, 0, sepZ]
  }

  const raycast: Street['raycast'] = (from, dir, maxDist) => {
    if (!tc.hooks.isEnabled() || !Number.isFinite(maxDist) || maxDist <= 0) return null
    const lenD = Math.hypot(dir[0], dir[1], dir[2])
    if (!Number.isFinite(lenD) || lenD < 1e-12) return null
    const dx = dir[0] / lenD, dy = dir[1] / lenD, dz = dir[2] / lenD
    const unitDir: [number, number, number] = [dx, dy, dz]
    let best = maxDist
    let hit: StreetCarHit | null = null
    const check = (c: Car) => {
      if (isEvicted(c.lifecycle) || (vehicleThingOf(c.lifecycle) && !isLanding(c.lifecycle))) return
      const sy = c.model.size[1]
      const boundR = 0.5 * Math.hypot(c.model.size[0], sy, c.model.size[2]) + 1
      const cx = c.x - from[0], cy = c.y + sy * 0.5 - from[1], cz = c.z - from[2]
      const alongDist = cx * dx + cy * dy + cz * dz
      if (alongDist < -boundR || alongDist > best + boundR) return
      if (cx * cx + cy * cy + cz * cz - alongDist * alongDist > boundR * boundR) return
      const q = turnOf(c.model, c.heading, c.pitch, c.roll ?? 0)
      const res = intersectRayObb(from, unitDir, best, obbFromBottomCenter([c.x, c.y, c.z], q, c.model.size))
      if (res && res.dist < best) {
        best = res.dist
        const glassHit = res.pos[1] > c.y + c.model.size[1] * 0.52
        hit = {
          id: c.id,
          kind: c.kind,
          living: false,
          ...(c.emergency ? { emergency: c.emergency } : {}),
          pos: res.pos,
          normal: res.normal,
          dist: res.dist,
          material: glassHit ? MAT.GLASS : MAT.STEEL,
        }
      }
    }
    const endX = from[0] + dx * maxDist, endZ = from[2] + dz * maxDist
    tc.ensureAllVehicleGrid()
    const nSlots = tc.allVehicleGrid.queryAabb(
      Math.min(from[0], endX) - 70, Math.min(from[2], endZ) - 70,
      Math.max(from[0], endX) + 70, Math.max(from[2], endZ) + 70,
      tc.vehSlotScratch,
    )
    for (let k = 0; k < nSlots; k++) {
      const c = tc.vehicles.records[tc.vehSlotScratch[k]]
      if (c) check(c)
    }
    return hit
  }

  const glassAt: NonNullable<Street['glassAt']> = (carId, at, normal, origin, dir) => {
    const c = tc.vehicles.getById(carId)
    if (!c || isEvicted(c.lifecycle) || vehicleThingOf(c.lifecycle)) return null
    return parkedGlassAt(c, at, normal, origin, dir)
  }

  const hitCar: Street['hitCar'] = (carId, at, dir, weapon, normal, shot) => {
    const simTime = tc.simTimeNow()
    const c = tc.vehicles.getById(carId)
    if (!c || isEvicted(c.lifecycle)) return false

    const dl = Math.hypot(dir[0], dir[1], dir[2])
    const d: [number, number, number] = dl > 1e-12 ? [dir[0] / dl, dir[1] / dl, dir[2] / dl] : [1, 0, 0]
    const nl = normal ? Math.hypot(normal[0], normal[1], normal[2]) : 0
    const norm: [number, number, number] = nl > 1e-12 && normal
      ? [normal[0] / nl, normal[1] / nl, normal[2] / nl]
      : [-d[0], 0.1, -d[2]]
    const hitAt: [number, number, number] = [at[0], at[1], at[2]]

    if (weapon === 'laser' && simTime - (c.hitAt ?? -99) < 0.16) return true
    c.hitAt = simTime

    const isHeavy = weapon === 'cannon' || weapon === 'rocket'
    const glassHit = hitAt[1] > c.y + c.model.size[1] * 0.52
    const pushSpeed = weapon === 'rocket' ? 165 : weapon === 'cannon' ? 150 : weapon === 'rifle' ? 0.5 : 0
    const pushUp = weapon === 'rocket' ? 55 : weapon === 'cannon' ? 16 : 0
    const hitSpeed = weapon === 'rocket' ? 115 : weapon === 'cannon' ? 105 : weapon === 'rifle' ? 38 : 32
    const hitPush = weapon === 'rocket' ? 11000 : weapon === 'cannon' ? 9500 : weapon === 'rifle' ? 2400 : 1800
    const force = weapon === 'rocket' ? 0.95 : weapon === 'cannon' ? 0.85 : weapon === 'rifle' ? 0.28 : 0.22
    const soundSpeed = isHeavy ? 95 : glassHit ? 65 : 34
    c.beamFlash = Math.max(c.beamFlash ?? 0, simTime + (isHeavy ? 2.0 : weapon === 'rifle' ? 1.2 : 0.6))

    const applyStreetHit = streetShotLander(tc.o.alive, weapon, hitAt, norm, d, hitSpeed, hitPush, shot)

    const th = vehicleThingOf(c.lifecycle)
    if (th?.alive) {
      applyStreetHit(th)
      if (isHeavy) tc.o.alive.kick(th, [d[0] * pushSpeed, pushUp, d[2] * pushSpeed])
      const inner = unwrapLifecycle(c.lifecycle)
      const prevCrashed = vehicleCrashedAtOf(c.lifecycle)
      const next: VehicleHoldableLifecycle = inner.kind === 'landing'
        ? { ...inner, thrown: true, crashedAt: prevCrashed ?? simTime }
        : { kind: 'thrown', thing: th, crashedAt: prevCrashed ?? simTime }
      tc.vehicles.transition(c, isEntryHeld(c.lifecycle) ? { kind: 'entry_hold', prev: next } : next)
      if (c.slot !== undefined) tc.releaseParkedSlot(c, true)
      tc.o.onCrash?.({ at: hitAt, speed: soundSpeed, force, car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: true, ridden: false, thingId: th.id })
      return true
    }

    if (c.model.motor && !(tc.racing && c.racer !== undefined)) {
      const wasMoving = c.kind === 'traffic' ? c.v : 0
      let px = Math.cos(c.heading) * wasMoving + d[0] * pushSpeed
      let pz = Math.sin(c.heading) * wasMoving + d[2] * pushSpeed
      const ph = Math.hypot(px, pz)
      if (ph > 420) { px = (px * 420) / ph; pz = (pz * 420) / ph }
      makeCrashRoom(c.x, c.z, tc.o.alive.riding, null, simTime)
      if (c.kind === 'traffic') { const idx = tc.traffic.indexOf(c); if (idx >= 0) tc.traffic.splice(idx, 1); tc.letGo(c); c.kind = 'parked' }
      const di = tc.depotCars.indexOf(c)
      if (di >= 0) { tc.depotCars.splice(di, 1); c.kind = 'parked' }
      const si = tc.showcase.indexOf(c)
      if (si >= 0) tc.showcase.splice(si, 1)
      tc.releaseParkedSlot(c, true)
      if (!wakesCoarseHero(c.model)) {
        const ext = lods(c.model)
        if (ext.length) bornOf(c.model, c.paint, ext[ext.length - 1].i, true)
      }
      const existing = tc.pending.get(c)
      if (existing) {
        if (isHeavy) {
          const prev = existing.push ?? [0, 0, 0]
          let nx = prev[0] + d[0] * pushSpeed, nz = prev[2] + d[2] * pushSpeed
          const nh = Math.hypot(nx, nz)
          if (nh > 420) { nx = (nx * 420) / nh; nz = (nz * 420) / nh }
          existing.push = [nx, Math.max(prev[1], pushUp), nz]
        }
        const prevThen = existing.then
        existing.then = (thing: Thing) => { prevThen?.(thing); applyStreetHit(thing) }
      } else {
        const how: Waking = {
          inside: false,
          push: [px, pushUp, pz],
          asked: performance.now() / 1000,
          crashedAt: simTime,
          then: (thing: Thing) => applyStreetHit(thing),
        }
        tc.pending.set(c, how)
        void tc.wake(c, how)
      }
      if (isHeavy) for (const tCar of tc.traffic) if (Math.hypot(tCar.x - hitAt[0], tCar.z - hitAt[2]) < 260) tCar.shaken = simTime - 2.5
      if ((weapon === 'rifle' || isHeavy) && simTime - (c.honkedBack ?? -99) > 6.0) {
        c.honkedBack = simTime
        const heavyHorn = c.model.kind === 'bus' || c.model.kind === 'trolley' || c.model.kind === 'truck'
        const pitch = heavyHorn ? 235 + chance(c.seed, 41) * 65 : 345 + chance(c.seed, 41) * 145
        tc.o.onHorn?.({ at: [c.x, c.y + 8, c.z], pitch, annoyed: true })
      }
      tc.o.onCrash?.({ at: hitAt, speed: soundSpeed, force, car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: true, ridden: false, thingId: undefined })
      return true
    }

    c.shaken = simTime
    if (c.kind === 'traffic' && (weapon === 'rifle' || isHeavy) && simTime - (c.honkedBack ?? -99) > 6.0) {
      c.honkedBack = simTime
      const heavyHorn = c.model.kind === 'bus' || c.model.kind === 'trolley' || c.model.kind === 'truck'
      tc.o.onHorn?.({ at: [c.x, c.y + 8, c.z], pitch: heavyHorn ? 235 : 380, annoyed: true })
    }
    tc.o.onCrash?.({ at: hitAt, speed: soundSpeed, force, car: carName(c.model, c.paint), carId: c.id, emergency: c.emergency, woke: false, ridden: false, thingId: undefined })
    return true
  }
  return {
    probe, shaken, ejectDriver, stepEjectedDrivers, makeEntryTarget,
    dropCue, gapTo, offer, activeCrashLiving, makeCrashRoom,
    reaches, shove, reactiveDrive, pushOutFoot, raycast, hitCar, glassAt,
  }
}
