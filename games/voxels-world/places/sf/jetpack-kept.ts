// Whether the jetpack is the player's (#2451): found once, kept for good with the rest of the save (`village.sf.jetpack`).
import { save } from '../../../../engine/page/save.ts'

const KEY = 'village.sf.jetpack'

/** When it was found (ISO), or null. An unreadable save is one without it. */
export const jetpackFound = (): string | null => { try { return save.prefs.getItem(KEY) || null } catch { return null } }
/** It is the player's from now on. */
export const keepJetpack = (at = new Date()): void => { try { save.prefs.setItem(KEY, at.toISOString()) } catch { /* not kept: theirs for this visit */ } }

/** The search for it: minutes played without it, and what Mack has said (0 nothing, 1 the hint, 2 where it is). */
const HUNT = 'village.sf.jetpack.hunt'
export interface Hunt { minutes: number; told: 0 | 1 | 2 }
export function hunt(): Hunt {
  try {
    const { minutes, told } = JSON.parse(save.prefs.getItem(HUNT) || '{}') as Partial<Hunt>
    return { minutes: Number.isFinite(minutes) && minutes! > 0 ? minutes! : 0, told: told === 1 || told === 2 ? told : 0 }
  } catch { return { minutes: 0, told: 0 } }
}
export const keepHunt = (h: Hunt): void => { try { save.prefs.setItem(HUNT, JSON.stringify({ minutes: Math.round(h.minutes * 10) / 10, told: h.told })) } catch { /* counted again next visit */ } }

/**
 * What the fly key does on foot in the city. `?noclip=1`: the eye goes through anything, as it did before (checks, the
 * studio, a film). `?jetpack=1`: it is in hand without being found, and that is not kept.
 */
export const liftOf = (query: URLSearchParams): 'free' | 'jet' | null =>
  query.get('noclip') === '1' ? 'free' : query.get('jetpack') === '1' || jetpackFound() ? 'jet' : null
