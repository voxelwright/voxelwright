// Refresh the offline municipal inputs to SF roads. Only derived, public street
// attributes and transit polylines in engine cells go into the repository.
// node engine/sf/road-surface-fetch.ts [--out FILE]
import { writeFileSync } from 'node:fs'
import { place } from '../page/bay.ts'
import { DEFAULT_ROAD_SURFACE_URL, normalizeStreetName } from './road-surface.ts'
import type { Heading, Point } from './road-surface.ts'

// ── What this reads of the city's downloads. DataSF leaves out a field that has no value. ──
export interface PavementRow { cnn?: string; street_name?: string; pci_score?: string; pci_change_date?: string }
export interface TransitRow {
  st_name: string
  direction?: string
  status: string
  redlane?: string
  taxi?: string
  shape?: { type: string; coordinates: [lon: number, lat: number][] }
}
export interface BikeRow {
  attributes: { CNN: number | null; STREETNAME: string | null; FACILITY_T: string | null; DIR: string | null; SURFACE_TR: string | null }
}

// ── What it makes of them (road-surface-data.json). Streets are named as `normalizeStreetName` has them. ──
/** `pci` is the pavement's condition, 0 to 100, and `inspected` a date, as in 2025-08-17. */
export type PavementRecord = [name: string, pci: number, inspected?: string]
export type BikeRecord = [name: string, dir: Heading, green: boolean]
/** A street's transit lanes, as a line in cells. `dir` is '*' where they run both ways. */
export interface TransitRoute { name: string; dir: Heading | '*'; red: boolean; taxi: boolean; line: Point[] }
/** The records of blocks are by CNN, the city's number for a street segment. */
export interface CityRoadData {
  version?: number
  sources?: typeof sources
  pavement: Record<string, PavementRecord>
  bikes: Record<string, BikeRecord[]>
  transit: TransitRoute[]
}

const sources = {
  pavement: 'https://data.sf.gov/resource/78va-8dhi.json',
  transit: 'https://data.sf.gov/resource/u453-mbgq.json',
  bikes: 'https://services.sfmta.com/arcgis/rest/services/DataSF/master/MapServer/37',
}

/** The answer is taken for the `T` that its caller names: what they check of it is below. */
async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { 'User-Agent': 'village-engine' } })
  if (!res.ok) throw new Error(`${res.status} fetching ${url}`)
  return res.json() as Promise<T>
}

export function deriveRoadData(pciRows: readonly PavementRow[], transitRows: readonly TransitRow[], bikeRows: readonly BikeRow[]): CityRoadData {
  // Undated records can sort after the newest inspection in DataSF.
  const latest = new Map<string, { name: string; pci: number; date: string }>()
  for (const { cnn, street_name, pci_score, pci_change_date: date } of pciRows) {
    if (!cnn || !street_name || !date || !String(pci_score ?? '').trim()) continue
    const pci = Math.round(Number(pci_score))
    if (!Number.isFinite(pci) || pci < 0 || pci > 100) throw new Error(`Bad PCI for ${cnn}`)
    const prev = latest.get(cnn)
    if (!prev || date > prev.date || (date === prev.date && pci > prev.pci))
      latest.set(cnn, { name: normalizeStreetName(street_name), pci, date })
  }
  const pavement: Record<string, PavementRecord> = {}
  for (const [cnn, r] of latest) pavement[cnn] = [r.name, r.pci, r.date.slice(0, 10)]

  // Direction belongs to the facility, not the block. A sharrow going
  // the other way must not inherit the protected lane.
  const bikes: Record<string, BikeRecord[]> = {}
  for (const { attributes: a } of bikeRows) {
    // The next line lets only these four through, and neither test there passes a missing value.
    const dir = a.DIR?.trim().toUpperCase() as Heading
    if (!a.CNN || !a.STREETNAME || !/^[NSEW]$/.test(dir) || !['CLASS II', 'CLASS IV'].includes(a.FACILITY_T?.trim().toUpperCase() as string)) continue
    const name = normalizeStreetName(a.STREETNAME)
    const rows = bikes[a.CNN] ??= []
    const green = a.SURFACE_TR?.toUpperCase().includes('GREEN PAINT') ?? false
    if (!rows.some((r) => r[0] === name && r[1] === dir && r[2] === green)) rows.push([name, dir, green])
  }
  for (const rows of Object.values(bikes)) rows.sort()

  // These records have no block ID. Keep the route geometry so that a
  // street name alone can never paint the blocks past a terminus.
  const transit: TransitRoute[] = []
  for (const r of transitRows) {
    if (!/^(existing|implemented)/i.test(r.status) || /future/i.test(r.status)) continue
    // Any other word gives undefined, which the next line drops.
    const dir = ({ both: '*', eastbound: 'E', westbound: 'W', northbound: 'N', southbound: 'S' } as Record<string, Heading | '*' | undefined>)[r.direction?.trim().toLowerCase() as string]
    if (!dir) continue
    if (r.shape?.type !== 'LineString' || r.shape.coordinates.length < 2) throw new Error(`No geometry for ${r.st_name}`)
    const line = r.shape.coordinates.map(([lon, lat]): Point => {
      const { x, z } = place(lat, lon)
      return [x, z]
    })
    transit.push({ name: normalizeStreetName(r.st_name), dir, red: r.redlane?.trim().toLowerCase() === 'red lane',
      taxi: r.taxi?.trim().toLowerCase() === 'taxi allowed', line })
  }
  transit.sort((a, b) => a.name.localeCompare(b.name, 'en') || a.line[0][0] - b.line[0][0] || a.line[0][1] - b.line[0][1])
  return { version: 2, sources, pavement, bikes, transit }
}

if (import.meta.main) {
  const [pciRows, counts, transitRows, bikeResp] = await Promise.all([
    fetchJson<PavementRow[]>(sources.pavement + '?$select=cnn,street_name,pci_score,pci_change_date&$order=cnn,pci_change_date,pci_score&$limit=500000'),
    fetchJson<{ count: string }[]>(sources.pavement + '?$select=count(*)'),
    fetchJson<TransitRow[]>(sources.transit + '?$limit=500'),
    fetchJson<{ features?: BikeRow[]; error?: unknown; exceededTransferLimit?: boolean }>(sources.bikes + '/query?where=1%3D1&outFields=CNN,STREETNAME,FACILITY_T,DIR,DIRECT,SURFACE_TR&returnGeometry=false&f=json'),
  ])
  if (!bikeResp.features?.length || bikeResp.error || bikeResp.exceededTransferLimit) throw new Error('Incomplete bikeway response')
  if (!pciRows.length || pciRows.length !== Number(counts[0].count) || !transitRows.length || transitRows.length >= 500)
    throw new Error('Incomplete DataSF response')
  const data = deriveRoadData(pciRows, transitRows, bikeResp.features)
  // One record per line keeps later updates reviewable.
  const entries = Object.entries(data).map(([key, value]) => {
    const json = ['pavement', 'bikes'].includes(key)
      ? '{\n' + Object.entries(value).map(([cnn, row]) => `    "${cnn}":${JSON.stringify(row)}`).join(',\n') + '\n  }'
      : JSON.stringify(value)
    return `  "${key}": ${json}`
  })
  const idx = process.argv.indexOf('--out')
  writeFileSync(idx > 0 ? process.argv[idx + 1] : DEFAULT_ROAD_SURFACE_URL, '{\n' + entries.join(',\n') + '\n}\n')
  console.log(`${Object.keys(data.pavement).length} PCI blocks, ${Object.keys(data.bikes).length} bikeway blocks, ${data.transit.length} active transit routes`)
}
