// Finds where the AI billboards stand (#2450): reads where the galleries saw each ad (sightings.json) and the built city,
// and writes placed.ts, which is what the game reads and what counts. Run it by hand when a sighting is added:
//
//   node games/voxels-world/places/sf/ad-boards/place.ts --dist <realm build> [--dry]
//   node games/voxels-world/places/sf/ad-boards/place.ts --dist <realm build> --check [--settle]
//
// After a new release of the city's ground, --check says which boards no longer stand right where they are. --settle then
// sets the feet of those whose ground only rose or sank (and lifts a panel that hangs low over a road), finds a new place for those that cannot stay (where their ad was
// seen, by the same rules), and leaves every other board alone. Ids, ads and shapes stay.
//
// A photo tells where the reader was, not where the board stands. So a board's place is searched for beside the road
// ahead of that point: open ground for its column or a roof for its legs, no road or deck through it, its whole panel
// over what is under it, in plain sight from the photo's point and some way before it, and not on top of another board.
// An ad at the kerb gets a poster on the nearest pavement. Ads seen only out of town take the backs of the city's boards.
// A big board is the shape of the ad it was seen with (ads.ts `panel`), and the ad on its back is of that shape too. Room
// is looked for as for a long one, so an ad that turns out to be squarer moves no board.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCity } from '../../../../../engine/test/lib/city.ts'
import { place } from '../../../../../engine/runtime/utm.ts'
import type { Box } from '../../../../../engine/sf/place-rules.ts'
import type { CoreExports } from '../../../../../engine/page/core-abi.d.ts'
import { ADS } from './ads.ts'
import { PANEL, SHORT, frameOf, type BoardKind, type BoardRecord } from './board.ts'
import { PLACED } from './placed.ts'

/** A place on the ground, x and z (cells). */
type Spot = readonly [number, number]
/** A place an ad was seen from, as sightings.json has it: `at` is latitude and longitude, `heading` the way the reader drove. */
interface Sighting { ad: string; at: [lat: number, lon: number]; street?: boolean; road?: string; heading?: keyof typeof TOWARD; board?: string }
interface Seen extends Sighting { p: Spot }
/** The city round a box: its ground, what stands on it, what its top is made of (a material), and the highest deck over it (`NONE`: none). */
interface Land { ground(x: number, z: number): number; feet(x: number, z: number): number; top(x: number, z: number): number; deck(x: number, z: number): number }
/** A place found for a board. The less it costs, the better it is. */
interface Found extends Pick<BoardRecord, 'kind' | 'at' | 'foot' | 'base' | 'bearing'> { cost: number }
/** A board while the ads are given out. Only one placed in this run has a cost. */
interface Standing extends Omit<BoardRecord, 'ads'> { ads: [string, string | null]; cost?: number }

const HERE = dirname(fileURLToPath(import.meta.url))
const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? null : process.argv[i + 1] }
const dist = resolve(arg('dist') ?? 'engine/dist-sf')
const { seen, away } = JSON.parse(readFileSync(join(HERE, 'sightings.json'), 'utf8')) as { seen: Sighting[]; away: string[] }
const NONE = -2147483648, ROAD = 6, PAVED = 7, LEAVES = 13, WATER = 5
/** How high a panel hangs over a road under it (cells): a bus is 33 high. */
const CLEAR = 45
const TOWARD = { N: [0, -1], S: [0, 1], E: [0.7, -0.7], W: [-0.7, 0.7] } satisfies Record<string, Spot>

