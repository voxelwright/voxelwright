// Part and pane bindings for a generated car's HSK1 pack (#1150): which triangles are a breakaway panel and which are
// one window pane, so a mesh car can drop its hood or a door and shatter one pane without falling back to voxels or to
// a box mask in the shader (#1141).
//
// Panels. A triangle of a paint part belongs to breakaway panel k when its middle lies in the coarse box the physics
// detaches for k (`panel_local_box` over `PANEL_ZONES` in engine/core/src/bodies/living.rs, mirrored by
// sf/chassis.mjs) and it faces out the way that panel does (a hood faces up, a left door left). Each panel then keeps
// its largest connected piece only, and a small piece of body that only that panel surrounds (a handle recess) joins
// it, so a panel comes off as one sheet with no holes. Panel k's part is the HERO_PART_ID that
// page/hero-vehicle.ts `PANEL_PART_MASKS` hides for it, so `detachedPanelsPartMask` reads a pack's ranges unchanged.
// The body grid is the record's (page/husk-car.ts: a pack point p is body point p / 4 + size / 2 in x and z, p.y / 4
// in y), with `size` taken from the outside's box; a record baked with padding is a cell or two longer.
//
// Panes. On a route that cuts panes (`pane_*` nodes) each pane node is one pane. On the uncut route the glass is the
// mask map's R channel over the sealed body: glass triangles (R over half at the middle) are split into connected
// pieces (welded by position, since the atlas splits vertices at chart seams), and each piece of at least
// MIN_PANE_CM2 is a pane. Every pane has the window zone page/crash-field.ts cracks and living.ts shatters
// (`glassCrack[z]`, `shatteredGlass` bit z: 0 front, 1 rear, 2 left, 3 right), from its area-weighted normal.
// Glass triangles take part GLASS_FIXED, before any panel.
//
// Levels. Level 0 is classified as above; every other level's triangle takes the label of the nearest level-0
// triangle facing its way, so pane ids and panels mean the same thing at every level. Each part's index buffer is
// reordered so equal (part, pane) labels are contiguous, and the part's `ranges` list them as
// `[part, pane, firstIndex, indexCount]` (pane -1 for none): hiding a panel or a pane is skipping its range.

import { readPng } from './detail.mjs'
import { PACK_VERTEX_FLOATS } from './oracle-diff.mjs'
import { PANEL_NAMES, PANEL_ZONES } from './chassis.mjs'
import { HERO_PART_ID } from '../page/hero-limits.mjs'

const F = PACK_VERTEX_FLOATS
/** Fine cells (2.5 cm) per body cell (10 cm). */
export const FINE_PER_CELL = 4
/** Breakaway panel index (Rust `Live::detached_panels` bit) to the HERO_PART_ID its triangles carry. */
export const PANEL_PART = Object.freeze([
  HERO_PART_ID.FRONT_BUMPER, HERO_PART_ID.REAR_BUMPER, HERO_PART_ID.HOOD, HERO_PART_ID.TAILGATE, HERO_PART_ID.DOOR_FL, HERO_PART_ID.DOOR_FR,
])
/** Which way each panel's skin faces (pack frame: x forward, y up, z right): a triangle facing otherwise stays body. */
const PANEL_FACING = Object.freeze([
  (n) => n[0] > -0.2,                 // front bumper: not facing back
  (n) => n[0] < 0.2,                  // rear bumper: not facing forward
  (n) => n[1] > 0.3,                  // hood: up
  (n) => n[1] > 0.2 || n[0] < -0.5,   // trunk / tailgate: up or back
  (n) => n[2] < -0.3,                 // left door: left
  (n) => n[2] > 0.3,                  // right door: right
])
/** Window zones as page/crash-field.ts numbers them. */
export const WINDOW_ZONES = Object.freeze(['front', 'rear', 'left', 'right'])
/** A glass piece smaller than this (cm²) is a speck of the mask, not a pane. */
export const MIN_PANE_CM2 = 150
const CM2_PER_FINE2 = 2.5 * 2.5
/** A panel across the car keeps at least this share of its area on each side of the middle, or it is absent. */
export const MIN_SIDE_SHARE = 0.3

