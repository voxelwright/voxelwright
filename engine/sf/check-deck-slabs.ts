// Bridge decks standing as low slabs over ground motorway lanes (#2265).
//
//   node engine/sf/check-deck-slabs.ts --dist <dist> [--core engine/page/core.wasm] [--tiles 208_291,208_292] [--json out.json]
//
// A freeway is one graded surface. Where an elevated span's deck reaches sideways over a separate ground carriageway
// (a half-width the bridge survey measured off lidar that ran onto the neighbouring road, or a span end that overlaps
// the ground it lands on), the deck stands 0.2-2.5 m over those lanes: too low to drive under, too high to drive
// over. Seen from the road it is a sidewalk-height slab or a stair of dark bands across the left lanes, and traffic
// stops against it. check-highway-grades.ts never sees it: it skips every lane sample with a deck over it and reads
// only the #1824 corridor.
//
// For each ground motorway way (bridge=no, tunnel=no, layer 0) in the release's street graphs, sample it every metre
// along at the centre of each of its lanes (LANE cells wide, so a five-lane carriageway is read at 0, ±3.5 and ±7 m),
// and ask the core for any layer-1..4 deck there (the road rides any layer-0 deck under it, so that counts as its
// ground). A deck whose driving surface is 2..25 cells (20 cm to 2.5 m) over the ground is a slab sample. A tile fails
// with SLAB_MIN or more. Skip stations within LANDING cells of a bridge way's end only on ground ways that share
// that node. A way's segment is read once, whichever way round and whichever square's graph lists it.
import { parseArgs } from 'node:util'
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CoreExports } from '../page/core-abi.d.ts'
import type { ReleasePointer } from './place-rules.ts'
import type { Point } from './road-surface.ts'
import type { LoadedTile, SurveyedRoad } from './shapes.ts'

/** What is read of a road in a street graph. The lanes and the line are read as if a graph could leave them out. */
export type GradedRoad = Pick<SurveyedRoad, 'id' | 'highway' | 'bridge' | 'tunnel'> & { layer?: string | number; lanes?: number; name?: string; line?: Point[] }
/** A piece of a ground motorway between the OSM nodes `a` and `b`. */
export interface GroundSegment { way: string; a: string; b: string; name: string; lanes: number; hw: string; line: Point[] }
/** Where a bridge comes down on each ground way, by the way's id. */
export type Landings = Map<string, Point[]>
/** A deck `over` cells above the ground, `off` cells across from the middle of the way. */
export interface Slab { over: number; x: number; z: number; off: number; way: string; name: string }
export interface TileSlabs { tile: string; samples: number; slabs: number; worst: Slab | null }
/** The ground's height and that of each deck's driving surface over it, in cells. */
export interface LaneProbe { ground: number; decks: number[] }

export const TILE = 2500
export const LANE = 35
export const SLAB_LO = 2, SLAB_HI = 25, SLAB_MIN = 20, LANDING = 60

/** Signed offsets (cells) of each lane's centre across a carriageway of `lanes` lanes. */
export const laneOffsets = (lanes?: number | string) => {
  const n = Math.max(1, Math.round(Number(lanes) || 1))
  return Array.from({ length: n }, (_, k) => (k - (n - 1) / 2) * LANE)
}

/** One key for a way's segment whichever way round its graph lists the two nodes (ids compared as numbers). */
export const segmentKey = (id: string) => {
  const [way, a, b] = String(id).split('/')
  const [lo, hi] = BigInt(a) <= BigInt(b) ? [a, b] : [b, a]
  return `${way}/${lo}/${hi}`
}

