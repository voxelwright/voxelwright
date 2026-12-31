// Which body this player wears (#2447): the one answer the page, a shared world and the chooser all read. A player picks
// it where they type their name, or in Settings; Mack's ID (driver.ts) is where it comes from until they do.
import { FACES } from './driver.ts'
import { save, type Save } from './save.ts'
import { SF_PLAYER_SKIN } from './sf-resident-roster.ts'

export interface Skin { readonly slug: string; /** What it is called in a list. */ readonly name: string }
const named = (slug: string): string => {
  if (slug === SF_PLAYER_SKIN) return 'Local legend'
  const words = slug.replace(/^resident-\d+-/, '').replace('fidi', 'FiDi').replace('muni', 'Muni').replace('pier39', 'Pier 39').replace(/^ai\b/, 'AI').replaceAll('-', ' ')
  return words.replace('north beach', 'North Beach').replace('ocean beach', 'Ocean Beach').replace('chinatown', 'Chinatown').replace('marina', 'Marina').replace('mission', 'Mission').replace('haight', 'Haight').replace(/^./, (c) => c.toUpperCase())
}
/** The bodies a player may wear, in the order a chooser shows them: every one ships with the realm (`/characters/<slug>.chr`). */
export const SKINS: readonly Skin[] = FACES.map((slug) => ({ slug, name: named(slug) }))
export const isSkin = (v: unknown): v is string => typeof v === 'string' && SKINS.some((s) => s.slug === v)

const KEY = 'village.skin'
/** The body someone of this browser picked, if they ever did and it is still in the game. */
export function chosenSkin(store: Pick<Save, 'prefs'> = save): string | null {
  let chosen: string | null = null
  try { chosen = store.prefs.getItem(KEY) } catch { /* a page that may keep nothing */ }
  return isSkin(chosen) ? chosen : null
}
/** What someone of this browser wears: what they last chose, else the face on their ID, else the first of the list. */
export function skinOf(store: Pick<Save, 'get' | 'prefs'>): string {
  const chosen = chosenSkin(store)
  if (chosen) return chosen
  const id = store.get('driver')?.avatar
  return isSkin(id) ? id : SF_PLAYER_SKIN
}

const heard = new Set<(slug: string) => void>()
export const mySkin = (): string => skinOf(save)
/** Puts on another body. Whoever draws this player, or tells a shared world about them, listens with `onSkin`. */
export function setSkin(slug: string): void {
  if (!isSkin(slug)) throw new Error(`"${slug}" is not a body a player can wear`)
  const was = mySkin()
  // (Kept though it is the one worn already: a face printed on an ID is picked, and what is worn no longer hangs on the ID.)
  if (slug !== chosenSkin()) save.prefs.setItem(KEY, slug)
  if (slug === was) return
  for (const f of heard) f(slug)
}
/** Hears of each change; the answer stops it. */
export const onSkin = (f: (slug: string) => void): (() => void) => { heard.add(f); return () => { heard.delete(f) } }
