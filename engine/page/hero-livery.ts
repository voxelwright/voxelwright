// A hero vehicle's livery (#584): what `record.heroLivery` may say, how it is validated, and how it packs into the
// hero instance's `parts` words that hero-mesh.ts's shader reads. No GPU code, so the page's vehicle parsing and Node
// tests import it on their own.
import { MAX_HERO_PART_ID } from './hero-limits.mjs'

type V4 = readonly [number, number, number, number]

/**
 * Instance `parts.y` (#584 livery): the low 16 bits are the parts painted in the livery's second colour, then whether
 * the livery is on, whether the plates are blank, the lamp signature in bits 18-23 (`packLamps`), and the grille style
 * in bits 24–27 and an empty registration mount in bit 28. `parts.z` and `parts.w` hold the roof and door boxes (`packLiveryBox`).
 */
export const LIVERY_ON = 1 << 16
export const LIVERY_BLANK_PLATES = 1 << 17
export const LIVERY_GRILLE_SHIFT = 24
export const LIVERY_BARE_MOUNTS = 1 << 28
export const LIVERY_GRILLE = { own: 0, honeycomb: 1 } as const
/** The livery's second colour: the hero's own default white. */
export const LIVERY_SECONDARY: V4 = [.80,.81,.82,1]

/**
 * A hero's livery (#584, `record.heroLivery`, its cut spec's `livery`): the primary paint, the parts painted in the
 * second colour (`LIVERY_SECONDARY`), roof and door boxes [x0, x1, y0, y1] in whole fine rest cells 0..255 (the door
 * box stands in for the door parts on the coarse one-part skin), the grille style, blank plates, and the bolt-on parts
 * (light bar, strobes) shown only while it is on.
 */
export interface HeroLivery {
  /** The paint variant that wears it (`record.variants[].name`); every other paint is plain. */
  readonly variant: string
  readonly primary: readonly [number, number, number]
  readonly secondaryParts: number
  readonly roof?: readonly [number, number, number, number]
  readonly doors?: readonly [number, number, number, number]
  readonly grille: keyof typeof LIVERY_GRILLE
  readonly blankPlates: boolean
  /** Instance-only. The street fleet keeps its normal registration. */
  readonly bareMounts?: boolean
  readonly equipmentParts: number
}

const packLiveryBox = (box: HeroLivery['roof']) => box ? (box[0] | box[1] << 8 | box[2] << 16 | box[3] << 24) >>> 0 : 0

/** An instance's `parts` words: the part mask, then the livery (`LIVERY_ON` and its boxes only while it is on). */
export function packLivery(partMask: number, livery: HeroLivery | undefined, on = false): [number, number, number, number] {
  if (!livery) return [partMask >>> 0, 0, 0, 0]
  const plates = livery.bareMounts ? LIVERY_BLANK_PLATES | LIVERY_BARE_MOUNTS : livery.blankPlates ? LIVERY_BLANK_PLATES : 0
  const style = plates | LIVERY_GRILLE[livery.grille] << LIVERY_GRILLE_SHIFT
  return on
    ? [partMask >>> 0, ((livery.secondaryParts & 0xffff) | LIVERY_ON | style) >>> 0, packLiveryBox(livery.roof), packLiveryBox(livery.doors)]
    : [partMask >>> 0, style >>> 0, 0, 0]
}

