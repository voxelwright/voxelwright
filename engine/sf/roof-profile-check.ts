// Headless per-building roof flatness, parapet outline-fidelity detector, and 40-tile census (#1108).
//
// Reads real SF L0 BAY1 tiles through `engine/page/core.wasm` (the actual rendered `feet_at(x, z) - 1`
// 10 cm cells) and checks what a person sees on flat roofs and parapets:
//   1. Distinct heights inside a flat facet — a flat roof is ONE height (`distinctHeights === 1`).
//   2. Parapet outline stray & straightness — a flat roof's parapet sits strictly on the 1-cell outline
//      (`strayCells <= 1.0`) at one uniform height along straight edges (`parapetSpread === 0`).
//
// Those two read only roofs fitted as flat. A roof on several levels keeps its scan's shape, so fourteen are looked
// at by place (`ROOFS` in roof-profile-steps.ts, #1825; `--roofs` runs these alone, `--tiles` and `--dense` leave them out):
//   3. No fin: a crane's boom in the lidar is not a wall of roof, and no pillar is left where its tip was.
//   4. Level decks, and everything a metre high still standing where the scan has it.
//
// Bounds come from what a person should see, never from a baseline run's numbers.
// Fails on raw/unfitted lidar scans (`skyline-day` 207_264, `hill-day-car` 204_263) and passes fitted roofs.
//
// Usage:
//   node engine/sf/roof-profile-check.ts [--dist <dir>] [--tiles 207_264,204_263] [--dense 40]
//                                         [--roofs] [--far] [--compare] [--raw] [--check] [--wasm <path>] [--json <out.json>]
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { parseArgs } from 'node:util'
import type { CoreSubset } from '../page/core-abi.d.ts'
import type { Point, ReleaseManifest, ReleasePointer } from './place-rules.ts'
import { brokenOf, decksOf, finsOf, lostOf, MOST_BROKEN, MOST_LOST, movedOf, roofGrid, ROOFS, type Deck, type RoofGrid } from './roof-profile-steps.ts'

/** The build's own core. Everything but a `--raw` baseline needs `bay_roofs`, `bay_roof_kind` and `bay_roof_parapet`, and is refused below without them. */
type RoofCore = CoreSubset<'bay_room' | 'bay_load' | 'bay_drop' | 'feet_at' | 'bay_roofs' | 'bay_roof_kind' | 'bay_roof_parapet' | 'bay_roof_boxes'>
/** Any core: one from before fitted roofs lacks these. */
type AnyCore = CoreSubset<'bay_room' | 'bay_load' | 'bay_drop' | 'feet_at', 'bay_roofs' | 'bay_roof_kind' | 'bay_roof_parapet' | 'bay_roof_boxes'>

/** A building of a tile: `count` corners from `first` in the tile's `verts`, of which `ringEnd` are its outer ring. `low` and `high` are its box, `base` its foot, in cells. */
export interface SurveyBuilding {
  bi: number
  first: number
  count: number
  ringEnd: number
  /** 0, or the rule of its own that draws it. */
  special: number
  base: number
  low: Point
  high: Point
}
/** The buildings of a BAY1 tile. `verts` has three numbers a corner: x, z and its flags (4: the last of a ring). `wide` is the tile's side with its margin. */
export interface SurveyTile { gstep: number; gx0: number; gz0: number; wide: number; buildings: SurveyBuilding[]; verts: Int32Array<ArrayBuffer> }

