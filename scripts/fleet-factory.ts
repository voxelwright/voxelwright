// Join the three real rosters before spending a mesh request. Read-only, no daemon or credentials.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { carModels } from '../engine/page/summon.ts'
import type { HuskRefs, PackRef, ShippedRecord } from '../engine/sf/factory-car.ts'
import type { LibraryIndex } from '../engine/sf/cars.ts'
import type { ReleasePointer } from '../engine/sf/place-rules.ts'
import type { ReleaseLibrary } from '../engine/sf/shapes.ts'
import { VOXELS_WORLD_FLEET } from '../games/voxels-world/catalog/index.ts'

/** What the inventory reads of a car's record in a release. */
export type FleetRecord = Partial<Pick<ShippedRecord, 'kind' | 'heroMesh'>> & { husk?: Partial<HuskRefs> }
/** One distinct body, and where it is: the release's record of it, the Valet and the shared catalog. */
export interface FleetRow {
  target: string
  /** Its id in the release, null where the release has none. */
  source: string | null
  format: 'missing' | 'incomplete' | 'cells' | 'HMS1' | 'HSK1'
  valet: boolean
  catalog: boolean
  kind?: string
}

const read = (file: URL | string) => JSON.parse(readFileSync(file, 'utf8'))
const pilot = new URL('../engine/sf/pilot/', import.meta.url)
const pin: ReleasePointer = read(new URL('current.json', pilot))
const manifest: ReleaseLibrary = read(new URL(pin.manifest, pilot)).cars

// The pop-up Furia and the fixed-lamp Furia 6.0 are two cars, as are the police car (`patrol`) and the Caliber Hawk.
const aliases: Record<string, string> = {
  saloon: 'marconi_3', furia: 'toro_furia_classic',
  pious: 'kensho_pious', rove: 'kensho_rove', suv: 'richter_k3', polygon: 'marconi_polygon',
  steiner: 'steiner_990', adler: 'adler_v8',
}

export function fleetInventory(records: Readonly<Record<string, FleetRecord>>, valet: Readonly<Record<string, unknown>> = carModels, catalog: readonly { id: string }[] = VOXELS_WORLD_FLEET): FleetRow[] {
  const rows = new Map<string, FleetRow>()
  function row(id: string) {
    const target = aliases[id] ?? id
    if (!rows.has(target)) rows.set(target, { target, source: null, format: 'missing', valet: false, catalog: false })
    return rows.get(target)!
  }
  for (const [id, record] of Object.entries(records)) {
    const r = row(id)
    if (r.source) throw new Error(`Multiple release bodies for ${r.target}: ${r.source}, ${id}`)
    r.source = id
    r.format = record.husk ? record.husk.desktop && record.husk.phone && record.husk.wheel ? 'HSK1' : 'incomplete'
      : record.heroMesh ? 'HMS1' : 'cells'
    r.kind = record.kind
  }
  for (const id of Object.keys(valet)) {
    row(id).valet = true
  }
  for (const { id } of catalog) row(id).catalog = true
  return [...rows.values()].sort((a, b) => a.target.localeCompare(b.target))
}

function pinnedRecords(dir = join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', pin.release, 'cars')) {
  function checked(name: string, ref: { sha256: string }) {
    const bytes = readFileSync(join(dir, name))
    if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256) throw new Error(`Wrong or stale pinned file: ${name}`)
    return bytes
  }
  const { cars }: LibraryIndex = JSON.parse(checked('index.json', manifest.index) as unknown as string /* parse makes text of a Buffer itself */)
  const records: Record<string, ShippedRecord> = {}
  for (const { id, path } of cars) {
    const record: ShippedRecord = JSON.parse(checked(path, manifest.objects[id]) as unknown as string /* the same */)
    for (const [part, magic] of [[record.heroMesh, 'HMS1'], [record.husk?.desktop, 'HSK1'],
      [record.husk?.phone, 'HSK1'], [record.husk?.wheel, 'WHL1']] as [PackRef | undefined, string][]) {
      if (part && checked(part.url, part).toString('ascii', 0, 4) !== magic) throw new Error(`${id} expected ${magic} in ${part.url}`)
    }
    records[id] = record
  }
  return records
}

export function pinnedFleet(dir?: string) {
  return fleetInventory(pinnedRecords(dir))
}

// New shells move the axles, hip points and wheel centres. Compare what the player
// can do, independent of those coordinates and the generator's wheel ordering.
function driveProfile(record: ShippedRecord): Record<string, unknown> {
  if (record.controls !== 'drive' || record.motor?.front !== 0 || !Array.isArray(record.seats) ||
      !record.seats.length || !Array.isArray(record.motor.feet) || record.motor.feet.length !== 4) {
    throw new Error('Expected a four-wheel, X-forward driving record')
  }
  const { feet, wheels, ...handling } = record.motor
  const points = [...record.seats, ...feet.map((f) => f.at)]
  if (points.some(p => !Array.isArray(p) || p.length !== 3 || !p.every(Number.isFinite)) ||
      feet.some((f) => typeof f.steers !== 'boolean' || typeof f.drives !== 'boolean')) {
    throw new Error('Invalid seat or wheel anchors')
  }
  const sorted = feet.toSorted((a, b) => b.at[0] - a.at[0])
  const axle = (pair: typeof feet) => pair.sort((a, b) => a.at[2] - b.at[2]).map((f) => ({ steers: f.steers, drives: f.drives }))
  const settings = Object.fromEntries(Object.entries(handling).map(([key, value]) => [`motor.${key}`, value]))
  return { kind: record.kind, seats: record.seats.length, frontAxle: axle(sorted.slice(0, 2)),
    rearAxle: axle(sorted.slice(2)), ...settings }
}

export function profileChanges(live: ShippedRecord, candidate: ShippedRecord): string[] {
  const before = driveProfile(live), after = driveProfile(candidate)
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => !isDeepStrictEqual(before[key], after[key]))
}

export function compareReplacement(records: Readonly<Record<string, ShippedRecord>>, target: string, candidate: ShippedRecord): string[] {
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
