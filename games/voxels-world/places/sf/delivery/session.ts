import type { NorthBeach } from '../north-beach.ts'
import { CargoBay } from '../../../../../engine/page/delivery-cargo.ts'
import { playDeliverySfx, type DeliverySfx } from '../../../../../engine/page/delivery-sound.ts'
import { WORLD } from '../../../../../engine/page/sound/kinds.ts'
import { BUS } from '../../../../../engine/page/sound/sound.ts'
import { DELIVERY_SCOOTER_ID, defaultUpgrades, getVehicleDef, type VehicleUpgrades } from '../../../../../engine/page/delivery-vehicles.ts'
import { wallet as sharedWallet } from '../../../../../engine/page/money.ts'
import type { PhoneNotification } from '../../../../../engine/page/phone.ts'
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import type { ShiftState, DeliveryOrder, DriverProfile, DeliveryEngineOptions } from './types.ts'
import { loadProfile } from './profile.ts'

// A session belongs to one controller. Read replaceable values through the
// session so a reset, shift change or wallet callback is visible to every hook.
interface DriverState {
  profile: DriverProfile
  shift: ShiftState
  activeOrders: DeliveryOrder[]
  northBeach: NorthBeach | null
}

export type DeliveryPlayer = ReturnType<DeliveryEngineOptions['player']>
export type DeliverySession = ReturnType<typeof createSession>

export function createSession(opts: DeliveryEngineOptions) {
  const moneyWallet = opts.wallet ?? sharedWallet
  const driver: DriverState = {
    profile: loadProfile(moneyWallet),
    shift: { active: false, focus: 'citywide', startedAt: 0, endedAt: 0, completed: 0, earnings: 0, likes: 0 },
    activeOrders: [],
    northBeach: null,
  }
  const upgradesFor = (vehicleId: string): VehicleUpgrades => {
    const id = vehicleId && vehicleId !== '__proto__' && vehicleId !== 'constructor' && vehicleId !== 'prototype'
      ? vehicleId
      : DELIVERY_SCOOTER_ID
    if (!Object.hasOwn(driver.profile.upgrades, id)) driver.profile.upgrades[id] = defaultUpgrades()
    return driver.profile.upgrades[id]
  }
  const cargo = new CargoBay(driver.profile.activeVehicle, upgradesFor(driver.profile.activeVehicle))
  const listeners = new Set<() => void>()

  const emit = () => {
    driver.profile.cash = moneyWallet.balance
    opts.phone.setStatusChip(driver.shift.active ? `● $${driver.profile.cash.toFixed(0)}` : `$${driver.profile.cash.toFixed(0)}`)
    for (const fn of listeners) fn()
  }
  const unsubWallet = moneyWallet.subscribe((rec) => {
    if (driver.profile.cash !== rec.balance) {
      driver.profile.cash = rec.balance
      emit()
    }
  })

  /** DoorSmash notifications ONLY fire while the driver is signed into an active shift. */
  const notifyDriver = (n: PhoneNotification) => {
    if (!driver.shift.active || !opts.engaged()) return
    opts.phone.notify(n)
  }

  let playMs = (opts.clock ?? getActiveSimClock()).nowMs()
  let lastClockMs = playMs
  let lastFramePlayMs = playMs
  const syncPlayMs = (): number => {
    const clk = opts.clock ?? getActiveSimClock()
    const clkNow = clk.nowMs()
    if (opts.clock) {
      playMs = clkNow
      lastClockMs = clkNow
    } else if (clkNow > lastClockMs) {
      playMs += clkNow - lastClockMs
      lastClockMs = clkNow
    }
    return playMs
  }

  const newOrderClock = (offerExpiresPlayMs: number) => ({
    offerExpiresPlayMs,
    acceptedPlayMs: 0,
    pickedUpPlayMs: 0,
    deadlinePlayMs: 0,
    followUpAskedPlayMs: 0,
  })
  const orderClocks = new Map<string, ReturnType<typeof newOrderClock>>()

  const orderRemainingSeconds = (orderId: string): number => {
    const clk = orderClocks.get(orderId)
    if (!clk || clk.deadlinePlayMs <= 0) return 0
    return Math.max(0, (clk.deadlinePlayMs - playMs) / 1000)
  }

  // Local deterministic-friendly RNG
  let rngState = 0x2f6e2b1 ^ (Date.now() & 0xffff)
  const rand = () => {
    let s = rngState
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5
    rngState = s
    return (s >>> 0) / 4294967296
  }

  const sfx = (k: DeliverySfx) => playDeliverySfx(opts.sound(), k)

  const trunkSound = () => {
    if (!opts.walkIn?.inside && getVehicleDef(driver.profile.activeVehicle).cargoZone === 'trunk') {
      const p = opts.player()
      opts.sound()?.play(WORLD.carTrunk, { at: [p.x, p.y, p.z], force: 0.68, gain: 0.7, bus: BUS.impact })
    }
  }

  const advance = (dt: number) => {
    const activeClk = getActiveSimClock()
    const clkNow = (opts.clock ?? activeClk).nowMs()
    const stepDt = Math.max(0, Math.min(0.1, Number.isFinite(dt) ? dt : 0))
    if (opts.clock) {
      playMs = clkNow
      lastClockMs = clkNow
    } else if (clkNow > lastClockMs) {
      playMs += clkNow - lastClockMs
      lastClockMs = clkNow
    } else if (!activeClk.paused) {
      playMs += stepDt * activeClk.rate * 1000
    }
    const simDt = Math.max(0, Math.min(0.1, (playMs - lastFramePlayMs) / 1000))
    lastFramePlayMs = playMs
    return { stepDt, simDt, now: playMs }
  }

  return Object.assign(driver, {
    opts, cargo, upgradesFor, moneyWallet, unsubWallet, listeners,
    emit, notifyDriver, sfx, trunkSound, rand,
    orderClocks, newOrderClock, orderRemainingSeconds, syncPlayMs, advance,
    // The current frame time without sampling the simulation clock again.
    now: () => playMs,
  })
}
