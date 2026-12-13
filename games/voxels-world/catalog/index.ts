// Layer 3 Game (`games/voxels-world/catalog`): Shared Voxels.World vehicle fleet catalog (#1508).
// Strictly in-game vehicle identifiers only (zero real-world vehicle brand names).
import type { PlaceActivityProfile } from '../../../engine/runtime/place-manifest.ts'

export type FleetRole = 'civilian' | 'sport' | 'utility' | 'emergency' | 'autonomous'

export interface FleetVehicleEntry {
  readonly id: string
  readonly displayName: string
  readonly role: FleetRole
  readonly maxSpeedMps: number
  readonly lengthM: number
  readonly widthM: number
}

/** Shared Voxels.World vehicle fleet reused across every Place. */
export const VOXELS_WORLD_FLEET: readonly FleetVehicleEntry[] = Object.freeze([
  { id: 'marconi_3', displayName: 'Marconi 3', role: 'civilian', maxSpeedMps: 42, lengthM: 4.6, widthM: 1.9 },
  { id: 'kensho_pious', displayName: 'Kensho Pious', role: 'civilian', maxSpeedMps: 36, lengthM: 4.5, widthM: 1.8 },
  { id: 'kensho_rove', displayName: 'Kensho Rove', role: 'utility', maxSpeedMps: 34, lengthM: 4.8, widthM: 2.0 },
  { id: 'hoshi_wrt', displayName: 'Hoshi WRT', role: 'sport', maxSpeedMps: 52, lengthM: 4.4, widthM: 1.85 },
  { id: 'valor_duelist', displayName: 'Valor Duelist', role: 'sport', maxSpeedMps: 55, lengthM: 4.7, widthM: 1.95 },
  { id: 'toro_furia_60', displayName: 'Toro Furia 60', role: 'sport', maxSpeedMps: 62, lengthM: 4.5, widthM: 2.05 },
  { id: 'adler_v8', displayName: 'Adler V8', role: 'sport', maxSpeedMps: 54, lengthM: 4.8, widthM: 1.95 },
  { id: 'steiner_990', displayName: 'Steiner 990', role: 'sport', maxSpeedMps: 58, lengthM: 4.5, widthM: 1.9 },
  { id: 'richter_k3', displayName: 'Richter K3', role: 'civilian', maxSpeedMps: 44, lengthM: 4.7, widthM: 1.88 },
  { id: 'marconi_polygon', displayName: 'Marconi Polygon', role: 'utility', maxSpeedMps: 40, lengthM: 5.4, widthM: 2.1 },
  { id: 'caliber_hawk', displayName: 'Caliber Hawk Patrol', role: 'emergency', maxSpeedMps: 50, lengthM: 4.9, widthM: 1.96 },
])

/**
 * Selects active traffic vehicle archetypes for a Place's `activityProfile`.
 * Excludes emergency patrol cruisers when `policePresence <= 0` or `police-pursuit` is disabled.
 */
export function selectFleetForActivityProfile(profile: PlaceActivityProfile): readonly FleetVehicleEntry[] {
  const allowEmergency = profile.policePresence > 0 && profile.loops.includes('police-pursuit')
  if (profile.trafficDensity <= 0) return []
  return VOXELS_WORLD_FLEET.filter((entry) => allowEmergency || entry.role !== 'emergency')
}
