// Voxel contraption assembly & runtime control helpers over 6-DOF joints (#601).
// Builds validated contraption blueprints (welds, motorized axles, hinges, hydraulic pistons,
// directional thrusters, compliant springs, winch cables, breakable cable chains, and
// proximity/speed/altitude/tilt sensors) attachable to vehicles or arbitrary dynamic bodies.

import { wasmView } from './wasm.ts'

export type Vec3 = readonly [number, number, number]
export type Quat = readonly [number, number, number, number]
export type Cell3 = readonly [number, number, number]

export const WORLD_BODY_ID = 0

/** Structural weld material presets aligned with `engine/core/src/joints.rs::FixedJoint::for_material`. */
export const CONTRAPTION_MATERIAL = {
  Steel: 'steel',
  Concrete: 'concrete',
  Brick: 'brick',
  Wood: 'wood',
  Glass: 'glass',
} as const

export type ContraptionMaterial = (typeof CONTRAPTION_MATERIAL)[keyof typeof CONTRAPTION_MATERIAL]

/** Breakable XPBD cable presets aligned with `engine/core/src/joints.rs::CableKind`. */
export const CABLE_KIND = {
  TrolleyWire: 'trolley_wire',
  PowerLine: 'power_line',
  AwningRope: 'awning_rope',
  GuyCable: 'guy_cable',
} as const

export type CableKind = (typeof CABLE_KIND)[keyof typeof CABLE_KIND]

/** Material weld strength defaults matching `support.rs` & `joints.rs` (cell-scale units). */
export const MATERIAL_WELD_DEFAULTS: Readonly<Record<ContraptionMaterial, {
  readonly breakForce: number
  readonly breakTorque: number
  readonly yieldTorque: number
  readonly breakBend: number
}>> = {
  steel: { breakForce: 140_000, breakTorque: 120_000, yieldTorque: 55_000, breakBend: 0.72 },
  concrete: { breakForce: 95_000, breakTorque: 52_000, yieldTorque: 0, breakBend: 0 },
  brick: { breakForce: 52_000, breakTorque: 26_000, yieldTorque: 0, breakBend: 0 },
  wood: { breakForce: 68_000, breakTorque: 48_000, yieldTorque: 28_000, breakBend: 0.34 },
  glass: { breakForce: 18_000, breakTorque: 9_000, yieldTorque: 0, breakBend: 0 },
}

export interface WeldPartSpec {
  readonly kind: 'weld'
  readonly name: string
  readonly bodyA: number
  readonly bodyB: number
  readonly localA: Vec3
  readonly localB: Vec3
  readonly material: ContraptionMaterial
  readonly breakForce: number
  readonly breakTorque: number
  readonly yieldTorque: number
  readonly breakBend: number
  readonly worldCell?: Cell3
}

export interface AxlePartSpec {
  readonly kind: 'axle'
  readonly name: string
  readonly bodyA: number
  readonly bodyB: number
  readonly pivot: Vec3
  readonly axis: Vec3
  readonly targetVelocity: number
  readonly maxTorque: number
  readonly breakForce: number
  readonly worldCell?: Cell3
}

export interface HingePartSpec {
  readonly kind: 'hinge'
  readonly name: string
  readonly bodyA: number
  readonly bodyB: number
  readonly pivot: Vec3
  readonly axis: Vec3
  readonly minAngle?: number
  readonly maxAngle?: number
  readonly targetAngle?: number
  readonly targetVelocity?: number
  readonly maxTorque?: number
  readonly breakForce: number
  readonly worldCell?: Cell3
}

export interface PistonPartSpec {
  readonly kind: 'piston'
  readonly name: string
  readonly bodyA: number
  readonly bodyB: number
  readonly anchorA: Vec3
  readonly anchorB: Vec3
  readonly axis: Vec3
  readonly minTravel: number
  readonly maxTravel: number
  readonly targetPosition: number
  readonly maxForce: number
  readonly stiffness: number
  readonly damping: number
  readonly breakForce: number
}

export interface ThrusterPartSpec {
  readonly kind: 'thruster'
  readonly name: string
  readonly bodyId: number
  readonly localPos: Vec3
  readonly localDir: Vec3
  readonly maxThrust: number
  readonly throttle: number
  readonly fuelSeconds: number
}

export interface SpringPartSpec {
  readonly kind: 'spring'
  readonly name: string
  readonly bodyA: number
  readonly bodyB: number
  readonly localA: Vec3
  readonly localB: Vec3
  readonly restLength: number
  readonly stiffness: number
  readonly damping: number
  readonly maxForce: number
}

export interface WinchPartSpec {
  readonly kind: 'winch'
  readonly name: string
  readonly bodyA: number
  readonly bodyB: number
  readonly worldA: Vec3
  readonly worldB: Vec3
  readonly maxLength: number
  readonly minLength: number
  readonly reelSpeed: number
  readonly breakForce: number
}

export interface CableChainPartSpec {
  readonly kind: 'cable_chain'
  readonly name: string
  readonly cableKind: CableKind
  readonly start: Vec3
  readonly end: Vec3
  readonly segments: number
  readonly slackRatio: number
  readonly maxTension: number
  readonly startCell?: Cell3
  readonly endCell?: Cell3
}

export type SensorTriggerSpec =
  | { readonly kind: 'proximity'; readonly localOrigin: Vec3; readonly localDir: Vec3; readonly maxRange: number; readonly coneCos: number }
  | { readonly kind: 'speed'; readonly minSpeed: number }
  | { readonly kind: 'altitude'; readonly thresholdY: number; readonly triggerBelow: boolean }
  | { readonly kind: 'tilt'; readonly maxUpCos: number }

export type SensorActionSpec =
  | { readonly kind: 'set_thruster_throttle'; readonly targetName: string; readonly onThrottle: number; readonly offThrottle: number }
  | { readonly kind: 'set_motor_velocity'; readonly targetName: string; readonly onVelocity: number; readonly offVelocity: number }
  | { readonly kind: 'set_motor_position'; readonly targetName: string; readonly onPosition: number; readonly offPosition: number }
  | { readonly kind: 'set_winch_speed'; readonly targetName: string; readonly onSpeed: number; readonly offSpeed: number }
  | { readonly kind: 'break_joint'; readonly targetName: string }

export interface SensorPartSpec {
  readonly kind: 'sensor'
  readonly name: string
  readonly bodyId: number
  readonly trigger: SensorTriggerSpec
  readonly action: SensorActionSpec
}

export type ContraptionPartSpec =
  | WeldPartSpec
  | AxlePartSpec
  | HingePartSpec
  | PistonPartSpec
  | ThrusterPartSpec
  | SpringPartSpec
  | WinchPartSpec
  | CableChainPartSpec
  | SensorPartSpec

export interface ContraptionBlueprint {
  readonly name: string
  readonly hostBodyId: number
  readonly parts: readonly ContraptionPartSpec[]
}

export type MountStatus = 'mounted' | 'deferred'

export interface MountedPartHandle {
  readonly name: string
  readonly kind: ContraptionPartSpec['kind']
  readonly runtimeId: number
  readonly status: MountStatus
  readonly spec: ContraptionPartSpec
}

export interface AssembledContraption {
  readonly id: number
  readonly name: string
  readonly hostBodyId: number
  readonly parts: ReadonlyMap<string, MountedPartHandle>
}

export interface ContraptionBodyState {
  readonly id: number
  readonly pos: Vec3
  readonly rot: Quat
  readonly vel: Vec3
}

export interface LocalSensorEvaluation {
  readonly sensorName: string
  readonly triggered: boolean
  readonly measuredValue: number
  readonly action: SensorActionSpec
}

type Reply<T> = T | Promise<T>

/**
 * Backend bridge accepted by `ContraptionController`.
 * Works with existing `mover.ts` (`addFixed`, `addHinge`, `addRope`, `setWinch`, `removeJoint`)
 * while seamlessly accepting optional Wave 2 FFI hooks for motorized axles, pistons, springs,
 * directional thrusters, breakable cables, and sensors.
 */
export interface ContraptionBackend {
  addFixed(
    a: number,
    b: number,
    localA: Vec3,
    localB: Vec3,
    breakForce: number,
    breakTorque: number,
    yieldTorque?: number,
    breakBend?: number,
    worldCell?: Cell3,
  ): Reply<number>
  addHinge(a: number, b: number, pivot: Vec3, axis: Vec3, worldCell?: Cell3): Reply<number>
  addRope(a: number, b: number, worldA: Vec3, worldB: Vec3, maxLen: number, breakForce: number): Reply<number>
  setWinch(jointId: number, speed: number): Reply<boolean>
  removeJoint?(jointId: number): Reply<boolean>
  // Optional Wave 2 contraption hooks (mounted directly when available, recorded as `'deferred'` otherwise).
  addAxle?(spec: AxlePartSpec): Reply<number>
  addPiston?(spec: PistonPartSpec): Reply<number>
  addSpring?(spec: SpringPartSpec): Reply<number>
  addThruster?(spec: ThrusterPartSpec): Reply<number>
  setThrusterThrottle?(thrusterId: number, throttle: number): Reply<boolean>
  removeThruster?(thrusterId: number): Reply<boolean>
  addCableSpan?(spec: CableChainPartSpec): Reply<number>
  removeCableSpan?(cableId: number): Reply<boolean>
  severCablesAt?(pos: Vec3, radius: number): Reply<{ severed: number; snaps: CableSnapRecord[] }>
  addSensor?(spec: SensorPartSpec, targetRuntimeId: number): Reply<number>
  removeSensor?(sensorId: number): Reply<boolean>
  evaluateSensors?(): Reply<SensorReadingRecord[]>
  setJointMotor?(jointId: number, opts: { velocity?: number; position?: number; maxEffort?: number }): Reply<boolean>
}

function assertNever(value: never): never {
  throw new Error(`Unhandled contraption discriminant: ${String(value)}`)
}

function assertFiniteVec3(v: Vec3, label: string): Vec3 {
  if (!Number.isFinite(v[0]) || !Number.isFinite(v[1]) || !Number.isFinite(v[2])) {
    throw new Error(`${label} must contain finite numbers`)
  }
  return [v[0], v[1], v[2]]
}

