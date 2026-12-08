// Sill edge roughness in a side frame (#584, the Steiner rocker).
//
// The bake once copied a ragged texture line into the rocker trim: the paint's
// lower edge between the wheels stepped up and down by 2–6 px every few
// columns, with paint flecks left inside the black trim. This reads that edge
// straight from a captured side shot (podium-white-side) and says whether it is
// ragged. It needs paint that is light against dark trim, so it is meant for the
// white podium shots.
//
//   node engine/sf/sill-edge.mjs <podium-white-side.png> [...more]   exit 1 when ragged

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { readPng } from './detail.mjs'

/** Excess up-and-down travel of the paint edge per 100 columns above which the sill reads ragged. Clean sills read 0–8 (the patrol 6.5–7.6); the ragged Steiner rocker read 16–21. */
export const SILL_TRAVEL_MAX = 12
/** Paint pixels found 3–12 rows under the edge, per column, above which the trim reads flecked. Clean sills read 0; the Steiner rocker read 0.39. */
export const SILL_FLECKS_MAX = 0.1

const PAINT = 150, EDGE = 110

/**
 * Walks down each column from mid-frame through the paint to its first dark pixel, takes the
 * longest run of columns whose edge sits near the lowest edges (the sill between the wheels),
 * and measures that edge's excess travel and the paint flecks below it.
 */
export function sillEdge({ width: W, height: H, data }) {
  const lum = (x, y) => { const i = (y * W + x) * 4; return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2] }
  const y0 = Math.round(H / 2)
  const edge = new Float64Array(W).fill(NaN)
  for (let x = 0; x < W; x++) {
    if (lum(x, y0) < PAINT) continue
    let y = y0
    while (y < H - 1 && lum(x, y + 1) >= EDGE) y++
    edge[x] = y
  }
  const found = [...edge].filter((v) => !Number.isNaN(v)).sort((a, b) => a - b)
  if (found.length < 40) return null
  const low = found[Math.floor(found.length * 0.8)]
  let best = [0, 0], start = -1
  for (let x = 0; x <= W; x++) {
    const near = x < W && Math.abs(edge[x] - low) <= 10
    if (near && start < 0) start = x
    if (!near && start >= 0) { if (x - start > best[1] - best[0]) best = [start, x]; start = -1 }
  }
  const [a, b] = [best[0] + 10, best[1] - 10]
  if (b - a < 40) return null
  let travel = 0, steps = 0, flecks = 0
  for (let x = a; x < b - 1; x++) { travel += Math.abs(edge[x + 1] - edge[x]); steps++ }
  for (let x = a; x < b; x++) for (let y = edge[x] + 3; y <= Math.min(H - 1, edge[x] + 12); y++) if (lum(x, y) >= PAINT) flecks++
  const excess = (travel - Math.abs(edge[b - 1] - edge[a])) * 100 / steps
  const per = flecks / (b - a)
  return {
    span: [a, b], travel: +excess.toFixed(1), flecks: +per.toFixed(2),
    ragged: excess > SILL_TRAVEL_MAX || per > SILL_FLECKS_MAX,
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const files = process.argv.slice(2)
  if (!files.length) { console.error('usage: node engine/sf/sill-edge.mjs <podium-white-side.png> [...]'); process.exit(2) }
  let bad = 0
  for (const file of files) {
    const r = sillEdge(readPng(readFileSync(file)))
    if (!r) { console.log(`${file}: no sill found`); bad++; continue }
    console.log(`${file}: ${r.ragged ? 'RAGGED' : 'ok'} travel ${r.travel}/100 col (max ${SILL_TRAVEL_MAX}), flecks ${r.flecks}/col (max ${SILL_FLECKS_MAX}), columns ${r.span.join('–')}`)
    if (r.ragged) bad++
  }
  process.exit(bad ? 1 : 0)
}
