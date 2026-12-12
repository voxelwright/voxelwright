// The paint and rails on San Francisco's roads (#450), from the city run's street graphs, its street tags (sf/street-tags.json) and
// the colours OSM gives crossings (sf/crossing-colours.mjs); sf/build.mjs writes them as `bay/marks.bin` beside the
// tiles, and the page server (serve.mjs) the same for its own. The march draws them as lines (page/marks.ts); the core
// uses them for road contact. Terrain workers read only the coverage squares to suppress baked paint.
//
//   node sf/marks.mjs <graph dir> <out.bin> [--tags sf/street-tags.json] [--colours sf/crossing-colours.json]
//
// What is drawn, by the graph alone:
//   - a double yellow line down the middle of a two-way street of the city's grid (primary, secondary, tertiary and
//     their links) or of a residential street whose lanes OSM counts (street-tags.json `marked`: Chestnut Street has
//     its line, Larkin Street north of Broadway, which nobody counted, has none), unless a track runs down its middle
//     (Powell has its cable car, no line) or the way is one carriageway of a divided street (`dividedWays`);
//   - dashed white lines between lanes going one way, where the graph says how many lanes (not where it guessed one);
//   - each mapped crossing that is marked: continental bars (zebra, ladder, marked, yes) or two lines (lines), white,
//     or yellow or in a rainbow where OSM says so of its way or of a node it ends at (crossing-colours.json);
//   - every track's rails, by its gauge (street-tags.json): a cable car's 1067 mm apart with the cable's slot between, a
//     streetcar's 1435 mm. Without street-tags.json, the graph's own tracks (the cable cars' alone).
// Lanes are 3.3 m wide (sf/life.py, page/street.ts: the cars drive them), to the right of the line on a two-way street
// and either side of it on a one-way one.
//
// The file: little-endian int32 words, 'MARK', the count of squares covered and of segments, each square's x0, z0, x1,
// z1, then each segment's x0, z0, x1, z1 and style (cells of 10 cm, x east and z south of the frame's origin). A
// style's low four bits are STYLE (1..15), the next two its colour (COLOUR), bits 8 to 23 its deck ceiling
// (CEILING_SHIFT), and bits 24 to 31 its payload (PAYLOAD_SHIFT, read via style >>> 24).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CEILING_SHIFT } from '../page/marks.ts'
import {
  COVER,
  DEFAULT_ROAD_SURFACE_URL,
  NON_SPLIT_KINDS,
  PAYLOAD_SHIFT,
  ROAD_STYLE,
  STENCIL,
  buildKerbIndex,
  kerbDistancesAt,
  obbIntersects,
  corridorMarksOf,
  centreLine,
  ownsCentre,
  loadRoadSurfaceData,
  packStyle,
  payloadOf,
} from './road-surface.mjs'

export const STYLE = ROAD_STYLE
export { COVER, PAYLOAD_SHIFT, STENCIL, packStyle, payloadOf }
export const COLOUR = { white: 0, yellow: 1, rainbow: 2 }
const KIND_NAME = Object.fromEntries(Object.entries(STYLE).map(([k, v]) => [v, k]))
const COLOUR_NAME = Object.fromEntries(Object.entries(COLOUR).map(([k, v]) => [v, k]))
const STENCIL_NAME = Object.fromEntries(Object.entries(STENCIL).map(([k, v]) => [v, k]))
const COVER_NAME = Object.fromEntries(Object.entries(COVER).map(([k, v]) => [v, k]))
const HERE = dirname(fileURLToPath(import.meta.url))
const LANE = 33
const GRID = new Set(['primary', 'secondary', 'tertiary', 'primary_link', 'secondary_link', 'tertiary_link'])
// A square's name is its south-west corner in UTM 10N kilometres; the frame's origin is 500000 E, 4250000 N, z south.
const squareOf = (name) => { const [e, n] = name.split('_').map(Number); const x0 = Math.round((e * 1000 - 500000) * 10), z1 = Math.round((4250000 - n * 1000) * 10); return [x0, z1 - 10000, x0 + 10000, z1] }

