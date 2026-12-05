// The intro chase's road (#712): US-101 South from the Central Freeway's split to the county line, read out of the
// pinned release's street graphs and written as page/intro/chase-101s.ts, a module the page imports (no fetch, nothing for a build to copy).
//
//   node sf/intro/route.mjs [--release <a release folder holding graph/>] [--check]
//
// The freeway is one-way, so its ways run the way it is driven: the chain starts at the way that begins at START and
// follows motorway ways head to tail, keeping to the same name where the road forks. Points are the realm's cells
// (10 to the metre, x east, z south), as the street graph has them. `--check` writes nothing and fails if the file on
// disk differs from what the release gives.
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const pin = JSON.parse(readFileSync(join(here, '..', 'pilot', 'current.json'), 'utf8')).release
const release = arg('release', join(homedir(), '.village', 'engine', 'bay', '450-city-paint', 'sf', 'releases', pin))
/** Where the Central Freeway's southbound carriageway begins in the graph (Market at Octavia). */
const START = [513975, 695892]
/** Metres of the chain left off its head: the two-lane viaduct before the James Lick Freeway widens to four lanes. */
const SKIP_M = 1040

if (!existsSync(join(release, 'graph'))) { console.error(`${release} holds no graph/: stage the release (sf/release.md) or pass --release`); process.exit(1) }
const ways = new Map()
for (const file of readdirSync(join(release, 'graph'))) {
  if (!file.endsWith('.json')) continue
  for (const r of JSON.parse(readFileSync(join(release, 'graph', file), 'utf8')).roads) if (r.highway === 'motorway') ways.set(r.id, r)
}
const out = new Map()
for (const r of ways.values()) { const k = r.nodes[0]; if (!out.has(k)) out.set(k, []); out.get(k).push(r) }
let cur = [...ways.values()].find((r) => r.line[0][0] === START[0] && r.line[0][1] === START[1])
if (!cur) { console.error('the release has no motorway way that begins at START'); process.exit(1) }
const seen = new Set([cur.id]), chain = [cur]
for (;;) {
  const next = (out.get(cur.nodes.at(-1)) ?? []).filter((r) => !seen.has(r.id)).sort((a, b) => Number(a.name !== cur.name) - Number(b.name !== cur.name))[0]
  if (!next) break
  seen.add(next.id); chain.push(next); cur = next
}
// One polyline; each way's lanes and layer hold from its first point.
const points = [], spans = []
let metres = 0
for (const r of chain) {
  const from = Math.max(0, points.length - 1)
  for (const p of r.line) {
    const last = points.at(-1)
    if (last && last[0] === p[0] && last[1] === p[1]) continue
    if (last) metres += Math.hypot(p[0] - last[0], p[1] - last[1]) / 10
    points.push([p[0], p[1]])
  }
  const prev = spans.at(-1)
  const lanes = Number(r.lanes) || 2, layer = Number(r.layer) || 0
  if (!prev || prev[1] !== lanes || prev[2] !== layer) spans.push([from, lanes, layer])
}
// Drop the head.
let skip = 0, d = 0
while (skip + 1 < points.length && d < SKIP_M) { d += Math.hypot(points[skip + 1][0] - points[skip][0], points[skip + 1][1] - points[skip][1]) / 10; skip++ }
const kept = points.slice(skip)
const keptSpans = []
for (const [from, lanes, layer] of spans) {
  const at = Math.max(0, from - skip), prev = keptSpans.at(-1)
  if (prev && prev[0] === at) { prev[1] = lanes; prev[2] = layer } else if (!prev || prev[1] !== lanes || prev[2] !== layer) keptSpans.push([at, lanes, layer])
}
let length = 0
for (let i = 1; i < kept.length; i++) length += Math.hypot(kept[i][0] - kept[i - 1][0], kept[i][1] - kept[i - 1][1]) / 10
const doc = {
  schema: 'voxelwright.intro-route/1',
  name: 'US-101 South: James Lick Freeway to the county line',
  release: pin,
  metres: Math.round(length),
  // [x, z] in cells along the carriageway's middle, in the order it is driven.
  points: kept,
  // [first point, lanes, street-graph layer] from that point on.
  spans: keptSpans,
}
const text = `// Written by engine/sf/intro/route.mjs from release ${pin.slice(0, 12)}: do not edit by hand.
/** The intro chase's road (#712): the middle of US-101 South's carriageway in the order it is driven. */
export const CHASE_101S = {
  name: ${JSON.stringify(doc.name)},
  release: ${JSON.stringify(pin)},
  metres: ${doc.metres},
  /** x, z pairs in cells (10 to the metre; x east, z south). */
  points: [${kept.flat().join(', ')}],
  /** Triples: the first point of a span, its lanes and its street-graph layer, holding until the next span. */
  spans: [${keptSpans.flat().join(', ')}],
} as const
`
const file = join(here, '..', '..', 'page', 'intro', 'chase-101s.ts')
if (process.argv.includes('--check')) {
  if (!existsSync(file) || readFileSync(file, 'utf8') !== text) { console.error('page/intro/chase-101s.ts is not what the release gives: run node sf/intro/route.mjs'); process.exit(1) }
  console.log(`chase-101s.ts agrees with release ${pin.slice(0, 12)}: ${kept.length} points, ${doc.metres} m`)
} else {
  writeFileSync(file, text)
  console.log(`wrote ${file}: ${kept.length} points, ${doc.metres} m, ${keptSpans.length} spans, of ${chain.length} ways (${Math.round(metres)} m) from release ${pin.slice(0, 12)}`)
}
