// @ts-nocheck
// City and County of San Francisco, Sidewalk Widths (2014), 4g86-grxu.
// node engine/sf/sidewalk-widths.ts [local GeoJSON] refreshes the offline
// input. A CNN is a city street segment, not the id of an oriented OSM way.
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { normalizeStreetName } from './road-surface.ts'

const source = 'https://data.sf.gov/resource/4g86-grxu.geojson?$limit=50000'
const file = new URL('./sidewalk-widths.json', import.meta.url)
const directions = ['BOTH', 'N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']

export function widthsOf(features) {
  const blocks = {}
  for (const { properties: row } of features) {
    // sidewalk_f is the reported width in feet. Neither the recommended
    // minimum nor a variable, unknown or malformed width is a measurement.
    const feet = Number(row.sidewalk_f)
    const side = directions.indexOf(row.side?.toUpperCase())
    if (!Number.isInteger(feet) || feet < 1 || feet > 40 || side < 0) continue
    const name = normalizeStreetName([row.street, row.st_type].filter(Boolean).join(' '))
    if (!name || !/^\d+$/.test(row.cnn)) continue
    if (blocks[row.cnn]) throw Error('Duplicate sidewalk CNN ' + row.cnn)
    blocks[row.cnn] = [name, feet, side]
  }
  return blocks
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const data = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8')) : await (async () => {
    const response = await fetch(source)
    if (!response.ok) throw Error('Sidewalk widths HTTP ' + response.status)
    return response.json()
  })()
  if (data.features.length >= 50000 || data.features.length < 10000) throw Error('Check city download coverage')
  const blocks = widthsOf(data.features)
  const rows = Object.entries(blocks).map(([id, v]) => '  "' + id + '":' + JSON.stringify(v))
  writeFileSync(file, '{\n' + rows.join(',\n') + '\n}\n')
  console.log(rows.length + ' sidewalk widths from ' + data.features.length + ' street segments')
}

let city
export function blockWidth(road: { cnn: string | number; name: string }) {
  if (!road.cnn || !road.name) return
  city ??= JSON.parse(readFileSync(file, 'utf8'))
  const record = city[road.cnn]
  if (record && record[0] === normalizeStreetName(road.name)) return record
}

// The curb's positive normal points from the road into the walk. Match
// only a parallel centreline across the carriageway, never across a lot.
export function widthAt(a: number[], b: number[], roads) {
  const dx = b[0] - a[0], dz = b[1] - a[1], length = Math.hypot(dx, dz)
  if (length < 120) return 0 // quarter-cells, skip short corner facets
  const nx = -dz / length, nz = dx / length
  const mx = (a[0] + b[0]) / 8, mz = (a[1] + b[1]) / 8
  let nearest = 185, match, opposite = false
  for (const [x, z, ex, ez, block] of roads) {
    const u = ex - x, v = ez - z, l2 = u * u + v * v
    if (!l2 || (u * nx + v * nz) ** 2 > 0.06 * l2) continue
    const t = ((mx - x) * u + (mz - z) * v) / l2
    const over = Math.max(0, -t, t - 1)
    if (over * over * l2 > 30 * 30) continue
    const across = (mx - x - t * u) * nx + (mz - z - t * v) * nz
    // A second parallel carriageway behind the curb makes this
    // ambiguous. In particular, "Both" must not pave the median.
    if (across <= -20 && across >= -185) opposite = true
    if (across < 20 || across >= nearest) continue
    nearest = across
    match = block
  }
  if (opposite || !match) return 0
  const [, feet, side] = match
  if (side) {
    const angle = (side - 1) * Math.PI / 4
    if (nx * Math.sin(angle) - nz * Math.cos(angle) < 0.7) return 0
  }
  return Math.round(feet * 3.048) // one byte in 10 cm cells
}