/** Rust `panel_local_box`'s span (front = +x). */
function span(n, f0, f1) {
  if (n <= 0) return [0, 0]
  const a = Math.min(n - 1, Math.max(0, Math.floor(Math.fround(n * Math.fround(f0)))))
  const b = Math.min(n, Math.max(a + 1, Math.ceil(Math.fround(n * Math.fround(f1)))))
  return [a, b]
}

/** The bake's padding (fine cells) on every side but the floor: core/src/bake.rs `pose`, sf/bake-mesh.mjs `pad = 2`. */
export const BAKE_PAD = 2
/**
 * The record's body size (10 cm cells) for a pack whose outside spans `lo..hi` (fine cells) and whose car is `lengthMm`
 * long, as the bake makes it (core/src/bake.rs `pose`): fine `long + 2 pad` by `ceil(top) + 2 pad` by
 * `2 ceil(max |z|) + 2 pad`, with long the car's length in 2.5 cm cells, then coarsened by 4 rounding up
 * (sf/bake-mesh.mjs `coarser`). The Rove (4.6 m) is 47 x 18 x 24, where the mesh's own extent gives 46 x 17 x 23.
 */
export function recordBodySize(lo, hi, lengthMm) {
  const long = Math.round(lengthMm / 25)
  const halfZ = Math.max(Math.abs(lo[2]), Math.abs(hi[2]))
  const fine = [long + 2 * BAKE_PAD, Math.ceil(Math.max(hi[1], 0) - 1e-6) + 2 * BAKE_PAD, Math.ceil(halfZ - 1e-6) * 2 + 2 * BAKE_PAD]
  return fine.map((n) => Math.ceil(n / FINE_PER_CELL))
}

/** The body grid (cells): its size (the record's, `recordBodySize` unless given) and its panel boxes. */
export function bodyGrid(size) {
  const boxes = PANEL_ZONES.map(([s0, s1, y0, y1, w0, w1]) => {
    const [xa, xb] = span(size[0], s0, s1), [ya, yb] = span(size[1], y0, y1), [za, zb] = span(size[2], w0, w1)
    return [xa, ya, za, xb, yb, zb]
  })
  /** A pack point (fine cells) as a body cell (page/husk-car.ts: p / 4 + size / 2 in x and z, p.y / 4 in y). */
  const cell = (x, y, z) => [Math.floor(x / FINE_PER_CELL + size[0] / 2), Math.floor(y / FINE_PER_CELL), Math.floor(z / FINE_PER_CELL + size[2] / 2)]
  return { size, boxes, cell }
}

/** Each triangle's middle, unit face normal (turned to agree with its vertex normals) and area, from pack vertices. */
export function triangleGeometry(vertex, index) {
  const t = index.length / 3, mid = new Float32Array(t * 3), nrm = new Float32Array(t * 3), area = new Float32Array(t)
  for (let i = 0; i < t; i++) {
    const a = index[i * 3] * F, b = index[i * 3 + 1] * F, c = index[i * 3 + 2] * F
    const e1 = [vertex[b] - vertex[a], vertex[b + 1] - vertex[a + 1], vertex[b + 2] - vertex[a + 2]]
    const e2 = [vertex[c] - vertex[a], vertex[c + 1] - vertex[a + 1], vertex[c + 2] - vertex[a + 2]]
    let n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]
    const len = Math.hypot(n[0], n[1], n[2])
    area[i] = len / 2
    const vn = [0, 1, 2].map((k) => vertex[a + 3 + k] + vertex[b + 3 + k] + vertex[c + 3 + k])
    if (len > 0) n = n.map((v) => v / len)
    else n = vn.map((v) => v / (Math.hypot(...vn) || 1))
    if (n[0] * vn[0] + n[1] * vn[1] + n[2] * vn[2] < 0) n = n.map((v) => -v)
    for (let k = 0; k < 3; k++) {
      mid[i * 3 + k] = (vertex[a + k] + vertex[b + k] + vertex[c + k]) / 3
      nrm[i * 3 + k] = n[k]
    }
  }
  return { count: t, mid, nrm, area }
}

