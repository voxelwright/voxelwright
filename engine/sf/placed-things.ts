// @ts-nocheck
// What was put in the city by hand at a height of its own (#2580): the billboards that are cells, the things one can
// use and the helicopters' pads. A new set of buildings that moves the roof under one leaves it in the air or inside a
// tower, and nothing on the page would say so. `sf/build.ts` asks here for a release that brings its city's buildings.
//
// The place says what it holds: whoever starts the build names its module (`--placed-things`), whose `placedThings()`
// gives the list. A release never names one. Each thing is asked by what the game itself makes of its record: the
// cells of a board, where a thing settles, whether a pad is taken.
//
// Not asked here: what the far model alone holds (the lit windows of the first view, the logos' and the neon's seats).
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { give, openCore } from './houses.ts'
import { placeLandmarks } from './landmarks.mjs'

/** Cells round a thing whose tiles are loaded with it. */
const ROUND = 200

/**
 * A thing of cells. `runs` are boxes of cells, `step` numbers each ([x0, x1, y0, y1, z0, z1]). Its posts are the
 * columns that reach its lowest cell, up to `panel`: each needs something solid along it or right under it. From
 * `panel` up it is what one looks at: none of that may be filled.
 */
export function ofCells(id: string, runs: Int32Array<ArrayBuffer> | number[], panel: number, step = 6) {
  let low = Infinity
  const box = [Infinity, Infinity, -Infinity, -Infinity]
  for (let i = 0; i < runs.length; i += step) {
    const [x0, x1, y0, , z0, z1] = runs.slice(i, i + 6)
    low = Math.min(low, y0)
    box[0] = Math.min(box[0], x0); box[1] = Math.min(box[1], z0); box[2] = Math.max(box[2], x1); box[3] = Math.max(box[3], z1)
  }
  if (!(low < panel)) throw Error(`${id} has nothing to stand on`)
  const posts = new Map<string, number[]>(), face = new Map<string, number[]>()
  for (let i = 0; i < runs.length; i += step) {
    const [x0, x1, y0, y1, z0, z1] = runs.slice(i, i + 6)
    for (let x = x0; x < x1; x++) for (let z = z0; z < z1; z++) {
      if (y0 === low) posts.set(`${x},${z}`, [x, z])
      for (let y = Math.max(y0, panel); y < y1; y++) face.set(`${x},${y},${z}`, [x, y, z])
    }
  }
  return {
    id, box,
    look(core) {
      const held = [...posts.values()].map(([x, z]) => {
        for (let y = low - 1; y < panel; y++) if (core.world_solid(x, y, z)) return true
        return false
      })
      return { held, clear: [...face.values()].map(([x, y, z]) => !core.world_solid(x, y, z)) }
    },
  }
}

/**
 * A thing the page settles on the ground it finds (`settle`: its foot's height once it has), `size` its size. The room
 * it takes is counted from its foot, so it is the same room wherever it settles.
 */
export function settling(id: string, [x, , z]: [number, number, number], [across, tall, along]: number[], settle) {
  const spots: number[][] = [], i0 = Math.round(x), j0 = Math.round(z), i1 = Math.floor(across / 2), j1 = Math.floor(along / 2)
  for (let i = i0 - i1; i <= i0 + i1; i++) for (let j = j0 - j1; j <= j0 + j1; j++) spots.push([i, j])
  return {
    id, box: [i0 - i1, j0 - j1, i0 + i1 + 1, j0 + j1 + 1],
    look(core) {
      const foot = settle(core), clear: boolean[] = []
      for (const [i, j] of spots) for (let y = 0; y < tall; y++) clear.push(!core.world_solid(i, Math.round(foot) + y, j))
      return { held: spots.map(([i, j]) => core.roof_at(i, j) === foot), clear }
    },
  }
}

