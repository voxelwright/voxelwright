import type { HuskStreetInput } from '../husk-street.ts'
import type { HuskCarPose } from '../husk-car.ts'
import type { HuskPaintOverride } from '../husk-materials.ts'
import { writeVehicleSurface } from '../vehicle-surface.ts'
import { vehicleBaselineGrime, VehicleSkyCoverTracker } from '../vehicle-sky-cover.ts'
import type { DeformState } from '../crash-field.ts'
import {
  SCULPTED_CRASH_META_WORDS,
  writeIntactCrashMeta,
  writeSculptedCrashMeta,
} from '../vehicle-damage-bridge.ts'
import type { DetachedWheelRenderInstance } from '../vehicle-damage-wheels.ts'
import { sculptedCarFit, type Vec3 } from '../sculpted-car-manifest.ts'
import { plates } from '../vehicle-plates.ts'
import {
  fillSculptedRig,
  SCULPTED_POSE_LAYOUT,
  SCULPTED_POSE_WORDS,
  writeSculptedDamageScalars,
  writeSculptedLodDither,
  writeSculptedPaintOverride,
  type SculptedDriverTelemetry,
} from '../sculpted-car-rig.ts'
import type { SculptedModelSlot, RuntimeState } from './model.ts'
import type { ResolvedInstanceMeta } from './instances.ts'
import type { RigDamage } from './damage.ts'
import type { DamageEffects } from './effects.ts'

