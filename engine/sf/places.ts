// Compiles San Francisco's neighborhood storefronts & civic plazas (`bay/places.json`) and
// map POIs (`bay/map.bin` additions) from:
//   1. `sf/places-raw.json.br` (open-data extract: Overture Maps Places + OpenStreetMap + DataSF)
//   2. `sf/brands.json`        (user-editable GTA-style parody brand names, sign themes & per-place overrides)
//   3. `sf/plazas.json`        (user-editable neighborhood town square & plaza archetypes / hero profiles)
//
// Editing `sf/brands.json` or `sf/plazas.json` and running `node engine/sf/build.ts` (or deploy)
// deterministically regenerates every storefront signboard, blade sign, plaza kit, and map POI label.
//
//   node engine/sf/places.ts [--out dist-sf/bay/places.json]
import { settleSlots } from '../page/sign-slots.ts'
import { tradeOf } from '../page/cabinet-signs.ts'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'
import type { PlacesPayload, RawPlaza, RawShop } from '../page/places-data.ts'
import type { SignStyle } from '../page/storefront-signs.ts'
import type { CityLandmark } from './landmark-tiles.ts'
import type { MapPlace } from './map.ts'
import type { Box } from './place-rules.ts'

/** What a shop's front has besides its name: its blade sign and what stands before it. */
interface Fittings { blade?: boolean; prop?: string }
/** A trade in brands.json: the look its shops have where nothing else says, and the small line under their names. */
export interface TradeRule extends Fittings, Partial<SignStyle> { label?: string }
/** What a rule of brands.json puts on a shop it finds. */
interface Rebrand extends Fittings { short?: string; tagline?: string; category?: string; style?: Partial<SignStyle> }
/** A chain in brands.json: the names it is known by and the parody that stands in for it. */
export interface BrandRule extends Rebrand { id: string; match?: string[]; parody: string }
/** One place in brands.json: found by its name, its address or where it is, whichever are given. */
export interface PlaceOverride extends Rebrand {
  id?: string
  match?: string
  address?: string
  lat?: number
  lon?: number
  radiusM?: number
  name?: string
  parody?: string
}
/** sf/brands.json. */
export interface BrandsConfig {
  policy?: { parodyBigChains?: boolean; keepIndependentNames?: boolean }
  brands?: BrandRule[]
  overrides?: PlaceOverride[]
  categories?: Record<string, TradeRule>
}
/** A place to find a rule for, by the extract's short names or by long ones. */
export interface Poi { n?: string; name?: string; b?: string; brand?: string; a?: string; addr?: string; c?: string; cat?: string; x?: number; z?: number }
/** What the rules make of a place. `parodyOf` is its real name where the sign has another. */
export interface ResolvedPlace {
  name: string
  short: string
  tagline: string
  category: string
  brandId: string | null
  parodyOf: string | null
  style: SignStyle
  blade: boolean
  prop: string
}

/** What stands in a plaza, by plazas.json. */
export interface PlazaKit {
  pavilion?: boolean
  archway?: boolean
  stringLights?: boolean
  deckPaving?: boolean
  marketStalls?: number
  picnicTables?: number
  planters?: number
  bollards?: boolean
  littleLibrary?: boolean
  fountain?: boolean
  crowd?: number
  performer?: boolean
  accent?: string
  signBg?: string
  signInk?: string
}
/** A plaza plazas.json tells of by name: its kit is its archetype's but for what it says itself. */
export interface HeroPlaza extends PlazaKit {
  id: string
  match?: string
  title: string
  subtitle?: string
  neighborhood?: string
  archetype?: string
  lat: number
  lon: number
  mapFeatured?: boolean
}
/** sf/plazas.json. */
export interface PlazasConfig { archetypes?: Record<string, PlazaKit>; heroes?: HeroPlaza[] }
/** A named plaza where it is in the world (metres), and whether one of the extract's was found for it. */
type PlacedHero = HeroPlaza & { norm: string; hx: number; hz: number; matched: boolean }

