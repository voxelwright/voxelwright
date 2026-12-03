// Voxel contraption assembly & runtime control helpers over 6-DOF joints (#601).
// Builds validated contraption blueprints (welds, motorized axles, hinges, hydraulic pistons,
// directional thrusters, compliant springs, winch cables, breakable cable chains, and
// proximity/speed/altitude/tilt sensors) attachable to vehicles or arbitrary dynamic bodies.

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
  addSensor?(spec: SensorPartSpec, targetRuntimeId: number): Reply<number>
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
      } else if (handle.kind !== 'sensor') {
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