type RoofKind = (typeof ROOF_KINDS)[number]
/** What both a tile's numbers and the sum of all have. */
interface RoofCounts {
  buildings: number
  kinds: Record<RoofKind, number>
  boxes: number
  flatChecked: number
  flatSingleHeight: number
  flatMultiHeight: number
  maxDistinctInFlat: number
  parapetChecked: number
  parapetClean: number
  parapetStrayFail: number
  parapetJaggedFail: number
  parapetMissingFail: number
  maxParapetStrayCells: number
  maxParapetSpreadCells: number
}
interface TileRoofs extends RoofCounts {
  decodeMs: number
  sumDistinctInFlat: number
  worstFlat: { bi: number; distinct: number; modeH: number; spanX: number; spanZ: number }[]
}
interface RoofSummary extends RoofCounts {
  mode: string
  tiles: number
  meanDistinctInFlat: number
  decodeMsMedian: number
  decodeMsMean: number
  decodeMsP95: number
  decodeMsTotal: number
  fittedPct?: number
  fallbackPct?: number
}
/** A roof as drawn, clipped to its tile, and as a `whole`. `edge` is the 2 m patch round its place, every cell. */
interface DrawnRoof extends RoofGrid { whole: RoofGrid; edge?: number[] }
/** A roof looked at by place: `wrong` has a line for each fault. */
interface SeenRoof { name: string; tile: string; building: number; decks: Deck[]; broken: number; judgedLevel: boolean; fins: number; lost: number; wrong: string[] }
/** What `--json` writes. Which parts it has is by how this is run. */
interface RoofReport {
  release: string
  tiles: string[]
  roofs?: SeenRoof[]
  /** The roof at a crane's site as the core draws it and as the far model does, cells. */
  distant?: { x: number; z: number; roof: number; far: number; failed: boolean }[]
  raw?: RoofSummary
  fitted?: RoofSummary
  result?: RoofSummary
}

const engineRoot = new URL('..', import.meta.url).pathname

const ROOF_KINDS = ['scan', 'flat', 'shed', 'gable', 'hip'] as const

function resolveRelease(distArg: string | null): { releaseDir: string; bayDir: string | null; releaseId: string } {
  const candidates = distArg
    ? [resolve(distArg)]
    : [
        resolve(engineRoot, 'dist-sf'),
        join(homedir(), '.village/engine/bay/450-city-paint'),
      ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'manifest.json'))) {
      return { releaseDir: dir, bayDir: null, releaseId: dir.split('/').pop()! }
    }
    for (const sub of ['sf/current.json', 'current.json']) {
      const ptrPath = join(dir, sub)
      if (!existsSync(ptrPath)) continue
      const ptr: ReleasePointer = JSON.parse(readFileSync(ptrPath, 'utf8'))
      const base = sub === 'sf/current.json' ? join(dir, 'sf') : dir
      const releaseDir = join(base, 'releases', ptr.release)
      if (existsSync(join(releaseDir, 'manifest.json'))) {
        const bayDir = existsSync(join(dir, 'bay')) ? join(dir, 'bay') : null
        return { releaseDir, bayDir, releaseId: ptr.release }
      }
    }
  }
  throw Error(`Could not locate SF release manifest (checked ${candidates.join(', ')}). Pass --dist <dir>.`)
}

function parseBuildings(bytes: Uint8Array): SurveyTile | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const rd32 = (o: number) => dv.getInt32(o, true)
  const head = Array.from({ length: 16 }, (_, i) => rd32(i * 4))
  if (head[0] !== 0x31594142) return null
  const gstep = head[4], gw = head[5], gx0 = head[6], gz0 = head[7], tw = head[9], nb = head[12], nv = head[13], flags = head[15]
  let off = 64
  off += gw * gw * 2
  off += tw * tw * 2
  off += tw * tw
  off += tw * tw
  if (flags & 1) off += tw * tw * 2
  const rowsOff = off
  off += nb * 24
  const vertsOff = off
  const verts = new Int32Array(nv * 3)
  for (let i = 0; i < nv * 3; i++) verts[i] = rd32(vertsOff + i * 4)
  const buildings = new Array<SurveyBuilding>(nb)
  for (let bi = 0; bi < nb; bi++) {
    const o = rowsOff + bi * 24
    const first = rd32(o)
    const count = rd32(o + 4)
    const style = rd32(o + 16) >>> 0
    const base = rd32(o + 20)
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9
    let ringEnd = count
    for (let i = 0; i < count; i++) {
      const vx = verts[(first + i) * 3]
      const vz = verts[(first + i) * 3 + 1]
      const vf = verts[(first + i) * 3 + 2]
      if (vx < x0) x0 = vx
      if (vx > x1) x1 = vx
      if (vz < z0) z0 = vz
      if (vz > z1) z1 = vz
      if (ringEnd === count && (vf & 4) !== 0) ringEnd = i + 1
    }
    buildings[bi] = {
      bi,
      first,
      count,
      ringEnd,
      special: (style >>> 17) & 3,
      base,
      low: [x0, z0],
      high: [x1, z1],
    }
  }
  const wide = (gw - 1) * gstep
  return { gstep, gx0, gz0, wide, buildings, verts }
}

