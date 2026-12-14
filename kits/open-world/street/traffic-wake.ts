// Vehicle wake/sleep lifecycle, fine-look part building, landing, reachability, and pass-by audio.
import { BUDGET, DEVICE } from '../../../engine/page/bay.ts'
import type { View } from '../../../engine/page/march.ts'
import type { Fine, Making } from '../../../engine/page/living.ts'
import { vehicleHero, type VehicleHero } from '../../../engine/page/hero-vehicle.ts'
import { unrun } from '../../../engine/page/runs.ts'
import { kitStats } from '../../../engine/page/look-kit.ts'
import {
  DRAWN,
  DRIVEN,
  FOOT_PARKED_CAP,
  FOOT_PARKED_WAKE_RADIUS,
  FOOT_PARKED_WAKE_Y,
  RACE_WRECK_LINE,
  RACE_WRECK_SHOVE,
  SKY,
  carName,
  speedKmhFromCells,
  type Car,
  type Look,
  type Model,
  type VehicleHoldableLifecycle,
  type Waking,
} from './types.ts'
import {
  VF_PASS_HEARD,
  isDriven,
  isEntryHeld,
  isEvicted,
  isLanding,
  isThrown,
  isWaking,
  unwrapLifecycle,
  vehicleCrashedAtOf,
  vehicleThenOf,
  vehicleThingOf,
  vehicleToDriveOf,
} from './vehicles.ts'
import { parkedClear, planParkedWakes, raceLineNear, raceWreckRule } from './geometry.ts'
import { rotate, turnOf, type FineCells } from './models-render.ts'
import { RACE_WRECK_GONE, type TrafficShared } from './traffic-state.ts'

