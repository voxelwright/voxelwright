// Join the three real rosters before spending a mesh request. Read-only, no daemon or credentials.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { carModels } from '../engine/page/summon.ts'
import { STARTERS } from '../engine/page/driver.ts'
import { VOXELS_WORLD_FLEET } from '../games/voxels-world/catalog/index.ts'
import { EXCLUDED_STREET_CARS } from '../kits/open-world/street/car-detail.ts'

const read = file => JSON.parse(readFileSync(file, 'utf8'))
const pilot = new URL('../engine/sf/pilot/', import.meta.url)
const pin = read(new URL('current.json', pilot))
const manifest = read(new URL(pin.manifest, pilot)).cars

// The existing pop-up Furia and the fixed-lamp intro car need different geometry.
const aliases = {
  saloon: 'marconi_3', patrol: 'caliber_hawk', furia: 'toro_furia_classic',
  pious: 'kensho_pious', rove: 'kensho_rove', suv: 'richter_k3', polygon: 'marconi_polygon',
  steiner: 'steiner_990', adler: 'adler_v8',
}

export function fleetInventory(records, valet = carModels, catalog = VOXELS_WORLD_FLEET, starters = STARTERS) {
  const rows = new Map()
  function row(id) {
    const target = aliases[id] ?? id
    if (!rows.has(target)) rows.set(target, { target, source: null, format: 'missing', valet: false, catalog: false })
    return rows.get(target)
  }
  for (const [id, record] of Object.entries(records)) {
    const r = row(id)
    if (r.source) throw new Error(`Multiple release bodies for ${r.target}: ${r.source}, ${id}`)
    r.source = id
    r.format = record.husk ? record.husk.desktop && record.husk.phone && record.husk.wheel ? 'HSK1' : 'incomplete'
      : record.heroMesh ? 'HMS1' : 'cells'
    r.hidden = EXCLUDED_STREET_CARS.has(id)
    r.kind = record.kind
  }
  for (const id of Object.keys(valet)) {
    const r = row(id)
    r.valet = true
    if (!r.source && ['scooter', 'coupe', 'kart'].includes(id)) r.format = 'procedural'
  }
  for (const { id } of catalog) row(id).catalog = true
  for (const [id, { body }] of Object.entries(starters)) row(id).starterBody = body
  return [...rows.values()].sort((a, b) => a.target.localeCompare(b.target))
}

export function pinnedFleet(dir = join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', pin.release, 'cars')) {
  function checked(name, ref) {
    const bytes = readFileSync(join(dir, name))
    if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256) throw new Error(`Wrong or stale pinned file: ${name}`)
    return bytes
  }
  const { cars } = JSON.parse(checked('index.json', manifest.index))
  const records = {}
  for (const { id, path } of cars) {
    const record = JSON.parse(checked(path, manifest.objects[id]))
    for (const [part, magic] of [[record.heroMesh, 'HMS1'], [record.husk?.desktop, 'HSK1'],
      [record.husk?.phone, 'HSK1'], [record.husk?.wheel, 'WHL1']]) {
      if (part && checked(part.url, part).toString('ascii', 0, 4) !== magic) throw new Error(`${id} expected ${magic} in ${part.url}`)
    }
    records[id] = record
  }
  return fleetInventory(records)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rows = pinnedFleet(process.argv[2])
  console.table(rows)
  console.log(`${rows.length} distinct bodies across the pin, Valet, starters and shared catalog`)
}