/** A one-way carriageway of the grid this near (cells) and this square with a two-way way of its name makes it one half of a divided street. */
const DIVIDED_NEAR = 120
const DIVIDED_ALIGN = 0.94

/**
 * The ways (OSM ids) that are one carriageway of a divided street: a two-way way of the grid at least half of whose
 * length runs beside a one-way way of the grid with the same name, square to it (DIVIDED_ALIGN) and within
 * DIVIDED_NEAR of it. OSM maps the Broadway Tunnel's east approach so: way 26938247 (two-way) is its north carriageway,
 * and the eastbound carriageway (way 1553078910, one-way) lies beyond a kerbed median 11 m south. A centre line down
 * the two-way way ran down the middle of one carriageway, 4 to 5 m north of the median that parts the directions;
 * in Mapillary's pictures there is no line there, the median does it (#704).
 */
export function dividedWays(roads, { isGrid, oneWay }) {
  const key = (x, z) => `${Math.floor(x / 200)}_${Math.floor(z / 200)}`, near = new Map()
  for (const r of roads) {
    if (!oneWay(r) || !isGrid(r) || !r.name) continue
    const [a, b] = r.line
    for (let gx = Math.floor(Math.min(a[0], b[0]) / 200); gx <= Math.floor(Math.max(a[0], b[0]) / 200); gx++) for (let gz = Math.floor(Math.min(a[1], b[1]) / 200); gz <= Math.floor(Math.max(a[1], b[1]) / 200); gz++) {
      const k = `${gx}_${gz}`
      if (!near.has(k)) near.set(k, [])
      near.get(k).push(r)
    }
  }
  const length = new Map(), beside = new Map()
  for (const r of roads) {
    if (oneWay(r) || !isGrid(r) || !r.name || r.nodes[0] > r.nodes[1]) continue
    const [a, b] = r.line, dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz), way = Number(r.id.split('/')[0])
    if (l < 1) continue
    length.set(way, (length.get(way) ?? 0) + l)
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
    let found = false
    for (let i = -1; i <= 1 && !found; i++) for (let j = -1; j <= 1 && !found; j++) for (const o of near.get(key(mid[0] + i * 200, mid[1] + j * 200)) ?? []) {
      if (o.name !== r.name) continue
      const [c, d] = o.line, ex = d[0] - c[0], ez = d[1] - c[1], m = Math.hypot(ex, ez)
      if (m < 1 || Math.abs((dx * ex + dz * ez) / (l * m)) < DIVIDED_ALIGN) continue
      const u = Math.max(0, Math.min(1, ((mid[0] - c[0]) * ex + (mid[1] - c[1]) * ez) / (m * m)))
      if (Math.hypot(mid[0] - c[0] - ex * u, mid[1] - c[1] - ez * u) <= DIVIDED_NEAR) { found = true; break }
    }
    if (found) beside.set(way, (beside.get(way) ?? 0) + l)
  }
  return new Set([...beside].filter(([way, l]) => l >= 0.5 * length.get(way)).map(([way]) => way))
}

/**
 * What paint each road of some graphs should have, by the rules marksOf draws by and the course auditor holds the
 * page to (scripts/audit-course.mjs): `roads` (each directed road once, by id) and `paint`, by road id, of
 * { both (two-way), centre (a double yellow down its middle, before rails are cleared from it), lanes (lanes each
 * way the dashes divide: 1 where the graph guessed), why (a word for why there is no centre line: 'apart', 'one-way',
 * 'divided', 'unmarked', or null) }; `tracks` (street-tags.json's, or the graphs' own cable cars) and `trackNear`
 * (how far a point is from the nearest, in cells, to 40: a centre line is not drawn within 25 of rails).
 */
