// Layer 2 Kit (`kits/vehicles`): Reusable vehicle physics, motor specs, damage, and camera kit (#1508).
// Imports strictly from `engine/`; zero imports from `games/` or `kits/open-world/`.

export {
  createSandboxCar,
  createVehicleKitPlugin,
  type SandboxCarCollider,
  type SandboxCarConfig,
  type SandboxCarController,
  type SandboxCarImpact,
  type SandboxCarInput,
  type SandboxCarState,
  type VehicleKitPluginOptions,
  type VehicleKitServices,
} from './sandbox-car.ts'

export {
  numbers as packMotorNumbers,
  type Binding as VehicleBinding,
  type Foot as VehicleFoot,
  type MassSpec as VehicleMassSpec,
  type Motor as VehicleMotor,
  type Scheme as VehicleScheme,
  type WheelLook,
} from '../../engine/page/living/types.ts'

export {
  DRIVE_CAM_LABELS,
  DRIVE_CAM_MODES,
  createDriveCam,
  nextDriveCam,
  type DriveCam,
  type DriveCamDeps,
  type DriveCamInput,
  type DriveCamMode,
} from '../../engine/page/drive-cam.ts'

export {
  LIVING_DAMAGE_LANES,
  LIVING_DAMAGE_WORDS,
  VEHICLE_DENT_SPEED,
  damageOf,
  freshDamageSnapshot,
  packPhysicalDamage,
  unpackPhysicalDamage,
  type DurableVehicleCut,
  type DurableVehicleImpact,
  type PhysicalVehicleDamage,
  type VehicleDamageSnapshot,
} from '../../engine/page/vehicle-damage.ts'
