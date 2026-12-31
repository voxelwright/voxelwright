// What the player has earned for good, by name (#2450): a weapon the wheel offers from then on (weapon-roster.ts
// `EARNED`). It is kept in this browser's save, so it is there on every visit and in every world the player joins, and
// two tabs' lists come together: nothing earned is ever lost to an older tab.
import { save, type PrefStorage } from './save.ts'

export const UNLOCKS_KEY = 'vw.unlocks.v1' as const
type Prefs = Pick<PrefStorage, 'getItem' | 'setItem' | 'reconcile'>
/** More names than there are things to earn, and longer than any of them: a damaged save is not read as a list. */
const MOST = 200, LONGEST = 60

/** A saved list of names, each once; what is damaged is none. */
export function readNames(raw: string | null, most = MOST, longest = LONGEST): string[] {
  if (!raw || raw.length > most * (longest + 3) + 100) return []
  let data: unknown
  try { data = JSON.parse(raw) } catch { return [] }
  if (!Array.isArray(data)) return []
  return [...new Set(data.filter((n): n is string => typeof n === 'string' && n.length > 0 && n.length <= longest))].slice(0, most)
}
/** Two tabs' lists as one: what either has. */
export const joinNames = (most = MOST) => (older: string, newer: string): string => JSON.stringify([...new Set([...readNames(older, most), ...readNames(newer, most)])])

const heard = new Set<(name: string) => void>()
const union = joinNames()

export function unlocked(name: string, prefs: Prefs = save.prefs): boolean {
  return readNames(prefs.getItem(UNLOCKS_KEY)).includes(name)
}

/** Keeps `name` as earned. False if it was already. */
export function unlock(name: string, prefs: Prefs = save.prefs): boolean {
  prefs.reconcile?.(UNLOCKS_KEY, union)
  const had = readNames(prefs.getItem(UNLOCKS_KEY))
  if (had.includes(name)) return false
  prefs.setItem(UNLOCKS_KEY, JSON.stringify([...had, name]))
  for (const fn of heard) fn(name)
  return true
}

/** Called with each thing earned from now on, on this page. Returns the way to stop. */
export function onUnlock(fn: (name: string) => void): () => void {
  heard.add(fn)
  return () => { heard.delete(fn) }
}
