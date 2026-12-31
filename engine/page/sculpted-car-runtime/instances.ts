import type { HuskCarPose, HuskPlanned } from '../husk-car.ts'
import type { DeformState } from '../crash-field.ts'
import {
  computeSculptedCrashTransform,
  type SculptedCrashBinding,
  type SculptedCrashTransform,
  type VehicleDamageBridge,
} from '../vehicle-damage-bridge.ts'
import { SCULPTED_LOD_COUNT } from '../sculpted-car-decode.ts'
import type { SculptedCrossFadeDraw } from './types.ts'
import { type TierInstanceRange, type SculptedModelSlot, resolveLoadedTierIdx } from './model.ts'

export interface ResolvedInstanceMeta {
  readonly tierIdx: number
  readonly mode: -3 | -2 | -1 | 0 | 1
  readonly cut: number
  readonly crash: SculptedCrashBinding | null
  readonly transform: SculptedCrashTransform | null
}

export function resetInstances(slot: SculptedModelSlot): void {
  slot.ordered.length = 0
  slot.totalCount = 0
  slot.carCount = 0
  slot.settledCount = 0
  slot.damagedSettledCount = 0
  slot.fadingCount = 0
  slot.damagedFadingCount = 0
  slot.ghosts = false
  slot.detachedWheelRange.first = 0
  slot.detachedWheelRange.count = 0
  for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
    slot.settledRanges[t].first = 0
    slot.settledRanges[t].count = 0
    slot.damagedSettledRanges[t].first = 0
    slot.damagedSettledRanges[t].count = 0
    slot.fadingRanges[t].first = 0
    slot.fadingRanges[t].count = 0
    slot.damagedFadingRanges[t].first = 0
    slot.damagedFadingRanges[t].count = 0
  }
  slot.drawsNow = 0
  slot.solidDrawsNow = 0
  slot.trianglesNow = 0
  slot.damagedCarsNow = 0
  slot.damagedDrawsNow = 0
  slot.understructureDrawsNow = 0
  slot.detachedWheelDrawsNow = 0
  slot.ditherDrawsNow = 0
}