/** Validates `record.heroLivery` as the bake writes it (sf/hero-bake.mjs), or throws naming `url`. */
export function parseHeroLivery(raw: unknown, url: string): HeroLivery | undefined {
  if (raw === undefined) return undefined
  const fail = (why: string) => new Error(`Invalid heroLivery for ${url}: ${why}`)
  if (!raw || typeof raw !== 'object') throw fail('not an object')
  const { variant, primary, secondaryParts, roof, doors, grille, blankPlates, equipmentParts } = raw as Record<string, unknown>
  if (typeof variant !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(variant)) throw fail('variant')
  if (!Array.isArray(primary) || primary.length !== 3 || !primary.every(v => typeof v === 'number' && v >= 0 && v <= 1)) throw fail('primary')
  const bits = (list: unknown, max: number, what: string) => {
    if (list === undefined) return 0
    if (!Array.isArray(list) || !list.every(p => Number.isInteger(p) && p >= 0 && p <= max)) throw fail(what)
    return list.reduce((mask: number, p: number) => (mask | 1 << p) >>> 0, 0)
  }
  const box = (b: unknown, what: string) => {
    if (b === undefined) return undefined
    if (!Array.isArray(b) || b.length !== 4 || !b.every(v => Number.isInteger(v) && v >= 0 && v <= 255) || b[1] <= b[0] || b[3] <= b[2]) throw fail(what)
    return [b[0], b[1], b[2], b[3]] as const
  }
  const style = grille ?? 'own'
  if (typeof style !== 'string' || !Object.hasOwn(LIVERY_GRILLE, style)) throw fail('grille')
  if (blankPlates !== undefined && typeof blankPlates !== 'boolean') throw fail('blankPlates')
  const roofBox = box(roof, 'roof'), doorBox = box(doors, 'doors')
  return {
    variant,
    primary: [primary[0], primary[1], primary[2]],
    secondaryParts: bits(secondaryParts, 15, 'secondaryParts'),
    ...(roofBox ? { roof: roofBox } : {}),
    ...(doorBox ? { doors: doorBox } : {}),
    grille: style as HeroLivery['grille'],
    blankPlates: blankPlates === true,
    equipmentParts: bits(equipmentParts, MAX_HERO_PART_ID, 'equipmentParts'),
  }
}

/**
 * The lamp signature hero-mesh.ts draws in a car's lenses (#584, `record.heroLamps`, its registry entry's `lamps`,
 * sf/hero-vehicles.mjs `HERO_LAMP_STYLES`). Packed into `parts.y` bits 18-23 so that all zero is the look every hero
 * drew before cars carried one (blade headlamps, amber brow, amber side lenses, pincer tail lamps): a record baked
 * before `heroLamps` keeps it.
 */
export interface HeroLamps {
  readonly head: keyof typeof LAMP_HEAD
  readonly brow: boolean
  readonly aux: 'white' | 'amber'
  readonly tail: keyof typeof LAMP_TAIL
}
export const LAMP_HEAD_SHIFT = 18
export const LAMP_HEAD = { blade: 0, ring: 1, strip: 2 } as const
export const LAMP_NO_BROW = 1 << 20
export const LAMP_AUX_WHITE = 1 << 21
export const LAMP_TAIL_SHIFT = 22
export const LAMP_TAIL = { pincer: 0, rings: 1, bar: 2 } as const

/** `parts.y` bits for `lamps`; none (a record baked before lamp signatures) is 0, the old look. */
export function packLamps(lamps: HeroLamps | undefined): number {
  if (!lamps) return 0
  return (LAMP_HEAD[lamps.head] << LAMP_HEAD_SHIFT | (lamps.brow ? 0 : LAMP_NO_BROW) | (lamps.aux === 'white' ? LAMP_AUX_WHITE : 0)
    | LAMP_TAIL[lamps.tail] << LAMP_TAIL_SHIFT) >>> 0
}

/** Validates `record.heroLamps` as the bake writes it (sf/hero-bake.mjs), or throws naming `url`. */
export function parseHeroLamps(raw: unknown, url: string): HeroLamps | undefined {
  if (raw === undefined) return undefined
  const fail = (why: string) => new Error(`Invalid heroLamps for ${url}: ${why}`)
  if (!raw || typeof raw !== 'object') throw fail('not an object')
  const { head, brow, aux, tail } = raw as Record<string, unknown>
  if (typeof head !== 'string' || !Object.hasOwn(LAMP_HEAD, head)) throw fail('head')
  if (typeof brow !== 'boolean') throw fail('brow')
  if (aux !== 'white' && aux !== 'amber') throw fail('aux')
  if (typeof tail !== 'string' || !Object.hasOwn(LAMP_TAIL, tail)) throw fail('tail')
  return { head: head as HeroLamps['head'], brow, aux, tail: tail as HeroLamps['tail'] }
}
