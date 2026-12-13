// Layer 2 Kit (`kits/vehicles`): Reusable standalone vehicle controller & `EnginePlugin`
// built strictly on `engine/runtime/`. Zero imports from `games/` or `kits/open-world/`.
import type { EngineContext, EnginePlugin, FixedStepInfo } from '../../engine/runtime/create-engine.ts'

export interface SandboxCarConfig {
  readonly id?: string
  readonly startX?: number
  readonly startY?: number
  readonly startZ?: number
  readonly startYaw?: number
  /** Wheelbase in meters (default `2.6`). */
  readonly wheelbaseM?: number
  /** Half-width in meters for collision bounds (default `0.95`). */
  readonly halfWidthM?: number
  /** Half-length in meters for collision bounds (default `2.1`). */
  readonly halfLengthM?: number
  /** Forward acceleration in m/s² (default `12`). */
  readonly accelMps2?: number
  /** Reverse / braking deceleration in m/s² (default `18`). */
  readonly brakeMps2?: number
  /** Top forward speed in m/s (default `28`). */
  readonly maxSpeedMps?: number
  /** Maximum reverse speed in m/s (default `9`). */
  readonly maxReverseMps?: number
  /** Maximum front-wheel steering angle in radians (default `0.55`). */
  readonly maxSteerRad?: number
  /** Exponential rolling drag rate (1/s, default `0.75`). */
  readonly dragRate?: number
}

export interface SandboxCarInput {
  /** Forward throttle in `[0, 1]`. */
  throttle: number
  /** Brake / reverse in `[0, 1]`. */
  brake: number
  /** Steering in `[-1, 1]` (`-1` left, `+1` right). */
  steer: number
  /** Handbrake drift / hard stop. */
  handbrake?: boolean
}

export interface SandboxCarImpact {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly speedMps: number
}

export interface SandboxCarCollider {
  /**
   * Resolves a proposed `(x, z)` footprint center against the environment.
   * Returns adjusted coordinates and whether an impact occurred.
   */
  resolveCarMotion(
    prevX: number,
    prevZ: number,
    nextX: number,
    nextZ: number,
    halfExtentM: number,
    speedMps: number,
  ): { readonly x: number; readonly z: number; readonly hit: boolean; readonly groundY: number }
}

export interface SandboxCarState {
  readonly id: string
  x: number
  y: number
  z: number
  yaw: number
  speedMps: number
  steerRad: number
  wheelSpinRad: number
  distanceM: number
  impacts: number
  readonly halfWidthM: number
  readonly halfLengthM: number
}

export interface SandboxCarController {
  readonly state: SandboxCarState
  readonly input: SandboxCarInput
  setInput(next: Partial<SandboxCarInput>): void
  step(dtSec: number, collider?: SandboxCarCollider | null): SandboxCarImpact | null
  reset(): void
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)