export function createInstancePlanner(damageBridge: VehicleDamageBridge) {
  const warnedCap = new Set<string>()

  function clampDynamicCount(slot: SculptedModelSlot, count: number): number {
    if (count > slot.dynamicCap) {
      if (!warnedCap.has(slot.id)) {
        warnedCap.add(slot.id)
        console.warn(`[SculptedCar] "${slot.id}": clamping visible count ${count} to capacity ${slot.dynamicCap}`)
      }
      return slot.dynamicCap
    }
    return count
  }

  function planInstances(
    slot: SculptedModelSlot,
    effectiveShown: readonly HuskPlanned[],
    fadeList: readonly SculptedCrossFadeDraw[] | null,
    deformOf: (car: HuskCarPose) => DeformState | undefined,
  ): ResolvedInstanceMeta[] {
    // Resolve each car's crash-grid binding + GLB->fine transform once so intact cars stay strictly
    // batched on the instanced Early-Z path and damaged cars partition cleanly onto the per-car path.
    const resolveCrash = (car: HuskCarPose): { crash: SculptedCrashBinding | null; transform: SculptedCrashTransform | null } => {
      const deform = deformOf(car)
      const crash = damageBridge.acquire(deform, true)
      if (!crash) return { crash: null, transform: null }
      const transform = computeSculptedCrashTransform(slot.manifest, car.size, deform)
      return transform ? { crash, transform } : { crash: null, transform: null }
    }
    const shownCrash = effectiveShown.map((p) => resolveCrash(p.car))
    const fadeCrash = fadeList ? fadeList.map((fd) => resolveCrash(fd.planned.car)) : null

    const resolvedMeta: ResolvedInstanceMeta[] = []

    // 1. Settled intact instances grouped contiguously by fixed L0..L4 tier slot (fast instanced Early-Z).
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      if (!slot.tiers[t]) continue
      const start = slot.ordered.length
      for (let i = 0; i < effectiveShown.length; i++) {
        if (shownCrash[i].crash !== null) continue
        if (resolveLoadedTierIdx(slot, effectiveShown[i].level) === t) {
          slot.ordered.push(effectiveShown[i])
          resolvedMeta.push({ tierIdx: t, mode: 0, cut: 0, crash: null, transform: null })
        }
      }
      slot.settledRanges[t].first = start
      slot.settledRanges[t].count = slot.ordered.length - start
    }
    const rawSettledIntact = slot.ordered.length

    // 2. Settled damaged instances grouped contiguously by fixed L0..L4 tier slot (per-car crashGrid Early-Z).
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      if (!slot.tiers[t]) continue
      const start = slot.ordered.length
      for (let i = 0; i < effectiveShown.length; i++) {
        const c = shownCrash[i]
        if (c.crash === null) continue
        if (resolveLoadedTierIdx(slot, effectiveShown[i].level) === t) {
          slot.ordered.push(effectiveShown[i])
          resolvedMeta.push({ tierIdx: t, mode: 0, cut: 0, crash: c.crash, transform: c.transform })
        }
      }
      slot.damagedSettledRanges[t].first = start
      slot.damagedSettledRanges[t].count = slot.ordered.length - start
    }
    const rawSettledDamagedEnd = slot.ordered.length

    // 3. Active LOD cross-fade intact instances.
    if (fadeList && fadeCrash) {
      for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
        if (!slot.tiers[t]) continue
        const start = slot.ordered.length
        for (let i = 0; i < fadeList.length; i++) {
          if (fadeCrash[i].crash !== null) continue
          const fd = fadeList[i]
          if (resolveLoadedTierIdx(slot, fd.tier) === t) {
            slot.ordered.push(fd.planned)
            resolvedMeta.push({ tierIdx: t, mode: fd.mode, cut: fd.cut, crash: null, transform: null })
          }
        }
        slot.fadingRanges[t].first = start
        slot.fadingRanges[t].count = slot.ordered.length - start
      }
    }
    const rawFadingIntactEnd = slot.ordered.length

    // 4. Active LOD cross-fade damaged instances.
    if (fadeList && fadeCrash) {
      for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
        if (!slot.tiers[t]) continue
        const start = slot.ordered.length
        for (let i = 0; i < fadeList.length; i++) {
          const c = fadeCrash[i]
          if (c.crash === null) continue
          const fd = fadeList[i]
          if (resolveLoadedTierIdx(slot, fd.tier) === t) {
            slot.ordered.push(fd.planned)
            resolvedMeta.push({ tierIdx: t, mode: fd.mode, cut: fd.cut, crash: c.crash, transform: c.transform })
          }
        }
        slot.damagedFadingRanges[t].first = start
        slot.damagedFadingRanges[t].count = slot.ordered.length - start
      }
    }

    slot.totalCount = clampDynamicCount(slot, slot.ordered.length)
    slot.carCount = slot.totalCount
    slot.settledCount = Math.min(rawSettledIntact, slot.totalCount)
    slot.damagedSettledCount = Math.max(0, Math.min(rawSettledDamagedEnd, slot.totalCount) - slot.settledCount)
    slot.fadingCount = Math.max(0, Math.min(rawFadingIntactEnd, slot.totalCount) - rawSettledDamagedEnd)
    slot.damagedFadingCount = Math.max(0, slot.totalCount - rawFadingIntactEnd)
    const clampRange = (r: TierInstanceRange) => {
      if (r.first >= slot.totalCount) {
        r.first = slot.totalCount
        r.count = 0
      } else if (r.first + r.count > slot.totalCount) {
        r.count = slot.totalCount - r.first
      }
    }
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      clampRange(slot.settledRanges[t])
      clampRange(slot.damagedSettledRanges[t])
      clampRange(slot.fadingRanges[t])
      clampRange(slot.damagedFadingRanges[t])
    }
    return resolvedMeta
  }

  return { planInstances }
}