export function paintPlan(graphs, { tags = null } = {}) {
  const wayOf = (r) => Number(r.id.split('/')[0]), grid = new Set(tags?.grid ?? []), apart = new Set(tags?.apart ?? []), marked = new Set(tags?.marked ?? [])
  const isGrid = (r) => GRID.has(r.highway) || grid.has(wayOf(r)), isApart = (r) => r.tunnel === 'yes' || r.bridge === 'yes' || apart.has(wayOf(r))
  const roads = new Map()
  for (const g of graphs) for (const r of g.roads) if (!roads.has(r.id)) roads.set(r.id, r)
  const pair = (r) => `${Math.min(...r.nodes)}/${Math.max(...r.nodes)}`
  const directions = new Map()
  for (const r of roads.values()) { const k = pair(r); directions.set(k, (directions.get(k) ?? 0) + 1) }
  const oneWay = (r) => directions.get(pair(r)) === 1
  const divided = dividedWays([...roads.values()], { isGrid, oneWay })
  const paint = new Map()
  for (const r of roads.values()) {
    const both = !oneWay(r), lanes = r.lanesInferred ? 1 : r.lanes
    const why = isApart(r) ? 'apart' : !both ? 'one-way' : !(isGrid(r) || marked.has(wayOf(r))) ? 'unmarked' : divided.has(wayOf(r)) ? 'divided' : null
    paint.set(r.id, { both, centre: why === null, lanes, why })
  }
  const seen = new Set()
  const tracks = []
  if (tags) for (const t of tags.tracks) tracks.push(t)
  else for (const g of graphs) for (const t of g.tracks ?? []) if (!seen.has(t.id)) { seen.add(t.id); tracks.push({ ...t, gauge: 1067 }) }
  // Each piece of track by every square of 20 m its box covers (a piece between two of OSM's nodes runs to 287 m: filed
  // by where it starts alone, a centre line beside its far part found no track and was drawn over the rails).
  const near = new Map(), key = (x, z) => `${Math.floor(x / 200)}_${Math.floor(z / 200)}`
  for (const t of tracks) for (let i = 0; i + 1 < t.line.length; i++) {
    const [a, b] = [t.line[i], t.line[i + 1]]
    for (let gx = Math.floor(Math.min(a[0], b[0]) / 200); gx <= Math.floor(Math.max(a[0], b[0]) / 200); gx++) for (let gz = Math.floor(Math.min(a[1], b[1]) / 200); gz <= Math.floor(Math.max(a[1], b[1]) / 200); gz++) {
      const k = `${gx}_${gz}`
      if (!near.has(k)) near.set(k, [])
      near.get(k).push([a, b])
    }
  }
  /** How far a point is from the nearest track, in cells (to 40). */
  const trackNear = (p) => {
    let best = 40
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const [a, b] of near.get(key(p[0] + i * 200, p[1] + j * 200)) ?? []) {
      const dx = b[0] - a[0], dz = b[1] - a[1], l2 = dx * dx + dz * dz
      const u = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / l2)) : 0
      best = Math.min(best, Math.hypot(p[0] - a[0] - dx * u, p[1] - a[1] - dz * u))
    }
    return best
  }
  return { roads, paint, tracks, trackNear }
}

/**
 * The marks of some squares' graphs: the squares they cover and the segments. `tags` is street-tags.json (tracks with
 * their gauge, the grid's ways and those apart from the street), `colours` crossing-colours.json, and `roadSurface`
 * optional citywide pavement and lane records (sf/road-surface-data.json, #1420).
 */
