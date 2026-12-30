/// <reference lib="es2024.collection" />
// Offline survey only (#2580). Pass the complete selection (including every wing)
// and its release. Results parallel the records, with absolute, unrounded game Y
// in 10 cm cells. A null leaves the roof undecided. No rules or homes are installed.
// Only the level-zero tile containing the bounds midpoint can speak for a lot.
// Read it once for the group and drop it before the next. A missing outline or
// tile entry abstains. Corrupt pinned inputs throw instead of changing the sample.
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { give, openCore, ORN_SECONDARY_WING, type HouseRecord, type OfflineCore } from './houses.ts'
import { buildingKey, type ReleaseFile, type ReleaseLevel, type ReleasePointer } from './place-rules.ts'

/** What the survey reads of a home's record. */
export type SurveyedHome = Pick<HouseRecord, 'id' | 'replaces' | 'corner' | 'toward' | 'depth' | 'ornament'>
/** A measured gable's two heights: cells over the datum, not rounded. */
export interface GableRoof { eave: number; ridge: number }
/** A loaded BAY1 tile: its corner (`x`, `z`), and its roof heights, `tw` samples of 50 cm each way from (`tx`, `tz`), at byte `top`. */
interface SurveyTile {
  bytes: Buffer
  x: number
  z: number
  /** The building with these bounds, null where two have them. */
  index: Map<string, number | null>
  tw: number
  tx: number
  tz: number
  top: number
}

function checked(file: string, digest: string) {
  const bytes = readFileSync(file)
  if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('wrong survey digest')
  return bytes
}

// A robust fit can bridge a flattened end or a gap. Require the raw 50 cm
// samples to agree with both slopes down the front and back of the plan.
// These checks can veto a fit. Only roofs.rs supplies the two heights.
function supported(tile: SurveyTile, home: SurveyedHome, c: number, s: number, width: number, ridge: number, slope: number) {
  const [x, z] = home.corner, [x0, z0, x1, z1] = home.replaces
  const { bytes, tx, tz, tw, top } = tile
  if (x0 < tx || z0 < tz || x1 > tx + 5 * tw || z1 > tz + 5 * tw) return false
  // Bound the raw check independently of tile dimensions.
  if ((Math.ceil((x1 - x0) / 5) + 1) * (Math.ceil((z1 - z0) / 5) + 1) > 40000) return false
  // u runs across the facade, v from the street to the back, each in [0,1].
  // Use the same 5.5-cell residual tolerance as the Rust fitter.
  const front: boolean[] = [], middle: boolean[] = [], ends: number[][] = [[], []]
  const bands = Array.from({ length: 10 }, () => ({ heights: [] as number[], inliers: 0 }))
  for (let j = Math.floor((z0 - tz) / 5); j < (z1 - tz) / 5; j++) {
    for (let i = Math.floor((x0 - tx) / 5); i < (x1 - tx) / 5; i++) {
      const dx = tx + 5 * (i + .5) - x, dz = tz + 5 * (j + .5) - z
      const u = (dx * c + dz * s) / width, v = (dz * c - dx * s) / home.depth
      if (u < .05 || u >= .95 || v < 0 || v >= 1) continue
      const h = bytes.readInt16LE(top + 2 * (j * tw + i))
      const expected = ridge - slope * width * Math.abs(u - .5)
      const agrees = Math.abs(h - expected) <= 5.5
      // A short hip facing the street or a central break can survive the
      // whole-roof fit. Check the ridge directly at both locations.
      if (Math.abs(u - .5) <= .1) {
        if (v * home.depth >= 5 && v < .12 && v * home.depth < width / 4) front.push(agrees)
        if (Math.abs(v - .5) < .05) middle.push(agrees)
      }
      if (v < .05 || v >= .95) continue
      if (v < .25 || v >= .75) ends[v < .5 ? 0 : 1].push(h)
      if (v < .15 || v >= .85) continue
      const band = bands[Math.floor((u - .05) / .18) + (v < .5 ? 0 : 5)]
      band.heights.push(h)
      if (agrees) band.inliers++
    }
  }
  for (const strip of [front, middle]) {
    if (strip.length < 4 || strip.filter(Boolean).length * 2 <= strip.length) return false
  }
  // Flat or unmeasured outer quarters can hide behind a good interior fit.
  for (const end of ends) {
    end.sort((a, b) => a - b)
    const trim = Math.floor(end.length / 5)
    if (end.length < 10 || end[trim] === -32768 || end[end.length - 1 - trim] - end[trim] < 5) return false
  }
  // Require a majority in every band and strong agreement across each half.
  for (const start of [0, 5]) {
    const section: number[] = []
    let valid = 0, total = 0
    for (let k = 0; k < 5; k++) {
      const { heights, inliers } = bands[start + k]
      if (heights.length < 4 || inliers * 2 <= heights.length) return false
      valid += inliers
      total += heights.length
      heights.sort((a, b) => a - b)
      const mid = heights.length >> 1
      section.push((heights[mid] + heights[(heights.length - 1) >> 1]) / 2)
    }
    if (valid < .8 * total) return false
    const [a, b, peak, d, e] = section
    if (!(a < b && b < peak && peak > d && d > e && peak - Math.max(a, e) >= 8)) return false
  }
  return true
}