function normalizeAxis(v: Vec3, label: string): Vec3 {
  const c = assertFiniteVec3(v, label)
  const len = Math.hypot(c[0], c[1], c[2])
  if (len < 1e-6) {
    throw new Error(`${label} must be a non-zero axis vector`)
  }
  return [c[0] / len, c[1] / len, c[2] / len]
}

function assertPositive(v: number, label: string): number {
  if (!Number.isFinite(v) || v <= 0) {
    throw new Error(`${label} must be a finite positive number`)
  }
  return v
}

function quatRotate(q: Quat, v: Vec3): [number, number, number] {
  const ux = q[0], uy = q[1], uz = q[2], w = q[3]
  const tx = 2 * (uy * v[2] - uz * v[1])
  const ty = 2 * (uz * v[0] - ux * v[2])
  const tz = 2 * (ux * v[1] - uy * v[0])
  return [
    v[0] + w * tx + (uy * tz - uz * ty),
    v[1] + w * ty + (uz * tx - ux * tz),
    v[2] + w * tz + (ux * ty - uy * tx),
  ]
}

/**
 * Fluent, validated builder for assembling 6-DOF voxel contraptions on vehicles or dynamic bodies.
 */
export class ContraptionBuilder {
  private readonly name: string
  private readonly hostBodyId: number
  private readonly parts: ContraptionPartSpec[] = []
  private readonly names = new Set<string>()

  constructor(name: string, hostBodyId: number = WORLD_BODY_ID) {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('Contraption name must be non-empty')
    if (!Number.isInteger(hostBodyId) || hostBodyId < 0) {
      throw new Error('hostBodyId must be a non-negative integer')
    }
    this.name = trimmed
    this.hostBodyId = hostBodyId
  }

  private register(part: ContraptionPartSpec): this {
    if (!part.name.trim()) throw new Error('Part name must be non-empty')
    if (this.names.has(part.name)) throw new Error(`Duplicate contraption part name: ${part.name}`)
    this.names.add(part.name)
    this.parts.push(part)
    return this
  }

  addWeld(opts: {
    name: string
    bodyA?: number
    bodyB: number
    localA: Vec3
    localB: Vec3
    material?: ContraptionMaterial
    breakForce?: number
    breakTorque?: number
    yieldTorque?: number
    breakBend?: number
    worldCell?: Cell3
  }): this {
    const material = opts.material ?? CONTRAPTION_MATERIAL.Steel
    const defaults = MATERIAL_WELD_DEFAULTS[material]
    const bodyA = opts.bodyA ?? this.hostBodyId
    if (bodyA === 0 && opts.bodyB === 0) throw new Error('Weld requires at least one dynamic body')
    return this.register({
      kind: 'weld',
      name: opts.name,
      bodyA,
      bodyB: opts.bodyB,
      localA: assertFiniteVec3(opts.localA, 'weld.localA'),
      localB: assertFiniteVec3(opts.localB, 'weld.localB'),
      material,
      breakForce: opts.breakForce ?? defaults.breakForce,
      breakTorque: opts.breakTorque ?? defaults.breakTorque,
      yieldTorque: opts.yieldTorque ?? defaults.yieldTorque,
      breakBend: opts.breakBend ?? defaults.breakBend,
      worldCell: opts.worldCell,
    })
  }

  addAxle(opts: {
    name: string
    bodyA?: number
    bodyB: number
    pivot: Vec3
    axis: Vec3
    targetVelocity?: number
    maxTorque?: number
    breakForce?: number
    worldCell?: Cell3
  }): this {
    const bodyA = opts.bodyA ?? this.hostBodyId
    if (bodyA === 0 && opts.bodyB === 0) throw new Error('Axle requires at least one dynamic body')
    return this.register({
      kind: 'axle',
      name: opts.name,
      bodyA,
      bodyB: opts.bodyB,
      pivot: assertFiniteVec3(opts.pivot, 'axle.pivot'),
      axis: normalizeAxis(opts.axis, 'axle.axis'),
      targetVelocity: Number.isFinite(opts.targetVelocity) ? opts.targetVelocity! : 0,
      maxTorque: assertPositive(opts.maxTorque ?? 80_000, 'axle.maxTorque'),
      breakForce: opts.breakForce ?? Number.POSITIVE_INFINITY,
      worldCell: opts.worldCell,
    })
  }

  addHinge(opts: {
    name: string
    bodyA?: number
    bodyB: number
    pivot: Vec3
    axis: Vec3
    minAngle?: number
    maxAngle?: number
    targetAngle?: number
    targetVelocity?: number
    maxTorque?: number
    breakForce?: number
    worldCell?: Cell3
  }): this {
    const bodyA = opts.bodyA ?? this.hostBodyId
    if (bodyA === 0 && opts.bodyB === 0) throw new Error('Hinge requires at least one dynamic body')
    if (opts.minAngle !== undefined && opts.maxAngle !== undefined && opts.minAngle > opts.maxAngle) {
      throw new Error('Hinge minAngle cannot exceed maxAngle')
    }
    return this.register({
      kind: 'hinge',
      name: opts.name,
      bodyA,
      bodyB: opts.bodyB,
      pivot: assertFiniteVec3(opts.pivot, 'hinge.pivot'),
      axis: normalizeAxis(opts.axis, 'hinge.axis'),
      minAngle: opts.minAngle,
      maxAngle: opts.maxAngle,
      targetAngle: opts.targetAngle,
      targetVelocity: opts.targetVelocity,
      maxTorque: opts.maxTorque,
      breakForce: opts.breakForce ?? Number.POSITIVE_INFINITY,
      worldCell: opts.worldCell,
    })
  }

  addPiston(opts: {
    name: string
    bodyA?: number
    bodyB: number
    anchorA: Vec3
    anchorB: Vec3
    axis: Vec3
    minTravel: number
    maxTravel: number
    targetPosition?: number
    maxForce?: number
    stiffness?: number
    damping?: number
    breakForce?: number
  }): this {
    const bodyA = opts.bodyA ?? this.hostBodyId
    if (bodyA === 0 && opts.bodyB === 0) throw new Error('Piston requires at least one dynamic body')
    if (!Number.isFinite(opts.minTravel) || !Number.isFinite(opts.maxTravel) || opts.minTravel > opts.maxTravel) {
      throw new Error('Piston travel bounds must be finite with minTravel <= maxTravel')
    }
    const target = opts.targetPosition ?? opts.minTravel
    return this.register({
      kind: 'piston',
      name: opts.name,
      bodyA,
      bodyB: opts.bodyB,
      anchorA: assertFiniteVec3(opts.anchorA, 'piston.anchorA'),
      anchorB: assertFiniteVec3(opts.anchorB, 'piston.anchorB'),
      axis: normalizeAxis(opts.axis, 'piston.axis'),
      minTravel: opts.minTravel,
      maxTravel: opts.maxTravel,
      targetPosition: Math.min(opts.maxTravel, Math.max(opts.minTravel, target)),
      maxForce: assertPositive(opts.maxForce ?? 120_000, 'piston.maxForce'),
      stiffness: assertPositive(opts.stiffness ?? 6_000, 'piston.stiffness'),
      damping: assertPositive(opts.damping ?? 450, 'piston.damping'),
      breakForce: opts.breakForce ?? Number.POSITIVE_INFINITY,
    })
  }

  addThruster(opts: {
    name: string
    bodyId?: number
    localPos: Vec3
    localDir: Vec3
    maxThrust: number
    throttle?: number
    fuelSeconds?: number
  }): this {
    const bodyId = opts.bodyId ?? this.hostBodyId
    if (bodyId === 0) throw new Error('Thruster must attach to a dynamic body (bodyId > 0)')
    const throttle = Number.isFinite(opts.throttle) ? Math.min(1, Math.max(0, opts.throttle!)) : 0
    const fuelSeconds = opts.fuelSeconds ?? Number.POSITIVE_INFINITY
    if (fuelSeconds <= 0 && !Number.isNaN(fuelSeconds)) throw new Error('Thruster fuelSeconds must be > 0')
    return this.register({
      kind: 'thruster',
      name: opts.name,
      bodyId,
      localPos: assertFiniteVec3(opts.localPos, 'thruster.localPos'),
      localDir: normalizeAxis(opts.localDir, 'thruster.localDir'),
      maxThrust: assertPositive(opts.maxThrust, 'thruster.maxThrust'),
      throttle,
      fuelSeconds,
    })
  }

  addSpring(opts: {
    name: string
    bodyA?: number
    bodyB: number
    localA: Vec3
    localB: Vec3
    restLength?: number
    stiffness: number
    damping: number
    maxForce?: number
  }): this {
    const bodyA = opts.bodyA ?? this.hostBodyId
    if (bodyA === 0 && opts.bodyB === 0) throw new Error('Spring requires at least one dynamic body')
    return this.register({
      kind: 'spring',
      name: opts.name,
      bodyA,
      bodyB: opts.bodyB,
      localA: assertFiniteVec3(opts.localA, 'spring.localA'),
      localB: assertFiniteVec3(opts.localB, 'spring.localB'),
      restLength: Math.max(0, opts.restLength ?? 0),
      stiffness: assertPositive(opts.stiffness, 'spring.stiffness'),
      damping: Math.max(0, opts.damping),
      maxForce: assertPositive(opts.maxForce ?? 90_000, 'spring.maxForce'),
    })
  }

  addWinch(opts: {
    name: string
    bodyA?: number
    bodyB: number
    worldA: Vec3
    worldB: Vec3
    maxLength: number
    minLength?: number
    reelSpeed?: number
    breakForce?: number
  }): this {
    const bodyA = opts.bodyA ?? this.hostBodyId
    if (bodyA === 0 && opts.bodyB === 0) throw new Error('Winch requires at least one dynamic body')
    const maxLength = assertPositive(opts.maxLength, 'winch.maxLength')
    const minLength = Math.max(0.2, Math.min(maxLength, opts.minLength ?? 1.0))
    return this.register({
      kind: 'winch',
      name: opts.name,
      bodyA,
      bodyB: opts.bodyB,
      worldA: assertFiniteVec3(opts.worldA, 'winch.worldA'),
      worldB: assertFiniteVec3(opts.worldB, 'winch.worldB'),
      maxLength,
      minLength,
      reelSpeed: Number.isFinite(opts.reelSpeed) ? opts.reelSpeed! : 0,
      breakForce: opts.breakForce ?? 90_000,
    })
  }

