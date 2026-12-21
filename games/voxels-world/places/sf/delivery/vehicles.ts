import { actions } from '../../../../../engine/page/actions.ts'
import {
  buildDeliveryScooter,
  DELIVERY_SCOOTER_ID,
  emitDeliveryVehicleLights,
  getLightingDef,
  getVehicleDef,
  inferVehicleIdFromName,
  PRACTICAL_UPGRADES,
  type LightingId,
} from '../../../../../engine/page/delivery-vehicles.ts'
import type { Thing } from '../../../../../engine/page/living.ts'
import type { LocalLightSink } from '../../../../../engine/page/lights.ts'
import { saveProfile } from './profile.ts'
import type { DeliverySession } from './session.ts'
import { M } from './sidewalk.ts'

export function createVehicles(session: DeliverySession) {
  const { opts, cargo, upgradesFor, moneyWallet, emit, sfx } = session
  let activeVehicleThing: Thing | null = null
  let doubleParked = false
  let wasRiding = false

  const vehicleIdOf = (thing: Thing | null): string | null => {
    if (!thing) return null
    if (thing.controls && thing.controls !== 'drive') return null
    return opts.vehicleModelOf?.(thing) || inferVehicleIdFromName(thing.name)
  }

  const checkParkingStyle = (forceDoublePark = false): { doubleParked: boolean; bonus: number } => {
    const v = activeVehicleThing ?? opts.alive.riding
    if (!v || !v.alive) { doubleParked = false; return { doubleParked: false, bonus: 0 } }
    const w = opts.alive.where(v)
    if (!w) return { doubleParked: false, bonus: 0 }
    const nearOrder = session.activeOrders.find((o) =>
      Math.hypot(o.store.x - w.at[0] / M, o.store.z - w.at[2] / M) < 55
      || Math.hypot(o.dropoff.x - w.at[0] / M, o.dropoff.z - w.at[2] / M) < 55
    )
    if (!nearOrder && !forceDoublePark) { doubleParked = false; return { doubleParked: false, bonus: 0 } }

    // Check if vehicle sits on asphalt (`mat === 6`) away from curb edge while a clear curb spot exists right next to it!
    const px = Math.round(w.at[0]), pz = Math.round(w.at[2])
    const onAsphalt = (opts.land.top_at(px, pz) & 15) === 6
    const rx = -w.front[2], rz = w.front[0]
    let distCurbR = 0, distCurbL = 0
    for (let d = 5; d <= 75; d += 5) {
      if (!distCurbR && (opts.land.top_at(Math.round(px + rx * d), Math.round(pz + rz * d)) & 15) !== 6) distCurbR = d
      if (!distCurbL && (opts.land.top_at(Math.round(px - rx * d), Math.round(pz - rz * d)) & 15) !== 6) distCurbL = d
    }
    // Parked out in the travel lane (>2.6 m from curb) while open curb exists right beside it = iconic SF double park!
    const curbOpen = (distCurbR >= 26 && distCurbR <= 70) || (distCurbL >= 26 && distCurbL <= 70)
    const isDouble = forceDoublePark || (onAsphalt && curbOpen)
    doubleParked = isDouble
    if (isDouble && nearOrder) {
      const atPickup = Math.hypot(nearOrder.store.x - w.at[0] / M, nearOrder.store.z - w.at[2] / M) < 55
      const already = atPickup ? nearOrder.doubleParkedPickup : nearOrder.doubleParkedDropoff
      if (!already) {
        if (atPickup) nearOrder.doubleParkedPickup = true
        else nearOrder.doubleParkedDropoff = true
        nearOrder.stylePoints += 180
        nearOrder.styleNotes.push('Double-parked beside open spot (+180 style)')
        session.profile.doubleParks++
        saveProfile(session.profile)
        opts.hud.notice('🚨 DOUBLE PARKED WITH OPEN SPOT RIGHT THERE! +180 STYLE · Hazards ON', 4200)
        sfx('likes')
        emit()
        return { doubleParked: true, bonus: 180 }
      }
    }
    return { doubleParked: isDouble, bonus: 0 }
  }

  const selectVehicle = (id: string): { ok: boolean; message: string } => {
    const cleanId = id.trim() || DELIVERY_SCOOTER_ID
    const def = getVehicleDef(cleanId)
    upgradesFor(cleanId)
    // While mounted in a drivable vehicle, never shrink/reconfigure the live CargoBay underneath the driver
    // (which would spill packed cargo into the loose tray); keep activeVehicle pinned to the ridden vehicle.
    const mountedId = vehicleIdOf(opts.alive.riding)
    if (!mountedId) {
      session.profile.activeVehicle = cleanId
      cargo.configure(cleanId, upgradesFor(cleanId))
      saveProfile(session.profile)
    }
    sfx('tap')
    emit()
    return { ok: true, message: `Selected ${def.name} for delivery upgrades` }
  }

  const buyLighting = (lightingId: LightingId, vehicleId?: string): { ok: boolean; message: string } => {
    const targetId = (vehicleId ?? session.profile.activeVehicle) || DELIVERY_SCOOTER_ID
    const def = getLightingDef(lightingId)
    const up = upgradesFor(targetId)
    if (up.lighting === lightingId) return { ok: true, message: 'Already installed' }
    if (!moneyWallet.debit(def.cost)) return { ok: false, message: `Need $${def.cost} (you have $${moneyWallet.balance.toFixed(0)})` }
    session.profile.cash = moneyWallet.balance
    up.lighting = lightingId
    saveProfile(session.profile)
    sfx('cash')
    emit()
    return { ok: true, message: `Installed ${def.name} on ${getVehicleDef(targetId).name}!` }
  }

  const buyUpgrade = (kind: keyof typeof PRACTICAL_UPGRADES, vehicleId?: string): { ok: boolean; message: string } => {
    const targetId = (vehicleId ?? session.profile.activeVehicle) || DELIVERY_SCOOTER_ID
    const spec = PRACTICAL_UPGRADES[kind]
    const up = upgradesFor(targetId)
    const cur = up[kind]
    if (cur >= spec.max) return { ok: false, message: 'Max level installed' }
    const cost = spec.costs[cur]
    if (!moneyWallet.debit(cost)) return { ok: false, message: `Need $${cost} (you have $${moneyWallet.balance.toFixed(0)})` }
    session.profile.cash = moneyWallet.balance
    up[kind] = cur + 1
    if (targetId === session.profile.activeVehicle) cargo.configure(targetId, up)
    saveProfile(session.profile)
    sfx('cash')
    emit()
    return { ok: true, message: `Upgraded ${spec.name} Lv.${up[kind]} on ${getVehicleDef(targetId).name}!` }
  }

  /** Summons the free Delivery Scooter cleanly to the nearest street curb (delegating to Valet when wired). */
  const spawnActiveVehicle = async (): Promise<Thing | null> => {
    if (opts.summonScooter) {
      if (opts.alive.riding) {
        opts.hud.notice('Get out of your vehicle to summon the Delivery Scooter', 2600)
        return null
      }
      const thing = await opts.summonScooter()
      if (!thing || !thing.alive) return null
      activeVehicleThing = thing
      doubleParked = false
      session.profile.activeVehicle = DELIVERY_SCOOTER_ID
      cargo.configure(DELIVERY_SCOOTER_ID, upgradesFor(DELIVERY_SCOOTER_ID))
      saveProfile(session.profile)
      emit()
      return thing
    }
    const data = buildDeliveryScooter(upgradesFor(DELIVERY_SCOOTER_ID))
    const f0 = data.fine?.[0]
    if (f0 && f0.cells instanceof Uint16Array) opts.onVehiclePrebake?.(f0.cells, f0.size)

    const p = opts.player()
    const ox = Math.round(p.x * M), oz = Math.round(p.z * M)
    const isAsphalt = (x: number, z: number) => (opts.land.top_at(Math.round(x), Math.round(z)) & 15) === 6
    let spotX = ox + Math.round(Math.sin(p.yaw) * 45)
    let spotZ = oz - Math.round(Math.cos(p.yaw) * 45)
    let spotY = opts.land.ground_at(spotX, spotZ)
    let found = false
    for (let rad = 35; rad <= 320 && !found; rad += 20) {
      for (let i = 0; i < 16; i++) {
        const a = (i * Math.PI * 2) / 16
        const tx = Math.round(ox + Math.cos(a) * rad)
        const tz = Math.round(oz + Math.sin(a) * rad)
        if (!isAsphalt(tx, tz)) continue
        const g = opts.land.ground_at(tx, tz)
        if (opts.land.feet_at(tx, tz) - g > 12) continue
        spotX = tx; spotZ = tz; spotY = g; found = true
        break
      }
    }
    if (activeVehicleThing && activeVehicleThing.alive && opts.alive.riding !== activeVehicleThing) {
      opts.alive.vanish(activeVehicleThing)
    }
    const low: [number, number, number] = [
      Math.round(spotX - data.size[0] / 2),
      spotY + 3,
      Math.round(spotZ - data.size[2] / 2),
    ]
    const thing = await opts.alive.spawn({ ...data, low })
    if (!thing.alive) {
      opts.hud.notice('Could not summon delivery scooter right here', 2800)
      return null
    }
    if (opts.alive.riding && opts.alive.riding !== thing) opts.alive.mount(null)
    activeVehicleThing = thing
    doubleParked = false
    session.profile.activeVehicle = DELIVERY_SCOOTER_ID
    cargo.configure(DELIVERY_SCOOTER_ID, upgradesFor(DELIVERY_SCOOTER_ID))
    const yawQ = -p.yaw + Math.PI * 0.5
    const q: [number, number, number, number] = [0, Math.sin(yawQ * 0.5), 0, Math.cos(yawQ * 0.5)]
    const at = opts.alive.where(thing)
    const comY = at ? at.at[1] - low[1] : data.size[1] * 0.45
    opts.alive.place(thing, [spotX, spotY + comY + 1, spotZ], q)
    opts.hud.notice(`${data.name} delivered to the curb! Press ${actions.glyph('vehicle', 'keyboard')} to ride`, 3800)
    sfx('cash')
    emit()
    return thing
  }

  const syncMountedVehicle = () => {
    const mountedId = vehicleIdOf(opts.alive.riding)
    if (!mountedId || mountedId === session.profile.activeVehicle) return false
    session.profile.activeVehicle = mountedId
    cargo.configure(mountedId, upgradesFor(mountedId))
    return true
  }

  const updateMount = () => {
    let changed = false
    const ridingNow = !!opts.alive.riding
    const mountedThisFrame = ridingNow && !wasRiding
    if (ridingNow && opts.alive.riding) {
      doubleParked = false
      activeVehicleThing = opts.alive.riding
      changed = syncMountedVehicle()
    } else if (wasRiding && !ridingNow) {
      checkParkingStyle()
    }
    wasRiding = ridingNow
    return { changed, ridingNow, mountedThisFrame }
  }

  const vehicleLights = (sink: LocalLightSink, seconds: number) => {
    const litThing = opts.alive.riding && opts.alive.riding.alive
      ? opts.alive.riding
      : (activeVehicleThing && activeVehicleThing.alive ? activeVehicleThing : null)
    if (litThing) {
      const litId = vehicleIdOf(litThing) ?? session.profile.activeVehicle
      emitDeliveryVehicleLights(
        sink,
        litThing,
        opts.alive.where(litThing),
        upgradesFor(litId),
        doubleParked && opts.alive.riding !== litThing,
        seconds,
      )
    }
  }

  return {
    vehicleIdOf, selectVehicle, buyLighting, buyUpgrade, spawnActiveVehicle, checkParkingStyle,
    syncMountedVehicle, updateMount, vehicleLights,
    get activeVehicleThing() { return activeVehicleThing && activeVehicleThing.alive ? activeVehicleThing : null },
    get doubleParked() { return doubleParked },
  }
}
