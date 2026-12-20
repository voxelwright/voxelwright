// Vehicle-agnostic pose & rig evaluator for sculpted glTF 2.0 cars (#2162).
// Evaluates the 16-bone skeletal hierarchy (body, doors, 4x wheel steer/susp + roll,
// 5x cabin controls), per-model shader uniform parameters, and door/cabin/hand anchors
// purely from `SculptedCarManifest` + decoded `SculptedRigBone` metadata.
import { huskModelMatrix, type HuskCarPose } from './husk-car.ts'
import { STREET_WHEEL_ID, writeVehicleSurface } from './vehicle-surface.ts'
import type { Wheels } from './wheels.ts'
import type { DriverDoor } from './car-entry.ts'
import { SCULPTED_BONE_COUNT, type SculptedRigBone } from './sculpted-car-decode.ts'
import { sculptedCarFit, type SculptedCarManifest, type Vec3 } from './sculpted-car-manifest.ts'

/** Per-car pose storage record width in 32-bit floats: 16 cur mats + 16 prev mats + 4 vec4f = 528. */
export const SCULPTED_POSE_WORDS = SCULPTED_BONE_COUNT * 16 * 2 + 16
/** Per-model uniform parameters width in 32-bit floats: 7 x vec4f = 28 (112 bytes). */
export const SCULPTED_MODEL_PARAMS_WORDS = 28

export interface SculptedDriverTelemetry {
  readonly carKey?: number
  readonly rpm: number
  readonly kmh: number
  readonly gear: number
  readonly throttle: number
}

export interface SculptedDoorOverrides {
  readonly left?: number
  readonly right?: number
}

type Mat = Float32Array | Float64Array

const UP: Vec3 = [0, 1, 0]
const rootScratch = new Float64Array(16)

/** Maps a street/living car key to the `wheels.ts` state key. */
export const sculptedWheelKey = (id: number): number => (id < 0 ? STREET_WHEEL_ID - 1 - id : id)

/**
 * Writes a column-major 4x4 bone matrix pivoted around `center` (authored meters) by `angle`
 * about unit `axis`, optional vertical suspension `lift` (authored meters), and optional wheel
 * `roll` spin about the rotated local Z axis.
 */
export function pivotBoneMatrix(
  out: Mat,
  at: number,
  root: ArrayLike<number>,
  center: Vec3,
  axis: Vec3,
  angle: number,
  lift = 0,
  roll = 0,
): void {
  const axLen = Math.hypot(axis[0], axis[1], axis[2]) || 1
  const x = axis[0] / axLen
  const y = axis[1] / axLen
  const z = axis[2] / axLen
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  const t = 1 - c
  const cr = Math.cos(roll)
  const sr = Math.sin(roll)
  const [px, py, pz] = center

  for (let k = 0; k < 3; k++) {
    const a = root[k]
    const b = root[k + 4]
    const d = root[k + 8]
    const xx = a * (x * x * t + c) + b * (x * y * t + z * s) + d * (x * z * t - y * s)
    const yy = a * (x * y * t - z * s) + b * (y * y * t + c) + d * (y * z * t + x * s)
    const zz = a * (x * z * t + y * s) + b * (y * z * t - x * s) + d * (z * z * t + c)
    const ux = xx * cr - yy * sr
    const uy = xx * sr + yy * cr
    out[at + k] = ux
    out[at + k + 4] = uy
    out[at + k + 8] = zz
    out[at + k + 12] = root[12 + k] + (a - ux) * px + (b - uy) * py + (d - zz) * pz + b * lift
  }
  out[at + 3] = 0
  out[at + 7] = 0
  out[at + 11] = 0
  out[at + 15] = 1
}

/**
 * Packs per-model uniform parameters (`SculptedModelParams`, 7 x vec4f = 112 bytes) strictly from
 * `manifest`, keeping zero vehicle-specific numbers inside the WGSL shader.
 */