function probeBuilding(verts: Int32Array<ArrayBuffer>, b: Pick<SurveyBuilding, 'count' | 'first'>, x: number, z: number) {
  const px = x + 0.5, pz = z + 0.5
  let inside = false
  let minD2 = Infinity
  let start = 0
  for (let i = 0; i < b.count; i++) {
    const ai = (b.first + i) * 3
    const ax = verts[ai], az = verts[ai + 1], af = verts[ai + 2]
    const last = (af & 4) !== 0 || i === b.count - 1
    const ci = (b.first + (last ? start : i + 1)) * 3
    const cx = verts[ci], cz = verts[ci + 1]
    if (last) start = i + 1
    if ((az > pz) !== (cz > pz) && px < ax + ((pz - az) / (cz - az)) * (cx - ax)) {
      inside = !inside
    }
    const dx = cx - ax, dz = cz - az
    const len2 = dx * dx + dz * dz
    if (len2 > 0.25) {
      const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2))
      const qx = ax + dx * t, qz = az + dz * t
      const d2 = (px - qx) * (px - qx) + (pz - qz) * (pz - qz)
      if (d2 < minD2) minD2 = d2
    }
  }
  return { inside, far: Math.sqrt(minD2) }
}

function measureTile(api: AnyCore, bytes: Uint8Array, { rawMode = false, measureGeometry = true }: { rawMode?: boolean; measureGeometry?: boolean } = {}): TileRoofs {
  const parsed = parseBuildings(bytes)
  if (!parsed) throw Error('Invalid BAY1 tile')

  if (typeof api.bay_roofs === 'function') {
    api.bay_roofs(rawMode ? 0 : 1)
  }
  const ptr = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes)
  const t0 = performance.now()
  const loaded = api.bay_load()
  const decodeMs = performance.now() - t0
  if (loaded !== 1) throw Error(`bay_load failed (${loaded})`)

  const stats: TileRoofs = {
    decodeMs,
    buildings: parsed.buildings.length,
    kinds: { scan: 0, flat: 0, shed: 0, gable: 0, hip: 0 },
    boxes: 0,
    flatChecked: 0,
    flatSingleHeight: 0,
    flatMultiHeight: 0,
    maxDistinctInFlat: 0,
    sumDistinctInFlat: 0,
    parapetChecked: 0,
    parapetClean: 0,
    parapetStrayFail: 0,
    parapetJaggedFail: 0,
    parapetMissingFail: 0,
    maxParapetStrayCells: 0,
    maxParapetSpreadCells: 0,
    worstFlat: [],
  }

  const hasRoofKind = typeof api.bay_roof_kind === 'function'
  const hasRoofBoxes = typeof api.bay_roof_boxes === 'function'
  if (hasRoofBoxes) stats.boxes = api.bay_roof_boxes!(0)

  const { gx0, gz0, wide, buildings, verts } = parsed
  const inTile = (x: number, z: number) => x >= gx0 && z >= gz0 && x < gx0 + wide && z < gz0 + wide
  const ownedByEarlier = (bi: number, x: number, z: number) => {
    for (let j = 0; j < bi; j++) {
      const ob = buildings[j]
      if (x < ob.low[0] || z < ob.low[1] || x > ob.high[0] || z > ob.high[1]) continue
      if (probeBuilding(verts, ob, x, z).inside) return true
    }
    return false
  }
  for (let bi = 0; bi < buildings.length; bi++) {
    const b = buildings[bi]
    const kindIdx = hasRoofKind ? api.bay_roof_kind!(0, bi) : 0
    const kindName = ROOF_KINDS[kindIdx] ?? 'scan'
    stats.kinds[kindName]++

    if (!measureGeometry) continue
    if (b.special !== 0) continue
    // Only score buildings wholly inside this single loaded tile (avoid scoring 1 m tile-border slivers).
    if (b.low[0] < gx0 || b.high[0] >= gx0 + wide || b.low[1] < gz0 || b.high[1] >= gz0 + wide) continue
    const spanX = b.high[0] - b.low[0]
    const spanZ = b.high[1] - b.low[1]
    if (spanX < 30 || spanZ < 30) continue

    // In fitted mode, inspect every fitted flat roof; in raw/scan mode, inspect every geometrically flat roof.
    if (!rawMode && hasRoofKind && kindIdx !== 1) continue

    // 1. Sample interior flat facet (strictly inside the 1-cell parapet ring, far >= 2.5 cells, within tile).
    const step = Math.max(5, Math.floor(Math.max(spanX, spanZ) / 24))
    const interior: number[] = []
    for (let z = b.low[1] + 2; z < b.high[1] - 2; z += step) {
      for (let x = b.low[0] + 2; x < b.high[0] - 2; x += step) {
        if (!inTile(x, z)) continue
        const pr = probeBuilding(verts, b, x, z)
        if (!pr.inside || pr.far < 2.5 || ownedByEarlier(bi, x, z)) continue
        const h = api.feet_at(x, z) - 1
        if (h >= b.base + 22) interior.push(h)
      }
    }
    if (interior.length < 9) continue

    const sorted = interior.slice().sort((a, c) => a - c)
    const p15 = sorted[Math.floor(sorted.length * 0.15)]
    const p50 = sorted[Math.floor(sorted.length * 0.5)]
    const p85 = sorted[Math.floor(sorted.length * 0.85)]

    // In raw mode (no fitted roof kinds), restrict to genuinely flat-topped buildings (p85 - p15 <= 6 cells = 0.6 m).
    if ((rawMode || !hasRoofKind) && p85 - p15 > 6) continue

    // Mode height of interior deck (excluding rooftop boxes >= mode + 10 cells).
    const counts = new Map<number, number>()
    let modeH = p50, modeCnt = 0
    for (const h of interior) {
      const c = (counts.get(h) ?? 0) + 1
      counts.set(h, c)
      if (c > modeCnt) { modeCnt = c; modeH = h }
    }
    // Distinct heights inside the flat facet (ignoring rooftop boxes >= modeH + 10).
    const deckSet = new Set<number>()
    for (const h of interior) {
      if (h < modeH + 10) deckSet.add(h)
    }
    if (deckSet.size === 0) continue

    stats.flatChecked++
    stats.sumDistinctInFlat += deckSet.size
    if (deckSet.size > stats.maxDistinctInFlat) stats.maxDistinctInFlat = deckSet.size
    if (deckSet.size === 1) {
      stats.flatSingleHeight++
    } else {
      stats.flatMultiHeight++
      if (stats.worstFlat.length < 8) {
        stats.worstFlat.push({ bi, distinct: deckSet.size, modeH, spanX, spanZ })
      }
    }

    // 2. Measure parapet outline stray distance & uniformity along straight outer edges (>= 3 m).
    // A fitted rim rises up to 10 cells, level with the lowest rooftop box, so the edge is measured up to the
    // roof's own rim; a scanned roof has none to report.
    const rim = rawMode ? -1 : api.bay_roof_parapet!(0, bi) // (only `--raw` takes a core without it)
    const rimTop = modeH + Math.max(9, rim)
    let maxStray = 0
    const edgeHeights: number[] = []
    let edgeCells = 0 // outline cells sampled, whatever height they turned out to be
    let checkedEdges = 0
    for (let ei = 0; ei < b.ringEnd; ei++) {
      const ai = (b.first + ei) * 3
      const ci = (b.first + ((ei + 1) % b.ringEnd)) * 3
      const ax = verts[ai], az = verts[ai + 1]
      const cx = verts[ci], cz = verts[ci + 1]
      const dx = cx - ax, dz = cz - az
      const len = Math.hypot(dx, dz)
      if (len < 30) continue
      const mx = (ax + cx) * 0.5, mz = (az + cz) * 0.5
      let nx = -dz / len, nz = dx / len
      if (!probeBuilding(verts, b, Math.floor(mx + nx * 3), Math.floor(mz + nz * 3)).inside) {
        nx = -nx; nz = -nz
        if (!probeBuilding(verts, b, Math.floor(mx + nx * 3), Math.floor(mz + nz * 3)).inside) continue
      }
      checkedEdges++
      for (const frac of [0.2, 0.4, 0.6, 0.8]) {
        const bx = ax + dx * frac, bz = az + dz * frac
        // Check outer cell (d = 0.5) and inward band (d = 1.5..5.5).
        const x0 = Math.floor(bx + nx * 0.5), z0 = Math.floor(bz + nz * 0.5)
        if (inTile(x0, z0)) {
          const pr0 = probeBuilding(verts, b, x0, z0)
          if (pr0.inside && pr0.far <= 1.0 && !ownedByEarlier(bi, x0, z0)) {
            edgeCells++
            const h0 = api.feet_at(x0, z0) - 1
            if (h0 >= b.base + 22 && h0 <= rimTop) edgeHeights.push(h0)
          }
        }
        for (const d of [1.5, 2.5, 3.5, 4.5, 5.5]) {
          const xi = Math.floor(bx + nx * d), zi = Math.floor(bz + nz * d)
          if (!inTile(xi, zi)) continue
          const pri = probeBuilding(verts, b, xi, zi)
          if (!pri.inside || pri.far <= 1.05 || ownedByEarlier(bi, xi, zi)) continue
          const hi = api.feet_at(xi, zi) - 1
          // Raised parapet-band rim (above deck, below rooftop box threshold) straying > 1 cell inward!
          if (hi > modeH && hi < modeH + 10) {
            if (pri.far > maxStray) maxStray = pri.far
          }
        }
      }
    }
    // A declared rim with enough outline to look at is judged even when too few of those cells hold a height
    // a rim could have: skipping it would pass a roof whose rim never got drawn.
    const rimUnseen = rim > 0 && edgeCells >= 4 && edgeHeights.length < 4
    if (checkedEdges > 0 && (edgeHeights.length >= 4 || rimUnseen)) {
      stats.parapetChecked++
      const minE = Math.min(...edgeHeights)
      const maxE = Math.max(...edgeHeights)
      const spread = edgeHeights.length ? maxE - minE : 0
      if (maxStray > stats.maxParapetStrayCells) stats.maxParapetStrayCells = maxStray
      if (spread > stats.maxParapetSpreadCells) stats.maxParapetSpreadCells = spread
      const strayBad = maxStray > 1.05
      const jaggedBad = spread > 0
      // A roof the fitter gave a rim must show it: a bare deck edge has no spread either.
      const missingBad = rimUnseen || (rim > 0 && minE !== modeH + rim)
      if (strayBad) stats.parapetStrayFail++
      if (jaggedBad) stats.parapetJaggedFail++
      if (missingBad) stats.parapetMissingFail++
      if (!strayBad && !jaggedBad && !missingBad) stats.parapetClean++
    }
  }

  api.bay_drop(parsed.gx0, parsed.gz0, parsed.gstep)
  return stats
}

