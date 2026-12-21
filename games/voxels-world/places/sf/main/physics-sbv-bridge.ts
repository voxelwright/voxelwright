// Phase 4C (#1778): End-to-end 4B -> 4A Dynamic SBV descriptor + batched BMD2 rubble re-stamping bridge
// extracted from `physics-bridge.ts` (#1883).
import {
  DYNAMIC_SBV_CELLS_PER_METRE,
  DYNAMIC_SBV_DESC_WORDS,
  SBV_WORD_BODY_ID,
  SBV_WORD_FLAGS_LOD,
  SBV_WORD_POOL_ROOT,
  SBV_WORD_POS_X,
  SBV_WORD_QUAT_X,
} from '../../../../../engine/page/dynamic-sbv-desc.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { Answer, Ask } from '../../../../../engine/page/mover.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import { AHEAD_MOST, extrapolatePose } from '../../../../../engine/page/told.ts'
import type { MoverBridgeDeps, MoverProxy } from './physics-bridge-contract.ts'
import { createSbvEnsureGate } from './sbv-ensure-gate.ts'

/** Bit 9 of `flags_lod`: the body is asleep at rest (`SBV_FLAG_SLEEPING` in `engine/core/src/sbv.rs`). */
const SBV_FLAG_SLEEPING = 1 << 9

/** One answer's descriptors, their f64 positions (metres) and when and over what interval they were posed. */
interface SbvSample {
  readonly at: number
  /** Simulation seconds between the previous answer's pose and this one (`answer.simDt`); 0 when unknown. */
  readonly took: number
  readonly descs: Uint32Array
  readonly f32: Float32Array
  readonly count: number
  /** Metres, f64: the core's sidecar when it sent one, else the descriptors' f32 positions. */
  readonly pos: Float64Array
  readonly hasSidecar: boolean
  /** Row of each body id. */
  readonly row: Map<number, number>
}

