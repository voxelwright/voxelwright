// What was put in the city by hand at a height of its own (#2580): the billboards that are cells, the things one can
// use and the helicopters' pads. A building selection that moves the roof under one leaves it in the air or inside a
// tower, and nothing on the page would say so. `sf/build.mjs --buildings` asks here, with the city as surveyed beside
// the city with its new buildings, in the full core.
//
// Each thing is asked by what the game itself makes of its record: the cells of a board (page/boards.ts `shape`,
// ad-boards/board.ts `boardEdit`), where a thing settles (page/eggs-things.ts), whether a pad is taken (flight/pads.ts).
// Only what a selection takes away is refused. A building beside a thing may change, and so may one under it as long as
// the thing still stands. What was already wrong in the survey is for the thing's own tools
// (`ad-boards/place.mjs --check`), unless the selection changes the city there too: that cannot be judged.
//
// Not asked here: what the far model alone holds (the lit windows of the first view, the logos' and the neon's seats).
// They are measured in the first view, whose far tiles no selection may change (far/delta.mjs `readFarDelta`).
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { give, openCore } from './houses.mjs'
import { placeLandmarks } from './landmarks.mjs'
import { seated } from './boards.mjs'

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

/** An AI billboard, by its record. (`boardEdit` gives the edit's kind and count first, then boxes of seven.) */
export async function billboard(b) {
  const { boardEdit } = await import('../../games/voxels-world/places/sf/ad-boards/board.ts')
  // A big one has a beam and its walkways 3 under its panel.
  return ofCells(`billboard ${b.id}`, boardEdit(b, [0, 0]).words.slice(2), b.kind === 'kiosk' ? b.base : b.base - 3, 7)
}

/** Everything of the city's own, from the records the page is built with. */
export async function placedThings() {
  const { things } = await import('../page/eggs-things.ts')
  const { PLACED } = await import('../../games/voxels-world/places/sf/ad-boards/placed.ts')
  const { HELIPADS, checkPad } = await import('../../games/voxels-world/places/sf/flight/pads.ts')
  const out = []

  // The boards' own modules read the page's address as they load: they get an empty one, for that long.
  const address = Object.getOwnPropertyDescriptor(globalThis, 'location')
  if (!address) globalThis.location = { search: '', href: 'http://localhost/' }
  try {
    const { shape } = await import('../page/boards.ts')
    const { lettering } = await import('../page/typeface.ts')
    for (const b of seated(JSON.parse(readFileSync(join(import.meta.dirname, 'boards.json'), 'utf8'))).boards) {
      if (b.type !== 'lettering' && b.type !== 'digital') continue
      // Its letters are of one set or the other by the screen it is seen on.
      for (const size of b.type === 'lettering' ? ['display', 'compact'] : [null]) {
        const s = shape(b, b.content.text ?? '', size && await lettering(size)), runs = []
        for (let i = 0; i < s.runs.length; i += 5) { const [x0, x1, y, z] = s.runs.slice(i, i + 4); runs.push(x0, x1, y, y + 1, z, z + 1) }
        out.push(ofCells(`board ${b.id}`, runs, s.middle[1] - s.high / 2 - 2))
      }
    }
  } finally {
    if (!address) delete globalThis.location
  }

  for (const b of PLACED) out.push(await billboard(b))

  // One frame of the page's own things with the eye at each: they settle on the ground there, or do not.
  const none = { add: () => ({ destroy() {} }) }
  const list = (core, eye) => {
    const all = things({ hasMedia: true, pieces: none, hud: {}, input: { live: () => false }, view: () => ({ eye, forward: [0, 0, -1] }), feet: () => null,
      ground: (x, z) => core ? core.feet_at(Math.round(x), Math.round(z)) : NaN, touch: () => false, look: () => 0, words: () => '', use() {} })
    if (core) all.frame(0)
    return all.list
  }
  for (const t of list(null, null)) {
    const a = (t.facing * Math.PI) / 180, across = Math.abs(Math.cos(a)), along = Math.abs(Math.sin(a))
    // Its foot, not the box it turns in: a thing's corner may hang over a step where its middle does not.
    const half = [(t.size[0] * across + t.size[2] * along) / 2, (t.size[0] * along + t.size[2] * across) / 2]
    out.push(settling(`thing ${t.id}`, t.at, half, core => list(core, t.at).find(({ id }) => id === t.id).at[1]))
  }

  for (const [site, { x, z }] of Object.entries(HELIPADS)) {
    out.push({
      id: `pad ${site}`, box: [x - 60, z - 60, x + 60, z + 60],
      look: core => ({ held: [checkPad({ loaded: () => true, world_under: core.world_under, world_kind: core.world_kind }, site) !== null], clear: [] }),
    })
  }
  return out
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
 * rules without and with it, `level` the manifest's finest level. A thing where the survey has no tile has no
 * building to lose. Returns how many were asked.
 */
export async function checkPlacedThings(directory, level, before, after, offline, heroes, landmarks, tunnels, things) {
  const wanted = new Set(), tile = v => Math.floor(v / level.size)
  things = (things ?? await placedThings()).filter(({ box: [x0, z0, x1, z1] }) => {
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
