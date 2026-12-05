// Shut-line tracer for a hero's source texture (#584): follows the thin dark panel gaps the source paints on pale
// paint in the upright stage rasters `hero-mask-draft.mjs --stage-only` writes (`~/.cache/vw-masks/<id>/stage/
// <view>-colour.png`, 4 px a fine cell, y down), and prints them in fine cells for a car's cut spec
// (`shutLines` on `deriveGenericVehicleCuts`). A drafting helper: the bake does not run it, and its contrast test only
// finds gaps on pale paint (a white or silver source).
//
//   node engine/sf/hero-shut-lines.mjs <left-colour.png> --seam x0,x1,y0,y1 [--axis vertical|horizontal]
//
// `--seam` is a box in view pixels around one line; vertical lines are followed row by row, horizontal (shallow) ones
// column by column. It prints `[[x, y], ...]` in fine cells: y up for a side view, z (view y / 4) for a top view.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPng } from './detail.mjs'

const lum = (data, i) => 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]

/**
 * Whether view pixel (x, y) is a thin dark gap across `axis` ('vertical' tests left/right neighbours, 'horizontal'
 * up/down): at least `contrast` darker than paint two to three pixels away on both sides, and a local minimum.
 */
export function isGap({ W, H, data }, x, y, axis, { paint = 140, contrast = 18 } = {}) {
  const [dx, dy] = axis === 'vertical' ? [1, 0] : [0, 1]
  if (x - 3 * dx < 0 || y - 3 * dy < 0 || x + 3 * dx >= W || y + 3 * dy >= H) return false
  const at = (k) => lum(data, ((y + k * dy) * W + x + k * dx) * 4)
  const c = at(0), a = Math.max(at(-2), at(-3)), b = Math.max(at(2), at(3))
  return a > paint && b > paint && c < Math.min(a, b) - contrast && c <= at(-1) && c <= at(1)
}

/**
 * Follows one gap through the box `[x0, x1, y0, y1]` (view pixels). A vertical gap: one x a row, started from the
 * column with the most gap pixels and stepping at most `drift` pixels a row; a horizontal gap: one y a column. Rows
 * (columns) with no gap within reach are skipped; the trace ends after `gapRun` of them. Returns view-pixel points.
 */
export function traceGap(view, [x0, x1, y0, y1], axis = 'vertical', { drift = 3, gapRun = 6, ...opts } = {}) {
  const vertical = axis === 'vertical'
  const [a0, a1, b0, b1] = vertical ? [y0, y1, x0, x1] : [x0, x1, y0, y1]
  const hit = (along, across) => (vertical ? isGap(view, across, along, axis, opts) : isGap(view, along, across, axis, opts))
  const score = new Map()
  for (let along = a0; along <= a1; along++) for (let across = b0; across <= b1; across++) if (hit(along, across)) score.set(across, (score.get(across) ?? 0) + 1)
  if (!score.size) return []
  // Seed on the best line's longest run, then walk both ways.
  let seedAcross = [...score].sort((p, q) => q[1] - p[1] || p[0] - q[0])[0][0]
  let seedAlong = -1
  for (let along = a0; along <= a1 && seedAlong < 0; along++) if (hit(along, seedAcross)) seedAlong = along
  const points = new Map([[seedAlong, seedAcross]])
  for (const step of [1, -1]) {
    let at = seedAcross, missed = 0
    for (let along = seedAlong + step; along >= a0 && along <= a1 && missed < gapRun; along += step) {
      let best = null
      for (let d = 0; d <= drift && best === null; d++) for (const s of d ? [-d, d] : [0]) if (best === null && at + s >= b0 && at + s <= b1 && hit(along, at + s)) best = at + s
      if (best === null) { missed++; continue }
      missed = 0
      at = best
      points.set(along, best)
    }
  }
  return [...points].sort((p, q) => p[0] - q[0]).map(([along, across]) => (vertical ? [across, along] : [along, across]))
}

/** Douglas-Peucker: keeps the points of `pts` that hold the line within `tol`. */
export function simplify(pts, tol = 1) {
  if (pts.length < 3) return pts
  const [ax, ay] = pts[0], [bx, by] = pts[pts.length - 1]
  const len = Math.hypot(bx - ax, by - ay) || 1
  let far = 0, at = 0
  for (let i = 1; i < pts.length - 1; i++) {
    const d = Math.abs((bx - ax) * (ay - pts[i][1]) - (ax - pts[i][0]) * (by - ay)) / len
    if (d > far) { far = d; at = i }
  }
  if (far <= tol) return [pts[0], pts[pts.length - 1]]
  return [...simplify(pts.slice(0, at + 1), tol).slice(0, -1), ...simplify(pts.slice(at), tol)]
}

/** View-pixel points to fine cells: x / scale, and y up (`H - y`) for a side view or z (y / scale) for a top view. */
export function toCells(points, { H, scale = 4, side = true }) {
  const r = (v) => Math.round(v * 4) / 4
  return points.map(([x, y]) => [r(x / scale), r(side ? (H - y) / scale : y / scale)])
}

function main(argv) {
  const file = argv.find((a) => !a.startsWith('--'))
  const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined }
  const box = opt('seam')?.split(',').map(Number)
  if (!file || !box || box.length !== 4 || box.some((n) => !Number.isFinite(n))) {
    throw new Error('usage: hero-shut-lines.mjs <view-colour.png> --seam x0,x1,y0,y1 [--axis vertical|horizontal] [--top]')
  }
  const { width: W, height: H, data } = readPng(readFileSync(file))
  const traced = traceGap({ W, H, data }, box, opt('axis') ?? 'vertical')
  console.log(JSON.stringify(toCells(simplify(traced, 1.5), { H, side: !argv.includes('--top') })))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
