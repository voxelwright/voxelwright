// Read the same deployment as the camera. Keep coordinates absolute and use
// the core's own cooker, land cover, support queries and contact solver.
import { createHash, type BinaryLike } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Landmark, Level } from '../page/bay/context.ts'
import { streamLandmarksInto } from '../page/bay/prepare.ts'
import { boundFiles, checkBuildings, type Buildings } from '../page/building-inputs.ts'
import type { CoreSubset } from '../page/core-abi.d.ts'
import { grid } from '../page/marks.ts'
import { installMarks } from '../page/wasm.ts'
import { place } from '../runtime/utm.ts'
import type { Vec3 } from './shapes.ts'

// Everything on the ground here is in cells of 10 cm, east then south in the city's frame.

/** One side of a block: a point on its curb, the unit way along it, how far it runs each way from the point, and the surveyed width of the walk (0 where nobody measured it). */
export type Bank = [x: number, z: number, u: number, v: number, from: number, to: number, width: number]
/** A crossing's end on a curb, and the unit way along that curb. */
export type Landing = [x: number, z: number, u: number, v: number]
/** A stretch of street to measure. */
export interface Section { name: string; bank: Bank; landings: Landing[] }
/** One street of sidewalk-sites.json. A `held` one is measured but was not tuned on. */
export interface Site extends Section {
  place: string
  held: boolean
  /** Cameras, by what they look at. The eye is in metres and the angles are in degrees. */
  views: Record<string, [x: number, y: number, z: number, yaw: number, pitch: number, fov: number, hour: number, rain: number]>
}
/** A fixed camera on a street, in metres and degrees (sidewalk-extra.json and sidewalk-dividers.json hold a list of them). */
export interface StreetCamera { name: string; at: Vec3; lookDeg: [yaw: number, pitch: number]; fov: number; hour: number; rain: number }

/** A line of the pavement packet (core/src/bay/sidewalks.rs). With a `length` it is an edge: its start, its way, where it
 *  is along its walk (`station`) and the walk's `width`. With none it is a point, and `width` says what: 0 a crossing's
 *  ramp, above 0 a driveway (half its length), below -1 an iron lid or a tree grate (-3). */
export type StreetRecord = [x: number, z: number, u: number, v: number, length: number, station: number, width: number]

/** What was measured: digests of the release and of what the core took with it. */
export interface StreetIdentity {
  release: string
  rules: string
  wasm: string
  kerbs: string
  marks: string
  /** The page's scripts (`bundleDigest`), where a page was measured too. */
  bundle?: string
}

/** A line on the ground, in whole cells. */
type GroundLine = [x: number, z: number][]
/** A stretch of street between two junctions. Tags are OpenStreetMap's, as text; `cnn` is the city's own number for it. */
export interface GraphRoad {
  id: string
  nodes: number[]
  line: GroundLine
  lanes: number
  lanesInferred: boolean
  cnn: string | null
  name: string
  highway: string
  tunnel: string
  bridge: string
  layer: string
}
/** A footway beside a road, or a way over one. */
export interface GraphWalk { id: string; nodes: number[]; line: GroundLine; kind: string; markings: string | null }
/** The streets of one survey square (sf/pilot-graph and a release's graph/, written by bay/street_graph.py). */
export interface StreetGraph {
  version: number
  square: string
  roads: GraphRoad[]
  /** Pairs of roads one may turn between. */
  turns: string[][]
  pavements: GraphWalk[]
  crossings: GraphWalk[]
  kerbs: { id: string; line: GroundLine }[]
  tracks: { id: string; nodes: number[]; line: GroundLine }[]
  parking: { id: string; line: GroundLine; side: string; kind: string }[]
}

/** One object a release's manifest names. */
export interface ReleaseObject { path: string; bytes: number; sha256: string }
/** A level of a release's manifest: its land tiles by `x_z`, and the keys that are open water. */
export interface ReleaseLevel extends Level { level: number; tiles: Record<string, ReleaseObject>; sea: string[] }
/** What the sidewalk tools read of a release's manifest (sf/release.py writes it). */
interface Release { levels: ReleaseLevel[]; buildings?: Partial<Buildings> }
/** A built city's sf/current.json. */
interface Pointer { release: string; manifest: string; rulesSha256: string; buildings?: number }