export function createTrafficWake(tc: TrafficShared) {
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
    streetMesh,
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
  const drivenCar = (id: number): Car | undefined => {
    const c = tc.vehicles.getById(id)
    if (c && tc.living.has(c) && isDriven(c.lifecycle)) return c
    return undefined
  }

  const wakeReady = (c: Car, inside: boolean): boolean => {
    if (!c.model.motor) return false
    if (wakesCoarseHero(c.model)) return true
    const parts = wakeParts(c.model, inside)
    return parts.every(({ i }) => bornOf(c.model, c.paint, i, true) !== null)
  }

  const buildFineParts = (m: Model, paint: number, parts: readonly { l: Look; i: number }[], looksArr: readonly FineCells[], outside: ReadonlySet<number>): Fine[] => {
    return parts.map(({ l, i }, k) => {
      const got = looksArr[k]
      const pre = bornOf(m, paint, i, true)
      let carvedFallback: Uint16Array | undefined
      if (pre) {
        if (got.wheelProfile && carvedProfiles.has(`${m.id}/${paint}/${i}`)) {
          tc.o.faces?.(got.cells, l.size, pre)
        } else if (got.wheelProfile) {
          let preKey = preFallbackKeys.get(pre)
          if (!preKey) {
            preKey = new Uint16Array(0)
            preFallbackKeys.set(pre, preKey)
            tc.o.faces?.(preKey, l.size, pre)
          }
          carvedFallback = preKey
        } else {
          tc.o.faces?.(got.cells, l.size, pre)
        }
      }
      const surface = got.wheelProfile ? got.carvedSurface : l.surface
      return {
        size: l.size, per: l.per, low: l.low, cells: got.cells,
        ...(m.detailId && outside.has(i) ? { detail: m.detailId } : {}),
        ...(surface ? { surface } : {}),
        ...(got.wheelProfile ? { wheelProfile: got.wheelProfile } : {}),
        ...(carvedFallback ? { carvedFallback } : {}),
        ...(got.kit ? { kit: got.kit } : {}),
      }
    })
  }

  const wake = async (c: Car, o2: Waking): Promise<boolean> => {
    const motor = c.model.motor
    const curThing = vehicleThingOf(c.lifecycle)
    if (isEvicted(c.lifecycle) || curThing || isWaking(c.lifecycle) || !motor) return !!curThing
    const prevInner = unwrapLifecycle(c.lifecycle)
    // A car put down on coarse ground has never been asked whether it stands against furniture (#1740). It is asked now,
    // on fine ground, before it wakes: blocked, it goes; on coarse ground still, it stays parked and pending.
    if (prevInner.kind === 'parked' && c.slot !== undefined && tc.unvalidated.has(c.slot)) {
      if (tc.o.fine && !tc.o.fine(c.x, c.z)) return false
      if (!parkedClear(tc.o.land, { x: c.x, z: c.z, yaw: c.heading, long: c.model.long, wide: c.model.wide })) {
        tc.unvalidated.delete(c.slot)
        tc.gone.add(c.slot)
        tc.pending.delete(c)
        tc.parked.delete(c.slot)
        tc.freeVehicle(c)
        return false
      }
      tc.unvalidated.delete(c.slot)
    }
    const wasEntryHeld = isEntryHeld(c.lifecycle)
    const prevToDrive = o2.toDrive ?? vehicleToDriveOf(c.lifecycle)
    const prevCrashedAt = o2.crashedAt ?? vehicleCrashedAtOf(c.lifecycle)
    const prevThen = o2.then ?? vehicleThenOf(c.lifecycle)
    const forDrive = Boolean(prevToDrive || isDriven(c.lifecycle))
    const wakingLc: VehicleHoldableLifecycle = {
      kind: 'waking',
      inside: o2.inside,
      forDrive,
      ...(prevCrashedAt !== undefined ? { crashedAt: prevCrashedAt } : {}),
      ...(prevThen ? { then: prevThen } : {}),
      ...(prevToDrive ? { toDrive: prevToDrive } : {}),
    }
    tc.vehicles.transition(c, wasEntryHeld ? { kind: 'entry_hold', prev: wakingLc } : wakingLc)
    try {
      const m = c.model
      const kinds = c.paint >= 0 ? m.variants[c.paint].body : m.body.palette
      const body = unrun(m.body.runs, m.size[0] * m.size[1] * m.size[2], kinds)
      const low: [number, number, number] = [Math.round(c.x - m.size[0] / 2), Math.round(c.y) + SKY, Math.round(c.z - m.size[2] / 2)]
      const paintOpt = c.paint >= 0 ? { variant: m.variants[c.paint].name } : undefined
      let hero: VehicleHero | undefined
      let coarseMesh: Making['coarseMesh']
      let fine: Fine[] | undefined
      let finePending: Promise<Fine[]> | undefined
      const huskModel = isHuskModel(m.id)
      if (!huskModel && m.heroMesh) {
        try {
          const paintBody = m.body.roles ? unrun(m.body.runs, m.size[0] * m.size[1] * m.size[2], bodyPaletteOf(m, c.paint)) : body
          hero = vehicleHero(m, new URL(`${m.id}.json`, tc.o.cars).href, paintOpt, paintBody)
          if (hero && !hero.restBox) {
            const primaryMeta = wakeParts(m, false)[0]?.l
            if (primaryMeta) {
              hero.restBox = { size: [...primaryMeta.size], per: primaryMeta.per, low: [...primaryMeta.low] }
            }
          }
        } catch (error) { console.warn(`${m.id}: ${String(error)}`) }
      } else if (wakesCoarseHero(m)) {
        const primaryMeta = m.heroRestBox ?? wakeParts(m, false)[0]?.l
        coarseMesh = primaryMeta
          ? { size: [...primaryMeta.size], per: primaryMeta.per, low: [...primaryMeta.low] }
          : { size: [m.size[0] * 4, m.size[1] * 4, m.size[2] * 4], per: 4, low: [0, 0, 0] }
      }
      if (!hero && !coarseMesh) {
        const parts = wakeParts(m, o2.inside)
        for (let k = 0; k < parts.length; k++) bornOf(m, c.paint, parts[k].i, true)
        const outside = new Set(lods(m).map((x) => x.i))
        const syncLooks = parts.length ? parts.map(({ i }) => fineKeptSync.get(`${m.id}/${c.paint}/${i}`)) : []
        if (KITS_ON) for (const { i } of parts) {
          const key = `${m.id}/${c.paint}/${i}`
          kitStats.woke[fineKeptSync.get(key)?.kit ? 'kept' : fineKept.has(key) ? 'owed' : askedAhead.has(key) ? 'dropped' : 'unasked']++
        }
        const allSyncReady = parts.length === 0 || syncLooks.every((x) => x !== undefined)
        fine = allSyncReady && parts.length
          ? buildFineParts(m, c.paint, parts, syncLooks as FineCells[], outside)
          : undefined
        finePending = !allSyncReady && parts.length
          ? Promise.all(parts.map(({ i }) => fineCells(m, c.paint, i))).then((looksArr) => {
              if (isEvicted(c.lifecycle)) return []
              return buildFineParts(m, c.paint, parts, looksArr, outside)
            })
          : undefined
      }
      const curToDrive = vehicleToDriveOf(c.lifecycle)
      const isParked = c.kind === 'parked' && !curToDrive
      const wakeWheels = ownWheelsOf(m) ?? (huskModel ? huskWheelsOf(m) : undefined)
      const thing = await tc.o.alive.spawn({
        hero, ...(coarseMesh ? { coarseMesh } : {}), name: carName(m, c.paint), modelId: m.id, powertrain: m.kind === 'robotaxi' ? 'electric' : undefined,
        cells: Int32Array.from(body), size: m.size, low, motor, controls: m.controls ?? 'drive',
        seats: m.seats, eye: m.eye,
        ...(fine ? { fine } : {}),
        ...(finePending ? { finePending } : {}),
        ambient: !curToDrive, parked: isParked, strobes: tc.hasSirenActive(c),
        ...(wakeWheels ? { ownWheels: wakeWheels } : {}),
      })
      const postToDrive = vehicleToDriveOf(c.lifecycle)
      if (isEvicted(c.lifecycle) || !thing.alive) {
        if (thing.alive) tc.o.alive.vanish(thing)
        if (postToDrive) postToDrive(null)
        if (isEvicted(c.lifecycle)) {
          hide(c)
        } else if (prevInner.kind !== 'evicted' && (c.slot !== undefined || tc.traffic.includes(c) || tc.depotCars.includes(c))) {
          tc.vehicles.transition(c, isEntryHeld(c.lifecycle) ? { kind: 'entry_hold', prev: prevInner } : prevInner)
        } else {
          tc.freeVehicle(c)
        }
        return false
      }
      const at = tc.o.alive.where(thing), com = at ? [at.at[0] - low[0], at.at[1] - low[1], at.at[2] - low[2]] : [m.size[0] / 2, m.size[1] / 3, m.size[2] / 2]
      const q = turnOf(m, c.heading, c.pitch, c.roll ?? 0), off = rotate(q, [com[0] - m.size[0] / 2, com[1], com[2] - m.size[2] / 2])
      tc.o.alive.place(thing, [c.x + off[0], c.y + off[1], c.z + off[2]], q)
      let thrownNow = false
      if (o2.push) {
        tc.o.alive.kick(thing, o2.push)
        thrownNow = true
        c.going = { x: NaN, z: NaN, vx: o2.push[0], vz: o2.push[2], dt: 0 }
      }
      if (o2.asked !== undefined) {
        tc.wakeLags.push(Math.min(0.25, Math.max(0.02, performance.now() / 1000 - o2.asked)))
        if (tc.wakeLags.length > 8) tc.wakeLags.shift()
        const sorted = [...tc.wakeLags].sort((a, b) => a - b)
        tc.wakeLag = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.75))]
      }
      if ((c.meshDrawn || c.piece?.meshDrawn) && !o2.push) thing.lookHeld = true
      tc.carByThing.set(thing, c)
      let drivenNow = forDrive
      if (postToDrive) {
        const idx = tc.traffic.indexOf(c)
        if (idx >= 0) tc.traffic.splice(idx, 1)
        tc.letGo(c)
        drivenNow = true
        thrownNow = false
        c.going = undefined
      }
      const crashedAtNow = vehicleCrashedAtOf(c.lifecycle)
      const thenCb = o2.then ?? vehicleThenOf(c.lifecycle)
      const landingLc: VehicleHoldableLifecycle = {
        kind: 'landing',
        thing,
        forDrive: drivenNow,
        thrown: thrownNow,
        ...(crashedAtNow !== undefined ? { crashedAt: crashedAtNow } : {}),
        ...(thenCb ? { then: thenCb } : {}),
        ...(postToDrive ? { toDrive: postToDrive } : {}),
      }
      tc.vehicles.transition(c, isEntryHeld(c.lifecycle) ? { kind: 'entry_hold', prev: landingLc } : landingLc)
      tc.living.add(c)
      return true
    } catch {
      const postToDrive = vehicleToDriveOf(c.lifecycle)
      if (postToDrive) postToDrive(null)
      if (isEvicted(c.lifecycle)) {
        hide(c)
      } else if (prevInner.kind !== 'evicted' && (c.slot !== undefined || tc.traffic.includes(c) || tc.depotCars.includes(c))) {
        tc.vehicles.transition(c, isEntryHeld(c.lifecycle) ? { kind: 'entry_hold', prev: prevInner } : prevInner)
      } else {
        hide(c)
        tc.freeVehicle(c)
      }
      return false
    } finally {
      tc.pending.delete(c)
    }
  }

  const sleep = (c: Car) => {
    const thing = vehicleThingOf(c.lifecycle)
    if (!thing) return
    tc.o.alive.vanish(thing)
    const wasLanding = isLanding(c.lifecycle)
    const toDriveCb = wasLanding ? vehicleToDriveOf(c.lifecycle) : undefined
    tc.living.delete(c)
    if (wasLanding || c.slot === undefined || isEvicted(c.lifecycle) || tc.parked.get(c.slot) !== c) {
      if (c.slot !== undefined && tc.parked.get(c.slot) === c) { tc.parked.delete(c.slot); c.slot = undefined }
      tc.freeVehicle(c)
      toDriveCb?.(null)
    } else {
      tc.vehicles.transition(c, { kind: 'parked', slot: c.slot, slotKey: c.slotKey, fineGround: !tc.unvalidated.has(c.slot) })
    }
    trimIdleFineKept()
  }

  const landed = (view: View) => {
    const simTime = tc.simTimeNow()
    for (const c of tc.living) {
      const inner = unwrapLifecycle(c.lifecycle)
      if (inner.kind !== 'landing') continue
      const thing = inner.thing
      const w = thing.alive ? tc.o.alive.where(thing) : null
      if (w && w.at[1] - c.y > SKY / 2) { show(c, view); continue }
      if (thing.lookHeld) {
        const status = tc.o.alive.heroStatus(thing).status
        inner.heldSince ??= simTime
        if (status !== 'ready' && status !== 'failed' && status !== 'legacy' && simTime - inner.heldSince < 1.5) { show(c, view); continue }
        thing.lookHeld = false
        show(c, view)
        continue
      }
      const thenCb = inner.then
      const toDriveCb = inner.toDrive
      const nextInner: VehicleHoldableLifecycle = inner.forDrive
        ? { kind: 'driven', thing }
        : inner.thrown
          ? { kind: 'thrown', thing, ...(inner.crashedAt !== undefined ? { crashedAt: inner.crashedAt } : {}) }
          : { kind: 'living_idle', thing }
      tc.vehicles.transition(c, isEntryHeld(c.lifecycle) ? { kind: 'entry_hold', prev: nextInner } : nextInner)
      hide(c)
      if (w) thenCb?.(thing)
      else toDriveCb?.(null)
    }
    for (const c of tc.living) {
      const t = vehicleThingOf(c.lifecycle)
      if (isLanding(c.lifecycle) || !t?.alive || !t.finePending || tc.o.alive.carved(t)) continue
      kitStats.coarseFrames++
      if (!tc.coarseCars.has(t)) { tc.coarseCars.add(t); kitStats.coarseCars++ }
    }
  }

  const reachable = (feet: readonly number[] | null) => {
    const simTime = tc.simTimeNow()
    for (const c of tc.living) {
      const thing = vehicleThingOf(c.lifecycle)
      if (!thing) { tc.living.delete(c); continue }
      const w = thing.alive ? tc.o.alive.where(thing) : null
      if (!w) {
        const retiredUnmoved = Boolean(thing.retired && !isThrown(c.lifecycle))
        const crashedAt = vehicleCrashedAtOf(c.lifecycle)
        if (!retiredUnmoved && crashedAt !== undefined) tc.brokeStat++
        const wasLanding = isLanding(c.lifecycle)
        const toDriveCb = wasLanding ? vehicleToDriveOf(c.lifecycle) : undefined
        tc.living.delete(c)
        if (!retiredUnmoved) tc.releaseParkedSlot(c, true)
        if (wasLanding || !retiredUnmoved || c.slot === undefined || isEvicted(c.lifecycle) || tc.parked.get(c.slot) !== c) {
          if (c.slot !== undefined && tc.parked.get(c.slot) === c) { tc.parked.delete(c.slot); c.slot = undefined }
          tc.freeVehicle(c)
          toDriveCb?.(null)
        } else {
          tc.vehicles.transition(c, { kind: 'parked', slot: c.slot, slotKey: c.slotKey, fineGround: !tc.unvalidated.has(c.slot) })
        }
        continue
      }
      if (isDriven(c.lifecycle)) continue
      if (isThrown(c.lifecycle)) {
        const crashedAt = vehicleCrashedAtOf(c.lifecycle)
        if (tc.racing && crashedAt !== undefined && tc.lastView) {
          if (c.seenAt === undefined || !tc.unseen(w.at[0], w.at[2], tc.lastView)) c.seenAt = simTime
          else if (simTime - c.seenAt > RACE_WRECK_GONE) { sleep(c); tc.raceWrecksStat++; continue }
          if (tc.racing.line) {
            if (!c.raceRest || Math.hypot(w.at[0] - c.raceRest.x, w.at[2] - c.raceRest.z) > 3) c.raceRest = { x: w.at[0], z: w.at[2], at: simTime }
            const inWay = raceLineNear(tc.racing.line, w.at[0], w.at[2], RACE_WRECK_LINE, tc.RN)
            const act = raceWreckRule(simTime - c.raceRest.at, c.raceAside === undefined ? null : simTime - c.raceAside, inWay)
            if (act === 'aside') {
              c.raceAside = simTime
              const k = tc.RN.side >= 0 ? 1 : -1
              tc.o.alive.kick(thing, [-tc.RN.tz * k * RACE_WRECK_SHOVE, 12, tc.RN.tx * k * RACE_WRECK_SHOVE])
              tc.raceWreckShoves++
            } else if (act === 'clear') { sleep(c); tc.raceWrecksStat++; tc.raceWrecksCleared++; continue }
          }
        }
        if (tc.lastEye && Math.hypot(w.at[0] - tc.lastEye[0], w.at[2] - tc.lastEye[2]) > (crashedAt !== undefined ? 1800 : DRIVEN * 1.5)) sleep(c)
        continue
      }
      const moved = Math.hypot(w.at[0] - c.x, w.at[2] - c.z) > 25 || tc.o.alive.carved(thing)
      if (moved || tc.o.alive.riding === thing) {
        tc.releaseParkedSlot(c, true)
        if (tc.o.alive.riding !== thing) {
          const ref = feet ?? tc.lastEye
          const retireDist = Number.isFinite(BUDGET.maxLiving) ? DRIVEN : DRAWN * 1.5
          if (ref && Math.hypot(w.at[0] - ref[0], w.at[2] - ref[2]) > retireDist) sleep(c)
        }
        continue
      }
      if (!feet || Math.hypot(w.at[0] - feet[0], w.at[2] - feet[2]) > 260) sleep(c)
    }
    const thrownList = [...tc.living].filter((l) => {
      const th = vehicleThingOf(l.lifecycle)
      return isThrown(l.lifecycle) && th !== null && th !== tc.o.alive.riding
    })
    const maxThrown = DEVICE === 'phone' ? 3 : (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0 ? 4 : 6)
    if (thrownList.length > maxThrown && tc.lastEye) {
      thrownList.sort((a, b) => {
        const wa = tc.o.alive.where(vehicleThingOf(a.lifecycle)!), wb = tc.o.alive.where(vehicleThingOf(b.lifecycle)!)
        const da = wa ? Math.hypot(wa.at[0] - tc.lastEye![0], wa.at[2] - tc.lastEye![2]) : Infinity
        const db = wb ? Math.hypot(wb.at[0] - tc.lastEye![0], wb.at[2] - tc.lastEye![2]) : Infinity
        return db - da
      })
      for (let k = 0; k < thrownList.length - maxThrown; k++) sleep(thrownList[k])
    }
    if (!feet || tc.o.alive.riding) return
    tc.activeFootScratch.length = 0
    for (const l of tc.living) {
      const lt = vehicleThingOf(l.lifecycle)
      if (l.kind !== 'parked' || isThrown(l.lifecycle) || l.slot === undefined || !lt || lt === tc.o.alive.riding) continue
      const lw = tc.o.alive.where(lt)
      tc.activeFootScratch.push({ car: l, x: lw ? lw.at[0] : l.x, z: lw ? lw.at[2] : l.z })
    }
    let wakingFoot = 0
    tc.nearbyUnwokenScratch.length = 0
    tc.ensureAllVehicleGrid()
    const nearSlots = tc.allVehicleGrid.queryRadius(feet[0], feet[2], FOOT_PARKED_WAKE_RADIUS + 40, tc.vehSlotScratch)
    for (let k = 0; k < nearSlots; k++) {
      const c = tc.vehicles.records[tc.vehSlotScratch[k]]
      if (!c || c.slot === undefined || tc.parked.get(c.slot) !== c) continue
      if (isWaking(c.lifecycle) && !isThrown(c.lifecycle)) wakingFoot++
      if (vehicleThingOf(c.lifecycle) || isWaking(c.lifecycle) || tc.pending.has(c) || !c.model.motor) continue
      if (Math.abs(c.y - feet[1]) >= FOOT_PARKED_WAKE_Y) continue
      const dx = c.x - feet[0], dz = c.z - feet[2]
      if (Math.abs(dx) >= FOOT_PARKED_WAKE_RADIUS || Math.abs(dz) >= FOOT_PARKED_WAKE_RADIUS) continue
      if (dx * dx + dz * dz < FOOT_PARKED_WAKE_RADIUS * FOOT_PARKED_WAKE_RADIUS) tc.nearbyUnwokenScratch.push(c)
    }
    tc.nearbyUnwokenScratch.sort((a, b) => ((a.x - feet[0]) ** 2 + (a.z - feet[2]) ** 2) - ((b.x - feet[0]) ** 2 + (b.z - feet[2]) ** 2))
    if (tc.nearbyUnwokenScratch.length > FOOT_PARKED_CAP) tc.nearbyUnwokenScratch.length = FOOT_PARKED_CAP
    for (let k = 0; k < tc.nearbyUnwokenScratch.length; k++) wakeReady(tc.nearbyUnwokenScratch[k], true)
    const plan = planParkedWakes(feet, tc.activeFootScratch, tc.nearbyUnwokenScratch, wakingFoot)
    for (const c of plan.evict) sleep(c)
    for (const c of plan.wake) void wake(c, { inside: true })
  }

  // ── Pass-by sound ──
  const passKind = (car: Car, kmh: number): 'car' | 'truck' | 'tram' | 'train' => {
    if (car.kind === 'tram') return kmh >= 32 ? 'train' : 'tram'
    if (car.kind === 'cable' || car.model.kind === 'trolley') return 'tram'
    if (car.model.kind === 'truck' || car.model.kind === 'bus') return 'truck'
    return 'car'
  }
  const passBy = (car: Car, eye: readonly number[], listen: boolean) => {
    const d2 = (car.x - eye[0]) ** 2 + (car.z - eye[2]) ** 2
    const prior = car.passDistance
    car.passDistance = d2
    const kmh = speedKmhFromCells(car.v, tc.placeConfig.cellSizeM)
    const minKmh = car.kind === 'tram' || car.kind === 'cable' ? 12 : 20
    if (!listen || d2 > 200 ** 2) tc.vehicles.setFlag(car, VF_PASS_HEARD, false)
    else if (prior !== undefined && d2 > prior && prior < 125 ** 2 &&
             !tc.vehicles.hasFlag(car, VF_PASS_HEARD) && kmh >= minKmh && Math.abs(car.y - eye[1]) < 45) {
      tc.vehicles.setFlag(car, VF_PASS_HEARD, true)
      tc.o.onPass?.([car.x, car.y + 8, car.z], kmh, passKind(car, kmh))
    }
  }

  // ── Traffic spawning (PlaceManifest density + policePresence scaling) ──
  return {
    drivenCar, wakeReady, buildFineParts, wake, sleep, landed,
    reachable, passKind, passBy,
  }
}