/** Triangle neighbours across shared edges, with vertices welded by position (the atlas splits them at seams). */
export function triangleNeighbours(vertex, index) {
  const n = vertex.length / F, weld = new Int32Array(n), seen = new Map()
  const q = (v) => Math.round(v * 1000)
  for (let i = 0; i < n; i++) {
    const key = `${q(vertex[i * F])},${q(vertex[i * F + 1])},${q(vertex[i * F + 2])}`
    let id = seen.get(key)
    if (id === undefined) { id = seen.size; seen.set(key, id) }
    weld[i] = id
  }
  const W = seen.size, edges = new Map(), t = index.length / 3
  for (let i = 0; i < t; i++) {
    for (let e = 0; e < 3; e++) {
      const a = weld[index[i * 3 + e]], b = weld[index[i * 3 + (e + 1) % 3]]
      if (a === b) continue
      const key = a < b ? a * W + b : b * W + a
      const list = edges.get(key)
      if (list) list.push(i)
      else edges.set(key, [i])
    }
  }
  const adj = Array.from({ length: t }, () => [])
  for (const list of edges.values()) {
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      if (list[i] !== list[j]) { adj[list[i]].push(list[j]); adj[list[j]].push(list[i]) }
    }
  }
  return adj
}

/** Connected pieces of the triangles where `keep(t)`: arrays of triangle ids. */
export function components(adj, keep) {
  const t = adj.length, seen = new Uint8Array(t), out = []
  for (let s = 0; s < t; s++) {
    if (seen[s] || !keep(s)) continue
    const piece = [s], stack = [s]
    seen[s] = 1
    while (stack.length) {
      const u = stack.pop()
      for (const v of adj[u]) if (!seen[v] && keep(v)) { seen[v] = 1; piece.push(v); stack.push(v) }
    }
    out.push(piece)
  }
  return out
}

/** The mask's value of channel `ch` (0..255) at UV (u, v), wrapped as a sampler repeats. */
const maskAt = (mask, u, v, ch) => {
  const px = Math.min(mask.width - 1, Math.max(0, Math.floor((u - Math.floor(u)) * mask.width)))
  const py = Math.min(mask.height - 1, Math.max(0, Math.floor((v - Math.floor(v)) * mask.height)))
  return mask.data[(py * mask.width + px) * 4 + ch]
}

/** Which glass triangles the mask map marks (R over half at the triangle's middle), and each's glass share (four samples). */
export function maskGlass(vertex, index, mask) {
  const t = index.length / 3, glass = new Uint8Array(t), share = new Float32Array(t)
  const W = [[1 / 3, 1 / 3, 1 / 3], [2 / 3, 1 / 6, 1 / 6], [1 / 6, 2 / 3, 1 / 6], [1 / 6, 1 / 6, 2 / 3]]
  for (let i = 0; i < t; i++) {
    const a = index[i * 3] * F, b = index[i * 3 + 1] * F, c = index[i * 3 + 2] * F
    let on = 0
    for (let s = 0; s < W.length; s++) {
      const [wa, wb, wc] = W[s]
      const r = maskAt(mask, wa * vertex[a + 6] + wb * vertex[b + 6] + wc * vertex[c + 6], wa * vertex[a + 7] + wb * vertex[b + 7] + wc * vertex[c + 7], 0)
      if (r > 127) { on++; if (s === 0) glass[i] = 1 }
    }
    share[i] = on / W.length
  }
  return { glass, share }
}