  addCableChain(opts: {
    name: string
    cableKind?: CableKind
    start: Vec3
    end: Vec3
    segments?: number
    slackRatio?: number
    maxTension?: number
    startCell?: Cell3
    endCell?: Cell3
  }): this {
    const segments = Math.max(2, Math.min(64, Math.round(opts.segments ?? 10)))
    const slackRatio = Math.max(1.0, Math.min(1.5, opts.slackRatio ?? 1.03))
    return this.register({
      kind: 'cable_chain',
      name: opts.name,
      cableKind: opts.cableKind ?? CABLE_KIND.TrolleyWire,
      start: assertFiniteVec3(opts.start, 'cable_chain.start'),
      end: assertFiniteVec3(opts.end, 'cable_chain.end'),
      segments,
      slackRatio,
      maxTension: assertPositive(opts.maxTension ?? 6_500, 'cable_chain.maxTension'),
      startCell: opts.startCell,
      endCell: opts.endCell,
    })
  }

  addSensor(opts: {
    name: string
    bodyId?: number
    trigger: SensorTriggerSpec
    action: SensorActionSpec
  }): this {
    const bodyId = opts.bodyId ?? this.hostBodyId
    if (bodyId === 0) throw new Error('Sensor must mount to a dynamic body (bodyId > 0)')
    let trigger: SensorTriggerSpec
    switch (opts.trigger.kind) {
      case 'proximity':
        trigger = {
          kind: 'proximity',
          localOrigin: assertFiniteVec3(opts.trigger.localOrigin, 'sensor.localOrigin'),
          localDir: normalizeAxis(opts.trigger.localDir, 'sensor.localDir'),
          maxRange: assertPositive(opts.trigger.maxRange, 'sensor.maxRange'),
          coneCos: Math.min(1, Math.max(-1, opts.trigger.coneCos)),
        }
        break
      case 'speed':
        trigger = { kind: 'speed', minSpeed: Math.max(0, opts.trigger.minSpeed) }
        break
      case 'altitude':
        if (!Number.isFinite(opts.trigger.thresholdY)) throw new Error('sensor.thresholdY must be finite')
        trigger = { kind: 'altitude', thresholdY: opts.trigger.thresholdY, triggerBelow: opts.trigger.triggerBelow }
        break
      case 'tilt':
        trigger = { kind: 'tilt', maxUpCos: Math.min(1, Math.max(-1, opts.trigger.maxUpCos)) }
        break
      default:
        assertNever(opts.trigger)
    }
    return this.register({
      kind: 'sensor',
      name: opts.name,
      bodyId,
      trigger,
      action: opts.action,
    })
  }

  build(): ContraptionBlueprint {
    if (this.parts.length === 0) {
      throw new Error(`Contraption "${this.name}" must contain at least one part`)
    }
    return {
      name: this.name,
      hostBodyId: this.hostBodyId,
      parts: [...this.parts],
    }
  }
}

/**
 * Preset: attaches twin/single rocket booster pods to a vehicle or dynamic body with steel decoupler welds,
 * directional thrusters, and an automatic overspeed governor sensor.
 */
export function buildRocketBoosterAttachment(opts: {
  name?: string
  vehicleBodyId: number
  boosterBodyIds: readonly number[]
  mountOffsets?: readonly Vec3[]
  forwardAxis?: Vec3
  thrustPerBooster?: number
  fuelSeconds?: number
  speedCutoff?: number
}): ContraptionBlueprint {
  if (opts.boosterBodyIds.length === 0) {
    throw new Error('Rocket attachment requires at least one booster body')
  }
  const builder = new ContraptionBuilder(opts.name ?? 'rocket-booster-pack', opts.vehicleBodyId)
  const forward = opts.forwardAxis ?? [1, 0, 0]
  const thrust = opts.thrustPerBooster ?? 85_000
  const fuel = opts.fuelSeconds ?? 8.0

  opts.boosterBodyIds.forEach((boosterId, idx) => {
    const side = opts.boosterBodyIds.length === 1 ? 0 : idx % 2 === 0 ? -3.5 : 3.5
    const mount: Vec3 = opts.mountOffsets?.[idx] ?? [-6, 1.5, side]
    builder.addWeld({
      name: `decoupler-${idx}`,
      bodyA: opts.vehicleBodyId,
      bodyB: boosterId,
      localA: mount,
      localB: [0, 0, 0],
      material: CONTRAPTION_MATERIAL.Steel,
    })
    builder.addThruster({
      name: `booster-${idx}`,
      bodyId: boosterId,
      localPos: [-2, 0, 0],
      localDir: forward,
      maxThrust: thrust,
      throttle: 0,
      fuelSeconds: fuel,
    })
    if (opts.speedCutoff !== undefined && opts.speedCutoff > 0) {
      builder.addSensor({
        name: `overspeed-cutoff-${idx}`,
        bodyId: opts.vehicleBodyId,
        trigger: { kind: 'speed', minSpeed: opts.speedCutoff },
        action: {
          kind: 'set_thruster_throttle',
          targetName: `booster-${idx}`,
          onThrottle: 0,
          offThrottle: 1,
        },
      })
    }
  })
  return builder.build()
}

/**
 * Preset: truck-mounted or stationary voxel crane with a motorized slewing turntable axle,
 * elevating boom hinge, hydraulic telescoping piston, hoist winch, and load proximity sensor.
 */
export function buildCraneAssembly(opts: {
  name?: string
  baseBodyId: number
  turntableBodyId: number
  boomBodyId: number
  jibBodyId: number
  hookBodyId: number
  basePivot: Vec3
  boomPivot: Vec3
  hookWorldPos: Vec3
  jibTipWorldPos: Vec3
  maxCableLength?: number
}): ContraptionBlueprint {
  return new ContraptionBuilder(opts.name ?? 'voxel-crane', opts.baseBodyId)
    .addAxle({
      name: 'slew-turntable',
      bodyA: opts.baseBodyId,
      bodyB: opts.turntableBodyId,
      pivot: opts.basePivot,
      axis: [0, 1, 0],
      targetVelocity: 0,
      maxTorque: 120_000,
    })
    .addHinge({
      name: 'boom-luff',
      bodyA: opts.turntableBodyId,
      bodyB: opts.boomBodyId,
      pivot: opts.boomPivot,
      axis: [0, 0, 1],
      minAngle: -0.15,
      maxAngle: 1.25,
      maxTorque: 150_000,
    })
    .addPiston({
      name: 'jib-extension',
      bodyA: opts.boomBodyId,
      bodyB: opts.jibBodyId,
      anchorA: [6, 0, 0],
      anchorB: [-4, 0, 0],
      axis: [1, 0, 0],
      minTravel: 0,
      maxTravel: 18,
      targetPosition: 4,
      maxForce: 140_000,
    })
    .addWinch({
      name: 'hoist-winch',
      bodyA: opts.jibBodyId,
      bodyB: opts.hookBodyId,
      worldA: opts.jibTipWorldPos,
      worldB: opts.hookWorldPos,
      maxLength: opts.maxCableLength ?? 42,
      minLength: 3,
      reelSpeed: 0,
      breakForce: 160_000,
    })
    .addSensor({
      name: 'hook-proximity',
      bodyId: opts.jibBodyId,
      trigger: {
        kind: 'proximity',
        localOrigin: [4, -1, 0],
        localDir: [0, -1, 0],
        maxRange: 48,
        coneCos: 0.5,
      },
      action: {
        kind: 'set_winch_speed',
        targetName: 'hoist-winch',
        onSpeed: 4.5,
        offSpeed: 0,
      },
    })
    .build()
}

/**
 * Preset: compliant 6-DOF spring + motorized axle wheel/bogie suspension rig on a chassis body.
 */
export function buildSpringRig(opts: {
  name?: string
  chassisBodyId: number
  wheelBodyIds: readonly number[]
  hubWorldPositions: readonly Vec3[]
  mountLocalOffsets: readonly Vec3[]
  axleAxis?: Vec3
  springStiffness?: number
  springDamping?: number
}): ContraptionBlueprint {
  const n = opts.wheelBodyIds.length
  if (n === 0 || opts.hubWorldPositions.length !== n || opts.mountLocalOffsets.length !== n) {
    throw new Error('Spring rig requires matching non-empty wheelBodyIds, hubWorldPositions, and mountLocalOffsets')
  }
  const builder = new ContraptionBuilder(opts.name ?? 'spring-suspension-rig', opts.chassisBodyId)
  const axis = opts.axleAxis ?? [0, 0, 1]
  for (let i = 0; i < n; i++) {
    builder.addSpring({
      name: `suspension-spring-${i}`,
      bodyA: opts.chassisBodyId,
      bodyB: opts.wheelBodyIds[i]!,
      localA: opts.mountLocalOffsets[i]!,
      localB: [0, 0, 0],
      restLength: 2.0,
      stiffness: opts.springStiffness ?? 4_500,
      damping: opts.springDamping ?? 320,
    })
    builder.addAxle({
      name: `drive-axle-${i}`,
      bodyA: opts.chassisBodyId,
      bodyB: opts.wheelBodyIds[i]!,
      pivot: opts.hubWorldPositions[i]!,
      axis,
      targetVelocity: 0,
      maxTorque: 65_000,
    })
  }
  return builder.build()
}

/**
 * Runtime manager assembling blueprints over `ContraptionBackend`, driving actuators,
 * decoupling rocket stages, and evaluating sensors deterministically.
 */
export class ContraptionController {
  private nextId = 1
  private readonly backend: ContraptionBackend
  private readonly assembled = new Map<number, {
    id: number
    name: string
    hostBodyId: number
    parts: Map<string, MountedPartHandle>
  }>()

  constructor(backend: ContraptionBackend) {
    this.backend = backend
  }