/** A shop in the extract: its name, trade, where its front is and which way it looks (metres), how wide the front and its wall are, and its street. */
export interface ShopExtract {
  n: string; c: string
  x: number; z: number; nx: number; nz: number
  w: number; sw: number; h: number
  /** Its brand, its address, and its street where it has no address. */
  b?: string; a?: string; st?: string
  /** It has tables outside. */
  out?: number
}
/** A plaza in the extract. The fields are those of the page's own record (page/places-data.ts); `st` and `h` are its street and its neighbourhood. */
export interface PlazaExtract extends Pick<RawPlaza, 'n' | 'x' | 'z' | 'ex' | 'ez' | 'nx' | 'nz' | 'lu' | 'lv' | 'a' | 'p' | 'k' | 'bn' | 'bk' | 'fn' | 'wt' | 'mk'> { t?: string; st?: string; h?: string }
/** sf/places-raw.json.br. */
export interface PlacesExtract { version: number; frame: string; sources: Record<string, unknown>; shops: ShopExtract[]; plazas: PlazaExtract[] }

/** The ground a landmark takes: its middle, the way it looks (a unit vector) and its box in its own axes, metres. */
export interface HeroBox { name: string; sort: number; hx: number; hz: number; ax: number; az: number; r: Box }

/** The files buildPlaces reads: the committed ones where not said. */
export interface PlacesSources { rawPath?: string; brandsPath?: string; plazasPath?: string; heroesPath?: string }
/** `bay/places.json` as an object and as bytes, what of it goes on the map, and how much there is of each. */
export interface BuiltPlaces {
  data: PlacesPayload & { sources: Record<string, unknown>; plazas: (RawPlaza & { mapFeatured: number })[] }
  bytes: Buffer<ArrayBuffer>
  mapPlaces: MapPlace[]
  stats: {
    shops: number
    parodyShops: number
    parodyBrandsMatched: number
    plazas: number
    benches: number
    mapPlaces: number
    skippedHeroShops: number
    skippedTransitShops: number
    skippedHeroPlazas: number
    bytes: number
  }
  summary: string
}

const HERE = dirname(fileURLToPath(import.meta.url))

export const DEFAULT_RAW = join(HERE, 'places-raw.json.br')
export const DEFAULT_BRANDS = join(HERE, 'brands.json')
export const DEFAULT_PLAZAS = join(HERE, 'plazas.json')
export const DEFAULT_HEROES = join(HERE, 'heroes.json')

/** Horizontal footprints [u0, w0, u1, w1] in metres matching non-bridge landmarks in `engine/core/src/heroes.rs`.
 * Elevated bridge spans (2 Golden Gate, 4 Bay Bridge) are omitted so real waterfront shops below them stay intact. */
const HERO_FOOTPRINTS: Record<number, Box> = {
  1: [-34, -34, 34, 34],       // Salesforce Tower
  3: [-29, -29, 29, 29],       // Transamerica Pyramid
  5: [-104, -29, 103, 33],     // Ferry Building
  7: [-40, -40, 40, 40],       // Sutro Tower
  8: [-66, -57.3, 66, 57.3],   // City Hall
  9: [-38, -114, 54, 109],     // Palace of Fine Arts
  10: [-54, -34, 54, 34],      // Fort Point
  11: [-81, -66.5, 81, 36.5],  // California Academy of Sciences
  12: [-66, -66, 66, 66],      // Japanese Tea Garden
  13: [-80, -60, 80, 60],      // San Francisco Botanical Garden
  14: [-50, -22, 61, 96],      // Conservatory of Flowers
  15: [-28.5, -11.5, 27, 13],  // Painted Ladies
  16: [-80, -40, 78, 44],      // de Young Museum
  19: [-38, -34, 38, 44],      // OpenAI HQ and Astra plaza
  20: [-72, -88, 74, 88],      // Google Bayfront
  21: [-46, -88, 44, 88],      // Gemini Neon Monument
  22: [-143, -98, 13, 102],    // Anthropic HQ, from the promenade behind the seawall
  23: [-71, -98, 57, 102],     // The Spark
  24: [-6, -9, 6, 7],          // The Saved Seat
}

/** Loads oriented horizontal exclusion boxes for authored ground-level landmarks from `heroes.json` (#60 x #93). */
export function loadHeroExclusions(heroesPath = DEFAULT_HEROES): HeroBox[] {
  if (!heroesPath || !existsSync(heroesPath)) return []
  const list: CityLandmark[] = JSON.parse(readFileSync(heroesPath, 'utf8'))
  const boxes: HeroBox[] = []
  for (const h of list) {
    const r = HERO_FOOTPRINTS[h.sort]
    if (!r || !Array.isArray(h.at) || !Array.isArray(h.toward)) continue
    const [hx, hz] = latLonToWorldM(h.at[0], h.at[1])
    const [tx, tz] = latLonToWorldM(h.toward[0], h.toward[1])
    const len = Math.hypot(tx - hx, tz - hz) || 1
    boxes.push({ name: h.name, sort: h.sort, hx, hz, ax: (tx - hx) / len, az: (tz - hz) / len, r })
  }
  return boxes
}

