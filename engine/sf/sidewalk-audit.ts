// Pinned absolute sections, independent of live survey-window placement.
// Run with node engine/sf/sidewalk-audit.ts --dist engine/dist-sf --out audit.json
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import type { CoreSubset } from '../page/core-abi.d.ts'
import { sites, streetCore, streetRecords, type Section, type StreetCore, type StreetRecord } from './street-core.ts'

/** How a list of measurements spreads. */
export interface Stats { n: number; mean: number; min: number; p05: number; p50: number; p95: number; p99: number; max: number }
/** Where a measurement was taken: a station along the bank, a station and a distance across it, or a point of the city. */
type Where = number | number[] | null
type Recorder = (key: string, value: number, at: Where) => void

export function stats(a: readonly number[]): Stats {
  if (!a.length || a.some((v) => !Number.isFinite(v))) throw Error('Missing street measurements')
  const sorted = a.slice().sort((a, b) => a - b)
  const p = (f: number) => +sorted[Math.floor((sorted.length - 1) * f)].toFixed(6)
  return { n: a.length, mean: +(a.reduce((a, b) => a + b, 0) / a.length).toFixed(6),
    min: p(0), p05: p(0.05), p50: p(0.5), p95: p(0.95), p99: p(0.99), max: p(1) }
}

const distributions = (series: Record<string, number[]>) => Object.fromEntries(Object.entries(series).map(([key, a]) => [key, stats(a)]))

/** Something taller than a step stands on the cell. */
interface Blocked { blocked: true; grass?: undefined; ix?: undefined; iz?: undefined; road?: undefined; walk?: undefined; occupied?: undefined; h?: undefined }
/** Neither walk nor road: grass, or a yard. */
interface Unpaved { grass: boolean; ix: number; iz: number; blocked?: undefined; road?: undefined; walk?: undefined; occupied?: undefined; h?: undefined }
interface Paved {
  road: boolean
  walk: boolean
  /** Whether something is in the way of a person on it. */
  occupied: boolean
  /** The first free cell above it. */
  foot: number
  /** The height a shoe finds, in cells. Undefined where the cell is `occupied`, and where no `detail` was asked for. */
  h: number | undefined
  blocked?: undefined
  grass?: undefined
  ix?: undefined
  iz?: undefined
}
/** What a foot finds at a point of the street. */
export type Contact = Blocked | Unpaved | Paved
/** What `read` asks of a core. */
export type FootCore = CoreSubset<'top_at' | 'ground_at' | 'feet_at' | 'world_kind' | 'world_road_top'>

// Read the live voxel first, exactly as the mover does. Keep the footprint,
// the head clearance and the height separate. A pole counts against the
// route, but its cap isn't a 3 m bump in a slab.
export function read(a: FootCore, x: number, z: number, detail = true): Contact {
  const ix = Math.floor(x), iz = Math.floor(z)
  const kind = a.top_at(ix, iz), material = kind & 15
  const g = a.ground_at(ix, iz), foot = a.feet_at(ix, iz)
  if (foot > g + 2) return { blocked: true }
  const road = material === 6, walk = (kind & 0xff1f) === 0x607
  if (!walk && !road) return { grass: material === 3, ix, iz }
  const support = a.world_kind(ix, foot - 1, iz) & 0xff1f
  const occupied = (walk ? support !== 0x607 : (support & 15) !== 6)
    || [0, 5, 10, 16].some(y => a.world_kind(ix, foot + y, iz))
  return { road, walk, occupied, foot, h: detail && !occupied ? a.world_road_top(x, z, foot) : undefined }
}