  get(contraptionId: number): AssembledContraption | undefined {
    return this.assembled.get(contraptionId)
  }

  list(): AssembledContraption[] {
    return [...this.assembled.values()]
  }

  async assemble(blueprint: ContraptionBlueprint): Promise<AssembledContraption> {
    const id = this.nextId++
    const parts = new Map<string, MountedPartHandle>()
    // Mount structural joints, actuators, and cables before sensors so sensor target IDs resolve cleanly.
    const deferredSensors: SensorPartSpec[] = []

    for (const part of blueprint.parts) {
      if (part.kind === 'sensor') {
        deferredSensors.push(part)
        continue
      }
      const handle = await this.mountPart(part)
      parts.set(part.name, handle)
    }

    for (const sensor of deferredSensors) {
      const targetHandle = parts.get(sensor.action.targetName)
      const targetId = targetHandle?.runtimeId ?? 0
      if (this.backend.addSensor && targetId > 0) {
        const runtimeId = await this.backend.addSensor(sensor, targetId)
        parts.set(sensor.name, {
          name: sensor.name,
          kind: 'sensor',
          runtimeId,
          status: runtimeId > 0 ? 'mounted' : 'deferred',
          spec: sensor,
        })
      } else {
        parts.set(sensor.name, {
          name: sensor.name,
          kind: 'sensor',
          runtimeId: 0,
          status: 'deferred',
          spec: sensor,
        })
      }
    }

    const entry = { id, name: blueprint.name, hostBodyId: blueprint.hostBodyId, parts }
    this.assembled.set(id, entry)
    return entry
  }

  private async mountPart(part: Exclude<ContraptionPartSpec, SensorPartSpec>): Promise<MountedPartHandle> {
    switch (part.kind) {
      case 'weld': {
        const runtimeId = await this.backend.addFixed(
          part.bodyA,
          part.bodyB,
          part.localA,
          part.localB,
          part.breakForce,
          part.breakTorque,
          part.yieldTorque,
          part.breakBend,
          part.worldCell,
        )
        return { name: part.name, kind: part.kind, runtimeId, status: runtimeId > 0 ? 'mounted' : 'deferred', spec: part }
      }
      case 'axle': {
        if (this.backend.addAxle) {
          const runtimeId = await this.backend.addAxle(part)
          return { name: part.name, kind: part.kind, runtimeId, status: runtimeId > 0 ? 'mounted' : 'deferred', spec: part }
        }
        const runtimeId = await this.backend.addHinge(part.bodyA, part.bodyB, part.pivot, part.axis, part.worldCell)
        if (runtimeId > 0 && this.backend.setJointMotor) {
          await this.backend.setJointMotor(runtimeId, { velocity: part.targetVelocity, maxEffort: part.maxTorque })
        }
        return { name: part.name, kind: part.kind, runtimeId, status: runtimeId > 0 ? 'mounted' : 'deferred', spec: part }
      }
      case 'hinge': {
        const runtimeId = await this.backend.addHinge(part.bodyA, part.bodyB, part.pivot, part.axis, part.worldCell)
        if (runtimeId > 0 && this.backend.setJointMotor && (part.targetVelocity !== undefined || part.targetAngle !== undefined)) {
          await this.backend.setJointMotor(runtimeId, {
            velocity: part.targetVelocity,
            position: part.targetAngle,
            maxEffort: part.maxTorque,
          })
        }
        return { name: part.name, kind: part.kind, runtimeId, status: runtimeId > 0 ? 'mounted' : 'deferred', spec: part }
      }
      case 'piston': {
        if (!this.backend.addPiston) {
          return { name: part.name, kind: part.kind, runtimeId: 0, status: 'deferred', spec: part }
        }
        const runtimeId = await this.backend.addPiston(part)
        return { name: part.name, kind: part.kind, runtimeId, status: runtimeId > 0 ? 'mounted' : 'deferred', spec: part }
      }
      case 'thruster': {
        if (!this.backend.addThruster) {
          return { name: part.name, kind: part.kind, runtimeId: 0, status: 'deferred', spec: part }
        }
        const runtimeId = await this.backend.addThruster(part)
        return { name: part.name, kind: part.kind, runtimeId, status: runtimeId > 0 ? 'mounted' : 'deferred', spec: part }
      }
      case 'spring': {
        if (!this.backend.addSpring) {
          return { name: part.name, kind: part.kind, runtimeId: 0, status: 'deferred', spec: part }
        }
        const runtimeId = await this.backend.addSpring(part)
        return { name: part.name, kind: part.kind, runtimeId, status: runtimeId > 0 ? 'mounted' : 'deferred', spec: part }
      }
      case 'winch': {
        const runtimeId = await this.backend.addRope(
          part.bodyA,
          part.bodyB,
          part.worldA,
          part.worldB,
          part.maxLength,
          part.breakForce,
        )
        if (runtimeId > 0 && part.reelSpeed !== 0) {
          await this.backend.setWinch(runtimeId, part.reelSpeed)
        }
        return { name: part.name, kind: part.kind, runtimeId, status: runtimeId > 0 ? 'mounted' : 'deferred', spec: part }
      }
      case 'cable_chain': {
        if (!this.backend.addCableSpan) {
          return { name: part.name, kind: part.kind, runtimeId: 0, status: 'deferred', spec: part }
        }
        const runtimeId = await this.backend.addCableSpan(part)
        return { name: part.name, kind: part.kind, runtimeId, status: runtimeId > 0 ? 'mounted' : 'deferred', spec: part }
      }
      default:
        assertNever(part)
    }
  }

  async setThrusterThrottle(contraptionId: number, partName: string, throttle: number): Promise<boolean> {
    if (!Number.isFinite(throttle)) return false
    const handle = this.assembled.get(contraptionId)?.parts.get(partName)
    if (!handle || handle.kind !== 'thruster' || handle.runtimeId <= 0 || !this.backend.setThrusterThrottle) {
      return false
    }
    return Boolean(await this.backend.setThrusterThrottle(handle.runtimeId, Math.min(1, Math.max(0, throttle))))
  }

  async setAllThrusters(contraptionId: number, throttle: number): Promise<number> {
    if (!Number.isFinite(throttle)) return 0
    const entry = this.assembled.get(contraptionId)
    if (!entry || !this.backend.setThrusterThrottle) return 0
    const clamped = Math.min(1, Math.max(0, throttle))
    let updated = 0
    for (const handle of entry.parts.values()) {
      if (handle.kind === 'thruster' && handle.runtimeId > 0) {
        if (await this.backend.setThrusterThrottle(handle.runtimeId, clamped)) updated++
      }
    }
    return updated
  }

  async setWinchSpeed(contraptionId: number, partName: string, speed: number): Promise<boolean> {
    if (!Number.isFinite(speed)) return false
    const handle = this.assembled.get(contraptionId)?.parts.get(partName)
    if (!handle || handle.kind !== 'winch' || handle.runtimeId <= 0) return false
    return Boolean(await this.backend.setWinch(handle.runtimeId, speed))
  }

  async setMotorTarget(
    contraptionId: number,
    partName: string,
    opts: { velocity?: number; position?: number; maxEffort?: number },
  ): Promise<boolean> {
    const handle = this.assembled.get(contraptionId)?.parts.get(partName)
    if (!handle || handle.runtimeId <= 0 || !this.backend.setJointMotor) return false
    if (handle.kind !== 'axle' && handle.kind !== 'hinge' && handle.kind !== 'piston') return false
    return Boolean(await this.backend.setJointMotor(handle.runtimeId, opts))
  }

  /** Decouples a named weld or joint (e.g. jettisoning spent rocket booster pods). */
  async decouple(contraptionId: number, partName: string): Promise<boolean> {
    const entry = this.assembled.get(contraptionId)
    const handle = entry?.parts.get(partName)
    if (!entry || !handle || handle.runtimeId <= 0 || !this.backend.removeJoint) return false
    const removed = Boolean(await this.backend.removeJoint(handle.runtimeId))
    if (removed) entry.parts.delete(partName)
    return removed
  }

  /** Removes all mounted joints, thrusters, and cables belonging to a contraption. */
  async disassemble(contraptionId: number): Promise<void> {
    const entry = this.assembled.get(contraptionId)
    if (!entry) return
    this.assembled.delete(contraptionId)
    for (const handle of entry.parts.values()) {
      if (handle.runtimeId <= 0) continue
      if (handle.kind === 'thruster') {
        await this.backend.removeThruster?.(handle.runtimeId)
      } else if (handle.kind === 'cable_chain') {
        await this.backend.removeCableSpan?.(handle.runtimeId)
      } else if (handle.kind === 'sensor') {
        await this.backend.removeSensor?.(handle.runtimeId)
      } else {
        await this.backend.removeJoint?.(handle.runtimeId)
      }
    }
  }

