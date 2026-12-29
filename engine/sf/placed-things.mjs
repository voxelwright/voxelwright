// What was put in the city by hand at a height of its own (#2580): the billboards that are cells, the things one can
// use and the helicopters' pads. A building selection that moves the roof under one leaves it in the air or inside a
// tower, and nothing on the page would say so. `sf/build.mjs --buildings` asks here, with the city as surveyed beside
// the city with its new buildings, in the full core.
//
// The place says what it holds: whoever starts the build names its module (`--placed-things`), whose `placedThings()`
// gives the list. A selection never names one. Each thing is asked by what the game itself makes of its record: the
// cells of a board, where a thing settles, whether a pad is taken.
// Only what the new buildings take away is refused. A building beside a thing may change, and so may one under it as
// long as the thing still stands. What was already wrong in the survey is for the thing's own tools, unless the city
// changes there too: that cannot be judged. What stands on nothing before and after is not judged either, and is named,
// as is a thing with no tile under it.
//
// A release may bring the city's buildings itself (#2844). There is then no city without them to compare with, and the
// build asks each thing by itself (`checkPlacedInRelease`): it stands on something and is not built in.
//
// Not asked here: what the far model alone holds (the lit windows of the first view, the logos' and the neon's seats).
// They are measured in the first view, whose far tiles no selection may change (far/delta.mjs `readFarDelta`).
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { give, openCore } from './houses.mjs'
import { prepareSite } from './building-release.mjs'

/** Cells round a thing whose tiles are loaded with it. */
const ROUND = 200

/**
 * A thing of cells. `runs` are boxes of cells, `step` numbers each ([x0, x1, y0, y1, z0, z1]). Its posts are the
 * columns that reach its lowest cell, up to `panel`: each needs something solid along it or right under it. From
 * `panel` up it is what one looks at: none of that may be filled.
 */