/** True when world-metre point `(x, z)` lies inside any authored ground-level landmark footprint (padded by `pad` m). */
export function insideHero(boxes: readonly HeroBox[], x: number, z: number, pad = 0): HeroBox | null {
  for (const h of boxes) {
    const dx = x - h.hx, dz = z - h.hz
    const u = dx * h.ax + dz * h.az
    const w = dz * h.ax - dx * h.az
    const [u0, w0, u1, w1] = h.r
    if (u >= u0 - pad && u <= u1 + pad && w >= w0 - pad && w <= w1 + pad) return h
  }
  return null
}

/** Lat/lon -> UTM 10N frame 10n4250 in world metres (matches page/bay.ts `place` / 10). */
export function latLonToWorldM(lat: number, lon: number): [x: number, z: number] {
  const zone = 10, a = 6378137, f = 1 / 298.257223563, n = f / (2 - f), rad = Math.PI / 180
  const A = (a / (1 + n)) * (1 + n ** 2 / 4 + n ** 4 / 64)
  const alpha = [n / 2 - (2 * n ** 2) / 3 + (5 * n ** 3) / 16, (13 * n ** 2) / 48 - (3 * n ** 3) / 5, (61 * n ** 3) / 240]
  const phi = lat * rad, lam = (lon - (zone * 6 - 183)) * rad, e = (2 * Math.sqrt(n)) / (1 + n)
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - e * Math.atanh(e * Math.sin(phi)))
  const xi = Math.atan(t / Math.cos(lam)), eta = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t))
  let east = eta, north = xi
  alpha.forEach((c, j) => {
    east += c * Math.cos(2 * (j + 1) * xi) * Math.sinh(2 * (j + 1) * eta)
    north += c * Math.sin(2 * (j + 1) * xi) * Math.cosh(2 * (j + 1) * eta)
  })
  const E = 0.9996 * A * east, N = 0.9996 * A * north
  return [Math.round(E * 10) / 10, Math.round((4_250_000 - N) * 10) / 10]
}

export function normalizeName(s: string) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

// Legitimate retail/food/drink businesses whose names mention transit words (e.g. "Bus Stop Pizza", "Wok Station",
// "SFSU Station Cafe"). Deliberately omits "market" because SF bus stop names cite Market St ("MUNI Bus Stop - Market & 3rd").
const RETAIL_SHOP_EXEMPT_RE =
  /\b(?:pizza|pizzeria|liquors?|deli|cafe|café|coffee|restaurant|bakery|flowers?|salon|spa|barber(?:s|shop)?|dispensary|tours?|souvenirs?|clothiers?|antiques?|floors?|ebikes?|party shop|t-mobile|valero|chevron|post office|chorus|museum|training|wireless|milk tea|bank|lounge|tavern|grill|kitchen|bistro|pub|taproom|brewery|saloon|bar)\b/i
const TRANSIT_AGENCY_RE =
  /\b(?:sf\s+)?muni\b|\bsfmta\b|\bsan francisco municipal transportation agency\b|\b(?:golden gate transit|samtrans|ac transit|greyhound(?:\s+bus|\s+tickets)?|transbay\s+terminal|salesforce\s+transit\s+center|charter\s+bus\s+rental|(?:mv|intelligent)\s+transportation|gogo\s+charters?)\b/i
const TRANSIT_STOP_STATION_RE =
  /\b(?:bus|metro|transit|light\s+rail|rail|train|subway|streetcar|trolley|tram|cable\s+car|bart|caltrain)\s+(?:stop|station|terminal|center|centre|hub|platform|shelter|shuttle)\b/i
const TRANSIT_SHUTTLE_STOP_RE = /\b(?:(?:google|tech|commuter|employer)\s+shuttle|big\s+bus)\b.*\bstop\b/i
const TRANSIT_OPERATOR_BAR_RE = /\b(?:transportation|charters?)\b/i
const INTERSECTION_NAME_RE = /^(?:\d+(?:st|nd|rd|th)|[a-z]+)\s+(?:&|and)\s+[a-z][a-z0-9\s]*$/i
const INTERSECTION_ADDR_RE = /@|\b(?:st|ave|blvd|dr|rd|way|pl|ct|ln|street|avenue|boulevard)\b\.?\s*(?:&|and)\s+/i