  /**
   * Pure deterministic sensor evaluator mirroring `joints.rs::JointSet::evaluate_sensors`,
   * usable for client-side telemetry or driving contraptions over the existing mover API.
   */
  evaluateLocalSensors(
    contraptionId: number,
    bodies: readonly ContraptionBodyState[],
    raycast?: (origin: Vec3, dir: Vec3, maxRange: number) => number | null,
  ): LocalSensorEvaluation[] {
    const entry = this.assembled.get(contraptionId)
    if (!entry) return []
    const byId = new Map<number, ContraptionBodyState>()
    for (const b of bodies) byId.set(b.id, b)

    const results: LocalSensorEvaluation[] = []
    for (const handle of entry.parts.values()) {
      if (handle.spec.kind !== 'sensor') continue
      const body = byId.get(handle.spec.bodyId)
      if (!body) continue
      const trig = handle.spec.trigger
      let triggered = false
      let measuredValue = 0

      switch (trig.kind) {
        case 'proximity': {
          const offset = quatRotate(body.rot, trig.localOrigin)
          const origin: Vec3 = [body.pos[0] + offset[0], body.pos[1] + offset[1], body.pos[2] + offset[2]]
          const dir = quatRotate(body.rot, trig.localDir)
          let closest = Number.POSITIVE_INFINITY
          if (raycast) {
            const d = raycast(origin, dir, trig.maxRange)
            if (d !== null && Number.isFinite(d) && d >= 0 && d <= trig.maxRange) closest = d
          }
          for (const other of bodies) {
            if (other.id === body.id) continue
            const dx = other.pos[0] - origin[0]
            const dy = other.pos[1] - origin[1]
            const dz = other.pos[2] - origin[2]
            const dist = Math.hypot(dx, dy, dz)
            if (dist < 1e-4 || dist > trig.maxRange) continue
            const cos = (dx * dir[0] + dy * dir[1] + dz * dir[2]) / dist
            if (cos >= trig.coneCos && dist < closest) closest = dist
          }
          triggered = closest <= trig.maxRange
          measuredValue = triggered ? closest : trig.maxRange
          break
        }
        case 'speed': {
          const speed = Math.hypot(body.vel[0], body.vel[1], body.vel[2])
          measuredValue = speed
          triggered = speed >= trig.minSpeed
          break
        }
        case 'altitude': {
          measuredValue = body.pos[1]
          triggered = trig.triggerBelow ? body.pos[1] <= trig.thresholdY : body.pos[1] >= trig.thresholdY
          break
        }
        case 'tilt': {
          const up = quatRotate(body.rot, [0, 1, 0])
          measuredValue = up[1]
          triggered = up[1] <= trig.maxUpCos
          break
        }
        default:
          assertNever(trig)
      }

      results.push({
        sensorName: handle.name,
        triggered,
        measuredValue,
        action: handle.spec.action,
      })
    }
    return results
  }

  /** Applies evaluated local sensor actions against mounted backend actuators. */
  async applySensorEvaluations(contraptionId: number, evaluations: readonly LocalSensorEvaluation[]): Promise<void> {
    for (const ev of evaluations) {
      const act = ev.action
      switch (act.kind) {
        case 'set_thruster_throttle':
          await this.setThrusterThrottle(contraptionId, act.targetName, ev.triggered ? act.onThrottle : act.offThrottle)
          break
        case 'set_motor_velocity':
          await this.setMotorTarget(contraptionId, act.targetName, { velocity: ev.triggered ? act.onVelocity : act.offVelocity })
          break
        case 'set_motor_position':
          await this.setMotorTarget(contraptionId, act.targetName, { position: ev.triggered ? act.onPosition : act.offPosition })
          break
        case 'set_winch_speed':
          await this.setWinchSpeed(contraptionId, act.targetName, ev.triggered ? act.onSpeed : act.offSpeed)
          break
        case 'break_joint':
          if (ev.triggered) await this.decouple(contraptionId, act.targetName)
          break
        default:
          assertNever(act)
      }
    }
  }
}

// ── Wave 2C-1: Typed Wasm FFI contracts, event drains & contraption backend (#601) ──

export interface SteamEventRecord {
  pos: [number, number, number]
  intensity: number
  waterEvaporated: number
}

export interface ElectricArcRecord {
  sourceId: number
  pos: [number, number, number]
  intensity: number
  waterConducted: boolean
  targetBodyId: number
}

export interface CableSnapRecord {
  chainId: number
  segmentIndex: number
  pos: [number, number, number]
  recoilVel: [number, number, number]
  tension: number
  kind: number
  energized: boolean
}

export interface StressCreakRecord {
  pos: [number, number, number]
  material: number
  stress: number
  cantileverCells: number
  failureMode: number
  bendAxis: [number, number, number]
}

export interface PancakeEventRecord {
  pos: [number, number, number]
  stages: number
  crushedCells: number
  targetBodyId: number
}

export interface ThermalPlumeRecord {
  origin: [number, number, number]
  radius: number
  height: number
  strength: number
  cellCount: number
}

export interface JointYieldRecord {
  jointId: number
  yieldedAngle: number
  deltaAngle: number
  torque: number
}

export interface JointCreakRecord {
  jointId: number
  stressRatio: number
  force: number
  torque: number
}

export interface SensorReadingRecord {
  sensorId: number
  triggered: boolean
  value: number
}

export interface SightSampleRecord {
  visibility: number
  glimpse: [number, number, number] | null
}

export interface EqsCandidateRecord {
  pos: [number, number, number]
  score: number
}

export interface DrainedPillarEvents {
  steam: SteamEventRecord[]
  electricArcs: ElectricArcRecord[]
  cableSnaps: CableSnapRecord[]
  creaks: StressCreakRecord[]
  pancakes: PancakeEventRecord[]
  updrafts: ThermalPlumeRecord[]
  jointYields: JointYieldRecord[]
  jointCreaks: JointCreakRecord[]
}

export type PillarCommand =
  | { op: 'stressAnalyze'; low: Cell3; size: readonly [number, number, number] }
  | { op: 'pancakeCrush'; at: Cell3; massKg: number; speed: number; radius: number }
  | { op: 'liveWireAdd'; pos: Vec3; voltage: number; radius: number }
  | { op: 'liveWireUpdate'; id: number; pos: Vec3; active: boolean }
  | { op: 'liveWireRemove'; id: number }
  | { op: 'fireExtinguishCoupled'; rainIntensity?: number }
  | { op: 'queryUpdraft'; pos: Vec3 }
  | { op: 'queryThermalPlumes' }
  | { op: 'cableAdd'; start: Vec3; end: Vec3; segments: number; kind: number; startCell?: Cell3; endCell?: Cell3 }
  | { op: 'cableRemove'; id: number }
  | { op: 'cableSever'; pos: Vec3; radius: number }
  | { op: 'thrusterAdd'; bodyId: number; localPos: Vec3; localDir: Vec3; maxThrust: number; throttle: number; fuelSeconds?: number }
  | { op: 'thrusterThrottle'; id: number; throttle: number }
  | { op: 'thrusterRemove'; id: number }
  | { op: 'jointAddAxle'; bodyA: number; bodyB: number; pivot: Vec3; axis: Vec3; targetVelocity: number; maxTorque: number; breakForce?: number }
  | { op: 'jointAddPiston'; bodyA: number; bodyB: number; localA: Vec3; localB: Vec3; axis: Vec3; minTravel: number; maxTravel: number; targetPosition: number; maxForce: number; breakForce?: number }
  | { op: 'jointAddSpring'; bodyA: number; bodyB: number; localA: Vec3; localB: Vec3; linHz: number; linZeta: number; angHz: number; angZeta: number; maxForce: number; maxTorque: number }
  | { op: 'jointSetMotor'; jointId: number; mode: 0 | 1 | 2; target: number; maxEffort?: number }
  | { op: 'sensorAdd'; bodyId: number; kindTag: number; params: readonly [number, number, number, number, number, number, number, number]; actionTag: number; targetId: number; onVal: number; offVal: number }
  | { op: 'sensorRemove'; id: number }
  | { op: 'sensorEvalAll' }
  | { op: 'ragdollEnableReflexes'; id: number }
  | { op: 'ragdollBlastCover'; id: number; blastPos: Vec3; intensity: number }
  | { op: 'ragdollTryGrab'; id: number; handBone: number; anchorPos: Vec3 }
  | { op: 'ragdollReleaseGrab'; id: number; handBone: number }
  | { op: 'ragdollStandUp'; id: number }
  | { op: 'ragdollActiveReflex'; id: number }
  | { op: 'perceptionMediaClear' }
  | { op: 'perceptionMediaAdd'; pos: Vec3; radius: number; smoke: number; steam: number }
  | { op: 'perceptionSampleSight'; from: Vec3; to: Vec3; luminance: number }
  | { op: 'eqsFindCoverLive'; observer: Vec3; threat: Vec3; radius: number }
  | { op: 'drainEvents' }

export interface PillarResult {
  op: PillarCommand['op']
  ok: boolean
  value?: number
  updraft?: [number, number, number]
  plumes?: ThermalPlumeRecord[]
  sight?: SightSampleRecord
  cover?: EqsCandidateRecord[]
  sensorReadings?: SensorReadingRecord[]
  events?: DrainedPillarEvents
}

