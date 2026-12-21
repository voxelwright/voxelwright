import { detachedWheelVisiblePartRangesInto, type DetachedWheelVisibleSpan } from '../vehicle-damage-wheels.ts'
import { SCULPTED_PART_ID } from '../sculpted-car-decode.ts'

export function detachedWheelSpansForCorner(
  ranges: readonly { readonly partId: number; readonly first: number; readonly count: number }[],
  cornerIdx: number,
  shredded: boolean,
  out: DetachedWheelVisibleSpan[],
): number {
  const rawCount = detachedWheelVisiblePartRangesInto(ranges, cornerIdx, out)
  if (!shredded || rawCount === 0) return rawCount
  // Shredded detached wheel hides rubber `TIRE_<C>` while keeping alloy `WHEEL_<C>` forged rim visible.
  const wheelPartId = SCULPTED_PART_ID.WHEEL_FL + cornerIdx
  let written = 0
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]
    if (r.count <= 0 || r.partId !== wheelPartId) continue
    if (written > 0) {
      const prev = out[written - 1]
      if (prev.first + prev.count === r.first) {
        prev.count += r.count
        continue
      }
    }
    if (written < out.length) {
      out[written].first = r.first
      out[written].count = r.count
    } else {
      out.push({ first: r.first, count: r.count })
    }
    written++
  }
  return written
}
