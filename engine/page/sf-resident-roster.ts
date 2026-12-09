const RESIDENT_SLUG = /^resident-(0[1-9]|1[0-5])-[a-z0-9-]+$/
const RESIDENT_COUNT = 15

export const SF_SPECIALIST_SKINS = {
  patrol: 'npc-s01-sfpd-patrol',
  pursuit: 'npc-s02-sfpd-motorcycle',
  courier: 'npc-s03-doorsmash-rider',
  barista: 'npc-s04-coffee-barista',
  chef: 'npc-s05-street-chef',
  clerk: 'npc-s06-bodega-clerk',
} as const

/** The San Francisco player's own packed character (#1059): equipped by default where the release ships it. */
export const SF_PLAYER_SKIN = 'style-c'

export type SfSpecialistSkin = typeof SF_SPECIALIST_SKINS[keyof typeof SF_SPECIALIST_SKINS]

const specialistSlugs = new Set<string>(Object.values(SF_SPECIALIST_SKINS))
const isSpecialist = (slug: string): slug is SfSpecialistSkin => specialistSlugs.has(slug)

/** Packed names in a stable order, used for the streets and for named roles. */
export function sfPackedRoster(manifest: unknown): { residents: string[]; specialists: SfSpecialistSkin[] } {
  if (!manifest || typeof manifest !== 'object' || !('characters' in manifest) || !Array.isArray(manifest.characters)) {
    return { residents: [], specialists: [] }
  }
  const slugs = new Set<string>()
  for (const item of manifest.characters as unknown[]) {
    if (item && typeof item === 'object' && 'name' in item && 'file' in item &&
      typeof item.name === 'string' && item.file === `${item.name}.chr`) {
      slugs.add(item.name)
    }
  }
  const names = [...slugs].sort()
  return { residents: names.filter(slug => RESIDENT_SLUG.test(slug)), specialists: names.filter(isSpecialist) }
}

/** The first San Francisco roster has one packed character for each of the 15 turnaround sheets. */
export function sfResidentRosterComplete(slugs: readonly string[]): boolean {
  if (slugs.length !== RESIDENT_COUNT) return false
  const ids = slugs.map(slug => RESIDENT_SLUG.exec(slug)?.[1])
  return !ids.includes(undefined) && new Set(ids).size === RESIDENT_COUNT
}
