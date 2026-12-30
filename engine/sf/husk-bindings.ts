// Part and pane bindings for a generated car's HSK1 pack (#1150): which triangles are a breakaway panel and which are
// one window pane, so a mesh car can drop its hood or a door and shatter one pane without falling back to voxels or to
// a box mask in the shader (#1141).
//
// Panels. A triangle of a paint part belongs to breakaway panel k when its middle lies in the coarse box the physics
// detaches for k (`panel_local_box` over `PANEL_ZONES` in engine/core/src/bodies/living.rs, mirrored by
// sf/chassis.ts) and it faces out the way that panel does (a hood faces up, a left door left). Each panel then keeps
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
// Glass triangles take part GLASS_FIXED, before any panel. A lamp's clear cover (`pane_lamp_*`, #1970) and dedicated
// recessed lamp modules (`lamp_head`, `lamp_tail`, etc., #2096) are not windows or breakaway panels: they take
// LAMPS_FRONT / LAMPS_REAR and no pane.
//
// Levels. Level 0 is classified as above; every other level's triangle takes the label of the nearest level-0
// triangle facing its way, so pane ids and panels mean the same thing at every level. Each part's index buffer is
// reordered so equal (part, pane) labels are contiguous, and the part's `ranges` list them as
// `[part, pane, firstIndex, indexCount]` (pane -1 for none): hiding a panel or a pane is skipping its range.

import { cutWindows, setWindowNormals, type windowFields } from './husk-windows.ts'
import { readPng } from './detail.ts'
import { PACK_VERTEX_FLOATS } from './oracle-diff.ts'
import { PANEL_NAMES, PANEL_ZONES } from './chassis.ts'
import { HUSK_ANIM_ID } from '../page/husk-car.ts'
import { HERO_PART_ID } from '../page/hero-limits.mjs'
import { isLampPart, lampCover, MM_PER_FINE, type PART_KINDS } from './husk-read.ts'
import type { Bytes, Floats, Picture, Vec3 } from './shapes.ts'

/** The glass surfaces fitted to a car's windows. */
type WindowFields = ReturnType<typeof windowFields>
/** Each triangle's middle, unit normal and area. */
export interface TriangleGeometry { count: number; mid: Floats; nrm: Floats; area: Floats }
/** For each triangle those that share an edge with it. */
export type TriangleNeighbours = number[][]
/** The coarse body: its size, a box `[x0, y0, z0, x1, y1, z1]` for each panel (the last three one past the end), and the cell of a pack point. */
export interface BodyGrid { size: Vec3; boxes: number[][]; cell: (x: number, y: number, z: number) => Vec3 }
/** One part of one level of a pack, in the pack's frame. */
export interface PackPart {
  name: string
  kind: keyof typeof PART_KINDS
  /** `PACK_VERTEX_FLOATS` for each vertex. */
  vertex: Floats
  index: Uint32Array<ArrayBuffer>
  /** Nine for each vertex: its tangent frame, three unit vectors. */
  frame?: Floats | null
  /** A simplified cabin's own door groups, a triangle each. */
  cabinAnim?: Uint8Array | null
}
/** A window's glass on a paint part. */
export interface GlassPiece { triangles: number; area: number; centre: number[]; zone: number }
/** What each triangle of a part is: `part` a HERO_PART_ID, `pane` a pane's id or -1, `anim` a HUSK_ANIM_ID. */
export interface TriangleLabels { part: ArrayLike<number>; pane: ArrayLike<number>; anim?: ArrayLike<number> | null }
/** Level 0's labels of a part. */
export interface PartLabels extends TriangleLabels {
  part: Bytes
  pane: Int16Array<ArrayBuffer>
  geo: TriangleGeometry
  anim?: Bytes | null
  /** Of a paint part: its panes in order, and the id that the first has in the pack. */
  panes?: GlassPiece[]
  firstPane?: number
  /** Of a paint part of a car whose doors open: where to cut a triangle of this pane that lies at this side (z). */
  planes?: (pane: number, z: number) => DoorPlanes | null
  /** Of the outside, when its windows are cut to the mask's own edge. */
  windows?: { mask: Picture; fields: WindowFields }
}
/** `classifyPaint`'s labels: how much of each triangle is glass (null without a mask), and the panels that are absent. */
export interface PaintLabels extends PartLabels { panes: GlassPiece[]; glassShare: Floats | null; absent: number[] }
/** How far a point lies inside a plane (below 0: outside). */
type Plane = (x: number, y: number, z: number) => number
/** A door's outline between two heights. */
interface DoorBand { lo: number; hi: number; edges: Plane[]; cap: Plane }
/** What is in a door: inside every plane of `all`, and inside one of `either` or of a band's edges where those are given. */
interface DoorPlanes { all: Plane[]; either?: Plane[] | null; bands?: DoorBand[] }
/** A cabin's `extras.entry` as the modeller wrote it, millimetres. This is what it is taken for: `parseCabinEntry` checks it all. */
export interface CabinEntry {
  rear: number; front: number; bottom: number; belt: number; top: number; halfWidth: number
  /** Rising rows of height, rear and front. */
  profile?: Vec3[] | null
  hinge?: Vec3 | null
  /** The first triangle and the count of each door's trim. */
  left?: unknown
  right?: unknown
}
/** The same in the pack's fine cells, checked. */
export interface DoorEntry {
  rear: number; front: number; bottom: number; belt: number; top: number; halfWidth: number
  profile?: Vec3[]
  hinge?: Vec3
  left: [first: number, count: number]
  right: [first: number, count: number]
}
export type PartRange = [part: number, pane: number, first: number, count: number]
export type AnimRange = [part: number, pane: number, anim: number, first: number, count: number]
export interface BoundIndices { index: Uint32Array<ArrayBuffer>; ranges: PartRange[]; animRanges?: AnimRange[] }
/** A part whose doors were cut out has more vertices than it came with. */
export interface CutPart extends BoundIndices { vertex: Floats; frame?: Floats | null }
export interface PackPane { id: number; zone: number; zoneName: string; source: 'mask' | 'node'; part: string; triangles: number; areaCm2: number; centre: number[] }
export interface PackPanel { panel: number; name: string; part: number; triangles: number; areaCm2: number; box: number[] }
/** The table that a pack carries. */
export interface PackBindings {
  version: number
  zones: string
  body: Vec3
  bodyFrom: string
  panels: PackPanel[]
  panes: PackPane[]
  glass: { coverage: number; purity: number } | null
}
/** A door's pivot, and rear, front, bottom, belt, top and half width of its opening. Fine cells. */
export interface PackDoor { hinge: Vec3; aperture: number[] }
export interface BindOptions {
  /** Needed without `bodySize`. */
  lengthMm?: number
  bodySize?: Vec3 | null
  entry?: CabinEntry | null
  groundMm?: number
  windowFields?: WindowFields | null
}
export interface BoundParts { labels: Map<string, PartLabels>; bindings: PackBindings; doors: { fl: PackDoor; fr: PackDoor } | null }