export function marksOf(graphs, { tags = null, colours = { ways: {}, nodes: {} }, roadSurface = null } = {}) {
  const covers = graphs.map((g) => squareOf(g.square)), segs = [], seen = new Set()
  const add = (a, b, style) => segs.push([Math.round(a[0]), Math.round(a[1]), Math.round(b[0]), Math.round(b[1]), style | 0])
  const planResult = paintPlan(graphs, { tags })
  const { roads, paint, tracks, trackNear } = planResult
  const kerbIndex = buildKerbIndex(graphs)
  const corridor = roadSurface ? corridorMarksOf(graphs, { surfaceData: roadSurface, paintPlanResult: planResult, kerbIndex }) : { segs: [], handledRoadIds: new Set() }
  const clip = corridor.clip ?? ((a, b) => [a, b])
  for (const r of roads.values()) {
    if (corridor.handledRoadIds.has(r.id)) continue
    const [a, b] = r.line, dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz), plan = paint.get(r.id)
    if (l < 5 || plan.why === 'apart') continue
    const right = [-dz / l, dx / l], both = plan.both
    const shift = (p, by) => [p[0] + right[0] * by, p[1] + right[1] * by]
    // The middle once a street: from the direction whose first node is the lesser, every 5 m of it clear of rails (a
    // way 123 m long had rails along 37 m of it, and its middle was clear of them).
    if (plan.centre && ownsCentre(r)) {
      const span = clip(a, b, 1.5)
      if (span) centreLine(span[0], span[1], trackNear, add)
    }
    for (let k = 1; k < plan.lanes; k++) {
      const off = both ? k * LANE : (k - plan.lanes / 2) * LANE
      const span = clip(shift(a, off), shift(b, off), 0.5)
      if (span) add(span[0], span[1], STYLE.whiteDash)
    }
  }
  for (const s of corridor.segs) segs.push(s)
  const crossings = []
  for (const g of graphs) for (const c of g.crossings ?? []) {
    if (seen.has(`c${c.id}`)) continue
    seen.add(`c${c.id}`)
    let style = ['zebra', 'ladder', 'marked', 'yes', 'zebra:bicolour', 'ladder:skewed', 'ladder:paired', 'zebra:paired'].includes(c.markings) ? STYLE.crossBars : c.markings === 'lines' ? STYLE.crossLines : 0
    const colour = colours.ways[c.id.split('/')[0]] ?? colours.nodes[c.nodes[0]] ?? colours.nodes[c.nodes[1]]
    // A rainbow crossing is six bands of colour, whatever its markings tag says of its lines.
    if (colour === 'rainbow' && style) style = STYLE.crossBars
    if (style && Math.hypot(c.line[1][0] - c.line[0][0], c.line[1][1] - c.line[0][1]) >= 20) {
      crossings.push([c.line[0].map(Math.round), c.line[c.line.length - 1].map(Math.round), style | ((COLOUR[colour] ?? 0) << 4)])
    }
  }
  // Merge collinear touching crossing halves (OSM splits crosswalks at street centrelines, which broke rainbow bar
  // order and left mid-street gaps across regular crossings).
  const ptKey = (p, style) => `${style}:${p[0]},${p[1]}`
  const byEnd = new Map()
  const dir = (a, b) => { const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz) || 1; return [dx / l, dz / l] }
  for (let i = 0; i < crossings.length; i++) {
    const [a, b, st] = crossings[i]
    for (const p of [a, b]) { const k = ptKey(p, st); let list = byEnd.get(k); if (!list) byEnd.set(k, (list = [])); list.push(i) }
  }
  const joined = []
  const usedCross = new Uint8Array(crossings.length)
  for (let i = 0; i < crossings.length; i++) {
    if (usedCross[i]) continue
    usedCross[i] = 1
    let [a, b, st] = crossings[i]
    for (const end of [1, 0]) {
      for (;;) {
        const cur = end ? b : a, [ux, uz] = end ? dir(a, b) : dir(b, a)
        const next = (byEnd.get(ptKey(cur, st)) ?? []).find((j) => {
          if (usedCross[j]) return false
          const [c, d] = crossings[j], other = c[0] === cur[0] && c[1] === cur[1] ? d : c
          const [vx, vz] = dir(cur, other)
          return ux * vx + uz * vz > 0.96
        })
        if (next === undefined) break
        usedCross[next] = 1
        const [c, d] = crossings[next], other = c[0] === cur[0] && c[1] === cur[1] ? d : c
        if (end) b = other; else a = other
      }
    }
    joined.push([a, b, st])
  }
  // At a shared graph node two 3 m crossings can weave through each
  // other. Spread their mouths either side of the angle bisector, then
  // cast back from the street to the curb. Both must fit or neither moves.
  const mouths = new Map()
  for (const [a, b] of joined) for (const [p, q] of [[a, b], [b, a]]) {
    const key = p.join(',')
    if (!mouths.has(key)) mouths.set(key, [])
    mouths.get(key).push([p, q])
  }
  for (const pair of mouths.values()) {
    if (pair.length !== 2 || !kerbIndex.segs.length) continue
    const [[a, b], [c, d]] = pair
    const [x, z] = dir(a, b), [u, v] = dir(c, d)
    if (Math.abs(x * u + z * v) > 0.85 || Math.min(Math.hypot(a[0] - b[0], a[1] - b[1]), Math.hypot(c[0] - d[0], c[1] - d[1])) < 80) continue
    const [dx, dz] = dir([u, v], [x, z])
    const fit = (end, shift) => {
      const p = [a[0] + dx * shift, a[1] + dz * shift]
      const [ix, iz] = dir(p, end)
      const { left } = kerbDistancesAt(kerbIndex, p[0] + 40 * ix, p[1] + 40 * iz, ix, iz, 66)
      if (left === null) return null
      const tx = Math.round(p[0] + (40 - left) * ix), tz = Math.round(p[1] + (40 - left) * iz)
      return Math.hypot(tx - a[0], tz - a[1]) <= 28 ? [tx, tz] : null
    }
    for (const shift of [16, 19, 22, 25, 28]) {
      const p = fit(b, shift), q = fit(d, -shift)
      if (!p || !q || obbIntersects(...p, ...b, 15.5, ...q, ...d, 15.5)) continue
      a.splice(0, 2, ...p)
      c.splice(0, 2, ...q)
      break
    }
  }
  // Where there is no reliable fit, restrict the paint to the part
  // clear of the other approach. The two four-bit offsets leave the
  // original endpoints in place for the survey and tyre contacts.
  const setback = (a, b) => {
    const [x, z] = dir(a, b)
    let cells = 0
    for (const [p, q] of mouths.get(a.join(',')) ?? []) {
      if (p === a || p[0] !== a[0] || p[1] !== a[1]) continue
      const [u, v] = dir(p, q)
      const dot = x * u + z * v
      if (Math.abs(dot) < 0.96) cells = Math.max(cells, 15 * Math.sqrt((1 + dot) / (1 - dot)) + 1)
    }
    return Math.min(15, Math.ceil(cells / 2), Math.max(0, Math.floor((Math.hypot(a[0] - b[0], a[1] - b[1]) - 10) / 4)))
  }
  for (const [a, b, style] of joined) add(a, b, style | (setback(a, b) << 24) | (setback(b, a) << 28))
  // The rails of the squares covered (street-tags.json holds the whole city's).
  const inside = (p) => covers.some((c) => p[0] >= c[0] - 50 && p[1] >= c[1] - 50 && p[0] < c[2] + 50 && p[1] < c[3] + 50)
  for (const t of tracks) {
    const style = t.gauge === 1067 ? STYLE.railsCable : STYLE.rails
    for (let i = 0; i + 1 < t.line.length; i++) if ((t.line[i][0] !== t.line[i + 1][0] || t.line[i][1] !== t.line[i + 1][1]) && (inside(t.line[i]) || inside(t.line[i + 1]))) add(t.line[i], t.line[i + 1], style)
  }
  return { covers, segs }
}

