// Layer 3 Game (`games/voxels-world/src`): Place-agnostic Voxels.World runtime barrel (#1508).
// MUST NOT import from `../places/*` (enforced by CI one-way architectural import lint).

export {
  bootVoxelsWorldPlace,
  placeHasLoop,
  type BootVoxelsWorldOptions,
  type VoxelsWorldServices,
  type VoxelsWorldSession,
} from './simulation.ts'
export { bootVoxelsWorldRuntime } from './runtime.ts'

export {
  createPlaceRoadGridSim,
  type PlaceRoadGrid,
  type PlaceRoadGridSim,
  type RoadGridEdge,
  type SimulatedTrafficAgent,
} from './traffic-sim.ts'
