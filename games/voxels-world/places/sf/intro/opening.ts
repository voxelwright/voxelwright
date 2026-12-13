// The opening owns the start only for a new solo game or an explicit replay.
// A visit from an older build without an intro record is a returning player too.
import type { IntroRecord } from '../../../../../engine/page/save.ts'

// Just under seven degrees above the horizon. Keep the same sun through
// the handoff so the street outside the workshop does not jump to noon.
export const BAY_DAWN_HOUR = 6.48

export function startOpening(query: URLSearchParams, saved: IntroRecord | null | undefined, returning: boolean, publicGame: boolean): boolean {
  if (query.get('delivery') === '1' || query.has('shared') || query.has('join') || query.has('lobbies') || query.has('scenario')) return false
  if (query.has('intro')) return query.get('intro') === '1'
  if (query.has('at') || query.has('ll') || query.has('first') || query.has('arrival') || query.has('boards') || query.has('studio') || query.has('headless')) return false
  if (saved ? saved.state !== 'unseen' : returning) return false
  return publicGame || !query.size || query.get('newGame') === '1'
}

/** The old highway is retained for the long-distance driving checks only. */
export const highwayTest = (q: URLSearchParams) => q.get('route') === '101'

export function afterOpening(href: string): string {
  const url = new URL(href)
  for (const key of ['intro', 'newGame', 'from', 'handover', 'police', 'route']) url.searchParams.delete(key)
  return url.toString()
}
