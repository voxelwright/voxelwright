// The city of a built realm in node, cell for cell as its page makes it: what page/bay/prepare.ts gives every core, in its
// order, then the release's own tiles cooked as page/bay-cook.ts cooks them, and a walk through its cells. For the checks that
// judge a landmark where it stands (anthropic-hq.mjs, games/voxels-world/test/sf-saved-seat.mjs) and for runs without a page.
// tooling-guards.test.mjs holds it to the page's own lists: a pack the page takes and this file does not is another city (#3004).
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'
import { place } from '../../page/bay.ts'
import { streamLandmarksInto } from '../../page/bay/prepare.ts'
import { checkBuildings, housesIn, isBoundFile, withHouses } from '../../page/building-inputs.ts'
import type { Buildings, Houses } from '../../page/building-inputs.ts'
import type { Landmark, Level } from '../../page/bay/context.ts'
import type { CoreSubset } from '../../page/core-abi.d.ts'
import { installMarks } from '../../page/wasm.ts'

/** What this file calls of a core, the one a city is in and the one that cooks its tiles. */
export type CityCore = CoreSubset<
  'bay_room' | 'bay_begin' | 'bay_hero' | 'bay_load' | 'bay_cook' | 'bay_cooked' | 'bay_marks' | 'world_landmark_load' | 'world_solid',
  'bay_marks_room' | 'bay_kerbs' | 'bay_bridges' | 'bay_trim_lean' | 'world_budget' | 'world_rules_load' | 'world_tunnel_load' |
  'world_landmark_load_min_step'>
export interface OpenCityOptions {
  /** The core to run, a path or its bytes: engine/page/core.wasm unless said. Read when the first core is made. */
  coreWasm?: string | Uint8Array
  /** Makes each core in place of `coreWasm`, which is then never read: for tests without one. */
  instantiate?: () => Promise<CityCore>
}
/** Everything is as on the page unless said. A pack asked for with `true` must be there. */
export interface CityWorldOptions {
  /** Cook the tiles first. `false` loads them as they lie on disk: unrepaired, with the overhead wires. */
  cook?: boolean
  /** Take the overhead wires out as a tile is cooked. */
  stripWires?: boolean
  kerbs?: boolean
  bridges?: boolean
  tunnels?: boolean
  /** The road's marks. `false` leaves only the squares they cover, which is what a worker's core has. */
  marks?: boolean
  /** The finest landmark cells to load (dm): 1 is all of them, `LANDMARK_STUB_STEP` the stubs a phone's page starts from. */
  landmarkMinStep?: number
}
type CellPair = readonly [number, number]
type PlacedLandmark = ReturnType<typeof placed>
type PackLoader = 'bay_bridges' | 'bay_kerbs' | 'bay_load' | 'world_rules_load' | 'world_tunnel_load'
interface ReleasePointer { manifest: string; rulesSha256?: string; buildings?: unknown; trial?: number; offline?: { objects?: { path: string }[] } }
interface CityLevel extends Pick<Level, 'size'> { level: number; tiles: Record<string, { path: string }> }
interface CityManifest { levels: CityLevel[]; houses?: Houses; buildings?: Partial<Buildings> }

const ENGINE = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

/** Where a landmark stands, as the page places it, world cells: its middle, its foot and its turn. */
const placed = (h: Landmark) => {
  const at = place(h.at[0], h.at[1]), toward = place(h.toward[0], h.toward[1])
  const turn = Math.round(Math.atan2(toward.z - at.z, toward.x - at.x) * 1e6)
  return { sort: h.sort, x: Math.round(at.x), z: Math.round(at.z), foot: Math.round(h.foot * 10), turn, c: Math.cos(turn * 1e-6), s: Math.sin(turn * 1e-6) }
}
/** The world column under (u, w) metres in the frame of a landmark placed so. */
export const columnOf = (p: PlacedLandmark, u: number, w: number): CellPair => [Math.floor(p.x + (u * p.c - w * p.s) * 10), Math.floor(p.z + (u * p.s + w * p.c) * 10)]

