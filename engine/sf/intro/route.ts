// The intro chase's road (#712): the Bay Bridge's west span westbound (upper deck), I-80 west through SoMa, the ramp
// onto US-101 South and the James Lick Freeway to the county line, read out of the pinned release's street graphs and
// written as games/voxels-world/places/sf/intro/chase-route.ts, a module the page imports (no fetch, nothing for a build to copy).
//
//   node sf/intro/route.ts [--release <a release folder holding graph/>] [--check]
//
// The freeway is one-way, so its ways run the way it is driven. The chain is the shortest head-to-tail walk over
// motorway ways through VIA, in order: the owner fixed the route (bridge, I-80, 101 South), so the waypoints pin it
// and a release that no longer joins them fails here instead of sending the chase another way. Points are the realm's
// cells (10 to the metre, x east, z south), as the street graph has them. Each exit is the off-ramp that leaves the
// chain after it joins 101, followed down to the first street it meets. `--check` writes nothing and fails if the
// file on disk differs from what the release gives.
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import type { ReleasePointer } from '../place-rules.ts'
import type { Point } from '../road-surface.ts'
import type { SurveyedGraph, SurveyedRoad } from '../shapes.ts'

const here = dirname(fileURLToPath(import.meta.url))
const arg = (name: string, fallback: string) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const pin = (JSON.parse(readFileSync(join(here, '..', 'pilot', 'current.json'), 'utf8')) as ReleasePointer).release
const release = arg('release', join(homedir(), '.village', 'engine', 'bay', '450-city-paint', 'sf', 'releases', pin))
/**
 * Where the chain is pinned, each the first point of a way: the island end of the west span's upper deck, the ramp
 * from I-80 onto 101 South past the Central Freeway's merge, and (as the last point of a way) the Bayshore Freeway
 * where the graph stops at the county line. The graph's road runs on east to the Yerba Buena tunnel's portal, but the
 * island's approach is built to the lower roadway's height and meets the bridge's end 7.6 m under the upper deck
 * (#712's fault list), so the chase's road begins where the upper deck does (heroes.rs `BB_EAST`).
 */
const VIA: Point[] = [[556949, 652902], [523553, 696228]]
const END: Point = [533458, 765325]
/**
 * Metres of the first way left off its head: the end of the truss and the anchorage's block, so the chase starts on
 * open deck.
 */
const SKIP_M = 20
/** Named places along the chain, each where a way of that name is first driven. */
const MARKS: [key: string, way: string][] = [['anchorage', 'Route 80'], ['interchange', 'I-80 TO HWY 101 RAMP'], ['lick', 'James Lick Freeway']]

if (!existsSync(join(release, 'graph'))) { console.error(`${release} holds no graph/: run 'node services/deploy/data.ts fetch' to restore the pinned release, stage it (sf/release.md), or pass --release`); process.exit(1) }
const fail: (why: string) => never = (why) => { console.error(why); process.exit(1) }
/** A road that is still the freeway's own: a motorway, a link, or a way the city's street list names as a ramp. */
const isRamp = (r: SurveyedRoad) => /^motorway|_link$/.test(r.highway) || /\b(RAMP|HWY 101|I-\d+)\b/.test(r.name ?? '')
const ways = new Map<string, SurveyedRoad>(), ramps = new Map<number, SurveyedRoad[]>(), streets = new Map<number, string>()
for (const file of readdirSync(join(release, 'graph'))) {
  if (!file.endsWith('.json')) continue
  for (const r of (JSON.parse(readFileSync(join(release, 'graph', file), 'utf8')) as SurveyedGraph).roads) {
    if (r.highway === 'motorway' || r.highway === 'motorway_link') ways.set(r.id, r)
    if (isRamp(r)) { const k = r.nodes[0]; if (!ramps.has(k)) ramps.set(k, []); ramps.get(k)!.push(r) }
    else for (const n of r.nodes) if (!streets.has(n)) streets.set(n, r.name || r.highway)
  }
}
const metresOf = (line: readonly Point[]) => { let m = 0; for (let i = 1; i < line.length; i++) m += Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]) / 10; return m }
const out = new Map<number, SurveyedRoad[]>()
for (const r of ways.values()) { const k = r.nodes[0]; if (!out.has(k)) out.set(k, []); out.get(k)!.push(r) }
const same = (p: Point, q: Point) => p[0] === q[0] && p[1] === q[1]
const startsAt = (p: Point) => [...ways.values()].find((r) => same(r.line[0], p)) ?? fail(`the release has no motorway way that begins at ${p}`)
const endsAt = (p: Point) => [...ways.values()].find((r) => same(r.line.at(-1)!, p)) ?? fail(`the release has no motorway way that ends at ${p}`)