/** Subset of `core.wasm` exports used by Wave 2C-1 systemic physics, contraptions, ragdoll reflexes & AI FFI. */
export interface PillarWasmCore {
  memory: WebAssembly.Memory
  joints_add_fixed?(a: number, b: number, lax: number, lay: number, laz: number, lbx: number, lby: number, lbz: number, bf: number, bt: number, yt: number, bb: number): number
  joints_add_hinge?(a: number, b: number, px: number, py: number, pz: number, ax: number, ay: number, az: number, wx: number, wy: number, wz: number): number
  joints_add_rope?(a: number, b: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, maxLen: number, breakForce: number): number
  joints_set_winch?(jointId: number, speed: number): number
  joints_remove?(jointId: number): number
  joints_add_axle?(a: number, b: number, px: number, py: number, pz: number, ax: number, ay: number, az: number, targetVel: number, maxTorque: number, breakForce: number): number
  joints_add_piston?(a: number, b: number, lax: number, lay: number, laz: number, lbx: number, lby: number, lbz: number, ax: number, ay: number, az: number, minTravel: number, maxTravel: number, targetPos: number, maxForce: number, breakForce: number): number
  joints_add_spring_6dof?(a: number, b: number, lax: number, lay: number, laz: number, lbx: number, lby: number, lbz: number, linHz: number, linZeta: number, angHz: number, angZeta: number, maxForce: number, maxTorque: number): number
  joints_set_motor?(jointId: number, mode: number, target: number, maxEffort: number): number
  joints_yields_drain?(): number
  joints_yields_ptr?(): number
  joints_yields_stride?(): number
  joints_creaks_drain?(): number
  joints_creaks_ptr?(): number
  joints_creaks_stride?(): number
  stress_analyze?(x0: number, y0: number, z0: number, sx: number, sy: number, sz: number): number
  stress_creaks_drain?(): number
  stress_creaks_ptr?(): number
  stress_creaks_stride?(): number
  pancake_crush?(x: number, y: number, z: number, massKg: number, speed: number, radius: number): number
  pancake_drain?(): number
  pancake_ptr?(): number
  pancake_stride?(): number
  water_live_wire_add?(x: number, y: number, z: number, voltage: number, radius: number): number
  water_live_wire_update?(id: number, x: number, y: number, z: number, active: number): number
  water_live_wire_remove?(id: number): number
  water_propagate_electricity?(): number
  water_electricity_at?(x: number, y: number, z: number): number
  water_electric_arcs_drain?(): number
  water_electric_arcs_ptr?(): number
  water_electric_arcs_stride?(): number
  fire_extinguish_coupled?(rainIntensity: number): number
  fire_steam_drain?(): number
  fire_steam_ptr?(): number
  fire_steam_stride?(): number
  fire_updraft_at?(x: number, y: number, z: number): number
  fire_thermal_plumes_query?(): number
  fire_thermal_plumes_ptr?(): number
  fire_thermal_plumes_stride?(): number
  cable_span_add?(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number, segments: number, kind: number): number
  cable_span_add_anchored?(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number, segments: number, kind: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number): number
  cable_span_remove?(id: number): number
  cable_sever_at?(x: number, y: number, z: number, radius: number): number
  cable_snaps_drain?(): number
  cable_snaps_ptr?(): number
  cable_snaps_stride?(): number
  thruster_add?(bodyId: number, lx: number, ly: number, lz: number, dx: number, dy: number, dz: number, maxThrust: number, throttle: number, fuelSeconds: number): number
  thruster_set_throttle?(id: number, throttle: number): number
  thruster_remove?(id: number): number
  sensor_add?(bodyId: number, kindTag: number, p0: number, p1: number, p2: number, p3: number, p4: number, p5: number, p6: number, p7: number, actionTag: number, targetId: number, onVal: number, offVal: number): number
  sensor_remove?(id: number): number
  sensor_eval_all?(): number
  sensor_readings_ptr?(): number
  sensor_readings_stride?(): number
  ragdoll_enable_reflexes?(id: number): number
  ragdoll_blast_cover?(id: number, bx: number, by: number, bz: number, intensity: number): number
  ragdoll_try_grab?(id: number, handBone: number, ax: number, ay: number, az: number): number
  ragdoll_release_grab?(id: number, handBone: number): number
  ragdoll_stand_up?(id: number): number
  ragdoll_active_reflex?(id: number): number
  perception_media_clear?(): void
  perception_media_add?(x: number, y: number, z: number, radius: number, smoke: number, steam: number): number
  perception_sample_sight?(ax: number, ay: number, az: number, bx: number, by: number, bz: number, luminance: number): number
  perception_sight_sample_ptr?(): number
  eqs_find_cover_live?(ox: number, oy: number, oz: number, tx: number, ty: number, tz: number, radius: number): number
  eqs_results_ptr?(): number
}

export function emptyPillarEvents(): DrainedPillarEvents {
  return {
    steam: [],
    electricArcs: [],
    cableSnaps: [],
    creaks: [],
    pancakes: [],
    updrafts: [],
    jointYields: [],
    jointCreaks: [],
  }
}

export function cableKindToCode(kind: CableKind): number {
  switch (kind) {
    case CABLE_KIND.TrolleyWire: return 0
    case CABLE_KIND.PowerLine: return 1
    case CABLE_KIND.AwningRope: return 2
    case CABLE_KIND.GuyCable: return 3
    default: assertNever(kind)
  }
}

function readThermalPlumes(core: PillarWasmCore): ThermalPlumeRecord[] {
  if (!core.fire_thermal_plumes_query || !core.fire_thermal_plumes_ptr) return []
  const n = core.fire_thermal_plumes_query()
  if (n <= 0) return []
  const stride = core.fire_thermal_plumes_stride?.() ?? 7
  const ptr = core.fire_thermal_plumes_ptr()
  const v = wasmView(Float32Array, core.memory, ptr, n * stride)
  const out: ThermalPlumeRecord[] = []
  for (let i = 0; i < n; i++) {
    const o = i * stride
    out.push({
      origin: [v[o]!, v[o + 1]!, v[o + 2]!],
      radius: v[o + 3]!,
      height: v[o + 4]!,
      strength: v[o + 5]!,
      cellCount: Math.round(v[o + 6]!),
    })
  }
  return out
}

function drainCableSnapsFromCore(core: PillarWasmCore): CableSnapRecord[] {
  if (!core.cable_snaps_drain || !core.cable_snaps_ptr) return []
  const n = core.cable_snaps_drain()
  if (n <= 0) return []
  const stride = core.cable_snaps_stride?.() ?? 11
  const ptr = core.cable_snaps_ptr()
  const v = wasmView(Float32Array, core.memory, ptr, n * stride)
  const out: CableSnapRecord[] = []
  for (let i = 0; i < n; i++) {
    const o = i * stride
    out.push({
      chainId: Math.round(v[o]!),
      segmentIndex: Math.round(v[o + 1]!),
      pos: [v[o + 2]!, v[o + 3]!, v[o + 4]!],
      recoilVel: [v[o + 5]!, v[o + 6]!, v[o + 7]!],
      tension: v[o + 8]!,
      kind: Math.round(v[o + 9]!),
      energized: v[o + 10]! > 0.5,
    })
  }
  return out
}

/** Drains all queued Wave 2C-1 systemic physics & chemistry events from `core.wasm`. */
export function drainPillarEvents(core: PillarWasmCore): DrainedPillarEvents {
  const events = emptyPillarEvents()
  if (core.fire_steam_drain && core.fire_steam_ptr) {
    const n = core.fire_steam_drain()
    if (n > 0) {
      const stride = core.fire_steam_stride?.() ?? 5
      const ptr = core.fire_steam_ptr()
      const v = wasmView(Float32Array, core.memory, ptr, n * stride)
      for (let i = 0; i < n; i++) {
        const o = i * stride
        events.steam.push({ pos: [v[o]!, v[o + 1]!, v[o + 2]!], intensity: v[o + 3]!, waterEvaporated: v[o + 4]! })
      }
    }
  }
  if (core.water_electric_arcs_drain && core.water_electric_arcs_ptr) {
    const n = core.water_electric_arcs_drain()
    if (n > 0) {
      const stride = core.water_electric_arcs_stride?.() ?? 7
      const ptr = core.water_electric_arcs_ptr()
      const v = wasmView(Float32Array, core.memory, ptr, n * stride)
      for (let i = 0; i < n; i++) {
        const o = i * stride
        events.electricArcs.push({
          sourceId: Math.round(v[o]!),
          pos: [v[o + 1]!, v[o + 2]!, v[o + 3]!],
          intensity: v[o + 4]!,
          waterConducted: v[o + 5]! > 0.5,
          targetBodyId: Math.round(v[o + 6]!),
        })
      }
    }
  }
  events.cableSnaps = drainCableSnapsFromCore(core)
  if (core.stress_creaks_drain && core.stress_creaks_ptr) {
    const n = core.stress_creaks_drain()
    if (n > 0) {
      const stride = core.stress_creaks_stride?.() ?? 10
      const ptr = core.stress_creaks_ptr()
      const v = wasmView(Float32Array, core.memory, ptr, n * stride)
      for (let i = 0; i < n; i++) {
        const o = i * stride
        events.creaks.push({
          pos: [Math.round(v[o]!), Math.round(v[o + 1]!), Math.round(v[o + 2]!)],
          material: Math.round(v[o + 3]!),
          stress: v[o + 4]!,
          cantileverCells: Math.round(v[o + 5]!),
          failureMode: Math.round(v[o + 6]!),
          bendAxis: [v[o + 7]!, v[o + 8]!, v[o + 9]!],
        })
      }
    }
  }
  if (core.pancake_drain && core.pancake_ptr) {
    const n = core.pancake_drain()
    if (n > 0) {
      const stride = core.pancake_stride?.() ?? 6
      const ptr = core.pancake_ptr()
      const v = wasmView(Float32Array, core.memory, ptr, n * stride)
      for (let i = 0; i < n; i++) {
        const o = i * stride
        events.pancakes.push({
          pos: [Math.round(v[o]!), Math.round(v[o + 1]!), Math.round(v[o + 2]!)],
          stages: Math.round(v[o + 3]!),
          crushedCells: Math.round(v[o + 4]!),
          targetBodyId: Math.round(v[o + 5]!),
        })
      }
    }
  }
  events.updrafts = readThermalPlumes(core)
  if (core.joints_yields_drain && core.joints_yields_ptr) {
    const n = core.joints_yields_drain()
    if (n > 0) {
      const stride = core.joints_yields_stride?.() ?? 4
      const ptr = core.joints_yields_ptr()
      const v = wasmView(Float32Array, core.memory, ptr, n * stride)
      for (let i = 0; i < n; i++) {
        const o = i * stride
        events.jointYields.push({
          jointId: Math.round(v[o]!),
          yieldedAngle: v[o + 1]!,
          deltaAngle: v[o + 2]!,
          torque: v[o + 3]!,
        })
      }
    }
  }
  if (core.joints_creaks_drain && core.joints_creaks_ptr) {
    const n = core.joints_creaks_drain()
    if (n > 0) {
      const stride = core.joints_creaks_stride?.() ?? 4
      const ptr = core.joints_creaks_ptr()
      const v = wasmView(Float32Array, core.memory, ptr, n * stride)
      for (let i = 0; i < n; i++) {
        const o = i * stride
        events.jointCreaks.push({
          jointId: Math.round(v[o]!),
          stressRatio: v[o + 1]!,
          force: v[o + 2]!,
          torque: v[o + 3]!,
        })
      }
    }
  }
  return events
}