export function ofCells(id, runs, panel, step = 6) {
  let low = Infinity
  const box = [Infinity, Infinity, -Infinity, -Infinity]
  for (let i = 0; i < runs.length; i += step) {
    const [x0, x1, y0, , z0, z1] = runs.slice(i, i + 6)
    low = Math.min(low, y0)
    box[0] = Math.min(box[0], x0); box[1] = Math.min(box[1], z0); box[2] = Math.max(box[2], x1); box[3] = Math.max(box[3], z1)
  }
  if (!(low < panel)) throw Error(`${id} has nothing to stand on`)
  const posts = new Map(), face = new Map()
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
export function settling(id, [x, , z], [across, tall, along], settle) {
  const spots = [], i0 = Math.round(x), j0 = Math.round(z), i1 = Math.floor(across / 2), j1 = Math.floor(along / 2)
  for (let i = i0 - i1; i <= i0 + i1; i++) for (let j = j0 - j1; j <= j0 + j1; j++) spots.push([i, j])
  return {
    id, box: [i0 - i1, j0 - j1, i0 + i1 + 1, j0 + j1 + 1],
    look(core) {
      const foot = settle(core), clear = []
      for (const [i, j] of spots) for (let y = 0; y < tall; y++) clear.push(!core.world_solid(i, Math.round(foot) + y, j))
      return { held: spots.map(([i, j]) => core.roof_at(i, j) === foot), clear }
    },
  }
}

/** The whole list of the module at `file`, or an error: a list that did not arrive is no place with nothing in it. */
export async function loadPlacedThings(file) {
  const bad = why => Error(`--placed-things ${file} ${why}`)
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

/** What the new buildings do to a thing, in words, or null where it still stands as it did. */
export function harmed(before, after) {
  const lost = before.held.filter((was, i) => was && !after.held[i]).length, stood = before.held.filter(Boolean).length
  const buried = before.clear.filter((was, i) => was && !after.clear[i]).length
  if (lost) return `loses what it stands on (${lost} of ${stood} places)`
  if (buried) return `is inside the new building (${buried} cells)`
  if (!stood && after.held.some(Boolean)) return 'stands on nothing in the survey, and the city changes under it'
  return null
}

/** How much of a thing's room a building may fill before the thing is inside it: a sign may touch a cornice, or a lamp its panel. */
const BUILT_IN = 0.25

/** What is wrong with where a thing stands, in words, or null. Not all of its foot has to be held: the ground slopes. */
export function fallen({ held, clear }) {
  if (!held.some(Boolean)) return 'stands on nothing'
  const buried = clear.filter((free) => !free).length
  return buried > clear.length * BUILT_IN ? `is inside a building (${buried} of ${clear.length} cells)` : null
}

/** What a build says of `checkPlacedThings`: nothing it could not judge is called sound. */
export function saidOfPlaced({ asked, skipped, unsupported }) {
  const named = (why, ids) => ids.length ? `; ${ids.length} ${why}: ${ids.join(', ')}` : ''
  return `placed things: ${asked} of ${asked + skipped.length} asked, ${asked - unsupported.length} keep what they stood on${named('have no tile', skipped)}${named('stood on nothing in the survey, not judged', unsupported)}`
}

const tilesUnder = (level, [x0, z0, x1, z1], round) => {
  const tile = v => Math.floor(v / level.size), names = []
  for (let i = tile(x0 - round); i <= tile(Math.ceil(x1) - 1 + round); i++) for (let j = tile(z0 - round); j <= tile(Math.ceil(z1) - 1 + round); j++) if (level.tiles[`${i}_${j}`]) names.push(`${i}_${j}`)
  return names
}

/** What each of `things` finds in the city of these place rules, with the tiles round it loaded. */
async function lookAll(directory, level, rules, wasm, site, things) {
  const core = openCore(wasm)
  await prepareSite(core, site)
  give(core, rules, core.world_rules_load, 'place rules')
  for (const name of [...new Set(things.flatMap(({ box }) => tilesUnder(level, box, ROUND)))].sort()) {
    const { path, sha256 } = level.tiles[name], data = readFileSync(join(directory, path))
    if (createHash('sha256').update(data).digest('hex') !== sha256) throw Error(`changed building source tile ${path}`)
    give(core, data, core.bay_load, path)
  }
  return things.map(t => t.look(core))
}

/**
 * Refuses a selection that takes the roof from under a placed thing or fills one. `before` and `after` are the place
 * rules without and with it, `level` the manifest's finest level, `things` all the place holds. A thing with no tile
 * under it has no building to lose. Returns how many were asked, and the ids of those nothing can be said of: with no
 * tile (`skipped`), and on nothing without the selection (`unsupported`).
 */
export async function checkPlacedThings(directory, level, before, after, offline, site, things) {
  if (!things?.length) throw Error('the place does not say what is placed in it')
  const stands = ({ box }) => tilesUnder(level, box, 0).length > 0, skipped = things.filter(t => !stands(t)).map(({ id }) => id)
  things = things.filter(stands)
  if (!things.length) return { asked: 0, skipped, unsupported: [] }
  const seen = []
  for (const rules of [before, after]) seen.push(await lookAll(directory, level, rules, offline, site, things))
  const wrong = things.flatMap(({ id }, i) => { const why = harmed(seen[0][i], seen[1][i]); return why ? [`${id} ${why}`] : [] })
  if (wrong.length) throw Error(`the selected buildings cannot stand with what is placed in the city:\n  ${wrong.join('\n  ')}\nLeave those buildings out, or place these again first`)
  return { asked: things.length, skipped, unsupported: things.filter((_, i) => !seen[0][i].held.some(Boolean)).map(({ id }) => id) }
}

/**
 * Refuses a release whose own buildings leave a placed thing on nothing or stand where it is. `rules` are the place
 * rules with the release's houses. Returns how many were asked and the ids of those with no tile under them (`skipped`).
 */
export async function checkPlacedInRelease(directory, level, rules, wasm, site, things) {
  if (!things?.length) throw Error('the place does not say what is placed in it')
  const stands = ({ box }) => tilesUnder(level, box, 0).length > 0, skipped = things.filter(t => !stands(t)).map(({ id }) => id)
  things = things.filter(stands)
  const seen = things.length ? await lookAll(directory, level, rules, wasm, site, things) : []
  const wrong = things.flatMap(({ id }, i) => { const why = fallen(seen[i]); return why ? [`${id} ${why}`] : [] })
  if (wrong.length) throw Error(`the release's buildings cannot stand with what is placed in the city:\n  ${wrong.join('\n  ')}\nPlace these again (guide/sf-release.md)`)
  return { asked: things.length, skipped }
}