/** The shortest head-to-tail walk from way `a` to way `b` (both included). */
function walk(a: SurveyedRoad, b: SurveyedRoad) {
  const dist = new Map([[a.id, 0]]), prev = new Map<string, SurveyedRoad>(), done = new Set<string>(), open = [a]
  while (open.length) {
    let at = 0
    for (let i = 1; i < open.length; i++) if (dist.get(open[i].id)! < dist.get(open[at].id)!) at = i
    const cur = open.splice(at, 1)[0]
    if (done.has(cur.id)) continue
    done.add(cur.id)
    if (cur.id === b.id) break
    const d = dist.get(cur.id)! + metresOf(cur.line)
    for (const n of out.get(cur.nodes.at(-1)!) ?? []) if (!dist.has(n.id) || d < dist.get(n.id)!) { dist.set(n.id, d); prev.set(n.id, cur); open.push(n) }
  }
  if (!dist.has(b.id)) fail(`the release's motorways do not join ${a.line[0]} to ${b.line[0]}: the chase's road is broken in the graph`)
  const chain: SurveyedRoad[] = []
  for (let c: SurveyedRoad | undefined = b; c; c = prev.get(c.id)) chain.unshift(c)
  return chain
}
const stops = [...VIA.map(startsAt), endsAt(END)]
const chain: SurveyedRoad[] = []
for (let i = 0; i + 1 < stops.length; i++) chain.push(...walk(stops[i], stops[i + 1]).slice(i ? 1 : 0))

// One polyline, begun SKIP_M along the first way; each way's lanes and layer hold from its first point. `at[i]` is
// the metres driven at point i.
const points: Point[] = [], at: number[] = [], spans: number[][] = [], firstOf = new Map<string, number>(), lastOf = new Map<string, number>()
{
  const [a, b] = chain[0].line, l = Math.hypot(b[0] - a[0], b[1] - a[1])
  if (chain[0].line.length !== 2 || l / 10 <= SKIP_M * 2) fail(`the bridge's first way is no longer one straight piece: say again where the upper deck begins`)
  chain[0] = { ...chain[0], line: [[Math.round(a[0] + ((b[0] - a[0]) * SKIP_M * 10) / l), Math.round(a[1] + ((b[1] - a[1]) * SKIP_M * 10) / l)], b] }
}
for (const r of chain) {
  const from = Math.max(0, points.length - 1)
  firstOf.set(r.id, from)
  for (const p of r.line) {
    const last = points.at(-1)
    if (last && same(last, p)) continue
    at.push(last ? at.at(-1)! + Math.hypot(p[0] - last[0], p[1] - last[1]) / 10 : 0)
    points.push([p[0], p[1]])
  }
  lastOf.set(r.id, points.length - 1)
  const prev = spans.at(-1)
  const lanes = Number(r.lanes) || 2, layer = Number(r.layer) || 0
  if (!prev || prev[1] !== lanes || prev[2] !== layer) spans.push([from, lanes, layer])
}
const metres = Math.round(at.at(-1)!)
const marks = MARKS.map(([key, name]): [key: string, metres: number] => {
  const r = chain.find((w) => w.name === name) ?? fail(`the chain drives no way named ${name}`)
  return [key, Math.round(at[firstOf.get(r.id)!])]
})
const lick = marks.find(([key]) => key === 'lick')![1]

