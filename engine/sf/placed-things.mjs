// What was put in the city by hand at a height of its own (#2580): the billboards that are cells, the things one can
// use and the helicopters' pads. A building selection that moves the roof under one leaves it in the air or inside a
// tower, and nothing on the page would say so. `sf/build.mjs --buildings` asks here, with the city as surveyed beside
// the city with its new buildings, in the full core.
//
// The place says what it holds (`placedThings` in its own placed-things.mjs), each thing by what the game itself makes
// of its record: the cells of a board, where a thing settles, whether a pad is taken.
// Only what a selection takes away is refused. A building beside a thing may change, and so may one under it as long as
// the thing still stands. What was already wrong in the survey is for the thing's own tools, unless the selection
// changes the city there too: that cannot be judged.
//
// Not asked here: what the far model alone holds (the lit windows of the first view, the logos' and the neon's seats).
// They are measured in the first view, whose far tiles no selection may change (far/delta.mjs `readFarDelta`).
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { give, openCore } from './houses.mjs'
import { placeLandmarks } from './landmarks.mjs'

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

/** A thing the page settles on the ground it finds (`settle`: its foot's height once it has), `half` its size across. */
export function settling(id, [x, , z], half, settle) {
  const spots = []
  for (let i = -Math.floor(half[0]); i <= half[0]; i++) for (let j = -Math.floor(half[1]); j <= half[1]; j++) spots.push([Math.round(x) + i, Math.round(z) + j])
  return {
    id, box: [x - half[0], z - half[1], x + half[0], z + half[1]],
    look(core) {
      const foot = settle(core)
      return { held: spots.map(([i, j]) => core.feet_at(i, j) === foot), clear: [] }
    },
  }
}

/** What a selection does to a thing, in words, or null where it still stands as it did. */
export function harmed(before, after) {
  const lost = before.held.filter((was, i) => was && !after.held[i]).length, stood = before.held.filter(Boolean).length
  const buried = before.clear.filter((was, i) => was && !after.clear[i]).length
  if (lost) return `loses what it stands on (${lost} of ${stood} places)`
  if (buried) return `is inside the new building (${buried} cells)`
  if (!stood && after.held.some(Boolean)) return 'stands on nothing in the survey, and the city changes under it'
  return null
}

/**
 * Refuses a selection that takes the roof from under a placed thing or fills one. `before` and `after` are the place
 * rules without and with it, `level` the manifest's finest level, `things` all the place holds. A thing where the survey has no tile has no
 * building to lose. Returns how many were asked.
 */
export async function checkPlacedThings(directory, level, before, after, offline, heroes, landmarks, tunnels, things) {
  if (!things?.length) throw Error('the place does not say what is placed in it')
  const wanted = new Set(), tile = v => Math.floor(v / level.size)
  things = things.filter(({ box: [x0, z0, x1, z1] }) => {
    let any = false
    for (let i = tile(x0 - ROUND); i <= tile(x1 + ROUND); i++) for (let j = tile(z0 - ROUND); j <= tile(z1 + ROUND); j++) {
      if (level.tiles[`${i}_${j}`]) { wanted.add(`${i}_${j}`); any = true }
    }
    return any
  })
  if (!things.length) return 0
  const seen = []
  for (const rules of [before, after]) {
    const core = openCore(offline)
    await placeLandmarks(core, heroes, landmarks)
    give(core, tunnels, core.world_tunnel_load, 'tunnel reservation')
    give(core, rules, core.world_rules_load, 'place rules')
    for (const name of [...wanted].sort()) {
      const { path, sha256 } = level.tiles[name], data = readFileSync(join(directory, path))
      if (createHash('sha256').update(data).digest('hex') !== sha256) throw Error(`changed building source tile ${path}`)
      give(core, data, core.bay_load, path)
    }
    seen.push(things.map(t => t.look(core)))
  }
  const wrong = things.flatMap(({ id }, i) => { const why = harmed(seen[0][i], seen[1][i]); return why ? [`${id} ${why}`] : [] })
  if (wrong.length) throw Error(`the selected buildings cannot stand with what is placed in the city:\n  ${wrong.join('\n  ')}\nLeave those buildings out, or place these again first`)
  return things.length
}
