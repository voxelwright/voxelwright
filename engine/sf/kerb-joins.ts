// ground_stage.py makes each road face with a 4.9 m collar. Neighbouring
// squares can put different vertices along that same arc. Clip the two
// directed runs to their own surveys, then give the crossing ONE chainage.
// Work in 10 cm source units, before quarter-cell packing and width fitting.
import { squareOf } from './marks.ts'
import type { Point, StreetGraph } from './road-surface.ts'

/** A square whose kerbs were cut with its ground, and its south and west edges in cells. */
interface Square {
  graph: StreetGraph
  x: number
  z: number
  /** The runs that enter it from a neighbour. */
  heads: Run[]
}
/** An edge it shares with another such square. `axis` is 0 for x and 1 for z, `side` which way out is, -1 or 1. */
interface Cut { axis: number; side: number; edge: number; neighbour: Square }
/** The part of a kerb inside its own square. */
interface Run {
  points: Point[]
  /** The square it comes from, and the one it goes on into. */
  head?: Square
  tail?: Square
  square?: Square
  prev?: Run
  next?: Run
  done?: boolean
}

function boundaries(graphs: readonly StreetGraph[]) {
  const grid = new Map<string, Square>()
  for (const g of graphs) {
    if (!g.square || g.ground !== 1 || !g.kerbs?.some((k) => k.road === 'right')) continue
    const [x, z] = squareOf(g.square)
    if (Number.isFinite(x + z)) grid.set([x, z].join(), { graph: g, x, z, heads: [] })
  }
  const byGraph = new Map<StreetGraph, { square: Square; cuts: Cut[] }>()
  for (const square of grid.values()) {
    const { graph, x, z } = square
    const cuts: Cut[] = []
    for (const axis of [0, 1]) for (const side of [-1, 1]) {
      const neighbour = grid.get([x + (axis ? 0 : side * 10000), z + (axis ? side * 10000 : 0)].join())
      if (!neighbour) continue // keep the far side where the data ends
      cuts.push({ axis, side, edge: (axis ? z : x) + (side > 0 ? 10000 : 0), neighbour })
    }
    if (cuts.length) byGraph.set(graph, { square, cuts })
  }
  return byGraph
}

function clip(points: Point[], closed: boolean, cuts: readonly Cut[]) {
  const pieces: Run[] = []
  let run: Run | undefined
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i]
    let lo = 0, hi = 1, head: Square | undefined, tail: Square | undefined
    for (const { axis, side, edge, neighbour } of cuts) {
      const p = (edge - a[axis]) * side, q = (edge - b[axis]) * side
      // Assign a line exactly on the boundary to its east or south side.
      if (p <= 0 && q <= 0 && (p < 0 || q < 0 || side > 0)) { hi = 0; break }
      if (p <= 0 && q > 0 && p / (p - q) >= lo) { lo = p / (p - q); head = neighbour }
      if (p > 0 && q <= 0 && p / (p - q) <= hi) { hi = p / (p - q); tail = neighbour }
    }
    if (lo >= hi) { run = undefined; continue }
    const at = (t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
    if (!run || lo > 0) {
      run = { points: [lo ? at(lo) : a], head }
      pieces.push(run)
    }
    run.points.push(hi < 1 ? at(hi) : b)
    run.tail = tail
    if (hi < 1) run = undefined
  }
  // A loop can begin anywhere, including inside the retained part.
  if (closed && pieces.length > 1 && pieces[0].points[0] === points[0] &&
    pieces.at(-1)!.points.at(-1) === points.at(-1)) {
    const last = pieces.pop()!
    const first = pieces[0]
    first.points = last.points.concat(first.points.slice(1))
    first.head = last.head
  }
  return pieces
}

/** Whether the end of `a` and the start of `b` run about the same way. Every run has two points or more. */
function angleMatches(a: Point[], b: Point[]) {
  const dx = a.at(-1)![0] - a.at(-2)![0], dz = a.at(-1)![1] - a.at(-2)![1]
  const ex = b[1][0] - b[0][0], ez = b[1][1] - b[0][1]
  return dx * ex + dz * ez > 0.7 * Math.hypot(dx, dz) * Math.hypot(ex, ez)
}

export function groundJoins(graphs: readonly StreetGraph[], pack: (points: Point[], closed: boolean) => void) {
  const borders = boundaries(graphs), runs: Run[] = []
  function add(graph: StreetGraph, points: Point[], closed: boolean) {
    const edges = borders.get(graph)
    if (!edges || points.every((p) => edges.cuts.every(({ axis, side, edge }) => (edge - p[axis]) * side > 0))) {
      pack(points, closed)
      return
    }
    for (const run of clip(points, closed, edges.cuts)) {
      run.square = edges.square
      if (run.head) edges.square.heads.push(run)
      runs.push(run)
    }
  }
  function finish() {
    // Only mate cuts from the two opposite sides. Allow independent
    // decimetre rounding and smoothing, never bridge an actual street.
    const pairs: { a: Run; b: Run; gap: number }[] = []
    for (const a of runs) for (const b of a.tail?.heads ?? []) {
      if (b.head !== a.square) continue
      const [x, z] = a.points.at(-1)!, [u, v] = b.points[0]
      const gap = Math.hypot(x - u, z - v)
      if (gap <= 2.5 && angleMatches(a.points, b.points)) pairs.push({ a, b, gap })
    }
    for (const { a, b } of pairs.sort((a, b) => a.gap - b.gap)) {
      if (a.next || b.prev) continue
      a.next = b
      b.prev = a
      const [x, z] = a.points.at(-1)!, [u, v] = b.points[0]
      a.points[a.points.length - 1] = b.points[0] = [(x + u) / 2, (z + v) / 2]
    }
    // Start with open chains, then any rings straddling a boundary.
    for (const ring of [false, true]) for (const start of runs) {
      if (start.done || (!ring && start.prev)) continue
      const pts = [start.points[0]]
      for (let r: Run | undefined = start; r && !r.done; r = r.next) {
        r.done = true
        pts.push(...r.points.slice(1))
      }
      const [x, z] = pts.at(-1)!
      pack(pts, pts[0][0] === x && pts[0][1] === z)
    }
  }
  return { add, finish }
}