/** A pane's window zone from its area-weighted normal: the dominant of along (front / rear) and across (left / right). */
export function windowZone(normal) {
  return Math.abs(normal[0]) >= Math.abs(normal[2]) ? (normal[0] >= 0 ? 0 : 1) : (normal[2] >= 0 ? 3 : 2)
}

/** A cut pane's zone from its node name (the assembler's `panes.py` names: side first, so `left_rear_door` is left). */
export function paneNodeZone(name) {
  const words = name.replace(/^pane_/, '').split('_')
  if (words.includes('left')) return 2
  if (words.includes('right')) return 3
  if (words.includes('windscreen') || words.includes('windshield') || words.includes('front')) return 0
  if (words.includes('rear') || words.includes('back')) return 1
  return null
}

const weighted = (ids, geo) => {
  let a = 0
  const c = [0, 0, 0], n = [0, 0, 0]
  for (const t of ids) {
    const w = geo.area[t]
    a += w
    for (let k = 0; k < 3; k++) { c[k] += geo.mid[t * 3 + k] * w; n[k] += geo.nrm[t * 3 + k] * w }
  }
  const nl = Math.hypot(...n) || 1
  return { area: a, centre: c.map((v) => v / (a || 1)), normal: n.map((v) => v / nl) }
}

/**
 * Level-0 labels for one paint part: `part` (HERO_PART_ID) and `pane` (index into the returned panes, -1 for none) per
 * triangle. `grid` is `bodyGrid`'s; `mask` the decoded mask map (or null).
 */
export function classifyPaint(vertex, index, grid, mask) {
  const geo = triangleGeometry(vertex, index), adj = triangleNeighbours(vertex, index), t = geo.count
  const part = new Uint8Array(t).fill(HERO_PART_ID.BODY), pane = new Int16Array(t).fill(-1)
  // Glass first: connected pieces of mask glass of a pane's size.
  const panes = []
  let glassShare = null
  if (mask) {
    const { glass, share } = maskGlass(vertex, index, mask)
    glassShare = share
    for (const piece of components(adj, (i) => glass[i] === 1)) {
      const w = weighted(piece, geo)
      if (w.area * CM2_PER_FINE2 < MIN_PANE_CM2) continue
      panes.push({ ids: piece, ...w, zone: windowZone(w.normal) })
    }
  }
  // Panes in a stable order: by zone, then front to back, then left to right.
  panes.sort((a, b) => a.zone - b.zone || b.centre[0] - a.centre[0] || a.centre[2] - b.centre[2])
  panes.forEach((p, id) => { for (const i of p.ids) { part[i] = HERO_PART_ID.GLASS_FIXED; pane[i] = id } })
  // Panels: inside the box the physics detaches, facing the panel's way; the first panel to claim a triangle keeps it.
  for (let i = 0; i < t; i++) {
    if (part[i] !== HERO_PART_ID.BODY) continue
    const [cx, cy, cz] = grid.cell(geo.mid[i * 3], geo.mid[i * 3 + 1], geo.mid[i * 3 + 2])
    const n = [geo.nrm[i * 3], geo.nrm[i * 3 + 1], geo.nrm[i * 3 + 2]]
    for (let k = 0; k < grid.boxes.length; k++) {
      const [x0, y0, z0, x1, y1, z1] = grid.boxes[k]
      if (cx >= x0 && cx < x1 && cy >= y0 && cy < y1 && cz >= z0 && cz < z1 && PANEL_FACING[k](n)) { part[i] = PANEL_PART[k]; break }
    }
  }
  // Each panel keeps its largest piece; the rest goes back to the body. A panel across the car (bumpers, hood, trunk)
  // whose piece does not reach both sides (MIN_SIDE_SHARE of its area each side of the middle) is absent: on a body
  // the zone does not fit (a tall tailgate's trunk box holds only a shoulder), a lone patch is worse than no panel.
  const areaOf = (ids) => ids.reduce((a, i) => a + geo.area[i], 0)
  const absent = []
  PANEL_PART.forEach((p, k) => {
    const pieces = components(adj, (i) => part[i] === p).sort((a, b) => areaOf(b) - areaOf(a))
    for (const piece of pieces.slice(1)) for (const i of piece) part[i] = HERO_PART_ID.BODY
    if (!pieces.length || k >= 4) return
    let left = 0
    for (const i of pieces[0]) if (geo.mid[i * 3 + 2] < 0) left += geo.area[i]
    const share = left / (areaOf(pieces[0]) || 1)
    if (share < MIN_SIDE_SHARE || share > 1 - MIN_SIDE_SHARE) { for (const i of pieces[0]) part[i] = HERO_PART_ID.BODY; absent.push(k) }
  })
  // A piece of body only one panel surrounds, and smaller than it, joins that panel (no holes in a panel).
  const panelArea = new Map(PANEL_PART.map((p) => [p, 0]))
  for (let i = 0; i < t; i++) if (panelArea.has(part[i])) panelArea.set(part[i], panelArea.get(part[i]) + geo.area[i])
  for (const piece of components(adj, (i) => part[i] === HERO_PART_ID.BODY)) {
    const around = new Set()
    for (const i of piece) for (const j of adj[i]) if (part[j] !== HERO_PART_ID.BODY) around.add(part[j])
    if (around.size !== 1) continue
    const [p] = around
    if (!panelArea.has(p)) continue
    const area = piece.reduce((a, i) => a + geo.area[i], 0)
    if (area < 0.25 * panelArea.get(p)) for (const i of piece) part[i] = p
  }
  return { part, pane, geo, glassShare, absent, panes: panes.map(({ ids, area, centre, zone }) => ({ triangles: ids.length, area, centre, zone })) }
}