/**
 * A style's ceiling, from bit CEILING_SHIFT (page/marks.ts) for 16 bits: the top (cells) of the lowest deck over the
 * segment, plus one; 0 where no deck is over it. A mark is drawn on the ground alone, and the ground under a deck is
 * lower than it: the march draws no mark on a surface within CEILING_CLEAR of its ceiling or over it. A mark is flat,
 * a line in x and z: drawn by those alone, the streets under the Bay Bridge's approach painted its deck 50 m over
 * them, across its lanes (#712).
 */
/** The ceiling a style carries (cells), or null. */
export const ceilingOf = (style) => { const c = (style >>> CEILING_SHIFT) & 0xffff; return c ? c - 1 : null }
/** How far apart a segment's decks are read, and where a segment is cut when they change (cells): a dash's period (page/marks.ts, 3 m in 9 m), so a dashed line keeps its phase across the cut. */
const DECK_STEP = 90
/** And how far apart along each piece the deck is read (cells). */
const DECK_READ = 20

/**
 * The marks with a ceiling on every segment a deck stands over (`deckTop(x, z)`: the top, in cells, of the lowest deck
 * over that column, or null; `coreDecks` reads the core's). A line is cut into pieces of DECK_STEP where a deck begins
 * or ends over it, so the street beyond keeps its paint, and each piece under a deck takes the lowest top along it.
 * Crossings, bike crossings, stop bars, stencils, repair patches and iron covers are never split and take the lowest
 * ceiling over their whole length; bits 24..31 (payload) are always preserved (#1418).
 */
