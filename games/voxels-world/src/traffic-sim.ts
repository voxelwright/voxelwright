// Layer 3 Game (`games/voxels-world/src`): Place-agnostic road-grid traffic & HUD speed simulator (#1508, #1509).
// Honors `PlaceManifest` `drivingSide`, `speedUnit`, and `activityProfile` dynamically with zero hardcoded Places.
import {
  formatPlaceSpeed,
  laneLateralOffsetM,
  type StreetPlaceConfig,
} from '../../../kits/open-world/index.ts'
import type { FleetVehicleEntry } from '../catalog/index.ts'

export interface RoadGridEdge {
  readonly id: string
  readonly from: readonly [number, number]
  readonly to: readonly [number, number]
  readonly lanesPerDirection: number
  readonly speedLimitMps: number
}

export interface PlaceRoadGrid {
  readonly schemaVersion: 1
  readonly laneWidthM: number
  readonly edges: readonly RoadGridEdge[]
}

export interface SimulatedTrafficAgent {
  readonly id: string
  readonly vehicleId: string
  readonly role: FleetVehicleEntry['role']
  readonly edgeId: string
  readonly laneIndex: number
  /** Lateral offset in meters along the edge's right-hand normal (`+` right side, `-` left side). */
  readonly lateralOffsetM: number
  /** Distance traveled along the edge centerline in meters. */
  sM: number
  /** World X coordinate in local Place meters. */
  x: number
  /** World Z coordinate in local Place meters. */
  z: number
  /** Travel heading in radians (`atan2(dx, dz)`). */
  readonly headingRad: number
  /** Forward speed in m/s. */
  readonly speedMps: number
  /** Formatted HUD speed readout honoring `PlaceManifest.speedUnit`. */
  readonly hudSpeed: string
}

export interface PlaceRoadGridSim {
  readonly placeConfig: StreetPlaceConfig
  readonly agents: readonly SimulatedTrafficAgent[]
  step(dtSec: number): void
  formatHudSpeed(speedMps: number): string
}

interface InternalAgent {
  readonly id: string
  readonly vehicleId: string
  readonly role: FleetVehicleEntry['role']
  readonly edge: RoadGridEdge
  readonly edgeLenM: number
  readonly dirX: number
  readonly dirZ: number
  readonly rightX: number
  readonly rightZ: number
  readonly laneIndex: number
  readonly lateralOffsetM: number
  readonly headingRad: number
  readonly speedMps: number
  sM: number
  x: number
  z: number
}

/**
 * Creates a deterministic traffic simulation over a Place's road grid, placing every vehicle
 * on the correct side of the road centerline according to `placeConfig.drivingSide` (`left` vs `right`)
 * and scaling active agent counts by `placeConfig.trafficDensity`.
 */
export function createPlaceRoadGridSim(
  grid: PlaceRoadGrid,
  placeConfig: StreetPlaceConfig,
  fleet: readonly FleetVehicleEntry[],
): PlaceRoadGridSim {
  const agents: InternalAgent[] = []
  const density = placeConfig.trafficDensity

  if (density > 0 && fleet.length > 0 && grid.edges.length > 0) {
    const perEdge = Math.max(1, Math.round(2 * density))
    let seq = 0
    for (const edge of grid.edges) {
      const dx = edge.to[0] - edge.from[0]
      const dz = edge.to[1] - edge.from[1]
      const len = Math.hypot(dx, dz)
      if (!(len > 1e-3)) continue
      const dirX = dx / len
      const dirZ = dz / len
      // In our right-handed Y-up coordinate frame (+X east, +Z south, travel = (dirX, 0, dirZ)):
      // right-hand normal perpendicular to forward travel is `forward × up = (-dirZ, 0, dirX)`.
      const rightX = -dirZ
      const rightZ = dirX
      const headingRad = Math.atan2(dirX, dirZ)

      for (let i = 0; i < perEdge; i++) {
        const entry = fleet[seq % fleet.length]
        const laneIndex = i % Math.max(1, edge.lanesPerDirection)
        const lateralOffsetM = laneLateralOffsetM(laneIndex, grid.laneWidthM, placeConfig.drivingSide)
        const sM = ((i + 0.5) / perEdge) * len
        const x = edge.from[0] + dirX * sM + rightX * lateralOffsetM
        const z = edge.from[1] + dirZ * sM + rightZ * lateralOffsetM
        const speedMps = Math.min(edge.speedLimitMps, entry.maxSpeedMps)
        agents.push({
          id: `${placeConfig.placeId}-agent-${seq}`,
          vehicleId: entry.id,
          role: entry.role,
          edge,
          edgeLenM: len,
          dirX,
          dirZ,
          rightX,
          rightZ,
          laneIndex,
          lateralOffsetM,
          headingRad,
          speedMps,
          sM,
          x,
          z,
        })
        seq++
      }
    }
  }

  const projectAgents = (): readonly SimulatedTrafficAgent[] =>
    agents.map((a) => ({
      id: a.id,
      vehicleId: a.vehicleId,
      role: a.role,
      edgeId: a.edge.id,
      laneIndex: a.laneIndex,
      lateralOffsetM: a.lateralOffsetM,
      sM: a.sM,
      x: a.x,
      z: a.z,
      headingRad: a.headingRad,
      speedMps: a.speedMps,
      hudSpeed: formatPlaceSpeed(a.speedMps, placeConfig.speedUnit),
    }))

  let snapshot: readonly SimulatedTrafficAgent[] = projectAgents()

  return {
    placeConfig,
    get agents() {
      return snapshot
    },
    step(dtSec) {
      if (!Number.isFinite(dtSec) || dtSec <= 0) return
      for (const a of agents) {
        a.sM = (a.sM + a.speedMps * dtSec) % a.edgeLenM
        a.x = a.edge.from[0] + a.dirX * a.sM + a.rightX * a.lateralOffsetM
        a.z = a.edge.from[1] + a.dirZ * a.sM + a.rightZ * a.lateralOffsetM
      }
      snapshot = projectAgents()
    },
    formatHudSpeed(speedMps) {
      return formatPlaceSpeed(speedMps, placeConfig.speedUnit)
    },
  }
}