const city = await openCity(dist)
/** The city round a box, with its bridges and kerbs, and what a column of it holds. */
async function open(box: Readonly<Box>): Promise<Land> {
  // The whole core is there: `world` names only what it calls itself.
  const api = await city.world([], box) as Awaited<ReturnType<typeof city.world>> & CoreExports
  for (const [file, call] of [['kerbs.bin', 'bay_kerbs'], ['bridges.bin', 'bay_bridges']] as const) {
    const bytes = readFileSync(join(dist, 'bay', file)), room = api.bay_room(bytes.length)
    new Uint8Array(api.memory.buffer, room, bytes.length).set(bytes)
    if ((api[call] as (bytes: number) => number)(bytes.length) < 0) // (The core knows the length from `bay_room`, and takes none.)
      throw Error(`${file}: this core does not read it`)
  }
  const deck = (x: number, z: number) => Math.max(api.bay_bridge_y(x, z, 1), api.bay_bridge_y(x, z, 2), api.bay_bridge_y(x, z, 3))
  return { ground: (x: number, z: number) => api.ground_at(x, z), feet: (x: number, z: number) => api.roof_at(x, z), top: (x: number, z: number) => api.top_at(x, z) & 15, deck }
}
const round = (v: number) => Math.round(v)
/** Over the ground a board's panel and walkways cover, `each(x, z)`; false as soon as one is. */
function under(at: Spot, bearing: number, kind: BoardKind, each: (x: number, z: number) => boolean | void, margin = 0) {
  const { wide, deep } = PANEL[kind], { normal, right } = frameOf(bearing), out = deep / 2 + (kind === 'kiosk' ? 1 : 11) + margin, half = wide / 2 + margin
  for (let u = -half; u <= half; u += 3) for (let w = -out; w <= out; w += 3) if (each(round(at[0] + right[0] * u + normal[0] * w), round(at[1] + right[1] * u + normal[1] * w)) === false) return false
  return true
}

/** The way the road runs at `p`: the long axis of the road's cells round it, turned the way the reader drove. */
function wayOf(land: Land, p: Spot, on: (x: number, z: number) => boolean, heading?: Sighting['heading']): Spot {
  let xx = 0, xz = 0, zz = 0
  for (let i = -500; i <= 500; i += 10) for (let j = -500; j <= 500; j += 10) if (i * i + j * j < 250000 && on(p[0] + i, p[1] + j)) { xx += i * i; xz += i * j; zz += j * j }
  const a = 0.5 * Math.atan2(2 * xz, xx - zz), way: Spot = [Math.cos(a), Math.sin(a)], toward = TOWARD[heading!] /* none: no such entry */ ?? [0, -1]
  return way[0] * toward[0] + way[1] * toward[1] < 0 ? [-way[0], -way[1]] : way
}

const boards: Standing[] = [], used = new Map<string, number>()
const named = (ad: string) => { const n = (used.get(ad) ?? 0) + 1; used.set(ad, n); return n > 1 ? `${ad}-${n}` : ad }
/** The shape of an ad's picture. */
const shape = (ad: string) => { const a = ADS.find((a) => a.id === ad); if (!a) throw Error(`${ad}: no such ad`); return a.panel ?? 'long' }
const gap = (a: Spot, b: Spot) => Math.hypot(a[0] - b[0], a[1] - b[1])

/** What a big board's column, or its legs, stand on: open ground or one flat roof, never a road (`clear`). */
function footingOf(land: Land, at: Spot) {
  let clear = true, roof = false
  const footing: number[] = []
  for (let i = -9; i <= 9; i += 3) for (let j = -9; j <= 9; j += 3) {
    const x = at[0] + i, z = at[1] + j, f = land.feet(x, z), g = land.ground(x, z)
    if (land.deck(x, z) > NONE + 1 || (f - g < 20 && (land.top(x, z) === ROAD || land.top(x, z) === LEAVES))) clear = false
    if (f - g >= 20) roof = true
    footing.push(f)
  }
  const foot = Math.min(...footing)
  return { clear, roof, foot, rise: Math.max(...footing) - foot }
}