/**
 * True when a raw catalog POI represents a public transit stop, station, terminal, or transit/charter operator
 * rather than a storefront (#3236).
 * Guards compiled `bay/places.json` against historical raw extracts where `"pub"` matched `"public_transportation"`.
 */
export function isTransitStopPoi(poi: Pick<Poi, 'n' | 'name' | 'b' | 'brand' | 'c' | 'cat' | 'a' | 'addr'>): boolean {
  const name = String(poi.n ?? poi.name ?? '').trim()
  const brand = String(poi.b ?? poi.brand ?? '').trim()
  const cat = String(poi.c ?? poi.cat ?? '').trim().toLowerCase()
  const addr = String(poi.a ?? poi.addr ?? '').trim()
  if (!name) return false
  if (RETAIL_SHOP_EXEMPT_RE.test(name)) return false
  const combined = brand ? `${name} ${brand}` : name
  if (TRANSIT_AGENCY_RE.test(combined)) return true
  // Keep bare "Bus Stop" only at 1901 Union St (the real sports bar); filter other bare "Bus Stop" transit POIs (e.g. 1162 Leavenworth St).
  const isUnionBusStopBar = normalizeName(name) === 'bus stop' && /\b1901\s+union\b/i.test(addr)
  if (!isUnionBusStopBar && TRANSIT_STOP_STATION_RE.test(combined)) return true
  if (TRANSIT_SHUTTLE_STOP_RE.test(name)) return true
  if (cat === 'bar') {
    if (TRANSIT_OPERATOR_BAR_RE.test(combined)) return true
    // Unnamed transit stops leaked into "bar" under intersection titles (e.g. "37th & Balboa" @ "Balboa St @ 37th Ave").
    if (INTERSECTION_NAME_RE.test(name) && INTERSECTION_ADDR_RE.test(addr)) return true
  }
  return false
}

/** Word-boundary matcher so short tokens like "gap" or "amc" never accidentally match inside longer words. */
function matchesPattern(haystack: string, pattern: string) {
  const p = normalizeName(pattern)
  if (!p || !haystack) return false
  if (haystack === p) return true
  if (p.length <= 4) return new RegExp(`(?:^| )${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$| )`).test(haystack)
  return haystack.includes(p)
}

/**
 * Compiles matchers once from `brands.json` for fast city-wide storefront resolution.
 * Supports:
 *   - `overrides`: explicit per-place rename/restyle by exact name, address, or nearby coordinates
 *   - `brands`:    GTA-style parody replacement for trademarked big chains
 *   - `categories`: default sign palettes & sidewalk prop kits
 */