export function underDecks({ covers, segs }, deckTop) {
  const out = []
  const ceilingMask = 0xffff << CEILING_SHIFT
  const lowest = (x0, z0, dx, dz, from, to) => {
    let low = null
    for (let t = from; ; t = Math.min(to, t + DECK_READ)) {
      const y = deckTop(Math.round(x0 + dx * t), Math.round(z0 + dz * t))
      if (y !== null && (low === null || y < low)) low = y
      if (t >= to) return low
    }
  }
  const put = (a, b, style, low) => out.push([
    a[0], a[1], b[0], b[1],
    low === null ? style : ((style & ~ceilingMask) | ((Math.min(0xfffe, Math.max(0, low)) + 1) << CEILING_SHIFT)) | 0,
  ])
  for (const s of segs) {
    const [x0, z0, x1, z1, style] = s, l = Math.hypot(x1 - x0, z1 - z0), kind = style & 15
    if (!l) { out.push(s); continue }
    const dx = (x1 - x0) / l, dz = (z1 - z0) / l, at = (t) => [Math.round(x0 + dx * t), Math.round(z0 + dz * t)]
    if (NON_SPLIT_KINDS.has(kind) || l <= DECK_STEP) { put([x0, z0], [x1, z1], style, lowest(x0, z0, dx, dz, 0, l)); continue }
    // Pieces of DECK_STEP from the segment's start, the last shorter; neighbours both under a deck, or both not, are one.
    let from = 0, low = lowest(x0, z0, dx, dz, 0, Math.min(DECK_STEP, l))
    for (let t = DECK_STEP; t < l; t += DECK_STEP) {
      const next = lowest(x0, z0, dx, dz, t, Math.min(t + DECK_STEP, l))
      if ((next === null) === (low === null)) { if (next !== null && next < low) low = next; continue }
      put(from ? at(from) : [x0, z0], at(t), style, low)
      from = t; low = next
    }
    put(from ? at(from) : [x0, z0], [x1, z1], style, low)
  }
  return { covers, segs: out }
}

/**
 * The lowest deck over a column, as the core has it (`deckTop` for underDecks): the surveyed decks (`bridges`, sf/bridges.mjs
 * bridgesBin) and the landmarks' (`heroes`, sf/heroes.json), read from a core (`wasm`, page/core.wasm's bytes) for
 * each layer a road can have.
 */
export async function coreDecks({ wasm, bridges, heroes }) {
  const { place } = await import('../page/bay.ts')
  const api = (await WebAssembly.instantiate(await WebAssembly.compile(wasm))).exports
  api.bay_begin()
  for (const h of heroes) {
    if (h.only === 'night') continue
    const p = place(h.at[0], h.at[1]), toward = place(h.toward[0], h.toward[1])
    api.bay_hero(h.sort, Math.round(p.x), Math.round(p.z), Math.round(h.foot * 10), Math.round(Math.atan2(toward.z - p.z, toward.x - p.x) * 1e6))
  }
  const room = api.bay_room(bridges.length)
  new Uint8Array(api.memory.buffer, room, bridges.length).set(bridges)
  if (api.bay_bridges() < 0) throw new Error('the core did not take the bridges\' bytes')
  return (x, z) => {
    let low = null
    for (let layer = 0; layer <= 4; layer++) { const y = api.bay_bridge_y(x, z, layer); if (y > -1_000_000 && (low === null || y < low)) low = y }
    return low
  }
}

