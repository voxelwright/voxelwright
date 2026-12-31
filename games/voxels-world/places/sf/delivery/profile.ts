import { DELIVERY_SCOOTER_ID, defaultUpgrades, sanitizeUpgrades, type VehicleUpgrades } from '../../../../../engine/page/delivery-vehicles.ts'
import type { Wallet } from '../../../../../engine/page/money.ts'
import { save } from '../../../../../engine/page/save.ts'
import type { DriverProfile } from './types.ts'

const STORAGE_KEY = 'vw.doorsmash.v1'

export function defaultProfile(balance: number): DriverProfile {
  return {
    cash: balance,
    stars: 4.85,
    ratingCount: 6,
    likes: 18,
    completed: 0,
    signedUp: false,
    doubleParks: 0,
    eatenCount: 0,
    middleFingersSent: 0,
    activeVehicle: DELIVERY_SCOOTER_ID,
    upgrades: {
      [DELIVERY_SCOOTER_ID]: defaultUpgrades(),
    },
    recentReceipts: [],
  }
}

const RETIRED_DELIVERY_VEHICLES = new Set(['moped', 'prius', 'turbo'])

export function loadProfile(moneyWallet: Wallet): DriverProfile {
  const base = defaultProfile(moneyWallet.balance)
  try {
    const raw = save.prefs.getItem(STORAGE_KEY)
    if (!raw) return base
    const p = JSON.parse(raw) as Partial<DriverProfile>
    const upgrades: Record<string, VehicleUpgrades> = Object.assign(Object.create(null), {
      [DELIVERY_SCOOTER_ID]: defaultUpgrades(),
    })
    if (p.upgrades && typeof p.upgrades === 'object') {
      // Carry legacy courier hatchback delivery upgrades over to the unified Kensho Pious if present.
      const legacyUpgrades = p.upgrades as Record<string, Partial<VehicleUpgrades>>
      const legacyHybrid = Object.hasOwn(legacyUpgrades, 'prius') ? legacyUpgrades.prius : undefined
      if (legacyHybrid && !Object.hasOwn(legacyUpgrades, 'pious')) {
        upgrades.pious = sanitizeUpgrades(legacyHybrid)
      }
      for (const [vid, up] of Object.entries(legacyUpgrades)) {
        if (!vid || vid === '__proto__' || vid === 'constructor' || vid === 'prototype' || RETIRED_DELIVERY_VEHICLES.has(vid)) continue
        upgrades[vid] = sanitizeUpgrades(up)
      }
    }
    const rawActive = typeof p.activeVehicle === 'string' && p.activeVehicle.length > 0 ? p.activeVehicle : DELIVERY_SCOOTER_ID
    const safeActive = rawActive === '__proto__' || rawActive === 'constructor' || rawActive === 'prototype' ? DELIVERY_SCOOTER_ID : rawActive
    const activeVehicle = safeActive === 'prius' ? 'pious' : RETIRED_DELIVERY_VEHICLES.has(safeActive) ? DELIVERY_SCOOTER_ID : safeActive
    if (!Object.hasOwn(upgrades, activeVehicle)) upgrades[activeVehicle] = defaultUpgrades()
    return {
      ...base,
      ...p,
      cash: moneyWallet.balance,
      // Couriers from before this was kept have orders behind them.
      signedUp: p.signedUp === true || Number(p.completed) > 0,
      activeVehicle,
      upgrades,
      recentReceipts: Array.isArray(p.recentReceipts) ? p.recentReceipts.slice(0, 12) : [],
    }
  } catch {
    return base
  }
}

export function saveProfile(p: DriverProfile): void {
  try {
    // Money lives solely in `save.ts`'s `money` record (`money.ts`); store only courier stats & per-vehicle delivery upgrades here.
    const { cash: _omitCash, ...stored } = p
    save.prefs.setItem(STORAGE_KEY, JSON.stringify(stored))
  } catch { /* quota / private mode */ }
}

export function driverRankFor(likes: number, completed: number): string {
  const score = likes + completed * 25
  if (score >= 1200) return 'Great Deliverer (S+)'
  if (score >= 600) return 'Mission Legend (S)'
  if (score >= 280) return 'Bay Area Courier (A)'
  if (score >= 90) return 'Curbside Hustler (B)'
  return 'Rookie Runner (C)'
}
