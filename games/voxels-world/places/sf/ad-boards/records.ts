// Which AI billboards the player has taken down (#2450): the ids of the boards, kept in this browser's save. A board
// counts once, ever: the world is whole again on the next visit, and a board that was counted stands there vacant
// (vacant.ts), so the tally only goes up. Two tabs' tallies come together.
import { save, type PrefStorage } from '../../../../../engine/page/save.ts'
import { joinNames, readNames } from '../../../../../engine/page/unlocks.ts'

export const AD_BOARDS_KEY = 'vw.ad-boards.v1' as const
/** Room for every id there has ever been: one no longer in the city stays in the save, and is not in the tally. */
const MOST = 600
const union = joinNames(MOST)

export interface AdTally {
  /** Whether a board has been counted. */
  has(id: string): boolean
  /** Counts a board. False if it had been. */
  add(id: string): boolean
  /** How many of the city's boards are counted, and how many there are. */
  readonly down: number
  readonly total: number
}

export function adTally(ids: readonly string[], prefs: Pick<PrefStorage, 'getItem' | 'setItem' | 'reconcile'> = save.prefs): AdTally {
  prefs.reconcile?.(AD_BOARDS_KEY, union)
  let raw: string | null | undefined, counted = new Set<string>()
  // (Read again when it changed: another tab may have added to it.)
  const now = () => {
    const latest = prefs.getItem(AD_BOARDS_KEY)
    if (latest !== raw) { raw = latest; counted = new Set(readNames(latest, MOST)) }
    return counted
  }
  return {
    has: (id) => now().has(id),
    add(id) {
      if (now().has(id)) return false
      counted.add(id)
      prefs.setItem(AD_BOARDS_KEY, raw = JSON.stringify([...counted]))
      return true
    },
    get down() { const at = now(); return ids.reduce((n, id) => n + (at.has(id) ? 1 : 0), 0) },
    get total() { return ids.length },
  }
}