function summarize(name: string, results: TileRoofs[]): RoofSummary {
  const sum: RoofSummary = {
    mode: name,
    tiles: results.length,
    buildings: 0,
    kinds: { scan: 0, flat: 0, shed: 0, gable: 0, hip: 0 },
    boxes: 0,
    flatChecked: 0,
    flatSingleHeight: 0,
    flatMultiHeight: 0,
    maxDistinctInFlat: 0,
    meanDistinctInFlat: 0,
    parapetChecked: 0,
    parapetClean: 0,
    parapetStrayFail: 0,
    parapetJaggedFail: 0,
    parapetMissingFail: 0,
    maxParapetStrayCells: 0,
    maxParapetSpreadCells: 0,
    decodeMsMedian: 0,
    decodeMsMean: 0,
    decodeMsP95: 0,
    decodeMsTotal: 0,
  }
  let sumDist = 0
  const times: number[] = []
  for (const r of results) {
    sum.buildings += r.buildings
    for (const k of ROOF_KINDS) sum.kinds[k] += r.kinds[k]
    sum.boxes += r.boxes
    sum.flatChecked += r.flatChecked
    sum.flatSingleHeight += r.flatSingleHeight
    sum.flatMultiHeight += r.flatMultiHeight
    sumDist += r.sumDistinctInFlat
    if (r.maxDistinctInFlat > sum.maxDistinctInFlat) sum.maxDistinctInFlat = r.maxDistinctInFlat
    sum.parapetChecked += r.parapetChecked
    sum.parapetClean += r.parapetClean
    sum.parapetStrayFail += r.parapetStrayFail
    sum.parapetJaggedFail += r.parapetJaggedFail
    sum.parapetMissingFail += r.parapetMissingFail
    if (r.maxParapetStrayCells > sum.maxParapetStrayCells) sum.maxParapetStrayCells = r.maxParapetStrayCells
    if (r.maxParapetSpreadCells > sum.maxParapetSpreadCells) sum.maxParapetSpreadCells = r.maxParapetSpreadCells
    times.push(r.decodeMs)
  }
  times.sort((a, b) => a - b)
  sum.decodeMsTotal = +times.reduce((a, b) => a + b, 0).toFixed(2)
  sum.decodeMsMean = +(sum.decodeMsTotal / Math.max(1, times.length)).toFixed(2)
  sum.decodeMsMedian = +(times[Math.floor(times.length / 2)] ?? 0).toFixed(2)
  sum.decodeMsP95 = +(times[Math.min(times.length - 1, Math.floor(times.length * 0.95))] ?? 0).toFixed(2)
  sum.meanDistinctInFlat = +(sumDist / Math.max(1, sum.flatChecked)).toFixed(2)
  const fitted = sum.kinds.flat + sum.kinds.shed + sum.kinds.gable + sum.kinds.hip
  sum.fittedPct = +((100 * fitted) / Math.max(1, sum.buildings)).toFixed(1)
  sum.fallbackPct = +((100 * sum.kinds.scan) / Math.max(1, sum.buildings)).toFixed(1)
  sum.maxParapetStrayCells = +sum.maxParapetStrayCells.toFixed(2)
  return sum
}