/** Ground motorway segments and their connected bridge landings, grouped by ground way. */
export function groundSegments(graphs: readonly { roads?: GradedRoad[] }[]): { segs: Map<string, GroundSegment>; landings: Landings } {
  const segs = new Map<string, GroundSegment>()
  const bridges = new Set<string>()
  const bridgeNodes = new Map<string, string | null>()
  for (const g of graphs) {
    for (const r of g.roads ?? []) {
      if (!r.line || r.line.length < 2) continue
      if (r.bridge === 'yes') {
        const key = segmentKey(r.id)
        if (bridges.has(key)) continue
        bridges.add(key)
        // A node seen on two distinct segments of this bridge way is internal, even across graph squares.
        const [way, a, b] = key.split('/')
        for (const node of [a, b]) {
          const id = `${way}/${node}`
          bridgeNodes.set(id, bridgeNodes.has(id) ? null : node)
        }
        continue
      }
      if (!/^motorway(_link)?$/.test(r.highway ?? '') || r.tunnel === 'yes' || Number(r.layer ?? 0) !== 0) continue
      const key = segmentKey(r.id)
      if (!segs.has(key)) {
        const [way, a, b] = r.id.split('/')
        segs.set(key, { way, a, b, name: r.name ?? '', lanes: r.lanes || 1, hw: r.highway, line: r.line })
      }
    }
  }
  // A short approach segment may end inside the landing. Carry the exemption along its way only.
  const ends = new Set(bridgeNodes.values())
  const landings: Landings = new Map()
  for (const { way, a, b, line } of segs.values()) {
    for (const [node, point] of [[a, line[0]], [b, line.at(-1)!]] satisfies [node: string, point: Point][]) {
      if (!ends.has(node)) continue
      if (!landings.has(way)) landings.set(way, [])
      landings.get(way)!.push(point)
    }
  }
  return { segs, landings }
}

/**
 * Slab samples per tile. `probe(x, z, tile)` returns null where nothing is loaded, else `{ ground, decks }`: the
 * ground height and the driving-surface height of each layer-1..4 deck there, in cells.
 */
export function countSlabs(segs: ReadonlyMap<string, GroundSegment>, landings: Landings, probe: (x: number, z: number, key: string) => LaneProbe | null, only: ReadonlySet<string> | null = null): { samples: number; tiles: TileSlabs[] } {
  const perTile = new Map<string, TileSlabs>()
  let samples = 0
  for (const s of segs.values()) {
    const offsets = laneOffsets(s.lanes)
    const ends = landings.get(s.way) ?? []
    for (let i = 0; i + 1 < s.line.length; i++) {
      const [a, b] = [s.line[i], s.line[i + 1]]
      const len = Math.hypot(b[0] - a[0], b[1] - a[1])
      if (len < 1) continue
      const ux = (b[0] - a[0]) / len, uz = (b[1] - a[1]) / len
      for (let d = 0; d <= len; d += 10) {
        const cx = a[0] + ux * d, cz = a[1] + uz * d
        if (ends.some(([lx, lz]) => Math.hypot(lx - cx, lz - cz) < LANDING)) continue
        for (const off of offsets) {
          const x = Math.round(cx - uz * off)
          const z = Math.round(cz + ux * off)
          const key = `${Math.floor(x / TILE)}_${Math.floor(z / TILE)}`
          if (only && !only.has(key)) continue
          const at = probe(x, z, key)
          if (!at || !Number.isFinite(at.ground)) continue
          samples++
          const t = perTile.get(key) ?? { tile: key, samples: 0, slabs: 0, worst: null }
          t.samples++
          let slab: Slab | null = null
          for (const y of at.decks) {
            const over = y - at.ground
            if (over >= SLAB_LO && over <= SLAB_HI && (!slab || over > slab.over)) slab = { over, x, z, off, way: s.way, name: s.name }
          }
          if (slab) {
            t.slabs++
            if (!t.worst || slab.over > t.worst.over) t.worst = slab
          }
          perTile.set(key, t)
        }
      }
    }
  }
  return { samples, tiles: [...perTile.values()].sort((p, q) => q.slabs - p.slabs) }
}