/** The first word of a tile as the build writes it. A cooked one has another. */
const BAY1 = 0x31594142

const existsDist = (path: string) => existsSync(path) || existsSync(`${path}.br`)
/** A file of a built folder, or null. An assembled one holds most of its files packed only, as `<file>.br`. */
const readDist = (path: string): Buffer | null =>
  existsSync(path) ? readFileSync(path) : existsSync(`${path}.br`) ? brotliDecompressSync(readFileSync(`${path}.br`)) : null
function needDist(path: string): Buffer {
  const bytes = readDist(path)
  if (!bytes) throw Error(`${path} is missing, plain and as .br: this build is not whole`)
  return bytes
}
const jsonOf = (bytes: Buffer): unknown => JSON.parse(bytes.toString('utf8'))
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** Hands a core `bytes` and has it take them in. Asking for the room may grow its memory, so the view is made after. */
function give(core: CityCore, bytes: Uint8Array, load: PackLoader, what: string) {
  if (!core[load]) throw Error(`${what}: this core has no ${load} (npm run core)`)
  const room = core.bay_room(bytes.length) >>> 0
  new Uint8Array(core.memory.buffer, room, bytes.length).set(bytes)
  if (core[load]() < 0) throw Error(`${what}: this core does not read it (npm run core)`)
}
function giveMarks(core: CityCore, bytes: Uint8Array, coverage: boolean, what: string) {
  if (!core.bay_marks || !installMarks(core, bytes, coverage)) throw Error(`${what}: this core does not read it (npm run core)`)
}