/** The marks of every graph in a folder, with the rails, crossing colours, and verified road-surface data the repo keeps. */
export function marksIn(
  dir,
  tags = join(HERE, 'street-tags.json'),
  colours = join(HERE, 'crossing-colours.json'),
  roadSurface = DEFAULT_ROAD_SURFACE_URL,
) {
  const graphs = readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')))
  return marksOf(graphs, {
    tags: JSON.parse(readFileSync(tags, 'utf8')),
    colours: JSON.parse(readFileSync(colours, 'utf8')),
    roadSurface: loadRoadSurfaceData(roadSurface),
  })
}

/** Structured summary counts of marks (accepts either { covers, segs } or marksBytes Buffer/Uint8Array). */
export function marksSummary(input) {
  const byKind = {}, byStyle = {}, stencils = {}, covers = {}
  let squares = 0, segments = 0, underDeck = 0, bytes = 0
  let pciCount = 0, pciMin = Infinity, pciMax = -Infinity

  const tallyStyle = (s) => {
    const kind = s & 15, c = (s >> 4) & 3, p = payloadOf(s)
    const kName = KIND_NAME[kind] ?? `kind${kind}`
    byKind[kName] = (byKind[kName] ?? 0) + 1
    const sName = c && kind <= 7 ? `${kName}/${COLOUR_NAME[c] ?? c}` : kName
    byStyle[sName] = (byStyle[sName] ?? 0) + 1
    if (ceilingOf(s) !== null) underDeck++
    if (kind === STYLE.stencil) {
      const sn = STENCIL_NAME[p] ?? `p${p}`
      stencils[sn] = (stencils[sn] ?? 0) + 1
    } else if (kind === STYLE.iron) {
      const cn = COVER_NAME[p] ?? `p${p}`
      covers[cn] = (covers[cn] ?? 0) + 1
    } else if (kind === STYLE.laneWear) {
      pciCount++
      if (p < pciMin) pciMin = p
      if (p > pciMax) pciMax = p
    }
  }

  if (input instanceof Uint8Array || Buffer.isBuffer(input)) {
    bytes = input.byteLength
    const w = new Int32Array(input.buffer, input.byteOffset, input.byteLength / 4)
    squares = w[1]; segments = w[2]
    for (let i = 0; i < segments; i++) tallyStyle(w[3 + squares * 4 + i * 5 + 4])
  } else {
    squares = input.covers.length; segments = input.segs.length
    bytes = (3 + squares * 4 + segments * 5) * 4
    for (const seg of input.segs) tallyStyle(seg[4])
  }

  return {
    squares,
    segments,
    underDeck,
    bytes,
    byKind,
    byStyle,
    stencils,
    covers,
    pci: pciCount ? { count: pciCount, min: pciMin, max: pciMax } : { count: 0, min: null, max: null },
  }
}

/** What some marks hold, in words: squares, segments and each style's count. */
export function said(bytes) {
  const s = marksSummary(bytes)
  return `${s.squares} squares, ${s.segments} segments (${s.underDeck} under a deck), ${s.bytes} bytes ${JSON.stringify(s.byStyle)}`
}

/** The squares some marks cover, with no segments (marks-squares.bin): all the core reads (bay.rs `marks`). */
export const squaresBytes = (m) => marksBytes({ covers: m.covers, segs: [] })

/** The marks as the core takes them (bay.rs `marks`). */
export function marksBytes({ covers, segs }) {
  const w = new Int32Array(3 + covers.length * 4 + segs.length * 5)
  w.set([0x4b52414d, covers.length, segs.length])
  covers.forEach((c, i) => w.set(c, 3 + i * 4))
  segs.forEach((s, i) => w.set(s, 3 + covers.length * 4 + i * 5))
  return Buffer.from(w.buffer)
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const [dir, out] = process.argv.slice(2), opt = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
  const bytes = marksBytes(marksIn(dir, opt('tags', join(HERE, 'street-tags.json')), opt('colours', join(HERE, 'crossing-colours.json'))))
  writeFileSync(out, bytes)
  console.log(`  marks: ${said(bytes)}`)
}