/** The whole list of the module at `file`, or an error: a list that did not arrive is no place with nothing in it. */
export async function loadPlacedThings(file: string | undefined | null) {
  const bad = (why: string) => Error(`--placed-things ${file} ${why}`)
  if (!statSync(resolve(file), { throwIfNoEntry: false })?.isFile()) throw bad('is not a file')
  let module, list
  try { module = await import(pathToFileURL(resolve(file)).href) } catch (e) { throw bad(`cannot be loaded: ${e?.message ?? e}`) }
  if (typeof module.placedThings !== 'function') throw bad('exports no placedThings()')
  try { list = await module.placedThings() } catch (e) { throw bad(`gives no list: ${e?.message ?? e}`) }
  if (!Array.isArray(list) || !list.length) throw bad('lists nothing')
  const odd = list.findIndex(t => typeof t?.id !== 'string' || typeof t.look !== 'function' || !Array.isArray(t.box) || t.box.length !== 4 || !t.box.every(Number.isFinite))
  if (odd >= 0) throw bad(`has no { id, box, look } at ${odd} of its list`)
  return list
}

/** How much of a thing's room a building may fill before the thing is inside it: a sign may touch a cornice, or a lamp its panel. */
const BUILT_IN = 0.25

/** What is wrong with where a thing stands, in words, or null. Not all of its foot has to be held: the ground slopes. */
export function fallen({ held, clear }) {
  if (!held.some(Boolean)) return 'stands on nothing'
  const buried = clear.filter((free) => !free).length
  return buried > clear.length * BUILT_IN ? `is inside a building (${buried} of ${clear.length} cells)` : null
}

const tilesUnder = (level, [x0, z0, x1, z1], round: number) => {
  const tile = (v: number) => Math.floor(v / level.size), names: string[] = []
  for (let i = tile(x0 - round); i <= tile(Math.ceil(x1) - 1 + round); i++) for (let j = tile(z0 - round); j <= tile(Math.ceil(z1) - 1 + round); j++) if (level.tiles[`${i}_${j}`]) names.push(`${i}_${j}`)
  return names
}

/** Everything of the place that decides where a building may stand. A made-up survey may have no streets. */
async function prepareSite(core: WebAssembly.Exports, { heroes, landmarks, tunnels, kerbs, bridges, marks }) {
  if (kerbs) give(core, kerbs, core.bay_kerbs, 'sidewalk survey')
  if (bridges) give(core, bridges, core.bay_bridges, 'bridge survey')
  give(core, tunnels, core.world_tunnel_load, 'tunnel reservation')
  if (marks) give(core, marks, core.bay_marks, 'street marks')
  await placeLandmarks(core, heroes, landmarks)
}

/** What each of `things` finds in the city of these place rules, with the tiles round it loaded. */
async function lookAll(directory: string, level, rules: Buffer<ArrayBuffer>, wasm: NonSharedBuffer, site, things) {
  const core = openCore(wasm)
  await prepareSite(core, site)
  give(core, rules, core.world_rules_load, 'place rules')
  for (const name of [...new Set(things.flatMap(({ box }) => tilesUnder(level, box, ROUND)))].sort()) {
    const { path, sha256 } = level.tiles[name], data = readFileSync(join(directory, path))
    if (createHash('sha256').update(data).digest('hex') !== sha256) throw Error(`changed city tile ${path}`)
    give(core, data, core.bay_load, path)
  }
  return things.map((t) => t.look(core))
}

/**
 * Refuses a release whose own buildings leave a placed thing on nothing or stand where it is. `rules` are the place
 * rules with the release's houses. Returns how many were asked and the ids of those with no tile under them (`skipped`).
 */
export async function checkPlacedInRelease(directory: string, level, rules: Buffer<ArrayBuffer>, wasm: NonSharedBuffer, site, things) {
  if (!things?.length) throw Error('the place does not say what is placed in it')
  const stands = ({ box }) => tilesUnder(level, box, 0).length > 0, skipped = things.filter((t) => !stands(t)).map(({ id }) => id)
  things = things.filter(stands)
  const seen = things.length ? await lookAll(directory, level, rules, wasm, site, things) : []
  const wrong = things.flatMap(({ id }, i: string | number) => { const why = fallen(seen[i]); return why ? [`${id} ${why}`] : [] })
  if (wrong.length) throw Error(`the release's buildings cannot stand with what is placed in the city:\n  ${wrong.join('\n  ')}\nPlace these again (guide/sf-release.md)`)
  return { asked: things.length, skipped }
}