/** The realm built in `dist` (a folder of engine/, or a path of its own); ends the process where there is none. */
export async function openCity(dist: string, { coreWasm = join(ENGINE, 'page', 'core.wasm'), instantiate }: OpenCityOptions = {}) {
  const at = resolve(ENGINE, dist)
  if (!existsDist(join(at, 'sf', 'current.json'))) {
    console.error(`No built realm at ${at}.\n  Build one: node sf/build.ts (dist-sf), or pass --dist <dir>.`)
    process.exit(1)
  }
  const pointer = jsonOf(needDist(join(at, 'sf', 'current.json'))) as ReleasePointer
  const release = join(at, 'sf', dirname(pointer.manifest))
  // Built manifests always include level zero.
  const manifest = jsonOf(needDist(join(release, 'manifest.json'))) as CityManifest, level0 = manifest.levels.find((l) => l.level === 0) as CityLevel
  // (As page/bay/manifest.ts: a city is bound to all of its files by digest or to none, and the page opens nothing between.)
  const bound = manifest.buildings !== undefined || pointer.buildings !== undefined ? checkBuildings(manifest.buildings, pointer) : null
  const shipped = new Set(pointer.offline?.objects?.map((o) => o.path))

  /**
   * A file beside the release, or null. A city bound to its files takes the one its release names and no other, from its own
   * shelf or else from `bay/`, where a later build may have put another city's (page/bay/packs.ts `theOne`).
   */
  function beside(name: string, named = bound?.inputs[name]): Buffer | null {
    if (!bound || !named || !isBoundFile(name)) return readDist(join(at, 'bay', name))
    let other = false
    for (const dir of [release, at]) {
      const bytes = readDist(join(dir, 'bay', name))
      if (bytes && sha256(bytes) === named) return bytes
      other ||= !!bytes
    }
    if (other) throw Error(`${name} is not the one this city's release names`)
    return null
  }
  /** A pack every core of the page takes. One that is not there is skipped only where nothing says that it should be. */
  function pack(name: string, asked?: boolean): Buffer | null {
    if (asked === false) return null
    const bytes = beside(name)
    if (bytes) return bytes
    const why = bound ? 'this city is bound to it' : shipped.has(`bay/${name}`) ? 'its release lists it' : asked ? 'it was asked for' : null
    if (why) throw Error(`bay/${name} is missing from ${at}, and ${why}`)
    return null
  }
  function needBeside(name: string): Buffer {
    const bytes = beside(name)
    if (!bytes) throw Error(`bay/${name} is missing from ${at}`)
    return bytes
  }

  // (Rules named and not there are never made good with others: the city would stand in other colours, or on other floors.)
  const generated = !!manifest.houses && !pointer.trial, rulesName = pointer.rulesSha256 ? `rules-${pointer.rulesSha256}.bin` : 'rules.bin'
  let rules: Uint8Array | null = beside(rulesName, bound?.rulesSha256)
  if (!rules && (pointer.rulesSha256 || bound || generated)) throw Error(`bay/${rulesName} is missing from ${at}, and this city's buildings are made by it`)
  if (rules && manifest.houses && generated) {
    // (Rules that end in these very houses already are left as they are: page/bay/packs.ts `ownHouses`.)
    const { path, bytes, sha256: named } = manifest.houses, held = housesIn(rules, manifest.houses)
    if (!held || sha256(held) !== named) {
      const houses = needDist(join(release, path))
      if (houses.byteLength !== bytes || sha256(houses) !== named) throw Error(`${path} is not the houses this city's release names`)
      rules = withHouses(rules, houses)
    }
  }

  let wasm: Promise<WebAssembly.Module> | null = null
  const newCore = instantiate ?? (async () => {
    wasm ??= WebAssembly.compile(typeof coreWasm === 'string' ? readFileSync(coreWasm) : new Uint8Array(coreWasm))
    return (await WebAssembly.instantiate(await wasm)).exports as CityCore
  })

  /** The cores that cook this city's tiles, by which surveys they fit them to. */
  const cookers = new Map<string, Promise<CityCore>>()
  async function openCooker(kerbs: Uint8Array | null, bridges: Uint8Array | null): Promise<CityCore> {
    const core = await newCore()
    core.world_budget?.(2, 4, 0, 0)
    if (rules) give(core, rules, 'world_rules_load', 'the rules, to cook with')
    if (bridges) give(core, bridges, 'bay_bridges', 'bridges.bin, to cook with')
    if (kerbs) give(core, kerbs, 'bay_kerbs', 'kerbs.bin, to cook with')
    return core
  }
  function cookedBy(core: CityCore, raw: Uint8Array, stripWires: boolean, what: string): Uint8Array {
    const room = core.bay_room(raw.length) >>> 0
    new Uint8Array(core.memory.buffer, room, raw.length).set(raw)
    const n = core.bay_cook(stripWires ? 1 : 0)
    if (n < 0) throw Error(`${what}: this core does not cook it (npm run core)`)
    const out = core.bay_cooked() >>> 0
    return new Uint8Array(core.memory.buffer, out, n).slice()
  }

  return {
    heroes: (jsonOf(needBeside('heroes.json')) as Landmark[]).filter((h) => h.only !== 'night'),
    placed,
    /** A core as the page's are made, with the tiles that touch [x0, z0, x1, z1] (world cells) and these landmarks. */
    async world(landmarks: readonly Landmark[], [x0, z0, x1, z1]: readonly [number, number, number, number], options: CityWorldOptions = {}) {
      const { cook = true, stripWires = true, landmarkMinStep = 1 } = options
      if (![x0, z0, x1, z1].every(Number.isFinite)) throw Error(`a box of the city is four numbers, not [${[x0, z0, x1, z1].join(', ')}]`)
      if (!Number.isFinite(level0?.size) || level0.size <= 0) throw Error(`the finest level of ${pointer.manifest} has no tile size`)
      if (!Number.isInteger(landmarkMinStep) || landmarkMinStep < 1) throw Error(`landmarkMinStep is a whole number from 1, not ${landmarkMinStep}`)
      const tunnels = pack('tunnels.bin', options.tunnels), kerbs = pack('kerbs.bin', options.kerbs), bridges = pack('bridges.bin', options.bridges)
      const lands = needBeside('landmarks.bin'), squares = pack('marks-squares.bin'), marks = pack('marks.bin', options.marks)

      const api = await newCore()
      api.bay_begin()
      if (rules) give(api, rules, 'world_rules_load', 'the rules')
      if (tunnels) give(api, tunnels, 'world_tunnel_load', 'tunnels.bin')
      if (kerbs) give(api, kerbs, 'bay_kerbs', 'kerbs.bin')
      if (bridges) give(api, bridges, 'bay_bridges', 'bridges.bin')
      streamLandmarksInto(api, new Uint8Array(lands).buffer, landmarkMinStep, true)
      for (const p of landmarks.map(placed)) api.bay_hero(p.sort, p.x, p.z, p.foot, p.turn)
      if (squares) giveMarks(api, squares, true, 'marks-squares.bin')
      if (marks) giveMarks(api, marks, false, 'marks.bin')
      api.bay_room(0)
      api.bay_trim_lean?.()

      // Of the tiles there are, those in the box, by x and then by z: never a count over the box, which may be any size.
      const i0 = Math.floor(x0 / level0.size), i1 = Math.floor(x1 / level0.size), j0 = Math.floor(z0 / level0.size), j1 = Math.floor(z1 / level0.size)
      const touched = Object.entries(level0.tiles).map(([name, tile]) => ({ name, tile, at: name.split('_').map(Number) }))
        .filter(({ at: [i, j] }) => i >= i0 && i <= i1 && j >= j0 && j <= j1).sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1])
      for (const { name, tile } of touched) {
        let bytes: Uint8Array = needDist(join(release, tile.path))
        // (As the page has it, bay/cook.ts `cookTile`: what is no raw tile goes to the core as it is, which reads or refuses it.)
        if (cook && bytes.length >= 64 && new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true) === BAY1) {
          const key = `${options.kerbs === false ? 0 : 1}:${options.bridges === false ? 0 : 1}`
          let cooker = cookers.get(key)
          if (!cooker) {
            const opening = cooker = openCooker(kerbs, bridges)
            cookers.set(key, opening)
            // One that did not open is not kept: the next world tries again.
            opening.catch(() => { if (cookers.get(key) === opening) cookers.delete(key) })
          }
          bytes = cookedBy(await cooker, bytes, stripWires, name)
        }
        give(api, bytes, 'bay_load', name)
      }
      return api
    },
  }
}