const { values } = parseArgs({
  options: {
    dist: { type: 'string' },
    tiles: { type: 'string' },
    dense: { type: 'string' },
    far: { type: 'boolean', default: false },
    roofs: { type: 'boolean', default: false },
    compare: { type: 'boolean', default: false },
    raw: { type: 'boolean', default: false },
    check: { type: 'boolean', default: false },
    wasm: { type: 'string' },
    json: { type: 'string' },
  },
})

if (values.compare && values.check) {
  console.error('roof-profile-check: --check judges one mode, so run it without --compare')
  process.exit(2)
}

if (values.far && !values.roofs) throw Error('use --far with --roofs to compare the distant model at the crane sites')
if (values.roofs && (values.tiles || values.dense || values.compare || values.raw)) {
  console.error('roof-profile-check: --roofs runs the roofs looked at by place alone, so run it without --tiles, --dense, --compare or --raw')
  process.exit(2)
}

const { releaseDir, releaseId } = resolveRelease(values.dist ?? null)
// (The release's own, sf/release.py: each has the finest level.)
const manifest: ReleaseManifest = JSON.parse(readFileSync(join(releaseDir, 'manifest.json'), 'utf8'))
const level0 = manifest.levels.find((l) => l.level === 0)!
let tileKeys: string[]
if (values.tiles) {
  tileKeys = values.tiles.split(',').filter(Boolean)
} else if (values.dense) {
  const n = Math.max(1, Number(values.dense))
  tileKeys = Object.keys(level0.tiles)
    .map((k) => ({ k, sz: statSync(join(releaseDir, level0.tiles[k].path)).size }))
    .sort((a, b) => b.sz - a.sz)
    .slice(0, n)
    .map((x) => x.k)
} else {
  // Default: skyline-day (207_264) and hill-day-car (204_263) Style C anchor tiles.
  tileKeys = ['207_264', '204_263']
}