function section(core: OfflineCore, tile: SurveyTile, bi: number, home: SurveyedHome): GableRoof | null {
  const [eave, ridge, cx, cz, nx, nz, slope, offset, depth] =
    Array.from({ length: 9 }, (_, k) => core.bay_roof_section(0, bi, k + 4))
  if (![eave, ridge, cx, cz, nx, nz, slope, offset, depth].every(Number.isFinite) || ridge <= eave || slope <= 0) return null
  const [x, z] = home.corner, [a, b] = home.toward
  const width = Math.hypot(a - x, b - z)
  if (!(width > 0 && home.depth > 0) || ![width, home.depth].every(Number.isFinite)) return null
  const c = (a - x) / width, s = (b - z) / width
  const dx = x + (c * width - s * home.depth) / 2 - cx
  const dz = z + (s * width + c * home.depth) / 2 - cz
  // The normal may point either way along the facade. Limit drift at both
  // ends of the ridge to one scan interval, including any angular error.
  const drift = Math.abs(dx * nx + dz * nz - offset) + .5 * home.depth * Math.abs(c * nz - s * nx)
  const span = 2 * ((ridge - eave) / slope - Math.abs(offset))
  if (Math.abs(c * nx + s * nz) < .998 || Math.abs(offset) > 3 || drift > 5 ||
    Math.abs(dx * nz - dz * nx) > 5 || Math.abs(span - width) > Math.min(5, .05 * width) ||
    Math.abs(depth - home.depth) > Math.min(10, .1 * depth)) return null
  return supported(tile, home, c, s, width, ridge, slope) ? { eave, ridge } : null
}

function load(core: OfflineCore, file: string, meta: ReleaseFile, id: string, size: number): SurveyTile {
  // Match the core's BAY1 cap before allocating the staging buffer.
  if (meta.bytes < 64 || meta.bytes > (256 << 20) || statSync(file).size !== meta.bytes) {
    throw new Error('wrong survey size or digest')
  }
  const bytes = checked(file, meta.sha256)
  const h = (i: number) => bytes.readInt32LE(4 * i)
  const x = h(6), z = h(7)
  if (h(0) !== 0x31594142 || h(1) !== x || h(2) !== z || h(3) !== size ||
    h(4) !== 10 || (h(5) - 1) * 10 !== size || h(8) !== 5 || [x / size, z / size].join('_') !== id) {
    throw new Error('wrong BAY1 survey tile')
  }
  give(core, bytes, () => {
    if (core.bay_load() !== 1) throw new Error('cannot load one BAY1 tile')
    return 1
  }, 'survey')
  // Never choose a first or last match, even if only one of the copies fits.
  const index = new Map<string, number | null>()
  for (let bi = 0; bi < h(12); bi++) {
    const bounds = Array.from({ length: 4 }, (_, k) => core.bay_roof_section(0, bi, k)).join()
    index.set(bounds, index.has(bounds) ? null : bi)
  }
  return { bytes, x, z, index, tw: h(9), tx: h(10), tz: h(11), top: 64 + 2 * h(5) ** 2 }
}

export interface GableSurvey { /** A built city. */ dist: string; /** The one it has to hold. */ release: string; homes: readonly SurveyedHome[]; wasm?: string | URL }

/** A roof for each home, in their order. */
export function surveyGables({ dist, release, homes, wasm = new URL('../page/core.wasm', import.meta.url) }: GableSurvey): (GableRoof | null)[] {
  // (JSON.parse reads the bytes as text by itself, here and below.)
  const pin: ReleasePointer = JSON.parse(readFileSync(join(dist, 'sf/current.json')) as Buffer & string)
  if (!release || pin.release !== release) throw new Error('survey release mismatch')
  const manifest = join(dist, 'sf', pin.manifest)
  const levels: ReleaseLevel[] = JSON.parse(checked(manifest, release) as Buffer & string).levels.filter((l: ReleaseLevel) => l.level === 0)
  const { size, tiles } = levels[0] ?? {}
  if (levels.length !== 1 || !tiles || !Number.isInteger(size) || size <= 0) throw new Error('invalid survey level')
  const result: (GableRoof | null)[] = homes.map(() => null)
  const owners = new Map<string, number[]>()
  const lots = Map.groupBy(homes.keys(), (i) => homes[i].replaces.join())
  for (const indices of lots.values()) {
    if (indices.length !== 1) continue
    const [i] = indices, h = homes[i]
    const [x0, z0, x1, z1] = h.replaces
    // Census keys saturate at both corner limits and the 11-bit size limit.
    const limit = 1 << 20
    if ((h.ornament! & ORN_SECONDARY_WING) || h.replaces.length !== 4 || !h.replaces.every(Number.isInteger) ||
      x0 <= -limit || z0 <= -limit || x0 >= limit - 1 || z0 >= limit - 1 ||
      x1 <= x0 || z1 <= z0 || x1 - x0 >= 2047 || z1 - z0 >= 2047 ||
      buildingKey(h.replaces).toString(16).padStart(16, '0') !== h.id) continue
    const id = [Math.floor((x0 + x1) / (2 * size)), Math.floor((z0 + z1) / (2 * size))].join('_')
    if (!tiles[id]) continue
    if (!owners.has(id)) owners.set(id, [])
    owners.get(id)!.push(i)
  }
  if (!owners.size) return result
  const core = openCore(wasm) as OfflineCore // the next line refuses another
  if (!core.bay_roof_section) throw new Error('survey requires a core built with offline-tools')
  core.bay_roofs(1)
  for (const [id, indices] of owners) {
    const tile = load(core, join(dirname(manifest), tiles[id].path), tiles[id], id, size)
    for (const i of indices) {
      const bi = tile.index.get(homes[i].replaces.join())
      if (bi != null) result[i] = section(core, tile, bi, homes[i])
    }
    if (core.bay_drop(tile.x, tile.z, 10) !== 0) throw new Error('survey tile still loaded')
  }
  return result
}
