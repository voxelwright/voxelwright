// Barrel re-export for living vehicle modules (#1500).
export {
  numbers, SCHEMES, kindsOf, FINE_PARTS, FINE_PART_CELLS, FINE_CELLS, FINE_FACES,
  FINE_LOOK_PER, isWornLook, wornLooks, fineOver, fineWithin, lookOver, lookWithin, exposedFaces,
  controlsOf, asksToDrive, powertrainOf, shouldEmitPatrolFlashers,
  POLICE_HONK_HOLD_S, createPoliceHornSirenState, stepPoliceHornSiren, factsLine,
  DEFAULT_DRIVE_TUNE, curveSteer, driftRise, RUBBER_SLIP,
  type Foot, type Motor, type WheelLook, type Binding, type Scheme, type Controls,
  type Fine, type FineKept, type Powertrain, type Bare, type Making,
  type PoliceHornSirenState, type Facts, type CabinFit, type Thing, type DriveTune, type Living,
} from "./living/types.ts"
export { clearEye, fitCabin, landed, rollingOn, AMBIENT_PROTECT_CELLS, pickAmbientVictim, type Air } from "./living/cabin.ts"
export { driveReadout } from "./living/readout.ts"
export { FINE_CAR_SPEC, adoptFineCarLook, setFineCarLoader, car, fineCar } from "./living/car-preset.ts"
export type { LivingOptions } from "./living/options.ts"
