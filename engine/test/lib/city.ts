// The city of a built realm in node, as its page makes it: the release's own tiles and the baked landmarks in one core, and
// a walk through its cells. For the checks that judge a landmark where it stands (anthropic-hq.mjs, games/voxels-world/test/sf-saved-seat.mjs).
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { place } from '../../page/bay.ts'
import { withHouses } from '../../page/building-inputs.ts'
import type { Houses } from '../../page/building-inputs.ts'
import type { Landmark, Level } from '../../page/bay/context.ts'
import type { CoreSubset } from '../../page/core-abi.d.ts'

type CityCore = CoreSubset<'bay_room' | 'bay_begin' | 'bay_hero' | 'bay_load' | 'world_landmark_load' |
  'world_rules_load' | 'world_solid'>
type CellPair = readonly [number, number]
type PlacedLandmark = ReturnType<typeof placed>
interface ReleasePointer { manifest: string; rulesSha256?: string; trial?: number }
interface CityLevel extends Pick<Level, 'size'> { level: number; tiles: Record<string, { path: string }> }
interface CityManifest { levels: CityLevel[]; houses?: Houses }


const ENGINE = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

/** Where a landmark stands, as the page places it, world cells: its middle, its foot and its turn. */
const placed = (h: Landmark) => {
  const at = place(h.at[0], h.at[1]), toward = place(h.toward[0], h.toward[1])
  const turn = Math.round(Math.atan2(toward.z - at.z, toward.x - at.x) * 1e6)
  return { sort: h.sort, x: Math.round(at.x), z: Math.round(at.z), foot: Math.round(h.foot * 10), turn, c: Math.cos(turn * 1e-6), s: Math.sin(turn * 1e-6) }
}
/** The world column under (u, w) metres in the frame of a landmark placed so. */
export const columnOf = (p: PlacedLandmark, u: number, w: number): CellPair => [Math.floor(p.x + (u * p.c - w * p.s) * 10), Math.floor(p.z + (u * p.s + w * p.c) * 10)]

/** The realm built in `dist` (a folder of engine/, or a path of its own); ends the process where there is none. */
export async function openCity(dist: string) {
  const at = resolve(ENGINE, dist)
  if (!existsSync(join(at, 'sf', 'current.json'))) {
    console.error(`No built realm at ${at}.\n  Build one: node sf/build.mjs (dist-sf), or pass --dist <dir>.`)
    process.exit(1)
  }
  const pointer = JSON.parse(readFileSync(join(at, 'sf', 'current.json'), 'utf8')) as ReleasePointer
  const release = join(at, 'sf', dirname(pointer.manifest))
  // Built manifests always include level zero.
  const manifest = JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8')) as CityManifest, level0 = manifest.levels.find((l) => l.level === 0) as CityLevel
  let rules: Uint8Array | null = pointer.rulesSha256 ? readFileSync(join(at, 'bay', `rules-${pointer.rulesSha256}.bin`)) : null
  if (rules && manifest.houses && !pointer.trial) rules = withHouses(rules, readFileSync(join(release, manifest.houses.path)))
  const wasm = await WebAssembly.compile(readFileSync(join(ENGINE, 'page', 'core.wasm')))
  return {
    heroes: (JSON.parse(readFileSync(join(at, 'bay', 'heroes.json'), 'utf8')) as Landmark[]).filter((h) => h.only !== 'night'),
    placed,
    /** A core with the tiles that touch [x0, z0, x1, z1] (world cells) and these landmarks. */
    async world(landmarks: readonly Landmark[], [x0, z0, x1, z1]: readonly [number, number, number, number]) {
      const api = (await WebAssembly.instantiate(wasm)).exports as CityCore
      const give = (bytes: Uint8Array, call: () => number, what: string) => {
        const room = api.bay_room(bytes.length)
        new Uint8Array(api.memory.buffer, room, bytes.length).set(bytes)
        if (call() < 0) throw Error(`${what}: this core does not read it (npm run core)`)
      }
      api.bay_begin()
      give(readFileSync(join(at, 'bay', 'landmarks.bin')), api.world_landmark_load, 'landmarks.bin')
      if (rules) give(rules, api.world_rules_load, 'the rules')
      for (const p of landmarks.map(placed)) api.bay_hero(p.sort, p.x, p.z, p.foot, p.turn)
      for (let i = Math.floor(x0 / level0.size); i <= Math.floor(x1 / level0.size); i++) {
        for (let j = Math.floor(z0 / level0.size); j <= Math.floor(z1 / level0.size); j++) {
          const tile = level0.tiles[`${i}_${j}`]
          if (tile) give(readFileSync(join(release, tile.path)), api.bay_load, `${i}_${j}`)
        }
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