/** The best place for a big board that is read from `p`, or null. */
function bulletin(land: Land, p: Spot, sight: Pick<Sighting, 'heading'>) {
  const deckHere = land.deck(...p), onDeck = deckHere > NONE + 1
  const level = onDeck ? deckHere : land.ground(...p)
  const on = onDeck ? (x: number, z: number) => land.deck(x, z) > NONE + 1 : (x: number, z: number) => land.top(x, z) === ROAD
  const ways = sight.heading ? [wayOf(land, p, on, sight.heading)] : (([a, b]: Spot): Spot[] => [[a, b], [-a, -b]])(wayOf(land, p, on))
  let best: Found | null = null
  for (const way of ways) for (let along = 250; along <= 1900; along += 50) for (let aside = -760; aside <= 760; aside += 30) {
    if (Math.abs(aside) < 110 || Math.atan2(Math.abs(aside), along) > 0.75) continue
    const at: Spot = [round(p[0] + way[0] * along - way[1] * aside), round(p[1] + way[1] * along + way[0] * aside)]
    if (boards.some((b) => b.kind !== 'kiosk' && gap(b.at, at) < 330)) continue
    // It looks down the road it is read from, and a little at the reader.
    const back = [p[0] - at[0], p[1] - at[1]], far = Math.hypot(...back), n = [back[0] / far - way[0] * 0.8, back[1] / far - way[1] * 0.8]
    const bearing = Math.round(((Math.atan2(n[0], -n[1]) * 180) / Math.PI + 360) % 360)
    let low = Infinity, high = -Infinity, over = -Infinity, road = -Infinity
    if (!under(at, bearing, 'pole', (x, z) => {
      const d = land.deck(x, z), f = land.feet(x, z)
      if (d > NONE + 1) over = Math.max(over, d)
      if (land.top(x, z) === WATER) return false
      low = Math.min(low, f); high = Math.max(high, f)
      if (land.top(x, z) === ROAD) road = Math.max(road, land.ground(x, z))
      return true
    }, 6)) continue
    if (over > NONE + 1) continue
    const { clear, roof, foot, rise } = footingOf(land, at)
    if (!clear || (roof ? high - low > 34 || low < land.ground(...at) + 20 : rise > 14)) continue
    const base = Math.max(level + 58, high + (roof ? 16 : 22), road + CLEAR), kind = roof ? 'roof' : 'pole'
    const post = base - (roof ? low : foot)
    if (base > level + 190 || post > (roof ? 120 : 330)) continue
    // In plain sight: from the photo's point and from 60 m before it, to both ends of the panel and its middle.
    const { right } = frameOf(bearing)
    let hidden = 0
    for (const before of [0, 600]) for (const u of [-64, 0, 64]) {
      const from: Spot = [p[0] - way[0] * before, p[1] - way[1] * before], to: Spot = [at[0] + right[0] * u, at[1] + right[1] * u], eye = (on(round(from[0]), round(from[1])) && onDeck ? land.deck(round(from[0]), round(from[1])) : level) + 14
      const steps = Math.ceil(gap(from, to) / 12)
      for (let k = 1; k < steps; k++) {
        const t = k / steps, x = round(from[0] + (to[0] - from[0]) * t), z = round(from[1] + (to[1] - from[1]) * t), y = eye + (base + 10 - eye) * t, d = land.deck(x, z)
        if (land.feet(x, z) > y || (d > NONE + 1 && Math.abs(d - y) < 12)) { hidden++; break }
      }
    }
    if (hidden > 2) continue
    const crowd = boards.reduce((s, b) => s + (b.kind === 'kiosk' ? 0 : Math.max(0, 520 - gap(b.at, at)) * 0.35), 0)
    const cost = Math.abs(along - 900) * 0.25 + Math.abs(aside) * 0.3 + post * 0.35 + (base - level - 58) * 0.8 + hidden * 140 + crowd - (roof ? 40 : 0)
    if (!best || cost < best.cost) best = { cost, kind, at, foot: roof ? low : foot, base, bearing }
  }
  return best
}

// The kerb raises a pavement a cell or two over the ground under it: what is higher is a wall.
const flat = (land: Land, x: number, z: number) => land.top(x, z) === PAVED && land.feet(x, z) - land.ground(x, z) <= 3
const SPOTS: Spot[] = []
for (let i = -700; i <= 700; i += 7) for (let j = -700; j <= 700; j += 7) SPOTS.push([i, j])
SPOTS.sort((a, b) => Math.hypot(...a) - Math.hypot(...b))
/** The nearest pavement with room for a poster, square to its kerb, so whoever walks along it reads it. */
function kiosk(land: Land, p: Spot): Found | null {
  for (const [i, j] of SPOTS) {
    const x = p[0] + i, z = p[1] + j
    if (!flat(land, x, z) || boards.some((b) => gap(b.at, [x, z]) < 80)) continue
    let kerb: [far: number, x: number, z: number] | null = null
    for (let a = 0; a < 32; a++) for (let r = 6; r <= 26; r += 2) { const c = Math.cos((a * Math.PI) / 16), s = Math.sin((a * Math.PI) / 16); if (land.top(round(x + c * r), round(z + s * r)) === ROAD) { if (!kerb || r < kerb[0]) kerb = [r, c, s]; break } }
    if (!kerb || kerb[0] < 10) continue
    // Turned a quarter from the kerb.
    const bearing = Math.round(((Math.atan2(-kerb[2], -kerb[1]) * 180) / Math.PI + 360) % 360)
    let low = Infinity, high = -Infinity
    if (!under([x, z], bearing, 'kiosk', (a: number, b: number) => { const f = land.feet(a, b); low = Math.min(low, f); high = Math.max(high, f); return flat(land, a, b) }, 2) || high - low > 3) continue
    return { cost: Math.hypot(i, j) * 0.5, kind: 'kiosk', at: [x, z], foot: low, base: high + 5, bearing }
  }
  return null
}