const wasmPath = values.wasm ? resolve(values.wasm) : join(engineRoot, 'page/core.wasm')
const wasmMod = await WebAssembly.compile(readFileSync(wasmPath))
// A core from before fitted roofs would score its lidar scan as "fitted". It can still take a `--raw` baseline.
const exported = new Set(WebAssembly.Module.exports(wasmMod).map((e) => e.name))
const missing = ['bay_roofs', 'bay_roof_kind', 'bay_roof_parapet'].filter((n) => !exported.has(n))
if ((values.compare || !values.raw) && missing.length) {
  console.error(`roof-profile-check: ${wasmPath} has no ${missing.join(', ')}, so it cannot measure fitted roofs (use --raw for a baseline)`)
  process.exit(2)
}
const tileBytes = tileKeys.map((k) => {
  const entry = level0.tiles[k]
  if (!entry) throw Error(`Tile ${k} not found in manifest`)
  return { key: k, bytes: readFileSync(join(releaseDir, entry.path)) }
})

async function runMode(modeName: string, rawMode: boolean, measureGeometry: boolean) {
  const api = (await WebAssembly.instantiate(wasmMod, {})).exports as AnyCore
  // Warm up JIT/wasm once on the first tile so decode timings reflect steady-state worker cost.
  measureTile(api, tileBytes[0].bytes, { rawMode, measureGeometry: false })
  const results: TileRoofs[] = []
  for (const { bytes } of tileBytes) {
    results.push(measureTile(api, bytes, { rawMode, measureGeometry }))
  }
  return summarize(modeName, results)
}