/** Uniform-grid lookup of the nearest labelled triangle middle that faces within 90 degrees of `n`. */
function nearestIndex(geo) {
  const S = FINE_PER_CELL, cells = new Map()
  const key = (x, y, z) => `${x},${y},${z}`
  for (let i = 0; i < geo.count; i++) {
    const k = key(Math.floor(geo.mid[i * 3] / S), Math.floor(geo.mid[i * 3 + 1] / S), Math.floor(geo.mid[i * 3 + 2] / S))
    const list = cells.get(k)
    if (list) list.push(i)
    else cells.set(k, [i])
  }
  // Rings of cells outward; stop once no unvisited cell can hold anything nearer than the best found (a point in
  // ring r + 1 is at least r * S away).
  return (p, n) => {
    const cx = Math.floor(p[0] / S), cy = Math.floor(p[1] / S), cz = Math.floor(p[2] / S)
    let best = -1, bestD = Infinity
    for (let r = 0; r <= 16; r++) {
      for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) for (let z = cz - r; z <= cz + r; z++) {
        if (Math.max(Math.abs(x - cx), Math.abs(y - cy), Math.abs(z - cz)) !== r) continue
        const list = cells.get(key(x, y, z))
        if (!list) continue
        for (const i of list) {
          if (geo.nrm[i * 3] * n[0] + geo.nrm[i * 3 + 1] * n[1] + geo.nrm[i * 3 + 2] * n[2] <= 0) continue
          const d = (geo.mid[i * 3] - p[0]) ** 2 + (geo.mid[i * 3 + 1] - p[1]) ** 2 + (geo.mid[i * 3 + 2] - p[2]) ** 2
          if (d < bestD) { bestD = d; best = i }
        }
      }
      if (best >= 0 && bestD <= (r * S) ** 2) return best
    }
    if (best >= 0) return best
    let any = 0, anyD = Infinity
    for (let i = 0; i < geo.count; i++) {
      const d = (geo.mid[i * 3] - p[0]) ** 2 + (geo.mid[i * 3 + 1] - p[1]) ** 2 + (geo.mid[i * 3 + 2] - p[2]) ** 2
      if (d < anyD) { anyD = d; any = i }
    }
    return any
  }
}