function write(all: readonly (BoardRecord & { cost?: number })[]) {
  writeFileSync(join(HERE, 'placed.ts'), `// Where the AI billboards stand (#2450). Written by place.ts from sightings.json; board.ts says what each field is. An id
// is kept in players' saves: never rename one, and never give a gone board's id to another.
import type { BoardRecord } from './board.ts'

export const PLACED: readonly BoardRecord[] = [
${all.map(({ cost, ...b }) => `  ${JSON.stringify(b)},`).join('\n')}
]
`)
}

/** Where a placed board's foot and base belong on this ground, or why it cannot stand where it is. */
function standsNow(land: Land, b: BoardRecord) {
  let low = Infinity, high = -Infinity, road = -Infinity, why: string | null = null
  under(b.at, b.bearing, b.kind, (x: number, z: number) => {
    const f = land.feet(x, z)
    if (b.kind === 'kiosk' && !flat(land, x, z)) why ??= `not on pavement (${land.top(x, z) === ROAD ? 'on the road' : `material ${land.top(x, z)}, ${f - land.ground(x, z)} over the ground`})`
    if (b.kind !== 'kiosk' && land.deck(x, z) > NONE + 1) why ??= 'over a deck'
    low = Math.min(low, f); high = Math.max(high, f)
    if (land.top(x, z) === ROAD) road = Math.max(road, land.ground(x, z))
  }, b.kind === 'kiosk' ? 2 : 6)
  if (b.kind === 'kiosk') return { why: why ?? (high - low > 3 ? `on a slope of ${high - low}` : null), foot: low, base: high + 5 }
  const { clear, roof, foot, rise } = footingOf(land, b.at)
  if (!clear) why ??= 'on a road, under a deck or in a tree'
  if (roof !== (b.kind === 'roof')) why ??= roof ? 'its column is in a building' : 'its roof is gone'
  if (!roof && rise > 14) why ??= `its column is on a step of ${rise}`
  return { why, foot: roof ? low : foot, base: Math.max(b.base, high + (roof ? 16 : 22), road + CLEAR) }
}
const points = seen.map((s): Seen => { const { x, z } = place(...s.at); return { ...s, p: [round(x), round(z)] } })
const kept = points.filter((s, i) => !points.some((o, j) => j < i && o.ad === s.ad && gap(o.p, s.p) < 1500))
if (process.argv.includes('--check')) {
  const settle = process.argv.includes('--settle'), big = PLACED.filter((b) => b.kind !== 'kiosk'), street = (at: Spot, r: number) => open([at[0] - r, at[1] - r, at[0] + r, at[1] + r])
  const land = await open([0, 1].map((a) => Math.min(...big.map((b) => b.at[a])) - 3000).concat([0, 1].map((a) => Math.max(...big.map((b) => b.at[a])) + 3000)) as Box)
  const wrong: { b: BoardRecord; why: string }[] = [], sunk: string[] = [], now = new Map<string, BoardRecord | null>()
  for (const b of PLACED) {
    const { why, foot, base } = standsNow(b.kind === 'kiosk' ? await street(b.at, 200) : land, b)
    if (why) wrong.push({ b, why })
    else if (foot !== b.foot || base !== b.base) sunk.push(`${b.id} (${b.kind}): foot ${b.foot} -> ${foot}, base ${b.base} -> ${base}`)
    now.set(b.id, why ? null : { ...b, foot, base })
  }
  // Those that stay come first: a board that moves keeps clear of them.
  // (Here the ads are given out already: no board's `ads` is written to.)
  boards.push(...[...now.values()].filter(Boolean) as Standing[])
  let stuck = 0
  for (const { b, why } of wrong) {
    let to = ''
    if (settle) {
      const s = kept.filter((s) => s.ad === b.ads[0] && !!s.street === (b.kind === 'kiosk')).sort((m, n) => gap(m.p, b.at) - gap(n.p, b.at))[0]
      const got = s && (s.street ? kiosk(await street(s.p, 900), s.p) : bulletin(land, s.p, s))
      if (got) { const { cost, ...rest } = got, moved = { ...b, ...rest }; now.set(b.id, moved); boards.push(moved as Standing); to = `; moved ${Math.round(gap(b.at, moved.at) / 10)} m, to a ${moved.kind} at ${moved.at}` }
      else { now.set(b.id, b); stuck++; to = '; NO OTHER PLACE' }
    }
    console.log(`${b.id} (${b.kind}, ${b.at}): ${why}${to}`)
  }
  for (const line of sunk) console.log(line)
  console.log(`${PLACED.length} boards: ${wrong.length} cannot stand where they are, ${sunk.length} hang or stand at the wrong height`)
  if (settle && wrong.length + sunk.length) write([...now.values()] as BoardRecord[]) // (Settled, each has a place: a new one, or the one it had.)
  process.exit((settle ? stuck : wrong.length + sunk.length) ? 1 : 0)
}

