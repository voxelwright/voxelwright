// Phase 4C (#1778): End-to-end 4B -> 4A Dynamic SBV descriptor + batched BMD2 rubble re-stamping bridge
// extracted from `physics-bridge.ts` (#1883).
import { DYNAMIC_SBV_DESC_WORDS, SBV_WORD_BODY_ID, SBV_WORD_POOL_ROOT } from '../../../../../engine/page/dynamic-sbv-desc.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { Answer, Ask } from '../../../../../engine/page/mover.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import type { MoverBridgeDeps, MoverProxy } from './physics-bridge-contract.ts'
import { createSbvEnsureGate } from './sbv-ensure-gate.ts'

export interface PagedSbvBridge {
  clear(): void
  resetEnsure(): void
  applyAnswer(answer: Answer): void
}

export function createPagedSbvBridge(deps: {
  readonly moving: Map<number, Piece>
  readonly getWorld: () => MoverBridgeDeps['world']
  readonly getMarch: () => MoverBridgeDeps['march']
  readonly getFarModel: () => MoverBridgeDeps['farModel']
  readonly getMoverAge: () => number
  readonly mover: MoverProxy
  readonly spoiled: Pick<Edit, 'box'>[]
  readonly markGiEditPending: () => void
  readonly onRubbleSettled?: MoverBridgeDeps['onRubbleSettled']
  readonly onRubbleRejected?: MoverBridgeDeps['onRubbleRejected']
  readonly onSbvUpdate?: MoverBridgeDeps['onSbvUpdate']
}): PagedSbvBridge {
  const { moving, getWorld, getMarch, getFarModel, getMoverAge, mover, spoiled, markGiEditPending } = deps
  // Only body IDs with a valid non-zero `pool_root` are drawn by `DynamicSbvRenderer`; unbaked/carved
  // bodies (`pool_root === 0`) keep their accurate `pieces.ts` voxel mesh rendered (Finding #7).
  const sbvDrawnIds = new Set<number>()
  const sbvEnsure = createSbvEnsureGate(() => performance.now())
  let sbvSnapshotGen = 0
  let latestSbvSnapshot: { gen: number; descs: Uint32Array; count: number; posF64?: Float64Array } | null = null

  const clear = () => {
    sbvSnapshotGen++
    for (const id of sbvDrawnIds) {
      const p = moving.get(id)
      if (p) p.sbvDrawn = false
    }
    sbvDrawnIds.clear()
    latestSbvSnapshot = null
    getMarch()?.dynamicSbv?.clear()
  }

  const syncSbvPieceFlags = (rendererReady: boolean) => {
    for (const [id, piece] of moving) {
      piece.sbvDrawn = rendererReady && sbvDrawnIds.has(id)
    }
  }

  const applyAnswer = (answer: Answer) => {
    const pages = getWorld().paged
    if (!pages) return
    if (answer.rubbleStampWords && answer.rubbleStampWords.length > 2) {
      const w = answer.rubbleStampWords
      const batchId = answer.rubbleStampBatchId ?? 0
      const count = w[1]
      if (count > 0 && w.length >= 2 + count * 5) {
        let x0 = Infinity, y0 = Infinity, z0 = Infinity
        let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
        for (let i = 0; i < count; i++) {
          const o = 2 + i * 5
          if (w[o] < x0) x0 = w[o]
          if (w[o + 1] > x1) x1 = w[o + 1]
          if (w[o + 2] < y0) y0 = w[o + 2]
          if (w[o + 2] + 1 > y1) y1 = w[o + 2] + 1
          if (w[o + 3] < z0) z0 = w[o + 3]
          if (w[o + 3] + 1 > z1) z1 = w[o + 3] + 1
        }
        if (Number.isFinite(x0)) {
          const box: Edit['box'] = [x0, y0, z0, x1, y1, z1]
          const ageAtSend = getMoverAge()
          pages.stampRubble(w, box, {
            receive: (reply) => {
              if (getMoverAge() !== ageAtSend) return
              if (!reply.refused) {
                spoiled.push({ box })
                markGiEditPending()
                getFarModel().edited(box)
                deps.onRubbleSettled?.(box, true)
              } else {
                deps.onRubbleRejected?.(box)
              }
              mover.postMessage({ ackRubbleStamp: reply.refused ? 0 : batchId } satisfies Ask)
            },
            cancel: () => {
              if (getMoverAge() === ageAtSend) {
                deps.onRubbleRejected?.(box)
                mover.postMessage({ ackRubbleStamp: 0 } satisfies Ask)
              }
            },
          })
        } else if (batchId > 0) {
          mover.postMessage({ ackRubbleStamp: batchId } satisfies Ask)
        }
      } else if (batchId > 0) {
        mover.postMessage({ ackRubbleStamp: batchId } satisfies Ask)
      }
    }
    // Replies that did not run `bodies_sbv_sync()` (e.g. `spawn`, `figure`, `ragdoll`) omit `sbvDescs`;
    // never treat an omitted field as clearing active SBVs (Finding #12).
    if (answer.sbvDescs === undefined) return
    const descs = answer.sbvDescs
    const sbvCount = Math.floor(descs.length / DYNAMIC_SBV_DESC_WORDS)
    const gen = ++sbvSnapshotGen
    const march = getMarch()
    if (sbvCount > 0) {
      sbvDrawnIds.clear()
      for (let i = 0; i < sbvCount; i++) {
        const base = i * DYNAMIC_SBV_DESC_WORDS
        const poolRoot = descs[base + SBV_WORD_POOL_ROOT] >>> 0
        if (poolRoot !== 0) sbvDrawnIds.add(descs[base + SBV_WORD_BODY_ID] >>> 0)
      }
      const renderer = march.dynamicSbv
      if (renderer && renderer.ready) {
        latestSbvSnapshot = null
        renderer.setRawDescriptors(descs, sbvCount, { positionsF64: answer.sbvPosF64 })
        syncSbvPieceFlags(true)
      } else {
        // Keep only the single newest snapshot while pipelines warm; never replay a stale snapshot over a newer one!
        latestSbvSnapshot = { gen, descs: descs.slice(), count: sbvCount, posF64: answer.sbvPosF64?.slice() }
        syncSbvPieceFlags(false)
        const ticket = sbvEnsure.begin()
        if (ticket !== null) {
          const ageAtLaunch = getMoverAge()
          void march.ensureDynamicSbv().then((created) => {
            if (!sbvEnsure.settle(ticket, true)) return
            if (!created || !created.ready || getMoverAge() !== ageAtLaunch) return
            if (latestSbvSnapshot && latestSbvSnapshot.gen === sbvSnapshotGen) {
              created.setRawDescriptors(latestSbvSnapshot.descs, latestSbvSnapshot.count, { positionsF64: latestSbvSnapshot.posF64 })
              latestSbvSnapshot = null
              syncSbvPieceFlags(true)
            }
          }, () => { sbvEnsure.settle(ticket, false) })
        }
      }
    } else if (sbvDrawnIds.size > 0 || latestSbvSnapshot || (march.dynamicSbv?.count ?? 0) > 0) {
      clear()
    }
    deps.onSbvUpdate?.(descs, sbvCount, answer.sbvPosF64)
  }

  return {
    clear,
    resetEnsure: () => sbvEnsure.reset(),
    applyAnswer,
  }
}
