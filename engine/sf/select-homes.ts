// Offline residential trials only (#2580). The original city stays in place for every disputed site.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HOUSE_LOT_MARGIN, houseStands, onHouseLot } from '../page/whole-houses.ts'
import type { CoreExports } from '../page/core-abi.d.ts'
import { encodeHouses, fitsHouse, GABLE_PEAK, give, MAX_FLOORS, openCore, ORN_SECONDARY_WING, proposesRetail, type HouseRecord } from './houses.ts'
import { buildingKey, rulesFile, SF_PLACE_RULES, type Box, type ReleaseFile, type ReleasePointer } from './place-rules.ts'
import { surveyGables } from './survey-gables.ts'

// ── What the census (bay/) knows of a building, and what the baker says of its run. Their digests are checked here, and
// of what is in them only what a refusal below names. ──

/** The city's records for the lot. A count is null, or left out, where a source has none. */
interface LotFacts {
  use?: string
  units?: number | null
  units_assessor?: number | null
  units_land_use?: number | null
  /** The count where the sources agree. */
  agreed_units?: number | null
  place_categories?: string[]
  registered_naics?: string[]
}
interface CensusBuilding { id: string; bounds: Box; special?: boolean; saturated?: boolean; parcel?: { status?: string }; facts?: LotFacts }
/** A census in named splits, or all in one. */
type Census = { release: string } & ({ splits: Record<string, { buildings: CensusBuilding[] }> } | { splits?: null; buildings: CensusBuilding[] })
/** The summary that a bake writes beside its records. */
export interface BakeSummary {
  release: string
  census_sha256: string
  out_sha256: string
  /** The census's splits that were baked. */
  splits: string[]
  counts: { fitted: number; wing_records: number; holdout_fitted: number; holdout_photo_hits: number }
  /** The first digits of the NAICS codes that have a shop front. */
  shopfront_trades?: string[]
}
/** One building of the census with how many wings were baked for it. It stays as it is where there is a reason. */
interface Site { id: string; wings: number; reasons: Set<string> }
export interface HeldSite { id: string; wings: number; reasons: string[] }
/** The digests of all that a selection was made from, and how many homes each option changed. */
export interface SelectionInputs {
  core: string
  census: string
  records: string
  rules: string
  directory: string
  measuredGables?: { release: string; fitted: number }
  singleHomes?: { fitted: number }
}
export interface Selection { homes: HouseRecord[]; held: HeldSite[]; /** The section `HSE1`. */ section: Buffer; listings: number; inputs: SelectionInputs }
export interface SelectOptions {
  /** A built city. */
  dist: string
  /** The census's file. */
  manifest: string
  summary: BakeSummary
  /** The records' file. */
  file: string
  wasm?: string | URL
  measuredGables?: boolean
  singleHomes?: boolean
}
type Wasm = string | URL

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const residential = new Set<string | undefined>(['house', 'flats', 'apartments'])
const overrides = new Set(SF_PLACE_RULES.wallOverrides.map(o => buildingKey(o.bldgLow, o.bldgHigh)))

function checked(file: string, digest: string | undefined) {
  const bytes = readFileSync(file)
  if (sha(bytes) !== digest) throw new Error(`wrong digest for ${file}`)
  return bytes
}

function load(wasm: Wasm, rules: Uint8Array, section: Uint8Array, count: number) {
  const core = openCore(wasm)
  give(core, Buffer.concat([rules, section]), core.world_rules_load, 'rules with trial homes')
  if (houseStands(core).length !== count) throw new Error('unexpected number of loaded wings')
  return core
}

// Change the section only after every wing and directory claim has been checked.
// Keep the old profile where a survey is ambiguous or the floor stack cannot fit.
function fitGables(homes: HouseRecord[], sources: ReadonlyMap<string, CensusBuilding>, rules: Uint8Array, dist: string, release: string, wasm: Wasm): HouseRecord[] {
  const profiles = surveyGables({ dist, release, homes, wasm })
  let probe: CoreExports | undefined
  return homes.map((home, i) => {
    const roof = profiles[i]
    if (!roof || home.style !== 'ModernFlat' || home.trade !== 'garages' || home.floors !== 1 ||
      home.roofExtra || home.roof_extra || home.gableRiseDm || home.gable_rise_dm) return home
    const facts = sources.get(home.id)?.facts
    if (facts?.use !== 'house' || facts.units !== 1) return home
    // Round the two absolute heights independently so the ridge does not
    // inherit the coarser eave rounding. The foot is packed in 10 cm cells.
    const foot = Math.round(home.foot)
    const eave2dm = Math.round((roof.eave - foot) / 2)
    const gableRiseDm = Math.round(roof.ridge - foot) - 2 * eave2dm
    if (eave2dm <= 0 || eave2dm >= 255 || gableRiseDm < 10 || gableRiseDm > 30) return home
    const proposed = { ...home, eave2dm, roofExtra: GABLE_PEAK, gableRiseDm }
    // Use the actual stair, rooms and clearance calculation under this release's tuning.
    probe ??= openCore(wasm)
    return fitsHouse(probe, rules, proposed) ? proposed : home
  })
}