// Freeway ads together (one city for all of them), and each poster with the streets round it.
const main = kept.filter((s) => !s.street), wide = [0, 1].map((a) => Math.min(...main.map((s) => s.p[a])) - 3000).concat([0, 1].map((a) => Math.max(...main.map((s) => s.p[a])) + 3000)) as Box
const missed: Seen[] = []
{
  const land = await open(wide)
  for (const s of main) {
    const got = bulletin(land, s.p, s)
    if (got) { const { cost, ...rest } = got; boards.push({ id: s.board ?? named(s.ad), ads: [s.ad, null], ...rest, ...(shape(s.ad) === 'short' ? { wide: SHORT } : {}), where: s.road ?? 'the street', cost: Math.round(cost) }) } else missed.push(s)
  }
}
// A road with no room left for one more board: the ad is on the back of the nearest that is there, unless it has a board
// of its own elsewhere (every back is needed).
const lost = missed.filter((s) => {
  if (boards.some((b) => b.ads[0] === s.ad)) return false
  const near = boards.filter((b) => !b.ads[1] && b.ads[0] !== s.ad && shape(b.ads[0]) === shape(s.ad) && gap(b.at, s.p) < 2500).sort((a, b) => gap(a.at, s.p) - gap(b.at, s.p))[0]
  if (near) near.ads[1] = s.ad
  return !near
}).map((s) => s.ad)
for (const s of kept.filter((k) => k.street)) {
  const got = kiosk(await open([s.p[0] - 900, s.p[1] - 900, s.p[0] + 900, s.p[1] + 900]), s.p)
  if (got) { const { cost, ...rest } = got; boards.push({ id: s.board ?? named(s.ad), ads: [s.ad, null], ...rest, where: 'the street', cost: Math.round(cost) }) } else lost.push(s.ad)
}
// The other backs: the ads seen only out of town, spread along the roads, each on a board of its shape.
const shown = new Set(boards.flatMap((b) => b.ads))
for (const ad of [...new Set(lost), ...away]) {
  if (shown.has(ad)) continue
  const b = boards.find((b) => !b.ads[1] && shape(b.ads[0]) === shape(ad))
  if (b) { b.ads[1] = ad; shown.add(ad) } else console.warn(`no back left for ${ad}, which is ${shape(ad)}`)
}
// A poster has the same ad on both sides where no other is left for it.
for (const b of boards) if (b.kind === 'kiosk') b.ads[1] ??= b.ads[0]
console.log(`${seen.length} sightings, ${kept.length} places, ${boards.length} boards (${['pole', 'roof', 'kiosk'].map((k) => `${boards.filter((b) => b.kind === k).length} ${k}`).join(', ')}); on a neighbour's back: ${missed.map((s) => s.ad).join(', ') || 'none'}; no place: ${lost.join(', ') || 'none'}; bare backs: ${boards.filter((b) => !b.ads[1]).length}`)
console.log(`worst: ${[...boards].sort((a, b) => b.cost! - a.cost!).slice(0, 8).map((b) => `${b.id} ${b.cost}`).join(', ')}`)
if (process.argv.includes('--dry')) process.exit(0)
write(boards)