async function main() {
  const here = new URL('..', import.meta.url).pathname
  const { values: options } = parseArgs({
    options: { dist: { type: 'string' }, core: { type: 'string' }, tiles: { type: 'string', multiple: true }, json: { type: 'string' } },
  })
  const dist = resolve(options.dist ?? join(here, 'dist-sf'))
  const only = options.tiles ? new Set(options.tiles.join(',').split(',').map((t) => t.trim())) : null
  for (const key of only ?? []) {
    if (!/^-?\d+_-?\d+$/.test(key)) throw Error(`Invalid --tiles entry ${JSON.stringify(key)}. Use x_z keys such as 208_291,208_292.`)
  }
  const pointer: ReleasePointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
  const release = join(dist, 'sf', 'releases', pointer.release)
  const l0 = join(release, 'tiles', '0')
  for (const key of only ?? []) {
    if (!existsSync(join(l0, key + '.bay'))) throw Error(`Missing requested tile 0/${key} in release ${pointer.release}`)
  }

  const { instance } = await WebAssembly.instantiate(readFileSync(resolve(options.core ?? join(here, 'page/core.wasm'))), {})
  const api = instance.exports as unknown as CoreExports /* what core.wasm exports, from the generated core-abi.d.ts */
  if (!api.surface4_at || !api.bay_bridge_y) throw Error('core.wasm lacks surface4_at or bay_bridge_y (npm --prefix engine run core)')
  const give = (bytes: Uint8Array, fn: () => number, what: string) => {
    const at = api.bay_room(bytes.length)
    new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
    if (!(fn() > 0)) throw Error(`${what}: rejected by the core`)
  }
  api.bay_begin()
  give(readFileSync(join(dist, 'bay', 'kerbs.bin')), api.bay_kerbs, 'kerbs.bin')
  give(readFileSync(join(dist, 'bay', 'bridges.bin')), api.bay_bridges, 'bridges.bin')

  const graphs: { roads?: GradedRoad[] }[] = readdirSync(join(release, 'graph')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(release, 'graph', f), 'utf8')))
  const { segs, landings } = groundSegments(graphs)

  // Tiles are loaded lazily, at most HELD at a time, oldest dropped first.
  const HELD = 24
  const held = new Map<string, LoadedTile>()
  const load = (key: string) => {
    if (held.has(key)) return true
    const path = join(l0, key + '.bay')
    if (!existsSync(path)) return false
    if (held.size >= HELD) {
      const [k, a] = held.entries().next().value!
      api.bay_drop(...a)
      held.delete(k)
    }
    const bytes = readFileSync(path)
    const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
    give(bytes, api.bay_load, key)
    held.set(key, [h[6], h[7], h[4]])
    return true
  }
  const probe = (x: number, z: number, key: string) => {
    if (!load(key)) return null
    // A layer-0 deck under the lane (an untagged overpass or an approach span) is the road the lane rides.
    const own = api.bay_bridge_y(x, z, 0)
    const ground = Math.max(api.surface4_at(x, z) / 4, own > -1e8 ? own : -Infinity)
    if (!Number.isFinite(ground) || ground < -1e6) return null
    const decks: number[] = []
    for (let layer = 1; layer <= 4; layer++) {
      const y = api.bay_bridge_y(x, z, layer)
      if (y > -1e8) decks.push(y)
    }
    return { ground, decks }
  }

  const { samples, tiles } = countSlabs(segs, landings, probe, only)
  if (only) {
    const covered = new Set(tiles.map((t) => t.tile))
    const empty = [...only].filter((key) => !covered.has(key))
    if (empty.length) throw Error(`No lane samples for requested tiles: ${empty.join(', ')}`)
  }
  if (!samples) throw Error('No lane samples across the release')
  const failing = tiles.filter((t) => t.slabs >= SLAB_MIN)
  console.log(`check-deck-slabs (release ${pointer.release.slice(0, 12)}): ${segs.size} ground motorway segments, ${tiles.length} tiles, ${samples} lane samples`)
  for (const t of tiles.filter((t) => t.slabs > 0).slice(0, 40)) {
    const w = t.worst! // it has slabs
    console.log(`  ${t.slabs >= SLAB_MIN ? 'FAIL' : 'ok  '} 0/${t.tile}: ${t.slabs}/${t.samples} lane samples under a deck ${SLAB_LO * 10}-${SLAB_HI * 10} cm up; worst ${(w.over * 10).toFixed(0)} cm on way ${w.way} (${w.name})`)
  }
  if (options.json) writeFileSync(options.json, JSON.stringify({ release: pointer.release, samples, tiles }, null, 2))
  console.log(`${failing.length ? 'FAIL' : 'pass'}: ${failing.length} tiles with ${SLAB_MIN}+ slab samples over ground motorway lanes`)
  process.exit(failing.length ? 1 : 0)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
