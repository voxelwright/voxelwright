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
export const SF_PLAYER_SKIN = 'player-one'

/** Shipped animated backup rig preloaded and pinned so recovery during play never leaves the player invisible (#3286). */
export const SF_BACKUP_PLAYER_SKIN = 'style-c'

/** Resolves the pinned animated backup character slug for a given primary player skin (#3286). */
export function backupAvatarFor(primarySlug: string): string {
  return primarySlug === SF_PLAYER_SKIN ? SF_BACKUP_PLAYER_SKIN : SF_PLAYER_SKIN
}

/** Shipped rigged fallback roster if `/characters/manifest.json` fails or a secondary pass (e.g. portal) needs lightweight skinned NPCs (#3252). */
export const FALLBACK_RESIDENT_ROSTER: readonly string[] = [SF_BACKUP_PLAYER_SKIN, SF_PLAYER_SKIN]

export type SfSpecialistSkin = typeof SF_SPECIALIST_SKINS[keyof typeof SF_SPECIALIST_SKINS]

/**
 * Packs that lend clips to the city's people (#1059), in the order they are asked: the player's (combat, lying,
 * driving), the courier's (phone) and the first resident's (sitting). A rule may name any of their clips (#1968), so the
 * page and the world's process both take the list from here.
 */
export function sfDonorSkins(residents: readonly string[], specialists: { has(slug: SfSpecialistSkin): boolean }): string[] {
  return [SF_PLAYER_SKIN, ...(specialists.has(SF_SPECIALIST_SKINS.courier) ? [SF_SPECIALIST_SKINS.courier] : []), ...residents.slice(0, 1)]
}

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

const COFFEE_VENUE_CATEGORIES = new Set([
  'coffee', 'cafe', 'coffee_shop', 'espresso', 'tea', 'tea_room', 'roastery',
])
const BAKERY_VENUE_CATEGORIES = new Set([
  'bakery', 'patisserie', 'bagel', 'donut',
])
const BODEGA_GROCERY_CATEGORIES = new Set([
  'supermarket', 'grocery', 'corner_store', 'market', 'bodega', 'convenience', 'convenience_store', 'mini_mart',
])
const RETAIL_VENUE_CATEGORIES = new Set([
  ...BODEGA_GROCERY_CATEGORIES,
  'retail', 'books', 'bookstore', 'florist', 'pharmacy', 'hardware', 'boutique', 'salon', 'service', 'bank',
  'urgent_care', 'dry_clean', 'department_store',
])
const RETAIL_ARCHETYPES = new Set([
  'sf_corner_bodega', 'sf_retail_shop', 'organic_market', 'neighborhood_grocer', 'bright_megamart', 'city_supermarket',
])

/** True for coffee shops, cafes, espresso bars, and tea houses staffed by baristas. */
export function isCoffeeVenueCategory(category: string): boolean {
  return COFFEE_VENUE_CATEGORIES.has((category || '').trim().toLowerCase())
}

/** True for bakeries and patisseries. */
export function isBakeryVenueCategory(category: string): boolean {
  return BAKERY_VENUE_CATEGORIES.has((category || '').trim().toLowerCase())
}

/** True for bodegas, groceries, supermarkets, and retail stores staffed by retail clerks. */
export function isRetailVenueCategory(category: string): boolean {
  return RETAIL_VENUE_CATEGORIES.has((category || '').trim().toLowerCase())
}

/** Picks the contextual specialist pack for a counter/store worker by venue category, archetype, and NPC id. */
export function sfSpecialistForVenueWorker(category: string, archetype?: string, npcId?: string): SfSpecialistSkin {
  const cat = (category || '').trim().toLowerCase()
  const arch = (archetype || '').trim().toLowerCase()
  const id = (npcId || '').trim().toLowerCase()

  if (COFFEE_VENUE_CATEGORIES.has(cat)) return SF_SPECIALIST_SKINS.barista
  if (BAKERY_VENUE_CATEGORIES.has(cat)) {
    return id === 'worker-cook' ? SF_SPECIALIST_SKINS.chef : SF_SPECIALIST_SKINS.barista
  }
  if (RETAIL_VENUE_CATEGORIES.has(cat) || RETAIL_ARCHETYPES.has(arch) || id === 'worker-cashier' || id === 'worker-stock') {
    return SF_SPECIALIST_SKINS.clerk
  }
  if (id === 'worker-cook') return SF_SPECIALIST_SKINS.chef
  return SF_SPECIALIST_SKINS.chef
}

/** Resolves either a contextual specialist skin or street-resident flag for an interior/storefront NPC placement. */
export function sfRoleForInteriorNpc(
  npc: { id?: string; role: string },
  category: string,
  archetype?: string,
): { sfSpecialist?: SfSpecialistSkin; sfResident?: true } {
  if (npc.role === 'worker') {
    return { sfSpecialist: sfSpecialistForVenueWorker(category, archetype, npc.id) }
  }
  if (npc.role === 'delivery_driver') {
    return { sfSpecialist: SF_SPECIALIST_SKINS.courier }
  }
  return { sfResident: true }
}
