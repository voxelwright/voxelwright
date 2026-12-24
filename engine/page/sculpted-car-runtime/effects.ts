import type { HuskStreetInput } from '../husk-street.ts'
import { huskModelMatrix, type HuskCarPose } from '../husk-car.ts'
import type { DeformState } from '../crash-field.ts'
import type { MutableSculptedHiddenMask } from '../vehicle-damage-map.ts'
import {
  collectVehicleWheelSparks,
  type DetachedWheelTracker,
  kmhToMps,
  WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD,
  wheelSparkAnchorWorld,
  type WheelSparkSample,
} from '../vehicle-damage-wheels.ts'
import { TIRE_RIM_SPARK_MIN_SPEED_KMH } from '../vehicle-damage-tires.ts'
import { emitGlassShatterShards, evaluateVehicleGlassDamage } from '../vehicle-damage-glass.ts'
import type { Vec3 } from '../sculpted-car-manifest.ts'
import { sculptedWheelKey, type SculptedDriverTelemetry } from '../sculpted-car-rig.ts'
import type { SculptedTierMesh, SculptedModelSlot } from './model.ts'

export function createDamageEffects(detachedWheelTracker: DetachedWheelTracker) {
  const EMPTY_WHEEL_SPARKS: readonly WheelSparkSample[] = Object.freeze([])
  const wheelSparksBuf: WheelSparkSample[] = []
  let wheelSparkCount = 0
  const wheelSparkPerCarScratch: WheelSparkSample[] = []
  const rollsScratch: [number, number, number, number] = [0, 0, 0, 0]
  const rootSparkScratch = new Float64Array(16)

  function emit(
    slot: SculptedModelSlot,
    car: HuskCarPose,
    tier: SculptedTierMesh,
    input: HuskStreetInput,
    origin: Vec3,
    deform: DeformState | null,
    hiddenMask: MutableSculptedHiddenMask,
    detachedWheelsMask: number,
    carDriver: SculptedDriverTelemetry | undefined,
    cellsPerMeter: number,
    fineCellsPerMeter: number,
  ): void {
    // 1. Glass shatter evaluation & single-fire tempered-glass shard emission (W3.2).
    const prevGlassMask = slot.glassPaneMasks.has(car.key) ? slot.glassPaneMasks.get(car.key)! : null
    const glassEval = evaluateVehicleGlassDamage(
      {
        glassCrack: deform?.glassCrack ?? null,
        shatteredGlass: hiddenMask.shatteredGlass,
        shatteredPanes: hiddenMask.shatteredPanes,
        partMask: hiddenMask.partMask,
        detachedPanels: car.detachedPanels,
        wrecked: car.wrecked,
      },
      car.detachedPanels ?? 0,
      prevGlassMask,
      { tierKind: tier.tierKind },
    )
    slot.glassPaneMasks.set(car.key, glassEval.shatteredPaneMask)
    if (glassEval.newlyShattered.length > 0 && (input.crumbs || input.glassAudio)) {
      huskModelMatrix(rootSparkScratch, car, origin)
      emitGlassShatterShards(
        input.crumbs ?? null,
        glassEval.newlyShattered,
        {
          at: [
            rootSparkScratch[12] + origin[0],
            rootSparkScratch[13] + origin[1],
            rootSparkScratch[14] + origin[2],
          ],
          rot: car.rot,
          size: car.size,
          manifest: slot.manifest,
          paneGeometry: slot.paneGeometry,
          originMode: 'bottom-center',
          reducedMotion: input.reducedMotion,
        },
        input.glassAudio ?? null,
      )
    }

    // 2. Wheel buckling / detached hub / shredded bare-rim asphalt scrape sparks & detached rolling GLB wheels (W3.3 + W3.5).
    const wh = car.wheelHealth
    const shreddedBits = ((car.tireShredded ?? 0) & 0x0f & ~detachedWheelsMask) >>> 0
    const needWheelSparks =
      detachedWheelsMask !== 0 ||
      shreddedBits !== 0 ||
      Boolean(
        wh &&
          ((wh[0] ?? 1) < WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD ||
            (wh[1] ?? 1) < WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD ||
            (wh[2] ?? 1) < WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD ||
            (wh[3] ?? 1) < WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD),
      )
    const needDetachedSync = Boolean(input.detachedPieces && (detachedWheelsMask !== 0 || detachedWheelTracker.count > 0))
    if (needWheelSparks || needDetachedSync) {
      const heroRig = slot.tiers[0]?.rig ?? slot.baseRig ?? tier.rig
      if (!heroRig) return
      huskModelMatrix(rootSparkScratch, car, origin)
      for (let k = 0; k < 12; k++) rootSparkScratch[k] *= fineCellsPerMeter
      if (needDetachedSync && input.detachedPieces) {
        detachedWheelTracker.syncCarDetachedWheels(
          car.key,
          detachedWheelsMask,
          rootSparkScratch,
          heroRig,
          input.detachedPieces,
          slot.id,
          cellsPerMeter,
          origin,
        )
      }
      if (needWheelSparks) {
        const st = input.wheels?.get(sculptedWheelKey(car.key))
        const corners = st?.wheels
        for (let c = 0; c < 4; c++) rollsScratch[c] = corners?.[c]?.roll ?? 0
        const speedMps =
          car.speedMps !== undefined && Number.isFinite(car.speedMps)
            ? Math.abs(car.speedMps)
            : kmhToMps(Math.abs(carDriver?.kmh ?? st?.surface.speedKmh ?? 0))
        const grounded = car.grounded ?? true
        const sparkCount = collectVehicleWheelSparks(
          wheelSparkPerCarScratch,
          rootSparkScratch,
          heroRig,
          wh ?? null,
          detachedWheelsMask,
          rollsScratch,
          speedMps,
          grounded,
        )
        let emittedCornerMask = 0
        for (let si = 0; si < sparkCount; si++) {
          const src = wheelSparkPerCarScratch[si]
          emittedCornerMask |= 1 << src.cornerIdx
          let dst = wheelSparksBuf[wheelSparkCount]
          if (!dst) {
            dst = {
              cornerIdx: src.cornerIdx,
              detached: src.detached,
              anchorLocal: [0, 0, 0],
              anchorWorld: [0, 0, 0],
              intensity: 0,
              rate: 0,
            }
            wheelSparksBuf[wheelSparkCount] = dst
          }
          dst.cornerIdx = src.cornerIdx
          dst.detached = src.detached
          dst.anchorLocal[0] = src.anchorLocal[0]
          dst.anchorLocal[1] = src.anchorLocal[1]
          dst.anchorLocal[2] = src.anchorLocal[2]
          dst.anchorWorld[0] = src.anchorWorld[0] + origin[0]
          dst.anchorWorld[1] = src.anchorWorld[1] + origin[1]
          dst.anchorWorld[2] = src.anchorWorld[2] + origin[2]
          dst.intensity = src.intensity
          dst.rate = src.rate
          wheelSparkCount++
        }
        // Shredded bare alloy rims spark against asphalt even if suspension wheelHealth stayed intact (shot tire, #2168).
        const speedKmh = speedMps * 3.6
        if (shreddedBits !== 0 && grounded && speedKmh >= TIRE_RIM_SPARK_MIN_SPEED_KMH) {
          const speedNorm = Math.max(0.08, Math.min(1, (speedKmh - TIRE_RIM_SPARK_MIN_SPEED_KMH) / 72))
          const rimRate = 12 + speedNorm * 28
          for (let c = 0; c < 4; c++) {
            if ((shreddedBits & (1 << c)) === 0 || (emittedCornerMask & (1 << c)) !== 0) continue
            const fixedBone = heroRig[3 + c * 2]
            if (!fixedBone?.present) continue
            let dst = wheelSparksBuf[wheelSparkCount]
            if (!dst) {
              dst = {
                cornerIdx: c as 0 | 1 | 2 | 3,
                detached: false,
                anchorLocal: [0, 0, 0],
                anchorWorld: [0, 0, 0],
                intensity: 0,
                rate: 0,
              }
              wheelSparksBuf[wheelSparkCount] = dst
            }
            dst.cornerIdx = c as 0 | 1 | 2 | 3
            dst.detached = false
            dst.anchorLocal[0] = fixedBone.pivot[0]
            dst.anchorLocal[1] = 0.02
            dst.anchorLocal[2] = fixedBone.pivot[2]
            wheelSparkAnchorWorld(dst.anchorWorld, rootSparkScratch, dst.anchorLocal)
            dst.anchorWorld[0] += origin[0]
            dst.anchorWorld[1] += origin[1]
            dst.anchorWorld[2] += origin[2]
            dst.intensity = speedNorm
            dst.rate = rimRate
            wheelSparkCount++
          }
        }
      }
    }
  }

  function reset(): void {
    wheelSparkCount = 0
  }

  function wheelSparks(): readonly WheelSparkSample[] {
    return wheelSparkCount === 0 ? EMPTY_WHEEL_SPARKS : wheelSparksBuf.slice(0, wheelSparkCount)
  }

  return { emit, reset, wheelSparks }
}

export type DamageEffects = ReturnType<typeof createDamageEffects>