/** Creates a deterministic fixed-step drivable vehicle controller in meters / radians / m/s. */
export function createSandboxCar(config: SandboxCarConfig = {}): SandboxCarController {
  const startX = config.startX ?? 0
  const startY = config.startY ?? 0
  const startZ = config.startZ ?? 0
  const startYaw = config.startYaw ?? 0
  const wheelbaseM = config.wheelbaseM ?? 2.6
  const halfWidthM = config.halfWidthM ?? 0.95
  const halfLengthM = config.halfLengthM ?? 2.1
  const accelMps2 = config.accelMps2 ?? 12
  const brakeMps2 = config.brakeMps2 ?? 18
  const maxSpeedMps = config.maxSpeedMps ?? 28
  const maxReverseMps = config.maxReverseMps ?? 9
  const maxSteerRad = config.maxSteerRad ?? 0.55
  const dragRate = config.dragRate ?? 0.75
  const wheelRadiusM = 0.34

  const state: SandboxCarState = {
    id: config.id ?? 'sandbox-car-1',
    x: startX,
    y: startY,
    z: startZ,
    yaw: startYaw,
    speedMps: 0,
    steerRad: 0,
    wheelSpinRad: 0,
    distanceM: 0,
    impacts: 0,
    halfWidthM,
    halfLengthM,
  }

  const input: SandboxCarInput = { throttle: 0, brake: 0, steer: 0, handbrake: false }

  return {
    state,
    input,
    setInput(next) {
      if (next.throttle !== undefined) input.throttle = clamp(next.throttle, 0, 1)
      if (next.brake !== undefined) input.brake = clamp(next.brake, 0, 1)
      if (next.steer !== undefined) input.steer = clamp(next.steer, -1, 1)
      if (next.handbrake !== undefined) input.handbrake = Boolean(next.handbrake)
    },
    step(dtSec, collider = null) {
      if (!Number.isFinite(dtSec) || dtSec <= 0) return null

      // Rate-independent steering smoothing and rolling drag.
      const targetSteer = clamp(input.steer, -1, 1) * maxSteerRad
      const steerBlend = 1 - Math.exp(-10 * dtSec)
      state.steerRad += (targetSteer - state.steerRad) * steerBlend

      const throttle = clamp(input.throttle, 0, 1)
      const brake = clamp(input.brake, 0, 1)

      if (input.handbrake) {
        const stopDelta = brakeMps2 * 1.4 * dtSec
        if (Math.abs(state.speedMps) <= stopDelta) state.speedMps = 0
        else state.speedMps -= Math.sign(state.speedMps) * stopDelta
      } else if (throttle > 0 && brake === 0) {
        state.speedMps = Math.min(maxSpeedMps, state.speedMps + throttle * accelMps2 * dtSec)
      } else if (brake > 0) {
        if (state.speedMps > 0.25) {
          state.speedMps = Math.max(0, state.speedMps - brake * brakeMps2 * dtSec)
        } else {
          state.speedMps = Math.max(-maxReverseMps, state.speedMps - brake * accelMps2 * 0.65 * dtSec)
        }
      } else {
        state.speedMps *= Math.exp(-dragRate * dtSec)
        if (Math.abs(state.speedMps) < 0.02) state.speedMps = 0
      }

      // Kinematic bicycle heading update (yaw = 0 faces +Z; positive steer turns right toward -X).
      if (Math.abs(state.speedMps) > 1e-3 && Math.abs(state.steerRad) > 1e-4) {
        const yawRate = (state.speedMps / wheelbaseM) * Math.tan(state.steerRad)
        state.yaw -= yawRate * dtSec
      }

      const prevX = state.x
      const prevZ = state.z
      const dx = Math.sin(state.yaw) * state.speedMps * dtSec
      const dz = Math.cos(state.yaw) * state.speedMps * dtSec
      const proposedX = prevX + dx
      const proposedZ = prevZ + dz

      let impact: SandboxCarImpact | null = null
      if (collider) {
        const radius = Math.max(halfWidthM, halfLengthM * 0.72)
        const resolved = collider.resolveCarMotion(prevX, prevZ, proposedX, proposedZ, radius, Math.abs(state.speedMps))
        state.x = resolved.x
        state.z = resolved.z
        state.y = resolved.groundY
        if (resolved.hit) {
          const hitSpeed = Math.abs(state.speedMps)
          state.impacts++
          state.speedMps *= -0.25
          if (Math.abs(state.speedMps) < 0.4) state.speedMps = 0
          impact = { x: resolved.x, y: resolved.groundY, z: resolved.z, speedMps: hitSpeed }
        }
      } else {
        state.x = proposedX
        state.z = proposedZ
      }

      const moved = Math.hypot(state.x - prevX, state.z - prevZ)
      state.distanceM += moved
      state.wheelSpinRad += (state.speedMps * dtSec) / wheelRadiusM
      return impact
    },
    reset() {
      state.x = startX
      state.y = startY
      state.z = startZ
      state.yaw = startYaw
      state.speedMps = 0
      state.steerRad = 0
      state.wheelSpinRad = 0
      state.distanceM = 0
      state.impacts = 0
      input.throttle = 0
      input.brake = 0
      input.steer = 0
      input.handbrake = false
    },
  }
}

export interface VehicleKitServices extends Record<string, unknown> {
  vehicle?: SandboxCarController
  vehicleCollider?: SandboxCarCollider | null
  onVehicleImpact?: (impact: SandboxCarImpact, ctx: EngineContext<VehicleKitServices>) => void
}

export interface VehicleKitPluginOptions {
  readonly id?: string
  readonly order?: number
  readonly requires?: readonly string[]
  readonly car?: SandboxCarConfig
}

/**
 * Registers the reusable Vehicles Kit as an `EnginePlugin` on any `createEngine(config)` instance.
 * Creates/binds `ctx.services.vehicle` on boot and advances deterministic fixed-step driving physics.
 */
export function createVehicleKitPlugin<TServices extends VehicleKitServices = VehicleKitServices>(
  options: VehicleKitPluginOptions = {},
): EnginePlugin<TServices> {
  return {
    id: options.id ?? 'kit:vehicles',
    order: options.order ?? 20,
    requires: options.requires,
    boot(ctx) {
      if (!ctx.services.vehicle) {
        ctx.services.vehicle = createSandboxCar(options.car)
      }
    },
    fixedUpdate(ctx, step: FixedStepInfo) {
      const car = ctx.services.vehicle
      if (!car) return
      const impact = car.step(step.fixedDt, ctx.services.vehicleCollider ?? null)
      if (impact && ctx.services.onVehicleImpact) {
        ctx.services.onVehicleImpact(impact, ctx as EngineContext<VehicleKitServices>)
      }
    },
    teardown(ctx) {
      ctx.services.vehicle?.reset()
    },
  }
}