const lampHeroPart = (name: string) => /(?:^|_)tail(?:_|$)|(?:^|_)rear(?:_|$)/.test(name) ? HERO_PART_ID.LAMPS_REAR : HERO_PART_ID.LAMPS_FRONT

const F = PACK_VERTEX_FLOATS
/** Fine cells (2.5 cm) per body cell (10 cm). */
export const FINE_PER_CELL = 4
/** Animation group ids for independent moving sub-ranges inside an HSK1 part (#1409). */
export { HUSK_ANIM_ID }
/** Breakaway panel index (Rust `Live::detached_panels` bit) to the HERO_PART_ID its triangles carry. */
export const PANEL_PART = Object.freeze([
  HERO_PART_ID.FRONT_BUMPER, HERO_PART_ID.REAR_BUMPER, HERO_PART_ID.HOOD, HERO_PART_ID.TAILGATE, HERO_PART_ID.DOOR_FL, HERO_PART_ID.DOOR_FR,
])
/** Which way each panel's skin faces (pack frame: x forward, y up, z right): a triangle facing otherwise stays body. */
const PANEL_FACING: readonly ((n: readonly number[]) => boolean)[] = Object.freeze([
  (n: readonly number[]) => n[0] > -0.2,                 // front bumper: not facing back
  (n: readonly number[]) => n[0] < 0.2,                  // rear bumper: not facing forward
  (n: readonly number[]) => n[1] > 0.3,                  // hood: up
  (n: readonly number[]) => n[1] > 0.2 || n[0] < -0.5,   // trunk / tailgate: up or back
  (n: readonly number[]) => n[2] < -0.3,                 // left door: left
  (n: readonly number[]) => n[2] > 0.3,                  // right door: right
])
/** Window zones as page/crash-field.ts numbers them. */
export const WINDOW_ZONES = Object.freeze(['front', 'rear', 'left', 'right'])
/** A glass piece smaller than this (cm²) is a speck of the mask, not a pane. */
export const MIN_PANE_CM2 = 150
const CM2_PER_FINE2 = 2.5 * 2.5
/** A panel across the car keeps at least this share of its area on each side of the middle, or it is absent. */
export const MIN_SIDE_SHARE = 0.3