/** The exports that read what `bay_room` was filled with. Only `bay_cook` takes an argument (whether to leave the wires out): the others are given it too, and ignore it. */
type Loader = 'world_rules_load' | 'world_tunnel_load' | 'bay_kerbs' | 'bay_bridges' | 'bay_cook'
/** What the street tools call in the core of a built city. */
export type StreetApi = Record<Loader, (stripWires: number) => number> & CoreSubset<
  | 'bay_begin' | 'bay_room' | 'bay_hero' | 'bay_drop' | 'bay_cooked' | 'bay_load' | 'bay_marks' | 'bay_marks_room' | 'bay_road_finish'
  | 'bay_sidewalks' | 'bay_sidewalk_words' | 'bay_road_field' | 'bay_road_field_words' | 'bay_street_probe' | 'make_sector'
  | 'top_at' | 'ground_at' | 'feet_at' | 'world_kind' | 'world_road_top',
  'world_landmark_load' | 'world_landmark_load_min_step'
>
/** A loaded city: `area` keeps the tiles round a point in the core, and `windowAt` surveys the pavement there. */
export type StreetCore = ReturnType<typeof streetCore>

export const digest = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex')
// (Here and in the tools beside this one, JSON.parse is given a file's bytes: it reads them as their text.)
export const sites: Site[] = JSON.parse(readFileSync(new URL('./sidewalk-sites.json', import.meta.url)) as Buffer & string)
export const cameras: StreetCamera[] = sites.flatMap((site) => Object.entries(site.views).map(([suffix, v]) => ({
  name: site.name + '-' + suffix, at: v.slice(0, 3) as Vec3, lookDeg: v.slice(3, 5) as [number, number], fov: v[5], hour: v[6], rain: v[7],
})))

export function bundleDigest(dist: string) {
  const scripts = readdirSync(join(dist, 'assets')).filter(f => f.endsWith('.js')).sort().map(f => 'assets/' + f)
  return digest(JSON.stringify(['sf/index.html', ...scripts].map(f => [f, digest(readFileSync(join(dist, f)))])))
}