export function writeSculptedModelParams<T extends Float32Array>(out: T, manifest: SculptedCarManifest): T {
  const { fineCellsPerMeter } = sculptedCarFit(manifest)
  const mmPerFineCell = 1000 / fineCellsPerMeter
  out.fill(0, 0, SCULPTED_MODEL_PARAMS_WORDS)
  // [0..3] scale: (fineCellsPerMeter, 1 / fineCellsPerMeter, mmPerFineCell, 0)
  out[0] = fineCellsPerMeter
  out[1] = 1 / fineCellsPerMeter
  out[2] = mmPerFineCell
  out[3] = 0

  const d = manifest.display
  if (d) {
    // [4..7] gearShift: (dx, dy, dz, enabled)
    if (d.gearShiftStepMeters) {
      out[4] = d.gearShiftStepMeters[0]
      out[5] = d.gearShiftStepMeters[1]
      out[6] = d.gearShiftStepMeters[2]
      out[7] = 1
    }
    // [8..11] glyphUv: (uCoord, inactiveV, activeV, enabled)
    if (d.glyphUv && d.glyphUv.atlasSize > 0) {
      const inv = 1 / d.glyphUv.atlasSize
      out[8] = d.glyphUv.uCell * inv
      out[9] = d.glyphUv.inactiveVCell * inv
      out[10] = d.glyphUv.activeVCell * inv
      out[11] = 1
    }
    // [12..15] displayOrigin: (ox, oy, oz, enabled)
    out[12] = d.planeOriginMeters[0]
    out[13] = d.planeOriginMeters[1]
    out[14] = d.planeOriginMeters[2]
    out[15] = 1
    // [16..19] displayPlane: (nx, ny, nz, planeOffsetMm)
    out[16] = d.planeNormal[0]
    out[17] = d.planeNormal[1]
    out[18] = d.planeNormal[2]
    out[19] = d.planeOffsetMm
    // [20..23] displayBounds: (halfWidthMm, centerYMm, halfHeightMm, planeHalfThicknessMm)
    out[20] = d.halfWidthMm
    out[21] = d.centerYMm
    out[22] = d.halfHeightMm
    out[23] = d.planeHalfThicknessMm
    // [24..27] displayColor: (r, g, b, 1)
    out[24] = d.emissiveRgb[0]
    out[25] = d.emissiveRgb[1]
    out[26] = d.emissiveRgb[2]
    out[27] = 1
  }
  return out
}

/**
 * Evaluates all 16 bone matrices + lamp bulbs + wheel surface/rain + brake rotor heat + dash
 * indicators for one sculpted car instance into `out` starting at float offset `offset`.
 */
export function fillSculptedRig(
  out: Float32Array,
  offset: number,
  car: HuskCarPose,
  origin: Vec3,
  rig: readonly SculptedRigBone[],
  manifest: SculptedCarManifest,
  wheels: Wheels['state'] | undefined,
  rain: number,
  doorOverrides?: SculptedDoorOverrides | null,
  driver?: SculptedDriverTelemetry,
): void {
  const { cellsPerMeter, fineCellsPerMeter } = sculptedCarFit(manifest)
  const st = wheels?.get(sculptedWheelKey(car.key))
  const w = st?.wheels

  huskModelMatrix(rootScratch, car, origin)
  // `huskModelMatrix` scales by `HUSK_UNIT = 0.25` (world cells per fine cell).
  // Multiplying by `fineCellsPerMeter` (`40 * fit`) yields world cells per authored meter (`10 * fit`).
  for (let i = 0; i < 12; i++) rootScratch[i] *= fineCellsPerMeter
  out.set(rootScratch, offset)

  const fl = doorOverrides?.left ?? car.doorFL ?? 0
  const fr = doorOverrides?.right ?? car.doorFR ?? 0
  pivotBoneMatrix(out, offset + 16, rootScratch, rig[1].pivot, UP, -fl)
  pivotBoneMatrix(out, offset + 32, rootScratch, rig[2].pivot, UP, fr)

  for (let i = 0; i < 4; i++) {
    const fixed = 3 + i * 2
    const corner = w?.[i]
    const susp = (corner?.susp ?? 0) / cellsPerMeter
    const steer = -(corner?.steer ?? 0)
    pivotBoneMatrix(out, offset + 16 * fixed, rootScratch, rig[fixed].pivot, UP, steer, susp)
    pivotBoneMatrix(
      out,
      offset + 16 * (fixed + 1),
      rootScratch,
      rig[fixed].pivot,
      UP,
      steer,
      susp,
      corner?.roll ?? 0,
    )
    if (corner?.detached) out.fill(0, offset + 16 * fixed, offset + 16 * (fixed + 2))
    out[offset + 520 + i] = corner?.heat ?? 0
  }

  const rigSpec = manifest.rig
  const dialSweep = ((rigSpec?.dialSweepDeg ?? 263) * Math.PI) / 180
  const maxSpeedMph = Math.max(1, rigSpec?.maxSpeedMph ?? 200)
  const maxRpm = Math.max(1000, rigSpec?.maxRpm ?? 9000)
  const idleRpm = Math.max(0, Math.min(maxRpm - 1, rigSpec?.idleRpm ?? 800))
  const steerRatio = rigSpec?.steerRatio ?? 7
  const accelTravel = rigSpec?.accelTravelRad ?? 0.23
  const brakeTravel = rigSpec?.brakeTravelRad ?? 0.18

  const speedKmh = Math.abs(driver?.kmh ?? st?.surface.speedKmh ?? 0)
  const mph = speedKmh / 1.609344
  out[offset + 515] = Math.min(999, Math.round(mph))
  out[offset + 524] = driver ? (driver.gear > 0 ? 3 : driver.gear < 0 ? 1 : 2) : speedKmh > 1 ? 3 : 0
  out[offset + 525] = 0
  out[offset + 526] = 0
  out[offset + 527] = 0

  const rpmFrac = driver
    ? Math.max(0, Math.min(1, (driver.rpm * maxRpm - idleRpm) / Math.max(1, maxRpm - idleRpm)))
    : Math.min(1, speedKmh * 0.0046)
  const speedFrac = Math.min(1, mph / maxSpeedMph)
  const throttle = Math.min(1, Math.max(0, driver?.throttle ?? 0))
  const brake = Math.min(1, Math.max(0, car.lamps?.[0] ?? 0))

  const cabinAngles = [
    -steerRatio * (st?.steer ?? 0),
    -dialSweep * rpmFrac,
    -dialSweep * speedFrac,
    -accelTravel * throttle,
    -brakeTravel * brake,
  ]
  for (let i = 11; i < SCULPTED_BONE_COUNT; i++) {
    pivotBoneMatrix(out, offset + 16 * i, rootScratch, rig[i].pivot, rig[i].axis, cabinAngles[i - 11])
  }

  out[offset + 512] = car.lamps?.[2] ?? 0
  out[offset + 513] = car.lamps?.[0] ?? 0
  out[offset + 514] = car.lamps?.[1] ?? 0
  writeVehicleSurface(out, offset + 516, st?.surface, rain)
}