/** Rust `panel_local_box`'s span (front = +x). */
function span(n: number, f0: number, f1: number): [from: number, to: number] {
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
export function recordBodySize(lo: readonly number[], hi: readonly number[], lengthMm: number): Vec3 {
  const long = Math.round(lengthMm / 25)
  const halfZ = Math.max(Math.abs(lo[2]), Math.abs(hi[2]))
  const fine = [long + 2 * BAKE_PAD, Math.ceil(Math.max(hi[1], 0) - 1e-6) + 2 * BAKE_PAD, Math.ceil(halfZ - 1e-6) * 2 + 2 * BAKE_PAD]
  return fine.map((n) => Math.ceil(n / FINE_PER_CELL)) as Vec3   // (`fine` has three)
}

/** The body grid (cells): its size (the record's, `recordBodySize` unless given) and its panel boxes. */
export function bodyGrid(size: Vec3): BodyGrid {
  const boxes = PANEL_ZONES.map(([s0, s1, y0, y1, w0, w1]) => {
    const [xa, xb] = span(size[0], s0, s1), [ya, yb] = span(size[1], y0, y1), [za, zb] = span(size[2], w0, w1)
    return [xa, ya, za, xb, yb, zb]
  })
  /** A pack point (fine cells) as a body cell (page/husk-car.ts: p / 4 + size / 2 in x and z, p.y / 4 in y). */
  const cell = (x: number, y: number, z: number): Vec3 => [Math.floor(x / FINE_PER_CELL + size[0] / 2), Math.floor(y / FINE_PER_CELL), Math.floor(z / FINE_PER_CELL + size[2] / 2)]
  return { size, boxes, cell }
}

/** Each triangle's middle, unit face normal (turned to agree with its vertex normals) and area, from pack vertices. */
export function triangleGeometry(vertex: ArrayLike<number>, index: ArrayLike<number>): TriangleGeometry {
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
export function triangleNeighbours(vertex: ArrayLike<number>, index: ArrayLike<number>): TriangleNeighbours {
  const n = vertex.length / F, weld = new Int32Array(n), seen = new Map<string, number>()
  const q = (v: number) => Math.round(v * 1000)
  for (let i = 0; i < n; i++) {
    const key = `${q(vertex[i * F])},${q(vertex[i * F + 1])},${q(vertex[i * F + 2])}`
    let id = seen.get(key)
    if (id === undefined) { id = seen.size; seen.set(key, id) }
    weld[i] = id
  }
  const W = seen.size, edges = new Map<number, number[]>(), t = index.length / 3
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
  const adj: TriangleNeighbours = Array.from({ length: t }, () => [])
  for (const list of edges.values()) {
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      if (list[i] !== list[j]) { adj[list[i]].push(list[j]); adj[list[j]].push(list[i]) }
    }
  }
  return adj
}

/** Connected pieces of the triangles where `keep(t)`: arrays of triangle ids. */
export function components(adj: TriangleNeighbours, keep: (t: number) => boolean): number[][] {
  const t = adj.length, seen = new Uint8Array(t), out: number[][] = []
  for (let s = 0; s < t; s++) {
    if (seen[s] || !keep(s)) continue
    const piece = [s], stack = [s]
    seen[s] = 1
    while (stack.length) {
      const u = stack.pop()!
      for (const v of adj[u]) if (!seen[v] && keep(v)) { seen[v] = 1; piece.push(v); stack.push(v) }
    }
    out.push(piece)
  }
  return out
}

/** The mask's value of channel `ch` (0..255) at UV (u, v), wrapped as a sampler repeats. */
const maskAt = (mask: Picture, u: number, v: number, ch: number) => {
  const px = Math.min(mask.width - 1, Math.max(0, Math.floor((u - Math.floor(u)) * mask.width)))
  const py = Math.min(mask.height - 1, Math.max(0, Math.floor((v - Math.floor(v)) * mask.height)))
  return mask.data[(py * mask.width + px) * 4 + ch]
}

/** Which glass triangles the mask map marks (R over half at the triangle's middle), and each's glass share (four samples). */
export function maskGlass(vertex: ArrayLike<number>, index: ArrayLike<number>, mask: Picture): { glass: Bytes; share: Floats } {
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
export function windowZone(normal: readonly number[]): number {
  return Math.abs(normal[0]) >= Math.abs(normal[2]) ? (normal[0] >= 0 ? 0 : 1) : (normal[2] >= 0 ? 3 : 2)
}

/** A cut pane's zone from its node name (the assembler's `panes.py` names: side first, so `left_rear_door` is left). */
export function paneNodeZone(name: string): number | null {
  const words = name.replace(/^pane_/, '').split('_')
  if (words.includes('left')) return 2
  if (words.includes('right')) return 3
  if (words.includes('windscreen') || words.includes('windshield') || words.includes('front')) return 0
  if (words.includes('rear') || words.includes('back')) return 1
  return null
}

const weighted = (ids: number[], geo: TriangleGeometry) => {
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
export function classifyPaint(vertex: ArrayLike<number>, index: ArrayLike<number>, grid: BodyGrid, mask: Picture | null): PaintLabels {
  const geo = triangleGeometry(vertex, index), adj = triangleNeighbours(vertex, index), t = geo.count
  const part = new Uint8Array(t).fill(HERO_PART_ID.BODY), pane = new Int16Array(t).fill(-1)
  // Glass first: connected pieces of mask glass of a pane's size.
  const panes: { zone: number; area: number; centre: number[]; normal: number[]; ids: number[] }[] = []
  let glassShare: Floats | null = null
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
  const areaOf = (ids: number[]) => ids.reduce((a, i) => a + geo.area[i], 0)
  const absent: number[] = []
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
  const panelArea = new Map<number, number>(PANEL_PART.map((p) => [p, 0]))
  for (let i = 0; i < t; i++) if (panelArea.has(part[i])) panelArea.set(part[i], panelArea.get(part[i])! + geo.area[i])
  for (const piece of components(adj, (i) => part[i] === HERO_PART_ID.BODY)) {
    const around = new Set<number>()
    for (const i of piece) for (const j of adj[i]) if (part[j] !== HERO_PART_ID.BODY) around.add(part[j])
    if (around.size !== 1) continue
    const [p] = around
    if (!panelArea.has(p)) continue
    const area = piece.reduce((a, i) => a + geo.area[i], 0)
    if (area < 0.25 * panelArea.get(p)!) for (const i of piece) part[i] = p
  }
  return { part, pane, geo, glassShare, absent, panes: panes.map(({ ids, area, centre, zone }) => ({ triangles: ids.length, area, centre, zone })) }
}

const round2 = (v: number) => Math.round(v * 100) / 100

/**
 * Validates and converts cabin `node.extras.entry` (cabin mm: x forward centered, y up from outside shell min,
 * z right centered) into pack fine cells (2.5 cm, subtracting `groundMm` on y) (#1409).
 * Returns `null` when `raw` is absent (legacy packs without door entry metadata).
 */
export function parseCabinEntry(raw: CabinEntry | null | undefined, groundMm: number, cabinTriCount: number): DoorEntry | null {
  if (raw == null) return null
  if (typeof raw !== 'object') throw new Error('cabin extras.entry must be an object')
  const nums = ['rear', 'front', 'bottom', 'belt', 'top', 'halfWidth'] as const
  for (const k of nums) {
    if (typeof raw[k] !== 'number' || !Number.isFinite(raw[k])) throw new Error(`cabin extras.entry.${k} must be a finite number`)
  }
  if (!(raw.front > raw.rear)) throw new Error(`cabin extras.entry front (${raw.front}) must exceed rear (${raw.rear})`)
  if (!(raw.belt > raw.bottom && raw.top > raw.belt)) throw new Error(`cabin extras.entry heights must satisfy bottom < belt < top`)
  if (!(raw.halfWidth > 0)) throw new Error(`cabin extras.entry halfWidth (${raw.halfWidth}) must be positive`)
  const triple = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)
  const { profile, hinge } = raw
  if (profile != null && (!Array.isArray(profile) || profile.length < 2 || profile.some((v, i) =>
    !triple(v) || v[1] > v[2] || (i && v[0] <= profile[i - 1][0])))) {
    throw new Error('cabin extras.entry.profile needs rising [height, rear, front] rows in mm')
  }
  if (hinge != null && (!triple(hinge) || hinge[2] <= 0)) throw new Error('cabin extras.entry.hinge needs [x, height, outboard] in mm')
  const parseRange = (pair: unknown, side: string): [number, number] => {
    if (pair == null) return [0, 0]
    if (!Array.isArray(pair) || pair.length !== 2 || !Number.isInteger(pair[0]) || !Number.isInteger(pair[1]) || pair[0] < 0 || pair[1] < 0) {
      throw new Error(`cabin extras.entry.${side} must be [firstTriangle, count] of non-negative integers`)
    }
    if (pair[0] + pair[1] > cabinTriCount) {
      throw new Error(`cabin extras.entry.${side} [${pair[0]}, ${pair[1]}] exceeds cabin triangle count ${cabinTriCount}`)
    }
    return [pair[0], pair[1]]
  }
  return {
    rear: raw.rear / MM_PER_FINE,
    front: raw.front / MM_PER_FINE,
    bottom: (raw.bottom - groundMm) / MM_PER_FINE,
    belt: (raw.belt - groundMm) / MM_PER_FINE,
    top: (raw.top - groundMm) / MM_PER_FINE,
    halfWidth: raw.halfWidth / MM_PER_FINE,
    ...(profile ? { profile: profile.map(([y, a, b]): Vec3 => [(y - groundMm) / MM_PER_FINE, a / MM_PER_FINE, b / MM_PER_FINE]) } : {}),
    ...(hinge ? { hinge: [hinge[0] / MM_PER_FINE, (hinge[1] - groundMm) / MM_PER_FINE, hinge[2] / MM_PER_FINE] satisfies Vec3 } : {}),
    left: parseRange(raw.left, 'left'),
    right: parseRange(raw.right, 'right'),
  }
}

// Split triangles crossing the aperture so long triangles cannot leave spikes on the
// frame or carry part of the roof away. Interpolate the original UVs and tangent frame.
// Do this after simplification on both near meshes to keep the edges straight on phones.
function doorPlanes({ rear, front, bottom, belt, top, halfWidth, profile }: DoorEntry, glass: boolean, side: number): DoorPlanes {
  const flank: Plane = (x, y, z) => side * z - halfWidth * 0.60
  // An authored outline cuts paint, frame and window along the same seams.
  // Each horizontal band has two straight edges, even on a sloping A pillar.
  if (profile) {
    const bands = profile.slice(1).map(([hi, a1, b1], i): DoorBand => {
      const [lo, a, b] = profile[i], h = hi - lo
      const edges = [(x: number, y: number) => x - a - (a1 - a) * (y - lo) / h, (x: number, y: number) => b + (b1 - b) * (y - lo) / h - x]
      return { lo, hi, edges, cap: (x, y) => hi - y }
    })
    const min = Math.min(...profile.map((v) => v[1])), max = Math.max(...profile.map((v) => v[2]))
    return { all: [flank, (x: number) => x - min, (x: number) => max - x, (x, y) => y - bands[0].lo, bands.at(-1)!.cap], bands }
  }
  // The mirror projects beyond the door skin. Carry its housing and stem above
  // the belt while leaving the inboard roof and pillars attached to the body.
  const all: Plane[] = [
    flank,
    (x) => x - rear, (x) => front - x,
    (x, y) => y - bottom, (x, y) => (glass ? top + 2 : belt + 9.5) - y,
  ]
  // Below the belt OR beneath the mirror slope. Clip each half-space
  // separately so a long edge crossing either bend has a linear distance.
  const either: Plane[] | null = glass ? null : [
    (x, y) => belt + 0.5 - y,
    (x, y, z) => belt + 0.5 + (side * z - halfWidth) * 3 - y,
  ]
  return { all, either }
}

function cutDoor(mesh: PackPart, labels: TriangleLabels, planesFor: NonNullable<PartLabels['planes']>, windows: PartLabels['windows']): CutPart {
  const { vertex, index, frame } = mesh
  const added: number[] = [], tangents: number[] = [], out: number[] = [], parts: number[] = [], panes: number[] = [], anim: number[] = []
  const value = (array: Float32Array, extra: number[], i: number) => i < array.length ? array[i] : extra[i - array.length]
  function interpolate(array: Float32Array, extra: number[], stride: number, a: number, b: number, t: number) {
    for (let k = 0; k < stride; k++) {
      const x = value(array, extra, a * stride + k)
      extra.push(x + t * (value(array, extra, b * stride + k) - x))
    }
  }
  function unit(extra: number[], offset: number) {
    const i = extra.length - offset
    const len = Math.hypot(extra[i], extra[i + 1], extra[i + 2])
    if (len > 1e-8) for (let j = i; j < i + 3; j++) extra[j] /= len
  }
  function insert(a: number, b: number, t: number) {
    const v = (vertex.length + added.length) / F
    interpolate(vertex, added, F, a, b, t)
    unit(added, F - 3)
    if (frame) {
      interpolate(frame, tangents, 9, a, b, t)
      for (const offset of [9, 6, 3]) unit(tangents, offset)
    }
    return v
  }
  const distance = (plane: Plane, i: number) => plane(value(vertex, added, i * F), value(vertex, added, i * F + 1), value(vertex, added, i * F + 2))
  for (let i = 0; i < index.length; i += 3) {
    const write = (poly: number[], group: number) => {
      for (let j = 2; j < poly.length; j++) {
        out.push(poly[0], poly[j - 1], poly[j])
        parts.push(labels.part[i / 3]); panes.push(labels.pane[i / 3]); anim.push(group)
      }
    }
    let poly = [index[i], index[i + 1], index[i + 2]]
    const z = poly.reduce((sum, v) => sum + vertex[v * F + 2], 0)
    const planes = planesFor(labels.pane[i / 3], z)
    if (!planes || planes.all.some((plane) => poly.every(v => distance(plane, v) < 0))) { write(poly, 0); continue }
    const group = z < 0 ? HUSK_ANIM_ID.DOOR_FL : HUSK_ANIM_ID.DOOR_FR
    const split = (plane: Plane, keepInside = true, saveOutside = false) => {
      const inside: number[] = [], outside: number[] = []
      let a = poly.at(-1)!, da = distance(plane, a)
      for (const b of poly) {
        const db = distance(plane, b)
        if (da * db < 0) {
          const v = insert(a, b, da / (da - db))
          inside.push(v); outside.push(v)
        }
        if (db >= 0) inside.push(b)
        if (db <= 0) outside.push(b)
        a = b; da = db
      }
      // A polygon coplanar with the boundary belongs only to the inside.
      if (!poly.some(v => distance(plane, v) < 0)) outside.length = 0
      if (!saveOutside) write(keepInside ? outside : inside, keepInside ? 0 : group)
      poly = keepInside ? inside : outside
      return outside
    }
    for (const plane of planes.all) {
      if (poly.length < 3) break
      split(plane, true)
    }
    if (planes.bands && poly.length >= 3) {
      const ys = poly.map(v => value(vertex, added, v * F + 1))
      const lo = Math.min(...ys), hi = Math.max(...ys)
      const bands = planes.bands.filter((b) => b.hi >= lo && b.lo <= hi)
      // Skip the roof and quarter windows outside the swept outline. Testing
      // each edge against all overlapping bands also handles concave profiles.
      if ([0, 1].some(edge => bands.every((b) => poly.every(v => distance(b.edges[edge], v) < 0)))) {
        write(poly, 0)
        continue
      }
      // Only subdivide triangles near the seam. Away from it, keep the
      // original triangle if all intersected bands contain it.
      if (!bands.every((b) => b.edges.every((f) => poly.every(v => distance(f, v) >= 0)))) {
        for (const band of bands) {
          if (poly.length < 3) break
          const above = split(band.cap, true, true)
          for (const edge of band.edges) if (poly.length >= 3) split(edge)
          write(poly, group)
          poly = above
        }
        continue
      }
    }
    if (planes.either && poly.length >= 3) {
      split(planes.either[0], false)
      if (poly.length >= 3) split(planes.either[1], true)
    }
    write(poly, group)
  }
  const append = (array: Float32Array, extra: number[]) => {
    const joined = new Float32Array(array.length + extra.length)
    joined.set(array); joined.set(extra, array.length)
    return joined
  }
  let skin = append(vertex, added)
  const cut = windows
    ? cutWindows(windows.mask, skin, out, parts, panes, anim, insert)
    : { index: Uint32Array.from(out), parts, panes, anim }
  if (windows) skin = append(vertex, added)
  // Clipping adds edges along the jamb and windows. Keep each damage
  // label connected while retaining the exact hinge group of each fragment.
  if (added.length) oneSheetEach(triangleNeighbours(skin, cut.index), triangleGeometry(skin, cut.index), cut.parts, cut.panes)
  if (windows?.fields.length) {
    const copies: number[] = []
    setWindowNormals(skin, cut.index, cut.panes, windows.fields, (v: number, n: number[]) => {
      const id = (skin.length + copies.length) / F
      for (let k = 0; k < F; k++) copies.push(k >= 3 && k < 6 ? n[k-3] : skin[v*F+k])
      if (frame) interpolate(frame, tangents, 9, v, v, 0)
      return id
    })
    if (copies.length) skin = append(skin, copies)
  }
  return { vertex: skin, frame: frame && append(frame, tangents),
    ...rangeIndices(cut.index, cut.parts, cut.panes, cut.anim) }
}

/** Classifies moving triangles on a cut glass pane (`pane_*`) node (#1409). */
function classifyDoorGlass(geo: TriangleGeometry, zone: number, entry: DoorEntry): Bytes {
  const anim = new Uint8Array(geo.count)
  if (zone !== 2 && zone !== 3) return anim
  const group = zone === 2 ? HUSK_ANIM_ID.DOOR_FL : HUSK_ANIM_ID.DOOR_FR
  const { rear, front, bottom, top } = entry
  let inArea = 0, totalArea = 0
  for (let i = 0; i < geo.count; i++) {
    const a = geo.area[i]
    totalArea += a
    const mx = geo.mid[i * 3], my = geo.mid[i * 3 + 1], mz = geo.mid[i * 3 + 2]
    if ((zone === 2 ? mz < 0 : mz > 0) && mx >= rear && mx <= front && my >= bottom && my <= top + 1.0) {
      anim[i] = group
      inArea += a
    }
  }
  // If this cut pane node is predominantly the front door window, attach the whole pane cleanly.
  if (totalArea > 0 && inArea >= 0.6 * totalArea) anim.fill(group)
  return anim
}

/** Computes each front door hinge pivot `[x, y, z]` in pack fine cells from `entry` and outer door skin (#1409). */
function doorHinge(outside: PackPart, L: PartLabels | undefined, entry: DoorEntry, group: number): Vec3 {
  const side = group === HUSK_ANIM_ID.DOOR_FL ? -1 : 1
  if (entry.hinge) return [entry.hinge[0], entry.hinge[1], side * entry.hinge[2]]
  const span = entry.front - entry.rear
  // Pivot on the front seam so the leading lip cannot sweep into the fender.
  const hx = entry.front
  const hy = 0.5 * (entry.bottom + entry.top)
  let hzFront = -Infinity, hzLower = -Infinity
  if (outside && L?.anim) {
    const { vertex, index } = outside
    const { geo, anim, pane } = L
    const yCap = entry.bottom + 0.85 * (entry.belt - entry.bottom)
    const xFront = entry.front - 0.25 * span
    for (let i = 0; i < geo.count; i++) {
      if (anim[i] !== group || pane[i] >= 0) continue
      const mx = geo.mid[i * 3], my = geo.mid[i * 3 + 1]
      if (my > entry.belt) continue
      for (let k = 0; k < 3; k++) {
        const z = side * vertex[index[i * 3 + k] * F + 2]
        if (z > hzLower) hzLower = z
        if (my <= yCap && mx >= xFront && z > hzFront) hzFront = z
      }
    }
  }
  const hz = Number.isFinite(hzFront) ? hzFront : Number.isFinite(hzLower) ? hzLower : entry.halfWidth
  return [round2(hx), round2(hy), round2(side * hz)]
}

/** Uniform-grid lookup of the nearest labelled triangle middle that faces within 90 degrees of `n`. */
type Nearest = (p: number[], n: number[]) => number
const spatial = new WeakMap<TriangleGeometry, Nearest>()
function nearestIndex(geo: TriangleGeometry): Nearest {
  if (spatial.has(geo)) return spatial.get(geo)!
  const S = FINE_PER_CELL, cells = new Map<string | number, number[]>()
  // Three signed 10-bit cell coordinates fit in a small integer. Keep unusual scales collision-free.
  const key = (x: number, y: number, z: number) => (x >= -512 && x < 512 && y >= -512 && y < 512 && z >= -512 && z < 512)
    ? ((x + 512) << 20) | ((y + 512) << 10) | (z + 512) : `${x},${y},${z}`
  for (let i = 0; i < geo.count; i++) {
    const k = key(Math.floor(geo.mid[i * 3] / S), Math.floor(geo.mid[i * 3 + 1] / S), Math.floor(geo.mid[i * 3 + 2] / S))
    const list = cells.get(k)
    if (list) list.push(i)
    else cells.set(k, [i])
  }
  // Rings of cells outward; stop once no unvisited cell can hold anything nearer than the best found (a point in
  // ring r + 1 is at least r * S away).
  const lookup = (p: number[], n: number[]) => {
    const cx = Math.floor(p[0] / S), cy = Math.floor(p[1] / S), cz = Math.floor(p[2] / S)
    const offset = Math.min(p[0] - cx * S, (cx + 1) * S - p[0], p[1] - cy * S, (cy + 1) * S - p[1], p[2] - cz * S, (cz + 1) * S - p[2])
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
      if (best >= 0 && bestD <= (r * S + offset) ** 2) return best
    }
    if (best >= 0) return best
    let any = 0, anyD = Infinity
    for (let i = 0; i < geo.count; i++) {
      const d = (geo.mid[i * 3] - p[0]) ** 2 + (geo.mid[i * 3 + 1] - p[1]) ** 2 + (geo.mid[i * 3 + 2] - p[2]) ** 2
      if (d < anyD) { anyD = d; any = i }
    }
    return any
  }
  spatial.set(geo, lookup)
  return lookup
}

/**
 * Labels for a simplified copy of a part: each triangle takes the nearest level-0 triangle's facing its way, then each
 * label keeps its largest edge-connected piece and every other piece takes the label it shares most edges with, so a
 * panel or pane stays one sheet at every level (simplification collapses across label edges, which leaves islands).
 */
export function transferLabels(level0: PartLabels, vertex: ArrayLike<number>, index: ArrayLike<number>): { part: Bytes; pane: Int16Array<ArrayBuffer>; anim: Bytes | null } {
  const geo = triangleGeometry(vertex, index), near = nearestIndex(level0.geo)
  const part = new Uint8Array(geo.count), pane = new Int16Array(geo.count)
  const anim = level0.anim ? new Uint8Array(geo.count) : null
  for (let i = 0; i < geo.count; i++) {
    const j = near([geo.mid[i * 3], geo.mid[i * 3 + 1], geo.mid[i * 3 + 2]], [geo.nrm[i * 3], geo.nrm[i * 3 + 1], geo.nrm[i * 3 + 2]])
    part[i] = level0.part[j]; pane[i] = level0.pane[j]
    // A coarse roof face can be nearest to the back glass while facing
    // forward. It must stay attached when that pane breaks.
    if (pane[i] >= 0) {
      // (Only `classifyPaint` gives a triangle of these parts a pane, and `bindParts` then says which is the first.)
      const zone = level0.panes![pane[i] - level0.firstPane!].zone
      if ((zone === 0 && geo.nrm[i * 3] <= 0) || (zone === 1 && geo.nrm[i * 3] >= 0)) {
        part[i] = HERO_PART_ID.BODY
        pane[i] = -1
      }
    }
    if (anim) anim[i] = level0.anim![j]
  }
  oneSheetEach(triangleNeighbours(vertex, index), geo, part, pane)
  return { part, pane, anim }
}

/** Transfers only `anim` labels from level 0 onto a simplified cabin or cut-glass copy (#1409). */
function transferAnim(level0: PartLabels, vertex: ArrayLike<number>, index: ArrayLike<number>): Bytes | null {
  if (!level0.anim) return null
  const geo = triangleGeometry(vertex, index), near = nearestIndex(level0.geo)
  const anim = new Uint8Array(geo.count)
  for (let i = 0; i < geo.count; i++) {
    const j = near([geo.mid[i * 3], geo.mid[i * 3 + 1], geo.mid[i * 3 + 2]], [geo.nrm[i * 3], geo.nrm[i * 3 + 1], geo.nrm[i * 3 + 2]])
    anim[i] = level0.anim[j]
  }
  return anim
}

/** Every panel and pane label down to its largest edge-connected piece; the other pieces join their most-shared neighbour. */
export function oneSheetEach(adj: TriangleNeighbours, geo: TriangleGeometry, part: number[] | Uint8Array, pane: number[] | Int16Array): void {
  const label = (i: number) => part[i] * 65536 + (pane[i] + 1)
  for (let round = 0; round < 8; round++) {
    let moved = 0
    const byLabel = new Map<number, boolean>()
    for (let i = 0; i < part.length; i++) {
      if (part[i] === HERO_PART_ID.BODY) continue
      const l = label(i)
      if (!byLabel.has(l)) byLabel.set(l, true)
    }
    for (const l of byLabel.keys()) {
      const pieces = components(adj, (i: number) => label(i) === l)
      if (pieces.length < 2) continue
      const areaOf = (ids: number[]) => ids.reduce((a, i) => a + geo.area[i], 0)
      pieces.sort((a, b) => areaOf(b) - areaOf(a))
      for (const piece of pieces.slice(1)) {
        const votes = new Map<number, number>()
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

/**
 * The index buffer reordered so equal `(part, pane)` are contiguous (and when `anim` is present, equal `anim` is
 * contiguous inside each `(part, pane)` bucket), returning `{ index, ranges, animRanges? }`.
 * `ranges` stays `[part, pane, first, count]` (preserving all damage & mask-glass split invariants); `animRanges` is
 * `[part, pane, anim, first, count]` emitted only when `anim` marks at least one animated triangle (#1409).
 */
export function rangeIndices(index: Uint32Array, part: ArrayLike<number>, pane: ArrayLike<number>, anim: ArrayLike<number> | null = null): BoundIndices {
  const t = index.length / 3, order = Array.from({ length: t }, (_, i) => i)
  let hasAnim = false
  if (anim) {
    for (let i = 0; i < t; i++) if (anim[i] > 0) { hasAnim = true; break }
  }
  if (hasAnim) order.sort((a, b) => part[a] - part[b] || pane[a] - pane[b] || anim![a] - anim![b] || a - b)
  else order.sort((a, b) => part[a] - part[b] || pane[a] - pane[b] || a - b)
  const out = new Uint32Array(index.length), ranges: PartRange[] = []
  const animRanges: AnimRange[] | null = hasAnim ? [] : null
  for (let k = 0; k < t; k++) {
    const i = order[k]
    out.set(index.subarray(i * 3, i * 3 + 3), k * 3)
    const last = ranges[ranges.length - 1]
    if (last && last[0] === part[i] && last[1] === pane[i]) last[3] += 3
    else ranges.push([part[i], pane[i], k * 3, 3])
    if (animRanges) {
      const aLast = animRanges[animRanges.length - 1]
      if (aLast && aLast[0] === part[i] && aLast[1] === pane[i] && aLast[2] === anim![i]) aLast[4] += 3
      else animRanges.push([part[i], pane[i], anim![i], k * 3, 3])
    }
  }
  return animRanges ? { index: out, ranges, animRanges } : { index: out, ranges }
}

/**
 * Labels for every part of level 0 (`base`: `{ name, kind, vertex, index }`, pack frame) and the pack's binding table.
 * `masks` maps a paint part's name to its mask PNG bytes. When `entry` (cabin `node.extras.entry`) is provided, also
 * classifies both front doors’ animation labels and computes `doors` metadata (#1409).
 * Returns `{ labels: Map(name -> level-0 labels), bindings, doors }`.
 */
export function bindParts(base: readonly PackPart[], masks: ReadonlyMap<string, Uint8Array | null>, { lengthMm, bodySize = null, entry = null, groundMm = 0, windowFields = null }: BindOptions = {}): BoundParts {
  const outside = base.find((p) => p.name === 'outside')!   // (every pack has one, and the loop below throws without it)
  const cabin = base.find((p) => p.kind === 'cabin')
  const parsedEntry = cabin && entry ? parseCabinEntry(entry, groundMm, cabin.index.length / 3) : null
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < outside.vertex.length; i += F) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], outside.vertex[i + k]); hi[k] = Math.max(hi[k], outside.vertex[i + k]) }
  const grid = bodyGrid(bodySize ?? recordBodySize(lo, hi, lengthMm!))
  const labels = new Map<string, PartLabels>(), panes: PackPane[] = []
  let glassIn = 0, glassAll = 0, paneArea = 0
  for (const p of base) {
    const t = p.index.length / 3
    if (isLampPart(p.name)) {
      labels.set(p.name, { part: new Uint8Array(t).fill(lampHeroPart(p.name)), pane: new Int16Array(t).fill(-1), geo: triangleGeometry(p.vertex, p.index) })
    } else if (p.kind === 'paint' || p.kind === 'badge') {   // a badge (#1373) goes with the panel it sits on
      const png = masks.get(p.name)
      const mask = png ? readPng(png) : null
      const L: PaintLabels = classifyPaint(p.vertex, p.index, grid, mask)
      if (windowFields && mask && p.name === 'outside' && L.panes.length) L.windows = { mask, fields: windowFields }
      const first = panes.length
      L.firstPane = first
      for (const q of L.panes) {
        const id = panes.length
        panes.push({ id, zone: q.zone, zoneName: WINDOW_ZONES[q.zone], source: 'mask', part: p.name, triangles: q.triangles, areaCm2: Math.round(q.area * CM2_PER_FINE2), centre: q.centre.map((v) => Math.round(v * 100) / 100) })
      }
      if (first) for (let i = 0; i < t; i++) if (L.pane[i] >= 0) L.pane[i] += first
      if (L.glassShare) {
        for (let i = 0; i < t; i++) {
          const g = L.glassShare[i] * L.geo.area[i]
          glassAll += g
          if (L.pane[i] >= 0) { glassIn += g; paneArea += L.geo.area[i] }
        }
      }
      if (parsedEntry) {
        const left = doorPlanes(parsedEntry, false, -1), right = doorPlanes(parsedEntry, false, 1)
        const glassL = doorPlanes(parsedEntry, true, -1), glassR = doorPlanes(parsedEntry, true, 1)
        L.planes = (pane: number, z: number) => {
          if (pane < 0) return z < 0 ? left : right
          return panes[pane]?.zone === (z < 0 ? 2 : 3) ? (z < 0 ? glassL : glassR) : null
        }
        L.anim = new Uint8Array(t)
        for (let i = 0; i < t; i++) {
          const x = L.geo.mid[3 * i], y = L.geo.mid[3 * i + 1], z = L.geo.mid[3 * i + 2]
          const planes = L.planes(L.pane[i], z)
          const inside = (f: Plane) => f(x, y, z) >= 0
          if (planes && planes.all.every(inside) && (!planes.either || planes.either.some(inside)) &&
            (!planes.bands || planes.bands.some((b) => y >= b.lo && y <= b.hi && b.edges.every(inside)))) {
            L.anim[i] = z < 0 ? HUSK_ANIM_ID.DOOR_FL : HUSK_ANIM_ID.DOOR_FR
          }
        }
      }
      labels.set(p.name, L)
    } else if (lampCover(p.name)) {
      labels.set(p.name, { part: new Uint8Array(t).fill(lampHeroPart(p.name)), pane: new Int16Array(t).fill(-1), geo: triangleGeometry(p.vertex, p.index) })
    } else if (p.kind === 'glass') {
      const geo = triangleGeometry(p.vertex, p.index), w = weighted(Array.from({ length: t }, (_, i) => i), geo)
      const id = panes.length, zone = paneNodeZone(p.name) ?? windowZone(w.normal)
      panes.push({ id, zone, zoneName: WINDOW_ZONES[zone], source: 'node', part: p.name, triangles: t, areaCm2: Math.round(w.area * CM2_PER_FINE2), centre: w.centre.map((v) => Math.round(v * 100) / 100) })
      const anim = parsedEntry ? classifyDoorGlass(geo, zone, parsedEntry) : null
      labels.set(p.name, { part: new Uint8Array(t).fill(HERO_PART_ID.GLASS_FIXED), pane: new Int16Array(t).fill(id), geo, ...(anim ? { anim } : {}) })
    } else {
      let anim: Bytes | null = null
      if (parsedEntry) {
        anim = new Uint8Array(t)
        const [firstTri, count] = parsedEntry.left
        anim.fill(HUSK_ANIM_ID.DOOR_FL, firstTri, firstTri + count)
        const [firstRight, rightCount] = parsedEntry.right
        anim.fill(HUSK_ANIM_ID.DOOR_FR, firstRight, firstRight + rightCount)
      }
      labels.set(p.name, { part: new Uint8Array(t).fill(HERO_PART_ID.COCKPIT), pane: new Int16Array(t).fill(-1), geo: triangleGeometry(p.vertex, p.index), ...(anim ? { anim } : {}) })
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
  // (Called only for a parsed entry, on the line after it.)
  const door = (group: number): PackDoor => ({
    hinge: doorHinge(outside, labels.get('outside'), parsedEntry!, group),
    aperture: [parsedEntry!.rear, parsedEntry!.front, parsedEntry!.bottom, parsedEntry!.belt,
      parsedEntry!.top, parsedEntry!.halfWidth].map(round2),
  })
  const doors = parsedEntry ? { fl: door(HUSK_ANIM_ID.DOOR_FL), fr: door(HUSK_ANIM_ID.DOOR_FR) } : null
  return { labels, bindings, doors }
}

/** Reorders one level's part by labels (level 0's own, or transferred from it) and returns its index, ranges and optional animRanges. */
export function bindLevelPart(labels: ReadonlyMap<string, PartLabels>, part: PackPart, isLevel0: boolean, { includeAnim = false, cut = false }: { includeAnim?: boolean; cut?: boolean } = {}): BoundIndices | CutPart {
  const L = labels.get(part.name)!   // (every level has level 0's parts)
  const wantAnim = Boolean(includeAnim && L.anim)
  if (cut && L.planes) return cutDoor(part, isLevel0 ? L : transferLabels(L, part.vertex, part.index), L.planes, L.windows)
  if (isLevel0) return rangeIndices(part.index, L.part, L.pane, wantAnim ? L.anim : null)
  if ((part.kind === 'paint' && !isLampPart(part.name)) || part.kind === 'badge') {
    const { part: pl, pane, anim } = transferLabels(L, part.vertex, part.index)
    return rangeIndices(part.index, pl, pane, wantAnim ? anim : null)
  }
  const t = part.index.length / 3
  const pl = new Uint8Array(t).fill(L.part[0] ?? 0)
  const pane = new Int16Array(t).fill(L.pane[0] ?? -1)
  const anim = wantAnim ? part.cabinAnim ?? transferAnim(L, part.vertex, part.index) : null
  return rangeIndices(part.index, pl, pane, anim)
}
