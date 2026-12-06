// Boundaries between layers on the baked shell (#584): vertices are split per layer in HMS1, so the paint/trim border
// is found by welding vertices at equal positions and keeping the edges whose two faces differ in layer.
import { boundsOf, shellTriangles } from './shell.mjs'

/**
 * Edges of the shell where layer `a` meets layer `b` (a face of each), as chains of welded points:
 * `{ points: [[x, y, z], ...], closed }`, each chain a path of connected border edges.
 */
export function layerBorders(mesh, a, b, { keep = shellTriangles(mesh) } = {}) {
  const P = mesh.positions, weld = new Map(), welded = new Int32Array(P.length / 3).fill(-1), pts = []
  const idOf = (v) => {
    if (welded[v] >= 0) return welded[v]
    const key = `${Math.round(P[v * 3] * 64)},${Math.round(P[v * 3 + 1] * 64)},${Math.round(P[v * 3 + 2] * 64)}`
    let id = weld.get(key)
    if (id === undefined) { id = pts.length; weld.set(key, id); pts.push([P[v * 3], P[v * 3 + 1], P[v * 3 + 2]]) }
    return welded[v] = id
  }
  const edges = new Map()
  for (let t = 0; t < mesh.triangles; t++) {
    if (!keep[t]) continue
    const l = mesh.triLayer[t]
    if (l !== a && l !== b) continue
    for (let k = 0; k < 3; k++) {
      const u = idOf(mesh.indices[t * 3 + k]), v = idOf(mesh.indices[t * 3 + (k + 1) % 3])
      if (u === v) continue
      const key = u < v ? u * 1e6 + v : v * 1e6 + u
      let e = edges.get(key)
      if (!e) edges.set(key, e = { u: Math.min(u, v), v: Math.max(u, v), a: 0, b: 0 })
      if (l === a) e.a++; else e.b++
    }
  }
  const adj = new Map()
  for (const e of edges.values()) {
    if (!(e.a && e.b)) continue
    for (const [p, q] of [[e.u, e.v], [e.v, e.u]]) { if (!adj.has(p)) adj.set(p, []); adj.get(p).push(q) }
  }
  const seen = new Set(), chains = []
  const mark = (p, q) => seen.add(p < q ? p * 1e6 + q : q * 1e6 + p)
  const used = (p, q) => seen.has(p < q ? p * 1e6 + q : q * 1e6 + p)
  for (const [start, nbrs] of adj) {
    for (const first of nbrs) {
      if (used(start, first)) continue
      // Walk forward, then backward from the start, so a chain begun mid-way is whole.
      const walk = (from, to) => {
        const out = []
        let prev = from, cur = to
        mark(prev, cur); out.push(cur)
        for (;;) {
          const next = (adj.get(cur) ?? []).find((n) => n !== prev && !used(cur, n))
          if (next === undefined) break
          mark(cur, next); prev = cur; cur = next; out.push(cur)
          if (cur === start) break
        }
        return out
      }
      const fwd = walk(start, first)
      const closed = fwd[fwd.length - 1] === start
      let back = []
      if (!closed) { const other = (adj.get(start) ?? []).find((n) => n !== first && !used(start, n)); if (other !== undefined) back = walk(start, other).reverse() }
      const ids = [...back, start, ...fwd]
      chains.push({ points: ids.map((i) => pts[i]), closed })
    }
  }
  return chains
}
