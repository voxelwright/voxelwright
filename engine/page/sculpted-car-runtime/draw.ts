import type { DetachedWheelVisibleSpan } from '../vehicle-damage-wheels.ts'
import {
  filterUnderstructureRangesInto,
  resolveUnderstructurePipelineMode,
  type UnderstructureVisibleSpan,
} from '../vehicle-damage-understructure.ts'
import { SCULPTED_LOD_COUNT } from '../sculpted-car-decode.ts'
import { sculptedVisiblePartRanges, type SculptedVisibleSpan } from '../sculpted-car-rig.ts'
import type { HuskGlassFilter, HuskGlassSplit } from '../husk-street.ts'
import type { GhostDraw } from '../ghost-look.ts'
import { drawStats } from './stats.ts'
import type { SculptedModelDrawStats } from './types.ts'
import type { CarBindings } from './bindings.ts'
import {
  type TierInstanceRange,
  type SculptedTierMesh,
  type SculptedModelSlot,
  hasAnyLoadedTier,
  type RuntimeState,
} from './model.ts'
import type { SculptedPipeKey, CarPipelines } from './pipelines.ts'
import { detachedWheelSpansForCorner } from './spans.ts'

export function createColorPass(state: RuntimeState, pipes: CarPipelines, bindings: CarBindings) {
  const { slots, frame, damageBridge } = state
  const { damagedBatchGroupFor } = bindings
  const detachedWheelSpanScratch: DetachedWheelVisibleSpan[] = []
  const underSpanScratch: UnderstructureVisibleSpan[] = []
  const visibleSpanScratch: SculptedVisibleSpan[] = []

  function tallyDraws(slot: SculptedModelSlot, split?: HuskGlassSplit): SculptedModelDrawStats {
    // Precompute frame draw/triangle stats matching what `draw()` will issue (intact + damaged, settled + fading).
    const tallyRanges = (ranges: readonly TierInstanceRange[], perCarDamaged: boolean) => {
      for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
        const tier = slot.tiers[tierIdx]
        const range = ranges[tierIdx]
        if (!tier || range.count <= 0) continue
        const batches = tier.batches
        for (let bi = 0; bi < batches.length; bi++) {
          const batch = batches[bi]
          const glass = batch.glass && batch.group ? split : undefined
          let run = 0
          let runCockpit = false
          for (let k = 0; k < range.count; k++) {
            const inst = range.first + k
            const partMask = slot.instPartMask[inst]
            const shattered = slot.instShatteredGlass[inst]
            const panes = slot.instShatteredPanes[inst]
            const cockpit = glass !== undefined && slot.ordered[inst].car.key === glass.carKey
            const masked = partMask !== 0xffffffff || shattered !== 0 || panes !== 0
            if (run > 0 && (masked || cockpit !== runCockpit)) {
              slot.drawsNow++
              if (!batch.glass) slot.solidDrawsNow++
              slot.trianglesNow += (batch.count * run) / 3
              run = 0
            }
            if (masked) {
              const spans = sculptedVisiblePartRanges(
                batch.partRanges,
                partMask,
                shattered,
                batch.glass || tier.tierKind === 'coarse',
                visibleSpanScratch,
                panes,
              )
              if (!spans.length) continue
              for (let si = 0; si < spans.length; si++) {
                slot.drawsNow++
                if (perCarDamaged) slot.damagedDrawsNow++
                if (!batch.glass) slot.solidDrawsNow++
                slot.trianglesNow += spans[si].count / 3
              }
            } else if (perCarDamaged) {
              slot.drawsNow++
              slot.damagedDrawsNow++
              if (!batch.glass) slot.solidDrawsNow++
              slot.trianglesNow += batch.count / 3
            } else {
              runCockpit = cockpit
              run++
            }
            if (glass) {
              if (cockpit) glass.hasCockpit = true
              else glass.hasOther = true
            }
          }
          if (run > 0) {
            slot.drawsNow++
            if (!batch.glass) slot.solidDrawsNow++
            slot.trianglesNow += (batch.count * run) / 3
          }
        }
      }
    }
    if (slot.settledCount > 0) tallyRanges(slot.settledRanges, false)
    if (slot.damagedSettledCount > 0) tallyRanges(slot.damagedSettledRanges, true)
    const beforeDither = slot.drawsNow
    if (slot.fadingCount > 0) tallyRanges(slot.fadingRanges, false)
    if (slot.damagedFadingCount > 0) tallyRanges(slot.damagedFadingRanges, true)
    slot.ditherDrawsNow = slot.drawsNow - beforeDither
    // Tally selectively revealed mechanical under-structure draws (0 when intact!).
    if (slot.understructure && slot.carCount > 0) {
      const uBatches = slot.understructure.batches
      for (let i = 0; i < slot.carCount; i++) {
        const revealMask = slot.instUnderstructureMask[i]
        if (revealMask === 0) continue
        const hasCrash = slot.instCrashViews[i] !== null
        if (resolveUnderstructurePipelineMode(revealMask, hasCrash) === 'culled') continue
        for (let bi = 0; bi < uBatches.length; bi++) {
          const batch = uBatches[bi]
          if (batch.glass || !batch.understructureRanges?.length) continue
          const nSpans = filterUnderstructureRangesInto(batch.understructureRanges, revealMask, underSpanScratch)
          for (let si = 0; si < nSpans; si++) {
            slot.drawsNow++
            slot.solidDrawsNow++
            slot.understructureDrawsNow++
            if (hasCrash) slot.damagedDrawsNow++
            slot.trianglesNow += underSpanScratch[si].count / 3
          }
        }
      }
    }
    // Tally detached rolling GLB wheel (`*_Roll`) draws (works on L0 or L1 fallback in VLOD1/phone mode).
    const wheelTierForTally = slot.tiers[0] ?? slot.tiers[1]
    if (slot.detachedWheelRange.count > 0 && wheelTierForTally) {
      const batches = wheelTierForTally.batches
      for (let bi = 0; bi < batches.length; bi++) {
        const batch = batches[bi]
        if (batch.glass) continue
        for (let k = 0; k < slot.detachedWheelRange.count; k++) {
          const nSpans = detachedWheelSpansForCorner(
            batch.partRanges,
            slot.detachedWheelCorners[k],
            slot.detachedWheelShredded[k] !== 0,
            detachedWheelSpanScratch,
          )
          for (let si = 0; si < nSpans; si++) {
            slot.drawsNow++
            slot.solidDrawsNow++
            slot.detachedWheelDrawsNow++
            slot.trianglesNow += detachedWheelSpanScratch[si].count / 3
          }
        }
      }
    }
    return drawStats(slot)
  }

  function recordTierBatches(
    pass: GPURenderPassEncoder,
    pipe: GPURenderPipeline,
    slot: SculptedModelSlot,
    tier: SculptedTierMesh,
    range: TierInstanceRange,
    wantGlass: boolean,
    boundPipeRef: { bound: boolean },
    perCarDamaged: boolean,
    filter?: HuskGlassFilter,
  ): void {
    if (range.count <= 0) return
    let boundGeo = false
    for (const batch of tier.batches) {
      if (batch.glass !== wantGlass || !batch.group) continue
      if (perCarDamaged) {
        for (let k = 0; k < range.count; k++) {
          const inst = range.first + k
          if (filter && (slot.ordered[inst].car.key === filter.carKey) !== (filter.mode === 'only')) continue
          const crashView = slot.instCrashViews[inst]
          const prevCrashView = slot.instPrevCrashViews[inst] ?? damageBridge.fallbackView
          const bg = crashView ? damagedBatchGroupFor(slot, tier, batch, crashView, prevCrashView) : batch.group
          if (!bg) continue
          const partMask = slot.instPartMask[inst]
          const shattered = slot.instShatteredGlass[inst]
          const panes = slot.instShatteredPanes[inst]
          if (partMask === 0xffffffff && shattered === 0 && panes === 0) {
            if (!boundPipeRef.bound) {
              pass.setPipeline(pipe)
              pass.setBindGroup(1, frame.worldGroup!)
              boundPipeRef.bound = true
            }
            if (!boundGeo) {
              pass.setVertexBuffer(0, tier.model.vertex)
              pass.setIndexBuffer(tier.model.index, 'uint32')
              boundGeo = true
            }
            pass.setBindGroup(0, bg)
            pass.drawIndexed(batch.count, 1, batch.first, 0, inst)
          } else {
            const spans = sculptedVisiblePartRanges(
              batch.partRanges,
              partMask,
              shattered,
              batch.glass || tier.tierKind === 'coarse',
              visibleSpanScratch,
              panes,
            )
            if (!spans.length) continue
            if (!boundPipeRef.bound) {
              pass.setPipeline(pipe)
              pass.setBindGroup(1, frame.worldGroup!)
              boundPipeRef.bound = true
            }
            if (!boundGeo) {
              pass.setVertexBuffer(0, tier.model.vertex)
              pass.setIndexBuffer(tier.model.index, 'uint32')
              boundGeo = true
            }
            pass.setBindGroup(0, bg)
            for (let si = 0; si < spans.length; si++) {
              pass.drawIndexed(spans[si].count, 1, spans[si].first, 0, inst)
            }
          }
        }
        continue
      }

      let runStart = -1
      let runCount = 0
      const flushIntact = () => {
        if (runCount <= 0) return
        if (!boundPipeRef.bound) {
          pass.setPipeline(pipe)
          pass.setBindGroup(1, frame.worldGroup!)
          boundPipeRef.bound = true
        }
        if (!boundGeo) {
          pass.setVertexBuffer(0, tier.model.vertex)
          pass.setIndexBuffer(tier.model.index, 'uint32')
          boundGeo = true
        }
        pass.setBindGroup(0, batch.group!)
        pass.drawIndexed(batch.count, runCount, batch.first, 0, runStart)
        runStart = -1
        runCount = 0
      }

      for (let k = 0; k < range.count; k++) {
        const inst = range.first + k
        if (filter && (slot.ordered[inst].car.key === filter.carKey) !== (filter.mode === 'only')) {
          flushIntact()
          continue
        }
        const partMask = slot.instPartMask[inst]
        const shattered = slot.instShatteredGlass[inst]
        const panes = slot.instShatteredPanes[inst]
        if (partMask !== 0xffffffff || shattered !== 0 || panes !== 0) {
          flushIntact()
          const spans = sculptedVisiblePartRanges(
            batch.partRanges,
            partMask,
            shattered,
            batch.glass || tier.tierKind === 'coarse',
            visibleSpanScratch,
            panes,
          )
          if (!spans.length) continue
          if (!boundPipeRef.bound) {
            pass.setPipeline(pipe)
            pass.setBindGroup(1, frame.worldGroup!)
            boundPipeRef.bound = true
          }
          if (!boundGeo) {
            pass.setVertexBuffer(0, tier.model.vertex)
            pass.setIndexBuffer(tier.model.index, 'uint32')
            boundGeo = true
          }
          pass.setBindGroup(0, batch.group)
          for (let si = 0; si < spans.length; si++) {
            pass.drawIndexed(spans[si].count, 1, spans[si].first, 0, inst)
          }
        } else {
          if (runStart < 0) runStart = inst
          runCount++
        }
      }
      flushIntact()
    }
  }

  function draw(pass: GPURenderPassEncoder, kind: 'solid' | 'glass' | 'aux', withReactive = false, filter?: HuskGlassFilter): void {
    if (state.unloaded || !frame.worldGroup) return
    const wantGlass = kind === 'glass'
    const useReact = wantGlass && Boolean(frame.velocityFlag) && withReactive
    const settledKey: SculptedPipeKey =
      kind === 'aux'
        ? 'aux'
        : wantGlass
          ? (frame.velocityFlag ? (useReact ? 'glass1React' : 'glass1') : 'glass0')
          : (frame.velocityFlag ? 'solid1' : 'solid0')
    const damagedSettledKey: SculptedPipeKey =
      kind === 'aux'
        ? 'auxDamaged'
        : wantGlass
          ? (frame.velocityFlag ? (useReact ? 'glassDamaged1React' : 'glassDamaged1') : 'glassDamaged0')
          : (frame.velocityFlag ? 'solidDamaged1' : 'solidDamaged0')
    const ditherKey: SculptedPipeKey =
      kind === 'aux'
        ? 'auxDither'
        : wantGlass
          ? (frame.velocityFlag ? (useReact ? 'glassDither1React' : 'glassDither1') : 'glassDither0')
          : (frame.velocityFlag ? 'solidDither1' : 'solidDither0')
    const damagedDitherKey: SculptedPipeKey =
      kind === 'aux'
        ? 'auxDamagedDither'
        : wantGlass
          ? (frame.velocityFlag ? (useReact ? 'glassDamagedDither1React' : 'glassDamagedDither1') : 'glassDamagedDither0')
          : (frame.velocityFlag ? 'solidDamagedDither1' : 'solidDamagedDither0')

    // A damaged or cross-fading pipeline still compiling (`later`, pipelines.ts) is stood in for by the settled intact one.
    // 1. Settled intact opaque/glass Early-Z pass (zero discard, zero crash-grid sampling).
    const settledPipe = pipes[settledKey]
    if (settledPipe) {
      const boundRef = { bound: false }
      for (const slot of slots) {
        if (!hasAnyLoadedTier(slot) || !slot.settledCount) continue
        for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
          const tier = slot.tiers[tierIdx]
          if (!tier) continue
          recordTierBatches(pass, settledPipe, slot, tier, slot.settledRanges[tierIdx], wantGlass, boundRef, false, filter)
        }
      }
    }

    // 2. Settled damaged per-car Early-Z pass (binds each car's 3D crashGrid & prevCrashGrid).
    const damagedSettledPipe = pipes[damagedSettledKey] ?? settledPipe
    if (damagedSettledPipe) {
      const boundRef = { bound: false }
      for (const slot of slots) {
        if (!hasAnyLoadedTier(slot) || !slot.damagedSettledCount) continue
        for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
          const tier = slot.tiers[tierIdx]
          if (!tier) continue
          recordTierBatches(pass, damagedSettledPipe, slot, tier, slot.damagedSettledRanges[tierIdx], wantGlass, boundRef, true, filter)
        }
      }
    }

    // 3. Active LOD cross-fade intact dither pass (separate pipeline using dedicated *_dither entry points).
    const ditherPipe = pipes[ditherKey] ?? settledPipe
    if (ditherPipe) {
      const boundRef = { bound: false }
      for (const slot of slots) {
        if (!hasAnyLoadedTier(slot) || !slot.fadingCount) continue
        for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
          const tier = slot.tiers[tierIdx]
          if (!tier) continue
          recordTierBatches(pass, ditherPipe, slot, tier, slot.fadingRanges[tierIdx], wantGlass, boundRef, false, filter)
        }
      }
    }

    // 4. Active LOD cross-fade damaged per-car dither pass.
    const damagedDitherPipe = pipes[damagedDitherKey] ?? pipes[ditherKey] ?? settledPipe
    if (damagedDitherPipe) {
      const boundRef = { bound: false }
      for (const slot of slots) {
        if (!hasAnyLoadedTier(slot) || !slot.damagedFadingCount) continue
        for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
          const tier = slot.tiers[tierIdx]
          if (!tier) continue
          recordTierBatches(pass, damagedDitherPipe, slot, tier, slot.damagedFadingRanges[tierIdx], wantGlass, boundRef, true, filter)
        }
      }
    }

    // 5. Selectively revealed mechanical under-structure (`understructure.glb`, 0 intact draws, W3.4).
    if (!wantGlass) {
      for (const slot of slots) {
        const under = slot.understructure
        if (!under || slot.carCount <= 0) continue
        let boundGeo = false
        let lastPipe: GPURenderPipeline | null = null
        for (let i = 0; i < slot.carCount; i++) {
          const revealMask = slot.instUnderstructureMask[i]
          if (revealMask === 0) continue
          const crashView = slot.instCrashViews[i]
          const mode = resolveUnderstructurePipelineMode(revealMask, crashView !== null)
          if (mode === 'culled') continue
          const pipe = mode === 'crash_deformed' ? damagedSettledPipe : settledPipe
          if (!pipe) continue
          const prevCrashView = slot.instPrevCrashViews[i] ?? damageBridge.fallbackView
          for (let bi = 0; bi < under.batches.length; bi++) {
            const batch = under.batches[bi]
            if (batch.glass || !batch.group || !batch.understructureRanges?.length) continue
            const nSpans = filterUnderstructureRangesInto(batch.understructureRanges, revealMask, underSpanScratch)
            if (nSpans === 0) continue
            const bg =
              mode === 'crash_deformed' && crashView
                ? damagedBatchGroupFor(slot, under, batch, crashView, prevCrashView)
                : batch.group
            if (!bg) continue
            if (lastPipe !== pipe) {
              pass.setPipeline(pipe)
              pass.setBindGroup(1, frame.worldGroup!)
              lastPipe = pipe
            }
            if (!boundGeo) {
              pass.setVertexBuffer(0, under.model.vertex)
              pass.setIndexBuffer(under.model.index, 'uint32')
              boundGeo = true
            }
            pass.setBindGroup(0, bg)
            for (let si = 0; si < nSpans; si++) {
              pass.drawIndexed(underSpanScratch[si].count, 1, underSpanScratch[si].first, 0, i)
            }
          }
        }
      }

      // 6. Detached rolling GLB wheels (`*_Roll` forged rim + tire sub-mesh on physical rigid bodies, W3.3).
      if (settledPipe) {
        let boundPipe = false
        for (const slot of slots) {
          const tier = slot.tiers[0] ?? slot.tiers[1]
          const range = slot.detachedWheelRange
          if (!tier || range.count <= 0) continue
          let boundGeo = false
          for (let bi = 0; bi < tier.batches.length; bi++) {
            const batch = tier.batches[bi]
            if (batch.glass || !batch.group) continue
            let boundBatchBg = false
            for (let k = 0; k < range.count; k++) {
              const nSpans = detachedWheelSpansForCorner(
                batch.partRanges,
                slot.detachedWheelCorners[k],
                slot.detachedWheelShredded[k] !== 0,
                detachedWheelSpanScratch,
              )
              if (nSpans === 0) continue
              if (!boundPipe) {
                pass.setPipeline(settledPipe)
                pass.setBindGroup(1, frame.worldGroup!)
                boundPipe = true
              }
              if (!boundGeo) {
                pass.setVertexBuffer(0, tier.model.vertex)
                pass.setIndexBuffer(tier.model.index, 'uint32')
                boundGeo = true
              }
              if (!boundBatchBg) {
                pass.setBindGroup(0, batch.group)
                boundBatchBg = true
              }
              const inst = range.first + k
              for (let si = 0; si < nSpans; si++) {
                pass.drawIndexed(detachedWheelSpanScratch[si].count, 1, detachedWheelSpanScratch[si].first, 0, inst)
              }
            }
          }
        }
      }
    }
  }

  /** The cars of people in passive mode (mode -3, only once their pipelines are made), each by itself: its depth, then its nearest surface, blended. */
  function ghosts(out: GhostDraw[]): void {
    if (state.unloaded || !frame.worldGroup) return
    const vel = frame.velocityFlag ? 1 : 0
    for (const slot of slots) {
      if (!slot.ghosts || !hasAnyLoadedTier(slot)) continue
      for (const damaged of [false, true]) {
        const under = pipes[damaged ? (`underDamaged${vel}` as const) : (`under${vel}` as const)], ghost = pipes[damaged ? (`ghostDamaged${vel}` as const) : (`ghost${vel}` as const)]
        if (!under || !ghost) continue
        for (let tierIdx = 0; tierIdx < SCULPTED_LOD_COUNT; tierIdx++) {
          const tier = slot.tiers[tierIdx], range = (damaged ? slot.damagedFadingRanges : slot.fadingRanges)[tierIdx]
          if (!tier) continue
          for (let first = range.first; first < range.first + range.count; first++) {
            const planned = slot.ordered[first]
            if (!((planned.car.ghost ?? 0) > 0)) continue
            out.push({ far: Math.sqrt(planned.d2), draw: (pass) => { for (const pipe of [under, ghost]) recordTierBatches(pass, pipe, slot, tier, { first, count: 1 }, false, { bound: false }, damaged) } })
          }
        }
      }
    }
  }

  return { tallyDraws, draw, ghosts }
}