export function createPoseStaging(state: RuntimeState, damage: RigDamage, effects: DamageEffects) {
  const { device, frame, detachedWheelTracker } = state
  const { detachedWheelsMaskForCar, hiddenMaskForCar, populateRigDamage, revealUnderstructure } = damage
  let detachedUpdatedFrame = -1
  const detachedWheelListScratch: DetachedWheelRenderInstance[] = []
  const skyCoverTracker = new VehicleSkyCoverTracker()

  function hasDetachedWheels(slot: SculptedModelSlot, origin: Vec3, input: HuskStreetInput): boolean {
    if (detachedUpdatedFrame !== frame.number) {
      detachedUpdatedFrame = frame.number
      if (detachedWheelTracker.count > 0) {
        detachedWheelTracker.update(origin, input.livePieceById)
      }
    }
    return detachedWheelTracker.instancesForModel(slot.id, detachedWheelListScratch).length > 0
  }

  function stagePoses(
    slot: SculptedModelSlot,
    resolvedMeta: readonly ResolvedInstanceMeta[],
    input: HuskStreetInput,
    origin: Vec3,
    deformOf: (car: HuskCarPose) => DeformState | undefined,
    driver?: SculptedDriverTelemetry,
    paintOf?: (car: HuskCarPose) => HuskPaintOverride | null | undefined,
  ): void {
    const boneFloats = SCULPTED_POSE_LAYOUT.BONE_FLOATS
    const prevOff = SCULPTED_POSE_LAYOUT.PREV_OFFSET
    const ditherPhase = input.writeVelocity ? (frame.number & 63) : 0
    const { cellsPerMeter, fineCellsPerMeter } = sculptedCarFit(slot.manifest)
    const updatedHistoryThisFrame = new Set<number>()
    const processedEventsThisFrame = new Set<number>()
    const damagedKeysThisFrame = new Set<number>()
    for (let i = 0; i < slot.carCount; i++) {
      const p = slot.ordered[i]
      const meta = resolvedMeta[i]
      const car = p.car
      const o = i * SCULPTED_POSE_WORDS
      const mo = i * SCULPTED_CRASH_META_WORDS
      const tier = slot.tiers[meta.tierIdx]!
      const detachedWheelsMask = detachedWheelsMaskForCar(car, input.wheels)
      const hiddenMask = hiddenMaskForCar(car, tier.tierKind, input.wheels)
      slot.instPartMask[i] = hiddenMask.partMask
      slot.instShatteredGlass[i] = hiddenMask.shatteredGlass
      slot.instShatteredPanes[i] = hiddenMask.shatteredPanes
      slot.carShreddedTires.set(car.key, (car.tireShredded ?? 0) & 0x0f)

      const deform = deformOf(car) ?? null
      revealUnderstructure(slot, i, car, detachedWheelsMask, deform, hiddenMask)

      let prev = slot.history.get(car.key)
      if (!prev) {
        prev = { at: -1, m: new Float32Array(boneFloats), ox: 0, oy: 0, oz: 0 }
        slot.history.set(car.key, prev)
      }
      const hasPrevPose = !input.cameraCut && prev.at === frame.number - 1
      const effectivePrevDiffers = hasPrevPose && Boolean(meta.crash?.prevDiffers)
      if (
        meta.crash &&
        meta.transform &&
        writeSculptedCrashMeta(slot.crashMetaCpu, mo, meta.crash, meta.transform, effectivePrevDiffers)
      ) {
        slot.instCrashViews[i] = meta.crash.view
        slot.instPrevCrashViews[i] = effectivePrevDiffers ? meta.crash.prevView : meta.crash.view
        damagedKeysThisFrame.add(car.key)
      } else {
        writeIntactCrashMeta(slot.crashMetaCpu, mo)
        slot.instCrashViews[i] = null
        slot.instPrevCrashViews[i] = null
      }
      const carDriver = driver && (driver.carKey === undefined || driver.carKey === car.key) ? driver : undefined
      const paintOverride = paintOf ? paintOf(car) : undefined
      const damageScalars = populateRigDamage(slot, car, detachedWheelsMask, paintOverride, true)
      fillSculptedRig(
        slot.cpu,
        o,
        car,
        origin,
        tier.rig,
        slot.manifest,
        input.wheels,
        input.rain ?? 0,
        null,
        carDriver,
        tier.tierKind,
        damageScalars,
      )
      // Apply subtle, stable per-car baseline street road grime ONLY to street cars (parked, traffic, and
      // commandeered street cars carrying a street `cabinSeed`). The player's own cars have no `cabinSeed`
      // and accumulate road dirt only from driving (`writeVehicleSurface`), staying clean after exit & across LODs.
      if (car.cabinSeed !== undefined) {
        const grimeOff = o + SCULPTED_POSE_LAYOUT.SURFACE_OFFSET + 2
        const baseGrime = vehicleBaselineGrime(car.cabinSeed)
        if (slot.cpu[grimeOff] < baseGrime) slot.cpu[grimeOff] = baseGrime
      }
      // Per-car local sky/horizon cover (voxel ray sky-reach enclosure, smoothed over time, LOD-independent, never sun-shadow driven).
      const skyCover = skyCoverTracker.evaluate(
        car.key,
        car.pos,
        car.size,
        car.off,
        input.skyLos,
        input.dtSec ?? frame.dtSec,
        frame.number,
        Boolean(input.cameraCut),
        input.worldEditSeq ?? 0,
        input.worldRoadEpoch ?? 0,
      )
      writeSculptedLodDither(slot.cpu, o, meta.cut, meta.mode, ditherPhase, meta.tierIdx, skyCover)
      if (slot.manifest.plates) {
        plates.write(slot.cpu, o + SCULPTED_POSE_LAYOUT.PLATE_OFFSET, car, slot.id, slot.manifest.plates.kind)
      }

      if (!processedEventsThisFrame.has(car.key)) {
        processedEventsThisFrame.add(car.key)
        effects.emit(
          slot, car, tier, input, origin, deform, hiddenMask, detachedWheelsMask,
          carDriver, cellsPerMeter, fineCellsPerMeter,
        )
      }

      if (hasPrevPose) {
        slot.cpu.set(prev.m, o + prevOff)
        const dx = prev.ox - origin[0]
        const dy = prev.oy - origin[1]
        const dz = prev.oz - origin[2]
        const prevEnd = o + prevOff + boneFloats
        for (let j = o + prevOff; j < prevEnd; j += 16) {
          slot.cpu[j + 12] += dx
          slot.cpu[j + 13] += dy
          slot.cpu[j + 14] += dz
        }
      } else {
        slot.cpu.copyWithin(o + prevOff, o, o + boneFloats)
      }
      // Two-tier cross-fade emits two instances for the same car.key; record history once after
      // both halves have read last frame's pose so incoming and outgoing tiers share identical motion.
      if (!updatedHistoryThisFrame.has(car.key)) {
        updatedHistoryThisFrame.add(car.key)
      }
    }
    slot.damagedCarsNow = damagedKeysThisFrame.size
    for (let i = 0; i < slot.carCount; i++) {
      const key = slot.ordered[i].car.key
      if (!updatedHistoryThisFrame.has(key)) continue
      updatedHistoryThisFrame.delete(key)
      const prev = slot.history.get(key)
      if (!prev) continue
      const o = i * SCULPTED_POSE_WORDS
      prev.m.set(slot.cpu.subarray(o, o + boneFloats))
      prev.ox = origin[0]
      prev.oy = origin[1]
      prev.oz = origin[2]
      prev.at = frame.number
    }

    // Pack active detached rolling GLB wheels (`*_Roll`) into trailing pose slots of this model.
    const activeDetached = detachedWheelTracker.instancesForModel(slot.id, detachedWheelListScratch)
    if (activeDetached.length > 0 && slot.carCount < slot.dynamicCap) {
      const dwFirst = slot.carCount
      const dwCount = Math.min(activeDetached.length, slot.dynamicCap - dwFirst)
      slot.detachedWheelRange.first = dwFirst
      slot.detachedWheelRange.count = dwCount
      for (let k = 0; k < dwCount; k++) {
        const dw = activeDetached[k]
        const inst = dwFirst + k
        const o = inst * SCULPTED_POSE_WORDS
        const mo = inst * SCULPTED_CRASH_META_WORDS
        slot.cpu.fill(0, o, o + SCULPTED_POSE_WORDS)
        detachedWheelTracker.writePoseRecord(dw, slot.cpu, o)
        writeVehicleSurface(slot.cpu, o + SCULPTED_POSE_LAYOUT.SURFACE_OFFSET, undefined, input.rain ?? 0)
        writeSculptedPaintOverride(slot.cpu, o, null)
        writeSculptedDamageScalars(slot.cpu, o, null)
        writeSculptedLodDither(slot.cpu, o, 0, 0, 0, 0)
        writeIntactCrashMeta(slot.crashMetaCpu, mo)
        slot.instPartMask[inst] = dw.partMask
        slot.instShatteredGlass[inst] = 0
        slot.instShatteredPanes[inst] = 0
        slot.instUnderstructureMask[inst] = 0
        slot.instCrashViews[inst] = null
        slot.instPrevCrashViews[inst] = null
        slot.detachedWheelCorners[k] = dw.cornerIdx
        const carShredBits = slot.carShreddedTires.get(dw.carId) ?? 0
        slot.detachedWheelShredded[k] = (carShredBits & (1 << dw.cornerIdx)) !== 0 ? 1 : 0
      }
      slot.totalCount = dwFirst + dwCount
    }

    if (slot.history.size > slot.carCount + 8) {
      for (const [key, entry] of slot.history) {
        if (entry.at < frame.number - 2) {
          slot.history.delete(key)
          slot.panelSprings.delete(key)
          slot.glassPaneMasks.delete(key)
          slot.carShreddedTires.delete(key)
        }
      }
    }
    if (slot.totalCount > 0) {
      device.queue.writeBuffer(slot.dynamicBuf, 0, slot.cpu.buffer, 0, slot.totalCount * SCULPTED_POSE_WORDS * 4)
      device.queue.writeBuffer(slot.crashMetaBuf, 0, slot.crashMetaCpu.buffer, 0, slot.totalCount * SCULPTED_CRASH_META_WORDS * 4)
    }
  }

  function evaluateProbeSkyCover(
    probePos: readonly [number, number, number] | null | undefined,
    skyLos: HuskStreetInput['skyLos'],
    dtSec: number,
    frameNumber: number,
    cameraCut: boolean,
    editSeq: number,
    roadEpoch: number,
    probeSize?: readonly [number, number, number] | null,
    probeOff?: readonly [number, number, number] | null,
  ): number {
    return skyCoverTracker.evaluateProbe(probePos, skyLos, dtSec, frameNumber, cameraCut, editSeq, roadEpoch, probeSize, probeOff)
  }

  return { hasDetachedWheels, stagePoses, evaluateProbeSkyCover }
}