export function streetCore(dist: string, { worker = false } = {}) {
  const sf = join(dist, 'sf'), pointer: Pointer = JSON.parse(readFileSync(join(sf, 'current.json')) as Buffer & string)
  const manifest = join(sf, pointer.manifest), bytes = readFileSync(manifest)
  if (digest(bytes) !== pointer.release) throw Error('Stale city manifest')
  const { levels, buildings }: Release = JSON.parse(bytes as Buffer & string)
  const bound = buildings === undefined && pointer.buildings === undefined ? null : checkBuildings(buildings, pointer)
  const level = levels.find((l) => l.level === 0)! // every release has its finest level
  const files = readdirSync(join(dist, 'assets')).filter(name => /^core-[a-f0-9]{8}\.wasm$/.test(name))
  if (files.length !== 1) throw Error('Expected one built SF core')
  const wasm = readFileSync(join(dist, 'assets', files[0])), hash = digest(wasm)
  if (files[0] !== 'core-' + hash.slice(0, 8) + '.wasm') throw Error('Stale SF core')
  if (bound && hash !== bound.coreSha256) throw Error('Core differs from the building release')
  // The build's own core: its digest is checked above.
  const api = new WebAssembly.Instance(new WebAssembly.Module(wasm), {}).exports as StreetApi
  api.bay_begin()
  const expected = bound && boundFiles(bound)
  const load = (file: string) => {
    const b = readFileSync(join(dist, 'bay', file))
    if (expected && digest(b) !== expected[file]) throw Error('Street input differs from the building release: ' + file)
    return b
  }
  const give = (call: Loader, buffer: Uint8Array) => {
    const start = api.bay_room(buffer.length)
    new Uint8Array(api.memory.buffer, start, buffer.length).set(buffer)
    const result = api[call](0)
    if (result < 0) throw Error('Rejected ' + call)
    return result
  }
  const rules = load('rules-' + pointer.rulesSha256 + '.bin')
  if (digest(rules) !== pointer.rulesSha256) throw Error('Stale SF rules')
  give('world_rules_load', rules)
  give('world_tunnel_load', load('tunnels.bin'))
  const kerbs = load('kerbs.bin'), marks = load('marks.bin')
  give('bay_kerbs', kerbs)
  give('bay_bridges', load('bridges.bin'))
  streamLandmarksInto(api, Uint8Array.from(load('landmarks.bin')).buffer)
  const heroes: Landmark[] & { heroes?: Landmark[] } = JSON.parse(load('heroes.json') as Buffer & string)
  for (const h of heroes.heroes ?? heroes) {
    if (h.only === 'night') continue
    const at = place(...h.at), to = place(...h.toward)
    api.bay_hero(h.sort, Math.round(at.x), Math.round(at.z), Math.round(h.foot * 10), Math.round(Math.atan2(to.z - at.z, to.x - at.x) * 1e6))
  }
  if (!installMarks(api, worker ? load('marks-squares.bin') : marks, worker)) throw Error('Rejected street marks')
  const identity: StreetIdentity = { release: pointer.release, rules: pointer.rulesSha256, wasm: hash, kerbs: digest(kerbs), marks: digest(marks) }
  const held = new Map<string, [x: number, z: number]>()
  /** Milliseconds to cook and to load each tile, and the bytes of the cooked tile and of the pavement in it. */
  const times = { cook: [] as number[], load: [] as number[], tileBytes: [] as number[], walkBytes: [] as number[] }
  function area(x: number, z: number, radius = 700) {
    const { size, tiles } = level
    const needed = new Set<string>()
    for (let j = Math.floor((z - radius) / size); j <= Math.floor((z + radius) / size); j++) {
      for (let i = Math.floor((x - radius) / size); i <= Math.floor((x + radius) / size); i++) {
        const key = i + '_' + j
        if (tiles[key]) needed.add(key)
      }
    }
    if (!needed.size) throw Error('No fine tiles for street sample')
    for (const [key, origin] of held) if (!needed.has(key)) {
      api.bay_drop(...origin, level.gstep)
      held.delete(key)
    }
    for (const key of needed) if (!held.has(key)) {
      const tile = tiles[key], buffer = readFileSync(join(dirname(manifest), tile.path))
      if (digest(buffer) !== tile.sha256) throw Error('Stale tile ' + key)
      const before = performance.now()
      const n = give('bay_cook', buffer)
      times.cook.push(performance.now() - before)
      const dest = api.bay_room(n), source = api.bay_cooked()
      new Uint8Array(api.memory.buffer, dest, n).set(new Uint8Array(api.memory.buffer, source, n))
      times.tileBytes.push(n)
      times.walkBytes.push(new DataView(api.memory.buffer, dest, n).getUint32(124, true))
      const start = performance.now()
      if (api.bay_load() < 0) throw Error('Rejected cooked tile ' + key)
      times.load.push(performance.now() - start)
      held.set(key, key.split('_').map(i => Number(i) * size) as [number, number]) // the key is i_j
    }
  }
  const packet = (x: number, z: number) => {
    const ptr = api.bay_sidewalks(x, z)
    return new Float32Array(api.memory.buffer, ptr, api.bay_sidewalk_words()).slice()
  }
  let local: import('../page/marks.ts').RoadProfiles | undefined
  function windowAt(x: number, z: number) {
    if (!local) grid(Uint8Array.from(marks).buffer, select => { local = select })
    const b = local!(x, z) // `grid` calls back before it returns
    const ptr = api.bay_marks_room(b.length)
    if (!ptr) throw Error('No room for street window')
    new Uint8Array(api.memory.buffer, ptr, b.length).set(b)
    if (api.bay_road_finish() < 0) throw Error('Rejected street window')
    return packet(x, z)
  }
  return { api, identity, times, area, packet, windowAt, marks }
}

// Each bin refers to this same list. Keep the origin out of the float
// arithmetic exactly as in the shader, including across the UTM grid.
export function streetRecords(packet: Float32Array): StreetRecord[] {
  if (!packet.length) return []
  const [x, z, n] = packet, start = 5 + n * n, end = packet[4]
  if (end < start || end > packet.length || (end - start) % 7) throw Error('Invalid sidewalk packet')
  const result: StreetRecord[] = []
  for (let i = start; i < end; i += 7) {
    const [a, b, ...values] = packet.subarray(i, i + 7)
    result.push([x + a, z + b, ...values] as StreetRecord) // seven words each, as checked above
  }
  return result
}