// A count belongs to the parcel. Never assign that count to an individual wing.
// Keep the original bytes if ownership, use or the occupied storey is uncertain.
function fitSingleHomes(homes: HouseRecord[], sources: ReadonlyMap<string, CensusBuilding>, sites: ReadonlyMap<string, Site>, rules: Uint8Array, wasm: Wasm): HouseRecord[] {
  let probe: CoreExports | undefined
  return homes.map((home) => {
    if (sites.get(home.id)?.wings !== 1 || home.floors !== 1 ||
      (home.style !== 'Edwardian' && home.style !== 'StuccoApartment')) return home
    const facts = sources.get(home.id)!.facts! // a site whose use is not known was held
    if (facts.use !== 'house' || facts.agreed_units !== 1 || facts.units_assessor !== 1 ||
      facts.units_land_use !== 1 || facts.units !== 1) return home
    const proposed = { ...home, singleHome: true }
    probe ??= openCore(wasm)
    return fitsHouse(probe, rules, proposed) ? proposed : home
  })
}

/** Start with a complete fresh JSON bake. A listing can have several claimants, including secondary wings. */
export function selectHomes({ dist, manifest, summary, file, wasm = new URL('../page/core.wasm', import.meta.url),
  measuredGables = false, singleHomes = false }: SelectOptions): Selection {
  // (JSON.parse reads the bytes as text by itself, here and below.)
  const census: Census = JSON.parse(checked(manifest, summary.census_sha256) as Buffer & string)
  const pin: ReleasePointer & { rulesSha256: string; offline: { objects: ReleaseFile[] } } = json(join(dist, 'sf/current.json'))
  if (!pin.release || pin.release !== census.release || pin.release !== summary.release) throw new Error('release mismatch')
  const { counts } = summary
  if (counts.holdout_fitted !== 0 || counts.holdout_photo_hits !== 0) throw new Error('holdout in residential trial')
  const records: HouseRecord[] = JSON.parse(checked(file, summary.out_sha256) as Buffer & string)
  if (!Array.isArray(records) || records.length !== counts.wing_records) throw new Error('incomplete JSON bake')
  if (records.some(r => 'singleHome' in r || 'single_home' in r)) throw new Error('singleHome must be selected from a fresh bake')
  const trades = summary.shopfront_trades
  if (!Array.isArray(trades) || !trades.length || !trades.every(t => typeof t === 'string' && /^\d+$/.test(t))) {
    throw new Error('missing shopfront classification from the baker')
  }
  const sources = new Map<string, CensusBuilding>(), splits: Record<string, { buildings: CensusBuilding[] }> = census.splits ?? { all: census }
  for (const split of summary.splits) {
    for (const source of splits[split].buildings) {
      if (sources.has(source.id)) throw new Error('duplicate source in census')
      sources.set(source.id, source)
    }
  }

  const rules = checked(join(dist, 'bay', rulesFile(pin)), pin.rulesSha256)
  const places = pin.offline.objects.find((o) => o.path === 'bay/places.json')
  const { shops }: { shops: { x: number; z: number }[] } = JSON.parse(checked(join(dist, 'bay/places.json'), places?.sha256) as Buffer & string)
  const points = shops.map(({ x, z }) => {
    if (!Number.isFinite(x) || !Number.isFinite(z)) throw new Error('invalid shop coordinate')
    return [x * 10, z * 10] // metres to the game's cells
  })

  const coreHash = sha(readFileSync(wasm))
  const core = load(wasm, rules, encodeHouses(records, wasm, rules), records.length)
  const sites = new Map<string, Site>()
  const owners = records.map((r, i) => {
    const key = buildingKey(r.replaces), id = key.toString(16).padStart(16, '0')
    const source = sources.get(id)
    if (!source) throw new Error('missing census source for wing')
    if (r.replaces.length !== 4 || r.replaces.some((v, k) => v !== source.bounds[k])) throw new Error('source bounds mismatch')
    const site = sites.get(id) ?? { id, wings: 0, reasons: new Set<string>() }
    const secondary = (r.ornament! & ORN_SECONDARY_WING) !== 0
    if (r.id !== (site.wings ? id + '_w' + site.wings : id) || secondary !== (site.wings > 0)) {
      throw new Error('duplicate, missing or mismatched source wing')
    }
    if (site.wings === 0) {
      sites.set(id, site)
      if (source.special !== false || source.saturated !== false || overrides.has(key)) site.reasons.add('protected')
      if (source.parcel?.status !== 'single' || !residential.has(source.facts?.use)) site.reasons.add('use')
      const [x0, z0, x1, z1] = source.bounds, m = HOUSE_LOT_MARGIN
      if (points.some(([x, z]) => x > x0 - m && x < x1 + m && z > z0 - m && z < z1 + m)) site.reasons.add('survey')
      const { place_categories: categories, registered_naics: codes } = source.facts ?? {}
      if (!Array.isArray(categories) || !Array.isArray(codes) || categories.length ||
        codes.some(code => trades.some(prefix => code.startsWith(prefix)))) site.reasons.add('retail')
    }
    site.wings++
    const eave = r.eave2dm ?? r.eave_2dm
    if (!r.floors || r.floors === MAX_FLOORS || !eave || eave === 255) site.reasons.add('height')
    if (proposesRetail(r)) site.reasons.add('retail')
    // Apply the page's actual rotation, rounding and margin to this wing of the loaded plan.
    const owns = onHouseLot({ whole_house: (j, k) => j === 0 ? core.whole_house(i, k) : NaN })
    if (points.some(([x, z]) => owns(x, z))) site.reasons.add('directory')
    return site
  })
  if (sites.size !== counts.fitted) throw new Error('incomplete set of source sites')
  const held = [...sites.values()].filter(s => s.reasons.size).map(s => ({ ...s, reasons: [...s.reasons] }))
  const selected = records.filter((_, i) => owners[i].reasons.size === 0)
  const profiles = measuredGables ? fitGables(selected, sources, rules, dist, pin.release, wasm) : selected
  const homes = singleHomes ? fitSingleHomes(profiles, sources, sites, rules, wasm) : profiles
  const section = encodeHouses(homes, wasm, rules)
  const owns = onHouseLot(load(wasm, rules, section, homes.length))
  if (points.some(([x, z]) => owns(x, z))) throw new Error('selected homes still suppress a directory listing')
  if (sha(readFileSync(wasm)) !== coreHash) throw new Error('core changed during selection')
  const inputs: SelectionInputs = { core: coreHash, census: summary.census_sha256, records: summary.out_sha256, rules: pin.rulesSha256, directory: places!.sha256 }
  if (measuredGables) inputs.measuredGables = { release: pin.release, fitted: profiles.filter((h, i) => h !== selected[i]).length }
  if (singleHomes) inputs.singleHomes = { fitted: homes.filter((h) => h.singleHome).length }
  return { homes, held, section, listings: points.length, inputs }
}

