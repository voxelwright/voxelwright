// Join the three real rosters before spending a mesh request. Read-only, no daemon or credentials.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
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

function pinnedRecords(dir = join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', pin.release, 'cars')) {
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
  return records
}

export function pinnedFleet(dir) {
  return fleetInventory(pinnedRecords(dir))
}

// New shells move the axles, hip points and wheel centres. Compare what the player
// can do, independent of those coordinates and the generator's wheel ordering.
function driveProfile(record) {
  if (record.controls !== 'drive' || record.motor?.front !== 0 || !Array.isArray(record.seats) ||
      !record.seats.length || !Array.isArray(record.motor.feet) || record.motor.feet.length !== 4) {
    throw new Error('Expected a four-wheel, X-forward driving record')
  }
  const { feet, wheels, ...handling } = record.motor
  const points = [...record.seats, ...feet.map(f => f.at)]
  if (points.some(p => !Array.isArray(p) || p.length !== 3 || !p.every(Number.isFinite)) ||
      feet.some(f => typeof f.steers !== 'boolean' || typeof f.drives !== 'boolean')) {
    throw new Error('Invalid seat or wheel anchors')
  }
  const sorted = feet.toSorted((a, b) => b.at[0] - a.at[0])
  const axle = pair => pair.sort((a, b) => a.at[2] - b.at[2]).map(f => ({ steers: f.steers, drives: f.drives }))
  const settings = Object.fromEntries(Object.entries(handling).map(([key, value]) => [`motor.${key}`, value]))
  return { kind: record.kind, seats: record.seats.length, frontAxle: axle(sorted.slice(0, 2)),
    rearAxle: axle(sorted.slice(2)), ...settings }
}

export function profileChanges(live, candidate) {
  const before = driveProfile(live), after = driveProfile(candidate)
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => !isDeepStrictEqual(before[key], after[key]))
}

export function compareReplacement(records, target, candidate) {
  const row = fleetInventory(records).find(r => r.target === target)
  if (!row?.source) throw new Error(`No pinned replacement for ${target}`)
  return profileChanges(records[row.source], candidate)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [arg, target, file, dir] = process.argv.slice(2)
  if (arg === '--compare') {
    if (!target || !file) throw new Error('Expected --compare <target> <car-core.json> [pinned cars directory]')
    const changed = compareReplacement(pinnedRecords(dir), target, read(file))
    if (changed.length) {
      console.error(`${target} changes ${changed.join(', ')}`)
      process.exitCode = 1
    } else console.log(`${target} matches the pinned role, seat count, axles and handling`)
  } else {
    const rows = pinnedFleet(arg)
    console.table(rows)
    console.log(`${rows.length} distinct bodies across the pin, Valet, starters and shared catalog`)
  }
}