export interface PagedSbvBridge {
  clear(): void
  resetEnsure(): void
  applyAnswer(answer: Answer): void
  /**
   * Redraws the slabs of the last answer on to `now` (ms), as `Piece` poses are in `drawAhead` (#2268): a body with a
   * pose from the answer before is extrapolated along the line between the two; a sleeping body, a new one and one
   * moved faster than `AHEAD_SPEED` stay where the answer put them. `pace` is the world's pace (slow motion).
   */
  drawAhead(now: number, pace?: number): void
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
  /** Milliseconds clock stamping each answer; `performance.now()` unless a test hands one in. */
  readonly now?: () => number
}): PagedSbvBridge {
  const { moving, getWorld, getMarch, getFarModel, getMoverAge, mover, spoiled, markGiEditPending } = deps
  // Only body IDs with a valid non-zero `pool_root` are drawn by `DynamicSbvRenderer`; unbaked/carved
  // bodies (`pool_root === 0`) keep their accurate `pieces.ts` voxel mesh rendered (Finding #7).
  const sbvDrawnIds = new Set<number>()
  const sbvEnsure = createSbvEnsureGate(() => performance.now())
  let sbvSnapshotGen = 0
  let latestSbvSnapshot: { gen: number; descs: Uint32Array; count: number; posF64?: Float64Array } | null = null
  const clock = deps.now ?? (() => performance.now())
  // The last two answers' poses: `drawAhead` extrapolates from the one before to the latest (#2268).
  let sbvPrev: SbvSample | null = null
  let sbvLast: SbvSample | null = null
  let aheadDescs = new Uint32Array(0)
  let aheadF32 = new Float32Array(0)
  let aheadPos = new Float64Array(0)
  const fromPos: [number, number, number] = [0, 0, 0], toPos: [number, number, number] = [0, 0, 0], outPos: [number, number, number] = [0, 0, 0]
  const fromRot: [number, number, number, number] = [0, 0, 0, 1], toRot: [number, number, number, number] = [0, 0, 0, 1]
  const outRot: [number, number, number, number] = [0, 0, 0, 1]

  const remember = (descs: Uint32Array, count: number, posF64: Float64Array | undefined, simDt: number | undefined) => {
    const copy = descs.slice(0, count * DYNAMIC_SBV_DESC_WORDS)
    const f32 = new Float32Array(copy.buffer)
    const hasSidecar = !!posF64 && posF64.length >= count * 3
    const pos = new Float64Array(count * 3)
    const row = new Map<number, number>()
    for (let i = 0; i < count; i++) {
      const o = i * DYNAMIC_SBV_DESC_WORDS
      row.set(copy[o + SBV_WORD_BODY_ID] >>> 0, i)
      for (let a = 0; a < 3; a++) pos[i * 3 + a] = hasSidecar ? posF64![i * 3 + a] : f32[o + SBV_WORD_POS_X + a]
    }
    sbvPrev = sbvLast
    sbvLast = { at: clock(), took: simDt ?? 0, descs: copy, f32, count, pos, hasSidecar, row }
  }

  const forget = () => {
    sbvPrev = null
    sbvLast = null
  }

  const drawAhead = (now: number, pace = 1) => {
    const renderer = getMarch()?.dynamicSbv
    const last = sbvLast, prev = sbvPrev
    if (!renderer || !renderer.ready || !last || !prev || last.took <= 0 || pace <= 0) return
    // As `Piece` poses: the world's pace times the wall time since the answer, with the 4 ms and 100 ms guards in wall time.
    const rate = Math.min(1, pace)
    const ahead = Math.min(Math.max(0, now - last.at) * pace / 1000, AHEAD_MOST * rate)
    if (ahead <= 0) return
    const words = last.count * DYNAMIC_SBV_DESC_WORDS
    if (aheadDescs.length < words) {
      aheadDescs = new Uint32Array(words)
      aheadF32 = new Float32Array(aheadDescs.buffer)
      aheadPos = new Float64Array(last.count * 3)
    }
    aheadDescs.set(last.descs)
    const f32 = aheadF32
    aheadPos.set(last.pos)
    const cells = DYNAMIC_SBV_CELLS_PER_METRE
    let moved = false
    for (let i = 0; i < last.count; i++) {
      const o = i * DYNAMIC_SBV_DESC_WORDS
      if ((last.descs[o + SBV_WORD_FLAGS_LOD] & SBV_FLAG_SLEEPING) !== 0) continue
      const j = prev.row.get(last.descs[o + SBV_WORD_BODY_ID] >>> 0)
      if (j === undefined) continue
      const po = j * DYNAMIC_SBV_DESC_WORDS
      for (let a = 0; a < 3; a++) {
        fromPos[a] = prev.pos[j * 3 + a] * cells
        toPos[a] = last.pos[i * 3 + a] * cells
      }
      for (let a = 0; a < 4; a++) {
        fromRot[a] = prev.f32[po + SBV_WORD_QUAT_X + a]
        toRot[a] = f32[o + SBV_WORD_QUAT_X + a]
      }
      if (!extrapolatePose(fromPos, fromRot, toPos, toRot, ahead / rate, last.took / rate, outPos, outRot)) continue
      for (let a = 0; a < 3; a++) {
        const metres = outPos[a] / cells
        // Move the f32 word by what the f64 position moved: it may be relative to an origin the sidecar is not.
        f32[o + SBV_WORD_POS_X + a] += metres - last.pos[i * 3 + a]
        aheadPos[i * 3 + a] = metres
      }
      for (let a = 0; a < 4; a++) f32[o + SBV_WORD_QUAT_X + a] = outRot[a]
      moved = true
    }
    if (moved) renderer.setRawDescriptors(aheadDescs, last.count, last.hasSidecar ? { positionsF64: aheadPos } : undefined)
  }

  const clear = () => {
    sbvSnapshotGen++
    for (const id of sbvDrawnIds) {
      const p = moving.get(id)
      if (p) p.sbvDrawn = false
    }
    sbvDrawnIds.clear()
    latestSbvSnapshot = null
    forget()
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
      remember(descs, sbvCount, answer.sbvPosF64, answer.simDt)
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
    drawAhead,
  }
}