// A planted tree pit is permitted only around an actual stem. A bare
// grass cell or a crown alone is never a reason to waive a gap. Retain
// counts of the raw interruptions and of the whole accessible width.
function planted(a: FootCore, { ix, iz, grass }: Contact) {
  if (!grass) return false
  for (let i = -9; i <= 9; i++) for (let j = -9; j <= 9; j++) {
    if (i * i + j * j > 81) continue
    const x = ix + i, z = iz + j
    const g = a.ground_at(x, z)
    if ((a.world_kind(x, g + 4, z) & 15) === 10 && (a.world_kind(x, g + 14, z) & 15) === 10) return true
  }
  return false
}

// Erode the surveyed free space by a circular footprint, then walk the
// whole section. A path can shift up to one cell sideways per forward
// cell. A pole or planter splitting two otherwise wide rows must count.
function through(rows: Uint8Array<ArrayBuffer>[], radius: number) {
  const span = rows[0].length
  let prev = new Uint8Array(span).fill(1)
  for (let i = 0; i < rows.length; i++) {
    const next = new Uint8Array(span)
    centres: for (let j = radius; j < span - radius; j++) {
      if (!prev[j] && !prev[j - 1] && !prev[j + 1]) continue
      for (let k = -radius; k <= radius; k++) {
        const row = rows[i + k]
        if (!row) continue
        const reach = Math.floor(Math.sqrt(radius * radius - k * k))
        for (let x = j - reach; x <= j + reach; x++) if (!row[x]) continue centres
      }
      next[j] = 1
    }
    if (!next.includes(1)) return i
    prev = next
  }
  return -1
}

// An oblique transect can enter and leave a single cell along the
// staircase of a diagonal parcel boundary. Confirm two continuous paved
// neighbours and the open yard quadrant. Never exempt an interior hole,
// a grass/asphalt cell, a narrow passage or more than one sample per row.
function grazedYard(a: FootCore, { ix, iz }: Contact) {
  if (ix === undefined) return false
  const kind = (x: number, z: number) => a.top_at(ix + x, iz + z) & 0xff1f
  const yard = (x: number, z: number) => {
    const k = kind(x, z)
    return (k & 15) === 7 && k !== 0x607 && a.feet_at(ix + x, iz + z) === a.ground_at(ix + x, iz + z) + 1
  }
  if (!yard(0, 0)) return false
  for (const dx of [-1, 1]) for (const dz of [-1, 1]) {
    if (kind(-dx, 0) === 0x607 && kind(0, -dz) === 0x607 && yard(dx, 0) &&
        yard(0, dz) && yard(dx, dz) && yard(2 * dx, 2 * dz)) return true
  }
  return false
}