export function privateOutput(path: string) {
  const dir = realpathSync(dirname(resolve(path)))
  for (let p = dir; ; p = dirname(p)) {
    if (existsSync(join(p, '.git'))) throw new Error('write the trial outside git')
    if (p === dirname(p)) break
  }
  return join(dir, basename(resolve(path)))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const options = process.argv.slice(2)
  const measuredGables = options.includes('--measured-gables')
  const singleHomes = options.includes('--single-homes')
  const args = options.filter(a => a !== '--measured-gables' && a !== '--single-homes')
  const [dist, manifest, file, report, folder, wasm] = args
  if (!folder || args.length > 6) throw new Error('select-homes.ts <built city> <census.json> <records.json> <summary.json> <new folder> [core.wasm] [--measured-gables] [--single-homes]')
  const out = privateOutput(folder)
  const summary: BakeSummary = json(report)
  const { homes, held, section, listings, inputs } = selectHomes({ dist, manifest, summary, file, wasm, measuredGables, singleHomes })
  const totals = { release: summary.release, inputs, section: sha(section),
    sites: summary.counts.fitted - held.length, wings: homes.length, withheld: held.length, listings }
  mkdirSync(out, { mode: 0o700 })
  writeFileSync(join(out, 'homes.json'), JSON.stringify(homes) + '\n')
  writeFileSync(join(out, 'homes.hse1'), section)
  writeFileSync(join(out, 'selection.json'), JSON.stringify({ ...totals, held }, null, 2) + '\n')
  console.log(totals)
}