/** Executes one typed `PillarCommand` against a loaded `core.wasm` instance. */
export function executePillarCommand(core: PillarWasmCore, cmd: PillarCommand): PillarResult {
  switch (cmd.op) {
    case 'stressAnalyze': {
      if (!core.stress_analyze) return { op: cmd.op, ok: false }
      const v = core.stress_analyze(cmd.low[0], cmd.low[1], cmd.low[2], cmd.size[0], cmd.size[1], cmd.size[2])
      return { op: cmd.op, ok: true, value: v }
    }
    case 'pancakeCrush': {
      if (!core.pancake_crush) return { op: cmd.op, ok: false }
      const stages = core.pancake_crush(cmd.at[0], cmd.at[1], cmd.at[2], cmd.massKg, cmd.speed, cmd.radius)
      return { op: cmd.op, ok: true, value: stages }
    }
    case 'liveWireAdd': {
      if (!core.water_live_wire_add) return { op: cmd.op, ok: false }
      const id = core.water_live_wire_add(cmd.pos[0], cmd.pos[1], cmd.pos[2], cmd.voltage, cmd.radius)
      return { op: cmd.op, ok: id > 0, value: id }
    }
    case 'liveWireUpdate': {
      if (!core.water_live_wire_update) return { op: cmd.op, ok: false }
      const ok = core.water_live_wire_update(cmd.id, cmd.pos[0], cmd.pos[1], cmd.pos[2], cmd.active ? 1 : 0) !== 0
      return { op: cmd.op, ok }
    }
    case 'liveWireRemove': {
      if (!core.water_live_wire_remove) return { op: cmd.op, ok: false }
      return { op: cmd.op, ok: core.water_live_wire_remove(cmd.id) !== 0 }
    }
    case 'fireExtinguishCoupled': {
      if (!core.fire_extinguish_coupled) return { op: cmd.op, ok: false }
      const count = core.fire_extinguish_coupled(cmd.rainIntensity ?? -1)
      return { op: cmd.op, ok: true, value: count }
    }
    case 'queryUpdraft': {
      if (!core.fire_updraft_at) return { op: cmd.op, ok: false }
      const ptr = core.fire_updraft_at(cmd.pos[0], cmd.pos[1], cmd.pos[2])
      const v = wasmView(Float32Array, core.memory, ptr, 3)
      return { op: cmd.op, ok: true, updraft: [v[0]!, v[1]!, v[2]!] }
    }
    case 'queryThermalPlumes': {
      if (!core.fire_thermal_plumes_query) return { op: cmd.op, ok: false }
      const plumes = readThermalPlumes(core)
      return { op: cmd.op, ok: true, value: plumes.length, plumes }
    }
    case 'cableAdd': {
      if (cmd.startCell && cmd.endCell && core.cable_span_add_anchored) {
        const id = core.cable_span_add_anchored(
          cmd.start[0], cmd.start[1], cmd.start[2],
          cmd.end[0], cmd.end[1], cmd.end[2],
          cmd.segments, cmd.kind,
          cmd.startCell[0], cmd.startCell[1], cmd.startCell[2],
          cmd.endCell[0], cmd.endCell[1], cmd.endCell[2],
        )
        return { op: cmd.op, ok: id > 0, value: id }
      }
      if (!core.cable_span_add) return { op: cmd.op, ok: false }
      const id = core.cable_span_add(
        cmd.start[0], cmd.start[1], cmd.start[2],
        cmd.end[0], cmd.end[1], cmd.end[2],
        cmd.segments, cmd.kind,
      )
      return { op: cmd.op, ok: id > 0, value: id }
    }
    case 'cableRemove': {
      if (!core.cable_span_remove) return { op: cmd.op, ok: false }
      return { op: cmd.op, ok: core.cable_span_remove(cmd.id) !== 0 }
    }
    case 'cableSever': {
      if (!core.cable_sever_at) return { op: cmd.op, ok: false }
      const severed = core.cable_sever_at(cmd.pos[0], cmd.pos[1], cmd.pos[2], cmd.radius)
      return { op: cmd.op, ok: true, value: severed }
    }
    case 'thrusterAdd': {
      if (!core.thruster_add) return { op: cmd.op, ok: false }
      const id = core.thruster_add(
        cmd.bodyId,
        cmd.localPos[0], cmd.localPos[1], cmd.localPos[2],
        cmd.localDir[0], cmd.localDir[1], cmd.localDir[2],
        cmd.maxThrust, cmd.throttle, cmd.fuelSeconds ?? 0,
      )
      return { op: cmd.op, ok: id > 0, value: id }
    }
    case 'thrusterThrottle': {
      if (!core.thruster_set_throttle) return { op: cmd.op, ok: false }
      return { op: cmd.op, ok: core.thruster_set_throttle(cmd.id, cmd.throttle) !== 0 }
    }
    case 'thrusterRemove': {
      if (!core.thruster_remove) return { op: cmd.op, ok: false }
      return { op: cmd.op, ok: core.thruster_remove(cmd.id) !== 0 }
    }
    case 'jointAddAxle': {
      if (!core.joints_add_axle) return { op: cmd.op, ok: false }
      const id = core.joints_add_axle(
        cmd.bodyA, cmd.bodyB,
        cmd.pivot[0], cmd.pivot[1], cmd.pivot[2],
        cmd.axis[0], cmd.axis[1], cmd.axis[2],
        cmd.targetVelocity, cmd.maxTorque, cmd.breakForce ?? 0,
      )
      return { op: cmd.op, ok: id > 0, value: id }
    }
    case 'jointAddPiston': {
      if (!core.joints_add_piston) return { op: cmd.op, ok: false }
      const id = core.joints_add_piston(
        cmd.bodyA, cmd.bodyB,
        cmd.localA[0], cmd.localA[1], cmd.localA[2],
        cmd.localB[0], cmd.localB[1], cmd.localB[2],
        cmd.axis[0], cmd.axis[1], cmd.axis[2],
        cmd.minTravel, cmd.maxTravel, cmd.targetPosition, cmd.maxForce, cmd.breakForce ?? 0,
      )
      return { op: cmd.op, ok: id > 0, value: id }
    }
    case 'jointAddSpring': {
      if (!core.joints_add_spring_6dof) return { op: cmd.op, ok: false }
      const id = core.joints_add_spring_6dof(
        cmd.bodyA, cmd.bodyB,
        cmd.localA[0], cmd.localA[1], cmd.localA[2],
        cmd.localB[0], cmd.localB[1], cmd.localB[2],
        cmd.linHz, cmd.linZeta, cmd.angHz, cmd.angZeta, cmd.maxForce, cmd.maxTorque,
      )
      return { op: cmd.op, ok: id > 0, value: id }
    }
    case 'jointSetMotor': {
      if (!core.joints_set_motor) return { op: cmd.op, ok: false }
      return { op: cmd.op, ok: core.joints_set_motor(cmd.jointId, cmd.mode, cmd.target, cmd.maxEffort ?? -1) !== 0 }
    }
    case 'sensorAdd': {
      if (!core.sensor_add) return { op: cmd.op, ok: false }
      const p = cmd.params
      const id = core.sensor_add(
        cmd.bodyId, cmd.kindTag,
        p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7],
        cmd.actionTag, cmd.targetId, cmd.onVal, cmd.offVal,
      )
      return { op: cmd.op, ok: id > 0, value: id }
    }
    case 'sensorRemove': {
      if (!core.sensor_remove) return { op: cmd.op, ok: false }
      return { op: cmd.op, ok: core.sensor_remove(cmd.id) !== 0 }
    }
    case 'sensorEvalAll': {
      if (!core.sensor_eval_all || !core.sensor_readings_ptr) return { op: cmd.op, ok: false }
      const n = core.sensor_eval_all()
      const readings: SensorReadingRecord[] = []
      if (n > 0) {
        const stride = core.sensor_readings_stride?.() ?? 3
        const ptr = core.sensor_readings_ptr()
        const v = wasmView(Float32Array, core.memory, ptr, n * stride)
        for (let i = 0; i < n; i++) {
          const o = i * stride
          readings.push({ sensorId: Math.round(v[o]!), triggered: v[o + 1]! > 0.5, value: v[o + 2]! })
        }
      }
      return { op: cmd.op, ok: true, value: readings.length, sensorReadings: readings }
    }
    case 'ragdollEnableReflexes': {
      if (!core.ragdoll_enable_reflexes) return { op: cmd.op, ok: false }
      return { op: cmd.op, ok: core.ragdoll_enable_reflexes(cmd.id) !== 0 }
    }
    case 'ragdollBlastCover': {
      if (!core.ragdoll_blast_cover) return { op: cmd.op, ok: false }
      return { op: cmd.op, ok: core.ragdoll_blast_cover(cmd.id, cmd.blastPos[0], cmd.blastPos[1], cmd.blastPos[2], cmd.intensity) !== 0 }
    }
    case 'ragdollTryGrab': {
      if (!core.ragdoll_try_grab) return { op: cmd.op, ok: false }
      return { op: cmd.op, ok: core.ragdoll_try_grab(cmd.id, cmd.handBone, cmd.anchorPos[0], cmd.anchorPos[1], cmd.anchorPos[2]) !== 0 }
    }
    case 'ragdollReleaseGrab': {
      if (!core.ragdoll_release_grab) return { op: cmd.op, ok: false }
      return { op: cmd.op, ok: core.ragdoll_release_grab(cmd.id, cmd.handBone) !== 0 }
    }
    case 'ragdollStandUp': {
      if (!core.ragdoll_stand_up) return { op: cmd.op, ok: false }
      return { op: cmd.op, ok: core.ragdoll_stand_up(cmd.id) !== 0 }
    }
    case 'ragdollActiveReflex': {
      if (!core.ragdoll_active_reflex) return { op: cmd.op, ok: false }
      const reflex = core.ragdoll_active_reflex(cmd.id)
      return { op: cmd.op, ok: true, value: reflex }
    }
    case 'perceptionMediaClear': {
      if (!core.perception_media_clear) return { op: cmd.op, ok: false }
      core.perception_media_clear()
      return { op: cmd.op, ok: true }
    }
    case 'perceptionMediaAdd': {
      if (!core.perception_media_add) return { op: cmd.op, ok: false }
      const count = core.perception_media_add(cmd.pos[0], cmd.pos[1], cmd.pos[2], cmd.radius, cmd.smoke, cmd.steam)
      return { op: cmd.op, ok: true, value: count }
    }
    case 'perceptionSampleSight': {
      if (!core.perception_sample_sight || !core.perception_sight_sample_ptr) return { op: cmd.op, ok: false }
      const visibility = core.perception_sample_sight(cmd.from[0], cmd.from[1], cmd.from[2], cmd.to[0], cmd.to[1], cmd.to[2], cmd.luminance)
      const ptr = core.perception_sight_sample_ptr()
      const v = wasmView(Float32Array, core.memory, ptr, 5)
      const glimpse: [number, number, number] | null = v[1]! > 0.5 ? [Math.round(v[2]!), Math.round(v[3]!), Math.round(v[4]!)] : null
      return { op: cmd.op, ok: true, value: visibility, sight: { visibility, glimpse } }
    }
    case 'eqsFindCoverLive': {
      if (!core.eqs_find_cover_live || !core.eqs_results_ptr) return { op: cmd.op, ok: false }
      const n = core.eqs_find_cover_live(cmd.observer[0], cmd.observer[1], cmd.observer[2], cmd.threat[0], cmd.threat[1], cmd.threat[2], cmd.radius)
      const cover: EqsCandidateRecord[] = []
      if (n > 0) {
        const ptr = core.eqs_results_ptr()
        const v = wasmView(Float32Array, core.memory, ptr, n * 4)
        for (let i = 0; i < n; i++) {
          const o = i * 4
          cover.push({ pos: [v[o]!, v[o + 1]!, v[o + 2]!], score: v[o + 3]! })
        }
      }
      return { op: cmd.op, ok: true, value: cover.length, cover }
    }
    case 'drainEvents': {
      return { op: cmd.op, ok: true, events: drainPillarEvents(core) }
    }
    default:
      assertNever(cmd)
  }
}