/**
 * Labels for a simplified copy of a part: each triangle takes the nearest level-0 triangle's facing its way, then each
 * label keeps its largest edge-connected piece and every other piece takes the label it shares most edges with, so a
 * panel or pane stays one sheet at every level (simplification collapses across label edges, which leaves islands).
 */
export function transferLabels(level0, vertex, index) {
  const geo = triangleGeometry(vertex, index), near = nearestIndex(level0.geo)
  const part = new Uint8Array(geo.count), pane = new Int16Array(geo.count)
  for (let i = 0; i < geo.count; i++) {
    const j = near([geo.mid[i * 3], geo.mid[i * 3 + 1], geo.mid[i * 3 + 2]], [geo.nrm[i * 3], geo.nrm[i * 3 + 1], geo.nrm[i * 3 + 2]])
    part[i] = level0.part[j]; pane[i] = level0.pane[j]
  }
  oneSheetEach(triangleNeighbours(vertex, index), geo, part, pane)
  return { part, pane }
}

/** Every panel and pane label down to its largest edge-connected piece; the other pieces join their most-shared neighbour. */
export function oneSheetEach(adj, geo, part, pane) {
  const label = (i) => part[i] * 65536 + (pane[i] + 1)
  for (let round = 0; round < 8; round++) {
    let moved = 0
    const byLabel = new Map()
    for (let i = 0; i < part.length; i++) {
      if (part[i] === HERO_PART_ID.BODY) continue
      const l = label(i)
      if (!byLabel.has(l)) byLabel.set(l, true)
    }
    for (const l of byLabel.keys()) {
      const pieces = components(adj, (i) => label(i) === l)
      if (pieces.length < 2) continue
      const areaOf = (ids) => ids.reduce((a, i) => a + geo.area[i], 0)
      pieces.sort((a, b) => areaOf(b) - areaOf(a))
      for (const piece of pieces.slice(1)) {
        const votes = new Map()
        for (const i of piece) for (const j of adj[i]) { const m = label(j); if (m !== l) votes.set(m, (votes.get(m) ?? 0) + 1) }
        let to = HERO_PART_ID.BODY * 65536, most = -1
        for (const [m, v] of votes) if (v > most) { most = v; to = m }
        for (const i of piece) { part[i] = Math.floor(to / 65536); pane[i] = (to % 65536) - 1 }
        moved++
      }
    }
    if (!moved) return
  }
}

/** The index buffer reordered so equal (part, pane) are contiguous (stable), and its ranges `[part, pane, first, count]`. */
export function rangeIndices(index, part, pane) {
  const t = index.length / 3, order = Array.from({ length: t }, (_, i) => i)
  order.sort((a, b) => part[a] - part[b] || pane[a] - pane[b] || a - b)
  const out = new Uint32Array(index.length), ranges = []
  for (let k = 0; k < t; k++) {
    const i = order[k]
    out.set(index.subarray(i * 3, i * 3 + 3), k * 3)
    const last = ranges[ranges.length - 1]
    if (last && last[0] === part[i] && last[1] === pane[i]) last[3] += 3
    else ranges.push([part[i], pane[i], k * 3, 3])
  }
  return { index: out, ranges }
}

/**
 * Labels for every part of level 0 (`base`: `{ name, kind, vertex, index }`, pack frame) and the pack's binding table.
 * `masks` maps a paint part's name to its mask PNG bytes. Returns `{ labels: Map(name -> level-0 labels), bindings }`.
 */