/**
 * Walks `way`, places [u, w] in metres in the frame of the landmark `p`, from the first top at or under cell `high`: where
 * it ends (`y`, the last top), the highest step up or down (`worst`, cells) and where that is, and what blocked it: more than six
 * cells up, less than two metres clear overhead, or nothing underfoot.
 */
export function walk(api: Pick<CityCore, 'world_solid'>, p: PlacedLandmark, way: readonly CellPair[], high = 45) {
  let y: number | null = null, worst = 0, at: CellPair | null = null, blocked: string | null = null
  const least = high - 40
  for (let k = 1; k < way.length; k++) {
    const [from, to] = [way[k - 1], way[k]], steps = Math.ceil(Math.hypot(to[0] - from[0], to[1] - from[1]) * 10)
    for (let i = 0; i <= steps && !blocked; i++) {
      const u = from[0] + ((to[0] - from[0]) * i) / steps, w = from[1] + ((to[1] - from[1]) * i) / steps, [x, z] = columnOf(p, u, w)
      let top = (y ?? high) + 6
      while (top > least && !api.world_solid(x, top, z)) top--
      let clear = true
      for (let up = 1; up <= 20; up++) clear &&= !api.world_solid(x, top + up, z)
      if (!clear || top <= least) { blocked = `u ${u.toFixed(1)}, w ${w.toFixed(1)} (cell ${x}, ${top}, ${z})`; break }
      if (y !== null && Math.abs(top - y) > worst) { worst = Math.abs(top - y); at = [u, w] }
      y = top
    }
  }
  return { y, worst, at, blocked }
}