/** The roofs looked at by place, each with what is wrong with it. */
async function lookAtRoofs(): Promise<SeenRoof[]> {
  const fresh = async () => (await WebAssembly.instantiate(wasmMod, {})).exports as RoofCore
  const [drawn, raw] = [await fresh(), await fresh()]
  return ROOFS.map(({ name, at: [x, z], level = false, fin = false, checkEdge = false }) => {
    const key = `${Math.floor(x / level0.size)}_${Math.floor(z / level0.size)}`
    const entry = level0.tiles[key]
    if (!entry) throw Error(`${name}: tile ${key} is not in the release`)
    const bytes = readFileSync(join(releaseDir, entry.path))
    // (Here and below: a release's finest level is all BAY1 tiles.)
    const parsed = parseBuildings(bytes)!
    const b = parsed.buildings.find((one) => probeBuilding(parsed.verts, one, x, z).inside)
    if (!b) throw Error(`${name}: no building at ${x}, ${z} in tile ${key}`)
    // A fin does not end at a tile's edge, so for those a building that tiles cut is looked at whole, as a player sees it.
    const at = (v: number) => Math.floor(v / level0.size), tiles: Uint8Array[] = []
    for (let tz = at(b.low[1]); tz <= at(b.high[1]); tz++) for (let tx = at(b.low[0]); tx <= at(b.high[0]); tx++) {
      const one = level0.tiles[`${tx}_${tz}`]
      if (one) tiles.push(readFileSync(join(releaseDir, one.path)))
    }
    const [seen, scan] = ([[drawn, 1], [raw, 0]] satisfies [RoofCore, number][]).map(([api, fit]) => {
      api.bay_roofs(fit)
      for (const tile of tiles) {
        const ptr = api.bay_room(tile.length) // first: it can move the memory
        new Uint8Array(api.memory.buffer, ptr, tile.length).set(tile)
        if (api.bay_load() < 1) throw Error(`${name}: bay_load failed`)
      }
      // (The roof's place is inside the building and the tile, so neither is empty.)
      const grid: DrawnRoof = { ...roofGrid(api, parsed, b)!, whole: roofGrid(api, parsed, b, true)! }
      // At a tower a single cell can switch between the eave and a low deck.
      // A half-metre grid or an area threshold misses that vertical cliff.
      if (checkEdge) grid.edge = Array.from({ length: 21 * 21 }, (_, i) =>
        api.feet_at(x + i % 21 - 10, z + Math.floor(i / 21) - 10))
      for (const { gx0, gz0, gstep } of tiles.map(parseBuildings) as SurveyTile[]) api.bay_drop(gx0, gz0, gstep)
      return grid
    })
    const decks = decksOf(seen), fins = finsOf(seen.whole), moved = movedOf(decks, decksOf(scan))
    const broken = +brokenOf(seen, decks).toFixed(3), lost = lostOf(seen, scan)
    const shift = checkEdge ? Math.max(...seen.edge!.map((height, i) => Math.abs(height - scan.edge![i]))) : 0
    const wrong = [
      ...(shift > 30 ? [`a roof edge moved ${shift / 10} m`] : []),
      ...(fin ? [] : fins).map((f) => `a fin ${f.longM} m long climbs ${f.climbM} m, ${f.overM} m over the roof beside it`),
      ...(level && broken > MOST_BROKEN ? [`${Math.round(broken * 100)}% of its decks is broken`] : []),
      ...(lost > MOST_LOST ? [`a thing of ${lost} m² is drawn a metre or more from its scan`] : []),
      ...moved.map((d) => `the deck at ${d.at} is gone`),
    ]
    return { name, tile: key, building: b.bi, decks, broken, judgedLevel: level, fins: fins.length, lost, wrong }
  })
}