export function bindParts(base, masks, { lengthMm, bodySize = null } = {}) {
  const outside = base.find((p) => p.name === 'outside')
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < outside.vertex.length; i += F) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], outside.vertex[i + k]); hi[k] = Math.max(hi[k], outside.vertex[i + k]) }
  const grid = bodyGrid(bodySize ?? recordBodySize(lo, hi, lengthMm))
  const labels = new Map(), panes = []
  let glassIn = 0, glassAll = 0, paneArea = 0
  for (const p of base) {
    const t = p.index.length / 3
    if (p.kind === 'paint' || p.kind === 'badge') {   // a badge (#1373) goes with the panel it sits on
      const png = masks.get(p.name)
      const L = classifyPaint(p.vertex, p.index, grid, png ? readPng(png) : null)
      const first = panes.length
      for (const q of L.panes) panes.push({ id: panes.length, zone: q.zone, zoneName: WINDOW_ZONES[q.zone], source: 'mask', part: p.name, triangles: q.triangles, areaCm2: Math.round(q.area * CM2_PER_FINE2), centre: q.centre.map((v) => Math.round(v * 100) / 100) })
      if (first) for (let i = 0; i < t; i++) if (L.pane[i] >= 0) L.pane[i] += first
      if (L.glassShare) {
        for (let i = 0; i < t; i++) {
          const g = L.glassShare[i] * L.geo.area[i]
          glassAll += g
          if (L.pane[i] >= 0) { glassIn += g; paneArea += L.geo.area[i] }
        }
      }
      labels.set(p.name, L)
    } else if (p.kind === 'glass') {
      const geo = triangleGeometry(p.vertex, p.index), w = weighted(Array.from({ length: t }, (_, i) => i), geo)
      const id = panes.length, zone = paneNodeZone(p.name) ?? windowZone(w.normal)
      panes.push({ id, zone, zoneName: WINDOW_ZONES[zone], source: 'node', part: p.name, triangles: t, areaCm2: Math.round(w.area * CM2_PER_FINE2), centre: w.centre.map((v) => Math.round(v * 100) / 100) })
      labels.set(p.name, { part: new Uint8Array(t).fill(HERO_PART_ID.GLASS_FIXED), pane: new Int16Array(t).fill(id), geo })
    } else {
      labels.set(p.name, { part: new Uint8Array(t).fill(HERO_PART_ID.COCKPIT), pane: new Int16Array(t).fill(-1), geo: triangleGeometry(p.vertex, p.index) })
    }
  }
  const panels = PANEL_NAMES.map((name, panel) => {
    let triangles = 0, area = 0
    for (const L of labels.values()) for (let i = 0; i < L.part.length; i++) if (L.part[i] === PANEL_PART[panel]) { triangles++; area += L.geo.area[i] }
    return { panel, name, part: PANEL_PART[panel], triangles, areaCm2: Math.round(area * CM2_PER_FINE2), box: grid.boxes[panel] }
  })
  const bindings = {
    version: 1,
    zones: 'PANEL_ZONES, engine/core/src/bodies/living.rs (panel_local_box, front +x)',
    body: grid.size, bodyFrom: bodySize ? 'record' : 'bake formula',
    panels, panes,
    // How much of the mask map's glass the pane triangles hold, and how much of their area is glass (four samples each).
    glass: glassAll > 0 ? { coverage: +(glassIn / glassAll).toFixed(3), purity: +(glassIn / (paneArea || 1)).toFixed(3) } : null,
  }
  return { labels, bindings }
}

/** Reorders one level's part by labels (level 0's own, or transferred from it) and returns its index and ranges. */
export function bindLevelPart(labels, part, isLevel0) {
  const L = labels.get(part.name)
  const { part: pl, pane } = isLevel0 ? L : part.kind === 'paint' || part.kind === 'badge' ? transferLabels(L, part.vertex, part.index) : {
    part: new Uint8Array(part.index.length / 3).fill(L.part[0] ?? 0), pane: new Int16Array(part.index.length / 3).fill(L.pane[0] ?? -1),
  }
  return rangeIndices(part.index, pl, pane)
}
