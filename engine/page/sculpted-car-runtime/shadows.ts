import type { HuskPlanned } from '../husk-car.ts'
import type { DeformState } from '../crash-field.ts'
import {
  computeSculptedCrashTransform,
  extractCarDeformState,
  SCULPTED_CRASH_META_WORDS,
  writeIntactCrashMeta,
  writeSculptedCrashMeta,
} from '../vehicle-damage-bridge.ts'
import {
  writeDetachedWheelMatrix,
  type DetachedWheelRenderInstance,
  type DetachedWheelVisibleSpan,
} from '../vehicle-damage-wheels.ts'
import { sculptedShadowTierFor } from '../sculpted-car-lod.ts'
import type { Vec3 } from '../sculpted-car-manifest.ts'
import {
  fillSculptedRig,
  SCULPTED_POSE_WORDS,
  sculptedVisiblePartRanges,
  type SculptedVisibleSpan,
} from '../sculpted-car-rig.ts'
import type { CarBindings } from './bindings.ts'
import {
  type SculptedModelSlot,
  hasAnyLoadedTier,
  resolveLoadedTierIdx,
  coarsestLoadedTierIdx,
  type RuntimeState,
} from './model.ts'
import type { CarPipelines } from './pipelines.ts'
import type { RigDamage } from './damage.ts'
import { detachedWheelSpansForCorner } from './spans.ts'

