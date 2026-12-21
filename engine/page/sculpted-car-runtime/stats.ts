import type { SculptedModelDrawStats } from './types.ts'
import type { SculptedModelSlot } from './model.ts'

export function emptyDrawStats(): SculptedModelDrawStats {
  return {
    draws: 0,
    solid: 0,
    triangles: 0,
    shadowDraws: 0,
    damagedCars: 0,
    damagedDraws: 0,
    understructureDraws: 0,
    detachedWheelDraws: 0,
    ditherDraws: 0,
  }
}

export function drawStats(slot: SculptedModelSlot): SculptedModelDrawStats {
  return {
    draws: slot.drawsNow,
    solid: slot.solidDrawsNow,
    triangles: slot.trianglesNow,
    shadowDraws: slot.shadowDrawsNow,
    damagedCars: slot.damagedCarsNow,
    damagedDraws: slot.damagedDrawsNow,
    understructureDraws: slot.understructureDrawsNow,
    detachedWheelDraws: slot.detachedWheelDrawsNow,
    ditherDraws: slot.ditherDrawsNow,
  }
}

export function totalDrawStats(slots: readonly SculptedModelSlot[]): SculptedModelDrawStats {
  let draws = 0
  let solid = 0
  let triangles = 0
  let shadowDraws = 0
  let damagedCars = 0
  let damagedDraws = 0
  let understructureDraws = 0
  let detachedWheelDraws = 0
  let ditherDraws = 0
  for (const slot of slots) {
    draws += slot.drawsNow
    solid += slot.solidDrawsNow
    triangles += slot.trianglesNow
    shadowDraws += slot.shadowDrawsNow
    damagedCars += slot.damagedCarsNow
    damagedDraws += slot.damagedDrawsNow
    understructureDraws += slot.understructureDrawsNow
    detachedWheelDraws += slot.detachedWheelDrawsNow
    ditherDraws += slot.ditherDrawsNow
  }
  return {
    draws,
    solid,
    triangles,
    shadowDraws,
    damagedCars,
    damagedDraws,
    understructureDraws,
    detachedWheelDraws,
    ditherDraws,
  }
}