/** Builds a `DriverDoor` description in body-center cells from a rig door bone and manifest dimensions. */
export function sculptedDriverDoor(
  bone: SculptedRigBone,
  manifest: SculptedCarManifest,
): DriverDoor {
  const { cellsPerMeter } = sculptedCarFit(manifest)
  const d = manifest.door
  return {
    hinge: [bone.pivot[0] * cellsPerMeter, bone.pivot[1] * cellsPerMeter, bone.pivot[2] * cellsPerMeter],
    openRadians: bone.openRadians > 0 ? bone.openRadians : ((d.defaultOpenDegrees ?? 62) * Math.PI) / 180,
    length: d.lengthMeters * cellsPerMeter,
    top: d.topMeters * cellsPerMeter,
    outer: [d.outerMeters[0] * cellsPerMeter, d.outerMeters[1] * cellsPerMeter, d.outerMeters[2] * cellsPerMeter],
    inner: [d.innerMeters[0] * cellsPerMeter, d.innerMeters[1] * cellsPerMeter, d.innerMeters[2] * cellsPerMeter],
  }
}

/** Computes driver cabin seat bounds in local vehicle cells from `manifest.cabin`. */
export function sculptedDriverCabin<T extends { readonly seat: Vec3; readonly floorY: number; readonly ceilY: number; readonly halfW: number }>(
  size: Vec3,
  baseCabin: T,
  manifest: SculptedCarManifest,
): T {
  const { cellsPerMeter } = sculptedCarFit(manifest)
  const c = manifest.cabin
  const floorY = c.floorYMeters * cellsPerMeter
  return {
    ...baseCabin,
    seat: [
      size[0] * 0.5 + c.seatOffsetMeters[0] * cellsPerMeter,
      c.seatOffsetMeters[1] * cellsPerMeter,
      size[2] * 0.5 + c.seatOffsetMeters[2] * cellsPerMeter,
    ],
    floorY,
    ceilY: floorY + c.ceilHeightCells,
    halfW: c.halfWidthCells,
  }
}

/** Computes left and right steering-wheel grip targets in local vehicle cells from `manifest.cabin.steeringWheel`. */
export function sculptedSteeringGripLocal(
  size: Vec3,
  steerRad: number,
  manifest: SculptedCarManifest,
): { readonly left: Vec3; readonly right: Vec3 } | null {
  const sw = manifest.cabin.steeringWheel
  if (!sw) return null
  const { cellsPerMeter } = sculptedCarFit(manifest)
  const turn = Math.max(-sw.maxTurnRad, Math.min(sw.maxTurnRad, -sw.steerRatio * steerRad))
  const grip = (side: -1 | 1): Vec3 => {
    const a = sw.baseAngleRad + side * turn
    const h = sw.radiusMeters * Math.sin(a)
    const z = side * sw.radiusMeters * Math.cos(a)
    return [
      size[0] * 0.5 + (sw.centerMeters[0] + sw.tiltSin * h) * cellsPerMeter,
      (sw.centerMeters[1] + sw.tiltCos * h) * cellsPerMeter,
      size[2] * 0.5 + (sw.centerMeters[2] + z) * cellsPerMeter,
    ]
  }
  return { left: grip(-1), right: grip(1) }
}