export function compileBrandRules(config: BrandsConfig) {
  const policy = {
    parodyBigChains: config?.policy?.parodyBigChains !== false,
    keepIndependentNames: config?.policy?.keepIndependentNames !== false,
  }
  const brands = (config?.brands ?? []).map((b) => ({
    ...b,
    patterns: (b.match ?? []).map(normalizeName).filter(Boolean),
  }))
  const overrides = (config?.overrides ?? []).map((o) => ({
    ...o,
    matchNorm: o.match ? normalizeName(o.match) : '',
    addrNorm: o.address ? normalizeName(o.address) : '',
  }))
  const categories = config?.categories ?? {}

  // The small line under a name is its trade's, as its window and its Chinese word are: no "CORNER MARKET" under a bakery's name.
  const lineOf = (short: string, cat: string, catDef: TradeRule) => (categories[tradeOf(short, cat)] ?? catDef).label ?? ''

  function resolve(poi: Poi): ResolvedPlace {
    const rawName = String(poi.n ?? poi.name ?? '').trim()
    const rawBrand = String(poi.b ?? poi.brand ?? '').trim()
    const rawAddr = String(poi.a ?? poi.addr ?? '').trim()
    let rawCat = String(poi.c ?? poi.cat ?? 'boutique')
    // Fix raw extract misclassification where "barber" matched "bar" substring.
    if (rawCat === 'bar' && /\bbarber/i.test(`${rawName} ${rawBrand}`)) rawCat = 'salon'
    const nameNorm = normalizeName(rawName)
    const brandNorm = normalizeName(rawBrand)
    const addrNorm = normalizeName(rawAddr)

    // 1. Per-place explicit override (highest priority)
    for (const ov of overrides) {
      const nameHit = !ov.matchNorm || matchesPattern(nameNorm, ov.matchNorm)
      const addrHit = !ov.addrNorm || (addrNorm && addrNorm.includes(ov.addrNorm))
      let nearHit = true
      if (typeof ov.lat === 'number' && typeof ov.lon === 'number' && typeof poi.x === 'number' && typeof poi.z === 'number') {
        const [ox, oz] = latLonToWorldM(ov.lat, ov.lon)
        nearHit = Math.hypot(poi.x - ox, poi.z - oz) <= (ov.radiusM ?? 60)
      }
      if ((ov.matchNorm || ov.addrNorm) && nameHit && addrHit && nearHit) {
        const cat = ov.category ?? rawCat
        const catDef: TradeRule = categories[cat] ?? categories.boutique ?? {}
        const name = ov.name ?? ov.parody ?? rawName
        const short = ov.short ?? shortLabel(name)
        return {
          name,
          short,
          tagline: ov.tagline ?? lineOf(short, cat, catDef),
          category: cat,
          brandId: ov.id ?? null,
          parodyOf: name !== rawName ? rawName : null,
          style: {
            bg: ov.style?.bg ?? catDef.bg ?? '#24303c',
            ink: ov.style?.ink ?? catDef.ink ?? '#f8f2e4',
            accent: ov.style?.accent ?? catDef.accent ?? '#e09c48',
            trim: ov.style?.trim ?? catDef.trim ?? '#141b22',
            font: ov.style?.font ?? catDef.font ?? 'clean',
            glow: ov.style?.glow ?? Boolean(catDef.glow),
          },
          blade: ov.blade ?? Boolean(catDef.blade),
          prop: ov.prop ?? (catDef.prop ?? 'none'),
        }
      }
    }

    // 2. Configurable GTA-style big-chain parody rules
    if (policy.parodyBigChains) {
      for (const br of brands) {
        const hit = br.patterns.some((p) =>
          (brandNorm && matchesPattern(brandNorm, p)) || matchesPattern(nameNorm, p),
        )
        if (!hit) continue
        const cat = br.category ?? rawCat
        const catDef: TradeRule = categories[cat] ?? categories.boutique ?? {}
        const short = br.short ?? shortLabel(br.parody)
        return {
          name: br.parody,
          short,
          tagline: br.tagline ?? lineOf(short, cat, catDef),
          category: cat,
          brandId: br.id,
          parodyOf: rawName,
          style: {
            bg: br.style?.bg ?? catDef.bg ?? '#24303c',
            ink: br.style?.ink ?? catDef.ink ?? '#ffffff',
            accent: br.style?.accent ?? catDef.accent ?? '#e09c48',
            trim: br.style?.trim ?? catDef.trim ?? '#141b22',
            font: br.style?.font ?? catDef.font ?? 'bold',
            glow: br.style?.glow ?? Boolean(catDef.glow),
          },
          blade: br.blade ?? Boolean(catDef.blade),
          prop: br.prop ?? (catDef.prop ?? 'none'),
        }
      }
    }

    // 3. Independent local neighborhood business (authentic name + category craft palette)
    const catDef: TradeRule = categories[rawCat] ?? categories.boutique ?? {}
    const displayName = policy.keepIndependentNames ? rawName : (catDef.label ?? 'LOCAL SHOP')
    const short = shortLabel(displayName)
    return {
      name: displayName,
      short,
      tagline: lineOf(short, rawCat, catDef),
      category: rawCat,
      brandId: null,
      parodyOf: null,
      style: {
        bg: catDef.bg ?? '#24303c',
        ink: catDef.ink ?? '#f8f2e4',
        accent: catDef.accent ?? '#e09c48',
        trim: catDef.trim ?? '#141b22',
        font: catDef.font ?? 'clean',
        glow: Boolean(catDef.glow),
      },
      blade: Boolean(catDef.blade),
      prop: catDef.prop ?? 'none',
    }
  }

  return { resolve, policy, brands, overrides, categories }
}