/** Encodes a `SensorPartSpec` into flat `sensor_add` Wasm arguments. */
export function encodeSensorSpec(spec: SensorPartSpec, targetRuntimeId: number): {
  kindTag: number
  params: [number, number, number, number, number, number, number, number]
  actionTag: number
  targetId: number
  onVal: number
  offVal: number
} {
  let kindTag = 0
  let params: [number, number, number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0, 0, 0]
  switch (spec.trigger.kind) {
    case 'proximity':
      kindTag = 0
      params = [
        spec.trigger.localOrigin[0], spec.trigger.localOrigin[1], spec.trigger.localOrigin[2],
        spec.trigger.localDir[0], spec.trigger.localDir[1], spec.trigger.localDir[2],
        spec.trigger.maxRange, spec.trigger.coneCos,
      ]
      break
    case 'speed':
      kindTag = 1
      params = [spec.trigger.minSpeed, 1, 0, 0, 0, 0, 0, 0]
      break
    case 'altitude':
      kindTag = 2
      params = [spec.trigger.thresholdY, spec.trigger.triggerBelow ? 0 : 1, 0, 0, 0, 0, 0, 0]
      break
    case 'tilt':
      kindTag = 3
      params = [Math.acos(Math.min(1, Math.max(-1, spec.trigger.maxUpCos))), 0, 0, 0, 0, 0, 0, 0]
      break
    default:
      assertNever(spec.trigger)
  }
  let actionTag = 0, onVal = 0, offVal = 0
  switch (spec.action.kind) {
    case 'set_thruster_throttle':
      actionTag = 0; onVal = spec.action.onThrottle; offVal = spec.action.offThrottle
      break
    case 'set_motor_velocity':
      actionTag = 1; onVal = spec.action.onVelocity; offVal = spec.action.offVelocity
      break
    case 'set_motor_position':
      actionTag = 2; onVal = spec.action.onPosition; offVal = spec.action.offPosition
      break
    case 'set_winch_speed':
      actionTag = 3; onVal = spec.action.onSpeed; offVal = spec.action.offSpeed
      break
    case 'break_joint':
      actionTag = 4; onVal = 0; offVal = 0
      break
    default:
      assertNever(spec.action)
  }
  return { kindTag, params, actionTag, targetId: targetRuntimeId, onVal, offVal }
}

const NO_WORLD_CELL = -2147483648

/** Creates a live `ContraptionBackend` directly bound to a loaded `core.wasm` instance (#601). */
export function createWasmContraptionBackend(core: PillarWasmCore): ContraptionBackend {
  return {
    addFixed(a, b, localA, localB, breakForce, breakTorque, yieldTorque = 0, breakBend = 0) {
      if (!core.joints_add_fixed) return 0
      return core.joints_add_fixed(
        a, b,
        localA[0], localA[1], localA[2],
        localB[0], localB[1], localB[2],
        Number.isFinite(breakForce) ? breakForce : 0,
        Number.isFinite(breakTorque) ? breakTorque : 0,
        Number.isFinite(yieldTorque) ? yieldTorque : 0,
        Number.isFinite(breakBend) ? breakBend : 0,
      )
    },
    addHinge(a, b, pivot, axis, worldCell) {
      if (!core.joints_add_hinge) return 0
      const wx = worldCell ? worldCell[0] : NO_WORLD_CELL
      const wy = worldCell ? worldCell[1] : NO_WORLD_CELL
      const wz = worldCell ? worldCell[2] : NO_WORLD_CELL
      return core.joints_add_hinge(a, b, pivot[0], pivot[1], pivot[2], axis[0], axis[1], axis[2], wx, wy, wz)
    },
    addRope(a, b, worldA, worldB, maxLen, breakForce) {
      if (!core.joints_add_rope) return 0
      return core.joints_add_rope(
        a, b,
        worldA[0], worldA[1], worldA[2],
        worldB[0], worldB[1], worldB[2],
        maxLen,
        Number.isFinite(breakForce) ? breakForce : 0,
      )
    },
    setWinch(jointId, speed) {
      return core.joints_set_winch ? core.joints_set_winch(jointId, speed) !== 0 : false
    },
    removeJoint(jointId) {
      return core.joints_remove ? core.joints_remove(jointId) !== 0 : false
    },
    addAxle(spec) {
      if (!core.joints_add_axle) return 0
      return core.joints_add_axle(
        spec.bodyA, spec.bodyB,
        spec.pivot[0], spec.pivot[1], spec.pivot[2],
        spec.axis[0], spec.axis[1], spec.axis[2],
        spec.targetVelocity, spec.maxTorque,
        Number.isFinite(spec.breakForce) ? spec.breakForce : 0,
      )
    },
    addPiston(spec) {
      if (!core.joints_add_piston) return 0
      return core.joints_add_piston(
        spec.bodyA, spec.bodyB,
        spec.anchorA[0], spec.anchorA[1], spec.anchorA[2],
        spec.anchorB[0], spec.anchorB[1], spec.anchorB[2],
        spec.axis[0], spec.axis[1], spec.axis[2],
        spec.minTravel, spec.maxTravel, spec.targetPosition, spec.maxForce,
        Number.isFinite(spec.breakForce) ? spec.breakForce : 0,
      )
    },
    addSpring(spec) {
      if (!core.joints_add_spring_6dof) return 0
      const linHz = Math.max(0.5, Math.min(40, Math.sqrt(spec.stiffness) / (2 * Math.PI)))
      const linZeta = Math.max(0.05, Math.min(2, spec.damping / Math.max(1, 2 * Math.sqrt(spec.stiffness))))
      return core.joints_add_spring_6dof(
        spec.bodyA, spec.bodyB,
        spec.localA[0], spec.localA[1], spec.localA[2],
        spec.localB[0], spec.localB[1], spec.localB[2],
        linHz, linZeta, 0, 0, spec.maxForce, 0,
      )
    },
    addThruster(spec) {
      if (!core.thruster_add) return 0
      return core.thruster_add(
        spec.bodyId,
        spec.localPos[0], spec.localPos[1], spec.localPos[2],
        spec.localDir[0], spec.localDir[1], spec.localDir[2],
        spec.maxThrust, spec.throttle,
        Number.isFinite(spec.fuelSeconds) ? spec.fuelSeconds : 0,
      )
    },
    setThrusterThrottle(thrusterId, throttle) {
      return core.thruster_set_throttle ? core.thruster_set_throttle(thrusterId, throttle) !== 0 : false
    },
    removeThruster(thrusterId) {
      return core.thruster_remove ? core.thruster_remove(thrusterId) !== 0 : false
    },
    addCableSpan(spec) {
      const code = cableKindToCode(spec.cableKind)
      if (spec.startCell && spec.endCell && core.cable_span_add_anchored) {
        return core.cable_span_add_anchored(
          spec.start[0], spec.start[1], spec.start[2],
          spec.end[0], spec.end[1], spec.end[2],
          spec.segments, code,
          spec.startCell[0], spec.startCell[1], spec.startCell[2],
          spec.endCell[0], spec.endCell[1], spec.endCell[2],
        )
      }
      if (!core.cable_span_add) return 0
      return core.cable_span_add(
        spec.start[0], spec.start[1], spec.start[2],
        spec.end[0], spec.end[1], spec.end[2],
        spec.segments, code,
      )
    },
    removeCableSpan(cableId) {
      return core.cable_span_remove ? core.cable_span_remove(cableId) !== 0 : false
    },
    severCablesAt(pos, radius) {
      const severed = core.cable_sever_at ? core.cable_sever_at(pos[0], pos[1], pos[2], radius) : 0
      const snaps = drainCableSnapsFromCore(core)
      return { severed, snaps }
    },
    addSensor(spec, targetRuntimeId) {
      if (!core.sensor_add) return 0
      const enc = encodeSensorSpec(spec, targetRuntimeId)
      const p = enc.params
      return core.sensor_add(
        spec.bodyId, enc.kindTag,
        p[0], p[1], p[2], p[3], p[4], p[5], p[6], p[7],
        enc.actionTag, enc.targetId, enc.onVal, enc.offVal,
      )
    },
    removeSensor(sensorId) {
      return core.sensor_remove ? core.sensor_remove(sensorId) !== 0 : false
    },
    evaluateSensors() {
      const res = executePillarCommand(core, { op: 'sensorEvalAll' })
      return res.sensorReadings ?? []
    },
    setJointMotor(jointId, opts) {
      if (!core.joints_set_motor) return false
      const maxEffort = opts.maxEffort ?? -1
      if (opts.position !== undefined) {
        return core.joints_set_motor(jointId, 2, opts.position, maxEffort) !== 0
      }
      if (opts.velocity !== undefined) {
        return core.joints_set_motor(jointId, 1, opts.velocity, maxEffort) !== 0
      }
      return core.joints_set_motor(jointId, 0, 0, maxEffort) !== 0
    },
  }
}
