import type { Floor, PreparedImpact } from '../../../../../engine/page/paged-effects.ts'

/** The longest a blast waits (ms) for the world worker's samples before it is shown without them. */
const IMPACT_SHOWN_MS = 100

export interface ImpactReveal {
  /** Shows the blast, unless it has been shown. */
  show(kind: number, prepared?: PreparedImpact): void
  /** The crater was refused: a blast not yet shown never is. */
  cancel(): void
  readonly shown: boolean
}

/**
 * Shows one blast once: with the world worker's samples if they come in time, else with the page's own. Falling
 * debris can fill the worker's queue, and a blast nobody sees looks like one that never went off (#2443).
 * `sample` says what was struck, or null when the blast belongs to a world that is gone.
 */
export function impactReveal(reveal: ImpactReveal['show'], sample: () => number | null): ImpactReveal {
  let shown = false
  const show: ImpactReveal['show'] = (kind, prepared) => {
    clearTimeout(late)
    if (shown) return
    shown = true
    reveal(kind, prepared)
  }
  const late = setTimeout(() => {
    const kind = sample()
    if (kind !== null) show(kind)
  }, IMPACT_SHOWN_MS)
  return { show, cancel: () => clearTimeout(late), get shown() { return shown } }
}

/** The rubble floor a blast at `at` lays its pieces on: the one `spawnBurst` makes (avbd-rubble.ts) and the worker samples (paged-effects.ts). */
export const impactFloor = (at: readonly [number, number, number]): Floor =>
  ({ x: Math.round(at[0]) - 128, z: Math.round(at[2]) - 128, from: Math.round(at[1]) + 8 })
