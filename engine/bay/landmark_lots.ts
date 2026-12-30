// Which surveyed buildings an authored landmark stands in the place of (#2580), so no generated building is raised on one.
//
//   node engine/bay/landmark_lots.ts <sites.json>     prints {"<building id>": "<landmark>"}
//
// The landmark's own model says what ground it has (`hero_owns`), where sf/heroes.json puts it. There is no list here to
// keep up to date. The two landmarks drawn from the survey tile itself (Coit Tower and the Transamerica Pyramid) are told
// by the tile's own mark.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { place } from '../page/bay.ts'
import { loadLandmarksInto } from '../sf/landmarks.mjs'
import type { CoreSubset } from '../page/core-abi.d.ts'
import type { CityLandmark } from '../sf/landmark-tiles.ts'

/** A corner of a building's plan in cells, and its flags: `RING_END` on the last one of a ring. */
export type PlanCorner = readonly [x: number, z: number, flags: number]
/** What this reads of a building's record in sites.json (tower_sites.py). */
export interface BuildingSite {
  id: string
  verts: readonly PlanCorner[]
  /** In cells. */
  bounds: readonly [x0: number, z0: number, x1: number, z1: number]
  /** The survey tile's own mark: 0 for a plain building, or a key of `DRAWN_IN_THE_TILE`. */
  special: number
}
/** A core that holds the landmark packs. */
export type LandmarkCore = CoreSubset<'bay_room' | 'hero_reach' | 'hero_owns', 'world_landmark_load'>

/** The part of a building's plan a landmark has to have. City Hall and the like cover 95% and more of what they replace. */
const SHARE = 0.9
const DRAWN_IN_THE_TILE: Readonly<Record<number, string>> = { 1: 'Coit Tower', 2: 'Transamerica Pyramid' }
const RING_END = 4

/** Whether (x, z) is inside the rings of `verts`, `[x, z, flags]` with the last corner of a ring marked. */
export function inside(verts: readonly PlanCorner[], x: number, z: number) {
  let within = false, first = 0
  for (let i = 0; i < verts.length; i++) {
    const last = i === verts.length - 1 || verts[i][2] & RING_END
    const [ax, az] = verts[i], [bx, bz] = verts[last ? first : i + 1]
    if (az > z !== bz > z && x < ax + ((z - az) * (bx - ax)) / (bz - az)) within = !within
    if (last) first = i + 1
  }
  return within
}

/** The landmark of `heroes` that has a site's ground, by name, or null. `core` has the landmark packs loaded. */
export function landmarkOf(core: Pick<LandmarkCore, 'hero_reach' | 'hero_owns'>, heroes: readonly CityLandmark[], site: BuildingSite): string | null {
  if (DRAWN_IN_THE_TILE[site.special]) return DRAWN_IN_THE_TILE[site.special]
  const [x0, z0, x1, z1] = site.bounds, step = Math.max(3, Math.floor(Math.max(x1 - x0, z1 - z0) / 40))
  const points: [x: number, z: number][] = []
  for (let z = z0; z <= z1; z += step) for (let x = x0; x <= x1; x += step) if (inside(site.verts, x, z)) points.push([x, z])
  for (const h of heroes) {
    if (h.only === 'night') continue
    const at = place(...h.at), to = place(...h.toward), turn = Math.atan2(to.z - at.z, to.x - at.x)
    const c = Math.cos(turn), s = Math.sin(turn)
    const [u0, , w0, u1, , w1] = [0, 1, 2, 3, 4, 5].map((i) => core.hero_reach(h.sort, i))
    const has = points.filter(([x, z]) => {
      const dx = (x - at.x) * 0.1, dz = (z - at.z) * 0.1
      const u = dx * c + dz * s, w = dz * c - dx * s
      return u >= u0 && u < u1 && w >= w0 && w < w1 && core.hero_owns(h.sort, u, w)
    })
    if (points.length && has.length >= SHARE * points.length) return h.name
  }
  return null
}

export async function landmarkCore(): Promise<LandmarkCore> {
  const wasm = readFileSync(new URL('../page/core.wasm', import.meta.url))
  const core = (await WebAssembly.instantiate(wasm, {})).instance.exports as LandmarkCore // by the generated core-abi.d.ts
  loadLandmarksInto(core)
  return core
}

export const authored = (): CityLandmark[] => JSON.parse(readFileSync(new URL('../sf/heroes.json', import.meta.url), 'utf8'))

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const core = await landmarkCore(), heroes = authored(), told: Record<string, string> = {}
  for (const site of (JSON.parse(readFileSync(process.argv[2], 'utf8')) as { rows: BuildingSite[] }).rows) {
    const name = landmarkOf(core, heroes, site)
    if (name) told[site.id] = name
  }
  console.log(JSON.stringify(told))
}
