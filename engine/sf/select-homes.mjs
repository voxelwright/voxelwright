// Offline residential trials only (#2580). The original city stays in place for every disputed site.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { houseStands, onHouseLot } from '../page/whole-houses.ts'
import { encodeHouses, give, MAX_FLOORS, openCore, ORN_SECONDARY_WING, proposesRetail } from './houses.mjs'
import { buildingKey, rulesFile, SF_PLACE_RULES } from './place-rules.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const residential = new Set(['house', 'flats', 'apartments'])
const overrides = new Set(SF_PLACE_RULES.wallOverrides.map(o => buildingKey(o.bldgLow, o.bldgHigh)))

function checked(file, digest) {
  const bytes = readFileSync(file)
  if (sha(bytes) !== digest) throw new Error(`wrong digest for ${file}`)
  return bytes
}

function load(wasm, rules, section, count) {
  const core = openCore(wasm)
  give(core, Buffer.concat([rules, section]), core.world_rules_load, 'rules with trial homes')
  if (houseStands(core).length !== count) throw new Error('unexpected number of loaded wings')
  return core
}

/** Start with a complete fresh JSON bake. A listing can have several claimants, including secondary wings. */
export function selectHomes({ dist, census, summary, file, wasm = new URL('../page/core.wasm', import.meta.url) }) {
  const pin = json(join(dist, 'sf/current.json'))
  if (!pin.release || pin.release !== census.release || pin.release !== summary.release) throw new Error('release mismatch')
  const { counts } = summary
  if (counts.holdout_fitted !== 0 || counts.holdout_photo_hits !== 0) throw new Error('holdout in residential trial')
  const records = JSON.parse(checked(file, summary.out_sha256))
  if (!Array.isArray(records) || records.length !== counts.wing_records) throw new Error('incomplete JSON bake')
  const sources = new Map()
  for (const split of summary.splits) {
    for (const source of census.splits[split].buildings) {
      if (sources.has(source.id)) throw new Error('duplicate source in census')
      sources.set(source.id, source)
    }
  }

  const rules = checked(join(dist, 'bay', rulesFile(pin)), pin.rulesSha256)
  const places = pin.offline.objects.find(o => o.path === 'bay/places.json')
  const { shops } = JSON.parse(checked(join(dist, 'bay/places.json'), places?.sha256))
  const points = shops.map(({ x, z }) => {
    if (!Number.isFinite(x) || !Number.isFinite(z)) throw new Error('invalid shop coordinate')
    return [x * 10, z * 10] // metres to the game's cells
  })

  const core = load(wasm, rules, encodeHouses(records), records.length)
  const sites = new Map()
  const owners = records.map((r, i) => {
    const key = buildingKey(r.replaces), id = key.toString(16).padStart(16, '0')
    const source = sources.get(id)
    if (!source) throw new Error('missing census source for wing')
    if (r.replaces.length !== 4 || r.replaces.some((v, k) => v !== source.bounds[k])) throw new Error('source bounds mismatch')
    const site = sites.get(id) ?? { id, wings: 0, reasons: new Set() }
    const secondary = (r.ornament & ORN_SECONDARY_WING) !== 0
    if (r.id !== (site.wings ? id + '_w' + site.wings : id) || secondary !== (site.wings > 0)) {
      throw new Error('duplicate, missing or mismatched source wing')
    }
    if (site.wings === 0) {
      sites.set(id, site)
      if (source.special !== false || source.saturated !== false || overrides.has(key)) site.reasons.add('protected')
      if (!residential.has(source.facts?.use)) site.reasons.add('use')
      const [x0, z0, x1, z1] = source.bounds
      if (points.some(([x, z]) => x >= x0 && x <= x1 && z >= z0 && z <= z1)) site.reasons.add('survey')
    }
    site.wings++
    if (!r.floors || r.floors === MAX_FLOORS || r.eave2dm === 255) site.reasons.add('height')
    if (proposesRetail(r)) site.reasons.add('retail')
    // Apply the page's actual rotation, rounding and margin to this wing of the loaded plan.
    const owns = onHouseLot({ whole_house: (j, k) => j === 0 ? core.whole_house(i, k) : NaN })
    if (points.some(([x, z]) => owns(x, z))) site.reasons.add('directory')
    return site
  })
  if (sites.size !== counts.fitted) throw new Error('incomplete set of source sites')
  const held = [...sites.values()].filter(s => s.reasons.size).map(s => ({ ...s, reasons: [...s.reasons] }))
  const homes = records.filter((_, i) => owners[i].reasons.size === 0)
  const section = encodeHouses(homes)
  const owns = onHouseLot(load(wasm, rules, section, homes.length))
  if (points.some(([x, z]) => owns(x, z))) throw new Error('selected homes still suppress a directory listing')
  return { homes, held, section, listings: points.length }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [dist, manifest, file, report, out, wasm] = process.argv.slice(2)
  if (!out) throw new Error('select-homes.mjs <built city> <census.json> <records.json> <summary.json> <new folder> [core.wasm]')
  const summary = json(report)
  const { homes, held, section, listings } = selectHomes({ dist, census: json(manifest), summary, file, wasm })
  const totals = { release: summary.release, input: summary.out_sha256, section: sha(section),
    sites: summary.counts.fitted - held.length, wings: homes.length, withheld: held.length, listings }
  mkdirSync(out, { mode: 0o700 })
  writeFileSync(join(out, 'homes.json'), JSON.stringify(homes) + '\n')
  writeFileSync(join(out, 'homes.hse1'), section)
  writeFileSync(join(out, 'selection.json'), JSON.stringify({ ...totals, held }, null, 2) + '\n')
  console.log(totals)
}
