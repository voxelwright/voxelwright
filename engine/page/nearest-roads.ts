// The open roads nearest a place, for setting a car down (#958): the `k` whose middles are nearest `(x, z)`, nearest
// first, ties in the order the roads were loaded. It gives what sorting every loaded road by `Math.hypot` and keeping the
// first `k` gave (a stable sort over the street's `Map`), without the sort: on a ROG Ally that sort of about 18,000
// roads took 7.6 ms of a 75 ms frame when the police called up a cruiser. The roads are looked over ring by ring of the
// street's grid round the place, and the looking stops once the k-th is nearer than any road outside the rings can be.

/** What is asked of a road: its middle, and where it stands in the order the roads were loaded. */
export interface Placed { readonly mx: number; readonly mz: number; readonly seq: number; pickStamp?: number }

export interface NearestAsk<R extends Placed> {
  readonly k: number
  readonly x: number
  readonly z: number
  /** Whether a road may be chosen at all. */
  readonly ok: (r: R) => boolean
  /** The grid's square side and its squares: a road is filed in every square its line's bounding box touches. */
  readonly grid: number
  readonly bucket: (gx: number, gz: number) => readonly R[] | undefined
  /** Every loaded road, for when the rings reach `maxRing` before `k` are known. */
  readonly all: () => Iterable<R>
  readonly maxRing: number
  /** Counts the comparisons and roads looked at (for the check). */
  readonly count?: { compared: number; looked: number }
}

let stamp = 0

/** Whether `a` comes before `b`: nearer, or as near and loaded first. */
const before = (da: number, sa: number, db: number, sb: number) => da < db || (da === db && sa < sb)

/** The `k` nearest roads `ask.ok` allows, nearest first (ties by load order), into `out`. */
export function nearestRoads<R extends Placed>(ask: NearestAsk<R>, out: R[]): R[] {
  const { k, x, z, count } = ask
  out.length = 0
  if (k <= 0) return out
  // A max-heap of the best k so far, by (distance, load order); its root is the worst kept.
  const heap: R[] = [], dist: number[] = []
  const worse = (i: number, j: number) => { if (count) count.compared++; return before(dist[j], heap[j].seq, dist[i], heap[i].seq) }
  const swap = (i: number, j: number) => { const r = heap[i]; heap[i] = heap[j]; heap[j] = r; const d = dist[i]; dist[i] = dist[j]; dist[j] = d }
  const offer = (r: R) => {
    if (count) count.looked++
    if (!ask.ok(r)) return
    const d = Math.hypot(r.mx - x, r.mz - z)
    if (heap.length < k) {
      heap.push(r); dist.push(d)
      for (let i = heap.length - 1; i > 0;) { const p = (i - 1) >> 1; if (!worse(i, p)) break; swap(i, p); i = p }
      return
    }
    if (count) count.compared++
    if (!before(d, r.seq, dist[0], heap[0].seq)) return
    heap[0] = r; dist[0] = d
    for (let i = 0; ;) {
      const l = 2 * i + 1, rt = l + 1
      let m = i
      if (l < heap.length && worse(l, m)) m = l
      if (rt < heap.length && worse(rt, m)) m = rt
      if (m === i) break
      swap(i, m); i = m
    }
  }

  const gx = Math.floor(x / ask.grid), gz = Math.floor(z / ask.grid), mark = ++stamp
  let done = false
  for (let ring = 0; ring <= ask.maxRing; ring++) {
    for (let ix = gx - ring; ix <= gx + ring; ix++) {
      const edge = ix === gx - ring || ix === gx + ring
      for (let iz = gz - ring; iz <= gz + ring; iz += edge || ring === 0 ? 1 : 2 * ring) {
        const list = ask.bucket(ix, iz)
        if (!list) continue
        for (let i = 0; i < list.length; i++) { const r = list[i]; if (r.pickStamp === mark) continue; r.pickStamp = mark; offer(r) }
      }
    }
    // Any road not yet seen has its middle (on its line, so in its box) outside the squares looked at: at least this far
    // (less a hair, for the rounding of the middle and of `Math.hypot`).
    const reach = Math.min(x - (gx - ring) * ask.grid, (gx + ring + 1) * ask.grid - x, z - (gz - ring) * ask.grid, (gz + ring + 1) * ask.grid - z)
    if (heap.length === k && dist[0] < reach - 1e-6 * (1 + reach)) { done = true; break }
  }
  if (!done) {
    // Too few near: look over the rest (those already seen are stamped).
    for (const r of ask.all()) { if (r.pickStamp === mark) continue; r.pickStamp = mark; offer(r) }
  }
  const order = heap.map((r, i) => i)
  order.sort((a, b) => { if (count) count.compared++; return before(dist[a], heap[a].seq, dist[b], heap[b].seq) ? -1 : 1 })
  for (const i of order) out.push(heap[i])
  return out
}