function section(core: StreetCore, layout: StreetCore, { bank: [x, z, u, v, from, to, width], landings }: Section, record: Recorder) {
  const a = core.api
  const packet = (view: StreetCore) => streetRecords(view.windowAt(Math.floor(x), Math.floor(z)))
  const records = packet(core), cuts = records.filter(r => !r[4] && !r[6])
  // Hold the intended mouths fixed for matched before/after runs. Driveway
  // wings are still in every test of step, crossfall and accessible width.
  const drives = (layout === core ? records : packet(layout))
    .filter(r => !r[4] && r[6] > 0 && r[6] <= 28 && u * r[2] + v * r[3] >= 0.7)
  const rows: { s: number; pad: boolean; h: number | undefined }[] = [], space: Uint8Array<ArrayBuffer>[] = []
  // Fixed 10 cm stations. Include the road shoulder where a return can
  // widen a sidewalk. Count breaks up to the last paved sample before the
  // first wall. The public passage never resumes inside a courtyard.
  for (let s = Math.max(Math.ceil(from) + 3, -500); s <= Math.min(Math.floor(to) - 3, 500); s++) {
    const ax = x + u * s, az = z + v * s
    const pad = landings.some(([px, pz]) => (px - ax) ** 2 + (pz - az) ** 2 < 24 ** 2)
    const at = (d: number, detail?: boolean) => read(a, ax - v * d, az + u * d, detail)
    const driveAt = (d: number) => drives.some(([px, pz, tx, tz, , , half]) => {
      const dx = ax - v * d - px, dz = az + u * d - pz
      return Math.abs(dx * tx + dz * tz) <= half + 17 && Math.abs(dz * tx - dx * tz) <= 9
    })
    const driveRow = driveAt(0)
    const main = at(9), back = at(19)
    record('missing', +!main.walk, s)
    record('obstructed', +!!main.blocked, s)
    record('furniture', +!!main.occupied, s)
    record('asphalt', +!!main.road, s)
    let longest = 0, current = 0, concrete = 0, first: number | undefined, gaps = 0
    const interruptions: Contact[] = [], end = Math.min(width || 55, 70)
    const free = new Uint8Array(21 + end)
    space.push(free)
    // Also cover the rear course, outside the complete transition of
    // fixed crossing approaches, and exclude the narrow curb itself.
    const full = !landings.some(([px, pz]) => (px - ax) ** 2 + (pz - az) ** 2 < 36 ** 2)
    // Below, `h!` is a height that was asked for, on a cell just seen to be paved and free.
    const adjacent: number[] = []
    for (let d = -20; d <= end; d++) {
      const q = at(d, full)
      if (q.blocked) break
      if (q.walk) {
        first ??= d
        concrete++
        gaps = d - first + 1 - concrete
        if (!q.occupied) {
          free[d + 20] = 1
          if (full && d >= first + 3) {
            const n = adjacent.length
            if (n) record('lateralStepMm', Math.abs(q.h! - adjacent[n - 1]) * 100, [s, d])
            if (n >= 10) {
              const slope = Math.abs(q.h! - adjacent[n - 10]) * 10
              record('fullCrossPct', slope, [s, d])
              record(driveRow ? 'driveCrossPct' : 'walkCrossPct', slope, [s, d])
            }
            adjacent.push(q.h!)
          }
          longest = Math.max(longest, ++current)
          continue
        }
      }
      if (first !== undefined && !q.walk) interruptions.push(q)
      adjacent.length = 0
      current = 0
    }
    const trees = longest >= 12 ? interruptions.slice(0, gaps).filter(q => planted(a, q)).length : 0
    record('interruptionsDm', gaps, s)
    record('treePitsDm', trees, s)
    const corner = +(gaps === 1 && !trees && longest >= 12 && grazedYard(a, interruptions[0]))
    record('cornerTouchesDm', corner, s)
    record('gapsDm', gaps - trees - corner, s)
    record('under12Dm', +(longest < 12), s)
    record('clearDm', longest, s)
    record('pavedDm', concrete, s)
    if (!pad && first !== undefined) {
      const road = at(first - 2.5), edge = at(first + 1.5)
      if (road.road && edge.walk && !road.occupied && !edge.occupied) {
        const rise = (edge.h! - road.h!) * 100
        record('allRevealMm', rise, s)
        if (driveAt(first)) record('driveRevealMm', rise, s)
        else {
          record('revealMm', rise, s)
          record('revealErrorMm', Math.abs(rise - 100), s)
        }
      }
    }
    if (!pad && main.walk && back.walk && !main.occupied && !back.occupied) {
      const cross = (back.h! - main.h!) * 10
      record('crossPct', cross, s)
      record('absCrossPct', Math.abs(cross), s)
    }
    rows.push({ s, pad, h: main.walk ? main.h : undefined })
  }
  for (const radius of [3, 4, 5]) {
    const first = through(space, radius)
    record('blocked' + (radius * 20 + 10) + 'Cm', +(first >= 0), rows[first]?.s ?? null)
  }
  for (let i = 10; i < rows.length - 10; i++) {
    const { s, pad, h } = rows[i]
    if (h === undefined) continue
    const [lo, prev, next, hi] = [-10, -1, 1, 10].map(j => rows[i + j].h)
    if (prev !== undefined && next !== undefined) record('kinkMm', Math.abs(h - (prev + next) / 2) * 100, s)
    if (pad || [lo, hi, next, prev].some(q => q === undefined)) continue
    const slope = (hi! - lo!) / 20 // none of the four is undefined: the line above
    record('longitudinalPct', 100 * slope, s)
    record('stepMm', Math.abs((next! - h) - slope) * 100, s)
    record('sagMm', Math.abs(h - (hi! + lo!) / 2) * 100, s)
  }
  for (const [px, pz, tx, tz] of landings) {
    /** Millimetres from the road up to the walk, or undefined where either is not free. */
    const lip: (...line: [x: number, z: number, u: number, v: number, ...rest: number[]]) => number | undefined = (x, z, u, v) => {
      const at = (d: number) => read(a, x - v * d, z + u * d)
      const road = at(-1.5), edge = at(1.5)
      if (edge.walk && road.road && !edge.occupied && !road.occupied) return Math.abs(edge.h! - road.h!) * 100
    }
    const fixed = lip(px, pz, tx, tz)
    record('unmatched', +(fixed === undefined), [px, pz])
    if (fixed !== undefined) record('fixedLipMm', fixed, [px, pz])
    // Where a return moved, follow that one bank a maximum of 2.5 m.
    // Require the same approach and a distinct packet record each time.
    const dist = ([x, z]: StreetRecord) => Math.hypot(x - px, z - pz)
    const cut = cuts.filter(q => q[2] * tx + q[3] * tz > 0.65 && dist(q) < 25)
      .sort((a, b) => dist(a) - dist(b))[0]
    if (cut) cuts.splice(cuts.indexOf(cut), 1)
    const h = cut && lip(...cut)
    record('missingLanding', +(h === undefined), [px, pz])
    if (cut) record('relocatedDm', dist(cut), [px, pz])
    if (h !== undefined) record('rampLipMm', h, cut.slice(0, 2))
  }
}