// The exits: the downtown fork for Act 0, plus the 101 road checks. Follow the ramp (same name first, never
// back onto the chain) until a node a city street shares, or its last way.
const on = new Set(chain.map((r) => r.id))
/** An off-ramp of 101: the metres driven where it leaves, and the first city street it meets. */
interface Exit { at: number; name: string; street: string | null; lanes: number; metres: number; points: Point[] }
const exits: Exit[] = []
let downtown: { fork: number; points: number[]; spans: number[] } | null = null
for (const r of chain) {
  const leaves = at[lastOf.get(r.id)!]
  if (leaves < lick && Math.round(leaves) !== marks[0][1]) continue
  for (const first of out.get(r.nodes.at(-1)!) ?? []) {
    if (on.has(first.id)) continue
    const line: Point[] = [], rampSpans: number[][] = [], seen = new Set([first.id])
    let cur = first, street: string | null = null
    for (;;) {
      const lanes = Number(cur.lanes) || 1, layer = Number(cur.layer) || 0
      const prev = rampSpans.at(-1)
      if (!prev || prev[1] !== lanes || prev[2] !== layer) rampSpans.push([Math.max(0, line.length - 1), lanes, layer])
      for (const p of cur.line) if (!line.length || !same(line.at(-1)!, p)) line.push([p[0], p[1]])
      street = cur.nodes.slice(1).map((n) => streets.get(n)).find(Boolean) ?? null
      if (street) break
      // The downtown ramp forks again at its foot. Stay with the two
      // lanes continuing to the Financial District, past the right slip.
      const next = (ramps.get(cur.nodes.at(-1)!) ?? []).filter((n) => !seen.has(n.id) && !on.has(n.id)).sort((a, b) =>
        Number(a.name !== cur.name) - Number(b.name !== cur.name) || (leaves < lick ? (Number(b.lanes) || 1) - (Number(a.lanes) || 1) : 0))[0]
      if (!next) break
      seen.add(next.id); cur = next
    }
    if (leaves < lick) {
      if (street === 'Fremont Street') downtown = { fork: lastOf.get(r.id)!, points: line.flat(), spans: rampSpans.flat() }
      continue
    }
    exits.push({ at: Math.round(leaves), name: first.name || 'ramp', street, lanes: Number(first.lanes) || 1, metres: Math.round(metresOf(line)), points: line })
  }
}

if (!downtown) fail('the Bay Bridge no longer leads to Fremont Street')
const q = JSON.stringify
const text = `// Written by engine/sf/intro/route.ts from release ${pin.slice(0, 12)}: do not edit by hand.
/**
 * The intro chase's road (#712): the middle of the carriageway in the order it is driven, from the Bay Bridge's west
 * span (upper deck, westbound) down I-80 and onto US-101 South to the county line.
 */
export const CHASE_ROUTE = {
  name: 'Bay Bridge west span, I-80 West, US-101 South to the county line',
  release: ${q(pin)},
  metres: ${metres},
  /** x, z pairs in cells (10 to the metre; x east, z south). */
  points: [${points.flat().join(', ')}],
  /** Triples: the first point of a span, its lanes and its street-graph layer, holding until the next span. */
  spans: [${spans.flat().join(', ')}],
  /** Metres driven where the bridge lands at the Rincon anchorage, where the ramp to 101 leaves I-80, and where it joins 101 South. */
  marks: { ${marks.map(([key, m]) => `${key}: ${m}`).join(', ')} },
  /**
   * Act 0 follows the bridge to this point, then takes the downtown ramp to Fremont Street.
   */
  downtown: { fork: ${downtown.fork}, points: [${downtown.points.join(', ')}], spans: [${downtown.spans.join(', ')}] },
  /**
   * The off-ramps that leave 101 South, in the order they are passed: \`at\` is the metres driven where the ramp
   * leaves, \`street\` the first city street it meets (null where the graph ends first), \`points\` its own x, z pairs.
   */
  exits: [
${exits.map((e) => `    { at: ${e.at}, name: ${q(e.name)}, street: ${q(e.street)}, lanes: ${e.lanes}, metres: ${e.metres}, points: [${e.points.flat().join(', ')}] },`).join('\n')}
  ],
} as const
`
const file = join(here, '../../../games/voxels-world/places/sf/intro/chase-route.ts')
if (process.argv.includes('--check')) {
  if (!existsSync(file) || readFileSync(file, 'utf8') !== text) fail('games/voxels-world/places/sf/intro/chase-route.ts is not what the release gives: run node sf/intro/route.ts')
  console.log(`chase-route.ts agrees with release ${pin.slice(0, 12)}: ${points.length} points, ${metres} m, ${exits.length} exits`)
} else {
  writeFileSync(file, text)
  console.log(`wrote ${file}: ${points.length} points, ${metres} m, ${spans.length} spans, ${exits.length} exits, of ${chain.length} ways from release ${pin.slice(0, 12)}`)
  console.log(`  marks: ${marks.map(([key, m]) => `${key} ${m} m`).join(', ')}`)
  for (const e of exits) console.log(`  exit at ${e.at} m: ${e.name} (${e.lanes} lane${e.lanes > 1 ? 's' : ''}, ${e.metres} m) -> ${e.street ?? 'no street: the graph ends'}`)
}
