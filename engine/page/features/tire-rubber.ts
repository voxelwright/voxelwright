// Tyre rubber that lasts lap after lap (#662, decals.ts `tireSkid`) laid by the driven car as a feature (#661).
//
// living.ts calls `rubber(wheel, at, slip)` while a wheel slides sideways past `RUBBER_SLIP` on a paved road and
// `rubberLift(wheel)` when it grips again. Each wheel keeps where its mark last ended; once the contact patch has gone
// `STEP` cells further, the piece between is stamped (`DecalRingBuffer.addTireSkid`, which renews a mark laid on the
// same line before instead of taking a slot). A wheel that jumped (more than `GAP` cells, a teleport or a reset) or
// went quiet for `QUIET_MS` starts afresh, so no stamp ever spans a jump.
// Strictly erasable TypeScript, so Node tests it as it is (engine/test/feature-registry.mjs).
import type { TireSkidStamp } from '../decals.ts'
import type { EngineFrame, Feature } from '../feature-registry.ts'

/** Cells (10 cm) of slide between stamps: a 1.2 m piece, short enough to follow a drift's arc. */
export const STEP = 12
/** A jump between two reports of one wheel that is longer than this (cells) is not a slide. */
export const GAP = 80
/** A wheel not heard from for this long (ms) starts a new mark. */
export const QUIET_MS = 250
const WHEELS = 8

export interface RubberLayer {
  /** A wheel at `at` (cells, on the road) sliding sideways by `slip` (0..1) at `nowMs`. Returns whether a piece was stamped. */
  lay(wheel: number, at: readonly [number, number, number], slip: number, nowMs: number): boolean
  /** The wheel stopped laying rubber. */
  lift(wheel: number): void
  /** Every wheel stops. */
  clear(): void
  /** Pieces stamped so far. */
  readonly stamped: number
}

export function createRubberLayer(stamp: (s: TireSkidStamp) => void): RubberLayer {
  const last = new Float64Array(WHEELS * 3), seen = new Float64Array(WHEELS).fill(-Infinity), on = new Uint8Array(WHEELS)
  let stamped = 0
  return {
    get stamped() { return stamped },
    lay(wheel, at, slip, nowMs) {
      if (!(wheel >= 0 && wheel < WHEELS) || !Number.isFinite(at[0] + at[1] + at[2])) return false
      const w = wheel | 0, o = w * 3
      const fresh = !on[w] || nowMs - seen[w] > QUIET_MS
      seen[w] = nowMs
      const dx = at[0] - last[o], dy = at[1] - last[o + 1], dz = at[2] - last[o + 2]
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz)
      if (fresh || d > GAP) { last[o] = at[0]; last[o + 1] = at[1]; last[o + 2] = at[2]; on[w] = 1; return false }
      if (d < STEP) return false
      const s = Math.max(0, Math.min(1, slip))
      stamp({ from: [last[o], last[o + 1], last[o + 2]], to: [at[0], at[1], at[2]], slip: s, strength: 0.4 + 0.45 * s, width: 2.4 })
      last[o] = at[0]; last[o + 1] = at[1]; last[o + 2] = at[2]
      stamped++
      return true
    },
    lift(wheel) { if (wheel >= 0 && wheel < WHEELS) on[wheel | 0] = 0 },
    clear() { on.fill(0) },
  }
}

export interface TireRubberInit {
  /** Lays one piece (march decals' `ring.addTireSkid`). */
  stamp(s: TireSkidStamp): void
}

export interface TireRubberFeature extends Feature<'tireRubber', TireRubberInit> {
  /** living.ts `fx.rubber`. */
  lay(wheel: number, at: readonly [number, number, number], slip: number): void
  /** living.ts `fx.rubberLift`. */
  lift(wheel: number): void
  readonly stamped: number
}

let layer: RubberLayer | null = null
let now = 0

export const tireRubberFeature: TireRubberFeature = {
  id: 'tireRubber',
  get stamped() { return layer?.stamped ?? 0 },
  init(init: TireRubberInit) { layer = createRubberLayer(init.stamp) },
  onTick(_dt: number, frame: EngineFrame) {
    now = frame.now
    // On foot nothing slides: the next drive starts its marks afresh.
    if (!frame.driving) layer?.clear()
  },
  lay(wheel, at, slip) { layer?.lay(wheel, at, slip, now) },
  lift(wheel) { layer?.lift(wheel) },
  destroy() { layer = null },
}