function shortLabel(name: string) {
  let clean = String(name ?? '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim()
  if (clean.length <= 22) return clean
  // Trim trailing corporate/city/generic suffixes gracefully so real shop names read crisply on signboards
  clean = clean
    .replace(/\s+(?:of|de|in|at)?\s*(?:san francisco|sf|llc|inc\.?|co\.?|company|corporation)$/i, '')
    .replace(/\s+(?:italian|mexican|thai|chinese|japanese|indian|french|american)?\s*(?:restaurant|eatery|kitchen & bar)$/i, '')
    .replace(/\s+(?:de|of|the|and|&|-)$/i, '')
    .trim()
  if (clean.length <= 24) return clean
  // Break cleanly on word boundary instead of mid-word truncation
  const cut = clean.slice(0, 23)
  const sp = cut.lastIndexOf(' ')
  return (sp >= 12 ? cut.slice(0, sp) : cut).trimEnd()
}

export function loadRawPlaces(rawPath = DEFAULT_RAW): PlacesExtract {
  if (!existsSync(rawPath)) return { version: 1, frame: '10n4250', sources: {}, shops: [], plazas: [] }
  const bytes = readFileSync(rawPath)
  const text = rawPath.endsWith('.br') ? brotliDecompressSync(bytes).toString('utf8') : bytes.toString('utf8')
  return JSON.parse(text)
}

/**
 * Compiles raw open-data POIs + plazas with `brands.json` and `plazas.json`.
 * Returns `{ data, bytes, mapPlaces, stats, summary }`.
 */
export function buildPlaces({ rawPath = DEFAULT_RAW, brandsPath = DEFAULT_BRANDS, plazasPath = DEFAULT_PLAZAS, heroesPath = DEFAULT_HEROES }: PlacesSources = {}): BuiltPlaces {
  const raw = loadRawPlaces(rawPath)
  const brandsCfg: BrandsConfig = existsSync(brandsPath) ? JSON.parse(readFileSync(brandsPath, 'utf8')) : { brands: [], overrides: [], categories: {} }
  const plazasCfg: PlazasConfig = existsSync(plazasPath) ? JSON.parse(readFileSync(plazasPath, 'utf8')) : { archetypes: {}, heroes: [] }
  const heroBoxes = loadHeroExclusions(heroesPath)
  const rules = compileBrandRules(brandsCfg)

  // Deduplicated style palette table so bay/places.json stays super compact.
  const styles: PlacesPayload['styles'] = []
  const styleIdx = new Map<string, number>()
  const internStyle = (s: SignStyle) => {
    const key = `${s.bg}|${s.ink}|${s.accent}|${s.trim}|${s.font}|${s.glow ? 1 : 0}`
    let i = styleIdx.get(key)
    if (i === undefined) {
      i = styles.length
      styleIdx.set(key, i)
      styles.push([s.bg, s.ink, s.accent, s.trim, s.font, s.glow ? 1 : 0])
    }
    return i
  }

  let parodyCount = 0, skippedHeroShops = 0, skippedTransitShops = 0
  const brandHits = new Map<string, number>()
  const shops: RawShop[] = []
  for (const r of raw.shops ?? []) {
    if (isTransitStopPoi(r)) {
      skippedTransitShops++
      continue
    }
    if (insideHero(heroBoxes, r.x, r.z, 2)) {
      skippedHeroShops++
      continue
    }
    const res = rules.resolve(r)
    if (res.parodyOf) {
      parodyCount++
      if (res.brandId) brandHits.set(res.brandId, (brandHits.get(res.brandId) ?? 0) + 1)
    }
    const prop = r.out && (res.prop === 'none' || res.prop === 'aframe' || res.prop === 'planter') ? 'patio' : res.prop
    const item: RawShop = {
      n: res.short,
      c: res.category,
      t: res.tagline,
      x: r.x,
      z: r.z,
      nx: r.nx,
      nz: r.nz,
      w: r.w,
      sw: r.sw,
      h: r.h,
      s: internStyle(res.style),
      p: prop,
      bl: res.blade ? 1 : 0,
    }
    if (res.brandId) item.br = res.brandId
    if (res.parodyOf) item.po = 1
    if (r.out) item.out = 1
    const addr = String(r.a || r.st || '').trim()
    if (addr) item.a = addr
    if (res.name && res.name !== res.short) item.fn = res.name
    shops.push(item)
  }
  // One sign to a slot on a wall (#255): fascias narrowed or left off where neighbours crowd them, a blade where another's is.
  settleSlots(shops)
  for (const sh of shops) if (sh.fw !== undefined) sh.fw = Math.round(sh.fw * 100) / 100

  // Merge plazas with configurable archetypes + hero plaza profiles
  const archetypes = plazasCfg.archetypes ?? {}
  const heroes = (plazasCfg.heroes ?? []).map((h): PlacedHero => {
    const [hx, hz] = latLonToWorldM(h.lat, h.lon)
    return { ...h, norm: normalizeName(h.match ?? h.title), hx, hz, matched: false }
  })

  const plazas: BuiltPlaces['data']['plazas'] = []
  let benchCount = 0
  const makePlazaRecord = (rawP: PlazaExtract, hero: PlacedHero | null): BuiltPlaces['data']['plazas'][number] => {
    const archKey = hero?.archetype ?? rawP.t ?? 'neighborhood_park'
    const arch: PlazaKit = archetypes[archKey] ?? archetypes.neighborhood_park ?? {}
    const cfg: PlazaKit = { ...arch, ...(hero ?? {}) }
    const benches = rawP.bn ?? []
    benchCount += benches.length
    return {
      id: hero?.id ?? normalizeName(rawP.n).replace(/\s+/g, '-'),
      n: hero?.title ?? rawP.n.toUpperCase(),
      label: hero?.match ?? rawP.n,
      sub: hero?.subtitle ?? (rawP.h ? rawP.h.toUpperCase() : rawP.st ? rawP.st.toUpperCase() : 'SAN FRANCISCO'),
      t: archKey,
      x: rawP.x,
      z: rawP.z,
      ex: rawP.ex,
      ez: rawP.ez,
      nx: rawP.nx,
      nz: rawP.nz,
      lu: rawP.lu,
      lv: rawP.lv,
      a: rawP.a,
      p: rawP.p,
      ...(rawP.k?.length ? { k: rawP.k } : {}),
      ...(benches.length ? { bn: benches } : {}),
      ...(rawP.bk?.length ? { bk: rawP.bk } : {}),
      ...(rawP.fn?.length ? { fn: rawP.fn } : {}),
      ...(rawP.wt?.length ? { wt: rawP.wt } : {}),
      ...(rawP.mk ? { mk: 1 } : {}),
      cfg: {
        pav: cfg.pavilion ? 1 : 0,
        arch: cfg.archway ? 1 : 0,
        lit: cfg.stringLights ? 1 : 0,
        deck: cfg.deckPaving ? 1 : 0,
        stalls: Number(cfg.marketStalls ?? 0),
        tables: Number(cfg.picnicTables ?? 0),
        planters: Number(cfg.planters ?? 4),
        bollards: cfg.bollards ? 1 : 0,
        lib: cfg.littleLibrary ? 1 : 0,
        fnt: cfg.fountain ? 1 : 0,
        crowd: Number(cfg.crowd ?? 8),
        perf: cfg.performer ? 1 : 0,
        acc: cfg.accent ?? '#2e5e3d',
        bg: cfg.signBg ?? '#1d3324',
        ink: cfg.signInk ?? '#f5f4ea',
      },
      hero: hero ? 1 : 0,
      mapFeatured: hero?.mapFeatured ? 1 : 0,
    }
  }

  let skippedHeroPlazas = 0
  const overlapsLandmarkPlaza = (rp: PlazaExtract) => {
    if (insideHero(heroBoxes, rp.x, rp.z, 4)) return true
    if (rp.ex != null && rp.ez != null && insideHero(heroBoxes, rp.ex, rp.ez, 4)) return true
    // Skip raw plazas whose OSM polygon or benches fall inside an authored landscape/building landmark
    // (keep neighboring parks like Transamerica Redwood Park whose center/entrance/benches sit cleanly outside).
    const hitBench = (rp.bn ?? []).some(([bx, bz]) => insideHero(heroBoxes, bx, bz, 0))
    if (hitBench) return true
    const hitPoly = (rp.p ?? []).find(([px, pz]) => {
      const h = insideHero(heroBoxes, px, pz, 0)
      return h && h.sort !== 3
    })
    return Boolean(hitPoly)
  }

  for (const rp of raw.plazas ?? []) {
    const rn = normalizeName(rp.n)
    let hit: PlacedHero | null = null
    for (const h of heroes) {
      if (h.matched) continue
      const d = Math.hypot(rp.x - h.hx, rp.z - h.hz)
      if ((rn === h.norm || rn.includes(h.norm) || h.norm.includes(rn)) && d < 220) {
        hit = h
        break
      }
      if (d < 45) {
        hit = h
        break
      }
    }
    if (!hit && overlapsLandmarkPlaza(rp)) {
      skippedHeroPlazas++
      continue
    }
    if (hit) hit.matched = true
    const cleanRaw = heroBoxes.length && (rp.bn?.length || rp.k?.length)
      ? {
          ...rp,
          ...(rp.bn?.length ? { bn: rp.bn.filter(([bx, bz]) => !insideHero(heroBoxes, bx, bz, 1)) } : {}),
          ...(rp.k?.length ? { k: rp.k.filter(([kx, kz]) => !insideHero(heroBoxes, kx, kz, 1)) } : {}),
        }
      : rp
    plazas.push(makePlazaRecord(cleanRaw, hit))
  }

  // Synthesize compact square polygon for any configured hero plaza missing from raw open-data extracts
  for (const h of heroes) {
    if (h.matched) continue
    const halfU = 16, halfV = 12
    const synth: PlazaExtract = {
      n: h.match ?? h.title,
      t: h.archetype ?? 'town_square',
      x: h.hx,
      z: h.hz,
      ex: h.hx,
      ez: h.hz + halfV,
      nx: 0,
      nz: 1,
      lu: halfU * 2,
      lv: halfV * 2,
      a: halfU * halfV * 4,
      p: [
        [h.hx - halfU, h.hz - halfV],
        [h.hx + halfU, h.hz - halfV],
        [h.hx + halfU, h.hz + halfV],
        [h.hx - halfU, h.hz + halfV],
      ],
      h: h.neighborhood ?? '',
    }
    plazas.push(makePlazaRecord(synth, h))
  }

  // Build map POI additions for bay/map.bin (featured neighborhood plazas + major parody anchors)
  const mapPlaces: MapPlace[] = []
  const seenMap = new Set<string>()
  for (const pl of plazas) {
    if (pl.mapFeatured || pl.t === 'town_square' || pl.t === 'civic_plaza') {
      const key = normalizeName(pl.label)
      if (!seenMap.has(key)) {
        seenMap.add(key)
        mapPlaces.push({ name: pl.label, x: Math.round(pl.x * 10), z: Math.round(pl.z * 10), kind: 'park' })
      }
    }
  }
  // Surface flagship parody grocery/retail/urgent-care anchors in map search & GPS (e.g. Whole Moods Market, Bullseye Mart, Carbonic Health)
  const MAP_BRAND_ANCHORS = new Set(['whole-foods', 'target', 'trader-joes', 'apple-store', 'ikea', 'costco', 'carbon-health', 'gohealth'])
  const brandSeenNear: { br: string; x: number; z: number }[] = []
  for (const sh of shops) {
    if (!sh.br || !MAP_BRAND_ANCHORS.has(sh.br)) continue
    if (brandSeenNear.some((b) => b.br === sh.br && Math.hypot(b.x - sh.x, b.z - sh.z) < 400)) continue
    brandSeenNear.push({ br: sh.br, x: sh.x, z: sh.z })
    mapPlaces.push({ name: sh.n, x: Math.round(sh.x * 10), z: Math.round(sh.z * 10), kind: 'shop' })
  }

  const data: BuiltPlaces['data'] = {
    version: 1,
    frame: raw.frame ?? '10n4250',
    sources: raw.sources ?? {},
    credits: 'Places: Overture Maps Foundation (CDLA-Permissive-2.0); Plazas & POIs: OpenStreetMap contributors (ODbL 1.0) & DataSF (PDDL 1.0)',
    styles,
    shops,
    plazas,
  }
  const bytes = Buffer.from(JSON.stringify(data), 'utf8')
  const stats = {
    shops: shops.length,
    parodyShops: parodyCount,
    parodyBrandsMatched: brandHits.size,
    plazas: plazas.length,
    benches: benchCount,
    mapPlaces: mapPlaces.length,
    skippedHeroShops,
    skippedTransitShops,
    skippedHeroPlazas,
    bytes: bytes.length,
  }
  const summary = `${stats.shops} storefronts (${stats.parodyShops} parody across ${stats.parodyBrandsMatched} chains), ${stats.plazas} plazas (${stats.benches} OSM benches), ${stats.mapPlaces} map POIs, ${(bytes.length / 1024).toFixed(0)} KB`
  return { data, bytes, mapPlaces, stats, summary }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!)) {
  const outIdx = process.argv.indexOf('--out')
  const outFile = outIdx > 0 ? process.argv[outIdx + 1] : null
  const built = buildPlaces()
  if (outFile) writeFileSync(outFile, built.bytes)
  console.log(`  neighborhoods: ${built.summary}`)
}
