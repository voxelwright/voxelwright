// The drill (#2540): one press takes a ball of the ground pointed at, whatever bed it is in, down to the bedrock. The
// core says what the ball empties and gives (core/src/subsurface.rs); this asks it, and keeps what was dug.
import type { CoreSubset } from './core-abi.d.ts'
import { rows, type Edit } from './edits.ts'
import { boxOf } from './build-tools.ts'

/** How wide the bit is, in cells: 1.6 m across. */
export const DRILL_RADIUS = 8
/** How far the arm reaches, in cells. */
export const DRILL_REACH = 60

/** What the ground gives, in the order the core counts it (`ResourceKind`). */
export const RESOURCES = ['asphalt rubble', 'gravel', 'clay', 'sandstone', 'scrap brick', 'mineral ore'] as const
export type Resource = (typeof RESOURCES)[number]
export type Haul = Record<Resource, number>

/** Optional: a page rolled back to an older core has none of it, and then nothing is dug. */
export type DigCore = CoreSubset<never, 'world_dig_sphere' | 'dig_runs_words' | 'dig_yield_words'>
type Vec3 = readonly [number, number, number]

const none = (): Haul => Object.fromEntries(RESOURCES.map((r) => [r, 0])) as Haul

/** What digging a ball at `at` empties and gives, or null where there is nothing to dig. Changes nothing. */
export function digAt(core: DigCore, at: Vec3, radius = DRILL_RADIUS): { edit: Edit; haul: Haul } | null {
  const n = core.world_dig_sphere?.(at[0], at[1], at[2], radius)
  if (!n || !core.dig_runs_words || !core.dig_yield_words) return null
  // The memory may have moved while it was asked: it is read only now.
  const runsAt = core.dig_runs_words(), givenAt = core.dig_yield_words(), { buffer } = core.memory
  const runs = new Int32Array(buffer, runsAt, n * 5).slice()
  const given = new Uint32Array(buffer, givenAt, RESOURCES.length)
  const haul = none()
  RESOURCES.forEach((r, i) => { haul[r] = given[i] })
  // A cell more each way, so a sector that only shares a wall with the hole is made again too.
  const b = boxOf(runs)
  return { edit: rows(runs, [b[0] - 1, b[1] - 1, b[2] - 1, b[3] + 1, b[4] + 1, b[5] + 1]), haul }
}

/** What one press gave and what there is of it now, the most first: "+812 gravel (1,624)". */
const told = (haul: Haul, tally: Haul): string =>
  RESOURCES.filter((r) => haul[r]).sort((a, b) => haul[b] - haul[a]).slice(0, 3)
    .map((r) => `+${haul[r]} ${r} (${tally[r].toLocaleString('en-US')})`).join(', ') || 'Nothing worth keeping'

export interface Drill {
  /** Digs where a look from `eye` along `forward` met something `t` cells off. Null: out of reach, or nothing to dig. */
  dig(eye: Vec3, forward: Vec3, t: number): { at: [number, number, number]; haul: Haul; gave: string } | null
  /** All that was dug since the page opened, in cells. */
  readonly tally: Readonly<Haul>
}

/** `core` is asked for each time, for a new build may take its place. `make` puts an edit in the world for everyone. */
export function drill(core: () => DigCore, make: (edit: Edit, at: [number, number, number]) => void): Drill {
  const tally = none()
  return {
    tally,
    dig(eye, forward, t) {
      if (!(t <= DRILL_REACH)) return null
      // The middle a little inside the face, so the bit bites and does not graze.
      const at = eye.map((e, a) => Math.round(e + forward[a] * (t + DRILL_RADIUS * 0.3))) as [number, number, number]
      const dug = digAt(core(), at)
      if (!dug) return null
      make(dug.edit, at)
      for (const r of RESOURCES) tally[r] += dug.haul[r]
      return { at, haul: dug.haul, gave: told(dug.haul, tally) }
    },
  }
}