const out: RoofReport = { release: releaseId.slice(0, 12), tiles: tileKeys }
let roofsWrong = 0
if (values.roofs || !(values.tiles || values.dense || values.compare || values.raw)) {
  out.roofs = await lookAtRoofs()
  for (const r of out.roofs) {
    console.log(`${r.wrong.length ? 'FAIL' : 'ok  '} ${r.name} (${r.tile} #${r.building}): ${r.wrong.join('; ') || `${Math.round(r.broken * 100)}% broken${r.judgedLevel ? '' : ' (not judged)'}, ${r.lost} m² lost, ${r.fins ? `${r.fins} fin (not judged)` : 'no fin'}`}`)
    if (r.wrong.length) roofsWrong++
  }
  if (values.check && roofsWrong) {
    console.error(`FAIL roof-profile-check: ${roofsWrong}/${out.roofs.length} roofs looked at by place`)
    process.exitCode = 1
  } else if (values.check) console.log(`PASS roof-profile-check: ${out.roofs.length}/${out.roofs.length} roofs looked at by place`)
}
if (values.roofs) {
  // The far faces are separately baked. A new core can fix the nearby
  // skyline while an old release still draws the cranes beyond 500 m.
  if (values.far) {
    const { striker } = await import('./far/strike.ts')
    const strike = striker(releaseDir)
    const near = (await WebAssembly.instantiate(wasmMod, {})).exports as RoofCore
    near.bay_roofs(1)
    const loaded = new Set<string>()
    out.distant = []
    for (const [x, z] of [[524915, 699995], [525025, 699995], [525015, 700005], [511485, 688485], [511495, 688515]]) {
      const key = `${Math.floor(x / level0.size)}_${Math.floor(z / level0.size)}`
      if (!loaded.has(key)) {
        const bytes = readFileSync(join(releaseDir, level0.tiles[key].path))
        const ptr = near.bay_room(bytes.length)
        new Uint8Array(near.memory.buffer, ptr, bytes.length).set(bytes)
        if (near.bay_load() < 1) throw Error(`could not load ${key}`)
        loaded.add(key)
      }
      const roof = near.feet_at(x, z) - 1
      const hit = strike([x, 2000, z], [0, -1, 0], 2000)
      if (!hit) throw Error(`no distant roof at ${x}, ${z}`)
      const far = hit.at[1]
      const failed = Math.abs(far - roof) >= 200 // same 20 m rise as the near fin detector
      out.distant.push({ x, z, roof, far, failed })
      console.log(`${failed ? 'FAIL' : 'ok  '} crane site ${x}, ${z}: near ${roof / 10} m, distant ${far / 10} m`)
      if (failed && values.check) process.exitCode = 1
    }
  }
} else if (values.compare) {
  const geom = tileKeys.length <= 10
  out.raw = await runMode('raw', true, geom)
  out.fitted = await runMode('fitted', false, geom)
  console.log(JSON.stringify(out, null, 2))
} else {
  const sum = await runMode(values.raw ? 'raw' : 'fitted', values.raw, true)
  out.result = sum
  console.log(JSON.stringify(out, null, 2))
  if (values.check) {
    const pass =
      sum.flatChecked > 0 &&
      sum.flatMultiHeight === 0 &&
      sum.parapetStrayFail === 0 &&
      sum.parapetJaggedFail === 0 &&
      sum.parapetMissingFail === 0
    if (!pass) {
      console.error(
        `FAIL roof-profile-check: flatMultiHeight=${sum.flatMultiHeight}/${sum.flatChecked} (maxDistinct=${sum.maxDistinctInFlat}), parapetStrayFail=${sum.parapetStrayFail}/${sum.parapetChecked} (maxStray=${sum.maxParapetStrayCells} cells), parapetJaggedFail=${sum.parapetJaggedFail}/${sum.parapetChecked} (maxSpread=${sum.maxParapetSpreadCells} cells), parapetMissingFail=${sum.parapetMissingFail}/${sum.parapetChecked}`,
      )
      process.exit(1)
    }
    console.log(
      `PASS roof-profile-check: ${sum.flatSingleHeight}/${sum.flatChecked} flat roofs single-height, ${sum.parapetClean}/${sum.parapetChecked} parapets crisp on outline (<= 1.0 cell stray, 0 spread)`,
    )
  }
}

if (values.json) {
  writeFileSync(values.json, JSON.stringify(out, null, 2) + '\n')
}