export function createShadowPass(state: RuntimeState, pipes: CarPipelines, bindings: CarBindings, damage: RigDamage) {
  const { device, frame, slots, byId, detachedWheelTracker, damageBridge } = state
  const { detachedWheelsMaskForCar, hiddenMaskForCar, populateRigDamage } = damage
  const { damagedShadowGroupFor } = bindings
  let shadowOriginNow: Vec3 | null = null
  const detachedWheelListScratch: DetachedWheelRenderInstance[] = []
  const detachedWheelSpanScratch: DetachedWheelVisibleSpan[] = []
  const warnedShadowCap = new Set<string>()
  const visibleSpanScratch: SculptedVisibleSpan[] = []

  function hasShadowCapacity(slot: SculptedModelSlot, count: number): boolean {
    if (count > slot.shadowCap) {
      if (!warnedShadowCap.has(slot.id)) {
        warnedShadowCap.add(slot.id)
        console.warn(`[SculptedCar] "${slot.id}": clamping shadow casters to capacity ${slot.shadowCap}`)
      }
      return false
    }
    return true
  }

  function beginCastShadows(): void {
    shadowOriginNow = null
    for (const slot of slots) {
      slot.casts = 0
      slot.castCascades[0].length = 0
      slot.castCascades[1].length = 0
      slot.damagedCastCascades[0].length = 0
      slot.damagedCastCascades[1].length = 0
      slot.shadowDetachedWheels.length = 0
      slot.shadowDrawsNow = 0
    }
  }

  function castShadow(modelId: string, planned: HuskPlanned, mask: number, origin: Vec3, deform?: DeformState): void {
    const slot = byId.get(modelId)
    if (!slot || !hasAnyLoadedTier(slot)) return
    shadowOriginNow = origin
    const idx = slot.casts
    if (!hasShadowCapacity(slot, idx + 1)) return
    const distM = Math.sqrt(planned.d2) * 0.1
    const wantedLod = slot.vlodMode
      ? (slot.forceTier !== null ? slot.forceTier : sculptedShadowTierFor(distM, (mask & 1) ? 0 : 1))
      : planned.level
    const lod = resolveLoadedTierIdx(slot, wantedLod)
    if (lod < 0) return
    const tier = slot.tiers[lod]!
    const detachedWheelsMask = detachedWheelsMaskForCar(planned.car, frame.wheels)
    const hiddenMask = hiddenMaskForCar(planned.car, tier.tierKind, frame.wheels)
    slot.shadowLod[idx] = lod
    slot.shadowDistM[idx] = distM
    slot.shadowPartMask[idx] = hiddenMask.partMask
    slot.shadowShatteredGlass[idx] = hiddenMask.shatteredGlass
    const carDeform = deform !== undefined ? deform : extractCarDeformState(planned.car)
    const crash = damageBridge.acquire(carDeform, true)
    const transform = crash ? computeSculptedCrashTransform(slot.manifest, planned.car.size, carDeform) : null
    const mo = idx * SCULPTED_CRASH_META_WORDS
    const hasCrash = Boolean(crash && transform && writeSculptedCrashMeta(slot.shadowCrashMetaCpu, mo, crash, transform, false))
    if (hasCrash && crash) {
      slot.shadowCrashViews[idx] = crash.view
    } else {
      writeIntactCrashMeta(slot.shadowCrashMetaCpu, mo)
      slot.shadowCrashViews[idx] = null
    }
    const damageScalars = populateRigDamage(slot, planned.car, detachedWheelsMask, undefined, false)
    fillSculptedRig(
      slot.sunCpu,
      idx * SCULPTED_POSE_WORDS,
      planned.car,
      origin,
      tier.rig,
      slot.manifest,
      frame.wheels,
      frame.rain,
      null,
      undefined,
      tier.tierKind,
      damageScalars,
    )
    const targetCascades = hasCrash ? slot.damagedCastCascades : slot.castCascades
    if (mask & 1) targetCascades[0].push(idx)
    if (mask & 2) targetCascades[1].push(idx)
    slot.casts = idx + 1
  }

  function finishCast(shadowOriginFallback?: Vec3): void {
    const shadowOrigin = shadowOriginNow ?? shadowOriginFallback ?? null
    for (const slot of slots) {
      // Append active detached rolling GLB wheels to Cascade 0 shadow casters in the exact shadow anchor frame.
      const activeDetached = shadowOrigin
        ? detachedWheelTracker.instancesForModel(slot.id, detachedWheelListScratch)
        : []
      if (activeDetached.length > 0 && slot.tiers[0] && shadowOrigin) {
        for (let k = 0; k < activeDetached.length; k++) {
          const idx = slot.casts
          if (!hasShadowCapacity(slot, idx + 1)) break
          const dw = activeDetached[k]
          const o = idx * SCULPTED_POSE_WORDS
          const mo = idx * SCULPTED_CRASH_META_WORDS
          slot.sunCpu.fill(0, o, o + SCULPTED_POSE_WORDS)
          writeDetachedWheelMatrix(
            slot.sunCpu,
            o + dw.rollBone * 16,
            dw.piece.pos,
            dw.piece.rot,
            dw.pivot,
            dw.cellsPerMeter,
            shadowOrigin,
          )
          writeIntactCrashMeta(slot.shadowCrashMetaCpu, mo)
          slot.shadowCrashViews[idx] = null
          const dwPos = slot.shadowDetachedWheels.length
          slot.shadowDetachedWheels.push(idx)
          slot.shadowDetachedWheelCorners[dwPos] = dw.cornerIdx
          const carShredBits = slot.carShreddedTires.get(dw.carId) ?? 0
          slot.shadowDetachedWheelShredded[dwPos] = (carShredBits & (1 << dw.cornerIdx)) !== 0 ? 1 : 0
          slot.casts = idx + 1
        }
      }
      if (slot.casts > 0) {
        device.queue.writeBuffer(slot.shadowBuf, 0, slot.sunCpu.buffer, 0, slot.casts * SCULPTED_POSE_WORDS * 4)
        device.queue.writeBuffer(slot.shadowCrashMetaBuf, 0, slot.shadowCrashMetaCpu.buffer, 0, slot.casts * SCULPTED_CRASH_META_WORDS * 4)
      }
    }
  }

  function recordShadowList(
    pass: GPURenderPassEncoder,
    pipe: GPURenderPipeline,
    cascade: 0 | 1,
    cascadeGroup: GPUBindGroup,
    perCarDamaged: boolean,
  ): number {
    let draws = 0
    let boundPipe = false
    for (const slot of slots) {
      const list = perCarDamaged ? slot.damagedCastCascades[cascade] : slot.castCascades[cascade]
      if (!hasAnyLoadedTier(slot) || !list.length) continue
      if (!boundPipe) {
        pass.setPipeline(pipe)
        pass.setBindGroup(0, cascadeGroup)
        boundPipe = true
      }
      if (!perCarDamaged) {
        pass.setBindGroup(1, slot.shadowGroup)
      }
      let lastTier = -1
      const coarsest = coarsestLoadedTierIdx(slot)
      let runTier = -1
      let runStart = -1
      let runCount = 0
      const flushIntactShadow = () => {
        if (runCount <= 0 || runTier < 0) return
        const tier = slot.tiers[runTier]
        if (tier && tier.shadowCount > 0) {
          if (runTier !== lastTier) {
            pass.setVertexBuffer(0, tier.model.vertex)
            pass.setIndexBuffer(tier.model.index, 'uint32')
            lastTier = runTier
          }
          pass.drawIndexed(tier.shadowCount, runCount, 0, 0, runStart)
          draws++
          slot.shadowDrawsNow++
        }
        runTier = -1
        runStart = -1
        runCount = 0
      }

      for (let i = 0; i < list.length; i++) {
        const inst = list[i]
        const tierIdx = slot.vlodMode
          ? resolveLoadedTierIdx(slot, slot.forceTier !== null ? slot.forceTier : sculptedShadowTierFor(slot.shadowDistM[inst], cascade))
          : (cascade === 1 ? coarsest : resolveLoadedTierIdx(slot, slot.shadowLod[inst]))
        const tier = tierIdx >= 0 ? slot.tiers[tierIdx] : null
        if (!tier || tier.shadowCount <= 0) continue
        const partMask = slot.shadowPartMask[inst]
        const shattered = slot.shadowShatteredGlass[inst]
        if (!perCarDamaged && partMask === 0xffffffff && shattered === 0) {
          if (runCount > 0 && runTier === tierIdx && runStart + runCount === inst) {
            runCount++
          } else {
            flushIntactShadow()
            runTier = tierIdx
            runStart = inst
            runCount = 1
          }
          continue
        }
        flushIntactShadow()
        if (perCarDamaged) {
          const crashView = slot.shadowCrashViews[inst]
          pass.setBindGroup(1, crashView ? damagedShadowGroupFor(slot, crashView) : slot.shadowGroup)
        }
        if (tierIdx !== lastTier) {
          pass.setVertexBuffer(0, tier.model.vertex)
          pass.setIndexBuffer(tier.model.index, 'uint32')
          lastTier = tierIdx
        }
        if (partMask === 0xffffffff && shattered === 0) {
          pass.drawIndexed(tier.shadowCount, 1, 0, 0, inst)
          draws++
          slot.shadowDrawsNow++
        } else {
          for (let bi = 0; bi < tier.batches.length; bi++) {
            const batch = tier.batches[bi]
            if (batch.glass || batch.cabin || batch.plate) continue
            const spans = sculptedVisiblePartRanges(
              batch.partRanges,
              partMask,
              shattered,
              tier.tierKind === 'coarse',
              visibleSpanScratch,
            )
            for (let si = 0; si < spans.length; si++) {
              pass.drawIndexed(spans[si].count, 1, spans[si].first, 0, inst)
              draws++
              slot.shadowDrawsNow++
            }
          }
        }
      }
      flushIntactShadow()
    }
    return draws
  }

  function recordShadow(pass: GPURenderPassEncoder, cascade: 0 | 1, cascadeGroup: GPUBindGroup): number {
    if (state.unloaded) return 0
    let draws = 0
    if (pipes.shadow) {
      draws += recordShadowList(pass, pipes.shadow, cascade, cascadeGroup, false)
      if (cascade === 0) {
        let boundPipe = false
        for (const slot of slots) {
          const tier = slot.tiers[0] ?? slot.tiers[1]
          if (!tier || !slot.shadowDetachedWheels.length) continue
          if (!boundPipe) {
            pass.setPipeline(pipes.shadow)
            pass.setBindGroup(0, cascadeGroup)
            boundPipe = true
          }
          pass.setBindGroup(1, slot.shadowGroup)
          pass.setVertexBuffer(0, tier.model.vertex)
          pass.setIndexBuffer(tier.model.index, 'uint32')
          for (let bi = 0; bi < tier.batches.length; bi++) {
            const batch = tier.batches[bi]
            if (batch.glass || batch.cabin || batch.plate) continue
            for (let k = 0; k < slot.shadowDetachedWheels.length; k++) {
              const nSpans = detachedWheelSpansForCorner(
                batch.partRanges,
                slot.shadowDetachedWheelCorners[k],
                slot.shadowDetachedWheelShredded[k] !== 0,
                detachedWheelSpanScratch,
              )
              const inst = slot.shadowDetachedWheels[k]
              for (let si = 0; si < nSpans; si++) {
                pass.drawIndexed(detachedWheelSpanScratch[si].count, 1, detachedWheelSpanScratch[si].first, 0, inst)
                draws++
                slot.shadowDrawsNow++
              }
            }
          }
        }
      }
    }
    if (pipes.shadowDamaged) {
      draws += recordShadowList(pass, pipes.shadowDamaged, cascade, cascadeGroup, true)
    }
    return draws
  }

  return { beginCastShadows, castShadow, finishCast, recordShadow }
}