interface Worst { value: number; at: Where }

export function audit(dist: string, selected: readonly Section[] = sites, reference: string | undefined = dist) {
  const core = streetCore(dist), totals: Record<string, number[]> = {}, records: Record<string, { worst: Record<string, Worst>; stats: Record<string, Stats> }> = {}
  const layout = dist === reference ? core : streetCore(reference)
  if (layout.identity.release !== core.identity.release) throw Error('Different source cities')
  for (const site of selected) {
    const { name, bank: [x, z] } = site
    core.area(x, z, 880)
    if (layout !== core) layout.area(x, z, 880)
    const series: Record<string, number[]> = {}, worst: Record<string, Worst> = {}
    const record: Recorder = (key, n, at) => {
      const group = series[key] ??= []
      const combined = totals[key] ??= []
      group.push(n)
      combined.push(n)
      if (!worst[key] || n > worst[key].value) worst[key] = { value: n, at }
    }
    section(core, layout, site, record)
    records[name] = { worst, stats: distributions(series) }
  }
  const count: Record<string, number> = {}
  for (const key of ['blocked70Cm', 'blocked90Cm', 'blocked110Cm', 'missing', 'asphalt', 'obstructed', 'furniture', 'under12Dm', 'interruptionsDm', 'treePitsDm', 'cornerTouchesDm', 'gapsDm', 'unmatched', 'missingLanding']) {
    count[key] = totals[key]?.reduce((a, b) => a + b, 0) ?? 0
  }
  return { identity: core.identity, layout: layout.identity, count, stats: distributions(totals), records }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dist: { type: 'string' }, out: { type: 'string' }, layout: { type: 'string' }, only: { type: 'string', default: '.' } } })
  if (!values.dist || !values.out) throw Error('Supply --dist and --out')
  const selected = sites.filter((s) => new RegExp(values.only).test(s.name))
  if (!selected.length) throw Error('No matching sections')
  const data = audit(values.dist, selected, values.layout)
  console.table(data.stats)
  console.log(data.count)
  writeFileSync(values.out, JSON.stringify(data, null, 2) + '\n')
}
